import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
	currentEstimate, initialMemory, legacyDirection, migrateMemory, startAllowed, step
} from '../homekit/autoPolicy.js'

const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
const NOW = Date.parse('2026-12-05T10:00:00Z')
const READING = 90 * 1000
const settings = {
	thresholds: {
		usesFahrenheit: false,
		overshoot: 1,
		restartDrift: 0,
		offset: 0
	},
	shortTermRun: false,
	// Rev 14 item 43: off in alpha.18
	sharedOutdoorUnit: false,
	armForces: false
}
// With the shared outdoor unit rule on (item 40, behind the flag)
const shared = {
	...settings,
	sharedOutdoorUnit: true
}
// Force-sends armed, as they will be once a night of alpha.18 logs is checked
const armed = {
	...settings,
	armForces: true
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
		target: 25,
		room: 25,
		readingTime: time,
		userTransition: false,
		otherPods: [],
		...overrides,
		reported: {
			on: false,
			mode: 'COOL',
			climateReact: null,
			// Enabled whenever a setup is reported, unless a test says otherwise (a foreign setup reports null)
			climateReactEnabled: !!overrides.reported?.climateReact,
			...overrides.reported
		}
	}
}

/**
 * A fresh estimate formed at `time`
 * @param {number} base
 * @param {number} sigma
 * @param {number} time
 * @returns {import('../homekit/baseTemperature.js').BaseEstimate}
 */
function estimate(base, sigma, time) {
	return {
		base,
		sigma,
		statVariance: sigma ** 2,
		tauTerm: 0,
		slope: 0,
		time,
		paused: 0,
		source: 'level',
		segmentStart: time
	}
}

/**
 * Memory in a phase, with overrides
 * @param {Object} overrides
 * @returns {import('../homekit/autoPolicy.js').Memory}
 */
function memoryWith(overrides) {
	return {
		...initialMemory(null),
		...overrides
	}
}

/**
 * Step every 90 s from `from` to `to`, with the observation `at(time)` returns
 * @param {import('../homekit/autoPolicy.js').Memory} memory
 * @param {number} from
 * @param {number} to
 * @param {(time: number) => Object} at
 * @param {Object} options
 * @returns {{memory: Object, wanted: Object, events: Object[], history: {time: number, memory: Object, wanted: Object, events: Object[]}[]}}
 */
function run(memory, from, to, at, options) {
	let current = memory
	let result = null
	const history = []

	for (let time = from; time <= to; time += READING) {
		result = step(current, observation(time, at(time)), options, time)
		current = result.memory
		history.push({
			time,
			...result
		})
	}

	return {
		...result,
		history
	}
}

/**
 * Readings from `from` to `to` moving at `slope` °C/h from `start`
 * @param {number} start
 * @param {number} slope
 * @param {number} from
 * @returns {(time: number) => number}
 */
function ramp(start, slope, from) {
	return time => {
		return start + slope * (time - from) / HOUR
	}
}

test('migration: HEAT/COOL becomes ARMED, null UNDECIDED, and invalid timers count as expired', () => {
	assert.equal(migrateMemory(undefined, 'HEAT', NOW).phase, 'ARMED')
	assert.equal(migrateMemory(undefined, 'HEAT', NOW).direction, 'HEAT')
	assert.equal(migrateMemory(undefined, 'COOL', NOW).direction, 'COOL')
	assert.equal(migrateMemory(undefined, null, NOW).phase, 'UNDECIDED')
	assert.equal(migrateMemory({ version: 7 }, null, NOW).phase, 'UNDECIDED')
	assert.equal(migrateMemory({
		version: 1,
		phase: 'BOGUS'
	}, 'COOL').phase, 'ARMED')

	const migrated = migrateMemory({
		version: 1,
		phase: 'HELD',
		direction: 'HEAT',
		heldUntil: 'tomorrow',
		cooldownUntil: { COOL: Number.NaN },
		lastRunEnd: null,
		estimates: 'none'
	}, null)

	assert.equal(migrated.phase, 'HELD')
	assert.equal(migrated.heldUntil, null)
	assert.deepEqual(migrated.cooldownUntil, {
		COOL: null,
		HEAT: null
	})
	assert.deepEqual(migrated.lastRunEnd, {
		COOL: null,
		HEAT: null
	})
	assert.deepEqual(migrated.estimates, [])
	assert.equal(migrateMemory({
		version: 1,
		phase: 'ARMED',
		direction: null
	}, null).phase, 'UNDECIDED')
	assert.equal(migrateMemory({
		version: 1,
		phase: 'RUN',
		direction: 'HEAT',
		run: null
	}, null).phase, 'ARMED')
	// Plain JSON survives a round trip
	assert.deepEqual(JSON.parse(JSON.stringify(migrated)), migrated)

	// An expired-by-invalidity heldUntil ends HELD at once
	const result = step(migrated, observation(NOW, { room: 25.5 }), settings, NOW)

	assert.equal(result.memory.phase, 'ARMED')
	assert.equal(result.memory.direction, 'HEAT')
})

test('legacyDirection keeps state.direction meaningful for a rollback', () => {
	assert.equal(legacyDirection(memoryWith({
		phase: 'ARMED',
		direction: 'COOL'
	})), 'COOL')
	assert.equal(legacyDirection(memoryWith({
		phase: 'HELD',
		direction: 'HEAT'
	})), 'HEAT')
	assert.equal(legacyDirection(memoryWith({ phase: 'REST' })), null)
	assert.equal(legacyDirection(memoryWith({ phase: 'UNDECIDED' })), null)
})

test('step does not modify the memory it is given', () => {
	const memory = memoryWith({
		phase: 'ARMED',
		direction: 'HEAT'
	})
	const copy = structuredClone(memory)

	step(memory, observation(NOW, { room: 23 }), settings, NOW)
	assert.deepEqual(memory, copy)
})

test('rule 1: not active closes an open RUN, records its end, and wants the AC and Climate React off', () => {
	const memory = memoryWith({
		phase: 'RUN',
		direction: 'HEAT',
		run: {
			direction: 'COOL',
			start: NOW - 5 * MINUTE,
			preSlope: 0,
			landedAt: NOW - 4 * MINUTE,
			acStart: NOW - 3 * MINUTE,
			acStartTemperature: 27,
			resent: false
		},
		lastActive: true
	})
	const result = step(memory, observation(NOW, {
		active: false,
		room: 26.5,
		reported: {
			on: true,
			mode: 'COOL'
		}
	}), settings, NOW)

	assert.equal(result.memory.phase, 'ARMED')
	assert.equal(result.memory.direction, 'HEAT')
	assert.equal(result.memory.run, null)
	assert.equal(result.memory.lastRunEnd.COOL, NOW)
	assert.equal(result.memory.cooldownUntil.COOL, null)
	// Rev 9 item 13: the user's Active off holds the AC off until Sensibo reports it off once, then leaves it alone
	assert.deepEqual(result.wanted.ac, {
		on: false,
		mode: null
	})
	assert.equal(result.wanted.climateReact.enabled, false)

	const after = step(result.memory, observation(NOW + READING, {
		active: false,
		room: 26.4
	}), settings, NOW + READING)

	assert.equal(after.wanted.ac, null)
	assert.equal(after.wanted.climateReact.enabled, false)
	assert.equal(step(after.memory, observation(NOW + 2 * READING, {
		active: false,
		reported: {
			on: true,
			mode: 'HEAT'
		}
	}), settings, NOW + 2 * READING).wanted.ac, null)
})

test('rev 13 item 36: the Active off latch holds until Sensibo reports the AC off and Climate React disabled', () => {
	const latched = step(memoryWith({
		phase: 'ARMED',
		direction: 'HEAT',
		lastActive: true
	}), observation(NOW, {
		active: false,
		reported: {
			on: true,
			mode: 'HEAT',
			climateReactEnabled: true
		}
	}), settings, NOW)

	assert.equal(latched.memory.offLatch, true)

	// Off, but Climate React (a foreign setup, so no shape) is still enabled and would start it again
	const foreign = step(latched.memory, observation(NOW + READING, {
		active: false,
		reported: {
			on: false,
			mode: 'HEAT',
			climateReact: null,
			climateReactEnabled: true
		}
	}), settings, NOW + READING)

	assert.equal(foreign.memory.offLatch, true)
	assert.deepEqual(foreign.wanted.ac, {
		on: false,
		mode: null
	})
	assert.equal(foreign.wanted.climateReact.enabled, false)

	const cleared = step(foreign.memory, observation(NOW + 2 * READING, {
		active: false,
		reported: {
			on: false,
			mode: 'HEAT',
			climateReactEnabled: false
		}
	}), settings, NOW + 2 * READING)

	assert.equal(cleared.memory.offLatch, false)
	assert.equal(cleared.wanted.ac, null)
})

