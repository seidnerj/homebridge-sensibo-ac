/**
 * The checks the simulation tests share (autoSimulation, autoSettingsMatrix1-4, autoUserSwitch, autoPodOutage): the
 * design's pass/fail for the range model (rev 3), asserted, and what a run cost, reported as diagnostics only.
 */

import assert from 'node:assert/strict'
import { opposite } from '../homekit/autoPolicy.js'
import { SETTLE_MILLISECONDS } from '../sensibo/podConnection.js'
import {
	gapViolations, HOUR, MINUTE, sendsAfterActiveOff, START, startsInsideRange
} from './autoSimulator.js'

// A pod reading every 90 s
const READING_MINUTES = 1.5
// An opposite start this soon after a run ended is counted
const OPPOSITE_WINDOW = 3 * HOUR
// sharedOutdoorUnit: two opposite runs on managed pods may overlap this long (the refresh that sees it, and the off)
const RACE_WINDOW = 3 * MINUTE

/**
 * @param {Object[]} entries  starts, sends or late starts
 * @returns {string}
 */
export function minutes(entries) {
	return JSON.stringify(entries.map(entry => {
		return `${entry.mode ?? entry.what ?? ''} ${entry.source ?? ''} at ${((entry.time - START) / MINUTE).toFixed(1)}m room ${entry.room ?? entry.value ?? ''}`
	}))
}

/**
 * Whether the pod is offline at `time`: in an outage, until the refresh that sees it back (the plugin neither steps nor
 * sends then)
 * @param {Object} sim
 * @param {Object} pod
 * @param {number} time
 * @returns {boolean}
 */
export function offline(sim, pod, time) {
	return sim.podOutages.some(outage => {
		return outage.pod === pod.index && time >= outage.from && time < (outage.backAt ?? Infinity)
	})
}

/**
 * Whether the pod's readings still settle at `time`, after an outage (settleWindow: AUTO starts nothing by itself)
 * @param {Object} sim
 * @param {Object} pod
 * @param {number} time
 * @returns {boolean}
 */
export function settling(sim, pod, time) {
	return !!sim.options.settleWindow && sim.podOutages.some(outage => {
		return outage.pod === pod.index && outage.backAt !== null && time >= outage.backAt && time < outage.backAt + SETTLE_MILLISECONDS
	})
}

/**
 * The design's pass/fail (rev 3) and the plugin's guarantees, for every pod of a simulation:
 * - no start in AUTO with the room not past that mode's line (plugin or Climate React)
 * - no opposite start within the wait after a run
 * - a start asked for within one refresh of the room being past a line (pod online, wait over, outdoor unit free,
 *   Climate React for that side in place)
 * - no sends after the user's Active off, other than the latch repeating the user's own off
 * - with sharedOutdoorUnit, no plugin start against another pod running the other mode, and no Climate React start in
 *   a mode the pod's last step already saw blocked that way (a setup it left able to start that mode); in manual
 *   COOL/HEAT no start by the user's pick or the plugin against such a pod either, and a held room still short of its
 *   stop line is started in the refresh that sees the other pod stop; two opposite runs started before the plugin saw
 *   either overlap at most RACE_WINDOW (the later one is turned off)
 * - no plugin AC start in a mode other than COOL or HEAT, or on the auto fan
 * - nothing sent to a pod while it is offline; while its readings settle after an outage, no start by the plugin in
 *   AUTO (user actions, stops and Climate React's own starts are allowed)
 * A (would-be) force-start with no start lost is checked apart (falseStartForces): the matrix finds some (see
 * settingsMatrix.js).
 * @param {Object} sim
 * @param {string} name
 */
