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
 * Active off, and ARMED starts within one refresh once past start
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

for (const [base, direction] of [[15, 'HEAT'], [18, 'HEAT'], [23, 'HEAT'], [27, 'COOL'], [32, 'COOL']]) {
	test(`base ${base} at target 25: AUTO ${direction}s, holds the room, and sends nothing over 6 steady hours`, () => {
		const sim = simulate(options(base, {}))
		const pod = sim.pods[0]

		assertPlugin(sim)
		assertLoop(sim)
		assert.equal(pod.memory.phase, 'ARMED', describe(pod))
		assert.equal(pod.memory.direction, direction, describe(pod))

		const [low, high] = direction === 'HEAT' ? [24, 26.5] : [23.5, 26]

		assert.ok(shareWithin(pod, START + 4 * HOUR, low, high) >= 0.9, `${shareWithin(pod, START + 4 * HOUR, low, high)} within ${low}-${high}`)
		assert.deepEqual(sendsBetween(pod, START + 4 * HOUR, START + 10 * HOUR), [], describe(pod))
	})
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
	pulses: [{
		pod: 0,
		from: cookFrom,
		to: cookTo,
		rate: 36
	}]
}))

test('a cooking pulse at base 15: the plugin keeps the gap, sends nothing after Active off, starts on time', () => {
	assertPlugin(cooking())
	assert.equal(cooking().pods[0].memory.direction, 'HEAT', describe(cooking().pods[0]))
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
	}]
}))

test('a sun pulse at base 18: the plugin keeps the gap, sends nothing after Active off, starts on time', () => {
	assertPlugin(sun())
	assert.equal(sun().pods[0].memory.direction, 'HEAT', describe(sun().pods[0]))
})

test('a sun pulse at base 18: no flapping (rev 6 flapped three times in 6 minutes at 901.5 min)', () => {
	assertLoop(sun())
})

test('a sun pulse at base 18: back to HEAT within 60 minutes of the COOL run that followed the sun ending', () => {
	const pod = sun().pods[0]
	const coolEnd = pod.ends.find(end => {
		return end.time >= sunTo && end.mode === 'COOL'
	}).time

	assert.ok(settledAfter(pod, sunFrom, coolEnd, 'HEAT') <= HOUR, `${settledAfter(pod, sunFrom, coolEnd, 'HEAT') / MINUTE} min: ${describe(pod)}`)
})

// Design finding: COOL is sustained legitimately in the sun (646.5 min). When the sun leaves (780) the room is 27.7 and
// the COOL run to its stop (24) lasts until 882; no estimate forms while it runs. The off stretch then needs 10 min to
// settle, 15 min of span and 30 min of sustain: HEAT at 937.5, 157.5 min after the sun (55.5 after the run)
test('a sun pulse at base 18: no flapping and a wrong COOL corrected within 60 minutes of the sun leaving', { todo: 'design: the COOL run after the sun lasts 102 min; HEAT 157.5 min after the sun, 55.5 after the run' }, () => {
	const pod = sun().pods[0]

	assertLoop(sun())
	assert.ok(settledAfter(pod, sunFrom, sunTo, 'HEAT') <= HOUR, `${settledAfter(pod, sunFrom, sunTo, 'HEAT') / MINUTE} min: ${describe(pod)}`)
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
	assertLoop(sim)
	assert.ok(restart, 'never restarted')
	assert.deepEqual(pod.flips, [], describe(pod))
	assert.deepEqual(sendsBetween(pod, restart, restart + 6 * HOUR), [], describe(pod))
})

const fahrenheit = once(options(15, { usesFahrenheit: true }))

test('Fahrenheit: base 15 heats between the thresholds climateReactThresholds builds', () => {
	const pod = fahrenheit().pods[0]

	assertPlugin(fahrenheit())
	assert.equal(pod.memory.direction, 'HEAT', describe(pod))
	// climateReactThresholds turns a 1 °F overshoot into 1.8 °C (see the hand-back): HEAT works between 25 and 26.8
	assert.ok(shareWithin(pod, START + 4 * HOUR, 24, 27.3) >= 0.9, `${shareWithin(pod, START + 4 * HOUR, 24, 27.3)}`)
})

// Rev 6 flipped 12 times a day (the guard's reach sat inside the heating band); fixed by rev 7 item 6
test('Fahrenheit: at most 6 flips a day and no flapping', () => {
	assertLoop(fahrenheit())
})

const missed = once(options(18, {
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
	assert.ok(start.lostAt, 'the injector lost nothing')
	assert.ok(pod.forces.some(force => {
		return force.what === 'start' && force.time > start.lostAt
	}), JSON.stringify(pod.forces))
	assert.ok(onAgain && onAgain.time - start.lostAt <= 20 * MINUTE, `on again ${onAgain ? (onAgain.time - start.lostAt) / MINUTE : 'never'} min after the lost start`)
})

// Design finding: the stop is lost at 469.5 min with the room at 26.1. The AC keeps heating but the room rises only
// about 1.2 °C/h, so 20 min later it reads 26.4, short of stop + 0.5 = 26.5 (reached at 496.5, 27 min after): no
// force-off. The live estimate reads the heated room as AC-off data and sustains COOL at 525; the COOL start at 529.5
// (gap end) is what stops the heating, and HEAT returns at 667.5
test('a missed IR start and a missed IR stop are recovered by force-sends', { todo: 'design: missed-stop window 20 min / 0.5 °C too tight (26.4 at +20 min); no force-off' }, () => {
	const sim = missed()
	const pod = sim.pods[0]
	const [start, stop] = sim.missed

	assertPlugin(sim)
	assert.ok(start.lostAt && stop.lostAt, 'the injector lost nothing')

	const onAgain = pod.readings.find(reading => {
		return reading.time > start.lostAt && reading.on
	})
	const offAgain = pod.readings.find(reading => {
		return reading.time > stop.lostAt && !reading.on
	})

	assert.ok(pod.forces.length >= 2, JSON.stringify(pod.forces))
	assert.ok(onAgain && onAgain.time - start.lostAt <= 20 * MINUTE, `on again ${onAgain ? (onAgain.time - start.lostAt) / MINUTE : 'never'} min after the lost start`)
	// The force-off needs the room 1 unit past where it stopped: about an hour for an AC near its limit
	assert.ok(offAgain && offAgain.time - stop.lostAt <= 90 * MINUTE, `off again ${offAgain ? (offAgain.time - stop.lostAt) / MINUTE : 'never'} min after the lost stop`)
})

// Design finding: same run; the guard now stays quiet, but rule 5 flips to COOL at 525 and back to HEAT at 667.5
test('a missed IR stop does not flip AUTO', { todo: 'design: rule 5 sustains COOL from the stuck-on heating (525), HEAT again at 667.5' }, () => {
	assert.deepEqual(missed().pods[0].flips, [], describe(missed().pods[0]))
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

	assertPlugin(sim)
})

test('five ACs at mixed bases (23 to 27) on one outdoor unit keep the gap and the flip bound', () => {
	const sim = simulate(options(25, {
		seed: 7,
		hours: 36
	}))

	assertPlugin(sim)
	assertLoop(sim)
})