test('not active: a stop lost after the user\'s Active off is looked for (log-only) for 45 minutes', () => {
	// Sensibo reports off after the Active off, but the AC keeps cooling
	const room = ramp(26, -2, NOW)
	const result = run(memoryWith({
		phase: 'ARMED',
		direction: 'COOL',
		lastActive: true,
		// Where the room settles on its own: above it, so falling 2 °C/h is the AC
		estimates: [estimate(27, 0.3, NOW - 10 * MINUTE)],
		acRun: {
			mode: 'COOL',
			since: NOW - 30 * MINUTE,
			startTemperature: 27,
			low: 26,
			high: 27,
			nextCheck: NOW,
			starvedSeen: false
		}
	}), NOW, NOW + 60 * MINUTE, time => {
		return {
			active: false,
			room: room(time)
		}
	}, settings)
	const would = result.history.filter(entry => {
		return entry.events.some(event => {
			return event.type === 'wouldForce'
		})
	})

	assert.ok(would.length >= 1 && would.every(entry => {
		return entry.time - NOW <= 45 * MINUTE && entry.wanted.force === null && entry.wanted.ac === null
	}), JSON.stringify(would.map(entry => {
		return (entry.time - NOW) / MINUTE
	})))
})

test('rule 1: manual COOL/HEAT is left as shipped and becomes the direction AUTO resumes from', () => {
	const result = step(memoryWith({ phase: 'REST' }), observation(NOW, {
		auto: false,
		manualMode: 'COOL'
	}), settings, NOW)

	assert.equal(result.wanted.ac, null)
	assert.equal(result.wanted.climateReact, null)
	assert.equal(result.memory.phase, 'ARMED')
	assert.equal(result.memory.direction, 'COOL')
})

test('rule 2: a user transition with a fresh estimate follows it at once', () => {
	const heat = [estimate(22, 0.3, NOW - 10 * MINUTE)]

	for (const phase of ['ARMED', 'HELD']) {
		const result = step(memoryWith({
			phase,
			direction: 'COOL',
			heldUntil: NOW + 30 * MINUTE,
			estimates: heat
		}), observation(NOW, {
			room: 24,
			userTransition: true
		}), settings, NOW)

		assert.equal(result.memory.phase, 'ARMED', phase)
		assert.equal(result.memory.direction, 'HEAT', phase)
		assert.equal(result.memory.heldUntil, null)
		assert.equal(result.memory.lastUserTransition, NOW)
		// Past start (25). Rev 13 item 35 replaces "on in HEAT within the same refresh": the same refresh wants Climate
		// React set up for HEAT (written first), and the AC starts in HEAT once Sensibo reports that setup
		assert.deepEqual(result.wanted.ac, {
			on: false,
			mode: null
		})
		assert.equal(result.wanted.climateReact.direction, 'HEAT')
		assert.equal(step(result.memory, observation(NOW + READING, {
			room: 24,
			reported: {
				climateReact: {
					direction: 'HEAT',
					stopOnly: false
				}
			}
		}), settings, NOW + READING).wanted.ac.mode, 'HEAT')
	}

	const rest = step(memoryWith({
		phase: 'ARMED',
		direction: 'COOL',
		estimates: [estimate(25, 0.2, NOW - 10 * MINUTE)]
	}), observation(NOW, { userTransition: true }), settings, NOW)

	assert.equal(rest.memory.phase, 'REST')
})

test('rule 2: an UNSURE estimate keeps d in ARMED, HELD and RUN, and takes the lean in REST and UNDECIDED', () => {
	const unsure = [estimate(24.4, 0.6, NOW - 10 * MINUTE)]
	const kept = step(memoryWith({
		phase: 'ARMED',
		direction: 'COOL',
		estimates: unsure
	}), observation(NOW, { userTransition: true }), settings, NOW)

	assert.equal(kept.memory.direction, 'COOL')

	for (const phase of ['REST', 'UNDECIDED']) {
		const leaned = step(memoryWith({
			phase,
			estimates: unsure
		}), observation(NOW, { userTransition: true }), settings, NOW)

		assert.equal(leaned.memory.phase, 'ARMED', phase)
		assert.equal(leaned.memory.direction, 'HEAT', phase)
	}

	const fromRun = step(memoryWith({
		phase: 'RUN',
		direction: 'HEAT',
		run: {
			direction: 'COOL',
			start: NOW - 5 * MINUTE,
			preSlope: 0,
			landedAt: null,
			acStart: null,
			acStartTemperature: null,
			resent: false
		},
		estimates: unsure
	}), observation(NOW, {
		room: 26.5,
		userTransition: true
	}), settings, NOW)

	assert.equal(fromRun.memory.phase, 'ARMED')
	assert.equal(fromRun.memory.direction, 'HEAT')
	assert.equal(fromRun.memory.lastRunEnd.COOL, NOW)
})

test('rule 2: with no estimate ARMED keeps d, unless the room guard says reverse; REST uses the room rule', () => {
	const target = step(memoryWith({
		phase: 'ARMED',
		direction: 'HEAT'
	}), observation(NOW, {
		target: 20,
		room: 22,
		userTransition: true
	}), settings, NOW)

	assert.equal(target.memory.direction, 'HEAT')
	// The new target moves Climate React within the same refresh
	assert.equal(target.wanted.climateReact.low, 20)
	assert.equal(target.wanted.climateReact.high, 21)
	assert.equal(target.wanted.ac.on, false)

	// The room rising past 22 (center 20 + HEAT's overshoot 1 + 1) with the AC off for 30 minutes: the guard reverses
	// to COOL
	const rising = run(memoryWith({
		phase: 'ARMED',
		direction: 'HEAT'
	}), NOW - 30 * MINUTE, NOW, time => {
		return {
			target: time === NOW ? 20 : 25,
			room: 22 + (time - NOW + 15 * MINUTE) / HOUR,
			userTransition: time === NOW
		}
	}, settings)

	assert.equal(rising.memory.direction, 'COOL')

	const cold = step(memoryWith({ phase: 'REST' }), observation(NOW, {
		room: 22,
		userTransition: true
	}), settings, NOW)

	assert.equal(cold.memory.phase, 'ARMED')
	assert.equal(cold.memory.direction, 'HEAT')

	const near = step(memoryWith({ phase: 'REST' }), observation(NOW, {
		room: 24.5,
		userTransition: true
	}), settings, NOW)

	assert.equal(near.memory.phase, 'REST')
})

/**
 * Memory with an open RUN(COOL) against ARMED(HEAT)
 * @param {Object} overrides  for the run
 * @param {Object} memory     for the memory
 * @returns {Object}
 */
function inRun(overrides, memory) {
	return memoryWith({
		phase: 'RUN',
		direction: 'HEAT',
		run: {
			direction: 'COOL',
			start: NOW - 10 * MINUTE,
			preSlope: 0,
			landedAt: NOW - 9 * MINUTE,
			acStart: NOW - 8 * MINUTE,
			acStartTemperature: 27.5,
			resent: false,
			...overrides
		},
		...memory
	})
}

const runningCool = {
	on: true,
	mode: 'COOL',
	climateReact: {
		direction: 'COOL',
		stopOnly: true
	}
}

test('rule 3: a RUN that reaches the center ends without a cooldown and holds d for an hour', () => {
	const result = step(inRun({}, {}), observation(NOW, {
		room: 24.9,
		reported: runningCool
	}), settings, NOW)

	assert.equal(result.memory.phase, 'HELD')
	assert.equal(result.memory.direction, 'HEAT')
	assert.equal(result.memory.heldUntil, NOW + HOUR)
	assert.equal(result.memory.lastRunEnd.COOL, NOW)
	assert.equal(result.memory.cooldownUntil.COOL, null)
	assert.equal(result.wanted.ac.on, false)
	assert.equal(result.wanted.climateReact.enabled, false)

	// Sensibo reporting off within 0.5 °C of the center is a normal end too
	const nearly = step(inRun({}, {}), observation(NOW, {
		room: 25.4,
		reported: {
			...runningCool,
			on: false
		}
	}), settings, NOW)

	assert.equal(nearly.memory.phase, 'HELD')
	assert.equal(nearly.memory.cooldownUntil.COOL, null)
})