export function assertRangeModel(sim, name) {
	const delay = sim.settings.switchDelay

	for (const pod of sim.pods) {
		const label = `${name}, pod ${pod.index}`
		const inside = startsInsideRange(pod, ['plugin', 'climateReact'])
		const gaps = gapViolations(pod, ['plugin', 'climateReact'], delay)
		const autoStarts = pod.starts.filter(start => {
			return start.auto && start.source === 'plugin'
		})
		const opposed = sim.settings.sharedOutdoorUnit
			? autoStarts.filter(start => {
					return start.opposed
				})
			: []
		const climateReactOpposed = sim.settings.sharedOutdoorUnit
			? pod.starts.filter(start => {
					return start.source === 'climateReact' && start.opposed && start.blockedSeen
				})
			: []
		// Two runs started opposite modes before the plugin saw either: the later one ends within RACE_WINDOW (unless
		// the other ended first, a command failed or the plugin was down meanwhile)
		const raceOverlaps = sim.settings.sharedOutdoorUnit
			? pod.starts.filter(start => {
					return start.opposed && start.managed
				}).filter(start => {
					const deadline = start.time + RACE_WINDOW
					const ended = (entries, mode) => {
						return entries.find(end => {
							return end.time >= start.time && end.mode === mode
						})?.time ?? Infinity
					}
					const otherEnds = start.opposedBy.map(index => {
						return ended(sim.pods[index].ends, opposite(start.mode))
					})
					const failed = pod.sends.some(send => {
						return !send.ok && send.time >= start.time && send.time <= deadline
					})
					// The plugin down (options.outages) cannot turn anything off
					const pluginDown = (sim.options.outages ?? []).some(outage => {
						return outage.from <= deadline && outage.to >= start.time
					})

					return Math.min(ended(pod.ends, start.mode), Math.max(...otherEnds)) > deadline && !failed && !pluginDown && !offline(sim, pod, deadline)
				})
			: []
		const manualOpposed = sim.settings.sharedOutdoorUnit
			? pod.starts.filter(start => {
					return !start.auto && (start.source === 'user' || start.source === 'plugin') && start.opposed
				})
			: []
		const badStarts = autoStarts.filter(start => {
			return (start.mode !== 'COOL' && start.mode !== 'HEAT') || start.fanLevel === 'auto'
		})
		const sentOffline = pod.sends.filter(send => {
			return offline(sim, pod, send.time)
		})
		const settlingStarts = autoStarts.filter(start => {
			return settling(sim, pod, start.time)
		})

		assert.deepEqual(inside, [], `${label}: started inside the range ${minutes(inside)}`)
		assert.deepEqual(gaps, [], `${label}: opposite mode within the wait ${minutes(gaps)}`)
		assert.deepEqual(pod.lateStarts, [], `${label}: idle past a line ${minutes(pod.lateStarts)}`)
		assert.deepEqual(sendsAfterActiveOff(pod), [], `${label}: sent after the user's Active off`)
		assert.deepEqual(opposed, [], `${label}: started against another pod's opposite mode ${minutes(opposed)}`)
		assert.deepEqual(climateReactOpposed, [], `${label}: Climate React started against another pod's opposite mode the plugin had seen ${minutes(climateReactOpposed)}`)
		assert.deepEqual(manualOpposed, [], `${label}: manual mode started against another pod's opposite mode ${minutes(manualOpposed)}`)
		assert.deepEqual(pod.lateReleases, [], `${label}: a held manual room not started once released ${minutes(pod.lateReleases)}`)
		assert.deepEqual(raceOverlaps, [], `${label}: a run started after another pod's opposite run was not turned off ${minutes(raceOverlaps)}`)
		assert.deepEqual(badStarts, [], `${label}: started in a mode or fan AUTO never sends ${minutes(badStarts)}`)
		assert.deepEqual(sentOffline, [], `${label}: sent while offline ${minutes(sentOffline)}`)
		assert.deepEqual(settlingStarts, [], `${label}: AUTO started the AC while the readings settled ${minutes(settlingStarts)}`)
	}
}

