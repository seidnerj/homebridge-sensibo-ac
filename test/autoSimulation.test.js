import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
	gapViolations, HOUR, maxFlipsPerDay, MINUTE, rapidFlips, sendsAfterActiveOff, settledAfter, simulate, START
} from './autoSimulator.js'

// The design's asserts are split in two: what the plugin itself guarantees (checked in every scenario), and what the
// design promises for the whole loop (Climate React's own starts included, flips, corrections). A scenario that breaks
// the second because of the design keeps it as a todo with the reason, and the numbers go to the next review.

/**
 * Simulation options around pod 0's base: the other four rooms sit 2 and 1 degrees either side
 * @param {number} base
 * @param {Object} overrides
 * @returns {import('./autoSimulator.js').SimOptions}
 */
function options(base, overrides) {
	return {
		bases: [base, base - 2, base - 1, base + 1, base + 2],
		target: 25,
		usesFahrenheit: false,
		shortTermRun: false,
		seed: 1,
		hours: 24,
		wallHours: 2,
		baseDrift: null,
		failures: [],
		armForces: false,
		pulses: [],
		doors: [],
		missed: [],
		outages: [],
		actions: [],
		...overrides
	}
}

/**
 * Run a simulation once, however many tests read it
 * @param {import('./autoSimulator.js').SimOptions} simOptions
 * @returns {() => Object}
 */
function once(simOptions) {
	let sim = null

	return () => {
		sim ??= simulate(simOptions)

		return sim
	}
}

/**
 * What a pod did, for assertion messages
 * @param {Object} pod
 * @returns {string}
 */
function describe(pod) {
	const phases = pod.phases.map(phase => {
		return `${((phase.time - START) / MINUTE).toFixed(1)}m ${phase.to} (${phase.reason})`
	})

	return `pod ${pod.index} base ${pod.base}: ${phases.join(', ')}`
}

/**
 * @param {Object[]} starts
 * @returns {string}
 */
function minutes(starts) {
	return JSON.stringify(starts.map(start => {
		return `${start.mode} ${start.source} at ${(start.time - START) / MINUTE}m`
	}))
}

/**
 * What the plugin guarantees in every scenario: it never starts the AC within the gap, never sends after a user
 * Active off, and ARMED asks to start within one refresh once past start
 * @param {Object} sim
 */
function assertPlugin(sim) {
	for (const pod of sim.pods) {
		const gaps = gapViolations(pod, ['plugin'])

		assert.deepEqual(gaps, [], `plugin started within the gap: ${minutes(gaps)} ${describe(pod)}`)
		assert.deepEqual(sendsAfterActiveOff(pod), [], `sent after a user Active off: ${describe(pod)}`)
		assert.deepEqual(pod.lateStarts, [], `ARMED did not start within one refresh once past start: ${describe(pod)}`)
	}
}

/**
 * Rev 9 item 12: no "would force" (or force) on a pod unless a loss was injected for it
 * @param {Object} sim
 */
function assertNoFalseForces(sim) {
	for (const pod of sim.pods) {
		const lost = sim.missed.some(entry => {
			return entry.pod === pod.index && entry.lostAt !== undefined
		})

		if (!lost) {
			assert.deepEqual(pod.wouldForces.map(force => {
				return `${force.reason} at ${(force.time - START) / MINUTE}m`
			}), [], `would force with no loss injected: ${describe(pod)}`)
		}
	}
}

/**
 * What the design promises for the whole loop: no start by anyone (Climate React included) within the gap, at most
 * 6 HEAT/COOL flips a day, and none within 10 minutes of the previous one
 * @param {Object} sim
 */
function assertLoop(sim) {
	for (const pod of sim.pods) {
		const gaps = gapViolations(pod, ['plugin', 'climateReact'])

		assert.deepEqual(gaps, [], `started within the gap: ${minutes(gaps)} ${describe(pod)}`)
		assert.ok(maxFlipsPerDay(pod) <= 6, `${maxFlipsPerDay(pod)} HEAT/COOL flips in a day: ${describe(pod)}`)
		assert.deepEqual(rapidFlips(pod, 10 * MINUTE), [], `flapping: ${describe(pod)}`)
	}
}