test('rule 3: the cap, another pod heating, Climate React not landing and Sensibo reporting off abort with a 2 h cooldown', () => {
	const cases = [
		[inRun({ start: NOW - 45 * MINUTE }, {}), { reported: runningCool }],
		[inRun({}, {}), {
			reported: runningCool,
			otherPods: [{
				on: true,
				mode: 'HEAT',
				climateReact: null
			}]
		}],
		[inRun({
			start: NOW - 6 * MINUTE,
			landedAt: null,
			acStart: null
		}, {}), {}],
		[inRun({}, {}), {
			reported: {
				...runningCool,
				on: false
			}
		}]
	]

	for (const [memory, overrides] of cases) {
		const result = step(memory, observation(NOW, {
			room: 27,
			...overrides
		}), settings, NOW)

		assert.equal(result.memory.phase, 'HELD', JSON.stringify(result.events))
		assert.equal(result.memory.cooldownUntil.COOL, NOW + 2 * HOUR)
		assert.equal(result.memory.lastRunEnd.COOL, NOW)
	}
})

test('rule 3: no progress sends the start once more at minute 10, then aborts at minute 15', () => {
	const memory = inRun({
		start: NOW - 11 * MINUTE,
		acStart: NOW - 10 * MINUTE,
		acStartTemperature: 27,
		preSlope: -0.6
	}, {})
	// 0.2 °C cooler, but the room was already falling 0.6 °C/h: no progress beyond that
	const resend = step(memory, observation(NOW, {
		room: 26.8,
		reported: runningCool
	}), settings, NOW)

	assert.equal(resend.memory.phase, 'RUN')
	assert.equal(resend.wanted.force, 'start')
	assert.equal(resend.memory.run.resent, true)

	const again = step(resend.memory, observation(NOW + READING, {
		room: 26.8,
		reported: runningCool
	}), settings, NOW + READING)

	assert.equal(again.wanted.force, null)

	const abort = step(again.memory, observation(NOW + 5 * MINUTE, {
		room: 26.7,
		reported: runningCool
	}), settings, NOW + 5 * MINUTE)

	assert.equal(abort.memory.phase, 'HELD')
	assert.equal(abort.memory.cooldownUntil.COOL, NOW + 5 * MINUTE + 2 * HOUR)
})

// Rev 9 item 16 made the COOL estimate stale when RUN(COOL) reached the center (24.9); rev 10 item 23 adds the band
test('rule 3: any end goes to ARMED of a sustained HEAT/COOL decision', () => {
	const result = step(inRun({}, {
		estimates: [estimate(29, 0.3, NOW - 5 * MINUTE)],
		pending: {
			decision: 'COOL',
			since: NOW - 40 * MINUTE
		}
	}), observation(NOW, {
		room: 24.9,
		reported: runningCool
	}), settings, NOW)

	assert.equal(result.memory.phase, 'ARMED')
	assert.equal(result.memory.direction, 'COOL')
})

test('rule 4: HELD ends at heldUntil in ARMED of the sustained decision, else ARMED(d)', () => {
	const held = memoryWith({
		phase: 'HELD',
		direction: 'HEAT',
		heldUntil: NOW + MINUTE
	})

	assert.equal(step(held, observation(NOW, {}), settings, NOW).memory.phase, 'HELD')

	const ended = step(held, observation(NOW + MINUTE, {}), settings, NOW + MINUTE)

	assert.equal(ended.memory.phase, 'ARMED')
	assert.equal(ended.memory.direction, 'HEAT')

	const sustained = step({
		...held,
		estimates: [estimate(29, 0.3, NOW - 5 * MINUTE)],
		pending: {
			decision: 'COOL',
			since: NOW - 40 * MINUTE
		}
	}, observation(NOW + MINUTE, {}), settings, NOW + MINUTE)

	assert.equal(sustained.memory.direction, 'COOL')

	// A heldUntil further away than HELD ever lasts is invalid: expired
	assert.equal(step({
		...held,
		heldUntil: NOW + 5 * HOUR
	}, observation(NOW, {}), settings, NOW).memory.phase, 'ARMED')
})

test('rule 5: the opposite decision switches ARMED only once sustained for 30 minutes', () => {
	const memory = memoryWith({
		phase: 'ARMED',
		direction: 'HEAT',
		estimates: [estimate(28, 0.3, NOW)]
	})
	const result = run(memory, NOW, NOW + 31 * MINUTE, () => {
		return { room: 25.5 }
	}, settings)
	const switched = result.history.find(entry => {
		return entry.memory.direction === 'COOL'
	})

	assert.ok(switched, 'never switched')
	assert.ok(switched.time - NOW >= 30 * MINUTE && switched.time - NOW < 30 * MINUTE + 2 * READING, `${(switched.time - NOW) / MINUTE} min`)

	// A different decision in between restarts the clock
	const flipped = run(memory, NOW, NOW + 31 * MINUTE, time => {
		return {
			room: 25.5,
			target: time === NOW + 15 * MINUTE ? 30 : 25
		}
	}, settings)

	assert.equal(flipped.memory.direction, 'HEAT')

	// Rev 10 item 24: REST also needs its decision held across 2 separate AC-off stretches
	const restMemory = memoryWith({
		phase: 'ARMED',
		direction: 'HEAT',
		estimates: [estimate(25, 0.2, NOW)]
	})
	const oneStretch = run(restMemory, NOW, NOW + 31 * MINUTE, () => {
		return { room: 25.5 }
	}, settings)

	assert.equal(oneStretch.memory.phase, 'ARMED')

	// The second stretch follows a short COOL blip: since rev 13 item 38 a HEAT blip that moved nothing, never seen
	// starved, ends a HEAT run, which makes this COOL-side estimate (base 25, center 25) stale
	const rest = run(restMemory, NOW, NOW + 40 * MINUTE, time => {
		const blip = time >= NOW + 32 * MINUTE && time < NOW + 35 * MINUTE

		return {
			room: 25.5,
			reported: {
				on: blip,
				mode: 'COOL'
			}
		}
	}, settings)

	assert.equal(rest.memory.phase, 'REST')
})

test('rule 5: an estimate formed before the AC last stopped in the other mode is stale', () => {
	const memory = memoryWith({
		phase: 'ARMED',
		direction: 'HEAT',
		estimates: [estimate(28, 0.3, NOW - 10 * MINUTE)],
		lastRunEnd: {
			COOL: null,
			HEAT: NOW - 5 * MINUTE
		}
	})
	const ctx = {
		center: 25,
		band: 0.5,
		unit: 1
	}

	assert.equal(currentEstimate(memory, ctx, NOW), null)
	assert.equal(run(memory, NOW, NOW + 40 * MINUTE, () => {
		return { room: 25.5 }
	}, settings).memory.direction, 'HEAT')
})

test('an estimate older than 3 h is not used, unless the AC ran in its direction meanwhile', () => {
	const ctx = {
		center: 25,
		band: 0.5,
		unit: 1
	}
	const old = estimate(28, 0.3, NOW - 4 * HOUR)

	assert.equal(currentEstimate(memoryWith({ estimates: [old] }), ctx, NOW), null)
	assert.ok(currentEstimate(memoryWith({
		estimates: [{
			...old,
			paused: 2 * HOUR
		}]
	}), ctx, NOW))
})

test('rule 6: the room guard reverses ARMED at once when the room is well past the other side, the AC off, moving away', () => {
	const room = ramp(26.6, 1, NOW - 40 * MINUTE)
	const result = run(memoryWith({
		phase: 'ARMED',
		direction: 'HEAT'
	}), NOW - 40 * MINUTE, NOW + 40 * MINUTE, time => {
		return { room: room(time) }
	}, settings)
	const switched = result.history.find(entry => {
		return entry.memory.direction === 'COOL'
	})

	assert.ok(switched)
	assert.equal(switched.events.find(event => {
		return event.type === 'phase'
	}).reason, 'room guard')
	// In ARMED(HEAT) the reach is 1 past HEAT's stop: 25 + 1 + 1
	assert.ok(room(switched.time) > 27 && room(switched.time) < 27.1, `room ${room(switched.time)}`)

	// Not while the AC runs
	const running = run(memoryWith({
		phase: 'ARMED',
		direction: 'HEAT'
	}), NOW - 40 * MINUTE, NOW + 40 * MINUTE, time => {
		return {
			room: room(time),
			reported: {
				on: true,
				mode: 'HEAT'
			}
		}
	}, settings)

	assert.equal(running.memory.direction, 'HEAT')

	// REST: either side, band + 1 = 1.5 from the center
	const falling = ramp(24, -1, NOW - 20 * MINUTE)
	const rest = run(memoryWith({ phase: 'REST' }), NOW - 20 * MINUTE, NOW + 20 * MINUTE, time => {
		return { room: falling(time) }
	}, settings)

	assert.equal(rest.memory.phase, 'ARMED')
	assert.equal(rest.memory.direction, 'HEAT')
})

