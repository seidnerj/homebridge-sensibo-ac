/**
 * A closed-loop simulation of AUTO for the autoPolicy tests: five rooms, each a 2-node model (air exchanging quickly
 * with its walls, the walls settling toward the room's base, which may drift), each with a brokenThermostat AC (its fan
 * level's share of full power while on, item 90) on one shared outdoor unit, a pod reading every 90 s rounded to 0.1 with a deterministic +/-0.1
 * jitter, Climate React acting only on threshold crossings like Sensibo's, and autoPolicy.step deciding on every
 * refresh. Refreshes run out of phase with the readings and see them 1 to 3 minutes late; each command can fail (429),
 * the user's own included; a failed or unanswered send is tried again after 3 minutes; a restart resumes from the last
 * save (up to 15 minutes old). Optional: repeatClimateReactAction's re-sends, rooms exchanging air, and changes made
 * outside HomeKit (the Sensibo app, or the AC's own remote, which Sensibo never hears of).
 */

import {
	climateReactMatches, climateReactStates, legacyDirection, migrateMemory, opposite, persistedMemory, resumeAfterOutage, startAllowed,
	startBlocked, step
} from '../homekit/autoPolicy.js'
import {
	climateReactThresholds, rangeThresholds
} from '../homekit/climateReactThresholds.js'
import { autoFanLevel } from '../sensibo/fanSwing.js'

export const MINUTE = 60 * 1000
export const HOUR = 60 * MINUTE
export const START = Date.parse('2026-12-05T00:00:00Z')
const TICK = 15 * 1000
const READING = 90 * 1000
// Refreshes come this long after a pod's reading, and see the readings this late (uniform)
const REFRESH_OFFSET = 45 * 1000
const MIN_LAG = 60 * 1000
const MAX_LAG = 180 * 1000
// The sender tries a mismatch again this often; the plugin saves its memory at least this often
const RESEND = 3 * MINUTE
const SAVE = 15 * MINUTE
// Air to walls, hours; the walls hold WALL_RATIO times the air's heat (the abstract rooms most scenarios run)
const AIR_WALL_HOURS = 0.04
const WALL_RATIO = 4
// What the AC does to the air at full power (high fan), °C/h
const AC_POWER = 24

/**
 * @typedef {Object} Room
 * @property {string} name
 * @property {number} airWallHours  air to walls, hours
 * @property {number} wallRatio     the walls hold this many times the air's heat
 * @property {number} wallHours     walls to base, hours
 * @property {number} power         what the AC does to the air at full power (high fan), °C/h
 */

/**
 * The house's five rooms, fitted to 28 winter days of Eve history (10-minute averages, HEAT, Climate React 24-25,
 * quiet fan): after a run the air falls toward the walls with a time constant of about 23 minutes (0.25-0.4 °C in 10
 * minutes, about 1 °C in 30), then the room settles with free-drift time constants of 0.9 h (Master Bedroom, Eve
 * 0.6), 1.3 h (Kids Bedroom, Study, Eve 1.3-1.4) and 2 h (Living Room, Game Room, Eve 2.6); a low-fan run lifts it
 * 1 °C in 10-13 minutes. Living Room is the ducted unit, Master Bedroom the larger wall unit, the other three the
 * identical smaller ones. A joint least-squares fit of those measurements (drop RMS 0.09-0.27 °C per room);
 * houseRooms.test.js holds the rooms to them. Pod order: Living, Master, Kids, Study, Game.
 * @type {Room[]}
 */
export const HOUSE_ROOMS = [{
	name: 'Living Room',
	airWallHours: 0.7,
	wallRatio: 1.2,
	wallHours: 1.05,
	power: 13.1
}, {
	name: 'Master Bedroom',
	airWallHours: 0.7,
	wallRatio: 1.2,
	wallHours: 0.18,
	power: 14.8
}, {
	name: 'Kids Bedroom',
	airWallHours: 0.7,
	wallRatio: 1.2,
	wallHours: 0.5,
	power: 11.3
}, {
	name: 'Study',
	airWallHours: 0.7,
	wallRatio: 1.2,
	wallHours: 0.5,
	power: 11.3
}, {
	name: 'Game Room',
	airWallHours: 0.7,
	wallRatio: 1.2,
	wallHours: 1.05,
	power: 11.3
}]

/**
 * The abstract room most scenarios run: walls to base in `wallHours`
 * @param {number} wallHours
 * @returns {Room}
 */
export function abstractRoom(wallHours) {
	return {
		name: `walls ${wallHours} h`,
		airWallHours: AIR_WALL_HOURS,
		wallRatio: WALL_RATIO,
		wallHours,
		power: AC_POWER
	}
}

/**
 * Moves a room's air and walls on by `hours`
 * @param {Room} room
 * @param {{air: number, wall: number}} state  changed in place
 * @param {number} base  where the walls settle, °C
 * @param {number[]} heats  what goes into the air besides the walls, °C/h (the AC, sun, a door, other rooms), summed
 *   in this order after the walls' share
 * @param {number} hours
 */
export function stepRoom(room, state, base, heats, hours) {
	const exchange = (state.wall - state.air) / room.airWallHours

	state.air += hours * heats.reduce((sum, heat) => {
		return sum + heat
	}, exchange)
	state.wall += hours * (-exchange / room.wallRatio + (base - state.wall) / room.wallHours)
}

// Item 90: the share of AC_POWER each fan level delivers (an assumption: the AC's capacity scales with its airflow)
export const FAN_POWER = {
	low: 0.6,
	medium: 0.8,
	high: 1
}
// The fan levels every simulated AC lists for COOL and HEAT, as Sensibo does (lowest first)
const FAN_LEVELS = ['low', 'medium', 'high', 'auto']
// An open door pulls the air toward this, hours
const DOOR_OUTSIDE = 8
const DOOR_HOURS = 0.05
// A reading-only disturbance reaches its size with this time constant, and fades after it ends with this one
const OFFSET_IN = 3 * MINUTE
const OFFSET_BACK = 5 * MINUTE
// repeatClimateReactAction looks at a Climate React change only once it is this old
const REPEAT_MIN_GAP = 45 * 1000
// A pod back from an outage reads this far low at first, and the error shrinks linearly to 0 over OUTAGE_SETTLE (the
// house's December reconnects: 2-5 °C low, true again within 20-30 minutes)
const OUTAGE_BIAS = -4
const OUTAGE_SETTLE = 25 * MINUTE
// outageTau: the Living Room's 8 Dec reconnect instead, whose error shrank exponentially: about 4.8 °C low at first,
// 0.8 °C after 30 minutes, 0.3 °C after 50, true within about 75 (a time constant of 13-20 minutes, 15 used)
const SLOW_OUTAGE_BIAS = -4.8
// settleWindow: the plugin leaves a pod back from an outage alone this long (sensibo/podConnection.js
// SETTLE_MILLISECONDS)
const SETTLE_WINDOW = 60 * MINUTE
// acThermostat: the AC's compressor idles this far past its setpoint and runs again this far back on the other side, °C
const AC_HYSTERESIS = 0.5

/**
 * Mulberry32, a small seeded PRNG
 * @param {number} seed
 * @returns {() => number} uniform in [0, 1)
 */
