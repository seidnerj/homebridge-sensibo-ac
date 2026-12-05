/**
 * AUTO's decision core: from what the plugin remembers and what it just observed, the phase AUTO is in and what the AC
 * and Climate React should be doing. Pure: no I/O, no clocks, no proxy reads. The caller persists `memory` (plain JSON,
 * every timer an absolute epoch millisecond timestamp) and hands `wanted` to the sender, which sends only what differs
 * from what Sensibo reports.
 *
 * Phases: ARMED(d) lets Climate React cycle the AC in direction d; HELD(d) keeps the AC off until heldUntil; REST keeps
 * it off because the room settles near the target by itself; RUN(r) is a short run against d (alpha.19, off by
 * default); UNDECIDED waits for an estimate of where the room settles (its base, see baseTemperature.js).
 */

import {
	breaksSegment, combineEstimates, decide, estimateBase, isFresh, SETTLE_MILLISECONDS, TAU_HOURS, TREND_MILLISECONDS
} from './baseTemperature.js'
import { climateReactThresholds } from './climateReactThresholds.js'

const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
// A decision counts once every refresh agreed on it for this long
const SUSTAIN_MILLISECONDS = 30 * MINUTE
// No start in one mode this soon after a run in the other ended, unless the user did something since
const GAP_MILLISECONDS = 60 * MINUTE
// A run shorter than SHORT_RUN_MILLISECONDS opens only a SHORT_GAP_MILLISECONDS gap (an app blip is not an hour without
// heat)
const SHORT_RUN_MILLISECONDS = 10 * MINUTE
const SHORT_GAP_MILLISECONDS = 15 * MINUTE
// sharedOutdoorUnit: another pod must have run the opposite mode this long before it holds this one's starts, and a room
// this far (°C) past the opposite mode's stop is exempt
const OUTDOOR_DEBOUNCE_MILLISECONDS = 10 * MINUTE
const OUTDOOR_EXEMPT = 1
const HELD_MILLISECONDS = 60 * MINUTE
// RUN: its longest, the progress it must make, when the start is sent once more, how long Climate React may take to
// land in Sensibo, and how long no run in the same direction follows an abort or the cap
const RUN_CAP_MILLISECONDS = 45 * MINUTE
const RUN_PROGRESS_MILLISECONDS = 15 * MINUTE
const RUN_RESEND_MILLISECONDS = 10 * MINUTE
const RUN_LAND_MILLISECONDS = 6 * MINUTE
const RUN_COOLDOWN_MILLISECONDS = 2 * HOUR
// °C toward the target a run (or an ARMED start) must make
const PROGRESS = 0.3
// The room is moving away from a temperature when its slope over this window points away by more than MOVING_AWAY
const SLOPE_MILLISECONDS = 15 * MINUTE
const MOVING_AWAY = 0.2
// The alpha.14 room rule: drift over 30 minutes with the AC off, starting 5 minutes after it stopped, 0.4 °C/h or more
const DRIFT_MILLISECONDS = 30 * MINUTE
const DRIFT_SETTLE_MILLISECONDS = 5 * MINUTE
const DRIFT_SLOPE = 0.4
// Inside one long AC-off stretch, one estimate per this long
const ESTIMATE_INTERVAL_MILLISECONDS = 15 * MINUTE
// Estimates are kept this long
const ESTIMATE_KEEP_MILLISECONDS = 24 * HOUR
// Time the AC ran in an estimate's direction counts against its age at most this much
const MAX_PAUSE_MILLISECONDS = 12 * HOUR
// Missed stop: only this soon after a stop, the room this far past the stop threshold, its slope over this window, and
// how often off is forced
const MISSED_STOP_WINDOW_MILLISECONDS = 45 * MINUTE
const MISSED_STOP_PAST = 0.5
// The first minutes after a stop are not looked at: the room still coasts on the run
const MISSED_STOP_FROM_MILLISECONDS = 10 * MINUTE
// °C/h the room must still move away at
const MISSED_STOP_AWAY = 1
const MISSED_STOP_SLOPE_MILLISECONDS = 10 * MINUTE
// A missed stop or start is checked again this often while the room keeps moving away
const FORCE_RECHECK_MILLISECONDS = 30 * MINUTE
// More than this between refreshes restarts the sustain clock and the AC run's timing
const STEP_GAP_MILLISECONDS = 5 * MINUTE
// A reading older than this (or not a number) is not acted on
const READING_MAX_AGE_MILLISECONDS = 10 * MINUTE
// The room guard reads only AC-off readings this long after the AC stopped, and stays quiet this long after a run
// while the room keeps moving the way that run pushed it
const GUARD_SETTLE_MILLISECONDS = 10 * MINUTE
const GUARD_AFTER_RUN_MILLISECONDS = 60 * MINUTE
// REST: the estimate may be at most this uncertain, °C, and its decision must hold across this many AC-off stretches
const REST_MAX_SIGMA = 1
const REST_STRETCHES = 2
// Missed start: first checked this long after the AC was reported on
const MISSED_START_MILLISECONDS = 15 * MINUTE
// Short-term run: readings this recent, projected this far ahead
const SHORT_TERM_READING_MILLISECONDS = 5 * MINUTE
const SHORT_TERM_HORIZON_HOURS = 0.5
// A RUN that Sensibo reports off this close to the center ended normally
const RUN_END_MARGIN = 0.5
const MIN_BAND = 0.5
const PHASES = ['ARMED', 'HELD', 'REST', 'RUN', 'UNDECIDED']