test('rule 6: the room guard reads only AC-off readings from 10 minutes after the stop, and stays quiet after a run', () => {
	// Rising with the AC off, but it stopped only 20 minutes ago: the 15 minute window starts 5 minutes after the stop
	const room = ramp(27, 1, NOW - 20 * MINUTE)
	const early = run(memoryWith({
		phase: 'ARMED',
		direction: 'HEAT',
		offSince: NOW - 20 * MINUTE
	}), NOW - 20 * MINUTE, NOW, time => {
		return { room: room(time) }
	}, settings)

	assert.equal(early.memory.direction, 'HEAT')

	// A HEAT run ended 30 minutes ago and the room keeps rising: still the run (or a stop that never reached the AC)
	const afterRun = run(memoryWith({
		phase: 'ARMED',
		direction: 'HEAT',
		offSince: NOW - 30 * MINUTE,
		lastStop: {
			mode: 'HEAT',
			time: NOW - 30 * MINUTE,
			temperature: 26
		}
	}), NOW - 30 * MINUTE, NOW + 40 * MINUTE, time => {
		return { room: ramp(27, 1, NOW - 30 * MINUTE)(time) }
	}, settings)
	const guarded = afterRun.history.filter(entry => {
		return entry.events.some(event => {
			return event.reason === 'room guard'
		})
	})

	assert.ok(guarded.every(entry => {
		return entry.time >= NOW + 30 * MINUTE - READING
	}), `guard at ${guarded.map(entry => {
		return (entry.time - NOW) / MINUTE
	})} min`)

	// The same room with no run before it: the guard fires as soon as it has its 15 minutes
	const noRun = run(memoryWith({
		phase: 'ARMED',
		direction: 'HEAT',
		offSince: NOW - 30 * MINUTE
	}), NOW - 30 * MINUTE, NOW, time => {
		return { room: ramp(27, 1, NOW - 30 * MINUTE)(time) }
	}, settings)

	assert.ok(noRun.history.some(entry => {
		return entry.events.some(event => {
			return event.reason === 'room guard'
		})
	}))
})

/**
 * ARMED(HEAT) in a room overheated to 27.5 and staying there, with a fresh HEAT estimate
 * @param {Object} overrides
 * @returns {Object}
 */
function overheated(overrides) {
	return memoryWith({
		phase: 'ARMED',
		direction: 'HEAT',
		estimates: [{
			...estimate(23, 0.3, NOW - 5 * MINUTE),
			base: 27
		}],
		readings: [{
			time: NOW - READING,
			value: 27.5,
			on: false
		}],
		...overrides
	})
}

test('rule 7: off by default; with shortTermRun a RUN writes its Climate React first and starts the AC once it lands', () => {
	const short = {
		...shared,
		shortTermRun: true
	}
	// base 27 projects the room to stay above 26 (stop(HEAT)) for 30 minutes; the decision is REST/UNSURE, not COOL
	const memory = overheated({ estimates: [estimate(27, 1.5, NOW - 5 * MINUTE)] })

	assert.equal(step(memory, observation(NOW, { room: 27.5 }), settings, NOW).memory.phase, 'ARMED')

	const opened = step(memory, observation(NOW, { room: 27.5 }), short, NOW)

	assert.equal(opened.memory.phase, 'RUN', JSON.stringify(opened.events))
	assert.equal(opened.memory.run.direction, 'COOL')
	assert.equal(opened.memory.direction, 'HEAT')
	assert.deepEqual(opened.wanted.climateReact, {
		enabled: true,
		direction: 'COOL',
		stopOnly: true,
		low: 25,
		high: 25
	})
	assert.equal(opened.wanted.ac.on, false)

	const landed = step(opened.memory, observation(NOW + READING, {
		room: 27.5,
		reported: {
			climateReact: {
				direction: 'COOL',
				stopOnly: true
			}
		}
	}), short, NOW + READING)

	assert.deepEqual(landed.wanted.ac, {
		on: true,
		mode: 'COOL'
	})
	assert.equal(legacyDirection(landed.memory), 'HEAT')
})

test('rule 7: the gap, a cooldown, another pod heating and a COOL decision each prevent a short-term run', () => {
	const short = {
		...shared,
		shortTermRun: true
	}
	const base = { estimates: [estimate(27, 1.5, NOW - 5 * MINUTE)] }
	const blocked = [
		[overheated({
			...base,
			lastRunEnd: {
				COOL: null,
				HEAT: NOW - 30 * MINUTE
			}
		}), {}],
		[overheated({
			...base,
			cooldownUntil: {
				COOL: NOW + HOUR,
				HEAT: null
			}
		}), {}],
		[overheated(base), {
			otherPods: [{
				on: false,
				mode: 'HEAT',
				climateReact: {
					direction: 'HEAT',
					stopOnly: false
				}
			}]
		}],
		[overheated(base), { readingTime: NOW - 6 * MINUTE }]
	]

	for (const [memory, overrides] of blocked) {
		const result = step(memory, observation(NOW, {
			room: 27.5,
			...overrides
		}), short, NOW)

		assert.notEqual(result.memory.phase, 'RUN', JSON.stringify(overrides))
	}

	// With the estimate saying COOL, rule 5 handles it, not a run
	const cool = step(overheated({ estimates: [estimate(29, 0.3, NOW - 5 * MINUTE)] }), observation(NOW, { room: 27.5 }), short, NOW)

	assert.equal(cool.memory.phase, 'ARMED')
})

test('rule 8: REST goes to ARMED once HEAT or COOL is sustained; UNSURE stays', () => {
	const heat = run(memoryWith({
		phase: 'REST',
		estimates: [estimate(22, 0.3, NOW)]
	}), NOW, NOW + 31 * MINUTE, () => {
		return { room: 24.6 }
	}, settings)

	assert.equal(heat.memory.phase, 'ARMED')
	assert.equal(heat.memory.direction, 'HEAT')

	const unsure = run(memoryWith({
		phase: 'REST',
		estimates: [estimate(24.4, 0.6, NOW)]
	}), NOW, NOW + 40 * MINUTE, () => {
		return { room: 24.6 }
	}, settings)

	assert.equal(unsure.memory.phase, 'REST')
})

test('rule 9: UNDECIDED takes a fresh estimate at once, UNSURE its lean, and without one the alpha.14 room rule', () => {
	const cases = [
		[estimate(28, 0.3, NOW), 25, 'ARMED', 'COOL'],
		[estimate(25, 0.2, NOW), 25, 'REST', null],
		[estimate(25.3, 0.6, NOW), 25, 'REST', null],
		[estimate(25.6, 0.6, NOW), 25, 'ARMED', 'COOL'],
		[null, 22, 'ARMED', 'HEAT'],
		[null, 26.5, 'ARMED', 'COOL'],
		[null, 25.5, 'UNDECIDED', null]
	]

	for (const [made, room, phase, direction] of cases) {
		const result = step(memoryWith({ estimates: made ? [made] : [] }), observation(NOW, { room }), settings, NOW)

		assert.equal(result.memory.phase, phase, JSON.stringify(made))
		assert.equal(result.memory.direction, direction)
	}

	// A drifting room goes the way it drifts, even near the target
	const drift = ramp(24.6, 1, NOW - 40 * MINUTE)
	const drifting = run(memoryWith({}), NOW - 40 * MINUTE, NOW, time => {
		return { room: drift(time) }
	}, settings)

	assert.equal(drifting.memory.direction, 'COOL')
})

/**
 * Sensibo's report with Climate React set up for `direction` (rev 13 item 35: ARMED starts only then)
 * @param {'COOL'|'HEAT'} direction
 * @param {Object} overrides
 * @returns {Object}
 */