/**
 * The share of pod readings in [low, high] from `from`
 * @param {Object} pod
 * @param {number} from
 * @param {number} low
 * @param {number} high
 * @returns {number}
 */
function shareWithin(pod, from, low, high) {
	const readings = pod.readings.filter(reading => {
		return reading.time >= from
	})

	return readings.filter(reading => {
		return reading.value >= low && reading.value <= high
	}).length / readings.length
}

/**
 * Plugin sends for a pod in [from, to)
 * @param {Object} pod
 * @param {number} from
 * @param {number} to
 * @returns {Object[]}
 */
function sendsBetween(pod, from, to) {
	return pod.sends.filter(send => {
		return send.time >= from && send.time < to
	})
}

/**
 * No plugin send on any pod in [from, to)
 * @param {Object} sim
 * @param {number} from
 * @param {number} to
 */
function assertQuiet(sim, from, to) {
	for (const pod of sim.pods) {
		assert.deepEqual(sendsBetween(pod, from, to).map(send => {
			return `${send.what} at ${(send.time - START) / MINUTE}m`
		}), [], describe(pod))
	}
}

// Design finding (rev 9 item 21, walls 5 h against tau 3 h): the estimator reads base + 3 h * slope, which puts a room
// whose walls settle in 5 h only 3/5 of the way to its base. Base 27 reads 25.99 on average (24.3 to 27.0), base 23
// reads 24.04 (and 78 of its 79 estimates go stale by item 16 as every heat cycle passes 25), so both reach REST and
// alternate with ARMED: base 23 changes phase 9 times a day (REST at 182, 494, 692, 1087 min), base 27 8 times (REST at
// 386, 730, 1117, 1372 min), each change sending Climate React and the AC
const tauMismatch = { todo: 'design: fixed tau 3 h vs 5 h walls; estimates 3/5 of the way to the base, REST/ARMED alternate (8-9 a day)' }
const knownMisses = {
	'5 23': tauMismatch,
	'5 27': tauMismatch
}

for (const wallHours of [2, 5]) {
	for (const [base, direction] of [[15, 'HEAT'], [18, 'HEAT'], [23, 'HEAT'], [27, 'COOL'], [32, 'COOL']]) {
		const sim = once(options(base, { wallHours }))
		const miss = knownMisses[`${wallHours} ${base}`] ?? {}

		test(`base ${base} at target 25, walls ${wallHours} h: AUTO ${direction}s, holds the room, and the plugin keeps its guarantees`, miss, () => {
			const pod = sim().pods[0]

			assertPlugin(sim())
			assertNoFalseForces(sim())
			assertLoop(sim())
			assert.equal(pod.memory.phase, 'ARMED', describe(pod))
			assert.equal(pod.memory.direction, direction, describe(pod))

			const [low, high] = direction === 'HEAT' ? [24, 26.5] : [23.5, 26]

			assert.ok(shareWithin(pod, START + 4 * HOUR, low, high) >= 0.9, `${shareWithin(pod, START + 4 * HOUR, low, high)} within ${low}-${high}`)
			assert.deepEqual(sendsBetween(pod, START + 4 * HOUR, START + 10 * HOUR), [], describe(pod))
		})

		test(`base ${base} at target 25, walls ${wallHours} h: no pod sends anything over 6 steady hours`, miss, () => {
			assertQuiet(sim(), START + 4 * HOUR, START + 10 * HOUR)
		})
	}

	for (const base of [18, 27]) {
		test(`base ${base} drifting 1 °C either way over a day, walls ${wallHours} h: guarantees, gap and flip bound hold`, () => {
			const sim = simulate(options(base, {
				wallHours,
				hours: 36,
				baseDrift: {
					amplitude: 1,
					periodHours: 24
				}
			}))

			assertPlugin(sim)
			assertNoFalseForces(sim)
			assertLoop(sim)
			assert.equal(sim.pods[0].memory.direction, base < 25 ? 'HEAT' : 'COOL', describe(sim.pods[0]))
		})
	}
}

const rest = once(options(25, {}))

/**
 * When pod 0 first reached REST, or null
 * @returns {null|number}
 */
function firstRest() {
	const entry = rest().pods[0].wantedLog.find(logged => {
		return logged.phase === 'REST'
	})

	return entry ? entry.time - START : null
}

