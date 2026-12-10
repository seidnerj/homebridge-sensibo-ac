import {
	describe, test
} from 'node:test'
import assert from 'node:assert/strict'
import {
	climateReactMatches, climateReactStates, initialMemory, lastMode, legacyDirection, migrateMemory, resumeAfterOutage, startAllowed, startBlocked, step
} from '../homekit/autoPolicy.js'
import { rangeThresholds } from '../homekit/climateReactThresholds.js'

const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
const NOW = Date.parse('2026-12-05T10:00:00Z')
const RANGE = {
	low: 24,
	high: 26
}
const settings = {
	thresholds: {
		usesFahrenheit: false,
		overshoot: 1,
		restartDrift: 1,
		offset: 0
	},
	switchDelay: 15 * MINUTE,
	sharedOutdoorUnit: false,
	armForces: {
		off: true,
		start: false
	}
}
const shared = {
	...settings,
	sharedOutdoorUnit: true
}

/**
 * The Climate React setup Sensibo holds for one side of RANGE
 * @param {'HEAT'|'COOL'} side
 * @returns {Object}
 */
function setupFor(side) {
	const wanted = {
		enabled: true,
		direction: side,
		stopOnly: false,
		...rangeThresholds(side, RANGE, settings.thresholds)
	}

	return {
		enabled: true,
		low: wanted.low,
		high: wanted.high,
		...climateReactStates(wanted),
		direction: side
	}
}

/**
 * An observation at `time`, AC off and Climate React off unless overridden
 * @param {number} time
 * @param {Object} overrides
 * @returns {import('../homekit/autoPolicy.js').Observation}
 */
function observation(time, overrides) {
	return {
		active: true,
		auto: true,
		manualMode: null,
		range: RANGE,
		room: 25,
		readingTime: time,
		userTransition: false,
		otherPods: [],
		...overrides,
		reported: {
			on: false,
			mode: 'COOL',
			climateReact: null,
			climateReactEnabled: !!overrides.reported?.climateReact?.enabled,
			changedAt: null,
			...overrides.reported
		}
	}
}

/**
 * Steps memory through a list of [minutes after NOW, overrides], returning every result
 * @param {Object} memory
 * @param {[number, Object][]} script
 * @param {Object} [using]  settings
 * @returns {Object[]}
 */
function run(memory, script, using = settings) {
	const results = []
	let current = memory

	for (const [minutes, overrides] of script) {
		const time = NOW + minutes * MINUTE
		const result = step(current, observation(time, overrides), using, time)

		results.push(result)
		current = result.memory
	}

	return results
}

/**
 * The AC as Sensibo reports it, with the Climate React of `side`
 * @param {boolean} on
 * @param {'HEAT'|'COOL'} mode
 * @param {'HEAT'|'COOL'} side
 * @returns {Object}
 */
function ac(on, mode, side) {
	return {
		on,
		mode,
		climateReact: setupFor(side)
	}
}

test('rule 1: below the bottom heats at once', () => {
	const [result] = run(initialMemory('HEAT'), [[0, {
		room: 23.8,
		reported: ac(false, 'HEAT', 'HEAT')
	}]])

	assert.deepEqual(result.wanted.ac, {
		on: true,
		mode: 'HEAT'
	})
	assert.equal(result.wanted.climateReact.direction, 'HEAT')
	assert.equal(result.wanted.climateReact.low, 24)
	assert.equal(result.wanted.climateReact.high, 26)
})

test('rule 2: above the top cools at once', () => {
	const [result] = run(initialMemory('COOL'), [[0, {
		room: 26.2,
		reported: ac(false, 'COOL', 'COOL')
	}]])

	assert.deepEqual(result.wanted.ac, {
		on: true,
		mode: 'COOL'
	})
	assert.equal(result.wanted.climateReact.direction, 'COOL')
})

test('rule 3: inside the range nothing starts, and the side set up stays armed for its own mode', () => {
	for (const side of /** @type {const} */ (['HEAT', 'COOL'])) {
		for (const room of [24, 24.5, 25.9, 26]) {
			const [result] = run(initialMemory(side), [[0, {
				room,
				reported: ac(false, side, side)
			}]])

			assert.deepEqual(result.wanted.ac, {
				on: false,
				mode: null
			}, `${side} at ${room}`)
			assert.equal(result.wanted.climateReact.enabled, true)
			assert.equal(result.wanted.climateReact.direction, side)
		}
	}
})

test('Review Focus 3: on a line nothing starts, and a running HEAT stops at exactly the top', () => {
	const below = run(initialMemory('HEAT'), [[0, {
		room: 24,
		reported: ac(false, 'HEAT', 'HEAT')
	}]])[0]

	assert.equal(below.wanted.ac.on, false)

	const heating = run(initialMemory('HEAT'), [
		[0, {
			room: 25.9,
			reported: ac(true, 'HEAT', 'HEAT')
		}],
		[1.5, {
			room: 26,
			reported: ac(true, 'HEAT', 'HEAT')
		}]
	])

	assert.deepEqual(heating[0].wanted.ac, {
		on: true,
		mode: 'HEAT'
	})
	assert.deepEqual(heating[1].wanted.ac, {
		on: false,
		mode: null
	})
})

test('HEAT stops at the top, COOL at the bottom, not before', () => {
	const heat = run(initialMemory('HEAT'), [[0, {
		room: 25.5,
		reported: ac(true, 'HEAT', 'HEAT')
	}], [1.5, {
		room: 26.1,
		reported: ac(true, 'HEAT', 'HEAT')
	}]])

	assert.equal(heat[0].wanted.ac.on, true)
	assert.equal(heat[1].wanted.ac.on, false)

	const cool = run(initialMemory('COOL'), [[0, {
		room: 24.5,
		reported: ac(true, 'COOL', 'COOL')
	}], [1.5, {
		room: 24,
		reported: ac(true, 'COOL', 'COOL')
	}]])

	assert.deepEqual(cool[0].wanted.ac, {
		on: true,
		mode: 'COOL'
	})
	assert.equal(cool[1].wanted.ac.on, false)
})