function setUpFor(direction, overrides) {
	return {
		climateReact: {
			direction,
			stopOnly: false
		},
		...overrides
	}
}

test('the gap: no start in one mode within an hour of a run in the other ending, unless the user did something since', () => {
	const memory = memoryWith({
		phase: 'ARMED',
		direction: 'COOL',
		lastRunEnd: {
			COOL: null,
			HEAT: NOW - 30 * MINUTE
		}
	})
	const cool = setUpFor('COOL', {})
	const blocked = step(memory, observation(NOW, {
		room: 26,
		reported: cool
	}), settings, NOW)

	assert.equal(blocked.wanted.ac.on, false)
	assert.ok(blocked.events.some(event => {
		return event.type === 'gap'
	}))
	assert.equal(blocked.memory.phase, 'ARMED')
	assert.equal(step(memory, observation(NOW + 30 * MINUTE, {
		room: 26,
		reported: cool
	}), settings, NOW + 30 * MINUTE).wanted.ac.on, true)
	// Rev 9 item 14: a user transition's license exempts its mode from the gap
	assert.equal(step({
		...memory,
		license: {
			mode: 'COOL',
			since: NOW - 10 * MINUTE
		}
	}, observation(NOW, {
		room: 26,
		reported: cool
	}), settings, NOW).wanted.ac.on, true)
	assert.equal(step({
		...memory,
		license: {
			mode: 'HEAT',
			since: NOW - 10 * MINUTE
		}
	}, observation(NOW, {
		room: 26,
		reported: cool
	}), settings, NOW).wanted.ac.on, false)
	// Already running in COOL is not a start
	assert.equal(step(memory, observation(NOW, {
		room: 26,
		reported: {
			on: true,
			mode: 'COOL'
		}
	}), settings, NOW).wanted.ac.on, true)
	// An invalid end time counts as expired
	assert.equal(startAllowed({
		...memory,
		lastRunEnd: {
			COOL: null,
			HEAT: NOW + HOUR
		}
	}, 'COOL', observation(NOW, {}).reported, NOW), true)
})

test('the license lasts until a run in the other mode starts after it', () => {
	const licensed = memoryWith({
		phase: 'ARMED',
		direction: 'COOL',
		license: {
			mode: 'COOL',
			since: NOW - HOUR
		}
	})
	const heatRun = step(licensed, observation(NOW, {
		room: 24,
		reported: {
			on: true,
			mode: 'HEAT'
		}
	}), settings, NOW)

	assert.equal(heatRun.memory.license, null)

	const coolRun = step(licensed, observation(NOW, {
		room: 26,
		reported: {
			on: true,
			mode: 'COOL'
		}
	}), settings, NOW)

	assert.deepEqual(coolRun.memory.license, licensed.license)

	const user = step(memoryWith({
		phase: 'ARMED',
		direction: 'HEAT'
	}), observation(NOW, { userTransition: true }), settings, NOW)

	assert.deepEqual(user.memory.license, {
		mode: 'HEAT',
		since: NOW
	})
})

test('a run that never moved the room 0.3 °C does not open the gap (a starved pod)', () => {
	const memory = memoryWith({
		phase: 'ARMED',
		direction: 'COOL',
		acRun: {
			mode: 'HEAT',
			since: NOW - 20 * MINUTE,
			startTemperature: 25.9,
			low: 25.8,
			high: 26.1,
			nextCheck: NOW + HOUR,
			starvedSeen: true
		}
	})
	const ended = step(memory, observation(NOW, {
		room: 26,
		reported: setUpFor('COOL', {})
	}), settings, NOW)

	assert.equal(ended.memory.lastRunEnd.HEAT, null)
	assert.equal(ended.wanted.ac.on, true)
	assert.equal(step({
		...memory,
		acRun: {
			...memory.acRun,
			high: 26.2
		}
	}, observation(NOW, { room: 26 }), settings, NOW).memory.lastRunEnd.HEAT, NOW)
	// Rev 13 item 38: a run that moved nothing but was never seen starved does open the gap
	assert.equal(step({
		...memory,
		acRun: {
			...memory.acRun,
			starvedSeen: false
		}
	}, observation(NOW, { room: 26 }), settings, NOW).memory.lastRunEnd.HEAT, NOW)
})

test('rev 14 item 44: a run shorter than 10 minutes opens a 15 minute gap, a longer one (or one no refresh saw) an hour', () => {
	/**
	 * A HEAT run that started `minutes` ago and moved the room 0.5 °C, ending now
	 * @param {number} minutes
	 * @returns {Object}
	 */
	const ended = minutes => {
		return step(memoryWith({
			phase: 'ARMED',
			direction: 'COOL',
			lastStep: NOW - READING,
			acRun: {
				mode: 'HEAT',
				started: NOW - minutes * MINUTE,
				since: NOW - minutes * MINUTE,
				startTemperature: 25.5,
				low: 25.5,
				high: 26,
				nextCheck: NOW + HOUR,
				starvedSeen: false
			}
		}), observation(NOW, { room: 26 }), settings, NOW).memory
	}
	const short = ended(9)
	const long = ended(10)
	const off = observation(NOW, {}).reported

	assert.equal(short.runGap.HEAT, 15 * MINUTE)
	assert.equal(startAllowed(short, 'COOL', off, NOW + 14 * MINUTE), false)
	assert.equal(startAllowed(short, 'COOL', off, NOW + 15 * MINUTE), true)
	assert.equal(long.runGap.HEAT, HOUR)
	assert.equal(startAllowed(long, 'COOL', off, NOW + 59 * MINUTE), false)

	// The run's length counts from its real start, not from where a refresh gap restarted its timing
	const restarted = step(memoryWith({
		phase: 'ARMED',
		direction: 'HEAT',
		lastStep: NOW - 7 * MINUTE,
		acRun: {
			mode: 'HEAT',
			started: NOW - 30 * MINUTE,
			since: NOW - 30 * MINUTE,
			startTemperature: 24,
			low: 24,
			high: 25,
			nextCheck: NOW + HOUR,
			starvedSeen: false
		}
	}), observation(NOW, {
		room: 25,
		reported: {
			on: true,
			mode: 'HEAT'
		}
	}), settings, NOW).memory

	assert.equal(restarted.acRun.started, NOW - 30 * MINUTE)
	assert.equal(restarted.acRun.since, NOW)

	// A run Sensibo started and stopped during a refresh gap, which no refresh saw: its length is unknown, so an hour
	const unseen = step(memoryWith({
		phase: 'ARMED',
		direction: 'COOL',
		lastStep: NOW - 10 * MINUTE
	}), observation(NOW, {
		reported: {
			on: false,
			mode: 'HEAT',
			changedAt: NOW - 2 * MINUTE
		}
	}), settings, NOW).memory

	assert.equal(unseen.runGap.HEAT, HOUR)
})

test('rev 13 item 38: Sensibo stopping the AC during a gap in the refreshes ends that run when Sensibo says', () => {
	const changedAt = NOW - 6 * MINUTE
	// Nothing saw this run: Climate React started and stopped the AC during a 10 minute gap
	const unseen = step(memoryWith({
		phase: 'ARMED',
		direction: 'COOL',
		lastStep: NOW - 10 * MINUTE
	}), observation(NOW, {
		room: 25.5,
		reported: {
			on: false,
			mode: 'HEAT',
			changedAt
		}
	}), settings, NOW)

	assert.equal(unseen.memory.lastRunEnd.HEAT, changedAt)
	assert.equal(unseen.memory.lastRunEnd.COOL, null)

	// A run seen before the gap: the gap no longer resets its timing into "moved nothing"
	const seen = step(memoryWith({
		phase: 'ARMED',
		direction: 'HEAT',
		lastStep: NOW - 10 * MINUTE,
		acRun: {
			mode: 'HEAT',
			since: NOW - 30 * MINUTE,
			startTemperature: 24,
			low: 24,
			high: 24.1,
			nextCheck: NOW + HOUR,
			starvedSeen: true
		}
	}), observation(NOW, {
		room: 26,
		reported: {
			on: false,
			mode: 'HEAT',
			changedAt
		}
	}), settings, NOW)

	assert.equal(seen.memory.lastRunEnd.HEAT, changedAt)
	assert.equal(seen.memory.acRun, null)
	assert.deepEqual(seen.memory.lastStop, {
		mode: 'HEAT',
		time: changedAt,
		temperature: 26
	})

	// No gap, or a change Sensibo made before the last step: nothing stamped here
	for (const memory of [memoryWith({ lastStep: NOW - READING }), memoryWith({ lastStep: NOW - 10 * MINUTE })]) {
		assert.equal(step(memory, observation(NOW, {
			reported: {
				on: false,
				mode: 'HEAT',
				changedAt: memory.lastStep === NOW - READING ? NOW - 30 * 1000 : NOW - 11 * MINUTE
			}
		}), settings, NOW).memory.lastRunEnd.HEAT, null)
	}
})