test('base 25 at target 25: REST is reachable', () => {
	assertPlugin(rest())
	assertNoFalseForces(rest())
	assertLoop(rest())
	assert.ok(firstRest() !== null, describe(rest().pods[0]))
})

// Rev 6 reached REST only at 368 min (REST and UNSURE alternated and restarted the clock); fixed by rev 7 item 5
test('base 25 at target 25: REST within 2 hours', () => {
	assert.ok(firstRest() !== null && firstRest() <= 2 * HOUR, `REST at ${firstRest() / MINUTE} min: ${describe(rest().pods[0])}`)
})

const cookFrom = START + 6 * HOUR
const cookTo = cookFrom + 40 * MINUTE
const cooking = once(options(15, {
	wallHours: 5,
	pulses: [{
		pod: 0,
		from: cookFrom,
		to: cookTo,
		rate: 36
	}],
	// The plugin restarts mid-pulse, from a save up to 15 minutes old
	actions: [{
		pod: 0,
		action: 'restart',
		time: cookFrom + 25 * MINUTE
	}]
}))

test('a cooking pulse at base 15: the plugin keeps the gap, sends nothing after Active off, starts on time', () => {
	assertPlugin(cooking())
	assert.equal(cooking().pods[0].memory.direction, 'HEAT', describe(cooking().pods[0]))
})

// Design finding (rev 9 item 21, readings 1-3 min late): Climate React stops the heat at 361.5 min (26.4), but the
// plugin's refresh still sees the 24.9 reading from 358.5, finds the room past start and sends on HEAT at 363 (26.7),
// then off at 364.5. That 1.5 minute "run" leaves a HEAT stop at 26.7 with a 12 °C/h run slope, and the cooking pulse
// (27.9 at 378, rising) then reads as a missed stop: "would force off" at 377.3
test('a cooking pulse at base 15: no "would force" without a loss', { todo: 'design: a late reading restarts the AC Climate React just stopped (363 min); the pulse then reads as a missed stop' }, () => {
	assertNoFalseForces(cooking())
})

// Rev 6: Climate React started HEAT by a crossing 7.5 min after AUTO stopped a COOL run; fixed by rev 7 item 1
test('a cooking pulse at base 15: no start by anyone within the gap', () => {
	assertLoop(cooking())
})

// Rev 6 corrected 123.5 min after the pulse (the pulse's estimates took over again); fixed by rev 7 items 2-4 and 7
test('a cooking pulse at base 15: a wrong COOL is corrected within 60 minutes of the pulse ending', () => {
	const pod = cooking().pods[0]

	assert.ok(settledAfter(pod, cookFrom, cookTo, 'HEAT') <= HOUR, `${settledAfter(pod, cookFrom, cookTo, 'HEAT') / MINUTE} min: ${describe(pod)}`)
})

const sunFrom = START + 10 * HOUR
const sunTo = sunFrom + 3 * HOUR
const sun = once(options(18, {
	pulses: [{
		pod: 0,
		from: sunFrom,
		to: sunTo,
		rate: 15
	}],
	// The plugin restarts as the sun leaves, from a save up to 15 minutes old
	actions: [{
		pod: 0,
		action: 'restart',
		time: sunTo + 10 * MINUTE
	}]
}))

test('a sun pulse at base 18: the plugin keeps the gap, sends nothing after Active off, starts on time', () => {
	assertPlugin(sun())
	assert.equal(sun().pods[0].memory.direction, 'HEAT', describe(sun().pods[0]))
})

// Design finding (rev 9 item 12): the COOL run after the sun ends at 805.5 min; its stop is recorded at 24.4 (a late
// reading) with the run's average slope, -2.0 °C/h, over a run that mostly held the room against the sun. The room
// then falls toward its base (18) faster than half of that, so "would force off" fires at 816.8 and 846.8 with nothing
// lost. Half the run's average slope is too low a bar after a long holding run
test('a sun pulse at base 18: no "would force" without a loss', { todo: 'design: room falling to base 18 after a COOL run passes "half the run\'s average slope" (-2 °C/h); 816.8, 846.8 min' }, () => {
	assertNoFalseForces(sun())
})

test('a sun pulse at base 18: no flapping (rev 6 flapped three times in 6 minutes at 901.5 min)', () => {
	assertLoop(sun())
})