test('rule 4: after a HEAT run COOL waits switchDelay from the AC going off, then starts only if still above the top', () => {
	const results = run(initialMemory('HEAT'), [
		[0, {
			room: 25.8,
			reported: ac(true, 'HEAT', 'HEAT')
		}],
		// HEAT went off (Climate React at the top); the room coasts past it
		[2, {
			room: 26.3,
			reported: ac(false, 'HEAT', 'HEAT')
		}],
		[16, {
			room: 26.6,
			reported: ac(false, 'HEAT', 'HEAT')
		}],
		[17, {
			room: 26.6,
			reported: ac(false, 'HEAT', 'HEAT')
		}]
	])

	assert.equal(results[1].wanted.ac.on, false)
	assert.equal(results[1].wanted.climateReact.direction, 'HEAT', 'the HEAT side stays armed during the wait')
	assert.ok(results[1].events.some(event => {
		return event.type === 'wait'
	}))
	assert.equal(results[2].wanted.ac.on, false, '14 minutes off')
	// The wait is over: Climate React goes to the COOL side, and the plugin starts COOL once Sensibo holds it
	assert.equal(results[3].wanted.climateReact.direction, 'COOL')
	assert.equal(results[3].wanted.ac.on, false, 'not before Sensibo holds the COOL side')
	assert.ok(results[3].events.some(event => {
		return event.type === 'side' && event.to === 'COOL'
	}))

	const [started] = run(results[3].memory, [[17.1, {
		room: 26.6,
		reported: ac(false, 'HEAT', 'COOL')
	}]])

	assert.deepEqual(started.wanted.ac, {
		on: true,
		mode: 'COOL'
	})

	// Back inside the range by the end of the wait: nothing starts
	const [inside] = run(results[2].memory, [[17, {
		room: 25.9,
		reported: ac(false, 'HEAT', 'HEAT')
	}]])

	assert.equal(inside.wanted.ac.on, false)
	assert.equal(inside.wanted.climateReact.direction, 'HEAT')
})

test('HEAT side armed and the room above the top: Climate React turns the AC off, the plugin starts COOL after the wait', () => {
	const results = run(initialMemory('HEAT'), [
		[0, {
			room: 25.9,
			reported: ac(true, 'HEAT', 'HEAT')
		}],
		// The room rose above the top: Climate React's high line (off) fired in Sensibo
		[1.5, {
			room: 26.2,
			reported: {
				...ac(false, 'HEAT', 'HEAT'),
				changedAt: NOW + MINUTE
			}
		}]
	])

	assert.equal(results[1].wanted.ac.on, false)
	assert.equal(results[1].wanted.climateReact.direction, 'HEAT')

	const later = run(results[1].memory, [[16.5, {
		room: 26.4,
		reported: ac(false, 'HEAT', 'HEAT')
	}], [16.6, {
		room: 26.4,
		reported: ac(false, 'HEAT', 'COOL')
	}]])

	assert.equal(later[0].wanted.climateReact.direction, 'COOL')
	assert.deepEqual(later[1].wanted.ac, {
		on: true,
		mode: 'COOL'
	})
})

test('a side switch starts the AC directly when the room is already past the new side\'s line', () => {
	// COOL last ran long ago; the room is below the bottom with Climate React on the COOL side, whose low line only
	// stops: the plugin switches the side and starts HEAT itself (Climate React acts only on a crossing)
	const memory = {
		...initialMemory('COOL'),
		lastRunEnd: {
			COOL: NOW - 2 * 60 * MINUTE,
			HEAT: null
		}
	}
	const [first] = run(memory, [[0, {
		room: 23.5,
		reported: ac(false, 'COOL', 'COOL')
	}]])

	assert.equal(first.wanted.climateReact.direction, 'HEAT')
	assert.equal(first.wanted.ac.on, false)

	const [second] = run(first.memory, [[0.1, {
		room: 23.5,
		reported: ac(false, 'COOL', 'HEAT')
	}]])

	assert.deepEqual(second.wanted.ac, {
		on: true,
		mode: 'HEAT'
	})
})

test('a start goes ahead with Climate React disabled in Sensibo (nothing armed could switch the AC)', () => {
	const [result] = run(initialMemory('COOL'), [[0, {
		room: 23.5,
		reported: {
			on: false,
			mode: 'COOL',
			climateReact: null,
			climateReactEnabled: false
		}
	}]])

	assert.deepEqual(result.wanted.ac, {
		on: true,
		mode: 'HEAT'
	})
})

test('the same mode restarts with no wait', () => {
	const results = run(initialMemory('HEAT'), [
		[0, {
			room: 25.9,
			reported: ac(true, 'HEAT', 'HEAT')
		}],
		[1.5, {
			room: 26.1,
			reported: ac(false, 'HEAT', 'HEAT')
		}],
		[3, {
			room: 23.9,
			reported: ac(false, 'HEAT', 'HEAT')
		}]
	])

	assert.deepEqual(results[2].wanted.ac, {
		on: true,
		mode: 'HEAT'
	})
})

test('a user transition does not skip the wait', () => {
	const results = run(initialMemory('HEAT'), [
		[0, {
			room: 25.9,
			reported: ac(true, 'HEAT', 'HEAT')
		}],
		[1.5, {
			room: 25.9,
			reported: ac(false, 'HEAT', 'HEAT')
		}],
		// The user moves the range below the room
		[3, {
			room: 25.9,
			range: {
				low: 22,
				high: 24
			},
			userTransition: true,
			reported: ac(false, 'HEAT', 'HEAT')
		}]
	])

	assert.equal(results[2].wanted.ac.on, false)
	assert.ok(results[2].events.some(event => {
		return event.type === 'wait'
	}))
})

test('a range moved below a running HEAT stops it, and COOL waits', () => {
	const results = run(initialMemory('HEAT'), [
		[0, {
			room: 25,
			reported: ac(true, 'HEAT', 'HEAT')
		}],
		[1.5, {
			room: 25,
			range: {
				low: 22,
				high: 24
			},
			userTransition: true,
			reported: ac(true, 'HEAT', 'HEAT')
		}]
	])

	assert.deepEqual(results[1].wanted.ac, {
		on: false,
		mode: null
	})
})

test('a manual run counts for the wait: AUTO after manual HEAT does not cool within it', () => {
	const results = run(initialMemory('COOL'), [
		[0, {
			auto: false,
			manualMode: 'HEAT',
			room: 25,
			reported: ac(true, 'HEAT', 'HEAT')
		}],
		[1.5, {
			auto: false,
			manualMode: 'HEAT',
			room: 26.5,
			reported: ac(false, 'HEAT', 'HEAT')
		}],
		[3, {
			room: 26.5,
			userTransition: true,
			reported: ac(false, 'HEAT', 'HEAT')
		}]
	])

	assert.equal(results[0].wanted.ac, null, 'manual: not AUTO\'s')
	assert.equal(results[2].wanted.ac.on, false)
	assert.equal(results[2].wanted.climateReact.direction, 'HEAT', 'Climate React on the side that may start')
})

