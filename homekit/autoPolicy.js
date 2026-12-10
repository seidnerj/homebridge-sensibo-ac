/**
 * AUTO's decision core: the range set in the Home app is the thermostat. Pure: no I/O, no clocks, no proxy reads. The
 * caller persists `memory` (plain JSON, every timer an absolute epoch millisecond timestamp) and hands `wanted` to the
 * sender, which sends only what differs from what Sensibo reports.
 *
 * For a range low..high (heat-to..cool-to):
 * 1. Room below low: the AC heats until the room reaches high, then it is off.
 * 2. Room above high: the AC cools until the room reaches low, then it is off.
 * 3. Room from low to high: the AC is off (a run already going continues to its stop line).
 * 4. After any run, the opposite mode waits until the AC has been off settings.switchDelay; the same mode never waits.
 * 5. Kept: the shared outdoor unit rule (no start against another pod running the other way), the user's Active off
 *    latch, the missed stop (force-off) and missed start checks. An offline pod is not stepped (the caller).
 * 6. A pod back from an outage whose readings still settle (they read low for a while): AUTO starts nothing by itself,
 *    neither a start nor a side switch to start nor a missed-start force-start. Everything else goes on as usual.
 *
 * Climate React holds one side at a time: HEAT side = on in HEAT below low, off above high; COOL side = on in COOL above
 * high, off below low. Its lines act only on crossings, so the side is the mode that runs or ran last (which never
 * waits), and the plugin itself starts the other mode when the room is past its line and the wait is over, switching
 * Climate React to that side first.
 */

import {
	climateReactThresholds, rangeThresholds
} from './climateReactThresholds.js'

const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
// Rev 16 item 58: a failing Climate React disable is retried every refresh for this long, then every 3 minutes
const DISABLE_EVERY_REFRESH_MILLISECONDS = 10 * MINUTE
// A Climate React setup Sensibo reports matches the wanted one when its thresholds are this close (°C)
const MATCH_CELSIUS = 0.05
const MATCH_FAHRENHEIT = 0.3
// °C toward the stop line a run must make by its missed-start check
const PROGRESS = 0.3
// The room is moving away from a temperature when its slope points away by more than MOVING_AWAY (°C/h)
const MOVING_AWAY = 0.2
// Missed stop: only this soon after a stop, the room this far past where it was at the stop, its slope over this
// window, and how often off is forced
const MISSED_STOP_WINDOW_MILLISECONDS = 45 * MINUTE
const MISSED_STOP_PAST = 0.5
// The first minutes after a stop are not looked at: the room still coasts on the run
const MISSED_STOP_FROM_MILLISECONDS = 10 * MINUTE
// °C/h the room must still move away at
const MISSED_STOP_AWAY = 1
const MISSED_STOP_SLOPE_MILLISECONDS = 10 * MINUTE
// A missed stop or start is checked again this often while the room keeps moving away
const FORCE_RECHECK_MILLISECONDS = 30 * MINUTE
// Missed start: first checked this long after the AC was reported on
const MISSED_START_MILLISECONDS = 15 * MINUTE
// More than this between refreshes restarts the AC run's timing
const STEP_GAP_MILLISECONDS = 5 * MINUTE
// A reading older than this (or not a number) is not acted on
const READING_MAX_AGE_MILLISECONDS = 10 * MINUTE
// Readings are kept this long (the slopes read 10 minutes of them)
const READINGS_KEPT_MILLISECONDS = 30 * MINUTE
// The room at a stop is read from this long of readings before it
const STOP_READINGS_MILLISECONDS = 5 * MINUTE
const MEMORY_VERSION = 2