// Rev 8 item 10: the correction is measured from the end of the first run after the transient (cooling the sunny room
// from 27.7 down to the target is wanted), not from the sun leaving
test('a sun pulse at base 18: a wrong COOL is corrected within 60 minutes of the end of the first run after the sun', () => {
	const pod = sun().pods[0]
	const runEnd = pod.ends.find(end => {
		return end.time >= sunTo
	}).time

	assert.ok(settledAfter(pod, sunFrom, runEnd, 'HEAT') <= HOUR, `${settledAfter(pod, sunFrom, runEnd, 'HEAT') / MINUTE} min: ${describe(pod)}`)
})

test('a door opened for 5 minutes at base 15 does not flip AUTO', () => {
	const sim = simulate(options(15, {
		doors: [{
			pod: 0,
			from: START + 6 * HOUR,
			to: START + 6 * HOUR + 5 * MINUTE
		}]
	}))
	const pod = sim.pods[0]

	assertPlugin(sim)
	assertNoFalseForces(sim)
	assertLoop(sim)
	assert.deepEqual(pod.flips, [], describe(pod))
})

test('a restart while the AC runs keeps the direction and sends nothing extra', () => {
	const sim = simulate(options(15, {
		actions: [{
			pod: 0,
			action: 'restart',
			when: (pod, now) => {
				return now > START + 5 * HOUR && pod.sensibo.on
			}
		}]
	}))
	const pod = sim.pods[0]
	const restart = sim.actions[0].firedAt

	assertPlugin(sim)
	assertNoFalseForces(sim)
	assertLoop(sim)
	assert.ok(restart, 'never restarted')
	assert.ok(pod.restarts[0].savedAge <= 15 * 60 * 1000, JSON.stringify(pod.restarts))
	assert.deepEqual(pod.flips, [], describe(pod))
	assert.deepEqual(sendsBetween(pod, restart, restart + 6 * HOUR), [], describe(pod))
})

const fahrenheit = once(options(15, { usesFahrenheit: true }))

test('Fahrenheit: base 15 heats between the thresholds climateReactThresholds builds', () => {
	const pod = fahrenheit().pods[0]

	assertPlugin(fahrenheit())
	assertNoFalseForces(fahrenheit())
	assert.equal(pod.memory.direction, 'HEAT', describe(pod))
	// climateReactThresholds turns a 1 °F overshoot into 1.8 °C (see the hand-back): HEAT works between 25 and 26.8
	assert.ok(shareWithin(pod, START + 4 * HOUR, 24, 27.3) >= 0.9, `${shareWithin(pod, START + 4 * HOUR, 24, 27.3)}`)
})

// Rev 6 flipped 12 times a day (the guard's reach sat inside the heating band); fixed by rev 7 item 6
test('Fahrenheit: at most 6 flips a day and no flapping', () => {
	assertLoop(fahrenheit())
})

// Force-sends are armed here (alpha.18 only logs them, see the log-only test below)
const missed = once(options(18, {
	armForces: true,
	missed: [{
		pod: 0,
		kind: 'start',
		from: START + 4 * HOUR,
		count: 1
	}, {
		pod: 0,
		kind: 'stop',
		from: START + 7 * HOUR,
		count: 1
	}]
}))

test('a missed IR start is recovered by a force-send', () => {
	const sim = missed()
	const pod = sim.pods[0]
	const [start] = sim.missed
	const onAgain = pod.readings.find(reading => {
		return reading.time > start.lostAt && reading.on
	})

	assertPlugin(sim)
	assertNoFalseForces(sim)
	assert.ok(start.lostAt, 'the injector lost nothing')
	assert.ok(pod.forces.some(force => {
		return force.what === 'start' && force.time > start.lostAt
	}), JSON.stringify(pod.forces))
	assert.ok(onAgain && onAgain.time - start.lostAt <= 20 * MINUTE, `on again ${onAgain ? (onAgain.time - start.lostAt) / MINUTE : 'never'} min after the lost start`)
})