test('a manual HEAT run right after COOL: HEAT, which ran last, does not wait, and Climate React stays on its side', () => {
	const results = run(initialMemory('COOL'), [
		[0, {
			room: 24.5,
			reported: ac(true, 'COOL', 'COOL')
		}],
		[1.5, {
			auto: false,
			manualMode: 'HEAT',
			room: 24,
			reported: ac(true, 'HEAT', 'HEAT')
		}],
		[3, {
			room: 24.1,
			userTransition: true,
			reported: ac(false, 'HEAT', 'HEAT')
		}],
		[4.5, {
			room: 23.9,
			reported: ac(false, 'HEAT', 'HEAT')
		}],
		[6, {
			room: 23.9,
			reported: ac(false, 'HEAT', 'HEAT')
		}]
	])

	assert.deepEqual(results.slice(2).map(result => {
		return result.wanted.climateReact.direction
	}), ['HEAT', 'HEAT', 'HEAT'], 'no flip-flop')
	assert.deepEqual(results[3].wanted.ac, {
		on: true,
		mode: 'HEAT'
	})
})

test('switchDelay 0: the opposite mode starts at the next step', () => {
	const zero = {
		...settings,
		switchDelay: 0
	}
	const results = run(initialMemory('HEAT'), [
		[0, {
			room: 25.9,
			reported: ac(true, 'HEAT', 'HEAT')
		}],
		[1.5, {
			room: 26.3,
			reported: ac(false, 'HEAT', 'HEAT')
		}],
		[1.6, {
			room: 26.3,
			reported: ac(false, 'HEAT', 'COOL')
		}]
	], zero)

	assert.equal(results[1].wanted.climateReact.direction, 'COOL')
	assert.deepEqual(results[2].wanted.ac, {
		on: true,
		mode: 'COOL'
	})
})

test('startAllowed: the opposite of a running mode never, the same mode always', () => {
	const memory = {
		...initialMemory('HEAT'),
		lastRunEnd: {
			COOL: null,
			HEAT: NOW - 5 * MINUTE
		}
	}

	assert.equal(startAllowed(memory, 'COOL', {
		on: false,
		mode: 'HEAT'
	}, 15 * MINUTE, NOW), false)
	assert.equal(startAllowed(memory, 'COOL', {
		on: false,
		mode: 'HEAT'
	}, 15 * MINUTE, NOW + 10 * MINUTE), true)
	assert.equal(startAllowed(memory, 'HEAT', {
		on: false,
		mode: 'HEAT'
	}, 15 * MINUTE, NOW), true)
	assert.equal(startAllowed(initialMemory(null), 'COOL', {
		on: true,
		mode: 'HEAT'
	}, 0, NOW), false)
})

test('Review Focus 4: an invalid reading or one Sensibo outran starts nothing, and a running AC is left as reported', () => {
	const stale = run(initialMemory('HEAT'), [[0, {
		room: 20,
		readingTime: NOW - 20 * MINUTE,
		reported: ac(false, 'HEAT', 'HEAT')
	}]])[0]

	assert.equal(stale.wanted.ac.on, false)

	const running = run(initialMemory('HEAT'), [[0, {
		room: NaN,
		reported: ac(true, 'HEAT', 'HEAT')
	}]])[0]

	assert.deepEqual(running.wanted.ac, {
		on: true,
		mode: 'HEAT'
	})
	assert.equal(running.wanted.climateReact.direction, 'HEAT', 'Climate React still stops it')

	const behind = run(initialMemory('HEAT'), [[0, {
		room: 23,
		reported: {
			...ac(false, 'HEAT', 'HEAT'),
			changedAt: NOW + 1000
		}
	}]])[0]

	assert.equal(behind.wanted.ac.on, false)
})

test('Review Focus 5: a start opposite to another pod\'s running mode is held, and retried when that pod stops', () => {
	const busy = [{
		on: true,
		mode: 'COOL',
		climateReact: null,
		armed: null
	}]
	const results = run(initialMemory('HEAT'), [
		[0, {
			room: 23,
			otherPods: busy,
			reported: ac(false, 'HEAT', 'HEAT')
		}],
		[1.5, {
			room: 23,
			otherPods: [{
				...busy[0],
				on: false
			}],
			reported: ac(false, 'HEAT', 'HEAT')
		}]
	], shared)

	assert.equal(results[0].wanted.ac.on, false)
	assert.ok(results[0].events.some(event => {
		return event.type === 'group'
	}))
	assert.deepEqual(results[1].wanted.ac, {
		on: true,
		mode: 'HEAT'
	})

	// Without the setting it starts at once
	assert.equal(run(initialMemory('HEAT'), [[0, {
		room: 23,
		otherPods: busy,
		reported: ac(false, 'HEAT', 'HEAT')
	}]])[0].wanted.ac.on, true)
})

test('sharedOutdoorUnit, live 9 Dec: past the top while another pod heats, the side stays HEAT and nothing can start COOL', () => {
	const heating = [{
		on: true,
		mode: 'HEAT',
		climateReact: null,
		armed: null
	}]
	const [result] = run(initialMemory('HEAT'), [[0, {
		room: 26.8,
		otherPods: heating,
		reported: ac(false, 'HEAT', 'HEAT')
	}]], shared)
	const climateReact = result.wanted.climateReact

	assert.equal(result.wanted.ac.on, false)
	assert.equal(result.memory.direction, 'HEAT', 'the side is not switched to the blocked mode')
	assert.ok(!result.events.some(event => {
		return event.type === 'side'
	}))
	assert.ok(result.events.some(event => {
		return event.type === 'group' && event.reason === 'another pod runs HEAT: no COOL start'
	}))
	assert.ok(!(climateReact.enabled && climateReact.direction === 'COOL' && !climateReact.stopOnly), 'no Climate React setup that starts COOL')
})

