/**
 * Pod outages with the shipped settle window (sensibo/podConnection.js: AUTO neither steps nor sends for an offline pod;
 * for 30 minutes after it is back it is stepped as usual but starts nothing by itself; Climate React in Sensibo is left
 * alone). Readings come back low: December's reconnects (4 °C low, true within 25 minutes) or 8 Dec's slower one
 * (4.8 °C low, a 15 minute time constant). Outages of 20 minutes, 1 hour and 3 hours, in the house's rooms in winter,
 * on a mild day and in summer, with the live settings. Asserted: the design's pass/fail, nothing sent while a pod is
 * offline, no start by AUTO while its readings settle, and no missed-start detection with no start lost. Diagnostics:
 * what Climate React did on the low readings during the window (a HEAT start is the design's accepted downside), and
 * the opposite starts that followed.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
	HOUR, HOUSE_ROOMS, MINUTE, simulate, START
} from './autoSimulator.js'
import {
	addCost, assertRangeModel, costLine, emptyCost, falseStartForces
} from './simulationChecks.js'
import { SETTLE_MILLISECONDS } from '../sensibo/podConnection.js'

const SEASONS = [{
	name: 'winter',
	bases: [19, 20, 20.5, 21, 19.5]
}, {
	name: 'mild',
	bases: [23, 24.5, 25.5, 26.5, 24.2]
}, {
	name: 'summer',
	bases: [29, 30, 30.5, 31, 29.5]
}]
const LENGTHS = [20 * MINUTE, HOUR, 3 * HOUR]
const SEEDS = [1, 2, 3]

/**
 * @param {Object} season
 * @param {number} length  milliseconds
 * @param {undefined|number} outageTau
 * @param {number} seed
 * @returns {Object}
 */
function outageSim(season, length, outageTau, seed) {
	return simulate({
		bases: season.bases,
		target: 24,
		targets: null,
		rangeWidth: 2,
		switchDelay: 15,
		usesFahrenheit: false,
		seed,
		hours: 24,
		wallHours: 1,
		rooms: HOUSE_ROOMS,
		baseDrift: {
			amplitude: 1.5,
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
		repeatClimateReactAction: 3,
		coupling: null,
		sharedOutdoorUnit: false,
		fan: {
			autoFanSpeed: 'quiet',
			userLevel: 'high'
		},
		settleWindow: true,
		outageTau,
		// Two pods out at different times, one of them twice
		podOutages: [{
			pod: 1,
			from: START + 5 * HOUR + seed * 7 * MINUTE,
			to: START + 5 * HOUR + seed * 7 * MINUTE + length
		}, {
			pod: 3,
			from: START + 11 * HOUR + seed * 11 * MINUTE,
			to: START + 11 * HOUR + seed * 11 * MINUTE + length
		}, {
			pod: 1,
			from: START + 17 * HOUR,
			to: START + 17 * HOUR + length
		}]
	})
}

for (const season of SEASONS) {
	for (const outageTau of [undefined, 15 * MINUTE]) {
		test(`pod outages in the house's rooms (${season.name}, readings back ${outageTau ? '8 Dec\'s slow way' : 'December\'s way'}): 20 min, 1 h and 3 h`, t => {
			const failures = []
			const cost = emptyCost()
			let windowStarts = 0
			let windowHeat = 0
			let oppositeAfter = 0
			let outages = 0

			for (const length of LENGTHS) {
				for (const seed of SEEDS) {
					const sim = outageSim(season, length, outageTau, seed)
					const name = `${length / MINUTE} min seed ${seed}`

					try {
						assertRangeModel(sim, name)
					} catch (error) {
						failures.push(error.message.split('\n')[0])
					}

					const falseForces = falseStartForces(sim)

					if (falseForces.length) {
						failures.push(`${name}: would force start with no start lost ${JSON.stringify(falseForces)}`)
					}

					for (const outage of sim.podOutages) {
						const pod = sim.pods[outage.pod]
						const end = outage.backAt + SETTLE_MILLISECONDS
						const during = pod.starts.filter(start => {
							return start.time >= outage.to && start.time < end
						})
						const modes = new Set(during.map(start => {
							return start.mode
						}))

						outages++
						windowStarts += during.length
						windowHeat += during.filter(start => {
							return start.mode === 'HEAT'
						}).length
						// A run in the window followed by the other mode within 3 hours of the window's end
						oppositeAfter += pod.starts.some(start => {
							return start.time >= end && start.time < end + 3 * HOUR && modes.size && !modes.has(start.mode)
						})
							? 1
							: 0
					}

					addCost(cost, sim)
				}
			}

			t.diagnostic(`${outages} outages: Climate React starts in the settle window ${windowStarts} (HEAT ${windowHeat}); outages whose window run was followed by the other mode within 3 h ${oppositeAfter}`)
			t.diagnostic(costLine(cost))
			assert.deepEqual(failures, [])
		})
	}
}