// Rev 7 sent no force-off for the stop lost at 469.5 min (20 min / 0.5 °C past the threshold was too tight) and flipped
// to COOL at 525; rev 8 item 11 measures from the room at the stop and keeps the live estimate out meanwhile
test('a missed IR start and a missed IR stop are recovered by force-sends', () => {
	const sim = missed()
	const pod = sim.pods[0]
	const [start, stop] = sim.missed

	assertPlugin(sim)
	assertNoFalseForces(sim)
	assert.ok(start.lostAt && stop.lostAt, 'the injector lost nothing')

	const onAgain = pod.readings.find(reading => {
		return reading.time > start.lostAt && reading.on
	})
	const offAgain = pod.readings.find(reading => {
		return reading.time > stop.lostAt && !reading.on
	})

	assert.ok(pod.forces.length >= 2, JSON.stringify(pod.forces))
	assert.ok(onAgain && onAgain.time - start.lostAt <= 20 * MINUTE, `on again ${onAgain ? (onAgain.time - start.lostAt) / MINUTE : 'never'} min after the lost start`)
	// The force-off needs the room 0.3 °C past where it stopped and moving that way, within 45 minutes of the stop
	assert.ok(pod.forces.some(force => {
		return force.what === 'off' && force.time > stop.lostAt && force.time - stop.lostAt <= 45 * MINUTE
	}), JSON.stringify(pod.forces))
	assert.ok(offAgain && offAgain.time - stop.lostAt <= 45 * MINUTE, `off again ${offAgain ? (offAgain.time - stop.lostAt) / MINUTE : 'never'} min after the lost stop`)
})

test('a missed IR stop does not flip AUTO', () => {
	assert.deepEqual(missed().pods[0].flips, [], describe(missed().pods[0]))
})

for (const kind of ['start', 'stop']) {
	test(`alpha.18 log-only: a missed IR ${kind} is logged as "would force", nothing is force-sent`, () => {
		// Unarmed, a lost start is never recovered by the plugin: the AC stays off while Sensibo reports it on
		const sim = simulate(options(18, {
			missed: [{
				pod: 0,
				kind,
				from: START + 7 * HOUR,
				count: 1
			}]
		}))
		const pod = sim.pods[0]
		const lost = sim.missed[0].lostAt

		assertPlugin(sim)
		assertNoFalseForces(sim)
		assert.ok(lost, 'the injector lost nothing')
		assert.deepEqual(pod.forces, [])
		assert.ok(pod.wouldForces.some(force => {
			return force.type === 'wouldForce' && force.reason === `missed ${kind}` && force.time - lost <= 45 * MINUTE
		}), JSON.stringify(pod.wouldForces))
	})
}

const throttledFrom = START + 6 * HOUR
const throttled = once(options(18, {
	failures: [{
		// Sensibo throttles a fifth of all commands all day
		from: START,
		to: START + 24 * HOUR,
		rate: 0.2,
		kinds: ['ac', 'climateReact']
	}, {
		// and for 20 minutes every Climate React write fails while the AC writes land
		pod: 0,
		from: throttledFrom,
		to: throttledFrom + 20 * MINUTE,
		rate: 1,
		kinds: ['climateReact']
	}],
	actions: [{
		pod: 0,
		action: 'target',
		time: throttledFrom + 5 * MINUTE,
		value: 23
	}, {
		pod: 0,
		action: 'restart',
		time: throttledFrom + 10 * MINUTE
	}]
}))

test('429s: the plugin keeps its guarantees when commands fail, Climate React writes included', () => {
	assertPlugin(throttled())
	assertNoFalseForces(throttled())
	assertLoop(throttled())
})

test('429s: Sensibo has the new target\'s Climate React within 6 minutes of the writes landing again', () => {
	const pod = throttled().pods[0]
	const landed = pod.sends.find(send => {
		return send.time >= throttledFrom + 20 * MINUTE && send.ok && send.what.startsWith('climateReact')
	})

	assert.ok(landed && landed.time - (throttledFrom + 20 * MINUTE) <= 6 * MINUTE, JSON.stringify(pod.sends.filter(send => {
		return send.time >= throttledFrom
	}).slice(0, 12)))
	assert.equal(pod.sensibo.climateReact.low, 23)
})