test('sharedOutdoorUnit: a side whose mode is blocked is held stop-only, so Climate React cannot start it by itself', () => {
	const heating = [{
		on: true,
		mode: 'HEAT',
		climateReact: null,
		armed: null
	}]
	const lines = rangeThresholds('COOL', RANGE, settings.thresholds)
	const results = run(initialMemory('COOL'), [
		// Inside the range, then past the top: the COOL side stays, its start side empty
		[0, {
			room: 25,
			otherPods: heating,
			reported: ac(false, 'COOL', 'COOL')
		}],
		[1.5, {
			room: 26.8,
			otherPods: heating,
			reported: ac(false, 'COOL', 'COOL')
		}],
		// The other pod stopped: the full COOL setup again, the start once Sensibo holds it
		[3, {
			room: 26.8,
			otherPods: [{
				...heating[0],
				on: false
			}],
			reported: ac(false, 'COOL', 'COOL')
		}]
	], shared)
	const stopOnly = {
		enabled: true,
		direction: 'COOL',
		stopOnly: true,
		low: lines.low,
		high: lines.high
	}

	assert.deepEqual(results[0].wanted.climateReact, stopOnly)
	assert.equal(results[0].wanted.ac.on, false)
	assert.deepEqual(results[1].wanted.climateReact, stopOnly)
	assert.equal(results[1].wanted.ac.on, false)
	assert.equal(results[1].memory.direction, 'COOL')
	assert.ok(results[1].events.some(event => {
		return event.type === 'group'
	}))
	assert.deepEqual(results[2].wanted.climateReact, {
		...stopOnly,
		stopOnly: false
	})
	assert.deepEqual(results[2].wanted.ac, {
		on: true,
		mode: 'COOL'
	})

	// A run in the blocked mode keeps its full setup (Climate React stops it), and without the setting nothing changes
	const running = run(initialMemory('COOL'), [[0, {
		room: 26.8,
		otherPods: heating,
		reported: ac(true, 'COOL', 'COOL')
	}]], shared)[0]

	assert.equal(running.wanted.climateReact.stopOnly, false)
	assert.equal(run(initialMemory('COOL'), [[0, {
		room: 25,
		otherPods: heating,
		reported: ac(false, 'COOL', 'COOL')
	}]])[0].wanted.climateReact.stopOnly, false)
})

describe('sharedOutdoorUnit: startBlocked decides whether a start in a mode is held', () => {
	const heating = {
		name: 'Master Bedroom',
		on: true,
		mode: 'HEAT',
		climateReact: null,
		armed: null
	}

	test('held: another pod runs the opposite mode', () => {
		assert.equal(startBlocked('COOL', null, [heating], true), true)
	})

	test('never held: the setting off, the same mode, a pod off or in FAN or DRY, or this AC already running the mode', () => {
		assert.equal(startBlocked('COOL', null, [heating], false), false)
		assert.equal(startBlocked('HEAT', null, [heating], true), false)
		assert.equal(startBlocked('COOL', null, [{
			...heating,
			on: false
		}], true), false)

		for (const mode of ['FAN', 'DRY']) {
			assert.equal(startBlocked('COOL', null, [{
				...heating,
				mode
			}], true), false, mode)
			assert.equal(startBlocked('HEAT', null, [{
				...heating,
				mode
			}], true), false, mode)
		}

		assert.equal(startBlocked('COOL', 'COOL', [heating], true), false)
		assert.equal(startBlocked('FAN', null, [heating], true), false)
	})
})

describe('sharedOutdoorUnit: manual COOL/HEAT', () => {
	const heating = {
		name: 'Master Bedroom',
		on: true,
		mode: 'HEAT',
		climateReact: null,
		armed: null
	}
	const manualCool = {
		auto: false,
		manualMode: 'COOL',
		manualTarget: 24,
		reported: {
			on: false,
			mode: 'COOL'
		}
	}

	test('a COOL start against a heating pod is held once, and released with a start while the room is above the stop line', () => {
		const results = run(initialMemory(null), [
			[0, {
				...manualCool,
				room: 26,
				otherPods: [heating]
			}],
			[1.5, {
				...manualCool,
				room: 26,
				otherPods: [heating]
			}],
			[3, {
				...manualCool,
				room: 26,
				otherPods: [{
					...heating,
					on: false
				}]
			}]
		], shared)

		assert.deepEqual(results[0].events.filter(event => {
			return event.type === 'hold'
		}), [{
			type: 'hold',
			reason: 'COOL held, Master Bedroom is heating on the shared outdoor unit'
		}])
		assert.equal(results[0].memory.manualHold, 'COOL')
		assert.equal(results[0].wanted.ac, null, 'the hold sends nothing itself')
		assert.equal(results[0].wanted.climateReact, null)
		assert.deepEqual(results[1].events, [], 'logged once per hold')
		assert.deepEqual(results[2].events, [{
			type: 'release',
			reason: 'COOL no longer held'
		}])
		assert.equal(results[2].memory.manualHold, null)
		assert.deepEqual(results[2].wanted.ac, {
			on: true,
			mode: 'COOL'
		})
	})

	test('released with the room already past the stop line: no start, Climate React starts it when the room rises', () => {
		const results = run(initialMemory(null), [
			[0, {
				...manualCool,
				room: 22.5,
				otherPods: [heating]
			}],
			[1.5, {
				...manualCool,
				room: 22.5,
				otherPods: []
			}]
		], shared)

		assert.equal(results[0].memory.manualHold, 'COOL')
		assert.equal(results[1].memory.manualHold, null)
		assert.equal(results[1].wanted.ac, null)
	})

	test('never held: the AC already cooling, the setting off, or the user leaving the mode', () => {
		const running = run(initialMemory(null), [[0, {
			...manualCool,
			room: 26,
			otherPods: [heating],
			reported: {
				on: true,
				mode: 'COOL'
			}
		}]], shared)[0]

		assert.equal(running.memory.manualHold, null)
		assert.equal(running.wanted.ac, null)
		assert.equal(run(initialMemory(null), [[0, {
			...manualCool,
			room: 26,
			otherPods: [heating]
		}]])[0].memory.manualHold, null)

		const left = run(initialMemory(null), [
			[0, {
				...manualCool,
				room: 26,
				otherPods: [heating]
			}],
			[1.5, {
				auto: true,
				room: 26,
				otherPods: []
			}]
		], shared)[1]

		assert.equal(left.memory.manualHold, null)
		assert.ok(!left.events.some(event => {
			return event.type === 'release'
		}), 'leaving the mode is no release')
	})
})