export function prng(seed) {
	let state = seed >>> 0

	return () => {
		state = (state + 0x6D2B79F5) >>> 0

		let t = state

		t = Math.imul(t ^ (t >>> 15), t | 1)
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61)

		return ((t ^ (t >>> 14)) >>> 0) / 4294967296
	}
}

/**
 * @typedef {Object} SimOptions
 * @property {number[]}  bases           one per pod, °C; pod 0 is the one most scenarios watch
 * @property {number}    target     the bottom of AUTO's range (heat-to)
 * @property {null|number[]}  targets    one per pod, instead of `target` for all
 * @property {number}    [rangeWidth]   cool-to is target + rangeWidth (default 2)
 * @property {number}    [switchDelay]  autoModeSwitchDelay, minutes (default 15)
 * @property {boolean}   [stopInsideRange]  settings.stopInsideRange (autoStopInsideRange; default off)
 * @property {boolean}   usesFahrenheit
 * @property {boolean}   sharedOutdoorUnit  settings.sharedOutdoorUnit
 * @property {number}    seed
 * @property {number}    hours
 * @property {number}    wallHours  walls to base, hours (tau is 3 h in the estimator), for abstractRoom
 * @property {null|Room[]}  [rooms]  one per pod instead of abstractRoom(wallHours) for all (HOUSE_ROOMS: the house)
 * @property {null|{amplitude: number, periodHours: number}}  baseDrift  every base moves by amplitude * sin over the period
 * @property {Object[]}  [baseRamps]  {from, hours, delta}: every base moves linearly by delta °C over that many hours
 *   from `from`, and stays moved (rev 18 item 75's ramps)
 * @property {number}    [restartDrift]  settings.thresholds.restartDrift (default 0; the plugin's default is 1)
 * @property {Object[]}  failures   {pod?, from, to, rate, kinds: ('ac'|'climateReact')[]}: each such command fails (429)
 *   with probability rate
 * @property {boolean}   armForces  settings.armForces
 * @property {Object[]}  pulses    {pod, from, to, rate}: heat into the air, °C/h (cooking, sun), for the abstract room
 *   (another room gets the same share of its AC's power)
 * @property {Object[]}  doors     {pod, from, to}
 * @property {Object[]}  missed    {pod, kind: 'start'|'stop', from, count}: the next IR commands of that kind are lost
 * @property {Object[]}  outages   {from, to}: the plugin can neither refresh nor send
 * @property {Object[]}  [silences]  {pod, from, to}: the pod takes no readings (offline); Sensibo's Climate React, which
 *   acts on them, does nothing meanwhile
 * @property {Object[]}  [podOutages]  {pod, from, to}: the pod is offline: it takes no readings (Climate React does
 *   nothing) and the plugin neither refreshes nor steps it, while it runs on for the others. Back, its readings start
 *   OUTAGE_BIAS low and come true over OUTAGE_SETTLE; Climate React acts on them. The plugin steps it again once it sees
 *   a reading taken after the return
 * @property {number}    [outageTau]  a pod back from an outage reads SLOW_OUTAGE_BIAS low, the error shrinking with
 *   this time constant (8 Dec), instead of OUTAGE_BIAS over OUTAGE_SETTLE
 * @property {boolean}   [settleWindow]  the plugin leaves a pod back from an outage alone for SETTLE_WINDOW, then resumes
 *   it with resumeAfterOutage's memory; off: it steps at once with the memory from before the outage
 * @property {boolean}   [settlePause]  with settleWindow: once the plugin sees the pod back it disables the pod's Climate
 *   React for the window (a send that can fail and is tried again after 3 minutes, like the others); at the window's end
 *   AUTO's own sender sets it up as AUTO wants
 * @property {boolean}   [rejectStopOnly]  Sensibo rejects a Climate React write whose start side is null (rev 16 item
 *   57): the write fails and Sensibo keeps what it held, and the sender tells the next step (rev 17 item 69)
 * @property {Object[]}  [readingOffsets]  {pod, from, to, size}: the pod's readings (not the room) move by size, °C
 *   (a dip or a bump near the sensor), and come back after it ends (rev 17 item 70); Climate React acts on them
 * @property {null|{direction: null|string, lastMode: null|string}}  [legacy]  every pod starts with no memory from this
 *   stored state.direction and state.lastMode (rev 17 item 70)
 * @property {Object[]}  actions   {time, pod, action: 'target'|'activeOff'|'activeOn'|'restart'|'remote'|'manual'|'auto',
 *   value?}, or with `when(pod, now)` instead of time: fires at the first refresh it returns true. A restart resumes all
 *   pods from their last save; with value {lost: true} every saved memory is lost and the plugin starts from
 *   state.direction alone (rev 16 item 55e). A remote change's value is {on, mode, via: 'app'|'ir'}: the Sensibo app
 *   changes what Sensibo reports, the AC's own remote only the AC. The user's Active off sends the AC off and Climate
 *   React off, and either can fail like any command. 'manual' (value 'HEAT'|'COOL') is the user picking that mode in
 *   HomeKit: as shipped, StateHandler sends the AC on in it and pins Climate React to it at the pod's target (each can
 *   fail); 'auto' picks AUTO again (a user transition).
 * @property {number}    repeatClimateReactAction  re-sends of each Climate React action (0: off); the plugin sends
 *   them at the first refresh 45 s after the action, each dropped at fire time if the AUTO sender sent the AC anything
 *   in that refresh or AUTO wants the AC otherwise
 * @property {null|{min: number, max: number}}  coupling  neighboring rooms exchange air at a rate in [min, max] per
 *   hour (each pair its own, seeded)
 * @property {number[]}  [startTemperatures]
 * @property {{autoFanSpeed: 'manual'|'quiet'|'fast', userLevel: 'low'|'medium'|'high'}}  fan  item 90: AUTO's fan
 *   setting, and the level the user left the AC at (what "manual" keeps, and what HomeKit's own commands carry). The
 *   fan level scales the AC's power (FAN_POWER); AUTO's choice comes from fanSwing.js's autoFanLevel
 * @property {number}    [overshoot]  settings.thresholds.overshoot (default 1, as shipped)
 * @property {null|{bias: number}}  [acThermostat]  brokenThermostat off: the AC's own thermostat works. It holds the
 *   temperature the plugin sends (AutoClimateReact.stopLine in AUTO: HEAT the top of the range, COOL the bottom; the
 *   pod's heat-to or cool-to in manual HEAT or COOL), sensing the air plus `bias` °C (an assumption: a wall unit's
 *   sensor sits in warmer air near the ceiling), and idles its compressor from AC_HYSTERESIS past it until it is
 *   AC_HYSTERESIS back on the other side, while Sensibo still reports it on. Null or missing: brokenThermostat on, the
 *   AC runs at its fan level's power whenever it is on (it is sent its mode's extreme)
 */

/**
 * A room's settling time constant once its air and walls move together, hours: the slow eigenvalue of the 2-node model
 * (the air holds 1, the walls wallRatio; air to walls airWallHours, walls to base wallHours)
 * @param {Room} room
 * @returns {number}
 */
export function roomTau(room) {
	const a = 1 / room.airWallHours
	const b = a / room.wallRatio + 1 / room.wallHours
	const trace = a + b
	const det = a / room.wallHours

	return 2 / (trace - Math.sqrt(trace ** 2 - 4 * det))
}

