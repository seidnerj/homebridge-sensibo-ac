/**
 * The range model in closed loop (autoSimulator.js): five rooms on one shared outdoor unit, with every scenario family
 * the simulator models, each run under the design's pass/fail (rev 3): no start inside the range, a start requested
 * within one refresh of the room crossing a line (pod online, wait not running), no opposite start within the wait,
 * and the plugin's own guarantees (no sends after the user's Active off, no false force-start).
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
	gapViolations, HOUR, HOUSE_ROOMS, MINUTE, sendsAfterActiveOff, simulate, START, startsInsideRange
} from './autoSimulator.js'

const BASES = [20, 22, 24.5, 27, 29]

/**
 * Options for one scenario: the five pods around the range 24-26 unless overridden
 * @param {Object} overrides
 * @returns {Object}
 */
function scenario(overrides) {
	return {
		bases: BASES,
		target: 24,
		targets: null,
		usesFahrenheit: false,
		sharedOutdoorUnit: false,
		seed: 1,
		hours: 48,
		wallHours: 3,
		baseDrift: {
			amplitude: 3,
			periodHours: 24
		},
		failures: [],
		armForces: {
			off: true,
			start: false
		},
		pulses: [],
		doors: [],
		missed: [],
		outages: [],
		actions: [],
		repeatClimateReactAction: 0,
		coupling: null,
		fan: {
			autoFanSpeed: 'quiet',
			userLevel: 'low'
		},
		...overrides
	}
}

/**
 * @param {Object[]} starts
 * @returns {string}
 */
function minutes(starts) {
	return JSON.stringify(starts.map(start => {
		return `${start.mode} ${start.source} at ${((start.time - START) / MINUTE).toFixed(1)}m room ${start.room ?? start.value}`
	}))
}

/**
 * The design's pass/fail for every pod of a simulation
 * @param {Object} sim
 * @param {string} name
 */
function assertRangeModel(sim, name) {
	const delay = sim.settings.switchDelay

	for (const pod of sim.pods) {
		const label = `${name}, pod ${pod.index}`
		const inside = startsInsideRange(pod, ['plugin', 'climateReact'])
		const gaps = gapViolations(pod, ['plugin', 'climateReact'], delay)
		// A lost IR start, or an open door the run cannot beat, is a real reason a run does not move the room
		const lostStart = sim.missed.some(entry => {
			return entry.pod === pod.index && entry.lostAt !== undefined
		}) || sim.options.doors.some(door => {
			return door.pod === pod.index
		})

		assert.deepEqual(inside, [], `${label}: started inside the range ${minutes(inside)}`)
		assert.deepEqual(gaps, [], `${label}: opposite mode within the wait ${minutes(gaps)}`)
		assert.deepEqual(pod.lateStarts, [], `${label}: idle past a line ${minutes(pod.lateStarts)}`)
		assert.deepEqual(sendsAfterActiveOff(pod), [], `${label}: sent after the user's Active off`)

		if (!lostStart) {
			assert.equal(pod.wouldForces.filter(force => {
				return force.reason === 'missed start'
			}).length, 0, `${label}: would force start with no loss injected`)
		}
	}
}

for (const rangeWidth of [1, 2, 3]) {
	for (const switchDelay of [0, 15, 30]) {
		test(`abstract rooms, range width ${rangeWidth}, wait ${switchDelay} min`, () => {
			for (const wallHours of [1, 3, 8]) {
				const name = `width ${rangeWidth} wait ${switchDelay} walls ${wallHours}`

				assertRangeModel(simulate(scenario({
					rangeWidth,
					switchDelay,
					wallHours,
					sharedOutdoorUnit: switchDelay === 15
				})), name)
			}
		})
	}
}

test('the house\'s rooms with sun in the afternoons and the shared outdoor unit', () => {
	const pulses = []

	for (let day = 0; day < 2; day++) {
		for (const pod of [1, 2, 3]) {
			pulses.push({
				pod,
				from: START + day * 24 * HOUR + 12 * HOUR,
				to: START + day * 24 * HOUR + 15 * HOUR,
				rate: 1.5
			})
		}
	}

	for (const sharedOutdoorUnit of [false, true]) {
		assertRangeModel(simulate(scenario({
			rooms: HOUSE_ROOMS,
			bases: [21, 21.5, 22, 23, 22.5],
			pulses,
			sharedOutdoorUnit,
			coupling: {
				min: 0.05,
				max: 0.2
			}
		})), `house, shared ${sharedOutdoorUnit}`)
	}
})

test('429 bursts on AC and Climate React writes, and plugin outages', () => {
	assertRangeModel(simulate(scenario({
		failures: [{
			from: START + 2 * HOUR,
			to: START + 10 * HOUR,
			rate: 0.6,
			kinds: ['ac', 'climateReact']
		}],
		outages: [{
			from: START + 20 * HOUR,
			to: START + 21 * HOUR
		}]
	})), 'failures')
})

test('restarts, with and without the saved memory', () => {
	assertRangeModel(simulate(scenario({
		actions: [{
			time: START + 7 * HOUR,
			pod: 0,
			action: 'restart'
		}, {
			time: START + 19 * HOUR,
			pod: 0,
			action: 'restart',
			value: { lost: true }
		}]
	})), 'restarts')
})

test('a pod outage whose readings come back low, with the 60 minute settle window', () => {
	for (const outageTau of [undefined, 15 * MINUTE]) {
		assertRangeModel(simulate(scenario({
			settleWindow: true,
			outageTau,
			podOutages: [{
				pod: 1,
				from: START + 6 * HOUR,
				to: START + 8 * HOUR
			}, {
				pod: 3,
				from: START + 30 * HOUR,
				to: START + 31 * HOUR
			}]
		})), `pod outage, tau ${outageTau}`)
	}
})

test('the user: Active off and on, manual HEAT then AUTO again, and the range moved past the room', () => {
	assertRangeModel(simulate(scenario({
		actions: [{
			time: START + 3 * HOUR,
			pod: 0,
			action: 'activeOff'
		}, {
			time: START + 5 * HOUR,
			pod: 0,
			action: 'activeOn'
		}, {
			time: START + 9 * HOUR,
			pod: 3,
			action: 'manual',
			value: 'HEAT'
		}, {
			time: START + 10 * HOUR,
			pod: 3,
			action: 'auto'
		}, {
			time: START + 14 * HOUR,
			pod: 2,
			action: 'target',
			value: 20
		}, {
			time: START + 16 * HOUR,
			pod: 2,
			action: 'target',
			value: 27
		}, {
			time: START + 20 * HOUR,
			pod: 4,
			action: 'remote',
			value: {
				on: true,
				mode: 'HEAT',
				via: 'app'
			}
		}]
	})), 'user actions')
})

test('lost IR commands, Climate React repeats, doors and reading dips', () => {
	assertRangeModel(simulate(scenario({
		repeatClimateReactAction: 2,
		missed: [{
			pod: 0,
			kind: 'stop',
			from: START + 4 * HOUR,
			count: 1
		}, {
			pod: 4,
			kind: 'start',
			from: START + 4 * HOUR,
			count: 1
		}],
		doors: [{
			pod: 2,
			from: START + 11 * HOUR,
			to: START + 11.5 * HOUR
		}],
		readingOffsets: [{
			pod: 1,
			from: START + 13 * HOUR,
			to: START + 13.5 * HOUR,
			size: -1.5
		}]
	})), 'losses')
})

test('Fahrenheit ACs', () => {
	assertRangeModel(simulate(scenario({ usesFahrenheit: true })), 'fahrenheit')
})