/**
 * (Would-be) force-starts for a missed start in a pod with no lost IR start injected, no change from the AC's own remote
 * (Sensibo still reports the AC on), no door the run could not beat and no dip or bump near the sensor, which are real
 * reasons the readings do not follow the run
 * @param {Object} sim
 * @returns {{pod: number, time: number}[]}
 */
export function falseStartForces(sim) {
	return sim.pods.filter(pod => {
		return !sim.missed.some(entry => {
			return entry.pod === pod.index && entry.lostAt !== undefined
		}) && !sim.actions.some(action => {
			return action.pod === pod.index && action.action === 'remote' && action.value.via === 'ir'
		}) && !sim.options.doors.some(door => {
			return door.pod === pod.index
		}) && !(sim.options.readingOffsets ?? []).some(offset => {
			return offset.pod === pod.index
		})
	}).flatMap(pod => {
		return pod.wouldForces.filter(force => {
			return force.reason === 'missed start'
		}).map(force => {
			return {
				pod: pod.index,
				time: force.time
			}
		})
	})
}

/**
 * @param {number[]} values
 * @param {number} q
 * @returns {number}
 */
export function quantile(values, q) {
	if (!values.length) {
		return 0
	}

	const sorted = [...values].sort((a, b) => {
		return a - b
	})

	return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]
}

/**
 * @typedef {Object} Cost  what a set of pods did, summed (see costOf)
 * @property {number}   podDays
 * @property {number}   starts      starts in AUTO, any source
 * @property {number}   onMinutes   AUTO minutes with the AC on (Sensibo's view: idle compressor included)
 * @property {number}   compressorIdleMinutes  of those, minutes the AC's own thermostat idled it (acThermostat)
 * @property {number}   unservedMinutes  of those, minutes in a mode the shared outdoor unit was not serving
 * @property {number}   idleOutside AUTO minutes with the reading past a line (from the reading after the crossing one)
 *   and the AC not running that mode
 * @property {number}   idleInWait  of those, minutes within the wait after a run in the other mode
 * @property {number}   flips       Climate React side changes
 * @property {number[]} peaks       for each stretch of the room past a line in AUTO that began inside the range, how
 *   far past it got, °C
 * @property {number}   opposite3h  starts in AUTO within 3 hours of a run in the other mode ending
 * @property {number}   lateStops   refreshes where a run in AUTO had reached its far line and was not asked to stop
 * @property {number}   climateReactSends  Climate React writes the plugin sent (AUTO's sender)
 * @property {number}   acSends     AC writes the plugin sent, force-sends included
 * @property {number}   waits       steps that held a start for the wait
 * @property {number}   groups      steps that held a start for another pod's opposite mode
 * @property {number}   heldMinutes  minutes a start was held for the shared outdoor unit (AUTO and manual)
 */

/**
 * @returns {Cost}
 */
export function emptyCost() {
	return {
		podDays: 0,
		starts: 0,
		onMinutes: 0,
		compressorIdleMinutes: 0,
		unservedMinutes: 0,
		idleOutside: 0,
		idleInWait: 0,
		flips: 0,
		peaks: [],
		opposite3h: 0,
		lateStops: 0,
		climateReactSends: 0,
		acSends: 0,
		waits: 0,
		groups: 0,
		heldMinutes: 0
	}
}

/**
 * Adds a simulation's pods to `cost`. How far past a line the room got is the true air; idle outside the range is
 * judged on the reading. The lines are those of the range the pod had at each reading; readings while a pod is
 * offline are left out.
 * @param {Cost} cost  changed in place
 * @param {Object} sim
 * @returns {Cost}
 */