/**
 * The settling time constant of the abstract room with walls to base in `wallHours`, hours
 * @param {number} wallHours
 * @returns {number}
 */
export function effectiveTau(wallHours) {
	return roomTau(abstractRoom(wallHours))
}

/**
 * @param {SimOptions} options
 * @returns {Object} the simulation's record
 */
export function simulate(options) {
	const random = prng(options.seed)
	// Lags and failures draw from their own sequences, so the readings stay the same whatever they do
	const lagRandom = prng(options.seed + 1)
	const failRandom = prng(options.seed + 2)
	const couplingRandom = prng(options.seed + 3)
	const settings = {
		thresholds: {
			usesFahrenheit: options.usesFahrenheit,
			// Manual COOL/HEAT's
			overshoot: options.overshoot ?? 1,
			restartDrift: options.restartDrift ?? 0,
			offset: 0
		},
		switchDelay: (options.switchDelay ?? 15) * MINUTE,
		sharedOutdoorUnit: options.sharedOutdoorUnit,
		armForces: options.armForces,
		stopInsideRange: !!options.stopInsideRange
	}
	const width = options.rangeWidth ?? 2
	/**
	 * A pod's AUTO range: its target is the bottom
	 * @param {Object} pod
	 * @returns {{low: number, high: number}}
	 */
	const rangeOf = pod => {
		return {
			low: pod.target,
			high: pod.target + width
		}
	}
	const pods = options.bases.map((base, index) => {
		const temperature = options.startTemperatures?.[index] ?? base

		return {
			index,
			base,
			room: options.rooms?.[index] ?? abstractRoom(options.wallHours),
			air: temperature,
			wall: temperature,
			target: options.targets ? options.targets[index] : options.target,
			active: true,
			auto: true,
			manualMode: null,
			pendingUserTransition: true,
			// The plugin's first step for this pod since it (re)started
			firstStep: true,
			// Rev 17 item 70: optionally from a stored state.direction and state.lastMode with no memory
			memory: migrateMemory(null, options.legacy?.direction ?? null, options.legacy?.lastMode ?? null, START),
			// state.lastMode, written on every 'lastMode' event (rev 17 item 66b)
			lastMode: options.legacy?.lastMode ?? null,
			// Sensibo rejected a stop-only write since the last step (rev 17 item 69)
			stopOnlyRejected: false,
			// The modes this pod's last step saw blocked by another pod (sharedOutdoorUnit) while wanting Climate React able
			// to start them
			blockedSeen: new Set(),
			// An enabled Climate React write landed in this refresh (Sensibo acts on it, see climateReactOnWrite)
			climateReactWritten: false,
			// Manual COOL/HEAT's target (heat-to or cool-to when it was picked)
			manualTarget: null,
			// sharedOutdoorUnit in manual COOL/HEAT: the mode's start was blocked at the last refresh (as the pods are)
			manualBlocked: false,
			// Releases after which a manual room still past its start was not started within the refresh
			lateReleases: [],
			// Steps that held a start for the shared outdoor unit (AUTO's group events and manual holds)
			heldSteps: 0,
			saved: null,
			sensibo: {
				on: false,
				mode: 'COOL',
				fanLevel: options.fan.userLevel,
				climateReact: null
			},
			physical: {
				on: false,
				mode: 'COOL',
				fanLevel: options.fan.userLevel
			},
			// AUTO's fan level per mode for the run in it (AutoClimateReact's state.fanSwing): chosen at the first write in
			// that mode, forgotten when the run ends (endFanSwingRuns) and when AUTO is picked or switched on again
			fanChoice: {},
			readings: [],
			// acThermostat: the AC's own thermostat has idled its compressor
			compressorIdle: false,
			skipUntil: 0,
			// The last Climate React change, for repeatClimateReactAction
			climateReactChange: null,
			lastWanted: null,
			attempts: {
				ac: null,
				climateReact: null
			},
			runStart: null,
			// Records
			starts: [],
			ends: [],
			sends: [],
			userTransitions: [START],
			activeOffAt: null,
			phases: [],
			flips: [],
			wantedLog: [],
			lateStarts: [],
			lateStops: [],
			forces: [],
			wouldForces: [],
			restarts: [],
			repeats: [],
			// Policy events by type ('group', 'wait', 'side', ...)
			eventCounts: {},
			// The reading the latest step saw
			stepRoom: null
		}
	})
	// Air exchanged between neighboring rooms, per hour: pair i is pods i and i + 1
	const couplings = options.coupling
		? pods.slice(1).map(() => {
				return options.coupling.min + couplingRandom() * (options.coupling.max - options.coupling.min)
			})
		: []
	const missed = options.missed.map(entry => {
		return { ...entry }
	})
	const podOutages = (options.podOutages ?? []).map(entry => {
		return {
			...entry,
			resumed: false
		}
	})
	/**
	 * The outage the pod is in now, or the last one it came back from, or undefined
	 * @param {Object} pod
	 * @param {number} now
	 * @returns {undefined|Object}
	 */
	const lastOutage = (pod, now) => {
		return podOutages.filter(entry => {
			return entry.pod === pod.index && now >= entry.from
		}).pop()
	}
	const actions = options.actions.map(entry => {
		return {
			...entry,
			done: false
		}
	})
	let outdoorMode = null
	/**
	 * Rev 17 item 70: what the reading-only disturbances add to a pod's reading now. Each one moves the reading toward
	 * its size within minutes while it lasts, then the reading comes back over about 15 minutes (the rebound real rooms
	 * show: the walls never moved)
	 * @param {Object} pod
	 * @param {number} now
	 * @returns {number} °C
	 */
	const readingOffset = (pod, now) => {
		return (options.readingOffsets ?? []).filter(entry => {
			return entry.pod === pod.index && now >= entry.from
		}).reduce((sum, entry) => {
			const reached = entry.size * (1 - Math.exp(-(Math.min(now, entry.to) - entry.from) / OFFSET_IN))

			return sum + (now < entry.to ? reached : reached * Math.exp(-(now - entry.to) / OFFSET_BACK))
		}, 0)
	}
	/**
	 * The IR command for Sensibo's current state reaches the AC, unless the injector loses it
	 * @param {Object} pod
	 * @param {number} now
	 */
	const sendIr = (pod, now) => {
		const kind = pod.sensibo.on ? 'start' : 'stop'
		const loss = missed.find(entry => {
			return entry.pod === pod.index && entry.kind === kind && entry.from <= now && entry.count > 0
		})

		if (loss) {
			loss.count--
			loss.lostAt ??= now

			return
		}

		pod.physical = {
			on: pod.sensibo.on,
			mode: pod.sensibo.mode,
			fanLevel: pod.sensibo.fanLevel
		}
	}
	/**
	 * Sensibo takes a new AC state (from the plugin, Climate React or the user) and sends it by IR, which may be lost
	 * @param {Object} pod
	 * @param {boolean} on
	 * @param {null|string} mode
	 * @param {string} source
	 * @param {number} now
	 * @param {null|string} fanLevel  the fan level the command carries; null keeps the AC's
	 */
	const setAc = (pod, on, mode, source, now, fanLevel) => {
		const was = pod.sensibo
		const newMode = on ? mode : was.mode
		const newFan = fanLevel ?? was.fanLevel

		if (was.on && (!on || newMode !== was.mode)) {
			const since = pod.runStart ?? now
			const during = pod.readings.filter(reading => {
				return reading.time >= since && reading.time <= now
			}).map(reading => {
				return reading.value
			})
			const first = during[0]

			pod.ends.push({
				time: now,
				mode: was.mode,
				source,
				since,
				// How far the run moved the room its way: a starved run opens no gap
				progress: first === undefined ? 0 : was.mode === 'HEAT' ? Math.max(...during) - first : first - Math.min(...during),
				readings: during.length,
				// The direction AUTO had armed when it ended: only a short run against it opens the 15 minute gap
				armed: pod.memory.direction
			})
			pod.runStart = null
		}

		if (on && (!was.on || newMode !== was.mode)) {
			pod.starts.push({
				time: now,
				mode: newMode,
				source,
				fanLevel: newFan,
				// The reading the start acted on: Climate React's crossing, or the plugin's step
				room: source === 'climateReact' ? pod.readings[pod.readings.length - 1]?.value : pod.stepRoom,
				range: rangeOf(pod),
				auto: pod.active && pod.auto,
				// Another pod ran the opposite mode, as Sensibo reports it, when this one started
				opposed: pods.some(other => {
					return other !== pod && other.sensibo.on && other.sensibo.mode === opposite(newMode)
				}),
				// Those pods
				opposedBy: pods.filter(other => {
					return other !== pod && other.sensibo.on && other.sensibo.mode === opposite(newMode)
				}).map(other => {
					return other.index
				}),
				// The plugin runs this pod (AUTO or manual COOL/HEAT)
				managed: pod.active && (pod.auto || !!pod.manualMode),
				// A Climate React start in a mode this pod's last step already saw blocked by another pod (sharedOutdoorUnit)
				// while wanting a setup able to start it (a write that failed or a plugin outage is not the plugin's choice)
				blockedSeen: source === 'climateReact' && pod.blockedSeen.has(newMode)
			})
			pod.runStart = now
		}

		const changed = on !== was.on || newMode !== was.mode

		pod.sensibo = {
			...was,
			on,
			mode: newMode,
			fanLevel: newFan,
			changedAt: changed ? now : was.changedAt
		}

		// A newer change by anyone else ends what repeatClimateReactAction would repeat
		if (source === 'climateReact' && changed) {
			pod.climateReactChange = {
				time: now,
				done: false
			}
		} else if (changed) {
			pod.climateReactChange = null
		}

		sendIr(pod, now)
	}
	/**
	 * The Climate React setup Sensibo holds once the sender's write for what AUTO wants lands: the wanted setup, or for a
	 * disable the setup it held, disabled (Sensibo keeps the thresholds)
	 * @param {Object} pod
	 * @param {Object} wanted  wanted.climateReact
	 * @param {(mode: string) => null|string} fanFor  the fan level a state that runs the AC in `mode` carries
	 * @returns {null|Object}
	 */
	const climateReactSetup = (pod, wanted, fanFor) => {
		if (!wanted.enabled) {
			return pod.sensibo.climateReact
				? {
						...pod.sensibo.climateReact,
						enabled: false
					}
				: null
		}

		const states = Object.entries(climateReactStates(wanted)).map(([key, state]) => {
			return [key, state?.on
				? {
						...state,
						fanLevel: fanFor(state.mode)
					}
				: state]
		})

		return {
			enabled: true,
			low: wanted.low,
			high: wanted.high,
			...Object.fromEntries(states),
			direction: wanted.direction
		}
	}
	/**
	 * Whether a command to a pod fails now (429)
	 * @param {Object} pod
	 * @param {'ac'|'climateReact'} kind
	 * @param {number} now
	 * @returns {boolean}
	 */
	const fails = (pod, kind, now) => {
		const rate = options.failures.filter(entry => {
			return (entry.pod === undefined || entry.pod === pod.index) && entry.kinds.includes(kind) && now >= entry.from && now < entry.to
		}).reduce((most, entry) => {
			return Math.max(most, entry.rate)
		}, 0)

		return rate > 0 && failRandom() < rate
	}
	/**
	 * The other pods as the plugin sees them (OtherPod)
	 * @param {Object} pod
	 * @returns {Object[]}
	 */
	const othersOf = pod => {
		return pods.filter(other => {
			return other !== pod
		}).map(other => {
			return {
				id: `pod${other.index}`,
				name: `pod ${other.index}`,
				on: other.sensibo.on,
				mode: other.sensibo.mode,
				changedAt: other.sensibo.changedAt ?? null,
				climateReact: other.sensibo.climateReact,
				armed: other.active && other.auto ? other.memory.direction : null
			}
		})
	}
	/**
	 * Manual COOL/HEAT's Climate React as StateManager.updateClimateReact writes it: pinned to the mode at the target,
	 * without its start side while the policy holds the mode (sharedOutdoorUnit)
	 * @param {Object} pod
	 * @returns {Object}  a WantedClimateReact
	 */
	const manualClimateReact = pod => {
		return {
			enabled: true,
			direction: pod.manualMode,
			stopOnly: pod.memory.manualHold === pod.manualMode,
			...climateReactThresholds(pod.manualMode, pod.manualTarget, settings.thresholds)
		}
	}
	/**
	 * The modes a step saw blocked by another pod running the opposite one (sharedOutdoorUnit) while it wanted a Climate
	 * React setup able to start them
	 * @param   {Object}  observation
	 * @param   {Object}  wanted
	 * @returns {Set<string>}
	 */
	const blockedModes = (observation, wanted, pod) => {
		const setup = wanted.climateReact ?? (pod.active && !pod.auto && pod.manualMode ? manualClimateReact(pod) : null)

		return new Set(!settings.sharedOutdoorUnit || !setup?.enabled || setup.stopOnly
			? []
			: observation.otherPods.filter(other => {
					return other.on && other.mode === opposite(setup.direction)
				}).map(() => {
					return setup.direction
				}))
	}
	/**
	 * Climate React as Sensibo runs it when an enabled setup is written: the latest reading already past a threshold acts
	 * at once (seen live on 9 Dec: a setup written with the room past its line started the AC the same second); applied
	 * at the end of the refresh that wrote it
	 * @param {Object} pod
	 * @param {number} now
	 */
	const climateReactOnWrite = (pod, now) => {
		const setup = pod.sensibo.climateReact
		const value = pod.readings[pod.readings.length - 1]?.value

		if (!setup?.enabled || value === undefined) {
			return
		}

		const state = value < setup.low ? setup.lowState : value > setup.high ? setup.highState : null

		if (state && (state.on !== pod.sensibo.on || (state.on && state.mode !== pod.sensibo.mode))) {
			setAc(pod, state.on, state.mode, 'climateReact', now, state.fanLevel ?? null)
		}
	}
	/**
	 * Whether the sender sends this command now: a new wanted state at once, the same one again after 3 minutes
	 * @param {Object} pod
	 * @param {'ac'|'climateReact'} kind
	 * @param {string} key
	 * @param {number} now
	 * @returns {boolean}
	 */
	const due = (pod, kind, key, now) => {
		const last = pod.attempts[kind]

		if (last && last.key === key && now - last.time < RESEND) {
			return false
		}

		pod.attempts[kind] = {
			key,
			time: now
		}

		return true
	}
	/**
	 * The sender: only what differs from what Sensibo reports (Climate React by climateReactMatches), Climate React
	 * first; each command can fail. A disable AUTO wants retried every refresh skips the 3 minute wait.
	 * @param {Object} pod
	 * @param {Object} wanted
	 * @param {number} now
	 * @param {(mode: string) => null|string} fanFor  AUTO's fan level for a run in `mode`
	 */
	const send = (pod, wanted, now, fanFor) => {
		const climateReactWanted = wanted.climateReact

		if (climateReactWanted !== null && !climateReactMatches(pod.sensibo.climateReact, climateReactWanted, settings.thresholds.usesFahrenheit)) {
			const setup = climateReactSetup(pod, climateReactWanted, fanFor)
			const key = JSON.stringify(climateReactWanted)
			const everyRefresh = !climateReactWanted.enabled && wanted.climateReactEveryRefresh

			if (everyRefresh || due(pod, 'climateReact', key, now)) {
				// Rev 16 item 57: Sensibo may reject a start side of null
				const rejected = options.rejectStopOnly && climateReactWanted.enabled && climateReactWanted.stopOnly
				const ok = !rejected && !fails(pod, 'climateReact', now)

				// Rev 17 item 69: the sender tells the next step
				if (rejected) {
					pod.stopOnlyRejected = true
				}

				pod.sends.push({
					time: now,
					what: climateReactWanted.enabled
						? `climateReact ${climateReactWanted.direction}${climateReactWanted.stopOnly ? ' stop-only' : ''}`
						: 'climateReact off',
					ok,
					latched: pod.memory.offLatch
				})

				if (ok) {
					pod.sensibo = {
						...pod.sensibo,
						climateReact: setup
					}
					pod.climateReactWritten = true
				}
			}
		}

		const ac = wanted.ac

		if (ac !== null && (ac.on !== pod.sensibo.on || (ac.on && ac.mode !== pod.sensibo.mode))) {
			if (due(pod, 'ac', JSON.stringify(ac), now)) {
				const ok = !fails(pod, 'ac', now)

				pod.sends.push({
					time: now,
					what: ac.on ? `on ${ac.mode}` : 'off',
					ok,
					latched: pod.memory.offLatch
				})

				if (ok) {
					setAc(pod, ac.on, ac.mode, 'plugin', now, ac.on ? fanFor(ac.mode) : null)
				}
			}
		} else if ((wanted.force === 'off' && !pod.sensibo.on) || (wanted.force === 'start' && pod.sensibo.on)) {
			const ok = !fails(pod, 'ac', now)

			pod.sends.push({
				time: now,
				what: `force ${wanted.force}`,
				ok
			})
			pod.forces.push({
				time: now,
				what: wanted.force
			})

			if (ok) {
				sendIr(pod, now)
			}
		}
	}
	/**
	 * Climate React as Sensibo runs it: only a crossing of a threshold acts
	 * @param {Object} pod
	 * @param {number} previous
	 * @param {number} value
	 * @param {number} now
	 */
	const climateReact = (pod, previous, value, now) => {
		const setup = pod.sensibo.climateReact

		if (!setup?.enabled || previous === undefined) {
			return
		}

		let state = null

		if (previous >= setup.low && value < setup.low) {
			state = setup.lowState
		} else if (previous <= setup.high && value > setup.high) {
			state = setup.highState
		}

		if (state && (state.on !== pod.sensibo.on || (state.on && state.mode !== pod.sensibo.mode))) {
			setAc(pod, state.on, state.mode, 'climateReact', now, state.fanLevel ?? null)
		}
	}
	/**
	 * User actions due now
	 * @param {Object} pod
	 * @param {number} now
	 */
	const userActions = (pod, now) => {
		for (const action of actions) {
			if (action.done || action.pod !== pod.index) {
				continue
			}

			const due = action.when ? action.when(pod, now) : now >= action.time

			if (!due) {
				continue
			}

			action.done = true
			action.firedAt = now

			if (action.action === 'target') {
				pod.target = action.value
				pod.pendingUserTransition = true
			} else if (action.action === 'activeOff') {
				// StateHandler sends off and Climate React off for the user; either can fail
				pod.active = false
				pod.activeOffAt = now

				if (pod.sensibo.climateReact?.enabled && !fails(pod, 'climateReact', now)) {
					pod.sensibo = {
						...pod.sensibo,
						climateReact: {
							...pod.sensibo.climateReact,
							enabled: false
						}
					}
				}

				if (pod.sensibo.on && !fails(pod, 'ac', now)) {
					setAc(pod, false, null, 'user', now, null)
				}
			} else if (action.action === 'activeOn') {
				pod.active = true
				pod.activeOffAt = null
				pod.pendingUserTransition = true

				// AUTO switched back on: its fan is chosen afresh (resetFanSwing)
				if (pod.auto) {
					pod.fanChoice = {}
				}
			} else if (action.action === 'manual') {
				// As shipped: the AC on in the mode, Climate React pinned to it at the pod's target; either can fail
				// HEAT starts from heat-to, COOL from cool-to (AutoClimateReact.selectManual)
				const running = pod.sensibo.on ? pod.sensibo.mode : null
				// sharedOutdoorUnit: the plugin steps at once (stepNow) and holds the start; StateHandler's command goes out
				// as off in the mode
				const held = startBlocked(action.value, running, othersOf(pod), settings.sharedOutdoorUnit)

				pod.auto = false
				pod.manualMode = action.value
				pod.manualTarget = action.value === 'HEAT' ? rangeOf(pod).low : rangeOf(pod).high
				pod.memory = {
					...pod.memory,
					manualHold: held ? action.value : null
				}
				pod.manualBlocked = held
				// The user's own pick: exempt from the gap like a user transition
				pod.userTransitions.push(now)

				if (!fails(pod, 'climateReact', now)) {
					pod.sensibo = {
						...pod.sensibo,
						climateReact: climateReactSetup(pod, manualClimateReact(pod), () => {
							return null
						})
					}
				}

				if ((!held || pod.sensibo.on) && !fails(pod, 'ac', now)) {
					setAc(pod, !held, action.value, 'user', now, null)
				}
			} else if (action.action === 'auto') {
				pod.auto = true
				pod.manualMode = null
				pod.pendingUserTransition = true
				// AUTO picked again: its fan is chosen afresh (resetFanSwing)
				pod.fanChoice = {}
			} else if (action.action === 'remote') {
				// Outside HomeKit: no user transition
				if (action.value.via === 'app') {
					setAc(pod, action.value.on, action.value.mode, 'remote', now, null)
				} else {
					pod.physical = {
						...pod.physical,
						on: action.value.on,
						mode: action.value.mode
					}
				}
			} else if (action.action === 'restart') {
				// The plugin restarts: every pod resumes from its last save, after 2 minutes down
				for (const each of pods) {
					const lost = !!action.value?.lost
					const saved = !lost && each.saved
						? each.saved
						: {
								time: now,
								json: 'null'
							}
					const memory = JSON.parse(saved.json)
					// state.direction is written on every step: a lost memory still has it
					const direction = memory ? legacyDirection(memory) : lost ? legacyDirection(each.memory) : null

					// state.lastMode survives too (rev 17 item 66b)
					each.memory = migrateMemory(memory, direction, each.lastMode, now + 2 * MINUTE)
					each.skipUntil = now + 2 * MINUTE
					each.firstStep = true
					each.attempts = {
						ac: null,
						climateReact: null
					}
					each.restarts.push({
						time: now,
						savedAge: now - saved.time
					})
				}
			}
		}
	}
	/**
	 * repeatClimateReactAction: at the first refresh 45 s after a Climate React change that nothing changed since, the
	 * plugin re-sends Sensibo's state that many times; each re-send is dropped at fire time if the AUTO sender sent the
	 * AC anything in this refresh, or if AUTO wants the AC otherwise. Each can fail.
	 * @param {Object} pod
	 * @param {Object} wanted
	 * @param {Object[]} sentNow  the AUTO sender's sends in this refresh
	 * @param {number} now
	 */
	const repeat = (pod, wanted, sentNow, now) => {
		const change = pod.climateReactChange

		if (!options.repeatClimateReactAction || !change || change.done || now - change.time < REPEAT_MIN_GAP) {
			return
		}

		change.done = true

		for (let index = 0; index < options.repeatClimateReactAction; index++) {
			const sentAc = sentNow.some(sent => {
				return !sent.what.startsWith('climateReact')
			})
			const differs = wanted.ac !== null && (wanted.ac.on !== pod.sensibo.on || (wanted.ac.on && wanted.ac.mode !== pod.sensibo.mode))

			if (sentAc || differs) {
				pod.repeats.push({
					time: now,
					dropped: true
				})

				continue
			}

			const ok = !fails(pod, 'ac', now)

			pod.repeats.push({
				time: now,
				dropped: false,
				ok
			})

			if (ok) {
				sendIr(pod, now)
			}
		}
	}
	/**
	 * settlePause: once a reading taken after the pod's return is visible (seen 2 minutes late, without a draw, so the
	 * readings and lags stay those of the other variants), the plugin disables the pod's Climate React until Sensibo
	 * reports it off
	 * @param {Object} pod
	 * @param {Object} outage
	 * @param {number} now
	 */
	const pauseClimateReact = (pod, outage, now) => {
		const back = pod.readings.some(reading => {
			return reading.time >= outage.to && reading.time <= now - (MIN_LAG + MAX_LAG) / 2
		})

		if (!back || !pod.sensibo.climateReact?.enabled || !due(pod, 'climateReact', 'settle pause', now)) {
			return
		}

		const ok = !fails(pod, 'climateReact', now)

		pod.sends.push({
			time: now,
			what: 'climateReact off (settle)',
			ok,
			latched: false
		})

		if (ok) {
			pod.sensibo = {
				...pod.sensibo,
				climateReact: {
					...pod.sensibo.climateReact,
					enabled: false
				}
			}
		}
	}
	/**
	 * One plugin refresh for a pod: observe, step, send
	 * @param {Object} pod
	 * @param {number} now
	 */
	const refresh = (pod, now) => {
		const lag = MIN_LAG + lagRandom() * (MAX_LAG - MIN_LAG)
		const reading = pod.readings.filter(seen => {
			return seen.time <= now - lag
		}).pop()
		const outage = lastOutage(pod, now)

		// Back from an outage, the pod counts as online at its first reading taken after it
		if (!reading || (outage && reading.time < outage.to)) {
			return
		}

		if (outage && options.settleWindow && !outage.resumed) {
			outage.resumed = true
			pod.memory = resumeAfterOutage(pod.memory, now)
		}

		const userTransition = pod.pendingUserTransition && pod.active && pod.auto

		pod.pendingUserTransition = false

		const firstStep = pod.firstStep

		pod.firstStep = false

		if (userTransition) {
			pod.userTransitions.push(now)
		}

		pod.stepRoom = reading.value
		const observe = () => {
			return {
				active: pod.active,
				auto: pod.auto,
				podId: `pod${pod.index}`,
				manualMode: pod.manualMode,
				manualTarget: pod.manualTarget,
				range: rangeOf(pod),
				room: reading.value,
				readingTime: reading.time,
				userTransition,
				firstStep,
				// The Reported typedef: the setup Sensibo holds, with its real thresholds
				reported: {
					on: pod.sensibo.on,
					mode: pod.sensibo.mode,
					climateReact: pod.sensibo.climateReact,
					climateReactEnabled: !!pod.sensibo.climateReact?.enabled,
					changedAt: pod.sensibo.changedAt ?? null
				},
				// Pods refresh 15 s apart in one 90 s cycle: the others' latest step counts as earlier in this pass
				otherPods: othersOf(pod)
			}
		}
		let observation = observe()
		const before = legacyDirection(pod.memory)
		const runningBefore = pod.memory.acRun?.mode ?? null
		let result = step(pod.memory, observation, settings, now)

		pod.blockedSeen = blockedModes(observation, result.wanted, pod)

		pod.memory = result.memory

		const after = legacyDirection(pod.memory)

		if (before && after && before !== after) {
			pod.flips.push({
				time: now,
				to: after
			})
		}

		for (const event of result.events) {
			pod.eventCounts[event.type] = (pod.eventCounts[event.type] ?? 0) + 1

			if (event.type === 'lastMode') {
				pod.lastMode = event.to
			}

			if (event.type === 'side') {
				pod.phases.push({
					time: now,
					...event
				})
			}

			if (event.type === 'wouldForce' || event.type === 'force') {
				pod.wouldForces.push({
					time: now,
					...event
				})
			}
		}

		// Saved at least every 15 minutes, and on every side change or AC start or stop
		const changed = result.events.some(event => {
			return event.type === 'side'
		}) || (pod.memory.acRun?.mode ?? null) !== runningBefore

		if (!pod.saved || changed || now - pod.saved.time >= SAVE) {
			pod.saved = {
				time: now,
				// As the plugin saves it: without the estimates that no longer count
				json: JSON.stringify(persistedMemory(pod.memory, now))
			}
		}

		pod.wantedLog.push({
			time: now,
			// The room itself and the reading the step saw
			air: pod.air,
			room: reading.value,
			wanted: result.wanted,
			userTransition,
			direction: pod.memory.direction
		})
		const sentBefore = pod.sends.length
		const auto = pod.active && pod.auto

		// endFanSwingRuns: a mode AUTO no longer runs in chooses its fan again next time
		if (auto) {
			const live = [pod.memory.direction]

			for (const mode of Object.keys(pod.fanChoice)) {
				if (!live.includes(mode)) {
					delete pod.fanChoice[mode]
				}
			}
		}

		// runFanSwing: chosen once at the run's first write, from the latest reading, by the shipped selection
		const fanFor = mode => {
			if (!auto) {
				return null
			}

			if (!(mode in pod.fanChoice)) {
				pod.fanChoice[mode] = autoFanLevel(options.fan.autoFanSpeed, FAN_LEVELS, reading.value, mode === 'HEAT' ? rangeOf(pod).low : rangeOf(pod).high)
			}

			return pod.fanChoice[mode]
		}
		const manual = pod.active && !pod.auto && pod.manualMode ? pod.manualMode : null

		if (result.events.some(event => {
			return event.type === 'group' || event.type === 'hold'
		}) || (manual && pod.memory.manualHold === manual)) {
			pod.heldSteps++
		}

		// Manual COOL/HEAT: Climate React written again (StateManager.updateClimateReact) on a hold or release, or while
		// Sensibo does not have it (resendClimateReactIfNeeded, every 3 minutes)
		if (manual && !climateReactMatches(pod.sensibo.climateReact, manualClimateReact(pod), settings.thresholds.usesFahrenheit)) {
			const wantedSetup = manualClimateReact(pod)
			const holdChanged = result.events.some(event => {
				return event.type === 'hold' || event.type === 'release'
			})

			if (holdChanged || due(pod, 'climateReact', JSON.stringify(wantedSetup), now)) {
				const ok = !fails(pod, 'climateReact', now)

				pod.sends.push({
					time: now,
					what: `climateReact ${manual} manual${wantedSetup.stopOnly ? ' stop-only' : ''}`,
					ok,
					latched: false
				})

				if (ok) {
					pod.sensibo = {
						...pod.sensibo,
						climateReact: climateReactSetup(pod, wantedSetup, () => {
							return null
						})
					}
					pod.climateReactWritten = true
				}
			}
		}

		send(pod, result.wanted, now, fanFor)

		// sharedOutdoorUnit in manual COOL/HEAT: once the other pods no longer run the opposite mode, a room still short of
		// its stop line is started in this refresh (unless the command failed)
		const blockedNow = !!manual && startBlocked(manual, pod.sensibo.on ? pod.sensibo.mode : null, othersOf(pod), settings.sharedOutdoorUnit)

		if (manual && pod.manualBlocked && !blockedNow && !(pod.sensibo.on && pod.sensibo.mode === manual)) {
			const stop = climateReactThresholds(manual, pod.manualTarget, settings.thresholds).stop
			const short = manual === 'HEAT' ? reading.value < stop - 1e-9 : reading.value > stop + 1e-9
			const failed = pod.sends.slice(sentBefore).some(sent => {
				return !sent.ok
			})

			if (short && !failed && now - reading.time <= 10 * MINUTE) {
				pod.lateReleases.push({
					time: now,
					mode: manual,
					room: reading.value
				})
			}
		}

		pod.manualBlocked = blockedNow

		// AutoClimateReact.onRefresh: a write that landed is assumed in Sensibo's report and the policy steps once more
		if (pod.sends.slice(sentBefore).some(sent => {
			return sent.ok
		})) {
			observation = {
				...observe(),
				userTransition: false,
				firstStep: false
			}
			result = step(pod.memory, observation, settings, now)
			pod.blockedSeen = blockedModes(observation, result.wanted, pod)
			pod.memory = result.memory
			send(pod, result.wanted, now, fanFor)
		}

		pod.lastWanted = result.wanted
		repeat(pod, result.wanted, pod.sends.slice(sentBefore), now)

		// Sensibo acts on an enabled Climate React write before the plugin's AC write that follows it lands: the plugin
		// decided without that action (its report predates it), and its own AC write, when it sent one, comes last
		if (pod.climateReactWritten) {
			pod.climateReactWritten = false

			if (!pod.sends.slice(sentBefore).some(sent => {
				return sent.ok && !sent.what.startsWith('climateReact')
			})) {
				climateReactOnWrite(pod, now)
			}
		}

		// The range model asks to start within one refresh once the room is past a line: unless the wait runs, Sensibo
		// changed the AC after the reading, another pod runs the other way (sharedOutdoorUnit), or Climate React for that
		// side has not landed (a failed write)
		const lines = rangeThresholds('HEAT', rangeOf(pod), settings.thresholds)
		const past = reading.value < lines.low - 1e-9 ? 'HEAT' : reading.value > lines.high + 1e-9 ? 'COOL' : null

		if (past && pod.active && pod.auto && !(pod.sensibo.on && pod.sensibo.mode === past)) {
			const behind = observation.reported.changedAt !== null && observation.reported.changedAt > reading.time
			const outdoorBusy = settings.sharedOutdoorUnit && observation.otherPods.some(other => {
				return other.on && other.mode === opposite(past)
			})
			const setUp = !pod.sensibo.climateReact?.enabled || climateReactMatches(pod.sensibo.climateReact, {
				enabled: true,
				direction: past,
				stopOnly: false,
				low: lines.low,
				high: lines.high
			}, settings.thresholds.usesFahrenheit)
			const allowed = startAllowed(pod.memory, past, observation.reported, settings.switchDelay, now)

			if (!behind && !outdoorBusy && setUp && allowed && !(result.wanted.ac?.on && result.wanted.ac.mode === past)) {
				pod.lateStarts.push({
					time: now,
					room: reading.value
				})
			}
		}

		// Rules 1 and 2: a run in AUTO is asked to stop once the room reaches its far line (unless Sensibo changed the AC
		// after the reading)
		const runningMode = pod.sensibo.on && (pod.sensibo.mode === 'HEAT' || pod.sensibo.mode === 'COOL') ? pod.sensibo.mode : null
		const reached = runningMode === 'HEAT' ? reading.value >= lines.high - 1e-9 : runningMode === 'COOL' ? reading.value <= lines.low + 1e-9 : false
		const behindStop = observation.reported.changedAt !== null && observation.reported.changedAt > reading.time

		if (reached && pod.active && pod.auto && !behindStop && result.wanted.ac?.on) {
			pod.lateStops.push({
				time: now,
				mode: runningMode,
				room: reading.value
			})
		}
	}
	const end = START + options.hours * HOUR

	for (let now = START; now <= end; now += TICK) {
		// The outdoor unit works for the majority of the ACs running; the others get nothing
		const running = pods.filter(pod => {
			return pod.physical.on && (pod.physical.mode === 'COOL' || pod.physical.mode === 'HEAT')
		})
		const heating = running.filter(pod => {
			return pod.physical.mode === 'HEAT'
		}).length
		const cooling = running.length - heating

		if (heating > cooling) {
			outdoorMode = 'HEAT'
		} else if (cooling > heating) {
			outdoorMode = 'COOL'
		} else if (!running.length) {
			outdoorMode = null
		} else if (outdoorMode === null) {
			outdoorMode = running[0].physical.mode
		}

		const hours = TICK / HOUR
		const drift = options.baseDrift
			? options.baseDrift.amplitude * Math.sin(2 * Math.PI * (now - START) / HOUR / options.baseDrift.periodHours)
			: 0
		const ramped = (options.baseRamps ?? []).reduce((sum, ramp) => {
			return sum + ramp.delta * Math.min(Math.max((now - ramp.from) / (ramp.hours * HOUR), 0), 1)
		}, 0)
		const exchanged = pods.map(pod => {
			return couplings.reduce((sum, rate, pair) => {
				const other = pair === pod.index ? pods[pair + 1] : pair + 1 === pod.index ? pods[pair] : null

				return other ? sum + rate * (other.air - pod.air) : sum
			}, 0)
		})

		for (const pod of pods) {
			const heatingMode = pod.physical.mode === 'HEAT'

			// brokenThermostat off: the AC's own thermostat idles the compressor around its setpoint
			if (options.acThermostat && pod.physical.on && (heatingMode || pod.physical.mode === 'COOL')) {
				const setpoint = pod.active && pod.auto
					? heatingMode ? rangeOf(pod).high : rangeOf(pod).low
					: heatingMode ? rangeOf(pod).low : rangeOf(pod).high
				const past = (heatingMode ? 1 : -1) * (pod.air + options.acThermostat.bias - setpoint)

				if (past >= AC_HYSTERESIS) {
					pod.compressorIdle = true
				} else if (past <= -AC_HYSTERESIS) {
					pod.compressorIdle = false
				}
			} else {
				pod.compressorIdle = false
			}

			const served = pod.physical.on && pod.physical.mode === outdoorMode && !pod.compressorIdle
			const power = served ? (heatingMode ? 1 : -1) * pod.room.power * FAN_POWER[pod.physical.fanLevel] : 0
			// A pulse's rate is set for the abstract room. Sun and AC both heat the air, so a room converts it by its own
			// air's heat per °C, which its AC power carries: the same sun is the same share of the AC in every room
			const pulse = options.pulses.filter(entry => {
				return entry.pod === pod.index && now >= entry.from && now < entry.to
			}).reduce((sum, entry) => {
				return sum + entry.rate
			}, 0) * pod.room.power / AC_POWER
			const door = options.doors.some(entry => {
				return entry.pod === pod.index && now >= entry.from && now < entry.to
			})
				? (DOOR_OUTSIDE - pod.air) / DOOR_HOURS
				: 0

			stepRoom(pod.room, pod, pod.base + drift + ramped, [power, pulse, door, exchanged[pod.index]], hours)
		}

		// Readings, staggered by 15 s per pod; Climate React acts on them in Sensibo at once
		for (const pod of pods) {
			if ((now - START - pod.index * TICK) % READING !== 0 || now - START < pod.index * TICK) {
				continue
			}

			const outage = lastOutage(pod, now)

			if (outage && now < outage.to) {
				continue
			}

			if ((options.silences ?? []).some(entry => {
				return entry.pod === pod.index && now >= entry.from && now < entry.to
			})) {
				continue
			}

			const jitter = (random() * 2 - 1) * 0.1
			const settling = !outage
				? 0
				: options.outageTau
					? SLOW_OUTAGE_BIAS * Math.exp(-(now - outage.to) / options.outageTau)
					: OUTAGE_BIAS * Math.max(0, 1 - (now - outage.to) / OUTAGE_SETTLE)
			const value = Math.round((pod.air + jitter + readingOffset(pod, now) + settling) * 10) / 10
			const previous = pod.readings[pod.readings.length - 1]?.value

			pod.readings.push({
				time: now,
				value,
				air: pod.air,
				on: pod.physical.on,
				mode: pod.physical.mode,
				compressorIdle: pod.compressorIdle,
				// On in a mode the shared outdoor unit is not serving
				unserved: pod.physical.on && (pod.physical.mode === 'HEAT' || pod.physical.mode === 'COOL') && pod.physical.mode !== outdoorMode,
				fanLevel: pod.physical.fanLevel,
				target: pod.target,
				auto: pod.active && pod.auto
			})
			climateReact(pod, previous, value, now)
		}

		// Refreshes, out of phase with the readings
		for (const pod of pods) {
			if ((now - START - pod.index * TICK - REFRESH_OFFSET) % READING !== 0 || now - START < pod.index * TICK + REFRESH_OFFSET) {
				continue
			}

			userActions(pod, now)

			const outage = options.outages.some(entry => {
				return now >= entry.from && now < entry.to
			})
			const podOutage = lastOutage(pod, now)
			const away = podOutage !== undefined && now < podOutage.to + (options.settleWindow ? SETTLE_WINDOW : 0)

			if (!outage && away && options.settlePause && now >= podOutage.to) {
				pauseClimateReact(pod, podOutage, now)
			}

			if (!outage && !away && now >= pod.skipUntil) {
				refresh(pod, now)
			}
		}
	}

	return {
		pods,
		missed,
		actions,
		settings,
		options
	}
}

