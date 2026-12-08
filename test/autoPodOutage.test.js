/**
 * A pod back from an outage reads 2-5 °C low and comes true over 20-30 minutes (the house's four December reconnects).
 * The simulator's pod outages (autoSimulator.js podOutages) take each house room offline for 80 minutes once a day, at
 * 05:00, 12:00 and 19:00 (pods 10 minutes apart), with the plugin running on for the others; back, its readings start
 * 4 °C low and come true over 25 minutes (the incident conditions also with the 8 Dec reconnect's slower recovery: 4.8 °C
 * low, shrinking with a 15 minute time constant, true within about 75 minutes), and Sensibo's Climate React acts on
 * them. Two variants: the plugin steps the pod at once with its memory from before the outage, or leaves it alone for
 * the 60 minute settle window (as shipped) and then resumes it with resumeAfterOutage's memory.
 *
 * Conditions: the existing seasons (winter rooms of the base 17 family heating at 25, summer rooms of the base 30 family
 * cooling at 22), and the 8 Dec incident's shape: rooms resting just past the target whose base moves 2.5 °C the
 * uncomfortable way over the outage (a winter night: HEAT is right after it; a summer day: COOL is), and moves back 5
 * hours later. Measured in the hour after each return: refreshes where AUTO rests or holds the other mode with the room
 * itself more than 1 °C on the uncomfortable side of the target (idle), refreshes where AUTO wants the AC on in the
 * other mode, and starts in the other mode (the plugin's and Climate React's); over the whole run, starts per pod-day
 * and the p90 of the room's distance on the uncomfortable side of the target (comfort).
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { opposite } from '../homekit/autoPolicy.js'
import {
	HOUR, HOUSE_ROOMS, MINUTE, simulate, START
} from './autoSimulator.js'
import {
	assertPlugin, quantile
} from './simulationChecks.js'

const DAYS = 3
const OUTAGE_HOURS = [5, 12, 19]
const OUTAGE_MINUTES = 80
const SEEDS = [1, 2]
const CONDITIONS = [{
	name: 'winter',
	mode: 'HEAT',
	bases: [17, 15, 16, 18, 19],
	target: 25,
	ramp: 0
}, {
	name: 'summer',
	mode: 'COOL',
	bases: [30, 28, 29, 31, 32],
	target: 22,
	ramp: 0
}, {
	name: 'winter night',
	mode: 'HEAT',
	bases: [23.3, 23.5, 23.7, 23.4, 23.6],
	target: 23,
	ramp: -2.5
}, {
	name: 'summer day',
	mode: 'COOL',
	bases: [22.7, 22.5, 22.3, 22.6, 22.4],
	target: 23,
	ramp: 2.5
}, {
	name: 'winter night, slow recovery',
	mode: 'HEAT',
	bases: [23.3, 23.5, 23.7, 23.4, 23.6],
	target: 23,
	ramp: -2.5,
	outageTau: 15 * MINUTE
}, {
	name: 'summer day, slow recovery',
	mode: 'COOL',
	bases: [22.7, 22.5, 22.3, 22.6, 22.4],
	target: 23,
	ramp: 2.5,
	outageTau: 15 * MINUTE
}]

/**
 * Every pod offline 80 minutes a day, at a different time each day
 * @returns {{pod: number, from: number, to: number}[]}
 */
function podOutages() {
	return [0, 1, 2, 3, 4].flatMap(pod => {
		return OUTAGE_HOURS.map((hour, day) => {
			const from = START + day * 24 * HOUR + hour * HOUR + pod * 10 * MINUTE

			return {
				pod,
				from,
				to: from + OUTAGE_MINUTES * MINUTE
			}
		})
	})
}

/**
 * @param {Object} condition
 * @param {number} seed
 * @param {null|boolean} settleWindow  null: no outages
 * @param {boolean} settlePause  Climate React paused for the window (autoSimulator.js settlePause)
 * @returns {Object}
 */