export function addCost(cost, sim) {
	const width = sim.options.rangeWidth ?? 2

	for (const pod of sim.pods) {
		const starts = pod.starts.filter(start => {
			return start.auto
		})

		cost.podDays += sim.options.hours / 24
		cost.starts += starts.length
		cost.flips += pod.flips.length
		cost.lateStops += pod.lateStops.length
		cost.climateReactSends += pod.sends.filter(send => {
			return send.what.startsWith('climateReact')
		}).length
		cost.acSends += pod.sends.filter(send => {
			return !send.what.startsWith('climateReact')
		}).length
		cost.waits += pod.eventCounts.wait ?? 0
		cost.groups += pod.eventCounts.group ?? 0
		cost.heldMinutes += pod.heldSteps * READING_MINUTES
		cost.opposite3h += starts.filter(start => {
			return pod.ends.some(end => {
				return end.mode === opposite(start.mode) && end.time <= start.time && start.time - end.time < OPPOSITE_WINDOW
			})
		}).length

		const delay = sim.settings.switchDelay
		/** @type {null|{peak: number, counted: boolean}} */
		let stretch = null
		/** @type {null|number} */
		let previousAir = null
		/** @type {null|string} */
		let previousSeenPast = null
		const close = () => {
			if (stretch?.counted) {
				cost.peaks.push(stretch.peak)
			}

			stretch = null
		}

		for (const reading of pod.readings) {
			if (!reading.auto || offline(sim, pod, reading.time)) {
				close()
				previousAir = null
				previousSeenPast = null

				continue
			}

			const low = reading.target
			const high = reading.target + width
			const past = reading.air < low ? 'HEAT' : reading.air > high ? 'COOL' : null

			if (reading.on) {
				cost.onMinutes += READING_MINUTES
				cost.compressorIdleMinutes += reading.compressorIdle ? READING_MINUTES : 0
				cost.unservedMinutes += reading.unserved ? READING_MINUTES : 0
			}

			// Idle is judged on the reading, what the plugin and Climate React see, from the reading after the crossing one
			// (the crossing reading is what a start acts on; it is recorded before Climate React acts)
			const seenPast = reading.value < low - 1e-9 ? 'HEAT' : reading.value > high + 1e-9 ? 'COOL' : null

			if (seenPast && seenPast === previousSeenPast && !(reading.on && reading.mode === seenPast)) {
				cost.idleOutside += READING_MINUTES
				cost.idleInWait += pod.ends.some(end => {
					return end.mode === opposite(seenPast) && end.time <= reading.time && reading.time - end.time < delay
				})
					? READING_MINUTES
					: 0
			}

			const beyond = past === 'HEAT' ? low - reading.air : past === 'COOL' ? reading.air - high : 0

			if (beyond > 0) {
				// Only a stretch that began with the room inside this range: not the start, not a range moved past the room
				stretch ??= {
					peak: 0,
					counted: previousAir !== null && previousAir >= low && previousAir <= high
				}
				stretch.peak = Math.max(stretch.peak, beyond)
			} else {
				close()
			}

			previousAir = reading.air
			previousSeenPast = seenPast
		}

		close()
	}

	return cost
}

/**
 * One line of diagnostics for a cost
 * @param {Cost} cost
 * @returns {string}
 */
export function costLine(cost) {
	const perDay = value => {
		return (value / Math.max(cost.podDays, 1e-9)).toFixed(1)
	}

	return `per pod-day: starts ${perDay(cost.starts)}, AC on ${perDay(cost.onMinutes)} min (compressor idle ${perDay(cost.compressorIdleMinutes)}, outdoor unit serving the other mode ${perDay(cost.unservedMinutes)}), idle outside the range ${perDay(cost.idleOutside)} min (in the wait ${perDay(cost.idleInWait)}), side flips ${perDay(cost.flips)}, Climate React writes ${perDay(cost.climateReactSends)}, AC writes ${perDay(cost.acSends)}; past a line p90 ${quantile(cost.peaks, 0.9).toFixed(2)} °C, max ${quantile(cost.peaks, 1).toFixed(2)} °C (${cost.peaks.length} stretches); opposite starts within 3 h ${cost.opposite3h}; runs not stopped at the far line ${cost.lateStops} refreshes; waits ${cost.waits}, outdoor unit holds ${cost.groups}, held for the outdoor unit ${perDay(cost.heldMinutes)} min`
}