/**
 * Starts in one mode while AUTO is on within switchDelay of a run in the other ending, with no run in the same mode
 * between them (rule 4: the user's own changes do not skip it)
 * @param {Object} pod
 * @param {string[]} sources  which starts count: 'plugin', 'climateReact'
 * @param {number} switchDelay  milliseconds
 * @returns {Object[]}
 */
export function gapViolations(pod, sources, switchDelay) {
	return pod.starts.filter(start => {
		return start.auto && sources.includes(start.source) && pod.ends.some(end => {
			return end.mode === opposite(start.mode) && end.time <= start.time && start.time - end.time < switchDelay
				&& !pod.ends.some(between => {
					return between.mode === start.mode && between.time >= end.time && between.time <= start.time
				})
		})
	})
}

/**
 * Starts while AUTO is on with the room not past that mode's line (rules 1-3): HEAT at or above the bottom, COOL at or
 * below the top
 * @param {Object} pod
 * @param {string[]} sources
 * @returns {Object[]}
 */
export function startsInsideRange(pod, sources) {
	return pod.starts.filter(start => {
		return start.auto && sources.includes(start.source) && Number.isFinite(start.room)
			&& (start.mode === 'HEAT' ? start.room >= start.range.low - 1e-9 : start.room <= start.range.high + 1e-9)
	})
}