describe('sharedOutdoorUnit: two pods started opposite modes within one refresh, the later run is turned off', () => {
	/**
	 * Another pod heating since `changedAt`
	 * @param {null|number} changedAt
	 * @param {string} id
	 * @returns {Object}
	 */
	const heatingSince = (changedAt, id) => {
		return {
			id,
			name: 'Master Bedroom',
			on: true,
			mode: 'HEAT',
			climateReact: null,
			armed: null,
			changedAt
		}
	}

	test('AUTO: a COOL run that started after the other pod\'s HEAT is turned off and its side held stop-only', () => {
		const [result] = run(initialMemory('COOL'), [[0, {
			podId: 'pod1',
			room: 26.8,
			otherPods: [heatingSince(NOW - 60 * 1000, 'pod2')],
			reported: {
				...ac(true, 'COOL', 'COOL'),
				changedAt: NOW - 30 * 1000
			},
			readingTime: NOW
		}]], shared)

		assert.deepEqual(result.wanted.ac, {
			on: false,
			mode: null
		})
		assert.equal(result.wanted.climateReact.stopOnly, true)
		assert.ok(result.events.some(event => {
			return event.type === 'group' && event.reason === 'Master Bedroom started HEAT first: COOL stopped'
		}))
	})

	test('AUTO: the run that started first goes on; a tie goes to the lower pod id; an unknown start or the setting off stops nothing', () => {
		const step0 = (changedAt, otherChangedAt, podId, otherId, using) => {
			return run(initialMemory('COOL'), [[0, {
				podId,
				room: 26.8,
				otherPods: [heatingSince(otherChangedAt, otherId)],
				reported: {
					...ac(true, 'COOL', 'COOL'),
					changedAt
				}
			}]], using)[0].wanted.ac
		}
		const on = {
			on: true,
			mode: 'COOL'
		}

		assert.deepEqual(step0(NOW - 90 * 1000, NOW - 60 * 1000, 'pod1', 'pod2', shared), on)
		assert.deepEqual(step0(NOW - 60 * 1000, NOW - 60 * 1000, 'pod1', 'pod2', shared), on)
		assert.equal(step0(NOW - 60 * 1000, NOW - 60 * 1000, 'pod2', 'pod1', shared).on, false)
		assert.deepEqual(step0(null, NOW - 60 * 1000, 'pod2', 'pod1', shared), on, 'not known when this run started')
		assert.deepEqual(step0(NOW - 30 * 1000, null, 'pod2', 'pod1', shared), on, 'not known when the other run started')
		assert.deepEqual(step0(NOW - 30 * 1000, NOW - 60 * 1000, 'pod1', 'pod2', settings), on)
	})

	test('manual COOL running after the other pod\'s HEAT is turned off and held', () => {
		const [result] = run(initialMemory(null), [[0, {
			podId: 'pod1',
			auto: false,
			manualMode: 'COOL',
			manualTarget: 24,
			room: 26,
			otherPods: [heatingSince(NOW - 60 * 1000, 'pod2')],
			reported: {
				on: true,
				mode: 'COOL',
				changedAt: NOW - 30 * 1000
			}
		}]], shared)

		assert.deepEqual(result.wanted.ac, {
			on: false,
			mode: null
		})
		assert.equal(result.memory.manualHold, 'COOL')
		assert.deepEqual(result.events.filter(event => {
			return event.type === 'hold'
		}), [{
			type: 'hold',
			reason: 'COOL stopped and held, Master Bedroom started heating first on the shared outdoor unit'
		}])
	})
})

test('manual COOL/HEAT: nothing is AUTO\'s to set', () => {
	const [result] = run(initialMemory('HEAT'), [[0, {
		auto: false,
		manualMode: 'COOL',
		room: 30
	}]])

	assert.equal(result.wanted.ac, null)
	assert.equal(result.wanted.climateReact, null)
})

test('Active off latches the AC off until Sensibo reports it off with Climate React disabled', () => {
	const results = run(initialMemory('HEAT'), [
		[0, {
			room: 23,
			reported: ac(true, 'HEAT', 'HEAT')
		}],
		[1.5, {
			active: false,
			room: 23,
			reported: ac(true, 'HEAT', 'HEAT')
		}],
		[3, {
			active: false,
			room: 23,
			reported: {
				on: false,
				mode: 'HEAT',
				climateReact: {
					...setupFor('HEAT'),
					enabled: false
				}
			}
		}]
	])

	assert.deepEqual(results[1].wanted.ac, {
		on: false,
		mode: null
	})
	assert.equal(results[1].wanted.climateReact.enabled, false)
	assert.equal(results[1].wanted.climateReactEveryRefresh, true)
	assert.equal(results[2].wanted.ac, null, 'released')
	assert.equal(results[2].memory.offLatch, false)
})

test('missed stop: the room keeps rising after a HEAT stop, off is force-sent', () => {
	const script = [[0, {
		room: 25.9,
		reported: ac(true, 'HEAT', 'HEAT')
	}]]

	// Stopped at 26.0; 10 to 20 minutes later the room still rises fast (the IR off was lost)
	for (let minute = 1.5; minute <= 20; minute += 1.5) {
		script.push([minute, {
			room: 26 + Math.max(0, minute - 9) * 0.05,
			reported: ac(false, 'HEAT', 'HEAT')
		}])
	}

	const results = run(initialMemory('HEAT'), script)
	const forced = results.filter(result => {
		return result.wanted.force === 'off'
	})

	assert.ok(forced.length >= 1)
	assert.equal(forced.length, 1, 'checked again only after 30 minutes')
	assert.ok(results.some(result => {
		return result.events.some(event => {
			return event.type === 'force'
		})
	}))
})

test('missed start: a HEAT run that does not move the room logs a would-be force-start', () => {
	const script = []

	for (let minute = 0; minute <= 18; minute += 1.5) {
		script.push([minute, {
			room: 23 - minute * 0.01,
			reported: ac(true, 'HEAT', 'HEAT')
		}])
	}

	const results = run(initialMemory('HEAT'), script)

	assert.ok(results.some(result => {
		return result.events.some(event => {
			return event.type === 'wouldForce' && event.reason === 'missed start'
		})
	}))
	assert.ok(results.every(result => {
		return result.wanted.force === null
	}))
})

test('lastMode follows the mode that ran last and reports changes', () => {
	const results = run(initialMemory(null), [[0, {
		room: 23,
		reported: ac(true, 'HEAT', 'HEAT')
	}]])

	assert.equal(lastMode(results[0].memory), 'HEAT')
	assert.ok(results[0].events.some(event => {
		return event.type === 'lastMode' && event.to === 'HEAT'
	}))
	assert.equal(legacyDirection(results[0].memory), 'HEAT')
})

