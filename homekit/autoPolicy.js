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
	breaksSegment, combineEstimates, decide, DEFAULT_TAU, estimateBase, fitTau, FITS_KEPT, isFresh, projectBase, roomTau, SETTLE_MILLISECONDS,
	TREND_MILLISECONDS
} from './baseTemperature.js'
import { climateReactThresholds } from './climateReactThresholds.js'

const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
// A decision counts once every refresh agreed on it for this long
const SUSTAIN_MILLISECONDS = 30 * MINUTE
// No start in one mode this soon after a run in the other ended, unless the user did something since
const GAP_MILLISECONDS = 60 * MINUTE
// A run against the armed direction shorter than SHORT_RUN_MILLISECONDS opens only a SHORT_GAP_MILLISECONDS gap (an app
// blip is not an hour without heat)
const SHORT_RUN_MILLISECONDS = 10 * MINUTE
const SHORT_GAP_MILLISECONDS = 15 * MINUTE
// Opposite-mode memory (rev 16 item 55): the mode the AC last ran in is remembered until the other mode runs. AUTO arms
// the other mode from an estimate or the room guard only on evidence: the room moved OPPOSITE_MOVED (°C) further from
// the target on that side over the current AC-off stretch, or it is flat. Within OPPOSITE_MEMORY_MILLISECONDS of the
// run, flat is the whole stretch, at least OPPOSITE_FLAT_MILLISECONDS long, within OPPOSITE_FLAT (°C); after it, the
// least squares slope of the last OPPOSITE_MEANS 15 minute means (2 hours of them; the newest started at most
// OPPOSITE_NEWEST_MILLISECONDS ago and the oldest at most OPPOSITE_OLDEST_MILLISECONDS ago, so no gap hides in them)
// within OPPOSITE_SLOPE (°C/h), and the room within OPPOSITE_LAST_MEAN (°C) of the last mean (tau 3 h over-reads a slow
// room that is still falling or rising from its last run)
const OPPOSITE_MEMORY_MILLISECONDS = 12 * HOUR
const OPPOSITE_MOVED = 0.2
const OPPOSITE_FLAT = 0.2
const OPPOSITE_FLAT_MILLISECONDS = 2 * HOUR
const OPPOSITE_SLOPE = 0.05
const OPPOSITE_MEANS = 8
const OPPOSITE_NEWEST_MILLISECONDS = 30 * MINUTE
const OPPOSITE_OLDEST_MILLISECONDS = 150 * MINUTE
const OPPOSITE_LAST_MEAN = 0.15
// Rev 17 item 65: after 12 hours, flat also needs the 8 means within this of each other (°C)
const OPPOSITE_MEANS_RANGE = 0.25
// Rev 20 item 86: a learned-tau projection of the stretch counts as evidence this many sigma past the band
const PROJECTION_SIGMAS = 2
// Rev 18 item 71: a step between consecutive values of the stretch (the room at the stop that began it, its 15 minute
// means, the room now) of more than DISTURBANCE_STEP (°C) toward the side being armed is a reading-only disturbance the
// stretch began in, unless it brings the room back to within REBOUND_WITHIN (°C) of an earlier value after the
// stretch's first (a rebound from a dip that began inside the stretch). "Moved" then counts only from the means after
// the step, at least DISTURBANCE_AFTER_MEANS of them. Tuned on the item 75 families: 0.4 °C cost the ramp with dips 4.5
// hours over rev 17; 0.5 °C stays within 1.5 hours and keeps walls 12 h at 0 of 90. A stop began the stretch when it is
// at most STOP_BEGAN_STRETCH_MILLISECONDS from its offSince.
const DISTURBANCE_STEP = 0.5
const DISTURBANCE_TREND = 0.1
const REBOUND_WITHIN = 0.4
const DISTURBANCE_AFTER_MEANS = 2
const STOP_BEGAN_STRETCH_MILLISECONDS = 5 * MINUTE
// The room at a stop is read from this long of readings before it
const STOP_READINGS_MILLISECONDS = 5 * MINUTE
// Rev 17 item 66: with no usable memory, the mode last run is seeded this long ago (just outside the 12 hour window)
const SEED_LAST_RAN_MILLISECONDS = OPPOSITE_MEMORY_MILLISECONDS + MINUTE
// The AC-off stretch is followed as means of this long (the last OFF_MEANS_KEPT of them kept), and the room now is the
// mean of this long of readings
const OFF_BUCKET_MILLISECONDS = 15 * MINUTE
const OFF_MEANS_KEPT = 12
// An AC-off stretch keeps this many 15 minute means (12 hours) for fitting the room's time constant (rev 20 item 86)
const TAU_MEANS_KEPT = 48
const OFF_CURRENT_MILLISECONDS = 10 * MINUTE
// Waiting this long for Climate React to be reported for d, the start goes ahead if Sensibo reports it disabled; the
// warning that it did is logged at most this often (rev 16 item 59)
const CLIMATE_REACT_WAIT_MILLISECONDS = 6 * MINUTE
const WAIT_WARNING_MILLISECONDS = HOUR
// Rev 16 item 57: a stop-only Climate React Sensibo has not reported matching this long after the gap opened is replaced
// by a disable for the rest of the gap
const STOP_ONLY_LAND_MILLISECONDS = 6 * MINUTE
// Rev 16 item 58: a failing Climate React disable is retried every refresh for this long, then every 3 minutes
const DISABLE_EVERY_REFRESH_MILLISECONDS = 10 * MINUTE
// A Climate React setup Sensibo reports matches the wanted one when its thresholds are this close (°C)
const MATCH_CELSIUS = 0.05
const MATCH_FAHRENHEIT = 0.3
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
// The room's slope before a RUN is read over this window
const SLOPE_MILLISECONDS = 15 * MINUTE
// The room is moving away from a temperature when its slope points away by more than MOVING_AWAY (°C/h)
const MOVING_AWAY = 0.2
// The room guard's slope: AC-off readings over this window, at least GUARD_MIN_READINGS of them spanning at least
// GUARD_MIN_SPAN_MILLISECONDS, shrunk toward zero by GUARD_SHRINK / (span hours * sqrt(n)) (3.5 standard errors of 0.1 °C
// readings), so quantization noise does not read as moving
const GUARD_WINDOW_MILLISECONDS = 30 * MINUTE
const GUARD_MIN_READINGS = 8
const GUARD_MIN_SPAN_MILLISECONDS = 12 * MINUTE
const GUARD_SHRINK = 3.5 * 0.1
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
// More than this between refreshes restarts the AC run's timing, and pauses the sustain clock
const STEP_GAP_MILLISECONDS = 5 * MINUTE
// No estimate arms for this long after a run no refresh saw ended, on the AC-off stretch it began: its tail (the air
// settling back toward the walls, about 23 minutes in the house's rooms) reads as the room settling the run's way. A
// whole stretch is too long: a winter room the run left warm then waits for the room rule while it cools (measured in
// autoPodOutage.test.js)
const UNSEEN_RUN_MILLISECONDS = 60 * MINUTE
// The room rule reads no drift for this long after resumeAfterOutage: a reconnected pod's readings can still be climbing
// back from low (or falling back from high) when the settle window ends, and the rule's slope reads that as drift
// (Living Room, 8 Dec: COOL armed 4 minutes after the 60 minute window, on the tail of the climb). Where the room sits
// still counts at once.
const RESUME_HOLD_MILLISECONDS = 30 * MINUTE
// Rev 16 item 56: a refresh gap this long or longer restarts the sustain clock (a shorter one only pauses it)
const SUSTAIN_RESET_MILLISECONDS = 15 * MINUTE
// A reading older than this (or not a number) is not acted on
const READING_MAX_AGE_MILLISECONDS = 10 * MINUTE
// The room guard reads only AC-off readings this long after the AC stopped, and stays quiet this long after a run
// while the room keeps moving the way that run pushed it
const GUARD_SETTLE_MILLISECONDS = 10 * MINUTE
const GUARD_AFTER_RUN_MILLISECONDS = 60 * MINUTE
// The room guard and room rule arm against the mode the AC last ran in without the opposite-mode memory's evidence when
// the guard's slope moves at least this fast (°C/h) their way: the sun's rise read as a reading-only step there and held
// COOL 60 to 75 minutes in sunny rooms (F2)
const GUARD_FAST_SLOPE = 1
// Within this long of a run, an estimate arms the opposite mode only once the room is more than AFTER_RUN_PAST °C past
// the center that way: the room still carries the run's heat (or cold), and in morning sun after a HEAT run (MG) a room
// left resting peaked 1.04-1.43 °C past the target, where COOL armed at 0.8-1.2 °C started for nothing. Not after a run
// that began with the room already at or past the target that way (a reading dip started HEAT in a warming room: item
// 75's rampDips: 17 of 50 pods waited 0.5-2.0 h more for COOL, the median over its bound); see afterRunHolds
const AFTER_RUN_MILLISECONDS = 3 * HOUR
const AFTER_RUN_PAST = 1.2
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
 * @typedef {import('./baseTemperature.js').TauFit} TauFit
 *
 * @typedef {Object} ClimateReactState  what Climate React sets the AC to when the room crosses a threshold
 * @property {boolean}      on
 * @property {null|string}  mode
 *
 * @typedef {Object} ClimateReactSetup  the Climate React setup Sensibo holds (rev 15 item 54b), enabled or not
 * @property {boolean}                  enabled
 * @property {null|number}              low        °C
 * @property {null|number}              high       °C
 * @property {null|ClimateReactState}   lowState   below low; null: nothing (the start side of a stop-only setup)
 * @property {null|ClimateReactState}   highState  above high
 * @property {null|Direction}           direction  the mode of its on state; for a stop-only setup, the direction of the
 *   plugin's last write it matches
 *
 * @typedef {Object} Reported  what Sensibo reports for this pod
 * @property {boolean}                 on
 * @property {null|string}             mode          'COOL', 'HEAT', 'FAN', ...
 * @property {null|ClimateReactSetup}  climateReact  the setup Sensibo holds, with its real thresholds (null: none, or
 *   one the caller cannot read); see climateReactMatches
 * @property {boolean}                 climateReactEnabled  Climate React is enabled in Sensibo, whatever its setup
 * @property {null|number}             changedAt     when Sensibo's AC on/mode last changed (epoch ms, Sensibo's
 *   lastStateChange), null if unknown
 *
 * @typedef {Object} OtherPod  another pod on the same account (outdoor unit); a start queued earlier in this pass
 *   counts as on
 * @property {boolean}                 on
 * @property {null|string}             mode
 * @property {null|ClimateReactSetup}  climateReact
 * @property {null|Direction}          armed  the direction AUTO armed it in (ARMED, stop-only included), when it was
 *   stepped earlier in this pass; null otherwise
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
 * @property {boolean}           stopOnlyRejected  since the last step, Sensibo rejected a stop-only Climate React write
 *   (a null start state; not a 429 or a timeout)
 *
 * @typedef {Object} Settings
 * @property {{usesFahrenheit: boolean, overshoot: number, restartDrift: number, offset: number}} thresholds
 *   as for climateReactThresholds
 * @property {boolean}  shortTermRun       rule 7 (alpha.19)
 * @property {boolean}  sharedOutdoorUnit  the group rule (rev 15 item 49): no arming from an estimate against the
 *   direction another pod is armed in, and no short-term run while another pod works the other way; false in alpha.18
 *   until Jonathan decides
 * @property {{off: boolean, start: boolean}}  armForces  which force-sends are sent; the others only log "would
 *   force". alpha.18 arms off for lost stops (rev 19 item 77, Jonathan's decision A.1) and keeps start log-only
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
 * @typedef {Object} OffStretch  the current AC-off stretch past settling, as 15 minute means
 * @property {number}                           since   its offSince
 * @property {null|{start: number, sum: number, count: number}}  bucket  the 15 minutes being summed
 * @property {null|number}                      low     the lowest finished mean over the whole stretch
 * @property {null|number}                      high    the highest
 * @property {null|number}                      highAtLow  the highest mean before the lowest one was set (null: the
 *   lowest was the first mean); rev 18 item 72
 * @property {null|number}                      lowAtHigh  the lowest mean before the highest one was set
 * @property {null|number}                      preRunLevel  the room before the run that began this stretch: the last
 *   mean of the stretch before it (rev 18 item 71)
 * @property {{time: number, value: number}[]}  means   the last 12 finished means (time: the bucket's first sample)
 * @property {{time: number, value: number}[]}  tauMeans  the last 48 finished means, for fitTau (rev 20 item 86)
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
 * @property {{COOL: null|number, HEAT: null|number}}    lastRan        the last step Sensibo reported the AC running in
 *   that mode (the plugin's start or Climate React's)
 * @property {null|OffStretch}                  offStretch
 * @property {null|number}                      waitSince       ARMED first waited for Climate React to be reported
 * @property {null|number}                      waitWarnedAt    the last warning that a start went ahead without it
 * @property {null|{since: number, matched: boolean}}  stopOnly  ARMED first wanted the stop-only Climate React of
 *   this gap, and whether Sensibo has reported it matching since
 * @property {boolean}                          stopOnlyRejected  Sensibo rejected a stop-only Climate React write (a
 *   null start state) once since plugin start: later gaps disable Climate React at once (rev 17 item 69; cleared at
 *   plugin start, rev 18 item 74)
 * @property {null|number}                      disableSince    a Climate React disable retried every refresh first
 *   found Sensibo still reporting Climate React enabled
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
 * @property {null|number}                      unseenRunEnd    a run no refresh saw (it ran during a gap in the
 *   refreshes: an outage, a settle window, a restart) ended then, by Sensibo's report; the AC-off stretch from it starts
 *   with that run's tail
 * @property {null|number}                      resumedAt       resumeAfterOutage last resumed AUTO after the pod was
 *   offline
 * @property {Sample[]}                         segment         the current AC-off stretch past settling, last 30 min
 * @property {null|number}                      segmentStart
 * @property {BaseEstimate[]}                   estimates
 * @property {TauFit[]}                         tauFits  the room's time constant fits, one per AC-off stretch (rev 20
 *   item 86; see roomTau)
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
 *   missed IR command); only when settings.armForces arms that side
 * @property {boolean}  climateReactEveryRefresh  a Climate React disable Sensibo has not taken yet is sent again on every
 *   refresh, not every 3 minutes (REST, and the Active off latch: a stale setup would start the AC)
 *
 * @typedef {{type: string, reason?: string, from?: string, to?: null|string, base?: number, sigma?: number}} PolicyEvent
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
		lastRan: {
			COOL: null,
			HEAT: null
		},
		offStretch: null,
		waitSince: null,
		waitWarnedAt: null,
		stopOnly: null,
		stopOnlyRejected: false,
		disableSince: null,
		lastUserTransition: null,
		license: null,
		lastActive: null,
		offLatch: false,
		activeOffAt: null,
		lastStep: null,
		readings: [],
		offSince: null,
		unseenRunEnd: null,
		resumedAt: null,
		segment: [],
		segmentStart: null,
		estimates: [],
		tauFits: [],
		acRun: null,
		lastStop: null,
		lastForcedOff: null
	}
}