/**
 * @typedef {'COOL'|'HEAT'} Direction
 *
 * @typedef {Object} ClimateReactState  what Climate React sets the AC to when the room crosses a threshold
 * @property {boolean}      on
 * @property {null|string}  mode
 *
 * @typedef {Object} ClimateReactSetup  the Climate React setup Sensibo holds, enabled or not
 * @property {boolean}                  enabled
 * @property {null|number}              low        °C
 * @property {null|number}              high       °C
 * @property {null|ClimateReactState}   lowState   below low; null: nothing
 * @property {null|ClimateReactState}   highState  above high
 * @property {null|Direction}           direction  the mode of its on state (else of its off state)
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
 * @property {string}                  [id]    the pod id (sharedOutdoorUnit: breaks a tie in who ran first)
 * @property {string}                  [name]  for the log
 * @property {boolean}                 on
 * @property {null|string}             mode
 * @property {null|ClimateReactSetup}  climateReact
 * @property {null|Direction}          armed  the side AUTO set its Climate React for, when it was stepped earlier in
 *   this pass; null otherwise
 * @property {null|number}             [changedAt]  its Reported.changedAt (sharedOutdoorUnit: which run started first)
 *
 * @typedef {Object} Range  °C, low < high
 * @property {number}  low   heat-to
 * @property {number}  high  cool-to
 *
 * @typedef {Object} Observation
 * @property {boolean}           active          HomeKit Active
 * @property {boolean}           auto            AUTO selected; false with active is manual COOL/HEAT
 * @property {string}            [podId]         this pod's id (sharedOutdoorUnit: breaks a tie in who ran first)
 * @property {null|Direction}    manualMode      the manual mode, when not auto
 * @property {null|number}       [manualTarget]  the manual mode's target, °C (sharedOutdoorUnit: where a held start
 *   would stop)
 * @property {Range}             range
 * @property {number}            room            latest reading, °C
 * @property {number}            readingTime     epoch milliseconds of that reading
 * @property {Reported}          reported
 * @property {boolean}           userTransition  since the last step: the range changed from HomeKit, Active false ->
 *   true, or AUTO entered from another mode (logged; it does not skip the wait)
 * @property {OtherPod[]}        otherPods
 * @property {boolean}           [firstStep]     the plugin's first step for this pod since it started (a restart)
 * @property {boolean}           [settling]      the pod is back from an outage and its readings may still read low
 *   (sensibo/podConnection.js): AUTO starts nothing by itself (rule 6)
 *
 * @typedef {Object} Settings
 * @property {{usesFahrenheit: boolean, offset: number, overshoot?: number, restartDrift?: number}} thresholds  as for
 *   rangeThresholds; overshoot and restart drift are manual COOL/HEAT's (climateReactThresholds)
 * @property {number}   switchDelay        autoModeSwitchDelay, milliseconds: how long the AC must be off after a run
 *   before the opposite mode starts
 * @property {boolean}  sharedOutdoorUnit  no start against another pod running the other mode
 * @property {{off: boolean, start: boolean}}  armForces  which force-sends are sent; the others only log "would force"
 * @property {boolean}  [stopInsideRange]  autoStopInsideRange: a HEAT or COOL run found with the room inside the range
 *   when the user switches into AUTO, the range changes, or the plugin starts is turned off instead of running on to its
 *   far line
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
 * @typedef {Object} Memory
 * @property {2}                                version
 * @property {null|Direction}                   direction       the side Climate React is set for
 * @property {{COOL: null|number, HEAT: null|number}}    lastRunEnd     the last run in that mode ended
 * @property {{COOL: null|number, HEAT: null|number}}    lastRan        the last step Sensibo reported the AC running in
 *   that mode
 * @property {null|number}                      offSince        Sensibo first reported the AC off
 * @property {null|number}                      disableSince    a Climate React disable retried every refresh first
 *   found Sensibo still reporting Climate React enabled
 * @property {null|boolean}                     lastActive      HomeKit Active at the last step
 * @property {boolean}                          offLatch        the user's Active off holds the AC off until Sensibo
 *   reports it off with Climate React disabled
 * @property {null|number}                      activeOffAt
 * @property {null|number}                      lastStep
 * @property {{time: number, value: number}[]}  readings  the last 30 minutes
 * @property {null|AcRun}                       acRun
 * @property {null|Stop}                        lastStop
 * @property {null|number}                      lastForcedOff   the last (would-be) force-off
 * @property {boolean}                          stopPending     stopInsideRange: a switch into AUTO, a range change or a
 *   start was seen; the next step with a usable reading decides whether the run is stopped
 * @property {null|Direction}                   stopRun         stopInsideRange: the run being turned off (until Sensibo
 *   reports it off, or the room leaves the range past that mode's own line)
 * @property {null|Direction}                   manualHold      sharedOutdoorUnit: the manual mode whose start is held
 *
 * @typedef {Object} WantedClimateReact
 * @property {boolean}         enabled
 * @property {null|Direction}  direction
 * @property {boolean}         stopOnly  no start side: only while sharedOutdoorUnit blocks the side's mode
 * @property {null|number}     low   °C
 * @property {null|number}     high  °C
 *
 * @typedef {Object} Wanted  null parts are not AUTO's to set (manual COOL/HEAT)
 * @property {null|{on: boolean, mode: null|Direction}}  ac
 * @property {null|WantedClimateReact}                   climateReact
 * @property {null|'off'|'start'}                         force  send this even though Sensibo already reports it (a
 *   missed IR command); only when settings.armForces arms that side
 * @property {boolean}  climateReactEveryRefresh  a Climate React disable Sensibo has not taken yet is sent again on every
 *   refresh, not every 3 minutes (the Active off latch: a stale setup would start the AC)
 *
 * @typedef {{type: string, reason?: string, from?: null|string, to?: null|string}} PolicyEvent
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
 * sharedOutdoorUnit: whether a start in `mode` is held now. Held: another pod runs the opposite mode (Sensibo reports
 * it on in HEAT or COOL) and this AC does not already run `mode`. Never held: the setting off, FAN, DRY, off.
 * @param   {string}          mode     the mode to start
 * @param   {null|string}     running  the mode this AC runs, null when off
 * @param   {OtherPod[]}      otherPods
 * @param   {boolean}         sharedOutdoorUnit
 * @returns {boolean}
 */