test('a 20 minute outage changes nothing for good', () => {
	const sim = simulate(options(18, {
		outages: [{
			from: START + 5 * HOUR,
			to: START + 5 * HOUR + 20 * MINUTE
		}]
	}))
	const pod = sim.pods[0]

	assertPlugin(sim)
	assertNoFalseForces(sim)
	assertLoop(sim)
	assert.deepEqual(pod.flips, [], describe(pod))
	assert.ok(shareWithin(pod, START + 4 * HOUR, 24, 26.5) >= 0.9)
})

/**
 * The wanted state at a pod's user transition at or after `from`, and the one before it
 * @param {Object} pod
 * @param {number} from
 * @returns {{before: Object, at: Object}}
 */
function aroundTransition(pod, from) {
	const index = pod.wantedLog.findIndex(entry => {
		return entry.userTransition && entry.time >= from
	})

	return {
		before: pod.wantedLog[index - 1],
		at: pod.wantedLog[index]
	}
}

test('a target change with a fresh estimate changes the wanted state within one refresh', () => {
	const at = START + 8 * HOUR
	const sim = simulate(options(23, {
		actions: [{
			pod: 0,
			action: 'target',
			time: at,
			value: 22
		}]
	}))
	const pod = sim.pods[0]
	const around = aroundTransition(pod, at)

	assertPlugin(sim)
	assertNoFalseForces(sim)
	assertLoop(sim)
	assert.ok(pod.memory.estimates.some(estimate => {
		return estimate.time > at - 3 * HOUR && estimate.time <= at
	}), 'no estimate before the change')
	assert.ok(around.at.time - at <= 90 * 1000)
	assert.notDeepEqual(around.at.wanted, around.before.wanted)
})

test('a target change with no estimate yet changes the wanted state within one refresh', () => {
	const at = START + 10 * MINUTE
	const sim = simulate(options(18, {
		actions: [{
			pod: 0,
			action: 'target',
			time: at,
			value: 27
		}]
	}))
	const pod = sim.pods[0]
	const around = aroundTransition(pod, at)

	assertPlugin(sim)
	assertNoFalseForces(sim)
	assertLoop(sim)
	assert.equal(pod.memory.estimates.filter(estimate => {
		return estimate.time <= at
	}).length, 0)
	assert.notDeepEqual(around.at.wanted, around.before.wanted)
	assert.equal(around.at.wanted.climateReact.low, 27)
})

test('Active off while the AC runs: no plugin send afterwards', () => {
	const sim = simulate(options(15, {
		actions: [{
			pod: 0,
			action: 'activeOff',
			when: (pod, now) => {
				return now > START + 3 * HOUR && pod.sensibo.on && now - pod.starts[pod.starts.length - 1].time > 5 * MINUTE
			}
		}]
	}))
	const pod = sim.pods[0]

	assertPlugin(sim)
	assertNoFalseForces(sim)
	assertLoop(sim)
	assert.ok(pod.activeOffAt)
	assert.equal(pod.physical.on, false)
})

test('Active off right after a start: no plugin send afterwards', () => {
	const sim = simulate(options(15, {
		actions: [{
			pod: 0,
			action: 'activeOff',
			when: (pod, now) => {
				const last = pod.starts[pod.starts.length - 1]

				return now > START + 2 * HOUR && last && now - last.time <= 90 * 1000
			}
		}]
	}))
	const pod = sim.pods[0]

	assertPlugin(sim)
	assertNoFalseForces(sim)
	assertLoop(sim)
	assert.ok(pod.activeOffAt)
	assert.equal(pod.physical.on, false)
})

test('alpha.19 preview: with the short-term run on, a cooking pulse at base 15 keeps the plugin guarantees', () => {
	const sim = simulate(options(15, {
		shortTermRun: true,
		pulses: [{
			pod: 0,
			from: cookFrom,
			to: cookTo,
			rate: 36
		}]
	}))

	// The pulse's "would force" is the cooking finding above
	assertPlugin(sim)
})

test('five ACs at mixed bases (23 to 27) on one outdoor unit keep the gap and the flip bound', () => {
	const sim = simulate(options(25, {
		seed: 7,
		hours: 36,
		wallHours: 5,
		actions: [{
			pod: 0,
			action: 'restart',
			time: START + 20 * HOUR
		}]
	}))

	assertPlugin(sim)
	assertNoFalseForces(sim)
	assertLoop(sim)
})