test('ARMED: on past start, off past stop, as Sensibo reports in between, and an AC on in the wrong mode is a mismatch', () => {
	const memory = memoryWith({
		phase: 'ARMED',
		direction: 'HEAT'
	})
	const at = (room, reported) => {
		return step(memory, observation(NOW, {
			room,
			reported
		}), settings, NOW).wanted.ac
	}

	assert.deepEqual(at(24.9, setUpFor('HEAT', {})), {
		on: true,
		mode: 'HEAT'
	})

	// Rev 13 item 35: no start until Sensibo reports Climate React set up for d; a stale COOL setup or a foreign one
	// (reported as null) is not
	for (const climateReact of [null, {
		direction: 'COOL',
		stopOnly: false
	}]) {
		const waiting = step(memory, observation(NOW, {
			room: 24.9,
			reported: { climateReact }
		}), settings, NOW)

		assert.equal(waiting.wanted.ac.on, false, JSON.stringify(climateReact))
		assert.equal(waiting.wanted.climateReact.direction, 'HEAT')
		assert.ok(waiting.events.some(event => {
			return event.type === 'wait'
		}))
	}

	// Rev 13 item 40, behind sharedOutdoorUnit (rev 14 item 43): no start in HEAT, and Climate React stop-only, while
	// another pod cools; rev 14 item 43 waits until it has cooled for 10 minutes
	const cooling = [{
		on: true,
		mode: 'COOL',
		climateReact: null
	}]
	const coolingFor = since => {
		return {
			...memory,
			othersOnSince: {
				COOL: since,
				HEAT: null
			}
		}
	}
	const outdoor = step(coolingFor(NOW - 10 * MINUTE), observation(NOW, {
		room: 24.9,
		otherPods: cooling,
		reported: setUpFor('HEAT', {})
	}), shared, NOW)

	assert.equal(outdoor.wanted.ac.on, false)
	assert.equal(outdoor.wanted.climateReact.stopOnly, true)
	assert.ok(outdoor.events.some(event => {
		return event.type === 'outdoor'
	}))

	// Rev 14 item 43: a neighbor that started cooling 9 minutes ago (or just now) holds nothing yet
	for (const since of [NOW - 9 * MINUTE, null]) {
		const early = step(coolingFor(since), observation(NOW, {
			room: 24.9,
			otherPods: cooling,
			reported: setUpFor('HEAT', {})
		}), shared, NOW)

		assert.equal(early.wanted.ac.on, true, String(since))
		assert.equal(early.wanted.climateReact.stopOnly, false)
		assert.equal(early.memory.othersOnSince.COOL, since ?? NOW)
	}

	// Rev 14 item 43: a room 1 °C past where COOL stops (24) is exempt: the lost-stop recovery wins
	const exempt = step(coolingFor(NOW - HOUR), observation(NOW, {
		room: 22.9,
		otherPods: cooling,
		reported: setUpFor('HEAT', {})
	}), shared, NOW)

	assert.equal(exempt.wanted.ac.on, true)
	assert.equal(exempt.wanted.climateReact.stopOnly, false)
	assert.equal(step(coolingFor(NOW - HOUR), observation(NOW, {
		room: 23,
		otherPods: cooling,
		reported: setUpFor('HEAT', {})
	}), shared, NOW).wanted.ac.on, false)

	// The neighbor stopping clears the clock
	assert.equal(step(coolingFor(NOW - HOUR), observation(NOW, { room: 25.5 }), shared, NOW).memory.othersOnSince.COOL, null)

	// Running already is not a start; without the shared outdoor unit setting (the alpha.18 default) the other pod does
	// not matter
	assert.equal(step(coolingFor(NOW - HOUR), observation(NOW, {
		room: 24.9,
		otherPods: cooling,
		reported: setUpFor('HEAT', {
			on: true,
			mode: 'HEAT'
		})
	}), shared, NOW).wanted.ac.on, true)

	const separate = step(coolingFor(NOW - HOUR), observation(NOW, {
		room: 24.9,
		otherPods: cooling,
		reported: setUpFor('HEAT', {})
	}), settings, NOW)

	assert.equal(separate.wanted.ac.on, true)
	assert.equal(separate.wanted.climateReact.stopOnly, false)
	assert.equal(at(26.1, {
		on: true,
		mode: 'HEAT'
	}).on, false)
	assert.equal(at(25.5, {
		on: true,
		mode: 'HEAT'
	}).on, true)
	assert.equal(at(25.5, {}).on, false)
	assert.equal(at(25.5, {
		on: true,
		mode: 'COOL'
	}).on, false)

	const climateReact = step(memory, observation(NOW, { room: 25.5 }), settings, NOW).wanted.climateReact

	assert.deepEqual(climateReact, {
		enabled: true,
		direction: 'HEAT',
		stopOnly: false,
		low: 25,
		high: 26
	})

	for (const phase of ['HELD', 'REST', 'UNDECIDED']) {
		const result = step(memoryWith({
			phase,
			direction: phase === 'HELD' ? 'HEAT' : null,
			heldUntil: NOW + HOUR
		}), observation(NOW, { room: 24.5 }), settings, NOW)

		assert.equal(result.wanted.ac.on, false, phase)
		assert.equal(result.wanted.climateReact.enabled, false, phase)
	}
})

test('the estimator forms an estimate 25 minutes into an AC-off stretch and AUTO decides on it', () => {
	const room = ramp(24.4, 0, NOW)
	const result = run(memoryWith({}), NOW, NOW + 40 * MINUTE, time => {
		return { room: room(time) }
	}, settings)
	const first = result.history.find(entry => {
		return entry.events.some(event => {
			return event.type === 'estimate'
		})
	})

	assert.ok(first)
	assert.ok(first.time - NOW >= 25 * MINUTE && first.time - NOW < 27 * MINUTE, `${(first.time - NOW) / MINUTE} min`)
	assert.ok(result.memory.estimates.length >= 1)
	// 24.4 steady: base 24.4, inside 25 +/- 0.5 only if sigma is small enough; it decides REST or leans HEAT
	assert.ok(result.memory.phase === 'REST' || result.memory.direction === 'HEAT', result.memory.phase)
	assert.ok(JSON.stringify(result.memory).length < 20000)
})

test('missed stop: 10 to 45 minutes after a stop, the room 0.5 past its value at the stop and moving away over 1 °C/h logs it', () => {
	/**
	 * A COOL run that Sensibo reports stopped at NOW, the room then going as `room` says
	 * @param {(time: number) => number} room
	 * @param {Object} options
	 * @returns {Object[]}  the refreshes that forced off
	 */
	const forcedOff = (room, options) => {
		return run(memoryWith({
			phase: 'ARMED',
			direction: 'COOL',
			acRun: {
				mode: 'COOL',
				since: NOW - 20 * MINUTE,
				startTemperature: 26.6,
				low: 25.6,
				high: 26.6,
				nextCheck: NOW + HOUR,
				starvedSeen: false
			}
		}), NOW, NOW + 60 * MINUTE, time => {
			return { room: room(time) }
		}, options).history.filter(entry => {
			return entry.wanted.force === 'off'
		})
	}
	// Rev 12 item 31: no estimate involved; the stop is at 25.5 (the first refresh)
	const stuck = ramp(25.5, -3, NOW)
	const forced = forcedOff(stuck, armed)

	// Not before minute 10 (25.0 by then, 0.5 past); rechecked every 30 minutes up to 45
	assert.equal(forced.length, 2, `forced ${forced.map(entry => {
		return (entry.time - NOW) / MINUTE
	})}`)
	assert.ok(forced[0].time - NOW >= 10 * MINUTE && forced[0].time - NOW <= 12 * MINUTE)
	assert.ok(stuck(forced[0].time) <= 25 + 1e-9, `room ${stuck(forced[0].time)}`)
	assert.ok(forced[1].time - forced[0].time >= 30 * MINUTE && forced[1].time - NOW <= 45 * MINUTE)

	// Unarmed, it is only logged
	assert.deepEqual(forcedOff(stuck, settings), [])

	// Falling only 0.9 °C/h, or not 0.5 past the stop within the window, is not flagged
	assert.deepEqual(forcedOff(ramp(25.5, -0.9, NOW), armed), [])
	assert.deepEqual(forcedOff(time => {
		return time < NOW + 20 * MINUTE ? 25.5 : 25.5 - 3 * (time - NOW - 20 * MINUTE) / HOUR
	}, armed).filter(entry => {
		return entry.time - NOW > 45 * MINUTE
	}), [])

	// A sun or cooking drift hours after a stop is not a missed stop
	const later = run(memoryWith({
		phase: 'ARMED',
		direction: 'HEAT',
		lastStop: {
			mode: 'HEAT',
			time: NOW - 2 * HOUR,
			temperature: 26
		}
	}), NOW, NOW + 30 * MINUTE, time => {
		return { room: ramp(26.5, 3, NOW)(time) }
	}, armed)

	assert.ok(later.history.every(entry => {
		return entry.wanted.force === null
	}))
})