/**
 * @typedef {'COOL'|'HEAT'} Direction
 * @typedef {'ARMED'|'HELD'|'REST'|'RUN'|'UNDECIDED'} Phase
 * @typedef {'HEAT'|'COOL'|'REST'|'UNSURE'} Decision
 * @typedef {import('./baseTemperature.js').BaseEstimate} BaseEstimate
 * @typedef {import('./baseTemperature.js').Sample} Sample
 *
 * @typedef {Object} ClimateReactShape  what a Climate React setup is for, as the caller reads it from Sensibo; the
 *   caller reports it only when the thresholds match what the plugin builds for it
 * @property {Direction} direction  the mode it works in
 * @property {boolean}   stopOnly   only the stop side acts (a RUN); otherwise it starts and stops the AC
 *
 * @typedef {Object} Reported  what Sensibo reports for this pod
 * @property {boolean}                 on
 * @property {null|string}             mode          'COOL', 'HEAT', 'FAN', ...
 * @property {null|ClimateReactShape}  climateReact  null when Climate React is off, or set up some other way (a foreign
 *   setup)
 * @property {boolean}                 climateReactEnabled  Climate React is enabled in Sensibo, whatever its setup
 * @property {null|number}             changedAt     when Sensibo's AC on/mode last changed (epoch ms, Sensibo's
 *   lastStateChange), null if unknown
 *
 * @typedef {Object} OtherPod  another pod on the same account (outdoor unit); a start queued earlier in this pass
 *   counts as on
 * @property {boolean}                 on
 * @property {null|string}             mode
 * @property {null|ClimateReactShape}  climateReact
 *
 * @typedef {Object} Observation
 * @property {boolean}           active          HomeKit Active
 * @property {boolean}           auto            AUTO selected; false with active is manual COOL/HEAT
 * @property {null|Direction}    manualMode      the manual mode, when not auto
 * @property {number}            target          °C
 * @property {number}            room            latest reading, °C
 * @property {number}            readingTime     epoch milliseconds of that reading
 * @property {Reported}          reported
 * @property {boolean}           userTransition  since the last step: target changed from HomeKit, Active false -> true,
 *   or AUTO entered from another mode (not fan, swing, light, unchanged values or plugin-made changes)
 * @property {OtherPod[]}        otherPods
 *
 * @typedef {Object} Settings
 * @property {{usesFahrenheit: boolean, overshoot: number, restartDrift: number, offset: number}} thresholds
 *   as for climateReactThresholds
 * @property {boolean}  shortTermRun       rule 7 (alpha.19)
 * @property {boolean}  sharedOutdoorUnit  no start (ARMED or a short-term run) while another pod works the other way;
 *   false in alpha.18 (rev 14 item 43)
 * @property {boolean}  armForces          send force-offs and force-starts; false (alpha.18) only logs "would force"
 *
 * @typedef {Object} Run  an open RUN
 * @property {Direction}    direction         r, against the ARMED direction d kept in Memory.direction
 * @property {number}       start             when it opened
 * @property {number}       preSlope          the room's slope before it, °C/h
 * @property {null|number}  landedAt          when Sensibo first reported its Climate React
 * @property {null|number}  acStart           when Sensibo first reported the AC on in r
 * @property {null|number}  acStartTemperature
 * @property {boolean}      resent            the start was sent once more at minute 10
 *
 * @typedef {Object} AcRun  the AC running as Sensibo reports it
 * @property {Direction}  mode
 * @property {number}     started           when it started, kept across a refresh gap
 * @property {number}     since             when its timing (re)started
 * @property {number}     startTemperature
 * @property {number}     low               the lowest reading since it started
 * @property {number}     high              the highest
 * @property {number}     nextCheck         when the missed start is checked next
 * @property {boolean}    starvedSeen       another pod ran the opposite mode at some time since it started
 *
 * @typedef {Object} Stop  the room when the last run ended
 * @property {Direction}  mode
 * @property {number}     time
 * @property {number}     temperature
 *
 * @typedef {Object} Pending  the decision being sustained
 * @property {Decision}     decision
 * @property {number}       since
 * @property {number}       last       the last refresh that fed it
 * @property {null|number}  stretch    the AC-off stretch (its offSince) it was last fed in
 * @property {number}       stretches  how many separate AC-off stretches fed it
 *
 * @typedef {Object} Memory
 * @property {1}                                version
 * @property {Phase}                            phase
 * @property {null|Direction}                   direction       d in ARMED, HELD and RUN; null in REST and UNDECIDED
 * @property {null|number}                      heldUntil
 * @property {null|Run}                         run
 * @property {null|Pending}                     pending
 * @property {{COOL: null|number, HEAT: null|number}}    cooldownUntil  no RUN in that direction until then
 * @property {{COOL: null|number, HEAT: null|number}}    lastRunEnd     the last run in that mode ended (RUN or cycle)
 * @property {{COOL: null|number, HEAT: null|number}}    runGap         the gap that run opens, milliseconds (null: an
 *   hour)
 * @property {{COOL: null|number, HEAT: null|number}}    othersOnSince  another pod has been on in that mode since then
 * @property {null|number}                      lastUserTransition
 * @property {null|{mode: Direction, since: number}}  license  the mode a user transition chose: exempt from the gap until
 *   a run in the other mode starts
 * @property {null|boolean}                     lastActive      HomeKit Active at the last step
 * @property {boolean}                          offLatch        the user's Active off holds the AC off until Sensibo
 *   reports it off with Climate React disabled
 * @property {null|number}                      activeOffAt
 * @property {null|number}                      lastStep
 * @property {{time: number, value: number, on: boolean}[]}  readings  the last 30 minutes
 * @property {null|number}                      offSince        Sensibo first reported the AC off
 * @property {Sample[]}                         segment         the current AC-off stretch past settling, last 30 min
 * @property {null|number}                      segmentStart
 * @property {BaseEstimate[]}                   estimates
 * @property {null|AcRun}                       acRun
 * @property {null|Stop}                        lastStop
 * @property {null|number}                      lastForcedOff   the last (would-be) force-off
 *
 * @typedef {Object} WantedClimateReact
 * @property {boolean}         enabled
 * @property {null|Direction}  direction
 * @property {boolean}         stopOnly
 * @property {null|number}     low   °C
 * @property {null|number}     high  °C
 *
 * @typedef {Object} Wanted  null parts are not AUTO's to set (manual COOL/HEAT)
 * @property {null|{on: boolean, mode: null|Direction}}  ac
 * @property {null|WantedClimateReact}                   climateReact
 * @property {null|'off'|'start'}                         force  send this even though Sensibo already reports it (a
 *   missed IR command); only with settings.armForces
 *
 * @typedef {{type: string, reason?: string, from?: string, to?: string, base?: number, sigma?: number}} PolicyEvent
 *
 * @typedef {Object} Context  derived once per step
 * @property {number}  center
 * @property {number}  band
 * @property {number}  unit    one degree of the AC's unit, °C
 */

/**
 * @param   {Direction}  direction
 * @returns {Direction}
 */
export function opposite(direction) {
	return direction === 'COOL' ? 'HEAT' : 'COOL'
}

/**
 * @param   {unknown}  value
 * @returns {value is Direction}
 */
function isDirection(value) {
	return value === 'COOL' || value === 'HEAT'
}

/**
 * A persisted timer, or null when it is missing or invalid (which counts as expired)
 * @param   {unknown}  value
 * @returns {null|number}
 */
