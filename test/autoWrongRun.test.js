/**
 * A run in one mode that leaves the room far on the other side of the target (8 Dec: AUTO's wrong COOL left the Living
 * Room 1.5-3 °C under its target, warming slowly in the sun). The pods run COOL at a target of 21 (summer: HEAT at 27)
 * for 3 hours, so the room ends near 20 (28); then the user sets 24. The rooms' bases sit 1-2.5 °C under 24 (summer: over
 * it), so the other mode is right, and the room comes back toward its base slowly: it neither moves further from the
 * target nor stays flat, which is what the opposite-mode memory asks of it for 12 hours after the run. Measured after the
 * change: hours until the right mode starts, minutes the room spends more than 1.5 °C on the wrong side of the target
 * with the AC off, and starts in the mode of the run.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
	HOUR, HOUSE_ROOMS, MINUTE, simulate, START
} from './autoSimulator.js'
import {
	assertPlugin, describe, quantile
} from './simulationChecks.js'

const SEEDS = [1, 2, 3, 4, 5]
const ROOM_SETS = [5, 12, 'house']
const CHANGE_AT = START + 3 * HOUR
const WATCH_HOURS = 14
const TARGET = 24
// Pods whose base is at least this far past the target on the right side
const FAR = 1.5
const SEASONS = [{
	name: 'winter',
	run: 'COOL',
	right: 'HEAT',
	from: 21,
	bases: [21.5, 22, 22.5, 22.75, 23]
}, {
	name: 'summer',
	run: 'HEAT',
	right: 'COOL',
	from: 27,
	bases: [26.5, 26, 25.5, 25.25, 25]
}]

/**
 * @param {Object} season
 * @param {number|string} rooms
 * @param {number} seed
 * @returns {Object}
 */
function run(season, rooms, seed) {
	return simulate({
		bases: season.bases,
		target: season.from,
		targets: null,
		usesFahrenheit: false,
		shortTermRun: false,
		seed,
		hours: 3 + WATCH_HOURS,
		wallHours: rooms === 'house' ? 2 : Number(rooms),
		rooms: rooms === 'house' ? HOUSE_ROOMS : null,
		baseDrift: null,
		startTemperatures: season.bases,
		legacy: {
			direction: season.run,
			lastMode: season.run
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
		actions: season.bases.map((base, pod) => {
			return {
				time: CHANGE_AT,
				pod,
				action: 'target',
				value: TARGET
			}
		}),
		repeatClimateReactAction: 0,
		coupling: null,
		sharedOutdoorUnit: false,
		fan: {
			autoFanSpeed: 'manual',
			userLevel: 'high'
		}
	})
}

/**
 * @param {Object} season
 * @returns {{hours: number[], wrongSide: number[], farHours: number[], farWrongSide: number[], farNever: string[], wrongStarts: string[], unrun: number, failures: string[]}}
 */
function measure(season) {
	const result = {
		hours: [],
		wrongSide: [],
		farHours: [],
		farWrongSide: [],
		farNever: [],
		wrongStarts: [],
		unrun: 0,
		failures: []
	}

	for (const rooms of ROOM_SETS) {
		for (const seed of SEEDS) {
			const sim = run(season, rooms, seed)

			try {
				assertPlugin(sim)
			} catch (error) {
				result.failures.push(`${rooms} seed ${seed}: ${error.message.split('\n')[0]}`)
			}

			for (const pod of sim.pods) {
				const ran = pod.starts.some(start => {
					return start.mode === season.run && start.time < CHANGE_AT
				})
				const right = pod.starts.find(start => {
					return start.mode === season.right && start.time >= CHANGE_AT
				})
				const wrongSide = pod.readings.filter(reading => {
					return reading.time >= CHANGE_AT && !reading.on
						&& (season.right === 'HEAT' ? reading.air < TARGET - 1.5 : reading.air > TARGET + 1.5)
				}).length * 1.5
				const hours = right ? (right.time - CHANGE_AT) / HOUR : Infinity

				result.unrun += ran ? 0 : 1
				result.hours.push(hours)
				result.wrongSide.push(wrongSide)

				if (Math.abs(pod.base - TARGET) >= FAR - 1e-9) {
					result.farHours.push(hours)
					result.farWrongSide.push(wrongSide)

					if (!Number.isFinite(hours)) {
						result.farNever.push(`${rooms} seed ${seed} pod ${pod.index}: ${describe(pod)}`)
					}
				}

				for (const start of pod.starts.filter(each => {
					return each.mode === season.run && each.time >= CHANGE_AT
				})) {
					result.wrongStarts.push(`${rooms} seed ${seed} pod ${pod.index} at ${((start.time - START) / MINUTE).toFixed(1)}m: ${describe(pod)}`)
				}
			}
		}
	}

	return result
}

/**
 * @param {number[]} values
 * @returns {string}
 */
function spread(values) {
	const finite = values.filter(Number.isFinite)
	const shown = value => {
		return Number.isFinite(value) ? value.toFixed(2) : 'never'
	}

	return `median ${shown(quantile(values, 0.5))}, p90 ${shown(quantile(values, 0.9))}, max ${shown(Math.max(...values))} (${values.length - finite.length} never)`
}

for (const season of SEASONS) {
	test(`a ${season.run} run leaving the room 1-4 °C on the other side of a new target, ${season.name}, walls ${ROOM_SETS.join('/')}, ${SEEDS.length} seeds: no ${season.run} start after the change, ${season.right} within ${WATCH_HOURS} h where the base is ${FAR} °C or more past the target`, t => {
		const result = measure(season)

		t.diagnostic(`hours to ${season.right} after the change: ${spread(result.hours)}; minutes off more than 1.5 °C on the wrong side: ${spread(result.wrongSide)}`)
		t.diagnostic(`bases ${FAR} °C or more past the target: hours to ${season.right}: ${spread(result.farHours)}; minutes off more than 1.5 °C on the wrong side: ${spread(result.farWrongSide)}`)
		assert.deepEqual(result.failures, [])
		assert.equal(result.unrun, 0, `a pod never ran ${season.run} before the change`)
		assert.deepEqual(result.wrongStarts, [])
		assert.deepEqual(result.farNever, [])
	})
}

// The bound the opposite-mode memory misses: for 12 hours after the run it arms the right mode only once the room moves
// further from the target or stays flat, and a room coming back toward its base does neither
test.todo('a run leaving the room far on the other side: the median pod whose base is 1.5 °C or more past the target starts the right mode within 1.5 h of the change: measured median 11.07 h winter, 11.21 h summer (p90 12.10 and 11.97 h), the room more than 1.5 °C on the wrong side with the AC off a median 664 and 674 min')