test('missed start: at minute 15, no progress past the lowest reading and still falling forces the start, rechecked every 30 min', () => {
	// Rev 9 item 12: the room must also still be moving away
	const falling = ramp(24.8, -0.6, NOW)
	const result = run(memoryWith({
		phase: 'ARMED',
		direction: 'HEAT'
	}), NOW, NOW + 50 * MINUTE, time => {
		return {
			room: falling(time),
			reported: {
				on: true,
				mode: 'HEAT'
			}
		}
	}, armed)
	const forced = result.history.filter(entry => {
		return entry.wanted.force === 'start'
	})

	assert.equal(forced.length, 2)
	assert.ok(forced[0].time - NOW >= 15 * MINUTE && forced[0].time - NOW < 17 * MINUTE)
	assert.ok(forced[1].time - forced[0].time >= 30 * MINUTE)

	// Unarmed (alpha.18): logged, nothing sent
	const logged = run(memoryWith({
		phase: 'ARMED',
		direction: 'HEAT'
	}), NOW, NOW + 20 * MINUTE, time => {
		return {
			room: falling(time),
			reported: {
				on: true,
				mode: 'HEAT'
			}
		}
	}, settings)

	assert.ok(logged.history.every(entry => {
		return entry.wanted.force === null
	}))
	assert.equal(logged.history.filter(entry => {
		return entry.events.some(event => {
			return event.type === 'wouldForce' && event.reason === 'missed start'
		})
	}).length, 1)

	// A steady room (no slope away) is not a missed start
	assert.ok(run(memoryWith({
		phase: 'ARMED',
		direction: 'HEAT'
	}), NOW, NOW + 30 * MINUTE, () => {
		return {
			room: 24.8,
			reported: {
				on: true,
				mode: 'HEAT'
			}
		}
	}, armed).history.every(entry => {
		return entry.wanted.force === null
	}))

	// Starved: another pod runs the other way, so the outdoor unit gives this one nothing
	const starved = run(memoryWith({
		phase: 'ARMED',
		direction: 'HEAT'
	}), NOW, NOW + 30 * MINUTE, () => {
		return {
			room: 24.8,
			reported: {
				on: true,
				mode: 'HEAT'
			},
			otherPods: [{
				on: true,
				mode: 'COOL',
				climateReact: null
			}]
		}
	}, armed)

	assert.ok(starved.history.every(entry => {
		return entry.wanted.force === null
	}))
})

test('review 6: a wrong ARMED direction after a cooking pulse (base 15) is corrected within 60 minutes', () => {
	// Heating at base 15; the oven drives the room up to 28.5 with the AC off (the last heat cycle just ended), then
	// the room falls back toward 15 on its own
	const pulseStart = NOW
	const pulseEnd = NOW + 40 * MINUTE
	const room = time => {
		if (time < pulseStart) {
			return 25.5
		}

		if (time <= pulseEnd) {
			return 25.5 + 3 * (time - pulseStart) / (pulseEnd - pulseStart)
		}

		return 15 + 13.5 * Math.exp(-(time - pulseEnd) / HOUR / 3)
	}
	const result = run(memoryWith({
		phase: 'ARMED',
		direction: 'HEAT',
		lastRunEnd: {
			COOL: null,
			HEAT: pulseStart
		},
		offSince: pulseStart
	}), pulseStart, pulseEnd + 2 * HOUR, time => {
		return { room: Math.round(room(time) * 10) / 10 }
	}, settings)
	const wrong = result.history.find(entry => {
		return entry.memory.direction === 'COOL'
	})
	const corrected = result.history.find(entry => {
		return entry.time > (wrong?.time ?? 0) && entry.memory.direction === 'HEAT'
	})

	assert.ok(wrong, 'the pulse should have flipped AUTO to COOL (room guard)')
	assert.ok(corrected, 'never corrected')
	assert.ok(corrected.time - pulseEnd <= HOUR, `corrected ${(corrected.time - pulseEnd) / MINUTE} min after the pulse ended`)
})

test('review 6: RUN, then HELD, then ARMED of the decision sustained meanwhile', () => {
	const short = {
		...shared,
		shortTermRun: true
	}
	const opened = step(overheated({ estimates: [estimate(27, 1.5, NOW - 5 * MINUTE)] }), observation(NOW, { room: 27.5 }), short, NOW)

	assert.equal(opened.memory.phase, 'RUN')

	// It lands, runs and reaches the center
	let memory = step(opened.memory, observation(NOW + READING, {
		room: 27.4,
		reported: runningCool
	}), short, NOW + READING).memory

	memory = step(memory, observation(NOW + 20 * MINUTE, {
		room: 24.9,
		reported: runningCool
	}), short, NOW + 20 * MINUTE).memory
	assert.equal(memory.phase, 'HELD')
	assert.equal(memory.direction, 'HEAT')

	// While held, a fresh estimate says COOL for over 30 minutes
	memory = {
		...memory,
		estimates: [...memory.estimates, estimate(29, 0.3, NOW + 25 * MINUTE)]
	}

	const held = run(memory, NOW + 25 * MINUTE, NOW + 81 * MINUTE, () => {
		return { room: 25.5 }
	}, short)
	const armed = held.history.find(entry => {
		return entry.memory.phase === 'ARMED'
	})

	assert.ok(armed)
	assert.equal(armed.memory.direction, 'COOL')
	assert.ok(armed.time >= NOW + 80 * MINUTE, `armed ${(armed.time - NOW) / MINUTE} min`)
})

test('review 6: no start and no force after a user Active off', () => {
	const result = run(memoryWith({
		phase: 'ARMED',
		direction: 'HEAT',
		lastStop: {
			mode: 'COOL',
			time: NOW - HOUR,
			temperature: 26
		}
	}), NOW, NOW + 2 * HOUR, time => {
		return {
			active: false,
			room: 22 - (time - NOW) / HOUR
		}
	}, armed)

	for (const entry of result.history) {
		// Rev 9 item 13: not active leaves the AC alone (null), never starts it
		assert.ok(entry.wanted.ac === null || entry.wanted.ac.on === false, JSON.stringify(entry.wanted.ac))
		assert.equal(entry.wanted.climateReact.enabled, false)
		assert.equal(entry.wanted.force, null)
	}
})

test('the gap: switching an AC that runs the other way is a start right after that run ends', () => {
	const memory = memoryWith({
		phase: 'ARMED',
		direction: 'COOL'
	})
	const heating = {
		on: true,
		mode: 'HEAT'
	}
	const blocked = step(memory, observation(NOW, {
		room: 26,
		reported: heating
	}), settings, NOW)

	assert.deepEqual(blocked.wanted.ac, {
		on: false,
		mode: null
	})

	// A user transition in the same refresh lifts the gap (once Sensibo reports Climate React set up for COOL, rev 13
	// item 35)
	const user = step(memory, observation(NOW, {
		room: 26,
		reported: setUpFor('COOL', heating),
		userTransition: true
	}), settings, NOW)

	assert.deepEqual(user.wanted.ac, {
		on: true,
		mode: 'COOL'
	})

	// Once off, the hour runs from that end (the HEAT run moved the room, rev 9 item 17)
	const next = step({
		...blocked.memory,
		acRun: {
			...blocked.memory.acRun,
			startTemperature: 25,
			low: 25
		}
	}, observation(NOW + READING, { room: 26 }), settings, NOW + READING)

	assert.equal(next.memory.lastRunEnd.HEAT, NOW + READING)
	assert.equal(next.wanted.ac.on, false)
})