function timer(value) {
	return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/**
 * Fresh memory, from the direction alpha.17 and earlier stored: HEAT/COOL -> ARMED, null -> UNDECIDED
 * @param   {null|string}  direction
 * @returns {Memory}
 */
export function initialMemory(direction) {
	return {
		version: 1,
		phase: isDirection(direction) ? 'ARMED' : 'UNDECIDED',
		direction: isDirection(direction) ? direction : null,
		heldUntil: null,
		run: null,
		pending: null,
		cooldownUntil: {
			COOL: null,
			HEAT: null
		},
		lastRunEnd: {
			COOL: null,
			HEAT: null
		},
		runGap: {
			COOL: null,
			HEAT: null
		},
		othersOnSince: {
			COOL: null,
			HEAT: null
		},
		lastUserTransition: null,
		license: null,
		lastActive: null,
		offLatch: false,
		activeOffAt: null,
		lastStep: null,
		readings: [],
		offSince: null,
		segment: [],
		segmentStart: null,
		estimates: [],
		acRun: null,
		lastStop: null,
		lastForcedOff: null
	}
}

/**
 * Memory as persisted, made safe to step: anything missing or invalid is reset (timers to expired), and memory from
 * before this version starts from the stored direction
 * @param   {unknown}      stored
 * @param   {null|string}  legacyDirection  state.direction of alpha.17
 * @param   {number}       now
 * @returns {Memory}
 */
export function migrateMemory(stored, legacyDirection, now) {
	const fresh = initialMemory(legacyDirection)
	/** @type {any} */
	const saved = stored

	if (!saved || typeof saved !== 'object' || saved.version !== 1 || !PHASES.includes(saved.phase)) {
		return fresh
	}

	const direction = isDirection(saved.direction) ? saved.direction : null
	const run = saved.run && isDirection(saved.run.direction) && timer(saved.run.start) !== null
		? {
				direction: saved.run.direction,
				start: saved.run.start,
				preSlope: Number.isFinite(saved.run.preSlope) ? saved.run.preSlope : 0,
				landedAt: timer(saved.run.landedAt),
				acStart: timer(saved.run.acStart),
				acStartTemperature: Number.isFinite(saved.run.acStartTemperature) ? saved.run.acStartTemperature : null,
				resent: !!saved.run.resent
			}
		: null
	/** @type {Phase} */
	let phase = saved.phase

	if ((phase === 'ARMED' || phase === 'HELD' || phase === 'RUN') && direction === null) {
		phase = 'UNDECIDED'
	} else if (phase === 'RUN' && (!run || run.direction !== opposite(direction))) {
		phase = 'ARMED'
	}

	/**
	 * @param   {any}  value
	 * @returns {{COOL: null|number, HEAT: null|number}}
	 */
	const pair = value => {
		return {
			COOL: timer(value?.COOL),
			HEAT: timer(value?.HEAT)
		}
	}
	/**
	 * @param   {any}  value
	 * @returns {any[]}
	 */
	const list = value => {
		return Array.isArray(value) ? value : []
	}
	const lastStep = timer(saved.lastStep)
	// Saved too long ago: the sustain clock restarts (the AC run's timing restarts at the first step, see track)
	const recent = lastStep !== null && lastStep <= now && now - lastStep <= STEP_GAP_MILLISECONDS
	const pending = saved.pending

	return {
		...fresh,
		phase,
		direction: phase === 'REST' || phase === 'UNDECIDED' ? null : direction,
		heldUntil: timer(saved.heldUntil),
		run: phase === 'RUN' ? run : null,
		pending: recent && pending && ['HEAT', 'COOL', 'REST', 'UNSURE'].includes(pending.decision) && timer(pending.since) !== null
			? {
					decision: pending.decision,
					since: pending.since,
					last: timer(pending.last) ?? pending.since,
					stretch: timer(pending.stretch),
					stretches: Number.isInteger(pending.stretches) ? pending.stretches : 0
				}
			: null,
		cooldownUntil: pair(saved.cooldownUntil),
		lastRunEnd: pair(saved.lastRunEnd),
		runGap: pair(saved.runGap),
		othersOnSince: recent ? pair(saved.othersOnSince) : fresh.othersOnSince,
		lastUserTransition: timer(saved.lastUserTransition),
		license: saved.license && isDirection(saved.license.mode) && timer(saved.license.since) !== null ? saved.license : null,
		lastActive: typeof saved.lastActive === 'boolean' ? saved.lastActive : null,
		offLatch: !!saved.offLatch,
		activeOffAt: timer(saved.activeOffAt),
		lastStep,
		readings: list(saved.readings),
		offSince: timer(saved.offSince),
		segment: list(saved.segment),
		segmentStart: timer(saved.segmentStart),
		estimates: list(saved.estimates),
		acRun: saved.acRun && isDirection(saved.acRun.mode) && timer(saved.acRun.since) !== null && Number.isFinite(saved.acRun.startTemperature)
			? {
					mode: saved.acRun.mode,
					started: timer(saved.acRun.started) ?? saved.acRun.since,
					since: saved.acRun.since,
					startTemperature: saved.acRun.startTemperature,
					low: Number.isFinite(saved.acRun.low) ? saved.acRun.low : saved.acRun.startTemperature,
					high: Number.isFinite(saved.acRun.high) ? saved.acRun.high : saved.acRun.startTemperature,
					nextCheck: timer(saved.acRun.nextCheck) ?? saved.acRun.since + MISSED_START_MILLISECONDS,
					starvedSeen: !!saved.acRun.starvedSeen
				}
			: null,
		lastStop: saved.lastStop && isDirection(saved.lastStop.mode) && Number.isFinite(saved.lastStop.temperature) && timer(saved.lastStop.time) !== null
			? {
					mode: saved.lastStop.mode,
					time: saved.lastStop.time,
					temperature: saved.lastStop.temperature
				}
			: null,
		lastForcedOff: timer(saved.lastForcedOff)
	}
}

/**
 * The direction alpha.17 reads from state.direction, so a rollback makes sense: d, or null in REST and UNDECIDED
 * @param   {Memory}  memory
 * @returns {null|Direction}
 */
export function legacyDirection(memory) {
	return memory.phase === 'REST' || memory.phase === 'UNDECIDED' ? null : memory.direction
}

/**
 * @param   {Observation}  observation
 * @param   {Settings}     settings
 * @returns {Context}
 */
function context(observation, settings) {
	const center = observation.target + settings.thresholds.offset
	const { start } = climateReactThresholds('HEAT', observation.target, settings.thresholds)

	return {
		center,
		band: Math.max(Math.abs(start - center), MIN_BAND),
		unit: settings.thresholds.usesFahrenheit ? 5 / 9 : 1
	}
}

/**
 * Least squares slope of readings, °C per hour, or null with fewer than 3
 * @param   {{time: number, value: number}[]}  readings
 * @returns {null|number}
 */
function slopeOf(readings) {
	if (readings.length < 3) {
		return null
	}

	const meanTime = readings.reduce((sum, reading) => {
		return sum + reading.time
	}, 0) / readings.length
	const meanValue = readings.reduce((sum, reading) => {
		return sum + reading.value
	}, 0) / readings.length
	let numerator = 0
	let denominator = 0

	for (const reading of readings) {
		numerator += (reading.time - meanTime) * (reading.value - meanValue)
		denominator += (reading.time - meanTime) ** 2
	}

	return denominator === 0 ? 0 : numerator / denominator * HOUR
}

/**
 * The room's slope over the last `window` of readings
 * @param   {Memory}  memory
 * @param   {number}  window
 * @param   {number}  now
 * @returns {null|number}
 */
function recentSlope(memory, window, now) {
	return slopeOf(memory.readings.filter(reading => {
		return reading.time >= now - window
	}))
}

/**
 * Whether the room is moving faster than MOVING_AWAY in a direction: 'down' is falling, 'up' rising
 * @param   {null|number}   slope
 * @param   {'up'|'down'}   side
 * @returns {boolean}
 */
function moving(slope, side) {
	return slope !== null && (side === 'up' ? slope > MOVING_AWAY : slope < -MOVING_AWAY)
}

/**
 * Whether, in the 45 minutes after the last stop, the room is still moving the way that run pushed it (its 10 minute
 * slope): the AC coasting, or a stop that never reached it
 * @param   {Memory}  memory
 * @param   {number}  now
 * @returns {boolean}
 */
function pushedByRun(memory, now) {
	const stop = memory.lastStop

	return !!stop && now >= stop.time && now - stop.time <= MISSED_STOP_WINDOW_MILLISECONDS && moving(recentSlope(memory, MISSED_STOP_SLOPE_MILLISECONDS, now), stop.mode === 'HEAT' ? 'up' : 'down')
}

/**
 * The side of the target an estimate puts the room's base on: below it needs heat
 * @param   {BaseEstimate}  estimate
 * @param   {Context}       ctx
 * @returns {Direction}
 */
function sideOf(estimate, ctx) {
	return estimate.base < ctx.center ? 'HEAT' : 'COOL'
}

/**
 * The estimate to decide on. The current AC-off stretch gives a live estimate every refresh once it spans 15 minutes.
 * Of the fresh estimates, one on the other side of the center from a newer one is dropped (a transient loses to what
 * followed it); of the rest, an estimate formed before the AC last stopped in the mode opposite its side is stale, and
 * so is one a newer reading went past the other side's start for (see track). The latest of each stretch left is
 * combined.
 * @param   {Memory}   memory
 * @param   {Context}  ctx
 * @param   {number}   now
 * @returns {null|BaseEstimate}
 */
export function currentEstimate(memory, ctx, now) {
	// After a stop the live estimate waits while the room still moves the way the run pushed it
	const live = memory.segment.length && !pushedByRun(memory, now) ? estimateBase(memory.segment, TAU_HOURS) : null
	const fresh = memory.estimates.filter(estimate => {
		return isFresh(estimate, now) && !estimate.stale
	})

	if (live) {
		fresh.push({
			...live,
			segmentStart: memory.segmentStart
		})
	}

	fresh.sort((a, b) => {
		return a.time - b.time
	})

	/** @type {Map<number, BaseEstimate>} */
	const latest = new Map()

	for (const [index, estimate] of fresh.entries()) {
		const side = sideOf(estimate, ctx)
		const stoppedOpposite = memory.lastRunEnd[opposite(side)]
		const overruled = fresh.slice(index + 1).some(newer => {
			return sideOf(newer, ctx) !== side
		})

		if (overruled || (stoppedOpposite !== null && estimate.time < stoppedOpposite)) {
			continue
		}

		const key = estimate.segmentStart ?? estimate.time
		const kept = latest.get(key)

		if (!kept || kept.time < estimate.time) {
			latest.set(key, estimate)
		}
	}

	return combineEstimates([...latest.values()])
}

/**
 * @param   {BaseEstimate}  estimate
 * @param   {Context}       ctx
 * @returns {Decision}
 */
function decisionOf(estimate, ctx) {
	const decision = decide(estimate, ctx.center, ctx.band)

	if (decision === 'HEAT' || decision === 'COOL') {
		return decision
	}

	// REST: the point estimate inside the band and not too uncertain; sigma inside the band as well is not required
	return Math.abs(estimate.base - ctx.center) < ctx.band && estimate.sigma <= REST_MAX_SIGMA ? 'REST' : 'UNSURE'
}

/**
 * The point estimate's side, for an UNSURE decision
 * @param   {BaseEstimate}  estimate
 * @param   {Context}       ctx
 * @returns {Direction}
 */
function lean(estimate, ctx) {
	return sideOf(estimate, ctx)
}

/**
 * @param   {Memory}        memory
 * @param   {BaseEstimate}  estimate
 * @param   {PolicyEvent[]} events
 */
function addEstimate(memory, estimate, events) {
	// A paused estimate counts only while no newer one exists
	for (const older of memory.estimates) {
		older.paused = 0
	}

	memory.estimates.push({
		...estimate,
		segmentStart: memory.segmentStart
	})

	events.push({
		type: 'estimate',
		base: estimate.base,
		sigma: estimate.sigma
	})
}

/**
 * The AC-off stretch ended: one estimate for its end, unless one was just made from the same last sample
 * @param   {Memory}        memory
 * @param   {PolicyEvent[]} events
 */
function closeSegment(memory, events) {
	const last = memory.segment[memory.segment.length - 1]
	const made = memory.estimates[memory.estimates.length - 1]

	if (last && !(made && made.time === last.time)) {
		const estimate = estimateBase(memory.segment, TAU_HOURS)

		if (estimate) {
			addEstimate(memory, estimate, events)
		}
	}

	memory.segment = []
	memory.segmentStart = null
}

/**
 * A run in `mode` ended at `end`: the gap it opens is an hour, or 15 minutes for a run shorter than 10 minutes
 * @param   {Memory}       memory
 * @param   {Direction}    mode
 * @param   {number}       end
 * @param   {null|number}  started  null when unknown (the full gap)
 */
function stampRunEnd(memory, mode, end, started) {
	memory.lastRunEnd[mode] = end
	memory.runGap[mode] = started !== null && end - started < SHORT_RUN_MILLISECONDS ? SHORT_GAP_MILLISECONDS : GAP_MILLISECONDS
}

/**
 * Bookkeeping before any decision: readings, the AC's runs as Sensibo reports them, the estimator, and the time the AC
 * spent running in the latest estimate's direction. An invalid reading (see readingValid) feeds nothing.
 * @param   {Memory}        memory
 * @param   {Observation}   observation
 * @param   {Settings}      settings
 * @param   {Context}       ctx
 * @param   {boolean}       valid
 * @param   {number}        now
 * @param   {PolicyEvent[]} events
 */
function track(memory, observation, settings, ctx, valid, now, events) {
	const { reported } = observation
	const lastReading = memory.readings[memory.readings.length - 1]
	const newReading = valid && (!lastReading || observation.readingTime > lastReading.time)
	const room = valid ? observation.room : lastReading?.value ?? null
	/** @type {null|Direction} */
	const running = reported.on && isDirection(reported.mode) ? reported.mode : null
	const acRun = memory.acRun

	memory.estimates = memory.estimates.filter(estimate => {
		return estimate.time >= now - ESTIMATE_KEEP_MILLISECONDS
	})

	if (newReading) {
		memory.readings.push({
			time: observation.readingTime,
			value: observation.room,
			on: reported.on
		})
		memory.readings = memory.readings.filter(reading => {
			return reading.time >= observation.readingTime - DRIFT_MILLISECONDS
		})

		const stop = memory.lastStop
		// Readings in the 45 minutes after a stop (the missed-stop window) make nothing stale
		const afterStop = !!stop && now >= stop.time && now - stop.time <= MISSED_STOP_WINDOW_MILLISECONDS

		// An estimate on side s is stale once a newer AC-off reading goes past the start of the opposite side by the band
		for (const estimate of afterStop ? [] : memory.estimates) {
			const side = sideOf(estimate, ctx)
			const { start } = climateReactThresholds(opposite(side), observation.target, settings.thresholds)
			const past = side === 'HEAT' ? observation.room > start + ctx.band : observation.room < start - ctx.band

			if (!reported.on && estimate.time < observation.readingTime && past) {
				estimate.stale = true
			}
		}
	}

	const stepGap = memory.lastStep !== null && now - memory.lastStep > STEP_GAP_MILLISECONDS
	const changedAt = timer(reported.changedAt)

	// Sensibo stopped the AC during a gap in the refreshes (Climate React, an outage, a restart): that run ended when
	// Sensibo says, whether or not a refresh saw it run
	if (stepGap && !reported.on && isDirection(reported.mode) && changedAt !== null && changedAt > memory.lastStep && changedAt <= now) {
		const mode = reported.mode
		const seen = acRun && acRun.mode === mode

		if (memory.lastRunEnd[mode] === null || changedAt >= memory.lastRunEnd[mode]) {
			// A run no refresh saw has no known length: the full gap
			stampRunEnd(memory, mode, changedAt, seen ? acRun.started : null)
		}

		if (seen) {
			memory.lastStop = {
				mode,
				time: changedAt,
				temperature: room ?? acRun.startTemperature
			}
			memory.acRun = null
		}
	}

	// A gap in the refreshes (or a restart from an older save) restarts the run's timing
	if (memory.acRun && room !== null && stepGap) {
		Object.assign(memory.acRun, {
			since: now,
			startTemperature: room,
			low: room,
			high: room,
			nextCheck: now + MISSED_START_MILLISECONDS,
			starvedSeen: false
		})
	}

	const ended = memory.acRun

	if (ended && ended.mode !== running) {
		const progress = ended.mode === 'HEAT' ? ended.high - ended.startTemperature : ended.startTemperature - ended.low

		// A run that never moved the room while another pod worked the other way (a starved pod) opens no gap
		if (progress >= PROGRESS - 1e-9 || !ended.starvedSeen) {
			stampRunEnd(memory, ended.mode, now, ended.started)
		}

		memory.lastStop = {
			mode: ended.mode,
			time: now,
			temperature: room ?? ended.startTemperature
		}
		memory.acRun = null
	}

	if (running && !memory.acRun && room !== null) {
		memory.acRun = {
			mode: running,
			started: now,
			since: now,
			startTemperature: room,
			low: room,
			high: room,
			nextCheck: now + MISSED_START_MILLISECONDS,
			starvedSeen: false
		}
		memory.lastStop = null

		if (memory.license && memory.license.mode !== running) {
			memory.license = null
		}
	}

	if (memory.acRun && newReading) {
		memory.acRun.low = Math.min(memory.acRun.low, observation.room)
		memory.acRun.high = Math.max(memory.acRun.high, observation.room)
	}

	if (memory.acRun && observation.otherPods.some(pod => {
		return pod.on && pod.mode === opposite(memory.acRun.mode)
	})) {
		memory.acRun.starvedSeen = true
	}

	for (const mode of /** @type {Direction[]} */ (['COOL', 'HEAT'])) {
		const on = observation.otherPods.some(pod => {
			return pod.on && pod.mode === mode
		})

		// After a gap in the refreshes, whether they ran all along is unknown: the clock starts now
		memory.othersOnSince[mode] = on ? (stepGap ? now : memory.othersOnSince[mode] ?? now) : null
	}

	const latest = memory.estimates[memory.estimates.length - 1]
	// A starved AC (the outdoor unit works the other way) does not move the room, and does not pause the estimate
	const pushing = running && moving(recentSlope(memory, MISSED_STOP_SLOPE_MILLISECONDS, now), running === 'HEAT' ? 'up' : 'down')

	if (latest && running && pushing && running === sideOf(latest, ctx) && memory.lastStep !== null) {
		latest.paused = Math.min((latest.paused ?? 0) + Math.max(now - memory.lastStep, 0), MAX_PAUSE_MILLISECONDS)
	}

	if (reported.on) {
		closeSegment(memory, events)
		memory.offSince = null

		return
	}

	memory.offSince ??= now

	if (!newReading || observation.readingTime < memory.offSince + SETTLE_MILLISECONDS) {
		return
	}

	const sample = {
		time: observation.readingTime,
		value: observation.room
	}

	if (breaksSegment(memory.segment[memory.segment.length - 1], sample)) {
		closeSegment(memory, events)
	}

	memory.segmentStart ??= sample.time
	memory.segment.push(sample)
	memory.segment = memory.segment.filter(kept => {
		return kept.time >= sample.time - TREND_MILLISECONDS
	})

	const madeHere = memory.estimates.filter(estimate => {
		return estimate.segmentStart === memory.segmentStart
	}).pop()

	if (!madeHere || sample.time - madeHere.time >= ESTIMATE_INTERVAL_MILLISECONDS) {
		const estimate = estimateBase(memory.segment, TAU_HOURS)

		if (estimate) {
			addEstimate(memory, estimate, events)
		}
	}
}

/**
 * Whether a user transition licensed `mode`: exempt from the gap until a run in the other mode starts
 * @param   {Memory}     memory
 * @param   {Direction}  mode
 * @returns {boolean}
 */
function licensed(memory, mode) {
	return memory.license?.mode === mode
}

/**
 * Whether the AC may start in `mode` now: not within an hour of a run in the other mode ending (15 minutes after a run
 * shorter than 10 minutes), unless a user transition licensed it. Switching an AC that runs in the other mode ends that run now, so it is a start inside the
 * gap. The only place the gap lives.
 * @param   {Memory}     memory
 * @param   {Direction}  mode
 * @param   {Reported}   reported
 * @param   {number}     now
 * @returns {boolean}
 */
export function startAllowed(memory, mode, reported, now) {
	if (licensed(memory, mode)) {
		return true
	}

	const end = memory.lastRunEnd[opposite(mode)]
	const gap = memory.runGap?.[opposite(mode)] ?? GAP_MILLISECONDS
	const switching = reported.on && reported.mode === opposite(mode)

	return !switching && (end === null || end > now || now - end >= gap)
}

/**
 * @param   {Memory}        memory
 * @param   {Phase}         phase
 * @param   {null|Direction} direction
 * @param   {string}        reason
 * @param   {PolicyEvent[]} events
 */
function setPhase(memory, phase, direction, reason, events) {
	/**
	 * @param   {Phase}           value
	 * @param   {null|Direction}  dir
	 * @returns {string}
	 */
	const name = (value, dir) => {
		return value === 'REST' || value === 'UNDECIDED' ? value : `${value}(${dir})`
	}
	const from = name(memory.phase, memory.run ? memory.run.direction : memory.direction)
	const to = name(phase, direction)

	memory.phase = phase

	if (phase !== 'RUN') {
		memory.direction = phase === 'REST' || phase === 'UNDECIDED' ? null : direction
		memory.run = null
	}

	if (phase !== 'HELD') {
		memory.heldUntil = null
	}

	if (from !== to) {
		// The sustain clock restarts on every phase change: only a decision held since then counts
		memory.pending = null
		events.push({
			type: 'phase',
			from,
			to,
			reason
		})
	}
}

/**
 * Record the end of the open RUN, and (for an abort or the cap) the 2 hour cooldown in its direction; the phase change
 * that follows drops it
 * @param   {Memory}   memory
 * @param   {number}   now
 * @param   {boolean}  cooldown
 */
function closeRun(memory, now, cooldown) {
	const r = memory.run.direction

	stampRunEnd(memory, r, now, memory.run.acStart ?? now)

	if (cooldown) {
		memory.cooldownUntil[r] = now + RUN_COOLDOWN_MILLISECONDS
	}
}

/**
 * Room guard (rule 6): the room past center -/+ reach on a side, the AC off, and moving further that way. The reach is
 * band + 1 unit, and in ARMED(d) at least 1 unit past where d's cycle stops. "Moving" reads a full 15 minutes of AC-off
 * readings, starting 10 minutes after the AC stopped. For an hour after a run the guard stays quiet while the room
 * keeps moving the way that run pushed it (the AC coasting, or a stop that never reached it).
 * @param   {Memory}          memory
 * @param   {Observation}     observation
 * @param   {Settings}        settings
 * @param   {Context}         ctx
 * @param   {null|Direction}  d  the ARMED direction, null in REST
 * @param   {number}          now
 * @returns {null|Direction}  the direction the room asks for
 */
function roomGuard(memory, observation, settings, ctx, d, now) {
	const windowStart = now - SLOPE_MILLISECONDS

	if (observation.reported.on || memory.offSince === null || windowStart < memory.offSince + GUARD_SETTLE_MILLISECONDS) {
		return null
	}

	const slope = slopeOf(memory.readings.filter(reading => {
		return reading.time >= windowStart && !reading.on
	}))
	const stop = memory.lastStop

	if (stop && now - stop.time < GUARD_AFTER_RUN_MILLISECONDS && moving(slope, stop.mode === 'HEAT' ? 'up' : 'down')) {
		return null
	}

	const stopDistance = d ? Math.abs(climateReactThresholds(d, observation.target, settings.thresholds).stop - ctx.center) : 0
	const reach = Math.max(ctx.band, stopDistance) + ctx.unit

	if (observation.room < ctx.center - reach && moving(slope, 'down')) {
		return 'HEAT'
	}

	if (observation.room > ctx.center + reach && moving(slope, 'up')) {
		return 'COOL'
	}

	return null
}

/**
 * The alpha.14 room rule with no direction: a room drifting with the AC off goes the way it drifts, a steady one by
 * where it sits (more than one unit from the target)
 * @param   {Memory}       memory
 * @param   {Observation}  observation
 * @param   {Context}      ctx
 * @param   {number}       now
 * @returns {null|Direction}
 */
function roomRule(memory, observation, ctx, now) {
	// As alpha.14: the whole 30 minute window must fall after the settling time
	const windowStart = now - DRIFT_MILLISECONDS
	const slope = memory.offSince === null || windowStart < memory.offSince + DRIFT_SETTLE_MILLISECONDS
		? null
		: slopeOf(memory.readings.filter(reading => {
				return reading.time >= windowStart
			}))

	if (slope !== null && slope > DRIFT_SLOPE) {
		return 'COOL'
	}

	if (slope !== null && slope < -DRIFT_SLOPE) {
		return 'HEAT'
	}

	if (observation.room < ctx.center - ctx.unit) {
		return 'HEAT'
	}

	return observation.room > ctx.center + ctx.unit ? 'COOL' : null
}

/**
 * Rule 7's checks for a short-term run against d
 * @param   {Memory}             memory
 * @param   {Observation}        observation
 * @param   {Settings}           settings
 * @param   {Context}            ctx
 * @param   {BaseEstimate}       estimate
 * @param   {Decision}           decision
 * @param   {number}             now
 * @returns {boolean}
 */
function shortTermRunDue(memory, observation, settings, ctx, estimate, decision, now) {
	const d = memory.direction
	const r = opposite(d)

	if (!settings.shortTermRun || observation.reported.on || !estimate || decision === r) {
		return false
	}

	const lastTwo = memory.readings.slice(-2)
	/**
	 * Past the RUN's stop (the center) by one unit, on r's side
	 * @param   {number}  value
	 * @returns {boolean}
	 */
	const past = value => {
		return r === 'COOL' ? value > ctx.center + ctx.unit : value < ctx.center - ctx.unit
	}

	if (lastTwo.length < 2 || lastTwo.some(reading => {
		return now - reading.time > SHORT_TERM_READING_MILLISECONDS || !past(reading.value)
	})) {
		return false
	}

	// 1R1C: where the room is in 30 minutes on its own
	const projected = estimate.base + (observation.room - estimate.base) * Math.exp(-SHORT_TERM_HORIZON_HOURS / TAU_HOURS)
	const stopD = climateReactThresholds(d, observation.target, settings.thresholds).stop

	if (d === 'HEAT' ? projected <= stopD : projected >= stopD) {
		return false
	}

	const cooldown = memory.cooldownUntil[r]

	if (cooldown !== null && cooldown > now && cooldown - now <= RUN_COOLDOWN_MILLISECONDS) {
		return false
	}

	if (!startAllowed(memory, r, observation.reported, now)) {
		return false
	}

	return !settings.sharedOutdoorUnit || !observation.otherPods.some(pod => {
		return (pod.on && pod.mode === d) || (pod.climateReact && !pod.climateReact.stopOnly && pod.climateReact.direction === d)
	})
}

/**
 * Rule 3: an open RUN ends at the center, at the cap, or aborts; any end goes to ARMED of a sustained decision, or
 * HELD(d) for an hour
 * @param   {Memory}          memory
 * @param   {Observation}     observation
 * @param   {Context}         ctx
 * @param   {null|Direction}  sustainedSide
 * @param   {number}          now
 * @param   {PolicyEvent[]}   events
 * @returns {null|'start'}
 */
function runRule(memory, observation, ctx, sustainedSide, now, events) {
	const run = memory.run
	const r = run.direction
	const { reported } = observation
	const toward = r === 'COOL' ? -1 : 1
	const onInR = reported.on && reported.mode === r

	if (run.landedAt === null && reported.climateReact?.direction === r && reported.climateReact.stopOnly) {
		run.landedAt = now
	}

	if (run.landedAt !== null && run.acStart === null && onInR) {
		run.acStart = now
		run.acStartTemperature = observation.room
	}

	const elapsed = run.acStart === null ? 0 : now - run.acStart
	const progress = run.acStart === null
		? 0
		: toward * (observation.room - run.acStartTemperature - run.preSlope * elapsed / HOUR)
	/** @type {null|{reason: string, cooldown: boolean}} */
	let end = null

	if (toward * (observation.room - ctx.center) >= 0
		|| (run.acStart !== null && !reported.on && Math.abs(observation.room - ctx.center) <= RUN_END_MARGIN)) {
		end = {
			reason: 'run reached the center',
			cooldown: false
		}
	} else if (now - run.start >= RUN_CAP_MILLISECONDS) {
		end = {
			reason: 'run cap',
			cooldown: true
		}
	} else if (observation.otherPods.some(pod => {
		return pod.on && pod.mode === opposite(r)
	})) {
		end = {
			reason: 'run aborted: another pod works the other way',
			cooldown: true
		}
	} else if (run.landedAt === null && now - run.start >= RUN_LAND_MILLISECONDS) {
		end = {
			reason: 'run aborted: Climate React did not land',
			cooldown: true
		}
	} else if (run.acStart !== null && !onInR) {
		end = {
			reason: 'run aborted: Sensibo reports the AC off',
			cooldown: true
		}
	} else if (elapsed >= RUN_PROGRESS_MILLISECONDS && progress < PROGRESS) {
		end = {
			reason: 'run aborted: no progress',
			cooldown: true
		}
	}

	if (!end) {
		if (elapsed >= RUN_RESEND_MILLISECONDS && !run.resent && progress < PROGRESS) {
			run.resent = true

			return 'start'
		}

		return null
	}

	closeRun(memory, now, end.cooldown)

	if (sustainedSide) {
		setPhase(memory, 'ARMED', sustainedSide, end.reason, events)
	} else {
		setPhase(memory, 'HELD', memory.direction, end.reason, events)
		memory.heldUntil = now + HELD_MILLISECONDS
	}

	return null
}

/**
 * Rules 1 to 9, first match wins. Returns a force-send the rules asked for (the RUN's minute-10 re-send).
 * @param   {Memory}             memory
 * @param   {Observation}        observation
 * @param   {Settings}           settings
 * @param   {Context}            ctx
 * @param   {null|BaseEstimate}  estimate
 * @param   {null|Decision}      decision
 * @param   {null|Decision}      sustained
 * @param   {boolean}            valid      readingValid
 * @param   {number}             now
 * @param   {PolicyEvent[]}      events
 * @returns {null|'start'}
 */
function transition(memory, observation, settings, ctx, estimate, decision, sustained, valid, now, events) {
	const sustainedSide = sustained === 'HEAT' || sustained === 'COOL' ? sustained : null
	const d = memory.direction

	// 1. Not active, or manual
	if (!observation.active || !observation.auto) {
		if (memory.run) {
			closeRun(memory, now, false)
			setPhase(memory, 'ARMED', d, 'run closed: not active or manual', events)
		}

		if (observation.active && isDirection(observation.manualMode)) {
			setPhase(memory, 'ARMED', observation.manualMode, 'manual', events)
		}

		return null
	}

	// 2. User transition
	if (observation.userTransition) {
		const keeps = memory.phase === 'ARMED' || memory.phase === 'HELD' || memory.phase === 'RUN'

		memory.lastUserTransition = now

		if (memory.run) {
			closeRun(memory, now, false)
		}

		if (decision === 'HEAT' || decision === 'COOL') {
			setPhase(memory, 'ARMED', decision, 'user, estimate', events)
		} else if (decision === 'REST') {
			setPhase(memory, 'REST', null, 'user, estimate', events)
		} else if (decision === 'UNSURE') {
			setPhase(memory, 'ARMED', keeps ? d : lean(estimate, ctx), 'user, estimate unsure', events)
		} else if (keeps) {
			const guard = roomGuard(memory, observation, settings, ctx, d, now)

			setPhase(memory, 'ARMED', guard && guard !== d ? guard : d, guard && guard !== d ? 'user, room guard' : 'user', events)
		} else {
			const rule = roomRule(memory, observation, ctx, now)

			if (rule) {
				setPhase(memory, 'ARMED', rule, 'user, room rule', events)
			}
		}

		memory.license = memory.phase === 'ARMED'
			? {
					mode: memory.direction,
					since: now
				}
			: null

		return null
	}

	// An invalid reading: only rules 1 and 2 act
	if (!valid) {
		return null
	}

	// 3. RUN
	if (memory.phase === 'RUN') {
		return runRule(memory, observation, ctx, sustainedSide, now, events)
	}

	// 4. HELD
	if (memory.phase === 'HELD') {
		const until = memory.heldUntil

		if (until === null || now >= until || until - now > HELD_MILLISECONDS) {
			setPhase(memory, 'ARMED', sustainedSide ?? d, 'held ended', events)
		}

		return null
	}

	if (memory.phase === 'ARMED') {
		// 5. The opposite decision, or REST, sustained
		if (estimate && sustained === opposite(d)) {
			setPhase(memory, 'ARMED', sustained, 'sustained', events)

			return null
		}

		if (estimate && sustained === 'REST') {
			setPhase(memory, 'REST', null, 'sustained', events)

			return null
		}

		// 6. Room guard
		const guard = roomGuard(memory, observation, settings, ctx, d, now)

		if (guard && guard !== d) {
			setPhase(memory, 'ARMED', guard, 'room guard', events)

			return null
		}

		// 7. Short-term run
		if (!memory.run && shortTermRunDue(memory, observation, settings, ctx, estimate, decision, now)) {
			memory.phase = 'RUN'
			memory.run = {
				direction: opposite(d),
				start: now,
				preSlope: recentSlope(memory, SLOPE_MILLISECONDS, now) ?? 0,
				landedAt: null,
				acStart: null,
				acStartTemperature: null,
				resent: false
			}
			events.push({
				type: 'phase',
				from: `ARMED(${d})`,
				to: `RUN(${opposite(d)})`,
				reason: 'short-term'
			})
		}

		return null
	}

	if (memory.phase === 'REST') {
		// 6. Room guard, either side
		const guard = roomGuard(memory, observation, settings, ctx, null, now)

		if (guard) {
			setPhase(memory, 'ARMED', guard, 'room guard', events)

			return null
		}

		// 8. HEAT or COOL sustained
		if (sustainedSide) {
			setPhase(memory, 'ARMED', sustainedSide, 'sustained', events)
		}

		return null
	}

	// 9. UNDECIDED
	if (decision === 'HEAT' || decision === 'COOL') {
		setPhase(memory, 'ARMED', decision, 'estimate', events)
	} else if (decision === 'REST') {
		setPhase(memory, 'REST', null, 'estimate', events)
	} else if (decision === 'UNSURE') {
		setPhase(memory, 'ARMED', lean(estimate, ctx), 'estimate unsure', events)
	} else {
		const rule = roomRule(memory, observation, ctx, now)

		if (rule) {
			setPhase(memory, 'ARMED', rule, 'room rule', events)
		}
	}

	return null
}

/**
 * Missed stop, log-only data collection: Sensibo reports the AC off, the stop was 10 to 45 minutes ago, the room has
 * moved at least 0.5 °C past where it was at the stop in the run's direction, and its 10 minute slope on readings
 * after the stop still points that way by more than 1 °C/h. No estimate is involved, so cooking or sun can trip it;
 * checked again every 30 minutes. Checked before the rules (the room guard stays quiet meanwhile). Does not record
 * anything: wantedState does when it (would) force.
 * @param   {Memory}       memory
 * @param   {Observation}  observation
 * @param   {number}       now
 * @returns {boolean}
 */
function missedStopDue(memory, observation, now) {
	const stop = memory.lastStop

	if (!stop || observation.reported.on) {
		return false
	}

	const since = now - stop.time

	if (since < MISSED_STOP_FROM_MILLISECONDS || since > MISSED_STOP_WINDOW_MILLISECONDS) {
		return false
	}

	const cooling = stop.mode === 'COOL'
	const past = cooling ? stop.temperature - observation.room : observation.room - stop.temperature
	// AC-off readings: taken after the refresh that saw the stop (a reading can be minutes older than the refresh)
	const slope = slopeOf(memory.readings.filter(reading => {
		return reading.time >= now - MISSED_STOP_SLOPE_MILLISECONDS && reading.time >= stop.time
	}))
	const away = slope === null ? 0 : cooling ? -slope : slope
	const last = memory.lastForcedOff

	if (past < MISSED_STOP_PAST - 1e-9 || away <= MISSED_STOP_AWAY) {
		return false
	}

	return last === null || last > now || now - last >= FORCE_RECHECK_MILLISECONDS
}

/**
 * Missed start, checked at minute 15 of a run and every 30 minutes after: the room has not moved 0.3 °C past the
 * lowest (heat) or highest (cool) reading since the start, its 10 minute slope still points away, and no other pod ran
 * the opposite mode at any time since the start (a starved pod is not a missed start)
 * @param   {Memory}       memory
 * @param   {Observation}  observation
 * @param   {Direction}    d
 * @param   {number}       now
 * @returns {boolean}
 */
function missedStartDue(memory, observation, d, now) {
	const acRun = memory.acRun

	if (!acRun || acRun.mode !== d || now < acRun.nextCheck) {
		return false
	}

	acRun.nextCheck = now + FORCE_RECHECK_MILLISECONDS

	const progress = d === 'HEAT' ? observation.room - acRun.low : acRun.high - observation.room
	const slope = recentSlope(memory, MISSED_STOP_SLOPE_MILLISECONDS, now)

	return !acRun.starvedSeen && progress < PROGRESS && moving(slope, d === 'HEAT' ? 'down' : 'up')
}

/**
 * A missed IR command was detected: sent with settings.armForces, otherwise only logged
 * @param   {Wanted}          wanted
 * @param   {'off'|'start'}   force
 * @param   {Settings}        settings
 * @param   {PolicyEvent[]}   events
 */
function detected(wanted, force, settings, events) {
	if (settings.armForces) {
		wanted.force = force
	}

	events.push({
		type: settings.armForces ? 'force' : 'wouldForce',
		reason: force === 'off' ? 'missed stop' : 'missed start'
	})
}

/**
 * What the AC and Climate React should be doing in the current phase, the gap applied to every start, and any
 * (would-be) force-send for a missed IR command
 * @param   {Memory}        memory
 * @param   {Observation}   observation
 * @param   {Settings}      settings
 * @param   {Context}       ctx
 * @param   {null|'start'}  ruleForce
 * @param   {boolean}       missedStop  missedStopDue, checked before the rules
 * @param   {boolean}       valid       readingValid
 * @param   {number}        now
 * @param   {PolicyEvent[]} events
 * @returns {Wanted}
 */
function wantedState(memory, observation, settings, ctx, ruleForce, missedStop, valid, now, events) {
	const off = {
		enabled: false,
		direction: null,
		stopOnly: false,
		low: null,
		high: null
	}
	const { reported } = observation

	// Not active: the AC is left alone, except that the user's Active off holds it off until Sensibo reports it off with
	// Climate React disabled; for 45 minutes after that stop, a lost stop is looked for
	if (!observation.active) {
		/** @type {Wanted} */
		const left = {
			ac: memory.offLatch
				? {
						on: false,
						mode: null
					}
				: null,
			climateReact: off,
			force: null
		}

		if (valid && missedStop && memory.activeOffAt !== null && memory.lastStop.time >= memory.activeOffAt) {
			memory.lastForcedOff = now
			detected(left, 'off', settings, events)
		}

		return left
	}

	if (!observation.auto) {
		return {
			ac: null,
			climateReact: null,
			force: null
		}
	}

	/**
	 * Start in mode, unless already running in it or the gap forbids it
	 * @param {Direction} mode
	 * @returns {boolean}
	 */
	const start = mode => {
		if (reported.on && reported.mode === mode) {
			return true
		}

		if (!valid) {
			return false
		}

		if (!startAllowed(memory, mode, reported, now)) {
			events.push({
				type: 'gap',
				reason: `no start in ${mode} within an hour of a run in ${opposite(mode)}`
			})

			return false
		}

		return true
	}
	/** @type {Wanted} */
	let wanted

	if (memory.phase === 'ARMED') {
		const d = memory.direction
		const thresholds = climateReactThresholds(d, observation.target, settings.thresholds)
		const pastStart = d === 'COOL' ? observation.room > thresholds.start : observation.room < thresholds.start
		const pastStop = d === 'COOL' ? observation.room < thresholds.stop : observation.room > thresholds.stop
		const running = reported.on && reported.mode === d
		// With a shared outdoor unit, no start in d once another pod has worked the other way for 10 minutes: it would get
		// nothing. A room already 1 °C past where the other mode stops is exempt (a lost stop: recovering it wins).
		const othersSince = memory.othersOnSince[opposite(d)]
		const otherStop = climateReactThresholds(opposite(d), observation.target, settings.thresholds).stop
		const exempt = d === 'COOL' ? observation.room > otherStop + OUTDOOR_EXEMPT : observation.room < otherStop - OUTDOOR_EXEMPT
		const outdoorBusy = settings.sharedOutdoorUnit && othersSince !== null && othersSince <= now
			&& now - othersSince >= OUTDOOR_DEBOUNCE_MILLISECONDS && !exempt
		/**
		 * A new start in d: only once Sensibo reports Climate React set up for d (a stale setup for the other side is
		 * still armed and would switch the AC at the shared start line), the outdoor unit free and the gap allowing it
		 * @returns {boolean}
		 */
		const startD = () => {
			if (running) {
				return true
			}

			if (valid && reported.climateReact?.direction !== d) {
				events.push({
					type: 'wait',
					reason: `Climate React is not set up for ${d} yet`
				})

				return false
			}

			if (valid && outdoorBusy) {
				events.push({
					type: 'outdoor',
					reason: `another pod works in ${opposite(d)}`
				})

				return false
			}

			return start(d)
		}
		// Between the thresholds Climate React's cycle is left alone, but an AC on in the wrong mode is a mismatch
		const on = pastStart ? startD() : !pastStop && running

		wanted = {
			ac: {
				on,
				mode: on ? d : null
			},
			climateReact: {
				enabled: true,
				direction: d,
				// While the gap blocks d, or another pod works the other way, Climate React may not start d by a crossing
				// either: only its stop side acts
				stopOnly: !startAllowed(memory, d, reported, now) || outdoorBusy,
				low: thresholds.low,
				high: thresholds.high
			},
			force: null
		}

		if (valid && on && reported.on && missedStartDue(memory, observation, d, now)) {
			detected(wanted, 'start', settings, events)
		}
	} else if (memory.phase === 'RUN') {
		const r = memory.run.direction
		const thresholds = climateReactThresholds(r, observation.target, settings.thresholds)
		// The AC is started only once Sensibo has the RUN's Climate React, which stops it at the center
		const on = memory.run.landedAt !== null ? start(r) : reported.on && reported.mode === r

		wanted = {
			ac: {
				on,
				mode: on ? r : null
			},
			climateReact: {
				enabled: true,
				direction: r,
				stopOnly: true,
				low: r === 'COOL' ? ctx.center : thresholds.low,
				high: r === 'COOL' ? thresholds.high : ctx.center
			},
			force: on ? ruleForce : null
		}
	} else {
		wanted = {
			ac: {
				on: false,
				mode: null
			},
			climateReact: off,
			force: null
		}
	}

	// Sensibo's AC changed after the reading (Climate React acted on a newer one): no start or stop until a newer reading
	const behind = reported.changedAt !== null && reported.changedAt !== undefined && reported.changedAt > observation.readingTime

	if (behind && valid) {
		events.push({
			type: 'wait',
			reason: 'Sensibo changed the AC after this reading'
		})
	}

	// An invalid or outrun reading: the AC is wanted as Sensibo reports it
	if (!valid || behind) {
		wanted.ac = {
			on: reported.on,
			mode: reported.on && isDirection(reported.mode) ? reported.mode : null
		}
		wanted.force = null

		return wanted
	}

	if (!wanted.ac.on && !reported.on && missedStop) {
		memory.lastForcedOff = now
		detected(wanted, 'off', settings, events)
	}

	return wanted
}

/**
 * Whether the latest reading can be acted on: a number, at most 10 minutes old
 * @param   {Observation}  observation
 * @param   {number}       now
 * @returns {boolean}
 */
function readingValid(observation, now) {
	return Number.isFinite(observation.room) && Number.isFinite(observation.readingTime)
		&& now - observation.readingTime <= READING_MAX_AGE_MILLISECONDS
}

/**
 * One AUTO decision, after every refresh
 * @param   {Memory}       memory       as returned by the previous step (or migrateMemory); not modified
 * @param   {Observation}  observation
 * @param   {Settings}     settings
 * @param   {number}       now          epoch milliseconds
 * @returns {{memory: Memory, wanted: Wanted, events: PolicyEvent[]}}
 */
export function step(memory, observation, settings, now) {
	/** @type {Memory} */
	const next = structuredClone(memory)
	/** @type {PolicyEvent[]} */
	const events = []
	const ctx = context(observation, settings)
	const valid = readingValid(observation, now)

	track(next, observation, settings, ctx, valid, now, events)

	// The user's Active off holds the AC off until Sensibo reports it off with Climate React disabled (a Climate React
	// left enabled would start it again)
	if (!observation.active && next.lastActive === true) {
		next.offLatch = true
		next.activeOffAt = now
	}

	if (next.offLatch && (observation.active || (!observation.reported.on && !observation.reported.climateReactEnabled))) {
		next.offLatch = false
	}

	const estimate = currentEstimate(next, ctx, now)
	const decision = estimate ? decisionOf(estimate, ctx) : null

	// The clock restarts after a gap in the refreshes
	if (next.pending && now - next.pending.last > STEP_GAP_MILLISECONDS) {
		next.pending = null
	}

	// An UNSURE refresh does not restart a REST clock; only HEAT or COOL do
	const restHolds = next.pending?.decision === 'REST' && decision === 'UNSURE'

	// The clock runs in every phase; refreshes without a fresh estimate do not feed it
	if (decision !== null && next.pending?.decision !== decision && !restHolds) {
		next.pending = {
			decision,
			since: now,
			last: now,
			stretch: next.offSince,
			stretches: next.offSince === null ? 0 : 1
		}
	} else if (decision !== null) {
		next.pending.last = now

		if (next.offSince !== null && next.pending.stretch !== next.offSince) {
			next.pending.stretch = next.offSince
			next.pending.stretches++
		}
	}

	// REST counts only once it held across 2 separate AC-off stretches (a fixed tau under-reads slow rooms)
	const held = decision !== null && now - next.pending.since >= SUSTAIN_MILLISECONDS
		&& (next.pending.decision !== 'REST' || next.pending.stretches >= REST_STRETCHES)
	const sustained = held ? next.pending.decision : null
	const missedStop = valid && missedStopDue(next, observation, now)
	const ruleForce = transition(next, observation, settings, ctx, estimate, decision, sustained, valid, now, events)
	const wanted = wantedState(next, observation, settings, ctx, ruleForce, missedStop, valid, now, events)

	next.lastStep = now
	next.lastActive = observation.active

	return {
		memory: next,
		wanted,
		events
	}
}