test('Review Focus 2: alpha.34 memory loads without throwing and a run in progress is kept', () => {
	const alpha34 = {
		version: 1,
		phase: 'ARMED',
		direction: 'HEAT',
		heldUntil: null,
		run: null,
		pending: {
			decision: 'HEAT',
			since: NOW - HOUR,
			last: NOW
		},
		lastRunEnd: {
			COOL: NOW - 5 * 60 * MINUTE,
			HEAT: null
		},
		lastRan: {
			COOL: NOW - 5 * 60 * MINUTE,
			HEAT: NOW - MINUTE
		},
		estimates: [{ base: 22 }],
		tauFits: [],
		readings: [{
			time: NOW - 2 * MINUTE,
			value: 24.5,
			on: true
		}],
		offSince: null,
		acRun: {
			mode: 'HEAT',
			started: NOW - 20 * MINUTE,
			since: NOW - 20 * MINUTE,
			startTemperature: 23.5,
			low: 23.5,
			high: 24.5,
			nextCheck: NOW + 10 * MINUTE,
			starvedSeen: false
		},
		lastStop: null,
		offLatch: false,
		lastStep: NOW - MINUTE,
		lastForcedOff: null
	}
	const memory = migrateMemory(JSON.parse(JSON.stringify(alpha34)), 'HEAT', 'HEAT', NOW)

	assert.equal(memory.version, 2)
	assert.equal(memory.direction, 'HEAT')
	assert.equal(memory.acRun.mode, 'HEAT')
	assert.equal('estimates' in memory, false)

	const [result] = run(memory, [[0, {
		room: 24.6,
		reported: ac(true, 'HEAT', 'HEAT')
	}]])

	assert.deepEqual(result.wanted.ac, {
		on: true,
		mode: 'HEAT'
	}, 'kept running to the top')
	assert.equal(result.memory.acRun.started, NOW - 20 * MINUTE)

	// Nothing usable: the side from state.lastMode, else state.direction
	assert.equal(migrateMemory(null, 'COOL', 'HEAT', NOW).direction, 'HEAT')
	assert.equal(migrateMemory({ version: 7 }, 'COOL', null, NOW).direction, 'COOL')
	assert.equal(migrateMemory('garbage', null, null, NOW).direction, null)
})

test('resumeAfterOutage drops the readings and the last stop, and keeps when each mode ran', () => {
	const [result] = run(initialMemory('HEAT'), [[0, {
		room: 23,
		reported: ac(true, 'HEAT', 'HEAT')
	}]])
	const resumed = resumeAfterOutage(result.memory, NOW + HOUR)

	assert.deepEqual(resumed.readings, [])
	assert.equal(resumed.lastStop, null)
	assert.equal(resumed.lastRan.HEAT, NOW)
	assert.equal(result.memory.readings.length, 1, 'not modified')
})

describe('a pod back from an outage, its readings still settling (observation.settling)', () => {
	const settling = { settling: true }

	test('below the range with the AC off: no start, one wait event saying why', () => {
		const [result] = run(initialMemory('HEAT'), [[0, {
			...settling,
			room: 22,
			reported: ac(false, 'HEAT', 'HEAT')
		}]])

		assert.deepEqual(result.wanted.ac, {
			on: false,
			mode: null
		})
		assert.deepEqual(result.events, [{
			type: 'wait',
			reason: 'no HEAT start until the pod\'s readings settle after it was offline'
		}])
		assert.equal(result.wanted.climateReact.direction, 'HEAT', 'Climate React keeps its side')
	})

	test('no side switch to start the other mode: Climate React stays on the side it holds', () => {
		const memory = {
			...initialMemory('COOL'),
			lastRunEnd: {
				COOL: NOW - 2 * HOUR,
				HEAT: null
			},
			lastRan: {
				COOL: NOW - 2 * HOUR,
				HEAT: null
			}
		}
		const [held] = run(memory, [[0, {
			...settling,
			room: 22,
			reported: ac(false, 'COOL', 'COOL')
		}]])
		const [online] = run(memory, [[0, {
			room: 22,
			reported: ac(false, 'COOL', 'COOL')
		}]])

		assert.equal(held.wanted.climateReact.direction, 'COOL')
		assert.equal(held.memory.direction, 'COOL')
		assert.equal(held.wanted.ac.on, false)
		assert.equal(held.events.some(event => {
			return event.type === 'side'
		}), false)
		assert.equal(online.wanted.climateReact.direction, 'HEAT', 'online, the side switches to start HEAT')
	})

	test('a HEAT run already going continues, and is stopped at the top', () => {
		const results = run(initialMemory('HEAT'), [[0, {
			...settling,
			room: 25,
			reported: ac(true, 'HEAT', 'HEAT')
		}], [1.5, {
			...settling,
			room: 26,
			reported: ac(true, 'HEAT', 'HEAT')
		}]])

		assert.deepEqual(results[0].wanted.ac, {
			on: true,
			mode: 'HEAT'
		})
		assert.deepEqual(results[1].wanted.ac, {
			on: false,
			mode: null
		})
	})

	test('once the readings have settled the start follows', () => {
		const results = run(initialMemory('HEAT'), [[0, {
			...settling,
			room: 22,
			reported: ac(false, 'HEAT', 'HEAT')
		}], [1.5, {
			room: 22.5,
			reported: ac(false, 'HEAT', 'HEAT')
		}]])

		assert.equal(results[0].wanted.ac.on, false)
		assert.deepEqual(results[1].wanted.ac, {
			on: true,
			mode: 'HEAT'
		})
	})

	test('the missed stop still force-sends off', () => {
		const script = [[0, {
			...settling,
			room: 25.9,
			reported: ac(true, 'HEAT', 'HEAT')
		}]]

		for (let minute = 1.5; minute <= 20; minute += 1.5) {
			script.push([minute, {
				...settling,
				room: 26 + Math.max(0, minute - 9) * 0.05,
				reported: ac(false, 'HEAT', 'HEAT')
			}])
		}

		const forced = run(initialMemory('HEAT'), script).filter(result => {
			return result.wanted.force === 'off'
		})

		assert.equal(forced.length, 1)
	})

	test('no missed-start force-start, even with force-starts armed', () => {
		const script = []

		for (let minute = 0; minute <= 18; minute += 1.5) {
			script.push([minute, {
				...settling,
				room: 23 - minute * 0.01,
				reported: ac(true, 'HEAT', 'HEAT')
			}])
		}

		const results = run(initialMemory('HEAT'), script, {
			...settings,
			armForces: {
				off: true,
				start: true
			}
		})

		assert.ok(results.every(result => {
			return result.wanted.force === null && !result.events.some(event => {
				return event.type === 'force' || event.type === 'wouldForce'
			})
		}))
	})

	test('the user\'s Active off is honored and latched', () => {
		const [result] = run({
			...initialMemory('HEAT'),
			lastActive: true
		}, [[0, {
			...settling,
			active: false,
			room: 22,
			reported: ac(true, 'HEAT', 'HEAT')
		}]])

		assert.deepEqual(result.wanted.ac, {
			on: false,
			mode: null
		})
		assert.equal(result.memory.offLatch, true)
	})

	test('manual COOL/HEAT is not affected: a held start is still started on release', () => {
		const heating = {
			name: 'Master Bedroom',
			on: true,
			mode: 'HEAT',
			climateReact: null,
			armed: null
		}
		const manualCool = {
			auto: false,
			manualMode: 'COOL',
			manualTarget: 24,
			room: 26,
			reported: {
				on: false,
				mode: 'COOL'
			}
		}
		const script = settle => {
			return [[0, {
				...manualCool,
				settling: settle,
				otherPods: [heating]
			}], [1.5, {
				...manualCool,
				settling: settle,
				otherPods: [{
					...heating,
					on: false
				}]
			}]]
		}

		assert.deepEqual(run(initialMemory(null), script(true), shared), run(initialMemory(null), script(false), shared))
		assert.deepEqual(run(initialMemory(null), script(true), shared)[1].wanted.ac, {
			on: true,
			mode: 'COOL'
		})
	})
})