test('the sustain clock restarts after more than 5 minutes without a refresh, and migration drops an old clock', () => {
	const memory = memoryWith({
		phase: 'ARMED',
		direction: 'HEAT',
		estimates: [estimate(28, 0.3, NOW)],
		pending: {
			decision: 'COOL',
			since: NOW - 40 * MINUTE,
			last: NOW - 6 * MINUTE
		},
		lastStep: NOW - 6 * MINUTE
	})
	const result = step(memory, observation(NOW, { room: 25.5 }), settings, NOW)

	assert.equal(result.memory.direction, 'HEAT')
	assert.deepEqual(result.memory.pending, {
		decision: 'COOL',
		since: NOW,
		last: NOW,
		stretch: NOW,
		stretches: 1
	})
	assert.equal(step({
		...memory,
		pending: {
			...memory.pending,
			last: NOW - 4 * MINUTE
		}
	}, observation(NOW, { room: 25.5 }), settings, NOW).memory.direction, 'COOL')

	const saved = JSON.parse(JSON.stringify(memory))

	assert.equal(migrateMemory(saved, null, NOW).pending, null)
	assert.ok(migrateMemory({
		...saved,
		lastStep: NOW - 2 * MINUTE
	}, null, NOW).pending)
})

test('a gap in the refreshes restarts the AC run\'s timing', () => {
	const result = step(memoryWith({
		phase: 'ARMED',
		direction: 'HEAT',
		lastStep: NOW - 20 * MINUTE,
		acRun: {
			mode: 'HEAT',
			since: NOW - 3 * HOUR,
			startTemperature: 22,
			low: 22,
			high: 26,
			nextCheck: NOW - 2 * HOUR,
			starvedSeen: true
		}
	}), observation(NOW, {
		room: 24.5,
		reported: {
			on: true,
			mode: 'HEAT'
		}
	}), settings, NOW)

	assert.deepEqual(result.memory.acRun, {
		mode: 'HEAT',
		since: NOW,
		startTemperature: 24.5,
		low: 24.5,
		high: 24.5,
		nextCheck: NOW + 15 * MINUTE,
		starvedSeen: false
	})
})

test('an estimate on one side is stale once a newer reading goes past the other side\'s start', () => {
	const ctx = {
		center: 25,
		band: 0.5,
		unit: 1
	}
	const memory = memoryWith({
		phase: 'ARMED',
		direction: 'HEAT',
		estimates: [estimate(28, 0.3, NOW - 10 * MINUTE)]
	})
	// COOL side: start(HEAT) is 25 with restartDrift 0; rev 10 item 23 adds the band (0.5) and reads AC-off readings
	const near = step(memory, observation(NOW, { room: 24.9 }), settings, NOW)
	const below = step(memory, observation(NOW, { room: 24.4 }), settings, NOW)
	const heating = step(memory, observation(NOW, {
		room: 24.4,
		reported: {
			on: true,
			mode: 'HEAT'
		}
	}), settings, NOW)

	assert.ok(currentEstimate(near.memory, ctx, NOW))
	assert.ok(currentEstimate(heating.memory, ctx, NOW))
	assert.equal(currentEstimate(below.memory, ctx, NOW), null)
	assert.equal(below.memory.estimates[0].stale, true)
})

test('estimates are kept for 24 hours', () => {
	const result = step(memoryWith({ estimates: [estimate(22, 0.3, NOW - 25 * HOUR), estimate(22, 0.3, NOW - 23 * HOUR)] }), observation(NOW, { room: 22 }), settings, NOW)

	assert.deepEqual(result.memory.estimates.map(kept => {
		return kept.time
	}), [NOW - 23 * HOUR])
})

test('reading guard: a reading that is not a number or older than 10 minutes wants the AC as reported and starts nothing', () => {
	const memory = memoryWith({
		phase: 'ARMED',
		direction: 'HEAT'
	})

	for (const overrides of [{ room: Number.NaN }, {
		room: 23,
		readingTime: NOW - 11 * MINUTE
	}]) {
		const off = step(memory, observation(NOW, overrides), settings, NOW)

		assert.deepEqual(off.wanted.ac, {
			on: false,
			mode: null
		}, JSON.stringify(overrides))
		assert.deepEqual(off.memory.readings, [])

		const on = step(memory, observation(NOW, {
			...overrides,
			reported: {
				on: true,
				mode: 'COOL'
			}
		}), settings, NOW)

		assert.deepEqual(on.wanted.ac, {
			on: true,
			mode: 'COOL'
		})
	}

	// A user transition still acts on the estimate
	const user = step(memoryWith({
		phase: 'ARMED',
		direction: 'COOL',
		estimates: [estimate(22, 0.3, NOW - 10 * MINUTE)]
	}), observation(NOW, {
		room: Number.NaN,
		userTransition: true
	}), settings, NOW)

	assert.equal(user.memory.direction, 'HEAT')
	assert.equal(user.wanted.ac.on, false)
})

test('the room rule reads the center (target plus offset)', () => {
	const offset = {
		...settings,
		thresholds: {
			...settings.thresholds,
			offset: 2
		}
	}

	assert.equal(step(memoryWith({}), observation(NOW, { room: 25.5 }), offset, NOW).memory.phase, 'ARMED')
	assert.equal(step(memoryWith({}), observation(NOW, { room: 25.5 }), offset, NOW).memory.direction, 'HEAT')
	assert.equal(step(memoryWith({}), observation(NOW, { room: 25.5 }), settings, NOW).memory.phase, 'UNDECIDED')
})

test('after a stop the live estimate waits only 45 minutes for the room to stop moving the run\'s way', () => {
	// HEAT stopped 50 minutes ago and the room keeps rising: the live estimate counts again (COOL)
	const room = ramp(26, 1, NOW - 50 * MINUTE)
	const result = run(memoryWith({
		phase: 'REST',
		offSince: NOW - 50 * MINUTE,
		lastStop: {
			mode: 'HEAT',
			time: NOW - 50 * MINUTE,
			temperature: 26
		}
	}), NOW - 50 * MINUTE, NOW, time => {
		return { room: room(time) }
	}, settings)
	const ctx = {
		center: 25,
		band: 0.5,
		unit: 1
	}
	// The live estimate alone (stored ones are not held back)
	const live = time => {
		const entry = result.history.find(logged => {
			return logged.time >= time
		})

		return currentEstimate({
			...entry.memory,
			estimates: []
		}, ctx, entry.time)
	}

	assert.equal(live(NOW - 15 * MINUTE), null)
	assert.ok(live(NOW - READING))
})

test('no plugin start or stop when Sensibo changed the AC after the reading (Climate React acted on a newer one)', () => {
	const memory = memoryWith({
		phase: 'ARMED',
		direction: 'HEAT'
	})
	// The reading (24.9, past start) is from before Climate React stopped the AC
	const stopped = step(memory, observation(NOW, {
		room: 24.9,
		readingTime: NOW - 2 * MINUTE,
		reported: {
			on: false,
			mode: 'HEAT',
			changedAt: NOW - MINUTE
		}
	}), settings, NOW)

	assert.deepEqual(stopped.wanted.ac, {
		on: false,
		mode: null
	})
	assert.ok(stopped.events.some(event => {
		return event.type === 'wait'
	}))
	// Climate React is still written
	assert.equal(stopped.wanted.climateReact.enabled, true)

	// The same past Climate React's change starts it
	assert.equal(step(memory, observation(NOW, {
		room: 24.9,
		readingTime: NOW - 2 * MINUTE,
		reported: setUpFor('HEAT', {
			on: false,
			mode: 'HEAT',
			changedAt: NOW - 3 * MINUTE
		})
	}), settings, NOW).wanted.ac.on, true)

	// Nor is an AC that Climate React just started stopped on an older reading past stop
	assert.deepEqual(step(memory, observation(NOW, {
		room: 26.5,
		readingTime: NOW - 2 * MINUTE,
		reported: {
			on: true,
			mode: 'HEAT',
			changedAt: NOW - MINUTE
		}
	}), settings, NOW).wanted.ac, {
		on: true,
		mode: 'HEAT'
	})
})