function run(condition, seed, settleWindow, settlePause) {
	return simulate({
		bases: condition.bases,
		target: condition.target,
		targets: null,
		usesFahrenheit: false,
		shortTermRun: false,
		seed,
		hours: DAYS * 24,
		wallHours: 2,
		rooms: HOUSE_ROOMS,
		baseDrift: null,
		baseRamps: condition.ramp
			? OUTAGE_HOURS.flatMap((hour, day) => {
					const from = START + day * 24 * HOUR + hour * HOUR

					return [{
						from,
						hours: 1.5,
						delta: condition.ramp
					}, {
						from: from + 5 * HOUR,
						hours: 3,
						delta: -condition.ramp
					}]
				})
			: [],
		failures: [],
		armForces: {
			off: true,
			start: false
		},
		pulses: [],
		doors: [],
		missed: [],
		outages: [],
		podOutages: settleWindow === null ? [] : podOutages(),
		outageTau: condition.outageTau,
		settleWindow: !!settleWindow,
		settlePause,
		actions: [],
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
 * The mode AUTO holds at a refresh: the AC it wants on, a RUN's (against the armed direction), or the armed direction
 * @param {Object} entry  a wantedLog entry
 * @returns {null|string}
 */
function heldMode(entry) {
	if (entry.wanted.ac?.on) {
		return entry.wanted.ac.mode
	}

	if (entry.phase === 'RUN') {
		return opposite(entry.direction)
	}

	return entry.phase === 'ARMED' || entry.phase === 'HELD' ? entry.direction : null
}

/**
 * How far the room is on the uncomfortable side of the target in the condition's season, °C (0 on the other side)
 * @param {Object} condition
 * @param {number} air
 * @param {number} target
 * @returns {number}
 */
function short(condition, air, target) {
	return Math.max(0, condition.mode === 'HEAT' ? target - air : air - target)
}

/**
 * @param {Object} condition
 * @param {null|boolean} settleWindow
 * @param {boolean} settlePause
 * @returns {Object}
 */
function measure(condition, settleWindow, settlePause) {
	const other = opposite(condition.mode)
	const result = {
		outages: 0,
		idle: 0,
		idleOutages: 0,
		wrongOn: 0,
		pluginStarts: 0,
		climateReactStarts: 0,
		starts: 0,
		podDays: 0,
		shorts: [],
		overs: [],
		failures: []
	}

	for (const seed of SEEDS) {
		const sim = run(condition, seed, settleWindow, settlePause)

		try {
			assertPlugin(sim)
		} catch (error) {
			result.failures.push(`seed ${seed}: ${error.message.split('\n')[0]}`)
		}

		for (const pod of sim.pods) {
			result.podDays += DAYS
			result.starts += pod.starts.length

			for (const reading of pod.readings) {
				if (reading.auto) {
					result.shorts.push(short(condition, reading.air, reading.target))
				}
			}

			// Without outages the same hours are measured, for comparison
			for (const outage of podOutages().filter(entry => {
				return entry.pod === pod.index
			})) {
				const end = outage.to + HOUR
				const log = pod.wantedLog.filter(entry => {
					return entry.time >= outage.to && entry.time < end
				})
				const idle = log.filter(entry => {
					return (entry.phase === 'REST' || heldMode(entry) === other) && short(condition, entry.air, condition.target) > 1
				}).length
				const starts = pod.starts.filter(start => {
					return start.time >= outage.to && start.time < end && start.mode === other
				})

				result.outages++
				result.idle += idle
				result.idleOutages += idle ? 1 : 0
				result.wrongOn += log.filter(entry => {
					return entry.wanted.ac?.on && entry.wanted.ac.mode === other
				}).length
				result.pluginStarts += starts.filter(start => {
					return start.source === 'plugin'
				}).length
				result.climateReactStarts += starts.filter(start => {
					return start.source === 'climateReact'
				}).length
				result.overs.push(Math.max(0, ...pod.readings.filter(reading => {
					return reading.time >= outage.to && reading.time < end
				}).map(reading => {
					return condition.mode === 'HEAT' ? reading.air - reading.target : reading.target - reading.air
				})))
			}
		}
	}

	result.comfort = quantile(result.shorts, 0.9)
	result.over = quantile(result.overs, 0.9)
	result.overMax = Math.max(...result.overs)

	return result
}

/**
 * @param {Object} result
 * @returns {string}
 */
function line(result) {
	return `idle ${result.idle} refreshes (${result.idleOutages}/${result.outages} returns) | AC on in the other mode ${result.wrongOn} | other-mode starts plugin ${result.pluginStarts}, Climate React ${result.climateReactStarts} | starts/d ${(result.starts / result.podDays).toFixed(2)} | comfort p90 ${result.comfort.toFixed(2)} °C | past the target the other way in the hour after p90 ${result.over.toFixed(2)} max ${result.overMax.toFixed(2)} °C`
}

test(`after a pod outage, AUTO makes no wrong-mode decision while readings settle, and the settle window costs no comfort (house rooms, ${SEEDS.length} seeds, ${DAYS} days, one ${OUTAGE_MINUTES} min outage per pod-day)`, t => {
	const results = new Map(CONDITIONS.map(condition => {
		return [condition.name, {
			// The incident's shape moves the base in the measured hours anyway: its rooms without outages show what AUTO
			// does there regardless
			none: condition.ramp ? measure(condition, null, false) : null,
			off: measure(condition, false, false),
			on: measure(condition, true, false),
			// Reported: the plugin also pauses Climate React for the window (not shipped, see the todo below)
			paused: measure(condition, true, true)
		}]
	}))

	for (const condition of CONDITIONS) {
		const {
			none, off, on
		} = results.get(condition.name)

		if (none) {
			t.diagnostic(`${condition.name}, no outage: ${line(none)}`)
		}

		t.diagnostic(`${condition.name}, steps at once: ${line(off)}`)
		t.diagnostic(`${condition.name}, settle window: ${line(on)}`)
		t.diagnostic(`${condition.name}, settle window, Climate React paused: ${line(results.get(condition.name).paused)}`)
	}

	for (const condition of CONDITIONS) {
		const {
			off, on
		} = results.get(condition.name)

		assert.deepEqual([...off.failures, ...on.failures], [], condition.name)
		assert.equal(on.wrongOn, 0, `${condition.name}: AC on in the other mode with the settle window`)
		assert.equal(on.pluginStarts, 0, `${condition.name}: plugin starts in the other mode with the settle window`)
		assert.ok(on.idle <= off.idle, `${condition.name}: idle ${on.idle} refreshes with the window, ${off.idle} without`)
		// AUTO never rests or holds the other mode with the room more than 1 °C on the uncomfortable side of the target in
		// the hour after a return
		assert.equal(on.idle, 0, `${condition.name}: idle ${on.idle} refreshes in ${on.idleOutages} returns with the window`)
		assert.ok(on.comfort <= off.comfort + 0.05 + 1e-9, `${condition.name}: comfort p90 ${on.comfort.toFixed(2)} °C with the window, ${off.comfort.toFixed(2)} °C without`)
	}
})

// The plan's bound for the window, asserted above since the window went from 30 to 60 minutes. With 30 minutes (2 seeds,
// 30 returns a condition): winter night 52 refreshes in 3 returns, summer day 51 in 6; with the slow recovery 179 in
// 12 and 34 in 2, and on the Living Room's 8 Dec readings AUTO armed COOL 14 minutes after the window on the rest of the
// climb (rule 9's room rule, the climb over 1 °C/h). 45 minutes: slow recovery 60 in 9 and 33 in 5. A window that ends
// once the readings rise less than 0.2 °C over 15 minutes (at least 30, at most 90): slow recovery summer day comfort
// p90 1.43 °C against 1.23 °C stepping at once, and the 25 minute recovery 185 idle refreshes in 22 summer day returns.

// Climate React paused for the window (autoSimulator.js settlePause): the plugin disables it once it sees the pod back
// and AUTO's sender sets it up again at the window's end. Measured on this build (2 seeds, 30 returns a condition, 60
// minute window): summer day comfort p90 3.83 °C against 2.05 °C stepping at once (1.18 °C without the pause), over
// the 0.05 °C bound: with Climate React off nothing cools the room for the window's 60 minutes (with 30 minutes 2.55 °C).
// Not shipped.
test.todo('Climate React paused for the settle window keeps comfort p90 within 0.05 °C of stepping at once: measured summer day 3.83 °C against 2.05 °C with the 60 minute window (2.55 °C with 30 minutes)')