/**
 * The memory to persist: the estimates that can no longer count are left out, so a save stays a few kilobytes instead
 * of a day of estimates. Only fresh estimates feed a decision (see currentEstimate), and an estimate that is no longer
 * fresh never becomes fresh again (its age less its pause only grows), so dropping it changes no decision.
 * @param   {Memory}  memory
 * @param   {number}  now
 * @returns {Memory}  a shallow copy; memory itself is not changed
 */
export function persistedMemory(memory, now) {
	return {
		...memory,
		estimates: memory.estimates.filter(estimate => {
			return isFresh(estimate, now)
		})
	}
}

/**
 * Memory as persisted, made safe to step: anything missing or invalid is reset (timers to expired), and memory from
 * before this version starts from the stored direction. With no usable memory, the mode the AC last ran in is seeded
 * just over 12 hours ago (rev 16 item 55e, rev 17 item 66): state.lastMode when present, else the stored direction. The
 * other mode then needs the room's evidence, as after a run.
 * @param   {unknown}      stored
 * @param   {null|string}  legacyDirection  state.direction of alpha.17
 * @param   {null|string}  lastMode         state.lastMode (see lastMode), written next to state.direction
 * @param   {number}       now
 * @returns {Memory}
 */
export function migrateMemory(stored, legacyDirection, lastMode, now) {
	const fresh = initialMemory(legacyDirection)
	/** @type {any} */
	const saved = stored
	const seedMode = isDirection(lastMode) ? lastMode : isDirection(legacyDirection) ? legacyDirection : null

	if (!saved || typeof saved !== 'object' || saved.version !== 1 || !PHASES.includes(saved.phase)) {
		if (seedMode !== null && timer(now) !== null) {
			fresh.lastRan[seedMode] = now - SEED_LAST_RAN_MILLISECONDS
		}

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
	const age = lastStep !== null && lastStep <= now ? now - lastStep : Infinity
	// Saved too long ago: the latch is dropped (the AC run's timing restarts at the first step, see track)
	const recent = age <= STEP_GAP_MILLISECONDS
	const pending = saved.pending
	const stretch = saved.offStretch
	const bucket = stretch?.bucket
	// timer() doubles as "a finite number" here
	const offStretch = stretch && timer(stretch.since) !== null
		? {
				since: stretch.since,
				bucket: bucket && timer(bucket.start) !== null && timer(bucket.sum) !== null && Number.isInteger(bucket.count)
					? {
							start: bucket.start,
							sum: bucket.sum,
							count: bucket.count
						}
					: null,
				low: timer(stretch.low),
				high: timer(stretch.high),
				// Rev 18 item 72: a stretch saved before these were kept takes its own far end (the safe side: no move counts
				// until the room passes it)
				highAtLow: stretch.highAtLow === undefined ? timer(stretch.high) : timer(stretch.highAtLow),
				lowAtHigh: stretch.lowAtHigh === undefined ? timer(stretch.low) : timer(stretch.lowAtHigh),
				preRunLevel: timer(stretch.preRunLevel),
				means: list(stretch.means).filter(mean => {
					return timer(mean?.time) !== null && timer(mean?.value) !== null
				}).slice(-OFF_MEANS_KEPT).map(mean => {
					return {
						time: mean.time,
						value: mean.value
					}
				}),
				tauMeans: list(stretch.tauMeans).filter(mean => {
					return timer(mean?.time) !== null && timer(mean?.value) !== null
				}).slice(-TAU_MEANS_KEPT).map(mean => {
					return {
						time: mean.time,
						value: mean.value
					}
				})
			}
		: null
	const lastRan = pair(saved.lastRan)

	// Rev 17 item 66b: memory that lost its last-ran mode takes state.lastMode's
	if (lastRan.COOL === null && lastRan.HEAT === null && isDirection(lastMode) && timer(now) !== null) {
		lastRan[lastMode] = now - SEED_LAST_RAN_MILLISECONDS
	}

	return {
		...fresh,
		phase,
		direction: phase === 'REST' || phase === 'UNDECIDED' ? null : direction,
		heldUntil: timer(saved.heldUntil),
		run: phase === 'RUN' ? run : null,
		// Rev 16 item 56: saved less than 15 minutes ago, the sustain clock is kept (the first step pauses it for the gap)
		pending: age < SUSTAIN_RESET_MILLISECONDS && pending && ['HEAT', 'COOL', 'REST', 'UNSURE'].includes(pending.decision) && timer(pending.since) !== null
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
		lastRan,
		offStretch,
		// Rev 17 item 67: the wait, stop-only and disable clocks of a save older than 5 minutes are dropped (like the latch)
		waitSince: recent ? timer(saved.waitSince) : null,
		waitWarnedAt: timer(saved.waitWarnedAt),
		stopOnly: recent && saved.stopOnly && timer(saved.stopOnly.since) !== null
			? {
					since: saved.stopOnly.since,
					matched: !!saved.stopOnly.matched
				}
			: null,
		// Rev 18 item 74: a rejection is forgotten at plugin start (Sensibo may start accepting a null start state)
		stopOnlyRejected: false,
		disableSince: recent ? timer(saved.disableSince) : null,
		lastUserTransition: timer(saved.lastUserTransition),
		license: saved.license && isDirection(saved.license.mode) && timer(saved.license.since) !== null ? saved.license : null,
		lastActive: typeof saved.lastActive === 'boolean' ? saved.lastActive : null,
		// Rev 15 item 51: a latch saved too long ago is dropped (rev 13 item 41c)
		offLatch: recent && !!saved.offLatch,
		activeOffAt: timer(saved.activeOffAt),
		lastStep,
		readings: list(saved.readings),
		offSince: timer(saved.offSince),
		unseenRunEnd: timer(saved.unseenRunEnd),
		resumedAt: timer(saved.resumedAt),
		segment: list(saved.segment),
		segmentStart: timer(saved.segmentStart),
		estimates: list(saved.estimates),
		tauFits: list(saved.tauFits).filter(fit => {
			return [fit?.tau, fit?.width, fit?.time, fit?.since].every(value => {
				return timer(value) !== null
			}) && fit.tau > 0 && fit.width > 0
		}).slice(-FITS_KEPT),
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
 * What a wanted (enabled) Climate React setup sets the AC to on each side: heating starts low and stops high, cooling
 * the other way round; a stop-only setup does nothing on its start side
 * @param   {WantedClimateReact}  wanted
 * @returns {{lowState: null|ClimateReactState, highState: null|ClimateReactState}}
 */
export function climateReactStates(wanted) {
	const d = wanted.direction
	const startState = wanted.stopOnly
		? null
		: {
				on: true,
				mode: d
			}
	const stopState = {
		on: false,
		mode: d
	}

	return {
		lowState: d === 'HEAT' ? startState : stopState,
		highState: d === 'HEAT' ? stopState : startState
	}
}

/**
 * Whether the setup Sensibo holds is the wanted one (rev 15 item 54b): a wanted disable matches anything disabled; an
 * enabled one needs the same direction, the thresholds within 0.05 °C (0.3 °C on Fahrenheit ACs, for rounding) and
 * the same states. Anything enabled that does not match is foreign.
 * @param   {null|ClimateReactSetup}  reported
 * @param   {WantedClimateReact}      wanted
 * @param   {boolean}                 usesFahrenheit
 * @returns {boolean}
 */
export function climateReactMatches(reported, wanted, usesFahrenheit) {
	if (!wanted.enabled) {
		return !reported?.enabled
	}

	if (!reported?.enabled || reported.direction !== wanted.direction) {
		return false
	}

	const tolerance = (usesFahrenheit ? MATCH_FAHRENHEIT : MATCH_CELSIUS) + 1e-9
	/**
	 * @param   {null|number}  value
	 * @param   {null|number}  expected
	 * @returns {boolean}
	 */
	const close = (value, expected) => {
		return Number.isFinite(value) && Number.isFinite(expected) && Math.abs(value - expected) <= tolerance
	}
	/**
	 * @param   {null|ClimateReactState}  state
	 * @param   {null|ClimateReactState}  expected
	 * @returns {boolean}
	 */
	const same = (state, expected) => {
		return !state || !expected ? !state && !expected : state.on === expected.on && (!state.on || state.mode === expected.mode)
	}
	const states = climateReactStates(wanted)

	return close(reported.low, wanted.low) && close(reported.high, wanted.high)
		&& same(reported.lowState, states.lowState) && same(reported.highState, states.highState)
}

/**
 * Whether a setup Sensibo reports is armed for `direction`: enabled, and starting the AC in it on one side
 * @param   {null|ClimateReactSetup}  setup
 * @param   {Direction}               direction
 * @returns {boolean}
 */
function armedFor(setup, direction) {
	return !!setup?.enabled && [setup.lowState, setup.highState].some(state => {
		return state?.on && state.mode === direction
	})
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
 * Where the current AC-off stretch settles by its whole settling curve (rev 20 item 86): once the room's time constant
 * is learned, projectBase over the stretch's 15 minute means, when the stretch is shaped like the room settling and
 * the last 30 minutes' trend read with the same time constant agrees with it (within two sigma of both). A sun or
 * cooking pulse bends the trend away first: the stretch then counts as disturbed and gives nothing. Used only as
 * opposite-mode evidence (oppositeAllowed): as the estimate to decide on, it made F2's sun peaks worse (a pulse shows in
 * the 30 minute trend before the gate trips), and the 30 minute trend keeps the default time constant (a learned one of
 * 6 hours or more multiplies its slope noise past what it can carry).
 * @param   {Memory}  memory
 * @returns {null|BaseEstimate}
 */
function settledEstimate(memory) {
	const tau = roomTau(memory.tauFits)
	const stretch = memory.offStretch

	if (!tau.learned || !stretch || memory.offSince === null || stretch.since !== memory.offSince) {
		return null
	}

	const projected = projectBase(stretch.tauMeans ?? [], tau)
	const trend = estimateBase(memory.segment, tau)

	if (!projected || !trend || Math.abs(trend.base - projected.base) > 2 * Math.hypot(trend.sigma, projected.sigma)) {
		return null
	}

	return {
		...trend,
		...projected,
		source: 'projection'
	}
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
	const live = memory.segment.length && !pushedByRun(memory, now) ? estimateBase(memory.segment, DEFAULT_TAU) : null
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
 * The target is a floor in a HEAT season and a ceiling in a COOL one: an estimate and the room both on the uncomfortable
 * side by more than the restart drift need the season's mode, even inside the band (the room too: a room still coming
 * back from a run, or an estimate read off a cooling curve after a target change, would otherwise arm the wrong mode)
 * @param   {BaseEstimate}    estimate
 * @param   {Context}         ctx
 * @param   {null|Direction}  season
 * @param   {Observation}     observation
 * @param   {Settings}        settings
 * @returns {Decision}
 */
function decisionOf(estimate, ctx, season, observation, settings) {
	const decision = decide(estimate, ctx.center, ctx.band)

	if (decision === 'HEAT' || decision === 'COOL') {
		return decision
	}

	if (season && sideOf(estimate, ctx) === season) {
		const drift = Math.abs(climateReactThresholds(season, observation.target, settings.thresholds).start - ctx.center)
		const room = season === 'HEAT' ? ctx.center - observation.room : observation.room - ctx.center

		if (Math.abs(estimate.base - ctx.center) > drift && room > drift) {
			return season
		}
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
		const estimate = estimateBase(memory.segment, DEFAULT_TAU)

		if (estimate) {
			addEstimate(memory, estimate, events)
		}
	}

	memory.segment = []
	memory.segmentStart = null
}

/**
 * A run in `mode` ended at `end`: the gap it opens is an hour, or 15 minutes for a run against the armed direction
 * shorter than 10 minutes (rev 15 item 52: a short run in the armed direction keeps the hour)
 * @param   {Memory}       memory
 * @param   {Direction}    mode
 * @param   {number}       end
 * @param   {null|number}  started  null when unknown (the full gap)
 */
function stampRunEnd(memory, mode, end, started) {
	const against = memory.direction !== null && mode === opposite(memory.direction)

	memory.lastRunEnd[mode] = end
	memory.runGap[mode] = against && started !== null && end - started < SHORT_RUN_MILLISECONDS ? SHORT_GAP_MILLISECONDS : GAP_MILLISECONDS
}

/**
 * The room when a run in `mode` stopped: the run-ward extreme (HEAT: highest, COOL: lowest) of the last
 * STOP_READINGS_MILLISECONDS of readings, not one reading, whose 0.1 °C jitter would let a room back from a dip read as
 * at its extreme of the stretch (rev 17 item 64)
 * @param   {Memory}     memory
 * @param   {Direction}  mode
 * @param   {number}     room  the reading at the stop, when no reading is that recent
 * @param   {number}     now
 * @returns {number}
 */
function stopTemperature(memory, mode, room, now) {
	const latest = memory.readings[memory.readings.length - 1]
	// Readings arrive late: the window ends at the latest one, not at now
	const values = memory.readings.filter(reading => {
		return reading.time <= now && reading.time >= latest.time - STOP_READINGS_MILLISECONDS
	}).map(reading => {
		return reading.value
	})

	if (!values.length) {
		return room
	}

	return mode === 'HEAT' ? Math.max(...values) : Math.min(...values)
}

/**
 * Where a finished AC-off stretch left the room (rev 18 item 71): its last 15 minute mean, else the mean of its partial
 * bucket, else the level it carried from before its own run; null for none
 * @param   {null|OffStretch}  stretch
 * @returns {null|number}
 */
function levelOf(stretch) {
	if (!stretch) {
		return null
	}

	const last = stretch.means?.[stretch.means.length - 1]

	if (last) {
		return last.value
	}

	if (stretch.bucket?.count) {
		return stretch.bucket.sum / stretch.bucket.count
	}

	return stretch.preRunLevel ?? null
}

/**
 * Fit the room's time constant on the stretch so far (rev 20 item 86); a stretch's fit replaces its earlier one, so a
 * long stretch counts once, with all its means
 * @param   {Memory}      memory
 * @param   {OffStretch}  stretch
 */
function learnTau(memory, stretch) {
	const fit = fitTau(stretch.tauMeans ?? [], stretch.since)

	if (!fit) {
		return
	}

	memory.tauFits = [...memory.tauFits.filter(kept => {
		return kept.since !== fit.since
	}), fit].slice(-FITS_KEPT)
}

/**
 * Add an AC-off sample past settling to the stretch's 15 minute means
 * @param   {OffStretch}  stretch
 * @param   {Sample}      sample
 * @returns {boolean}  a mean finished
 */
function feedStretch(stretch, sample) {
	const bucket = stretch.bucket
	let finished = false

	if (bucket && sample.time - bucket.start >= OFF_BUCKET_MILLISECONDS) {
		const mean = bucket.sum / bucket.count

		// Rev 18 item 72: the level before the stretch's closest point, kept when a new low or high is set
		if (stretch.low === null || mean < stretch.low) {
			stretch.highAtLow = stretch.high
		}

		if (stretch.high === null || mean > stretch.high) {
			stretch.lowAtHigh = stretch.low
		}

		stretch.low = Math.min(stretch.low ?? mean, mean)
		stretch.high = Math.max(stretch.high ?? mean, mean)
		stretch.means = [...stretch.means ?? [], {
			time: bucket.start,
			value: mean
		}].slice(-OFF_MEANS_KEPT)
		stretch.tauMeans = [...stretch.tauMeans ?? [], {
			time: bucket.start,
			value: mean
		}].slice(-TAU_MEANS_KEPT)
		finished = true
		stretch.bucket = null
	}

	stretch.bucket ??= {
		start: sample.time,
		sum: 0,
		count: 0
	}
	stretch.bucket.sum += sample.value
	stretch.bucket.count++

	return finished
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

		memory.lastRan[mode] = Math.max(memory.lastRan[mode] ?? changedAt, changedAt)

		// Rev 16 item 60: a run no refresh saw ends the AC-off stretch from before it; the new one starts at Sensibo's
		// stop, so the 10 minute settle applies to the readings after it
		if (!seen && (memory.offSince === null || memory.offSince < changedAt)) {
			closeSegment(memory, events)
			memory.offSince = changedAt
			memory.unseenRunEnd = changedAt
		}

		if (seen) {
			// Rev 18 item 73: the run-ward extreme like any stop, and the AC-off stretch starts at the same stop, so the stop
			// stays the stretch's first value (oppositeAllowed)
			memory.lastStop = {
				mode,
				time: changedAt,
				temperature: stopTemperature(memory, mode, room ?? acRun.startTemperature, now)
			}
			memory.acRun = null

			if (memory.offSince === null || memory.offSince < changedAt) {
				closeSegment(memory, events)
				memory.offSince = changedAt
			}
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
			temperature: stopTemperature(memory, ended.mode, room ?? ended.startTemperature, now)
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

	if (running) {
		memory.lastRan[running] = now
	}

	const latest = memory.estimates[memory.estimates.length - 1]
	// A starved AC (the outdoor unit works the other way) does not move the room, and does not pause the estimate
	const pushing = running && moving(recentSlope(memory, MISSED_STOP_SLOPE_MILLISECONDS, now), running === 'HEAT' ? 'up' : 'down')

	if (latest && running && pushing && running === sideOf(latest, ctx) && memory.lastStep !== null) {
		latest.paused = Math.min((latest.paused ?? 0) + Math.max(now - memory.lastStep, 0), MAX_PAUSE_MILLISECONDS)
	}

	if (reported.on) {
		// The finished stretch is kept while the AC runs: the next one reads the level before its run from it
		closeSegment(memory, events)
		memory.offSince = null

		return
	}

	memory.offSince ??= now

	if (memory.offStretch?.since !== memory.offSince) {
		memory.offStretch = {
			since: memory.offSince,
			bucket: null,
			low: null,
			high: null,
			highAtLow: null,
			lowAtHigh: null,
			preRunLevel: levelOf(memory.offStretch),
			means: [],
			tauMeans: []
		}
	}

	if (!newReading || observation.readingTime < memory.offSince + SETTLE_MILLISECONDS) {
		return
	}

	const sample = {
		time: observation.readingTime,
		value: observation.room
	}

	if (feedStretch(memory.offStretch, sample)) {
		learnTau(memory, memory.offStretch)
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
		const estimate = estimateBase(memory.segment, DEFAULT_TAU)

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
 * The room guard's slope, °C/h (rev 15 item 47): AC-off readings from the last 30 minutes, starting 10 minutes after
 * the AC stopped, at least 8 of them spanning at least 12 minutes, shrunk toward zero by 3.5 standard errors of 0.1 °C
 * readings; null with too few
 * @param   {Memory}  memory
 * @param   {number}  now
 * @returns {null|number}
 */
function guardSlope(memory, now) {
	const readings = memory.readings.filter(reading => {
		return !reading.on && reading.time >= now - GUARD_WINDOW_MILLISECONDS && reading.time >= memory.offSince + GUARD_SETTLE_MILLISECONDS
	})
	const span = readings.length ? readings[readings.length - 1].time - readings[0].time : 0

	if (readings.length < GUARD_MIN_READINGS || span < GUARD_MIN_SPAN_MILLISECONDS) {
		return null
	}

	const slope = slopeOf(readings)
	const shrink = GUARD_SHRINK / (span / HOUR * Math.sqrt(readings.length))

	return Math.sign(slope) * Math.max(0, Math.abs(slope) - shrink)
}

/**
 * Room guard (rule 6): the room past center -/+ reach on a side, the AC off, and moving further that way (guardSlope).
 * The reach is band + 1 unit, and in ARMED(d) at least 1 unit past where d's cycle stops. For an hour after a run the
 * guard stays quiet while the room keeps moving the way that run pushed it (the AC coasting, or a stop that never
 * reached it).
 * @param   {Memory}          memory
 * @param   {Observation}     observation
 * @param   {Settings}        settings
 * @param   {Context}         ctx
 * @param   {null|Direction}  d  the ARMED direction, null in REST
 * @param   {number}          now
 * @returns {null|Direction}  the direction the room asks for
 */
function roomGuard(memory, observation, settings, ctx, d, now) {
	if (observation.reported.on || memory.offSince === null) {
		return null
	}

	const slope = guardSlope(memory, now)

	if (slope === null) {
		return null
	}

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
 * The mode the AC last ran in (the later one when both did), however long ago (rev 16 item 55a): it stays remembered
 * until the other mode runs
 * @param   {Memory}  memory
 * @param   {number}  now
 * @returns {null|Direction}
 */
function recentMode(memory, now) {
	/** @type {null|Direction} */
	let latest = null

	for (const mode of /** @type {Direction[]} */ (['COOL', 'HEAT'])) {
		const ran = memory.lastRan[mode]

		if (ran !== null && ran <= now && (latest === null || ran > memory.lastRan[latest])) {
			latest = mode
		}
	}

	return latest
}

/**
 * The season a pod is in, for the comfort side of the target: the mode its AC last ran in, else the one mode the other
 * pods are armed in or running, else null
 * @param   {Memory}       memory
 * @param   {Observation}  observation
 * @param   {number}       now
 * @returns {null|Direction}
 */
function seasonOf(memory, observation, now) {
	const own = recentMode(memory, now)

	if (own) {
		return own
	}

	let heat = 0
	let cool = 0

	for (const pod of observation.otherPods) {
		const mode = pod.on && isDirection(pod.mode) ? pod.mode : pod.armed

		heat += mode === 'HEAT' ? 1 : 0
		cool += mode === 'COOL' ? 1 : 0
	}

	return heat > cool ? 'HEAT' : cool > heat ? 'COOL' : null
}

/**
 * What state.lastMode holds next to state.direction (rev 17 item 66b): the mode the AC last ran in, the later one when
 * both did. It survives a loss of memory (migrateMemory seeds from it); step reports a change with a 'lastMode' event.
 * @param   {Memory}  memory
 * @returns {null|Direction}
 */
export function lastMode(memory) {
	return recentMode(memory, Infinity)
}

/**
 * Whether the mode the AC last ran in ran within the last 12 hours
 * @param   {Memory}     memory
 * @param   {Direction}  mode  recentMode
 * @param   {number}     now
 * @returns {boolean}
 */
function ranWithinMemory(memory, mode, now) {
	return now - memory.lastRan[mode] <= OPPOSITE_MEMORY_MILLISECONDS
}

/**
 * Whether an estimate waits to arm `side` after a run against it: within AFTER_RUN_MILLISECONDS of a run in
 * opposite(side) the room must be more than AFTER_RUN_PAST °C past the center that way, unless the room was already at
 * or past the center that way before that run (the current stretch's preRunLevel): such a run started inside a reading
 * dip (or bump) rather than bringing the room back, and left little of its heat (or cold) behind
 * @param   {Memory}       memory
 * @param   {Observation}  observation
 * @param   {Context}      ctx
 * @param   {Direction}    side
 * @param   {number}       now
 * @returns {boolean}
 */
function afterRunHolds(memory, observation, ctx, side, now) {
	const m = recentMode(memory, now)

	if (m !== opposite(side) || now - memory.lastRan[m] > AFTER_RUN_MILLISECONDS) {
		return false
	}

	const toward = side === 'COOL' ? 1 : -1
	const before = memory.offStretch?.preRunLevel ?? null

	if (before !== null && toward * (before - ctx.center) >= -1e-9) {
		return false
	}

	return toward * (observation.room - ctx.center) <= AFTER_RUN_PAST + 1e-9
}

/**
 * Opposite-mode memory (rev 15 item 46, rev 16 item 55b): after a run in m, an estimate or the room guard may arm
 * opposite(m) only while the room has moved at least 0.2 °C further from the target on that side over the current
 * AC-off stretch (its 10 minute mean against the closest 15 minute mean of the stretch), or it is flat. Within 12 hours
 * of the run, flat is 2 hours of AC off with the room within 0.2 °C over the whole stretch (its 15 minute means and the
 * current mean). The whole stretch, not the last 2 hours: a 40 h room still falling 0.1 °C/h reads as flat over 2 hours
 * (125 of 1500 pods started the wrong mode in the target change scenarios that way, 2 of 1500 with the whole stretch).
 * After 12 hours, flat is the least squares slope of the last 2 hours of 15 minute means (the last 8, all from the last
 * 2.5 hours, the AC off at least 2 hours) within 0.05 °C/h, the room within 0.15 °C of the last mean, and the 8 means
 * within 0.25 °C of each other (rev 17 item 65). Moved counts only with the room at least 0.2 °C past the level before
 * the stretch's closest point and past the level before the run that began it, and past the room at that stop (rev 18
 * items 71 and 72: a room coming back from a dip has moved off the dip's low, not further from the target). After a
 * step of more than 0.5 °C toward the side among the stop, the means and the room now, out of a level or receding room
 * (rev 19 item 76, one-interval steps included) and not a rebound (a stretch that began inside a reading-only bump or
 * dip), moved counts only from the means after it. Rev 20 item 86: once the room's time constant is learned, a room
 * coming back from that side whose undisturbed stretch settles past the center by the band and two sigma counts too.
 * @param   {Memory}     memory
 * @param   {Context}    ctx
 * @param   {Direction}  side  the direction about to be armed
 * @param   {number}     now
 * @returns {boolean}
 */
function oppositeAllowed(memory, ctx, side, now) {
	const m = recentMode(memory, now)
	const stretch = memory.offStretch

	if (m === null || side !== opposite(m)) {
		return true
	}

	if (!stretch || memory.offSince === null) {
		return false
	}

	const recent = memory.readings.filter(reading => {
		return !reading.on && reading.time >= now - OFF_CURRENT_MILLISECONDS && reading.time >= memory.offSince + SETTLE_MILLISECONDS
	})

	if (recent.length < 3) {
		return false
	}

	const current = recent.reduce((sum, reading) => {
		return sum + reading.value
	}, 0) / recent.length
	// The stretch's closest point to the target on that side (a mean on the other side counts as the target itself)
	const closest = side === 'COOL' ? stretch.low : stretch.high
	const moved = closest === null
		? -Infinity
		: side === 'COOL' ? current - Math.max(closest, ctx.center) : Math.min(closest, ctx.center) - current
	// +1 toward the side being armed
	const toward = side === 'COOL' ? 1 : -1
	const stop = memory.lastStop
	const stopBegan = !!stop && stop.mode === m && Math.abs(stop.time - memory.offSince) <= STOP_BEGAN_STRETCH_MILLISECONDS
	const lately = (stretch.means ?? []).map(mean => {
		return mean.value
	})
	// Rev 18 item 71: a step toward the side among the stop that began the stretch (while the means still reach back to
	// it), the 15 minute means and the room now is a reading-only disturbance the stretch began in, not a move
	const sequence = [...stopBegan && lately.length < OFF_MEANS_KEPT ? [stop.temperature] : [], ...lately, current]
	/**
	 * @param   {number}  index
	 * @returns {number}  the step into sequence[index], toward the side
	 */
	const stepTo = index => {
		return toward * (sequence[index] - sequence[index - 1])
	}
	const jumpAt = sequence.findLastIndex((value, index) => {
		// Over one interval, or two whose halves both go that way (a step split between two means)
		const span = [1, 2].find(s => {
			return index - s >= 0 && toward * (value - sequence[index - s]) > DISTURBANCE_STEP + 1e-9
				&& (s === 1 || (stepTo(index) > DISTURBANCE_STEP / 4 && stepTo(index - 1) > DISTURBANCE_STEP / 4))
		})

		if (span === undefined) {
			return false
		}

		// Out of a level or receding room (a room already moving that way is a fast room, not a step); at the start of the
		// sequence only after a stop (a disturbed run's stretch always has one)
		const begin = index - span
		// Rev 19 item 76: one-interval steps too (a room already rising 2 °C/h in the sun read as a step, peaks p90 4.2 °C)
		const level = begin === 0 ? stopBegan && lately.length < OFF_MEANS_KEPT : stepTo(begin) < DISTURBANCE_TREND - 1e-9

		return level && !sequence.slice(1, index - 1).some(earlier => {
			return toward * (earlier - value) >= -REBOUND_WITHIN - 1e-9
		})
	})
	// After such a step the room counts as moved only from the means after it (a room the disturbed run pushed returns
	// toward its base, the armed side; a room whose base really moved keeps going)
	const after = sequence.slice(jumpAt + 1, -1)
	const jumped = jumpAt > 0 && !(after.length >= DISTURBANCE_AFTER_MEANS
		&& toward * (current - (toward > 0 ? Math.min(...after) : Math.max(...after))) >= OPPOSITE_MOVED - 1e-9)
	// Rev 18 items 71 and 72: the room also at least 0.2 °C past the level before the stretch's closest point (a room
	// coming back from a dip has not moved) and past the level before the run that began the stretch, and past the room
	// at that stop (0.2 °C past it too cost the ramps about 0.5 hours for nothing measured)
	const references = [side === 'COOL' ? stretch.highAtLow : stretch.lowAtHigh, stretch.preRunLevel].filter(value => {
		return typeof value === 'number' && Number.isFinite(value)
	})
	const past = references.every(reference => {
		return toward * (current - reference) >= OPPOSITE_MOVED - 1e-9
	}) && (!stopBegan || toward * (current - stop.temperature) > 0)

	if (moved >= OPPOSITE_MOVED - 1e-9 && !jumped && past) {
		return true
	}

	// Rev 20 item 86: once the room's time constant is learned, the stretch's own undisturbed settling curve is evidence
	// when the room is coming back from that side toward a base still past the center by the band and two sigma (the
	// last run's push wearing off, F5). A room rising toward a base on that side is left to the rules below: a sun pulse
	// looks like that, and its base lasts only as long as the sun (MG)
	const projected = jumped ? null : settledEstimate(memory)

	if (projected && toward * (current - projected.base) >= 0 && toward * (projected.base - ctx.center) > ctx.band + PROJECTION_SIGMAS * projected.sigma) {
		return true
	}

	if (now - memory.offSince < OPPOSITE_FLAT_MILLISECONDS) {
		return false
	}

	if (ranWithinMemory(memory, m, now)) {
		// The whole stretch, at least 2 hours of it (its 15 minute means and the current mean), within 0.2 °C
		return stretch.low !== null && Math.max(stretch.high, current) - Math.min(stretch.low, current) <= OPPOSITE_FLAT + 1e-9
	}

	// The last 2 hours of 15 minute means (the last 8, all recent) level, and the room where the last of them was. Fewer
	// means span too little: 6 of them over 1.25 hours read a room rising 0.11 °C/h as 0.047 °C/h (walls 20 h).
	const means = (stretch.means ?? []).slice(-OPPOSITE_MEANS)
	const recentMeans = means.length === OPPOSITE_MEANS && means[0].time >= now - OPPOSITE_OLDEST_MILLISECONDS
		&& means[means.length - 1].time >= now - OPPOSITE_NEWEST_MILLISECONDS
	const slope = recentMeans ? slopeOf(means) : null
	const values = means.map(mean => {
		return mean.value
	})

	// Rev 17 item 65: and the 8 means within 0.25 °C of each other (a dip at the start of the window can cancel a slope)
	return slope !== null && Math.abs(slope) <= OPPOSITE_SLOPE + 1e-9
		&& Math.abs(current - means[means.length - 1].value) <= OPPOSITE_LAST_MEAN + 1e-9
		&& Math.max(...values) - Math.min(...values) <= OPPOSITE_MEANS_RANGE + 1e-9
}

/**
 * Within 12 hours of a run in m, whether a user transition (a target change, AUTO turned on) may still arm
 * opposite(m) = side (8 Dec: a wrong COOL left the Living Room 3.3 °C under a raised target, and AUTO refused HEAT): the
 * room further than the room guard's reach in REST (band + 1 unit) from the center that way, and the room's own evidence
 * that it is not coming back on its own (oppositeAllowed: moved further that way over the AC-off stretch, flat, or its
 * learned settling curve ending past the center that way). A room a target change left far past the new target while
 * it drifts back toward it (item 55, item 62) does not arm.
 * @param   {Memory}       memory
 * @param   {Observation}  observation
 * @param   {Context}      ctx
 * @param   {Direction}    side  the direction about to be armed
 * @param   {number}       now
 * @returns {boolean}
 */
function userOppositeAllowed(memory, observation, ctx, side, now) {
	// +1 toward the side being armed
	const toward = side === 'COOL' ? 1 : -1

	return toward * (observation.room - ctx.center) > ctx.band + ctx.unit + 1e-9 && oppositeAllowed(memory, ctx, side, now)
}

/**
 * The group rule (rev 15 item 49, sharedOutdoorUnit): another pod reports Climate React armed for the opposite of
 * `direction`, or AUTO armed it so earlier in this pass
 * @param   {Observation}  observation
 * @param   {Settings}     settings
 * @param   {Direction}    direction
 * @returns {boolean}
 */
function groupBlocks(observation, settings, direction) {
	return settings.sharedOutdoorUnit && observation.otherPods.some(pod => {
		return pod.armed === opposite(direction) || armedFor(pod.climateReact, opposite(direction))
	})
}

/**
 * The Climate React a RUN in r wants: only its stop side acts, and it stops at the center
 * @param   {Direction}    r
 * @param   {Observation}  observation
 * @param   {Settings}     settings
 * @param   {Context}      ctx
 * @returns {WantedClimateReact}
 */
function runClimateReact(r, observation, settings, ctx) {
	const thresholds = climateReactThresholds(r, observation.target, settings.thresholds)

	return {
		enabled: true,
		direction: r,
		stopOnly: true,
		low: r === 'COOL' ? ctx.center : thresholds.low,
		high: r === 'COOL' ? thresholds.high : ctx.center
	}
}

/**
 * The alpha.14 room rule with no direction: a room drifting with the AC off goes the way it drifts, a steady one by
 * where it sits (more than one unit from the target). The drift is not read for RESUME_HOLD_MILLISECONDS after
 * resumeAfterOutage.
 * @param   {Memory}       memory
 * @param   {Observation}  observation
 * @param   {Context}      ctx
 * @param   {number}       now
 * @returns {null|Direction}
 */
function roomRule(memory, observation, ctx, now) {
	// As alpha.14: the whole 30 minute window must fall after the settling time, and no drift is read in the first 30
	// minutes after resumeAfterOutage
	const windowStart = now - DRIFT_MILLISECONDS
	const slope = memory.offSince === null || windowStart < memory.offSince + DRIFT_SETTLE_MILLISECONDS
		|| (memory.resumedAt !== null && now < memory.resumedAt + RESUME_HOLD_MILLISECONDS)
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
	const projected = estimate.base + (observation.room - estimate.base) * Math.exp(-SHORT_TERM_HORIZON_HOURS / roomTau(memory.tauFits).hours)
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
		return (pod.on && pod.mode === d) || armedFor(pod.climateReact, d)
	})
}

/**
 * Rule 3: an open RUN ends at the center, at the cap, or aborts; any end goes to ARMED of a sustained decision, or
 * HELD(d) for an hour
 * @param   {Memory}          memory
 * @param   {Observation}     observation
 * @param   {Settings}        settings
 * @param   {Context}         ctx
 * @param   {null|Direction}  sustainedSide
 * @param   {number}          now
 * @param   {PolicyEvent[]}   events
 * @returns {null|'start'}
 */
function runRule(memory, observation, settings, ctx, sustainedSide, now, events) {
	const run = memory.run
	const r = run.direction
	const { reported } = observation
	const toward = r === 'COOL' ? -1 : 1
	const onInR = reported.on && reported.mode === r

	if (run.landedAt === null && climateReactMatches(reported.climateReact, runClimateReact(r, observation, settings, ctx), settings.thresholds.usesFahrenheit)) {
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
		/** @type {null|{phase: Phase, direction: null|Direction, reason: string, estimated: boolean}} */
		let next

		memory.lastUserTransition = now

		if (memory.run) {
			closeRun(memory, now, false)
		}

		if (decision === 'HEAT' || decision === 'COOL') {
			next = {
				phase: 'ARMED',
				direction: decision,
				reason: 'user, estimate',
				estimated: true
			}
		} else if (decision === 'REST') {
			next = {
				phase: 'REST',
				direction: null,
				reason: 'user, estimate',
				estimated: true
			}
		} else if (decision === 'UNSURE') {
			next = {
				phase: 'ARMED',
				direction: keeps ? d : lean(estimate, ctx),
				reason: 'user, estimate unsure',
				estimated: true
			}
		} else if (keeps) {
			const guard = roomGuard(memory, observation, settings, ctx, d, now)

			next = {
				phase: 'ARMED',
				direction: guard && guard !== d ? guard : d,
				reason: guard && guard !== d ? 'user, room guard' : 'user',
				estimated: false
			}
		} else {
			const rule = roomRule(memory, observation, ctx, now)

			next = rule
				? {
						phase: 'ARMED',
						direction: rule,
						reason: 'user, room rule',
						estimated: false
					}
				: null
		}

		const m = recentMode(memory, now)
		// Rev 15 item 46, rev 16 item 55c: within 12 hours of a run in m, a user transition arms opposite(m), from the
		// estimate, its lean or the room's position, only with the room far short of the target that way and not coming
		// back on its own (userOppositeAllowed, 8 Dec); after 12 hours only on the room's evidence (oppositeAllowed).
		// ARMED(m) keeps m, anything else rests.
		const against = next?.phase === 'ARMED' && m !== null && next.direction === opposite(m) && !(keeps && d === next.direction)
		const within = against && ranWithinMemory(memory, m, now)
		const allowed = against && (within ? userOppositeAllowed(memory, observation, ctx, opposite(m), now) : oppositeAllowed(memory, ctx, opposite(m), now))

		if (within && allowed) {
			events.push({
				type: 'memory',
				reason: `the AC ran in ${m} within 12 hours, but the room is far short of the target and not coming back: arming ${opposite(m)}`
			})
		}

		if (against && !allowed) {
			events.push({
				type: 'memory',
				reason: within
					? `the AC ran in ${m} within 12 hours: not arming ${opposite(m)}`
					: `the AC last ran in ${m} and the room shows no sign of needing ${opposite(m)}: not arming it`
			})
			next = keeps && d === m
				? {
						phase: 'ARMED',
						direction: m,
						reason: 'user, opposite-mode memory',
						estimated: false
					}
				: {
						phase: 'REST',
						direction: null,
						reason: 'user, opposite-mode memory',
						estimated: false
					}
		}

		// Rev 15 item 49: no arming from an estimate against the direction another pod is armed in
		if (next?.phase === 'ARMED' && next.estimated && groupBlocks(observation, settings, next.direction)) {
			events.push({
				type: 'group',
				reason: `another pod is armed in ${opposite(next.direction)}`
			})
			next = {
				phase: 'REST',
				direction: null,
				reason: 'user, group',
				estimated: false
			}
		}

		if (next) {
			setPhase(memory, next.phase, next.direction, next.reason, events)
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
		return runRule(memory, observation, settings, ctx, sustainedSide, now, events)
	}

	// 4. HELD
	if (memory.phase === 'HELD') {
		const until = memory.heldUntil

		if (until === null || now >= until || until - now > HELD_MILLISECONDS) {
			setPhase(memory, 'ARMED', sustainedSide ?? d, 'held ended', events)
		}

		return null
	}

	/**
	 * Rev 15 items 46 and 49 for rules 5, 8 and 9: whether an estimate may arm `side` now. Opposite-mode memory and the
	 * tail of a run no refresh saw leave the phase as it is; the group rule rests the pod instead.
	 * @param   {Direction}  side
	 * @param   {boolean}    remembered  apply the opposite-mode memory (rules 5 and 8)
	 * @returns {'arm'|'stay'|'rest'}
	 */
	const mayArm = (side, remembered) => {
		// An AC-off stretch that began with a run no refresh saw starts with that run's tail, which the estimate reads as
		// the room settling the run's way: no estimate arms on it for UNSEEN_RUN_MILLISECONDS after that run ended (the
		// room guard and room rule still do)
		if (memory.offSince !== null && memory.unseenRunEnd === memory.offSince && now < memory.unseenRunEnd + UNSEEN_RUN_MILLISECONDS) {
			events.push({
				type: 'memory',
				reason: `the AC-off stretch began with a run no refresh saw: not arming ${side} from the estimate`
			})

			return 'stay'
		}

		if (remembered && !oppositeAllowed(memory, ctx, side, now)) {
			events.push({
				type: 'memory',
				reason: `the AC last ran in ${opposite(side)} and the room has not moved toward ${side}: not arming ${side}`
			})

			return 'stay'
		}

		if (afterRunHolds(memory, observation, ctx, side, now)) {
			events.push({
				type: 'memory',
				reason: `the AC ran in ${opposite(side)} within 3 h and the room is at most ${AFTER_RUN_PAST} °C past the target toward ${side}: not arming ${side}`
			})

			return 'stay'
		}

		if (groupBlocks(observation, settings, side)) {
			events.push({
				type: 'group',
				reason: `another pod is armed in ${opposite(side)}`
			})

			return 'rest'
		}

		return 'arm'
	}
	/**
	 * Rev 16 item 55d for rule 6, rev 17 item 66c for rule 9's room rule: the room's position arms against the mode the
	 * AC last ran in only on the room's evidence, or while the room moves at least GUARD_FAST_SLOPE that way
	 * @param   {null|Direction}  guard
	 * @param   {string}          source  'room guard' or 'room rule', for the event
	 * @returns {boolean}
	 */
	const guardMayArm = (guard, source) => {
		if (!guard) {
			return false
		}

		const slope = guardSlope(memory, now)

		if ((slope !== null && (guard === 'COOL' ? slope : -slope) >= GUARD_FAST_SLOPE) || oppositeAllowed(memory, ctx, guard, now)) {
			return true
		}

		events.push({
			type: 'memory',
			reason: `${source}: the AC last ran in ${opposite(guard)} and the room has not moved toward ${guard}: not arming ${guard}`
		})

		return false
	}

	if (memory.phase === 'ARMED') {
		// 5. The opposite decision, or REST, sustained
		const verdict = estimate && sustained === opposite(d) ? mayArm(opposite(d), true) : null

		if (verdict === 'arm') {
			setPhase(memory, 'ARMED', opposite(d), 'sustained', events)

			return null
		}

		if (verdict === 'rest') {
			setPhase(memory, 'REST', null, 'sustained, group', events)

			return null
		}

		if (estimate && sustained === 'REST') {
			setPhase(memory, 'REST', null, 'sustained', events)

			return null
		}

		// 6. Room guard
		const guard = roomGuard(memory, observation, settings, ctx, d, now)

		if (guard && guard !== d && guardMayArm(guard, 'room guard')) {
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

		if (guardMayArm(guard, 'room guard')) {
			setPhase(memory, 'ARMED', guard, 'room guard', events)

			return null
		}

		// 8. HEAT or COOL sustained
		if (sustainedSide && mayArm(sustainedSide, true) === 'arm') {
			setPhase(memory, 'ARMED', sustainedSide, 'sustained', events)
		}

		return null
	}

	// 9. UNDECIDED
	const side = decision === 'HEAT' || decision === 'COOL' ? decision : decision === 'UNSURE' ? lean(estimate, ctx) : null

	// Rev 17 item 66c: rule 9 honors the opposite-mode memory too (a pod that lost its memory in REST comes back here)
	if (side) {
		const verdict = mayArm(side, true)

		if (verdict === 'arm') {
			setPhase(memory, 'ARMED', side, decision === 'UNSURE' ? 'estimate unsure' : 'estimate', events)
		} else if (verdict === 'rest') {
			setPhase(memory, 'REST', null, 'estimate, group', events)
		}
	} else if (decision === 'REST') {
		setPhase(memory, 'REST', null, 'estimate', events)
	} else {
		const rule = roomRule(memory, observation, ctx, now)

		if (rule && guardMayArm(rule, 'room rule')) {
			setPhase(memory, 'ARMED', rule, 'room rule', events)
		}
	}

	return null
}

/**
 * Missed stop (force-sent when armed, rev 19 item 77): Sensibo reports the AC off, the stop was 10 to 45 minutes ago,
 * the room has moved at least 0.5 °C past where it was at the stop in the run's direction, and its 10 minute slope on
 * readings after the stop still points that way by more than 1 °C/h. No estimate is involved, so cooking or sun can trip it;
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
 * A missed IR command was detected: sent when settings.armForces arms that side, otherwise only logged
 * @param   {Wanted}          wanted
 * @param   {'off'|'start'}   force
 * @param   {Settings}        settings
 * @param   {PolicyEvent[]}   events
 */
function detected(wanted, force, settings, events) {
	const armed = settings.armForces[force]

	if (armed) {
		wanted.force = force
	}

	events.push({
		type: armed ? 'force' : 'wouldForce',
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
			force: null,
			// Rev 15 item 48: while the latch holds, a Climate React disable Sensibo has not taken is retried every refresh
			climateReactEveryRefresh: memory.offLatch
		}

		memory.waitSince = null
		memory.stopOnly = null

		if (valid && missedStop && memory.activeOffAt !== null && memory.lastStop.time >= memory.activeOffAt) {
			memory.lastForcedOff = now
			detected(left, 'off', settings, events)
		}

		return left
	}

	if (!observation.auto) {
		memory.waitSince = null
		memory.stopOnly = null

		return {
			ac: null,
			climateReact: null,
			force: null,
			climateReactEveryRefresh: false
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
	// Set below while ARMED waits for Climate React
	let waiting = false

	if (memory.phase === 'ARMED') {
		const d = memory.direction
		const thresholds = climateReactThresholds(d, observation.target, settings.thresholds)
		const pastStart = d === 'COOL' ? observation.room > thresholds.start : observation.room < thresholds.start
		const pastStop = d === 'COOL' ? observation.room < thresholds.stop : observation.room > thresholds.stop
		const running = reported.on && reported.mode === d
		// While the gap blocks d, Climate React may not start d by a crossing either: only its stop side acts
		const stopOnly = !startAllowed(memory, d, reported, now)
		/** @type {WantedClimateReact} */
		const armedClimateReact = {
			enabled: true,
			direction: d,
			stopOnly,
			low: thresholds.low,
			high: thresholds.high
		}

		// Rev 16 item 57: a stop-only setup Sensibo has not reported matching 6 minutes after the gap opened (Sensibo may
		// reject a start side of null) is replaced by a disable for the rest of the gap
		if (!stopOnly || (memory.stopOnly && memory.stopOnly.since > now)) {
			memory.stopOnly = null
		}

		if (stopOnly) {
			memory.stopOnly ??= {
				since: now,
				matched: false
			}

			if (climateReactMatches(reported.climateReact, armedClimateReact, settings.thresholds.usesFahrenheit)) {
				memory.stopOnly.matched = true
			}
		}

		// Rev 17 item 69: once Sensibo rejected a stop-only write, every gap disables Climate React at once
		const rejected = stopOnly && memory.stopOnlyRejected
		const fallback = rejected || (stopOnly && !memory.stopOnly.matched && now - memory.stopOnly.since >= STOP_ONLY_LAND_MILLISECONDS)
		/** @type {WantedClimateReact} */
		const climateReact = fallback ? off : armedClimateReact

		if (fallback) {
			events.push({
				type: 'wait',
				reason: rejected
					? `Sensibo rejects a stop-only Climate React: Climate React disabled until the gap for ${d} ends`
					: `stop-only Climate React for ${d} not reported after 6 minutes: Climate React disabled until the gap ends`
			})
		}

		const setUp = climateReactMatches(reported.climateReact, climateReact, settings.thresholds.usesFahrenheit)
		/**
		 * A new start in d: only once Sensibo reports the wanted Climate React (a stale setup for the other side is still
		 * armed and would switch the AC at the shared start line), and the gap allowing it. After 6 minutes of waiting,
		 * a Climate React Sensibo reports disabled lets the start go ahead (nothing armed could switch the AC; the
		 * past-stop off is the backstop), with one warning per wait.
		 * @returns {boolean}
		 */
		const startD = () => {
			if (running) {
				return true
			}

			if (valid && !setUp) {
				waiting = true
				memory.waitSince ??= now

				if (now - memory.waitSince < CLIMATE_REACT_WAIT_MILLISECONDS || memory.waitSince > now) {
					events.push({
						type: 'wait',
						reason: `Climate React is not set up for ${d} yet`
					})

					return false
				}

				// Rev 16 item 59: at most once an hour
				const warned = memory.waitWarnedAt

				if (warned === null || warned > now || now - warned >= WAIT_WARNING_MILLISECONDS) {
					memory.waitWarnedAt = now
					events.push({
						type: 'warning',
						reason: `Climate React for ${d} not reported after 6 minutes and disabled in Sensibo: starting without it`
					})
				}
			}

			return start(d)
		}
		// Rev 15 item 48: while Sensibo reports Climate React enabled with a setup that is not the wanted one, that setup
		// still acts on its own lines: the AC is wanted as reported (no plugin start or stop from the thresholds), except
		// that an AC on in another mode (the opposite one) is switched off
		const stale = reported.climateReactEnabled && !setUp

		if (stale && valid) {
			events.push({
				type: 'wait',
				reason: `Sensibo holds another Climate React setup: the AC is left as reported until ${d}'s lands`
			})
		}

		// Between the thresholds Climate React's cycle is left alone, but an AC on in the wrong mode is a mismatch
		const on = stale ? running : pastStart ? startD() : !pastStop && running

		wanted = {
			ac: {
				on,
				mode: on ? d : null
			},
			climateReact,
			force: null,
			climateReactEveryRefresh: false
		}

		if (valid && on && reported.on && missedStartDue(memory, observation, d, now)) {
			detected(wanted, 'start', settings, events)
		}
	} else if (memory.phase === 'RUN') {
		const r = memory.run.direction
		// The AC is started only once Sensibo has the RUN's Climate React, which stops it at the center
		const on = memory.run.landedAt !== null ? start(r) : reported.on && reported.mode === r

		wanted = {
			ac: {
				on,
				mode: on ? r : null
			},
			climateReact: runClimateReact(r, observation, settings, ctx),
			force: on ? ruleForce : null,
			climateReactEveryRefresh: false
		}
	} else {
		wanted = {
			ac: {
				on: false,
				mode: null
			},
			climateReact: off,
			force: null,
			// Rev 15 item 48: a Climate React left enabled in REST would start the AC; the disable is retried every refresh
			climateReactEveryRefresh: memory.phase === 'REST'
		}
	}

	if (!waiting) {
		memory.waitSince = null
	}

	if (memory.phase !== 'ARMED') {
		memory.stopOnly = null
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
 * A copy of memory that step can change in place without touching the original, much cheaper than a deep clone (which
 * took about three quarters of a simulation's time). Every field step's helpers change in place is copied; the rest is
 * shared, because step only ever replaces those fields (tauFits, lastStop, license, offStretch.means and tauMeans):
 * - run: runRule sets landedAt, acStart, acStartTemperature and resent
 * - pending: step moves since and last on, and counts stretch and stretches
 * - cooldownUntil: closeRun; lastRunEnd and runGap: stampRunEnd; lastRan: track
 * - offStretch: feedStretch sets low, high, highAtLow, lowAtHigh, means, tauMeans and bucket, and adds into bucket
 * - stopOnly: wantedState sets matched
 * - readings and segment: track pushes onto them
 * - estimates, each one too: addEstimate pushes and sets paused on the older ones, track sets stale and paused
 * - acRun: track restarts its timing (Object.assign) and sets low, high and starvedSeen; missedStartDue sets nextCheck
 * @param   {Memory}  memory  not modified
 * @returns {Memory}
 */
function cloneMemory(memory) {
	const {
		run, pending, offStretch, stopOnly, acRun
	} = memory

	return {
		...memory,
		run: run && { ...run },
		pending: pending && { ...pending },
		cooldownUntil: { ...memory.cooldownUntil },
		lastRunEnd: { ...memory.lastRunEnd },
		runGap: { ...memory.runGap },
		lastRan: { ...memory.lastRan },
		offStretch: offStretch && {
			...offStretch,
			bucket: offStretch.bucket && { ...offStretch.bucket }
		},
		stopOnly: stopOnly && { ...stopOnly },
		readings: memory.readings.slice(),
		segment: memory.segment.slice(),
		estimates: memory.estimates.map(estimate => {
			return { ...estimate }
		}),
		acRun: acRun && { ...acRun }
	}
}

/**
 * The memory to resume with once a pod that was offline reads true again: AUTO starts afresh, UNDECIDED. Everything it
 * derived from the room's readings before or during the outage is dropped: the readings, the AC-off segment and
 * stretch, the base estimates, the decision being sustained, the phase those decided (with its HELD timer and open
 * RUN) and the last stop (its temperature is a reading; the gap reads lastRunEnd, not it). What is real AC history or
 * learned over days is kept: when the AC went off (offSince) and the run Sensibo reports (acRun, whose reading-based
 * timing track restarts after the gap in the refreshes), time constant fits, when each mode last ran, run gaps,
 * cooldowns. The room rule then reads no drift for RESUME_HOLD_MILLISECONDS (resumedAt).
 * @param   {Memory}  memory  not modified
 * @param   {number}  now
 * @returns {Memory}  a copy
 */
export function resumeAfterOutage(memory, now) {
	return {
		...cloneMemory(memory),
		resumedAt: now,
		phase: 'UNDECIDED',
		direction: null,
		heldUntil: null,
		run: null,
		readings: [],
		segment: [],
		segmentStart: null,
		offStretch: null,
		estimates: [],
		pending: null,
		lastStop: null
	}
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
	const next = cloneMemory(memory)
	/** @type {PolicyEvent[]} */
	const events = []
	const ctx = context(observation, settings)
	const valid = readingValid(observation, now)
	const modeBefore = lastMode(next)

	track(next, observation, settings, ctx, valid, now, events)

	// Rev 17 item 66b: state.lastMode is written when this changes
	if (lastMode(next) !== modeBefore) {
		events.push({
			type: 'lastMode',
			to: lastMode(next)
		})
	}

	// Rev 17 item 69: Sensibo rejected a stop-only Climate React write; later gaps disable Climate React at once
	if (observation.stopOnlyRejected) {
		next.stopOnlyRejected = true
	}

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
	const decision = estimate ? decisionOf(estimate, ctx, seasonOf(next, observation, now), observation, settings) : null

	// Rev 16 item 56: a gap in the refreshes under 15 minutes pauses the clock (the gap does not count toward the 30
	// minutes); 15 minutes or more restarts it. Rev 17 item 68: the gap is measured from the last refresh that carried an
	// estimate (pending.last)
	if (next.pending) {
		const gap = now - next.pending.last

		if (gap < 0 || gap >= SUSTAIN_RESET_MILLISECONDS) {
			next.pending = null
		} else if (gap > STEP_GAP_MILLISECONDS) {
			next.pending.since += gap
		}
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
	const ranLast = recentMode(next, now)
	const before = events.length
	const ruleForce = transition(next, observation, settings, ctx, estimate, decision, sustained, valid, now, events)

	// Rev 16 item 61: arming against the mode the AC last ran in (by the room guard, a sustained decision or the user) is
	// logged at info level; manual COOL/HEAT is the user's own pick
	for (const event of events.slice(before)) {
		if (ranLast !== null && event.type === 'phase' && event.to === `ARMED(${opposite(ranLast)})` && event.reason !== 'manual') {
			events.push({
				type: 'info',
				reason: `arming ${opposite(ranLast)} against the last ${ranLast} run (${event.reason})`
			})
		}
	}

	const wanted = wantedState(next, observation, settings, ctx, ruleForce, missedStop, valid, now, events)

	// Rev 16 item 58: a disable Sensibo has not taken is retried every refresh for its first 10 minutes, then every 3
	if (wanted.climateReactEveryRefresh && observation.reported.climateReactEnabled) {
		if (next.disableSince === null || next.disableSince > now) {
			next.disableSince = now
		}

		wanted.climateReactEveryRefresh = now - next.disableSince < DISABLE_EVERY_REFRESH_MILLISECONDS
	} else {
		next.disableSince = null
	}

	next.lastStep = now
	next.lastActive = observation.active

	return {
		memory: next,
		wanted,
		events
	}
}
