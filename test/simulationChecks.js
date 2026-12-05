/**
 * Checks and helpers shared by the simulation tests (autoSimulation.test.js, autoSettingsMatrix.test.js)
 */

import assert from 'node:assert/strict'
import {
	gapViolations, HOUR, maxFlipsPerDay, MINUTE, rapidFlips, sendsAfterActiveOff, START
} from './autoSimulator.js'

/**
 * What a pod did, for assertion messages
 * @param {Object} pod
 * @returns {string}
 */
export function describe(pod) {
	const phases = pod.phases.map(phase => {
		return `${((phase.time - START) / MINUTE).toFixed(1)}m ${phase.to} (${phase.reason})`
	})

	return `pod ${pod.index} base ${pod.base}: ${phases.join(', ')}`
}

/**
 * @param {Object[]} starts
 * @returns {string}
 */
export function minutes(starts) {
	return JSON.stringify(starts.map(start => {
		return `${start.mode} ${start.source} at ${(start.time - START) / MINUTE}m`
	}))
}

/**
 * What the plugin guarantees in every scenario: it never starts the AC within the gap, never sends after a user
 * Active off, and ARMED asks to start within one refresh once past start
 * @param {Object} sim
 */
export function assertPlugin(sim) {
	for (const pod of sim.pods) {
		const gaps = gapViolations(pod, ['plugin'])

		assert.deepEqual(gaps, [], `plugin started within the gap: ${minutes(gaps)} ${describe(pod)}`)
		assert.deepEqual(sendsAfterActiveOff(pod), [], `sent after a user Active off: ${describe(pod)}`)
		assert.deepEqual(pod.lateStarts, [], `ARMED did not start within one refresh once past start: ${describe(pod)}`)
	}
}

/**
 * The (would-be) forces of a pod with no loss injected for it
 * @param {Object} sim
 * @param {Object} pod
 * @param {string} reason
 * @returns {Object[]}
 */
export function falseForces(sim, pod, reason) {
	const lost = sim.missed.some(entry => {
		return entry.pod === pod.index && entry.lostAt !== undefined
	})

	return lost
		? []
		: pod.wouldForces.filter(force => {
				return force.reason === reason
			})
}

/**
 * Rev 9 item 12: no "would force start" on a pod unless a loss was injected for it. Missed stops are counted instead
 * (rev 12 item 31: cooking and sun are expected to trip the log-only detector), see the report at the end.
 * @param {Object} sim
 */
export function assertNoFalseForces(sim) {
	for (const pod of sim.pods) {
		assert.deepEqual(falseForces(sim, pod, 'missed start').map(force => {
			return `${force.reason} at ${(force.time - START) / MINUTE}m`
		}), [], `would force start with no loss injected: ${describe(pod)}`)
	}
}

/**
 * What the design promises for the whole loop: no start by anyone (Climate React included) within the gap, at most
 * 6 HEAT/COOL flips a day, and none within 10 minutes of the previous one
 * @param {Object} sim
 */
export function assertLoop(sim) {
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
export function shareWithin(pod, from, low, high) {
	const readings = pod.readings.filter(reading => {
		return reading.time >= from
	})

	return readings.filter(reading => {
		return reading.value >= low && reading.value <= high
	}).length / readings.length
}

/**
 * What a lost stop cost: HEAT/COOL flips after it, the peak reading after it, and how long the AC kept running (in any
 * mode) until it was first off again
 * @param {Object} sim
 * @param {Object} stop  the injector entry
 * @returns {{flips: number, peak: number, acOn: number, pod: Object}}
 */
export function lostStopCost(sim, stop) {
	const pod = sim.pods[0]
	const after = pod.readings.filter(reading => {
		return reading.time >= stop.lostAt
	})
	const offAgain = after.find(reading => {
		return !reading.on
	})

	return {
		flips: pod.flips.filter(flip => {
			return flip.time >= stop.lostAt
		}).length,
		peak: Math.max(...after.map(reading => {
			return reading.value
		})),
		acOn: offAgain ? offAgain.time - stop.lostAt : Infinity,
		pod
	}
}

/**
 * Rev 12 item 34's bound for a lost stop with force-off armed: at most one flip, the room never past target + 3 °C, and
 * (rev 12 item 31) the AC off again within 45 minutes
 * @param {Object} sim
 * @param {Object} stop  the injector entry
 */
export function assertForcedOffBound(sim, stop) {
	const cost = lostStopCost(sim, stop)

	assertPlugin(sim)
	assert.ok(cost.flips <= 1, `${cost.flips} flips: ${describe(cost.pod)}`)
	assert.ok(cost.peak <= 25 + 3, `peak ${cost.peak}: ${describe(cost.pod)}`)
	assert.ok(cost.acOn <= 45 * MINUTE, `AC on ${cost.acOn / MINUTE} min: ${describe(cost.pod)}`)
}

/**
 * The value at fraction q of sorted values (nearest rank)
 * @param {number[]} values
 * @param {number} q
 * @returns {number}
 */
export function quantile(values, q) {
	const sorted = [...values].sort((a, b) => {
		return a - b
	})

	return sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]
}

/**
 * Every command to every pod fails with probability 0.2 for the whole run
 * @param {number} hours
 * @returns {Object[]}
 */
export function throttledFor(hours) {
	return [{
		from: START,
		to: START + hours * HOUR,
		rate: 0.2,
		kinds: ['ac', 'climateReact']
	}]
}