test('climateReactMatches: thresholds within tolerance, same direction and states', () => {
	const wanted = {
		enabled: true,
		direction: 'HEAT',
		stopOnly: false,
		low: 24,
		high: 26
	}

	assert.equal(climateReactMatches(setupFor('HEAT'), wanted, false), true)
	assert.equal(climateReactMatches(setupFor('COOL'), wanted, false), false)
	assert.equal(climateReactMatches({
		...setupFor('HEAT'),
		low: 24.1
	}, wanted, false), false)
	assert.equal(climateReactMatches({
		...setupFor('HEAT'),
		low: 24.1
	}, wanted, true), true)
	assert.equal(climateReactMatches(null, {
		...wanted,
		enabled: false
	}, false), true)
})

test('the offset shifts both lines', () => {
	const offset = {
		...settings,
		thresholds: {
			usesFahrenheit: false,
			offset: 0.5
		}
	}
	const [result] = run(initialMemory('HEAT'), [[0, {
		room: 24.2,
		reported: ac(false, 'HEAT', 'HEAT')
	}]], offset)

	assert.equal(result.wanted.climateReact.low, 24.5)
	assert.equal(result.wanted.climateReact.high, 26.5)
	assert.equal(result.wanted.ac.on, false, 'Climate React differs from Sensibo\'s: the start waits for it')
	assert.ok(result.events.some(event => {
		return event.type === 'wait'
	}))
})

test('step is pure: deep-frozen memory and observation are not modified', () => {
	/**
	 * @param {any} value
	 * @returns {any}
	 */
	const freeze = value => {
		if (value && typeof value === 'object') {
			Object.values(value).forEach(freeze)
			Object.freeze(value)
		}

		return value
	}
	const [first] = run(initialMemory('HEAT'), [[0, {
		room: 23,
		reported: ac(true, 'HEAT', 'HEAT')
	}]])
	const memory = freeze(JSON.parse(JSON.stringify(first.memory)))
	const seen = freeze(observation(NOW + 1.5 * MINUTE, {
		room: 26.5,
		reported: ac(false, 'HEAT', 'HEAT')
	}))

	assert.doesNotThrow(() => {
		return step(memory, seen, settings, NOW + 1.5 * MINUTE)
	})
	assert.doesNotThrow(() => {
		return step(memory, seen, settings, NOW + 20 * MINUTE)
	})
})

test('a reading is kept once, and only the last 30 minutes', () => {
	const script = []

	for (let minute = 0; minute <= 60; minute += 1.5) {
		script.push([minute, {
			room: 25,
			readingTime: NOW + Math.floor(minute / 3) * 3 * MINUTE,
			reported: ac(false, 'HEAT', 'HEAT')
		}])
	}

	const results = run(initialMemory('HEAT'), script)
	const { readings } = results[results.length - 1].memory

	assert.ok(readings.length <= 11)
	assert.equal(new Set(readings.map(reading => {
		return reading.time
	})).size, readings.length)
})

test('switching into AUTO inside the range: an AC that is off stays off, on either side and on a line', () => {
	for (const side of /** @type {const} */ (['HEAT', 'COOL'])) {
		for (const room of [24, 25, 26]) {
			const [result] = run(initialMemory(side), [[0, {
				room,
				userTransition: true,
				reported: {
					on: false,
					mode: side,
					climateReact: null
				}
			}]])

			assert.deepEqual(result.wanted.ac, {
				on: false,
				mode: null
			}, `${side} side, room ${room}`)
		}
	}
})

test('switching into AUTO inside the range: a running HEAT or COOL runs on to the far end of the range', () => {
	for (const [mode, rooms, stop] of /** @type {const} */ ([['HEAT', [24.2, 25, 25.9], 26], ['COOL', [25.8, 25, 24.1], 24]])) {
		const script = rooms.map((room, index) => {
			return [index * 1.5, {
				room,
				userTransition: index === 0,
				reported: {
					on: true,
					mode,
					climateReact: null
				}
			}]
		})
		const results = run(initialMemory(mode), [...script, [rooms.length * 1.5, {
			room: stop,
			reported: {
				on: true,
				mode,
				climateReact: null
			}
		}]])

		for (const [index, room] of rooms.entries()) {
			assert.deepEqual(results[index].wanted.ac, {
				on: true,
				mode
			}, `${mode} at ${room}`)
		}

		assert.deepEqual(results.at(-1).wanted.ac, {
			on: false,
			mode: null
		}, `${mode} at ${stop}`)
	}
})

test('an AC running FAN or DRY in AUTO is turned off inside the range, and started in the mode past a line', () => {
	for (const mode of ['FAN', 'DRY']) {
		const [inside] = run(initialMemory('HEAT'), [[0, {
			room: 25,
			userTransition: true,
			reported: {
				on: true,
				mode,
				climateReact: null
			}
		}]])

		assert.deepEqual(inside.wanted.ac, {
			on: false,
			mode: null
		}, mode)

		for (const [room, wanted] of /** @type {const} */ ([[23.5, 'HEAT'], [26.5, 'COOL']])) {
			const [past] = run(initialMemory(null), [[0, {
				room,
				reported: {
					on: true,
					mode,
					climateReact: null
				}
			}]])

			assert.deepEqual(past.wanted.ac, {
				on: true,
				mode: wanted
			}, `${mode} at ${room}`)
		}
	}
})