/**
 * Plugin sends after a user Active off (that is still in effect), other than the latch repeating the user's own off
 * (AC off, Climate React off) while it holds, which a failed user command needs
 * @param {Object} pod
 * @returns {Object[]}
 */
export function sendsAfterActiveOff(pod) {
	return pod.activeOffAt === null
		? []
		: pod.sends.filter(send => {
				return send.time >= pod.activeOffAt && !(send.latched && (send.what === 'off' || send.what === 'climateReact off'))
			})
}

/**
 * The largest number of HEAT/COOL flips in any 24 h window
 * @param {Object} pod
 * @returns {number}
 */
export function maxFlipsPerDay(pod) {
	return pod.flips.reduce((max, flip) => {
		const inDay = pod.flips.filter(other => {
			return other.time >= flip.time && other.time < flip.time + 24 * HOUR
		}).length

		return Math.max(max, inDay)
	}, 0)
}

/**
 * HEAT/COOL flips that came less than `window` after the previous one
 * @param {Object} pod
 * @param {number} window
 * @returns {Object[]}
 */
export function rapidFlips(pod, window) {
	return pod.flips.filter((flip, index) => {
		return index > 0 && flip.time - pod.flips[index - 1].time < window
	})
}

/**
 * When a pod settled back in `direction` for good after leaving it at or after `from`: milliseconds after `end`, 0 if
 * it never left, Infinity if it never came back
 * @param {Object} pod
 * @param {number} from
 * @param {number} end
 * @param {string} direction
 * @returns {number}
 */
export function settledAfter(pod, from, end, direction) {
	const flips = pod.flips.filter(flip => {
		return flip.time >= from
	})

	if (!flips.length) {
		return 0
	}

	const last = flips[flips.length - 1]

	return last.to === direction ? last.time - end : Infinity
}
