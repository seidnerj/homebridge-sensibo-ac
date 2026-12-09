/**
 * Users switching pods into AUTO: Active off then on, or manual HEAT/COOL then AUTO, at seeded times over two days, in
 * the house's rooms (HOUSE_ROOMS), winter and summer, rooms far from the target and rooms close to it (where AUTO's
 * band leaves the switch with nothing to do). What each switch led to, and what the run cost, for
 * autoUserSwitch.test.js.
 */

import { climateReactThresholds } from '../homekit/climateReactThresholds.js'
import {
	HOUR, HOUSE_ROOMS, MINUTE, prng, simulate, START
} from './autoSimulator.js'

export const SWITCH_SEASONS = [{
	name: 'winter',
	mode: 'HEAT',
	bases: [18, 19, 20, 19, 18]
}, {
	name: 'mild winter',
	mode: 'HEAT',
	bases: [22.5, 23, 23.5, 23.2, 22.8]
}, {
	name: 'mild summer',
	mode: 'COOL',
	bases: [25, 25.5, 24.8, 25.2, 25.8]
}, {
	name: 'summer',
	mode: 'COOL',
	bases: [30, 29, 31, 30, 29]
}]
export const SWITCH_DRIFTS = [0, 1]
export const SWITCH_SEEDS = [1, 2, 3, 4, 5]
export const SWITCH_TARGET = 24
const SWITCH_HOURS = 48
// How long after a switch its outcome is looked for (also cut at the pod's next action)
const OUTCOME_MILLISECONDS = 2 * HOUR

/**
 * Each pod's switches: from hour 4, every 3 to 8 hours either Active off for 20 to 180 minutes then on, or (2 in 5)
 * manual in the season's mode for 30 to 120 minutes then AUTO
 * @param {Object} season
 * @param {number} seed
 * @returns {Object[]}  simulator actions
 */
function switchActions(season, seed) {
	const random = prng(seed * 7919 + season.bases[0] * 10)
	const actions = []

	for (let pod = 0; pod < season.bases.length; pod++) {
		let time = START + 4 * HOUR + random() * 3 * HOUR

		while (time < START + (SWITCH_HOURS - 3) * HOUR) {
			const manual = random() < 0.4
			const away = (manual ? 30 + random() * 90 : 20 + random() * 160) * MINUTE

			actions.push(manual
				? {
						pod,
						action: 'manual',
						time,
						value: season.mode
					}
				: {
						pod,
						action: 'activeOff',
						time
					}, {
				pod,
				action: manual ? 'auto' : 'activeOn',
				time: time + away
			})
			time += away + (3 + random() * 5) * HOUR
		}
	}

	return actions
}

/**
 * One cell's simulation
 * @param {Object} season
 * @param {number} restartDrift
 * @param {number} seed
 * @returns {Object}
 */
export function switchSim(season, restartDrift, seed) {
	return simulate({
		bases: season.bases,
		target: SWITCH_TARGET,
		targets: null,
		usesFahrenheit: false,
		shortTermRun: false,
		seed,
		hours: SWITCH_HOURS,
		wallHours: 1,
		rooms: HOUSE_ROOMS,
		restartDrift,
		baseDrift: null,
		failures: [],
		armForces: {
			off: true,
			start: false
		},
		pulses: [],
		doors: [],
		missed: [],
		outages: [],
		actions: switchActions(season, seed),
		repeatClimateReactAction: 0,
		coupling: null,
		sharedOutdoorUnit: false,
		fan: {
			autoFanSpeed: 'quiet',
			userLevel: 'high'
		}
	})
}

/**
 * What each switch into AUTO led to: the room then, the first start after it and the first REST, within
 * OUTCOME_MILLISECONDS and before the pod's next action
 * @param {Object} sim
 * @param {Object} season
 * @param {number} restartDrift
 * @returns {Object[]}
 */
export function switchOutcomes(sim, season, restartDrift) {
	const thresholds = {
		usesFahrenheit: false,
		overshoot: 1,
		restartDrift,
		offset: 0
	}
	const heatStart = climateReactThresholds('HEAT', SWITCH_TARGET, thresholds).start
	const coolStart = climateReactThresholds('COOL', SWITCH_TARGET, thresholds).start

	return sim.actions.filter(action => {
		return (action.action === 'activeOn' || action.action === 'auto') && action.firedAt !== undefined
	}).map(action => {
		const pod = sim.pods[action.pod]
		const next = sim.actions.filter(other => {
			return other.pod === action.pod && other.firedAt !== undefined && other.firedAt > action.firedAt
		}).map(other => {
			return other.firedAt
		})
		const until = Math.min(action.firedAt + OUTCOME_MILLISECONDS, ...next)
		const room = pod.readings.filter(reading => {
			return reading.time <= action.firedAt
		}).pop()?.value
		const start = pod.starts.find(entry => {
			return entry.time >= action.firedAt && entry.time < until
		})
		const rest = pod.wantedLog.find(logged => {
			return logged.time >= action.firedAt && logged.time < until && logged.phase === 'REST'
		})

		return {
			pod: action.pod,
			time: action.firedAt,
			kind: action.action,
			room,
			inBand: room >= heatStart - 1e-9 && room <= coolStart + 1e-9,
			// The AC already running in a mode when the switch was seen (manual in the season's mode)
			wasOn: pod.starts.some(entry => {
				return entry.time < action.firedAt && !pod.ends.some(end => {
					return end.time > entry.time && end.time <= action.firedAt
				})
			}),
			startMinutes: start ? (start.time - action.firedAt) / MINUTE : null,
			startMode: start ? start.mode : null,
			restMinutes: rest ? (rest.time - action.firedAt) / MINUTE : null
		}
	})
}

/**
 * What a pod's whole run cost: starts and AC-on minutes per day, starts within 3 hours of a run in the other mode
 * ending, starts in the mode opposite the season, minutes more than 1 °C on the uncomfortable side of the target, and
 * the 90th percentile of how far past it the room was on that side (0 when on the comfortable side)
 * @param {Object} pod
 * @param {Object} season
 * @returns {{starts: number, onMinutes: number, opposite3h: number, wrong: number, offMinutes: number, past: number[]}}
 */
export function podCost(pod, season) {
	const days = SWITCH_HOURS / 24
	let onMinutes = 0

	for (const start of pod.starts) {
		const end = pod.ends.find(entry => {
			return entry.time > start.time
		})

		onMinutes += ((end ? end.time : START + SWITCH_HOURS * HOUR) - start.time) / MINUTE
	}

	const uncomfortable = pod.readings.map(reading => {
		return season.mode === 'HEAT' ? SWITCH_TARGET - reading.value : reading.value - SWITCH_TARGET
	})

	return {
		starts: pod.starts.length / days,
		onMinutes: onMinutes / days,
		opposite3h: pod.starts.filter(start => {
			return pod.ends.some(end => {
				return end.mode !== start.mode && end.time <= start.time && start.time - end.time < 3 * HOUR
			})
		}).length,
		wrong: pod.starts.filter(start => {
			return start.mode !== season.mode
		}).length,
		// Readings are 90 s apart
		offMinutes: uncomfortable.filter(value => {
			return value > 1
		}).length * 1.5 / days,
		past: uncomfortable.map(value => {
			return Math.max(0, value)
		})
	}
}