test('Active off: the AC is wanted off whatever it runs, and Climate React disabled', () => {
	for (const mode of ['HEAT', 'COOL', 'FAN']) {
		const results = run(initialMemory('HEAT'), [[0, {
			room: 23,
			reported: {
				on: true,
				mode,
				climateReact: setupFor('HEAT')
			}
		}], [1.5, {
			active: false,
			room: 23,
			reported: {
				on: true,
				mode,
				climateReact: setupFor('HEAT')
			}
		}]])

		assert.deepEqual(results[1].wanted.ac, {
			on: false,
			mode: null
		}, mode)
		assert.equal(results[1].wanted.climateReact.enabled, false)
	}
})

describe('autoStopInsideRange', () => {
	const stopping = {
		...settings,
		stopInsideRange: true
	}
	const heating = {
		on: true,
		mode: 'HEAT',
		climateReact: null
	}
	const cases = /** @type {const} */ ([
		['the user switches into AUTO', { userTransition: true }],
		['the range changes during the run', {
			userTransition: true,
			range: {
				low: 23,
				high: 25.5
			}
		}],
		['the plugin\'s first step after a start', { firstStep: true }]
	])

	for (const [name, trigger] of cases) {
		test(`${name}: on, a HEAT run with the room inside the range is turned off; off, it runs on`, () => {
			const script = [[0, {
				room: 24.8,
				reported: heating,
				...trigger
			}], [1.5, {
				room: 24.9,
				reported: heating,
				...(trigger.range ? { range: trigger.range } : {})
			}]]
			const on = run(initialMemory('HEAT'), script, stopping)
			const off = run(initialMemory('HEAT'), script)

			assert.deepEqual(on[0].wanted.ac, {
				on: false,
				mode: null
			})
			assert.ok(on[0].events.some(event => {
				return event.type === 'stop'
			}))
			// Held while Sensibo still reports the run
			assert.deepEqual(on[1].wanted.ac, {
				on: false,
				mode: null
			})
			assert.deepEqual(off.map(result => {
				return result.wanted.ac
			}), [{
				on: true,
				mode: 'HEAT'
			}, {
				on: true,
				mode: 'HEAT'
			}])
		})
	}

	test('a COOL run is turned off the same way, on a line too', () => {
		const [result] = run(initialMemory('COOL'), [[0, {
			room: 26,
			userTransition: true,
			reported: {
				on: true,
				mode: 'COOL',
				climateReact: null
			}
		}]], stopping)

		assert.deepEqual(result.wanted.ac, {
			on: false,
			mode: null
		})
	})

	test('a run AUTO started itself under an unchanged range runs on to the far end', () => {
		const results = run(initialMemory('HEAT'), [[0, {
			room: 23.8,
			reported: ac(false, 'HEAT', 'HEAT')
		}], [1.5, {
			room: 24.5,
			reported: ac(true, 'HEAT', 'HEAT')
		}], [3, {
			room: 25.5,
			reported: ac(true, 'HEAT', 'HEAT')
		}], [4.5, {
			room: 26,
			reported: ac(true, 'HEAT', 'HEAT')
		}]], stopping)

		assert.deepEqual(results.map(result => {
			return result.wanted.ac.on
		}), [true, true, true, false])
	})

	test('a run with the room past its own start line goes on (rule 1), and is not stopped later inside the range', () => {
		const results = run(initialMemory('HEAT'), [[0, {
			room: 23.5,
			userTransition: true,
			reported: heating
		}], [1.5, {
			room: 24.5,
			reported: heating
		}]], stopping)

		assert.deepEqual(results.map(result => {
			return result.wanted.ac
		}), [{
			on: true,
			mode: 'HEAT'
		}, {
			on: true,
			mode: 'HEAT'
		}])
	})

	test('the stop ends once Sensibo reports the AC off; the room falling below the range then heats again', () => {
		const results = run(initialMemory('HEAT'), [[0, {
			room: 24.8,
			userTransition: true,
			reported: heating
		}], [1.5, {
			room: 24.6,
			reported: {
				on: false,
				mode: 'HEAT',
				climateReact: null
			}
		}], [20, {
			room: 23.8,
			reported: {
				on: false,
				mode: 'HEAT',
				climateReact: null
			}
		}]], stopping)

		assert.equal(results[0].wanted.ac.on, false)
		assert.equal(results[1].memory.stopRun, null)
		assert.deepEqual(results[2].wanted.ac, {
			on: true,
			mode: 'HEAT'
		})
	})

	test('a switch seen with a stale reading is decided at the next usable one', () => {
		const results = run(initialMemory('HEAT'), [[0, {
			room: 24.8,
			readingTime: NOW - 20 * MINUTE,
			userTransition: true,
			reported: heating
		}], [1.5, {
			room: 24.8,
			reported: heating
		}]], stopping)

		assert.deepEqual(results[0].wanted.ac, {
			on: true,
			mode: 'HEAT'
		}, 'left as reported')
		assert.equal(results[0].memory.stopPending, true)
		assert.equal(results[1].wanted.ac.on, false)
	})

	test('off (missing or false) is today\'s behavior exactly, and keeps nothing in memory', () => {
		const script = [[0, {
			room: 24.8,
			userTransition: true,
			firstStep: true,
			reported: heating
		}], [1.5, {
			room: 25.5,
			reported: heating
		}], [3, {
			room: 26,
			reported: heating
		}]]
		const missing = run(initialMemory('HEAT'), script)
		const disabled = run(initialMemory('HEAT'), script, {
			...settings,
			stopInsideRange: false
		})

		assert.deepEqual(disabled, missing)
		assert.deepEqual(missing.map(result => {
			return [result.wanted.ac.on, result.memory.stopPending, result.memory.stopRun]
		}), [[true, false, null], [true, false, null], [false, false, null]])
	})

	test('the stop and its pending switch survive a save and restore', () => {
		const [stopped] = run(initialMemory('HEAT'), [[0, {
			room: 24.8,
			userTransition: true,
			reported: heating
		}]], stopping)
		const restored = migrateMemory(JSON.parse(JSON.stringify(stopped.memory)), 'HEAT', 'HEAT', NOW + MINUTE)

		assert.equal(restored.stopRun, 'HEAT')
		assert.equal(restored.stopPending, false)
	})
})
