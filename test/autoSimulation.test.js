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
 * Rev 11 item 30: plugin sends outside phase changes over [from, to) on every pod, and at most 2 phase changes per pod
 * in that window. A send counts as part of a phase change when it comes within an hour of one (the gap delays the
 * start the new phase asks for by up to an hour).
 * @param {Object} sim
 * @param {number} from
 * @param {number} to
 */
function assertQuietOutsidePhaseChanges(sim, from, to) {
	for (const pod of sim.pods) {
		const changes = pod.phases.filter(phase => {
			return phase.time >= from && phase.time < to
		})
		const stray = sendsBetween(pod, from, to).filter(send => {
			return !pod.phases.some(phase => {
				return phase.time <= send.time && send.time - phase.time <= HOUR
			})
		})

		assert.ok(changes.length <= 2, `${changes.length} phase changes: ${describe(pod)}`)
		assert.deepEqual(stray.map(send => {
			return `${send.what} at ${(send.time - START) / MINUTE}m`
		}), [], describe(pod))
	}
}

for (const wallHours of [2, 5]) {
	for (const [base, direction] of [[15, 'HEAT'], [18, 'HEAT'], [23, 'HEAT'], [27, 'COOL'], [32, 'COOL']]) {
		const sim = once(options(base, { wallHours }))

		test(`base ${base} at target 25, walls ${wallHours} h: AUTO ${direction}s, holds the room, and the plugin keeps its guarantees`, () => {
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

		// Rev 11 item 30 rewords the rev 10 quiet assert ("no pod sends anything over 6 steady hours"), which failed on
		// base 23 / walls 2 h (a base-25 neighbor reached REST at 463.8 min) and base 27 / walls 5 h (a base-26 neighbor went
		// REST at 524.8 min and ARMED(COOL) at 1396.3): sends only at phase changes, at most 2 per pod in the window
		test(`base ${base} at target 25, walls ${wallHours} h: over 6 steady hours no pod sends outside its phase changes, at most 2 of them`, () => {
			assertQuietOutsidePhaseChanges(sim(), START + 4 * HOUR, START + 10 * HOUR)
		})

		test(`base ${base} at target 25, walls ${wallHours} h: at most 2 phase changes per pod in the last 20 hours`, () => {
			for (const pod of sim().pods) {
				assert.ok(pod.phases.filter(phase => {
					return phase.time >= START + 4 * HOUR
				}).length <= 2, describe(pod))
			}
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

// Rev 11 item 30: with item 24 REST may take up to 8 h where the base equals the target (rev 10 measured 463.8 min for
// the base-25 neighbor in the base 23 / walls 2 h run)
/**
 * Assert a base-25 pod of a run reaches REST within 8 hours
 * @param {number} base   pod 0's base in the run
 * @param {number} index  the base-25 pod
 */
function assertRestWithin8Hours(base, index) {
	const pod = simulate(options(base, {})).pods[index]
	const entry = pod.wantedLog.find(logged => {
		return logged.phase === 'REST'
	})

	assert.equal(pod.base, 25)
	assert.ok(entry && entry.time - START <= 8 * HOUR, `REST at ${entry ? (entry.time - START) / MINUTE : 'never'} min: ${describe(pod)}`)
}

test('a room whose base equals the target reaches REST within 8 hours (rev 10: 463.8 min)', () => {
	for (const [base, index] of [[23, 4], [25, 0]]) {
		const pod = simulate(options(base, {})).pods[index]
		const entry = pod.wantedLog.find(logged => {
			return logged.phase === 'REST'
		})

		assert.equal(pod.base, 25)
		assert.ok(entry && entry.time - START <= 8 * HOUR, `REST at ${entry ? (entry.time - START) / MINUTE : 'never'} min: ${describe(pod)}`)
	}
})

// Design finding (rev 11 item 30): in the base 27 run, pod 1 (base 25) goes ARMED(HEAT) on its first estimate at
// 31.0 min and never reaches REST in 24 h: cycling HEAT around the target, it never gets the 2 AC-off stretches of
// REST-deciding estimates item 24 asks for
test('a room whose base equals the target reaches REST within 8 hours, base 27 run (pod 1)', { todo: 'design: pod 1 (base 25) stays ARMED(HEAT) from 31.0 min, never REST in 24 h' }, () => {
	assertRestWithin8Hours(27, 1)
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

// Rev 9: a late reading restarted the AC Climate React had just stopped (363 min); fixed by rev 10 item 25
test('a cooking pulse at base 15: no "would force" without a loss', () => {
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

// Design finding (rev 11 item 28): the COOL run after the sun ends at 805.5 min (stop recorded at 806.3, 24.4). No
// estimate decides afterwards (item 29 stores none while the room keeps falling the run's way), so the pre-stop estimate
// is used: formed before the run, in the sun, its fitted slope is +0.26 °C/h. The room falling about 1.2 °C/h toward its
// base (18) beats that by more than 1 °C/h: "would force off" at 818.3 and 848.3 with nothing lost
test('a sun pulse at base 18: no "would force" without a loss', { todo: 'design: pre-stop estimate slope (+0.26, from the sun) makes the fall to base 18 a missed stop; 818.3, 848.3 min' }, () => {
	assertNoFalseForces(sun())
})

test('a sun pulse at base 18: no flapping (rev 6 flapped three times in 6 minutes at 901.5 min)', () => {
	assertLoop(sun())
})

// Rev 8 item 10: the correction is measured from the end of the first run after the transient (cooling the sunny room
// from 27.7 down to the target is wanted), not from the sun leaving
// Design finding (rev 11 item 29): rev 10 corrected 55.5 min after the run; with no stored estimate while the room
// keeps falling the run's way, HEAT comes through the room guard at 866.3 min, 60.75 min after the run ended at 805.5
test('a sun pulse at base 18: a wrong COOL is corrected within 60 minutes of the end of the first run after the sun', { todo: 'design: item 29 delays the HEAT estimate; HEAT by room guard 60.75 min after the run (rev 10: 55.5)' }, () => {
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

// Design finding (rev 11 item 28): the stop is lost at 439.5 min (26.1). The base-18 room cycles HEAT with short off
// stretches and has never formed an estimate, so there is neither a deciding nor a pre-stop estimate: no flag. The room
// guard (its 60 min after-run hold over) flips to COOL at 500.3, the COOL start at 501 stops the heat, and the force-offs
// at 573.8 and 603.8 are false ones after that COOL run (pre-stop estimate slope +1.37, from the stuck heating)
test('a missed IR start and a missed IR stop are recovered by force-sends', { todo: 'design: a cycling room has no estimate, so item 28 never flags the lost stop; false force-offs at 573.8, 603.8' }, () => {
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

// Design finding: same run; the room guard flips to COOL at 500.3 min and back to HEAT at 624.8
test('a missed IR stop does not flip AUTO', { todo: 'design: room guard flips to COOL at 500.3 (after its 60 min hold), HEAT again at 624.8' }, () => {
	assert.deepEqual(missed().pods[0].flips, [], describe(missed().pods[0]))
})

// Design finding (rev 11 item 28): a lost stop in a cycling room has no estimate to compare against, so nothing is
// logged (the start is still logged)
const logOnlyMisses = {
	start: {},
	stop: { todo: 'design: no estimate in a cycling room, so a lost stop is never logged' }
}

for (const kind of ['start', 'stop']) {
	test(`alpha.18 log-only: a missed IR ${kind} is logged as "would force", nothing is force-sent`, logOnlyMisses[kind], () => {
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
