/**
 * Users switching pods into AUTO (autoUserSwitch.test.js): the switches, the simulation and what each switch led to
 */

import {
	HOUR, HOUSE_ROOMS, MINUTE, prng, simulate, START
} from './autoSimulator.js'

export const SEASONS = [{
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
export const SEEDS = [1, 2, 3, 4, 5]
export const TARGET = 24
export const WIDTH = 2
const HOURS = 48
// An outcome is looked for this long after a switch (and before the pod's next action)
const OUTCOME = 2 * HOUR

/**
 * Each pod's switches from hour 3, every 2 to 6 hours: Active off for 20 to 180 minutes then on; manual for 30 to 120
 * minutes then AUTO (in the season's mode, 1 in 4 in the other); or the range moved 2 °C either way and back 1 to 3
 * hours later
 * @param {Object} season
 * @param {number} seed
 * @returns {Object[]}  simulator actions
 */
function switchActions(season, seed) {
	const random = prng(seed * 7919 + season.bases[0] * 10)
	const actions = []

	for (let pod = 0; pod < season.bases.length; pod++) {
		let time = START + 3 * HOUR + random() * 2 * HOUR

		while (time < START + (HOURS - 4) * HOUR) {
			const kind = random()
			const away = (kind < 0.4 ? 20 + random() * 160 : kind < 0.8 ? 30 + random() * 90 : 60 + random() * 120) * MINUTE

			if (kind < 0.4) {
				actions.push({
					pod,
					action: 'activeOff',
					time
				}, {
					pod,
					action: 'activeOn',
					time: time + away
				})
			} else if (kind < 0.8) {
				const wrong = random() < 0.25

				actions.push({
					pod,
					action: 'manual',
					time,
					value: wrong ? (season.mode === 'HEAT' ? 'COOL' : 'HEAT') : season.mode
				}, {
					pod,
					action: 'auto',
					time: time + away
				})
			} else {
				actions.push({
					pod,
					action: 'target',
					time,
					value: TARGET + (random() < 0.5 ? -2 : 2)
				}, {
					pod,
					action: 'target',
					time: time + away,
					value: TARGET
				})
			}

			time += away + (2 + random() * 4) * HOUR
		}
	}

	return actions
}

/**
 * @param {Object} season
 * @param {number} seed
 * @param {boolean} stopInsideRange  autoStopInsideRange
 * @param {boolean} sharedOutdoorUnit
 * @returns {Object}
 */
export function switchSim(season, seed, stopInsideRange, sharedOutdoorUnit) {
	return simulate({
		bases: season.bases,
		target: TARGET,
		targets: null,
		rangeWidth: WIDTH,
		switchDelay: 15,
		usesFahrenheit: false,
		seed,
		hours: HOURS,
		wallHours: 1,
		rooms: HOUSE_ROOMS,
		baseDrift: {
			amplitude: 1,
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
		actions: switchActions(season, seed),
		repeatClimateReactAction: 3,
		coupling: null,
		sharedOutdoorUnit,
		stopInsideRange,
		fan: {
			autoFanSpeed: 'quiet',
			userLevel: 'high'
		}
	})
}

/**
 * The reading a pod had at `time` (the latest one taken by then)
 * @param {Object} pod
 * @param {number} time
 * @returns {undefined|Object}
 */
export function readingAt(pod, time) {
	return pod.readings.filter(reading => {
		return reading.time <= time
	}).pop()
}

/**
 * The highest (HEAT) or lowest (COOL) reading in the 5 minutes before `time`
 * @param {Object} pod
 * @param {number} time
 * @param {string} mode
 * @returns {undefined|number}
 */
function extremeBefore(pod, time, mode) {
	const values = pod.readings.filter(reading => {
		return reading.time <= time && reading.time >= time - 5 * MINUTE
	}).map(reading => {
		return reading.value
	})

	return values.length ? (mode === 'HEAT' ? Math.max(...values) : Math.min(...values)) : undefined
}

/**
 * When the pod's next action after `time` fires, or Infinity
 * @param {Object} sim
 * @param {number} podIndex
 * @param {number} time
 * @returns {number}
 */
export function nextAction(sim, podIndex, time) {
	return Math.min(Infinity, ...sim.actions.filter(action => {
		return action.pod === podIndex && action.firedAt !== undefined && action.firedAt > time
	}).map(action => {
		return action.firedAt
	}))
}

/**
 * Readings with the AC on between the user's Active off (plus 5 minutes for the command) and Active on
 * @param {Object} sim
 * @returns {Object[]}
 */
export function onWhileActiveOff(sim) {
	return sim.actions.filter(action => {
		return action.action === 'activeOff' && action.firedAt !== undefined
	}).flatMap(action => {
		const pod = sim.pods[action.pod]
		const until = nextAction(sim, action.pod, action.firedAt)

		return pod.readings.filter(reading => {
			return reading.time >= action.firedAt + 5 * MINUTE && reading.time < until && reading.on
		}).map(reading => {
			return {
				...reading,
				what: `pod ${action.pod} on`
			}
		})
	})
}

/**
 * What each switch into AUTO led to, within OUTCOME and before the pod's next action
 * @param {Object} sim
 * @returns {Object[]}
 */
export function switchOutcomes(sim) {
	return sim.actions.filter(action => {
		return (action.action === 'activeOn' || action.action === 'auto') && action.firedAt !== undefined
	}).map(action => {
		const pod = sim.pods[action.pod]
		const until = Math.min(action.firedAt + OUTCOME, nextAction(sim, action.pod, action.firedAt))
		const room = readingAt(pod, action.firedAt)?.value
		const running = pod.starts.filter(start => {
			return start.time < action.firedAt
		}).pop()
		const runningMode = running && !pod.ends.some(end => {
			return end.time > running.time && end.time <= action.firedAt
		})
			? running.mode
			: null
		const start = pod.starts.find(entry => {
			return entry.time >= action.firedAt && entry.time < until
		})
		const end = runningMode
			? pod.ends.find(entry => {
					return entry.time >= action.firedAt && entry.time < until
				})
			: undefined

		return {
			pod: action.pod,
			time: action.firedAt,
			kind: action.action,
			room,
			inside: room >= TARGET - 1e-9 && room <= TARGET + WIDTH + 1e-9,
			// Inside as the first step after the switch saw it (its reading is 1 to 3 minutes old)
			stepInside: pod.wantedLog.some(logged => {
				return logged.time >= action.firedAt && logged.userTransition && logged.room >= TARGET - 1e-9 && logged.room <= TARGET + WIDTH + 1e-9
			}),
			runningMode,
			start,
			end,
			// The run-ward extreme of the readings the stop could have acted on (refreshes see them up to 3 minutes late)
			endRoom: end ? extremeBefore(pod, end.time, runningMode) : undefined,
			nextAt: nextAction(sim, action.pod, action.firedAt)
		}
	})
}