export function startBlocked(mode, running, otherPods, sharedOutdoorUnit) {
	if (!sharedOutdoorUnit || !isDirection(mode) || running === mode) {
		return false
	}

	return otherPods.some(pod => {
		return pod.on && pod.mode === opposite(mode)
	})
}

/**
 * sharedOutdoorUnit: the pod running the opposite of this AC's run that started first (two runs started within one
 * refresh, before either pod saw the other), or undefined. Earlier means an earlier Sensibo change (lastStateChange); a
 * tie goes to the lower pod id, and a run whose start is not known is never stopped. That pod's run wins; this one is
 * turned off and held.
 * @param   {null|Direction}  running
 * @param   {Observation}     observation
 * @param   {boolean}         sharedOutdoorUnit
 * @returns {undefined|OtherPod}
 */
function ranFirst(running, observation, sharedOutdoorUnit) {
	if (!sharedOutdoorUnit || running === null) {
		return undefined
	}

	const mine = observation.reported.changedAt

	// Not known when either run started: neither is stopped on a guess
	if (!Number.isFinite(mine)) {
		return undefined
	}

	return observation.otherPods.find(pod => {
		const theirs = pod.changedAt

		return pod.on && pod.mode === opposite(running) && Number.isFinite(theirs)
			&& (theirs < mine || (theirs === mine && String(pod.id ?? '') < String(observation.podId ?? '')))
	})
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
 * Fresh memory; Climate React starts on the side of the stored direction
 * @param   {null|string}  direction
 * @returns {Memory}
 */
export function initialMemory(direction) {
	return {
		version: MEMORY_VERSION,
		direction: isDirection(direction) ? direction : null,
		lastRunEnd: {
			COOL: null,
			HEAT: null
		},
		lastRan: {
			COOL: null,
			HEAT: null
		},
		offSince: null,
		disableSince: null,
		lastActive: null,
		offLatch: false,
		activeOffAt: null,
		lastStep: null,
		readings: [],
		acRun: null,
		lastStop: null,
		lastForcedOff: null,
		stopPending: false,
		stopRun: null,
		manualHold: null
	}
}

/**
 * The memory to persist (kept for the caller's interface: everything in it is small)
 * @param   {Memory}  memory
 * @param   {number}  now
 * @returns {Memory}
 */
// eslint-disable-next-line no-unused-vars
export function persistedMemory(memory, now) {
	return memory
}

/**
 * Memory as persisted, made safe to step: anything missing or invalid is reset (timers to expired). Memory from
 * alpha.34 and earlier (version 1) keeps what the range model still uses: the side, when each mode last ran and ended,
 * the run in progress, the last stop and the off latch. Without usable memory, the side is the mode last run
 * (state.lastMode), else the stored direction.
 * @param   {unknown}      stored
 * @param   {null|string}  legacyDirection  state.direction
 * @param   {null|string}  lastMode         state.lastMode (see lastMode)
 * @param   {number}       now
 * @returns {Memory}
 */
export function migrateMemory(stored, legacyDirection, lastMode, now) {
	const fresh = initialMemory(isDirection(lastMode) ? lastMode : legacyDirection)
	/** @type {any} */
	const saved = stored

	if (!saved || typeof saved !== 'object' || (saved.version !== MEMORY_VERSION && saved.version !== 1)) {
		return fresh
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
	const lastStep = timer(saved.lastStep)
	// Saved too long ago: the latch is dropped (the AC run's timing restarts at the first step, see track)
	const recent = lastStep !== null && lastStep <= now && now - lastStep <= STEP_GAP_MILLISECONDS
	const acRun = saved.acRun
	const stop = saved.lastStop

	return {
		...fresh,
		direction: isDirection(saved.direction) ? saved.direction : fresh.direction,
		lastRunEnd: pair(saved.lastRunEnd),
		lastRan: pair(saved.lastRan),
		offSince: timer(saved.offSince),
		disableSince: recent ? timer(saved.disableSince) : null,
		lastActive: typeof saved.lastActive === 'boolean' ? saved.lastActive : null,
		offLatch: recent && !!saved.offLatch,
		activeOffAt: timer(saved.activeOffAt),
		lastStep,
		readings: (Array.isArray(saved.readings) ? saved.readings : []).filter(reading => {
			return timer(reading?.time) !== null && timer(reading?.value) !== null
		}).map(reading => {
			return {
				time: reading.time,
				value: reading.value
			}
		}),
		acRun: acRun && isDirection(acRun.mode) && timer(acRun.since) !== null && Number.isFinite(acRun.startTemperature)
			? {
					mode: acRun.mode,
					started: timer(acRun.started) ?? acRun.since,
					since: acRun.since,
					startTemperature: acRun.startTemperature,
					low: Number.isFinite(acRun.low) ? acRun.low : acRun.startTemperature,
					high: Number.isFinite(acRun.high) ? acRun.high : acRun.startTemperature,
					nextCheck: timer(acRun.nextCheck) ?? acRun.since + MISSED_START_MILLISECONDS,
					starvedSeen: !!acRun.starvedSeen
				}
			: null,
		lastStop: stop && isDirection(stop.mode) && Number.isFinite(stop.temperature) && timer(stop.time) !== null
			? {
					mode: stop.mode,
					time: stop.time,
					temperature: stop.temperature
				}
			: null,
		lastForcedOff: timer(saved.lastForcedOff),
		stopPending: !!saved.stopPending,
		stopRun: isDirection(saved.stopRun) ? saved.stopRun : null,
		manualHold: isDirection(saved.manualHold) ? saved.manualHold : null
	}
}

/**
 * The direction state.direction holds (read back by migrateMemory and by a rollback): the side
 * @param   {Memory}  memory
 * @returns {null|Direction}
 */
export function legacyDirection(memory) {
	return memory.direction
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
 * Whether the setup Sensibo holds is the wanted one: a wanted disable matches anything disabled; an enabled one needs
 * the same direction, the thresholds within 0.05 °C (0.3 °C on Fahrenheit ACs, for rounding) and the same states.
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
 * Least squares slope of readings, °C/h; null with fewer than 3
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

	return denominator ? numerator / denominator * HOUR : null
}

/**
 * The mode the AC last ran in (the later one when both did), however long ago. What state.lastMode holds; it survives
 * a loss of memory (migrateMemory starts the side from it); step reports a change with a 'lastMode' event.
 * @param   {Memory}  memory
 * @returns {null|Direction}
 */
export function lastMode(memory) {
	/** @type {null|Direction} */
	let latest = null

	for (const mode of /** @type {Direction[]} */ (['COOL', 'HEAT'])) {
		const ran = memory.lastRan[mode]

		if (ran !== null && (latest === null || ran > memory.lastRan[latest])) {
			latest = mode
		}
	}

	return latest
}

/**
 * Rule 4: `mode` may start unless the AC runs the opposite mode now, or the last run was in the opposite mode and ended
 * less than switchDelay ago (the user's own changes do not skip it). The mode that ran last never waits.
 * @param   {Memory}     memory
 * @param   {Direction}  mode
 * @param   {Reported}   reported
 * @param   {number}     switchDelay  milliseconds
 * @param   {number}     now
 * @returns {boolean}
 */
export function startAllowed(memory, mode, reported, switchDelay, now) {
	if (reported.on && reported.mode === opposite(mode)) {
		return false
	}

	const end = memory.lastRunEnd[opposite(mode)]
	const own = memory.lastRunEnd[mode]

	return end === null || end > now || (own !== null && own >= end) || now - end >= switchDelay
}

/**
 * The room when a run in `mode` stopped: the run-ward extreme (HEAT: highest, COOL: lowest) of the last 5 minutes of
 * readings, not one reading, whose 0.1 °C jitter would read as movement
 * @param   {Memory}     memory
 * @param   {Direction}  mode
 * @param   {number}     room  the reading at the stop, when no reading is that recent
 * @param   {number}     now
 * @returns {number}
 */
function stopTemperature(memory, mode, room, now) {
	const latest = memory.readings[memory.readings.length - 1]
	const values = !latest
		? []
		: memory.readings.filter(reading => {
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
 * Follows what Sensibo reports: readings, the run in progress, when each mode last ran and ended, the last stop
 * @param   {Memory}        memory  changed in place
 * @param   {Observation}   observation
 * @param   {boolean}       valid
 * @param   {number}        now
 */
function track(memory, observation, valid, now) {
	const { reported } = observation
	const lastReading = memory.readings[memory.readings.length - 1]
	const newReading = valid && (!lastReading || observation.readingTime > lastReading.time)
	const room = valid ? observation.room : lastReading?.value ?? null
	/** @type {null|Direction} */
	const running = reported.on && isDirection(reported.mode) ? reported.mode : null

	if (newReading) {
		memory.readings.push({
			time: observation.readingTime,
			value: observation.room
		})
		memory.readings = memory.readings.filter(reading => {
			return reading.time >= observation.readingTime - READINGS_KEPT_MILLISECONDS
		})
	}

	const stepGap = memory.lastStep !== null && now - memory.lastStep > STEP_GAP_MILLISECONDS
	const changedAt = timer(reported.changedAt)

	// Sensibo stopped the AC during a gap in the refreshes (Climate React, an outage, a restart): that run ended when
	// Sensibo says, whether or not a refresh saw it run
	if (stepGap && !reported.on && isDirection(reported.mode) && changedAt !== null && changedAt > memory.lastStep && changedAt <= now) {
		const mode = reported.mode
		const seen = memory.acRun?.mode === mode

		memory.lastRunEnd[mode] = Math.max(memory.lastRunEnd[mode] ?? changedAt, changedAt)
		memory.lastRan[mode] = Math.max(memory.lastRan[mode] ?? changedAt, changedAt)

		if (seen) {
			memory.lastStop = {
				mode,
				time: changedAt,
				temperature: stopTemperature(memory, mode, room ?? memory.acRun.startTemperature, now)
			}
			memory.acRun = null
		}

		if (memory.offSince === null || memory.offSince < changedAt) {
			memory.offSince = changedAt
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
		memory.lastRunEnd[ended.mode] = now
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

	if (reported.on) {
		memory.offSince = null
	} else {
		memory.offSince ??= now
	}
}

/**
 * Missed stop (force-sent when armed): Sensibo reports the AC off, the stop was 10 to 45 minutes ago, the room has
 * moved at least 0.5 °C past where it was at the stop in the run's direction, and its 10 minute slope on readings after
 * the stop still points that way by more than 1 °C/h; checked again every 30 minutes. Records nothing: wantedState
 * does when it (would) force.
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
	const slope = slopeOf(memory.readings.filter(reading => {
		return reading.time >= now - MISSED_STOP_SLOPE_MILLISECONDS
	}))
	const away = slope !== null && (d === 'HEAT' ? slope < -MOVING_AWAY : slope > MOVING_AWAY)

	return !acRun.starvedSeen && progress < PROGRESS && away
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
 * The Climate React setup for one side of the range: HEAT starts below the bottom and stops above the top, COOL the
 * other way round; stop-only leaves the start side empty
 * @param   {Direction}  side
 * @param   {Range}      range
 * @param   {Settings}   settings
 * @param   {boolean}    stopOnly
 * @returns {WantedClimateReact}
 */
function sideClimateReact(side, range, settings, stopOnly) {
	const {
		low, high
	} = rangeThresholds(side, range, settings.thresholds)

	return {
		enabled: true,
		direction: side,
		stopOnly,
		low,
		high
	}
}

/**
 * autoStopInsideRange: once a switch into AUTO, a range change or the plugin's start was seen (memory.stopPending), the
 * first step with a usable reading turns a HEAT or COOL run off if the room is inside the range (on a line counts as
 * inside); a run with the room past its own start line goes on (rules 1 and 2). The stop holds until Sensibo reports
 * the AC no longer running that mode, or the room falls past that mode's start line. Off: nothing is kept.
 * @param {Memory}          memory   changed in place
 * @param {null|Direction}  running
 * @param {boolean}         usable   the reading is valid and Sensibo did not change the AC after it
 * @param {number}          room
 * @param {{low: number, high: number}}  lines
 * @param {Settings}        settings
 * @param {PolicyEvent[]}   events
 */
function stopInsideRange(memory, running, usable, room, lines, settings, events) {
	if (!settings.stopInsideRange) {
		memory.stopPending = false
		memory.stopRun = null

		return
	}

	const inside = room >= lines.low - 1e-9 && room <= lines.high + 1e-9

	if (memory.stopPending && usable) {
		memory.stopPending = false

		if (running && inside && memory.stopRun !== running) {
			memory.stopRun = running
			events.push({
				type: 'stop',
				reason: `${running} run found with the room inside the range (autoStopInsideRange)`
			})
		}
	}

	const pastOwnLine = memory.stopRun === 'HEAT' ? room < lines.low - 1e-9 : room > lines.high + 1e-9

	if (memory.stopRun && (running !== memory.stopRun || (usable && pastOwnLine))) {
		memory.stopRun = null
	}
}

/**
 * Manual COOL/HEAT: StateHandler and Climate React run the AC as shipped; AUTO sets nothing. With sharedOutdoorUnit the
 * mode's start is held while another pod runs the opposite one (logged once; the caller writes Climate React without
 * its start side and StateHandler's sends go out off); a run in the mode that started after the other pod's (see
 * ranFirst) is turned off and held. When it is released, the AC is started if the room has not
 * reached the mode's stop line (what the user's pick would have done), and Climate React gets its start side back.
 * Leaving the mode ends a hold without a start.
 * @param   {Memory}          memory    changed in place
 * @param   {Observation}     observation
 * @param   {null|Direction}  running
 * @param   {Settings}        settings
 * @param   {boolean}         valid     the reading can be acted on
 * @param   {PolicyEvent[]}   events
 * @returns {Wanted}
 */
function manualWanted(memory, observation, running, settings, valid, events) {
	const mode = observation.manualMode
	// Another pod's opposite run started first: this run in the manual mode is turned off and held
	const first = running === mode ? ranFirst(running, observation, settings.sharedOutdoorUnit) : undefined
	const held = mode !== null && (first || startBlocked(mode, running, observation.otherPods, settings.sharedOutdoorUnit)) ? mode : null
	/** @type {Wanted} */
	const wanted = {
		ac: first
			? {
					on: false,
					mode: null
				}
			: null,
		climateReact: null,
		force: null,
		climateReactEveryRefresh: false
	}

	if (held !== null && memory.manualHold !== held) {
		const other = first ?? observation.otherPods.find(pod => {
			return pod.on && pod.mode === opposite(held)
		})
		const doing = held === 'COOL' ? 'heating' : 'cooling'

		events.push({
			type: 'hold',
			reason: first
				? `${held} stopped and held, ${other?.name ?? 'another AC'} started ${doing} first on the shared outdoor unit`
				: `${held} held, ${other?.name ?? 'another AC'} is ${doing} on the shared outdoor unit`
		})
	} else if (held === null && mode !== null && memory.manualHold === mode) {
		events.push({
			type: 'release',
			reason: `${mode} no longer held`
		})

		const target = observation.manualTarget
		const thresholds = {
			usesFahrenheit: settings.thresholds.usesFahrenheit,
			overshoot: settings.thresholds.overshoot ?? 0,
			restartDrift: settings.thresholds.restartDrift ?? 0,
			offset: settings.thresholds.offset
		}
		const stop = Number.isFinite(target) ? climateReactThresholds(mode, target, thresholds).stop : null

		if (valid && running === null && stop !== null && (mode === 'HEAT' ? observation.room < stop - 1e-9 : observation.room > stop + 1e-9)) {
			wanted.ac = {
				on: true,
				mode
			}
		}
	}

	memory.manualHold = held

	return wanted
}

/**
 * What the AC and Climate React should be doing, and any (would-be) force-send for a missed IR command
 * @param   {Memory}        memory
 * @param   {Observation}   observation
 * @param   {Settings}      settings
 * @param   {boolean}       missedStop  missedStopDue
 * @param   {boolean}       valid       readingValid
 * @param   {number}        now
 * @param   {PolicyEvent[]} events
 * @returns {Wanted}
 */
function wantedState(memory, observation, settings, missedStop, valid, now, events) {
	const off = {
		enabled: false,
		direction: null,
		stopOnly: false,
		low: null,
		high: null
	}
	const { reported } = observation

	// A manual hold ends with the manual mode (see manualWanted)
	if (!observation.active || observation.auto) {
		memory.manualHold = null
	}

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
			climateReactEveryRefresh: memory.offLatch
		}

		if (valid && missedStop && memory.activeOffAt !== null && memory.lastStop.time >= memory.activeOffAt) {
			memory.lastForcedOff = now
			detected(left, 'off', settings, events)
		}

		return left
	}

	/** @type {null|Direction} */
	let running = reported.on && isDirection(reported.mode) ? reported.mode : null

	if (!observation.auto) {
		return manualWanted(memory, observation, running, settings, valid, events)
	}

	// sharedOutdoorUnit: another pod's opposite run started first; this run is turned off and decided on as off
	const first = ranFirst(running, observation, settings.sharedOutdoorUnit)
	const lost = first ? running : null

	if (first) {
		events.push({
			type: 'group',
			reason: `${first.name ?? 'another AC'} started ${first.mode} first: ${running} stopped`
		})
		running = null
	}

	const { room } = observation
	const lines = rangeThresholds('HEAT', observation.range, settings.thresholds)
	// Rules 1-3: a mode is wanted when the room is past its line; on a line nothing starts
	/** @type {null|Direction} */
	const past = !valid ? null : room < lines.low - 1e-9 ? 'HEAT' : room > lines.high + 1e-9 ? 'COOL' : null
	const blocked = /** @param {Direction} mode */ mode => {
		return startBlocked(mode, running, observation.otherPods, settings.sharedOutdoorUnit)
	}
	/** @type {null|Direction} */
	let due = null

	if (past && past !== running) {
		if (!startAllowed(memory, past, reported, settings.switchDelay, now)) {
			events.push({
				type: 'wait',
				reason: `no ${past} start until the AC has been off ${settings.switchDelay / MINUTE} minutes after ${opposite(past)}`
			})
		} else if (blocked(past)) {
			events.push({
				type: 'group',
				reason: `another pod runs ${opposite(past)}: no ${past} start`
			})
		} else if (observation.settling) {
			// Rule 6
			events.push({
				type: 'wait',
				reason: `no ${past} start until the pod's readings settle after it was offline`
			})
		} else {
			due = past
		}
	}

	// Climate React's side: the mode that runs, else the mode due to start, else the side it holds while that side may
	// start (its own mode never waits), else the mode that ran last. While the readings settle it stays (rule 6).
	/** @type {Direction} */
	let side = running ?? due ?? memory.direction ?? lastMode(memory) ?? (valid && room < (lines.low + lines.high) / 2 ? 'HEAT' : 'COOL')

	if (!running && !due && !observation.settling && !startAllowed(memory, side, reported, settings.switchDelay, now)) {
		side = opposite(side)
	}

	if (side !== memory.direction) {
		events.push({
			type: 'side',
			from: memory.direction,
			to: side,
			reason: due === side ? `room past the ${side === 'HEAT' ? 'bottom' : 'top'} of the range` : running === side ? `the AC runs ${side}` : 'the mode that ran last'
		})
		memory.direction = side
	}

	// sharedOutdoorUnit: while another pod runs the opposite mode, a side the AC does not run is held stop-only. Climate
	// React would otherwise start the blocked mode by itself, on a crossing or as soon as its setup is written with the
	// room already past the line (Sensibo acts on the write, seen live on 9 Dec)
	const climateReact = sideClimateReact(side, observation.range, settings, side !== running && blocked(side))
	// Sensibo's AC changed after the reading (Climate React acted on a newer one): no start or stop until a newer reading
	const behind = reported.changedAt !== null && reported.changedAt !== undefined && reported.changedAt > observation.readingTime

	stopInsideRange(memory, running, valid && !behind, room, lines, settings, events)

	/** @type {null|Direction} */
	let on = null

	if (running === 'HEAT') {
		// Rule 1: heats until the room reaches the top
		on = room < lines.high - 1e-9 && memory.stopRun !== 'HEAT' ? 'HEAT' : null
	} else if (running === 'COOL') {
		// Rule 2: cools until the room reaches the bottom
		on = room > lines.low + 1e-9 && memory.stopRun !== 'COOL' ? 'COOL' : null
	} else if (due) {
		// A start in a mode only once Sensibo holds its Climate React (or none enabled): a setup for the other side would
		// still act on its own lines
		const setUp = climateReactMatches(reported.climateReact, climateReact, settings.thresholds.usesFahrenheit) || !reported.climateReactEnabled

		if (setUp) {
			on = due
		} else {
			events.push({
				type: 'wait',
				reason: `Climate React is not set up for ${due} yet`
			})
		}
	}

	/** @type {Wanted} */
	const wanted = {
		ac: {
			on: on !== null,
			mode: on
		},
		climateReact,
		force: null,
		climateReactEveryRefresh: false
	}

	if (behind && valid) {
		events.push({
			type: 'wait',
			reason: 'Sensibo changed the AC after this reading'
		})
	}

	// An invalid or outrun reading: the AC is wanted as Sensibo reports it, unless another pod's opposite run came first
	if ((!valid || behind) && lost === null) {
		wanted.ac = {
			on: reported.on,
			mode: reported.on && isDirection(reported.mode) ? reported.mode : null
		}

		return wanted
	}

	if (on && reported.on && !observation.settling && missedStartDue(memory, observation, on, now)) {
		detected(wanted, 'start', settings, events)
	}

	if (!on && !reported.on && missedStop) {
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
 * A copy of memory that step can change in place without touching the original
 * @param   {Memory}  memory  not modified
 * @returns {Memory}
 */
function cloneMemory(memory) {
	return {
		...memory,
		lastRunEnd: { ...memory.lastRunEnd },
		lastRan: { ...memory.lastRan },
		readings: memory.readings.slice(),
		acRun: memory.acRun && { ...memory.acRun }
	}
}

/**
 * The memory to resume with once a pod that was offline reads true again: the readings and the last stop (a reading)
 * are dropped; what Sensibo reported about the AC is kept
 * @param   {Memory}  memory  not modified
 * @param   {number}  now
 * @returns {Memory}  a copy
 */
// eslint-disable-next-line no-unused-vars
export function resumeAfterOutage(memory, now) {
	return {
		...cloneMemory(memory),
		readings: [],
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
	const valid = readingValid(observation, now)
	const modeBefore = lastMode(next)

	track(next, observation, valid, now)

	// state.lastMode is written when this changes
	if (lastMode(next) !== modeBefore) {
		events.push({
			type: 'lastMode',
			to: lastMode(next)
		})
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

	// autoStopInsideRange: a switch into AUTO (or a range change, or Active on) or the plugin's start makes the next
	// usable step look at a run going with the room inside the range
	if (settings.stopInsideRange && observation.active && observation.auto && (observation.userTransition || observation.firstStep)) {
		next.stopPending = true
	}

	const missedStop = valid && missedStopDue(next, observation, now)
	const wanted = wantedState(next, observation, settings, missedStop, valid, now, events)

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
