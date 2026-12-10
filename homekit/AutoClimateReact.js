import {
	climateReactMatches, climateReactStates, legacyDirection, migrateMemory, persistedMemory, resumeAfterOutage, startBlocked, step
} from './autoPolicy.js'
import {
	climateReactThresholds, rangeThresholds, targetFromThresholds, thresholdSettings
} from './climateReactThresholds.js'
import {
	sensiboFormattedACState, sensiboFormattedClimateReactState
} from './StateHandler.js'
import {
	autoFanLevel, autoSwingPosition, quietFanLevel
} from '../sensibo/fanSwing.js'

const MINUTE = 60 * 1000
// What Sensibo does not have (a send failed, e.g. during a 429 outage) is sent again this often; after
// RESEND_BACKOFF_AFTER_MILLISECONDS of mismatch, every RESEND_BACKOFF_MILLISECONDS
const RESEND_MILLISECONDS = 3 * MINUTE
const RESEND_BACKOFF_AFTER_MILLISECONDS = 30 * MINUTE
const RESEND_BACKOFF_MILLISECONDS = 15 * MINUTE
// Manual COOL/HEAT (alpha.16/17): Climate React refused this long, then HomeKit is moved back to what Sensibo has
const RESEND_GIVE_UP_MILLISECONDS = 30 * MINUTE
// The policy memory is saved at least this often, and at once on side changes, AC starts and stops, user changes
// and forces
const SAVE_MILLISECONDS = 15 * MINUTE
// Events that repeat on every refresh while their condition holds: logged only when they change
const DEDUPED_EVENTS = new Set(['wait', 'group'])
// autoModeSwitchDelay's default, minutes
const SWITCH_DELAY_MINUTES = 15
// AUTO's range ends are at least this far apart, °C
const MIN_RANGE = 1
const ARM_FORCES_DEFAULT = {
	off: true,
	start: false
}

/**
 * @typedef {import('./autoPolicy.js').Memory} Memory
 * @typedef {import('./autoPolicy.js').Wanted} Wanted
 * @typedef {import('./autoPolicy.js').WantedClimateReact} WantedClimateReact
 * @typedef {import('./autoPolicy.js').Reported} Reported
 * @typedef {import('./autoPolicy.js').ClimateReactSetup} ClimateReactSetup
 * @typedef {import('./autoPolicy.js').PolicyEvent} PolicyEvent
 */

/**
 * @param   {unknown}  value
 * @returns {value is 'COOL'|'HEAT'}
 */
function isDirection(value) {
	return value === 'COOL' || value === 'HEAT'
}

/**
 * The armForces setting: which force-sends for a missed IR command are sent (the others are only logged). Missing, it
 * is the shipping default (force-off armed, force-start log-only); anything else must be {off: boolean, start: boolean}
 * @param   {unknown}  value  config['armForces']
 * @returns {{off: boolean, start: boolean}}
 * @throws  {Error}            on a value of the wrong shape, so a bad config stops the plugin before it sends anything
 */
export function parseArmForces(value) {
	if (value === undefined) {
		return { ...ARM_FORCES_DEFAULT }
	}

	/** @type {any} */
	const forces = value

	if (!forces || typeof forces !== 'object' || Array.isArray(forces) || typeof forces.off !== 'boolean'
		|| typeof forces.start !== 'boolean' || Object.keys(forces).some(key => {
		return key !== 'off' && key !== 'start'
	})) {
		throw new Error(`armForces must be {"off": true|false, "start": true|false}, got ${JSON.stringify(value)}`)
	}

	return {
		off: forces.off,
		start: forces.start
	}
}

/**
 * A Climate React state as Sensibo reports it, in the policy's terms
 * @param   {any}  state
 * @returns {null|{on: boolean, mode: null|string}}
 */
function reportedClimateReactState(state) {
	if (!state) {
		return null
	}

	return {
		on: !!state.on,
		mode: typeof state.mode === 'string' ? state.mode.toUpperCase() : null
	}
}

/**
 * @typedef {ClimateReactSetup & {startTemperature: null|number}} ReportedClimateReactSetup  with the target temperature
 *   its on state sets, as Sensibo reports it (in the state's unit; null without one)
 */

/**
 * The Climate React setup Sensibo holds (rev 15 item 54b, rev 16 item 63b): the direction is the mode of its on state,
 * and for a stop-only setup the mode of its off state
 * @param   {any}  smartMode  the device's smartMode from the Sensibo response
 * @returns {null|ReportedClimateReactSetup}
 */
export function climateReactSetupFrom(smartMode) {
	if (!smartMode) {
		return null
	}

	const lowState = reportedClimateReactState(smartMode.lowTemperatureState)
	const highState = reportedClimateReactState(smartMode.highTemperatureState)
	const states = [lowState, highState].filter(state => {
		return state && isDirection(state.mode)
	})
	const starting = states.find(state => {
		return state.on
	})
	const stopping = states.find(state => {
		return !state.on
	})
	const direction = starting?.mode ?? stopping?.mode ?? null
	const startRaw = !starting ? null : starting === lowState ? smartMode.lowTemperatureState : smartMode.highTemperatureState

	return {
		enabled: !!smartMode.enabled,
		low: Number.isFinite(smartMode.lowTemperatureThreshold) ? smartMode.lowTemperatureThreshold : null,
		high: Number.isFinite(smartMode.highTemperatureThreshold) ? smartMode.highTemperatureThreshold : null,
		lowState,
		highState,
		direction: isDirection(direction) ? direction : null,
		startTemperature: Number.isFinite(startRaw?.targetTemperature) ? startRaw.targetTemperature : null
	}
}

/**
 * @param   {null|{on: boolean, mode: null|string}}  ac
 * @returns {string}
 */
function acKey(ac) {
	return ac.on ? `on ${ac.mode}` : 'off'
}

/**
 * @param   {number}  milliseconds
 * @returns {Promise<void>}
 */
function sleep(milliseconds) {
	return new Promise(resolve => {
		setTimeout(resolve, milliseconds)
	})
}

/**
 * Climate React as auto: HomeKit AUTO is implemented by the plugin instead of the AC. The heat-to/cool-to pair HomeKit
 * shows is AUTO's range: autoPolicy heats below it, cools above it and rests inside it. This class builds the policy's
 * observation from each refresh, steps the policy, persists its memory, and sends what the policy wants through a
 * per-pod queue.
 */
export default class AutoClimateReact {

	/**
	 * Sends are spaced this far apart, across all pods (tests set 0)
	 * @type {number}
	 */
	static podSpacingMilliseconds = 2000

	/**
	 * @param {Object} device    the AirConditioner accessory
	 * @param {Object} platform
	 */
	constructor(device, platform) {
		this.device = device
		this.platform = platform

		const acState = this.acState

		platform.cachedState.autoClimateReact ??= {}
		// Persisted with the rest of the cached state (see save), so a restart keeps the policy memory and the range
		this.state = platform.cachedState.autoClimateReact[device.id] ??= {
			active: acState.active && (acState.mode === 'COOL' || acState.mode === 'HEAT'),
			auto: false,
			direction: null,
			target: acState.targetTemperature ?? 25
		}

		// No range stored yet (alpha.34 and earlier kept one target): the target is heat-to, and the 1 °C minimum places
		// cool-to (the user sets the range in the Home app)
		if (!Number.isFinite(this.state.heatTo) || !Number.isFinite(this.state.coolTo)) {
			const target = Number.isFinite(this.state.target) ? this.state.target : acState.targetTemperature ?? 25

			this.state.heatTo = target
			this.state.coolTo = target
		}

		delete this.state.target
		Object.assign(this.state, this.clampRange(this.state.heatTo, this.state.coolTo, 'heatTo'))

		const {
			COOL, HEAT
		} = device.temperatureRanges ?? {}

		if (COOL && HEAT && (HEAT.bounds.minValue > COOL.bounds.maxValue || COOL.bounds.minValue > HEAT.bounds.maxValue)) {
			platform.log.warn(`${device.name} - Auto: the COOL and HEAT ranges share no temperature, targets are not limited`)
		}

		// alpha.17 stored only a direction; the policy memory starts from it (rev 17 item 66)
		/** @type {Memory} */
		this.memory = migrateMemory(this.state.memory, this.state.direction ?? null, this.state.lastMode ?? null, Date.now())
		// What is saved (with every save of the cached state, each refresh): without the estimates that no longer count
		this.state.memory = persistedMemory(this.memory, Date.now())

		// The per-pod send queue: the next send waits for the previous one
		/** @type {Promise<unknown>} */
		this.queue = Promise.resolve()
		/** Sends this queue made (AC and Climate React, landed or failed) */
		this.sendCount = 0
		this.inFlight = 0
		// AC commands StateHandler sent for this pod (the user's HomeKit writes, repeats): a queued AC send scheduled
		// before one of them is dropped
		this.stateHandlerSends = 0
		this.stateHandlerInFlight = 0
		this.stateHandlerPending = false
		// The last AC command sent for this pod: when, and since when that one has been sent without Sensibo reporting it
		/** @type {null|{key: string, at: number, since: number}} */
		this.acSent = null
		/** @type {null|{key: string, at: number, since: number, gaveUp: boolean}} */
		this.climateReactSent = null
		// reported.climateReact is what the plugin last wrote, not yet what Sensibo reported (cleared by observe): a
		// match then proves nothing, so the re-send clocks keep running
		this.climateReactAssumed = false
		// The same for reported on and mode after an AC write landed
		this.acAssumed = false
		// Set by a fan, swing or light change in AUTO: the next refresh writes Climate React with them; cleared only by a
		// write that landed
		this.climateReactDirty = false
		// The target temperature the on state of Sensibo's Climate React sets (see climateReactSetupFrom); after a write
		// landed, what the plugin sent
		/** @type {null|number} */
		this.reportedStartTemperature = null
		// A force-off that failed is sent again at the next refresh while the AC is still wanted off and reported off
		this.forceOffPending = false

		/** @type {null|Object} the device from the latest refresh */
		this.raw = null
		/** @type {null|Reported} */
		this.reported = null
		/** @type {null|Wanted} */
		this.wanted = null
		this.userTransition = false
		// The next step is the plugin's first for this pod since it started (autoStopInsideRange)
		this.firstStep = true
		/** @type {null|number} */
		this.armedPass = null
		/** @type {null|'COOL'|'HEAT'} */
		this.armedDirection = null
		/** @type {Map<string, string>} */
		this.lastLogged = new Map()
		this.lastSave = 0
		// When the pod was first seen offline: AUTO waits, and the re-send clocks stop (see onRefresh)
		/** @type {null|number} */
		this.offlineSince = null
		// The pod's readings were settling at the last refresh (a restart keeps the window: see podConnection.js)
		this.settling = device.podSettling()
		this.resetClimateReactResend()
	}

	resetClimateReactResend() {
		this.lastClimateReactResend = 0
		this.climateReactResends = 0
		/** @type {null|number} */
		this.climateReactMismatchSince = null
		this.climateReactGaveUp = false
	}

	get acState() {
		return this.device.state
	}

	/**
	 * @returns {Promise<void>}
	 */
	save() {
		this.lastSave = Date.now()

		return Promise.resolve(this.platform.storage.setItem('state', this.platform.cachedState))
			.catch(error => {
				this.platform.log.warn(`${this.device.name} - Auto: could not save its state: ${error?.message ?? error}`)
			})
	}

	/**
	 * AUTO is selected and on: nothing sent for this pod asks for the AC's own auto mode or its auto fan (see
	 * sendableMode, quietFanLevel). Not after Active off or FAN/DRY, which leave AUTO.
	 * @returns {boolean}
	 */
	autoActive() {
		return !!this.state.active && !!this.state.auto
	}

	/**
	 * The mode to send in AUTO: the AC's own AUTO (e.g. set from the Sensibo app) becomes the policy's direction
	 * @param   {string}  mode  the plugin's mode ('COOL', 'HEAT', 'AUTO', ...)
	 * @returns {string}
	 */
	sendableMode(mode) {
		if (mode !== 'AUTO') {
			return mode
		}

		return this.memory.direction ?? (isDirection(this.state.lastMode) ? this.state.lastMode : 'COOL')
	}

	/**
	 * A Climate React state Sensibo holds, made safe to send in AUTO: no auto mode, no auto fan
	 * @param   {null|Object}  state  a smartMode low/high state, in Sensibo's terms
	 * @returns {null|Object}
	 */
	sendableClimateReactState(state) {
		if (!state || !this.autoActive()) {
			return state
		}

		const sent = { ...state }

		if (typeof sent.mode === 'string' && sent.mode.toUpperCase() === 'AUTO') {
			sent.mode = this.sendableMode('AUTO').toLowerCase()
		}

		if (sent.fanLevel === 'auto') {
			const quiet = quietFanLevel(this.device.capabilities[String(sent.mode).toUpperCase()]?.fanSpeeds)

			if (quiet) {
				sent.fanLevel = quiet
			} else {
				delete sent.fanLevel
			}
		}

		return sent
	}

	/**
	 * Whether Climate React should be enabled, given the user's selection: in AUTO and in manual COOL/HEAT, always (AUTO
	 * holds it on one side of the range)
	 * @returns {boolean}
	 */
	climateReactEnabled() {
		if (!this.state.active) {
			return false
		}

		if (this.state.auto) {
			return true
		}

		return this.acState.mode === 'COOL' || this.acState.mode === 'HEAT'
	}

	/**
	 * Active from HomeKit. Active false -> true is a user transition; every change is saved at once (rev 13 item 41c)
	 * @param {boolean} active
	 */
	setActive(active) {
		if (active && !this.state.active) {
			this.userTransition = true

			// AUTO switched back on: its fan and swing are chosen afresh, and the user's changes no longer hold
			if (this.state.auto) {
				this.resetFanSwing()
			}
		}

		this.state.active = active
		this.save()
		this.stepNow()
	}

	/**
	 * FAN or DRY picked: AUTO lets go of the AC. Not the user's Active off, so the AC is not latched off
	 */
	leave() {
		this.state.active = false
		this.memory.lastActive = false
		// An AC send already queued finds nothing wanted and is dropped (see sendAc)
		this.wanted = null
		this.save()
	}

	/**
	 * Manual COOL/HEAT: Climate React with the direction pinned, as shipped
	 * @param {string} mode 'COOL' or 'HEAT'
	 */
	selectManual(mode) {
		if (!this.state.active) {
			this.userTransition = true
		}

		// From AUTO: the COOL/HEAT command and Climate React that follow are built from the device's target, which a
		// refresh may have reset to what Sensibo holds; HEAT starts from heat-to, COOL from cool-to
		if (this.state.auto) {
			this.cacheTarget(mode === 'HEAT' ? this.state.heatTo : this.state.coolTo)
		}

		this.state.active = true
		this.state.auto = false
		this.state.manualMode = mode
		// What alpha.17 reads after a rollback; the next step writes it from the policy (ARMED in the manual mode)
		this.state.direction = mode
		this.save()
		this.stepNow()
	}

	/** What HomeKit shows as heat-to: the bottom of AUTO's range */
	get heatTo() {
		return this.state.heatTo
	}

	/** What HomeKit shows as cool-to: the top of AUTO's range */
	get coolTo() {
		return this.state.coolTo
	}

	/**
	 * A temperature the AC accepts: a whole degree in its unit
	 * @param   {number}  temperature  °C
	 * @returns {number}
	 */
	snap(temperature) {
		return this.device.usesFahrenheit ? (Math.round(temperature * 1.8 + 32) - 32) / 1.8 : Math.round(temperature)
	}

	/**
	 * The range kept valid: whole degrees in the AC's unit, heat-to inside HEAT's supported range and cool-to inside
	 * COOL's, and the ends at least 1 °C apart (on a Fahrenheit AC 2 °F). The handle that moved (`kept`) stays where it
	 * was set, unless a supported range stops the other one; then it gives way.
	 * @param   {number}               heatTo  °C
	 * @param   {number}               coolTo  °C
	 * @param   {'heatTo'|'coolTo'}    kept
	 * @returns {{heatTo: number, coolTo: number}}
	 */
	clampRange(heatTo, coolTo, kept) {
		const {
			COOL, HEAT
		} = this.device.temperatureRanges ?? {}
		const fahrenheit = this.device.usesFahrenheit
		// The gap rounded up to whole degrees of the AC's unit
		const gap = fahrenheit ? Math.ceil(MIN_RANGE * 1.8 - 1e-9) / 1.8 : MIN_RANGE
		const heatMin = HEAT?.bounds.minValue ?? -Infinity
		const heatMax = Math.min(HEAT?.bounds.maxValue ?? Infinity, (COOL?.bounds.maxValue ?? Infinity) - gap)
		const coolMin = Math.max(COOL?.bounds.minValue ?? -Infinity, heatMin + gap)
		const coolMax = COOL?.bounds.maxValue ?? Infinity
		/**
		 * @param   {number}  value
		 * @param   {number}  min
		 * @param   {number}  max
		 * @returns {number}
		 */
		const clamp = (value, min, max) => {
			return min > max ? value : Math.min(Math.max(value, min), max)
		}
		let low = clamp(this.snap(heatTo), heatMin, heatMax)
		let high = clamp(this.snap(coolTo), coolMin, coolMax)

		if (high - low < gap - 1e-9) {
			if (kept === 'heatTo') {
				high = clamp(low + gap, coolMin, coolMax)
				low = Math.min(low, high - gap)
			} else {
				low = clamp(high - gap, heatMin, heatMax)
				high = Math.max(high, low + gap)
			}
		}

		return {
			heatTo: Math.round(low * 1e6) / 1e6,
			coolTo: Math.round(high * 1e6) / 1e6
		}
	}

	/**
	 * The AUTO target into the plugin's cached copy of the device (not the proxy, which would send or refresh), so a
	 * switch to COOL or HEAT starts from it
	 * @param {number} target
	 */
	cacheTarget(target) {
		const cached = this.platform.cachedState.devices?.[this.device.id]

		if (cached) {
			cached.targetTemperature = target
		}
	}

	/**
	 * Sets one end of the range (the other is pushed away to keep 1 °C between them); a change is a user transition
	 * @param {'heatTo'|'coolTo'}  handle
	 * @param {number}             value  °C
	 */
	setHandle(handle, value) {
		const next = this.clampRange(handle === 'heatTo' ? value : this.state.heatTo, handle === 'coolTo' ? value : this.state.coolTo, handle)

		if (Math.abs(next[handle] - value) > 0.01) {
			this.platform.log.easyDebug(`${this.device.name} - Auto: ${handle} ${value} moved to ${next[handle]} to stay within the supported temperatures`)
		}

		if (Math.abs(next.heatTo - this.state.heatTo) > 0.01 || Math.abs(next.coolTo - this.state.coolTo) > 0.01) {
			this.userTransition = true
		}

		Object.assign(this.state, next)

		// A new range gets a fresh 30 minutes of re-sends
		this.resetClimateReactResend()
		this.climateReactSent = null
		this.save()
	}

	/**
	 * A handle written from HomeKit in AUTO. Home sends both handles even when only one moved, so the writes of one
	 * request are taken together: each moved handle sets its end of the range (with both moving, e.g. Siri, heat-to is
	 * kept and cool-to gives way). Both handles are pushed back after HAP has stored the written values, which would
	 * otherwise overwrite them.
	 * @param {'heatTo'|'coolTo'} handle
	 * @param {number} value
	 * @param {number} shown  what HomeKit showed for this handle before the write
	 */
	writeHandle(handle, value, shown) {
		this.pendingHandles ??= {}

		if (Math.abs(value - shown) > 0.01) {
			this.pendingHandles[handle] = value
		}

		if (this.pendingHandlesFlush) {
			return
		}

		this.pendingHandlesFlush = true
		setImmediate(() => {
			const {
				heatTo, coolTo
			} = this.pendingHandles

			this.pendingHandles = {}
			this.pendingHandlesFlush = false

			if (coolTo !== undefined) {
				this.setHandle('coolTo', coolTo)
			}

			if (heatTo !== undefined) {
				this.setHandle('heatTo', heatTo)
			}

			if (heatTo !== undefined || coolTo !== undefined) {
				this.platform.log.info(`${this.device.name} - Auto: range set to ${this.state.heatTo}-${this.state.coolTo}${this.state.active ? '' : ' (the AC stays off)'}`)

				// Active off: Sensibo's Climate React takes the new range, still disabled
				if (!this.state.active) {
					this.sendRangeDisabled()
				}
			}

			this.stepNow()
			this.device.updateHeaterCoolerTarget()

			// HAP sends an update only when the value changed, and it already holds the value Home just wrote, which may
			// equal the range while Home shows an older one. Notify both handles regardless.
			const service = this.device.HeaterCoolerService
			const { Characteristic } = this.platform.api.hap

			for (const characteristic of [Characteristic.HeatingThresholdTemperature, Characteristic.CoolingThresholdTemperature]) {
				const characteristicHandle = service?.getCharacteristic(characteristic)

				characteristicHandle?.sendEventNotification(characteristicHandle.value)
			}
		})
	}

	/**
	 * AUTO picked in HomeKit; from another mode (or from off) it is a user transition
	 * @returns {Promise<void>}
	 */
	async enterAuto() {
		if (!this.state.active || !this.state.auto) {
			this.userTransition = true
			// AUTO (re-)entered: its fan and swing are chosen afresh, and the user's changes no longer hold
			this.resetFanSwing()
		}

		this.state.active = true
		this.state.auto = true
		this.save()
		await this.stepNow()
	}

	/**
	 * A fan, swing or light change in AUTO: Climate React's states carry them, so the next refresh writes it again
	 */
	climateReactChanged() {
		this.climateReactDirty = true
	}

	/**
	 * The user changed the fan or the vertical swing in HomeKit while in AUTO: theirs wins over AUTO's choice until AUTO
	 * is switched off and on, or picked again. Saved with the rest of AUTO's state.
	 * @param {'fan'|'swing'} part
	 */
	userChangedFanSwing(part) {
		this.state.fanSwingOverride = {
			...this.state.fanSwingOverride,
			[part]: true
		}
		this.save()
	}

	/**
	 * Forget AUTO's fan and swing choices and the user's changes to them
	 */
	resetFanSwing() {
		this.state.fanSwing = {}
		this.state.fanSwingOverride = {}
	}

	/**
	 * AUTO's fan level and vertical swing for a run in `mode` (autoFanSpeed, autoSwing): low, or with "fast" high when the
	 * room is more than 2 °C outside the range on the mode's side; down when heating, up when cooling. Null leaves that
	 * part as it is. Logged with what is being written: a Climate React setup for that side (with the AC possibly off),
	 * or an AC command in that mode (sendAc logs whether it turns the AC on or off).
	 * @param   {'COOL'|'HEAT'}         mode
	 * @param   {'climateReact'|'ac'}   writing  what the choice is first made for
	 * @returns {{fanLevel: null|string, swing: null|string}}
	 */
	chooseFanSwing(mode, writing) {
		const device = this.device
		const settings = device.fanSwing
		const fanSpeeds = device.capabilities[mode]?.fanSpeeds
		let fanLevel = null
		let swing = null

		if (settings) {
			fanLevel = autoFanLevel(settings.autoFanSpeed, fanSpeeds, this.reading(Date.now()).room, mode === 'HEAT' ? this.state.heatTo : this.state.coolTo)
		}

		if (settings?.autoSwing) {
			swing = autoSwingPosition(mode, settings.positions[mode]?.vertical ?? false)
		}

		if (fanLevel !== null || swing !== null) {
			const chosen = `fan ${fanLevel ?? 'as set'}, swing ${swing ?? 'as set'}`

			this.platform.log.info(writing === 'climateReact'
				? `${device.name} - Auto: Climate React set for the ${mode} side (${chosen})`
				: `${device.name} - Auto: ${chosen} for the AC in ${mode}`)
		}

		return {
			fanLevel,
			swing
		}
	}

	/**
	 * AUTO's fan and swing for a run in `mode`, chosen once when the run starts (see chooseFanSwing) and kept until the
	 * run in that mode ends, so every write of the run carries the same ones. A part the user changed in AUTO is null.
	 * @param   {string}                mode
	 * @param   {'climateReact'|'ac'}   writing  what is being written (see chooseFanSwing)
	 * @returns {{fanLevel: null|string, swing: null|string}}
	 */
	runFanSwing(mode, writing) {
		if (!this.autoActive() || !isDirection(mode)) {
			return {
				fanLevel: null,
				swing: null
			}
		}

		this.state.fanSwing ??= {}

		let chosen = this.state.fanSwing[mode]

		if (!chosen) {
			chosen = this.state.fanSwing[mode] = this.chooseFanSwing(mode, writing)
			this.save()
		}

		const override = this.state.fanSwingOverride ?? {}

		return {
			fanLevel: override.fan ? null : chosen.fanLevel,
			swing: override.swing ? null : chosen.swing
		}
	}

	/**
	 * Puts AUTO's fan and swing for this run into an AC command or a Climate React state, in Sensibo's terms
	 * @param {Object}                fields   changed in place
	 * @param {string}                mode     the mode it runs the AC in
	 * @param {'climateReact'|'ac'}   writing  a Climate React state or an AC command
	 */
	applyRunFanSwing(fields, mode, writing) {
		const {
			fanLevel, swing
		} = this.runFanSwing(String(mode).toUpperCase(), writing)

		if (fanLevel !== null) {
			fields.fanLevel = fanLevel
		}

		if (swing !== null) {
			fields.swing = swing
		}
	}

	/**
	 * A run ends when AUTO no longer runs the AC in its mode (the direction changed, or AUTO rests): the next run in that
	 * mode chooses its fan and swing again
	 */
	endFanSwingRuns() {
		if (!this.autoActive() || !this.state.fanSwing) {
			return
		}

		const live = [this.memory.direction]

		for (const mode of Object.keys(this.state.fanSwing)) {
			if (!live.includes(/** @type {any} */ (mode))) {
				delete this.state.fanSwing[mode]
			}
		}
	}

	/**
	 * StateHandler is sending an AC command for this pod (a HomeKit write or a repeat): the queue does not send the same
	 * thing again, and drops AC sends scheduled before it (rev 13 item 41d)
	 * @param {{on: boolean, mode: string}} acState  as sent to Sensibo
	 */
	noteStateHandlerSend(acState) {
		// The debounce fired; a change made while this send is in flight schedules a new one (noteStateHandlerScheduled)
		this.stateHandlerPending = false
		this.stateHandlerSends++
		this.stateHandlerInFlight++

		const now = Date.now()

		// The user's command starts a fresh 30 minutes of re-sends
		this.acSent = {
			key: acKey({
				on: !!acState.on,
				mode: typeof acState.mode === 'string' ? acState.mode.toUpperCase() : null
			}),
			at: now,
			since: now
		}
	}

	/**
	 * StateHandler has a command for this pod waiting for its debounce: the queue sends no AC command until it went out
	 */
	noteStateHandlerScheduled() {
		this.stateHandlerPending = true
	}

	stateHandlerSendDone() {
		this.stateHandlerInFlight = Math.max(0, this.stateHandlerInFlight - 1)
	}

	/**
	 * Whether a repeat of a Climate React action (repeatClimateReactAction) may still go out: not when it turns the AC
	 * to something other than what the policy wants (the fire-time guard). That includes the off the user's Active off
	 * holds, so a remaining repeat of an "on" cannot restart the AC.
	 * @param   {{active: boolean, mode: string}}  state  the state the repeat sends
	 * @returns {boolean}
	 */
	repeatAllowed(state) {
		const ac = this.wanted?.ac

		if (!ac) {
			return true
		}

		return ac.on === state.active && (!ac.on || ac.mode === state.mode)
	}

	/**
	 * Runs one job in this pod's queue, after the previous one finished, spaced from the last send (see spaced)
	 * @template T
	 * @param   {() => Promise<T>}  job
	 * @returns {Promise<T>}
	 */
	enqueue(job) {
		this.inFlight++

		const run = this.queue.then(async () => {
			try {
				await this.spaced()

				return await job()
			} finally {
				this.inFlight--
				this.sendCount++
			}
		})

		this.queue = run.catch(() => {})

		return run
	}

	/**
	 * Sends go out at least podSpacingMilliseconds apart across all pods: each send reserves its slot before it sleeps,
	 * so pods queued together get one slot each instead of all waking at the same time
	 * @returns {Promise<void>}
	 */
	async spaced() {
		const platform = this.platform
		const now = Date.now()
		const at = Math.max(now, platform.autoNextSend ?? 0)

		platform.autoNextSend = at + AutoClimateReact.podSpacingMilliseconds

		if (at > now) {
			await sleep(at - now)
		}
	}

	/**
	 * First pass of a refresh: what Sensibo reports for this pod, from the raw response (rev 15 item 54a), never from
	 * device.state. changedAt moves only when on or mode changed (item 54g), against the on and mode persisted from the
	 * previous refresh (item 63g).
	 * @param {Object} raw  the device from the Sensibo response
	 */
	observe(raw) {
		if (this.device.podOffline()) {
			return
		}

		const acState = raw.acState ?? {}
		const on = !!acState.on
		const mode = typeof acState.mode === 'string' ? acState.mode.toUpperCase() : null
		const previous = this.state.reportedBefore
		let changedAt = Number.isFinite(previous?.changedAt) ? previous.changedAt : null

		// The first report after the pod was offline: nothing saw what the AC did meanwhile (Climate React may
		// have run it and stopped it again), so Sensibo's last change counts even when on and mode are as before
		if (!previous || this.offlineSince !== null || previous.on !== on || previous.mode !== mode) {
			const parsed = Date.parse(raw.lastStateChange?.time ?? '')

			changedAt = Number.isNaN(parsed) ? null : parsed
		}

		this.state.reportedBefore = {
			on,
			mode,
			changedAt
		}

		const setup = climateReactSetupFrom(raw.smartMode)

		this.raw = raw
		this.climateReactAssumed = false
		this.acAssumed = false
		this.reportedStartTemperature = setup?.startTemperature ?? null
		this.reported = {
			on,
			mode,
			climateReact: setup,
			climateReactEnabled: !!setup?.enabled,
			changedAt
		}
	}

	/**
	 * The reading from the raw response
	 * @param   {number}  now
	 * @returns {{room: number, readingTime: number}}
	 */
	reading(now) {
		const measurements = this.raw?.measurements ?? {}
		const parsed = Date.parse(measurements.time?.time ?? '')
		const secondsAgo = measurements.time?.secondsAgo

		return {
			room: typeof measurements.temperature === 'number' ? measurements.temperature : NaN,
			readingTime: !Number.isNaN(parsed) ? parsed : typeof secondsAgo === 'number' ? now - secondsAgo * 1000 : NaN
		}
	}

	/**
	 * This pod as another pod's neighbor on the outdoor unit
	 * @param   {null|number}  pass  the refresh pass being stepped
	 * @returns {null|import('./autoPolicy.js').OtherPod}
	 */
	asOtherPod(pass) {
		// An offline pod's last report is frozen: it says nothing about what its AC does now
		if (!this.reported || this.device.podOffline()) {
			return null
		}

		return {
			id: this.device.id,
			name: this.device.name,
			on: this.reported.on,
			mode: this.reported.mode,
			changedAt: this.reported.changedAt,
			climateReact: this.reported.climateReact,
			armed: pass !== null && this.armedPass === pass ? this.armedDirection : null
		}
	}

	/**
	 * @param   {null|number}  pass
	 * @returns {import('./autoPolicy.js').OtherPod[]}
	 */
	otherPods(pass) {
		return (this.platform.activeAccessories ?? [])
			.filter(accessory => {
				return accessory.autoClimateReact && accessory.autoClimateReact !== this
			})
			.map(accessory => {
				return accessory.autoClimateReact.asOtherPod(pass)
			})
			.filter(pod => {
				return pod !== null
			})
	}

	/**
	 * sharedOutdoorUnit: whether a start of this AC in `mode` is held now (autoPolicy.startBlocked, against the other
	 * pods as last reported)
	 * @param   {string}  mode
	 * @returns {boolean}
	 */
	startHeld(mode) {
		const running = this.reported?.on ? this.reported.mode : null

		return startBlocked(mode, running, this.otherPods(null), !!this.platform.sharedOutdoorUnit)
	}

	/**
	 * Manual COOL/HEAT's target, °C, from the plugin's cached copy of the device (not the proxy, which would refresh)
	 * @returns {null|number}
	 */
	manualTarget() {
		const target = this.platform.cachedState.devices?.[this.device.id]?.targetTemperature

		return Number.isFinite(target) ? target : null
	}

	/**
	 * @returns {import('./autoPolicy.js').Settings}
	 */
	settings() {
		const delay = this.platform.autoModeSwitchDelay ?? SWITCH_DELAY_MINUTES

		return {
			thresholds: thresholdSettings(this.platform, this.device),
			switchDelay: Math.max(0, delay) * MINUTE,
			sharedOutdoorUnit: !!this.platform.sharedOutdoorUnit,
			armForces: this.platform.armForces ?? { ...ARM_FORCES_DEFAULT },
			stopInsideRange: !!this.platform.autoStopInsideRange
		}
	}

	/**
	 * One policy step from the latest observation; persists the memory and logs the events
	 * @param   {number}       now
	 * @param   {null|number}  pass
	 * @returns {Wanted}
	 */
	runStep(now, pass) {
		const {
			room, readingTime
		} = this.reading(now)
		const manualMode = this.state.manualMode ?? this.state.direction
		const userTransition = this.userTransition
		const wasOn = this.memory.lastStep === null ? null : this.lastStepOn
		const result = step(this.memory, {
			podId: this.device.id,
			active: this.state.active,
			auto: this.state.auto,
			manualMode: !this.state.auto && isDirection(manualMode) ? manualMode : null,
			manualTarget: this.manualTarget(),
			range: {
				low: this.state.heatTo,
				high: this.state.coolTo
			},
			room,
			readingTime,
			reported: this.reported,
			userTransition,
			otherPods: this.otherPods(pass),
			firstStep: this.firstStep,
			settling: this.device.podSettling()
		}, this.settings(), now)

		this.userTransition = false
		this.firstStep = false
		this.memory = result.memory
		this.wanted = result.wanted
		this.armedPass = pass
		this.armedDirection = this.state.active && this.state.auto ? this.memory.direction : null
		this.lastStepOn = this.reported.on
		this.state.memory = persistedMemory(this.memory, now)
		this.state.direction = legacyDirection(this.memory)
		this.endFanSwingRuns()

		let important = userTransition || wasOn !== this.reported.on

		for (const event of result.events) {
			if (event.type === 'lastMode') {
				this.state.lastMode = event.to
			}

			if (event.type === 'side' || event.type === 'lastMode' || event.type === 'force') {
				important = true
			}
		}

		this.logEvents(result.events)
		this.recordLearned()

		if (important || now - this.lastSave >= SAVE_MILLISECONDS) {
			this.save()
		}

		return result.wanted
	}

	/**
	 * Records one of this pod's sends in the history (see sensibo/historyRecorder.js)
	 * @param {'ac' | 'smartMode'}  kind
	 * @param {Object}  payload
	 * @param {'ok' | 'failed' | 'reverted'}  outcome
	 * @param {any}  [error]
	 */
	recordSend(kind, payload, outcome, error) {
		this.platform.historyRecorder?.recordSend?.(this.device.id, {
			origin: 'auto',
			kind,
			payload,
			outcome,
			...(error === undefined ? {} : { error: error?.message ?? String(error) })
		})
	}

	/**
	 * Records the mode the AC last ran in; the recorder writes only changes
	 */
	recordLearned() {
		try {
			this.platform.historyRecorder?.recordLearned?.(this.device.id, { lastMode: this.state.lastMode ?? null })
		} catch (error) {
			this.platform.log.easyDebug(`${this.device.name} - History: recording learned state failed: ${error?.message ?? error}`)
		}
	}

	/**
	 * Logs the policy's events: 'wait' and 'group' only when they change, side changes at info level, force sends at
	 * warn level
	 * @param {PolicyEvent[]} events
	 */
	logEvents(events) {
		const log = this.platform.log
		const prefix = `${this.device.name} - Auto:`
		const present = new Set()

		for (const event of events) {
			const parts = [
				event.from !== undefined ? `${event.from} -> ${event.to}` : null,
				event.reason ?? null
			].filter(part => {
				return part !== null
			})
			// A sharedOutdoorUnit hold and its release read as a sentence
			const text = event.type === 'hold' || event.type === 'release'
				? `${prefix} ${event.reason}`
				: `${prefix} ${event.type}${parts.length ? `: ${parts.join(', ')}` : ''}`

			if (DEDUPED_EVENTS.has(event.type)) {
				present.add(event.type)

				if (this.lastLogged.get(event.type) === text) {
					continue
				}

				this.lastLogged.set(event.type, text)
				this.platform.historyRecorder?.recordAuto?.(this.device.id, event)

				if (event.type === 'group') {
					log.info(text)
				} else {
					log.easyDebug(text)
				}

				continue
			}

			this.platform.historyRecorder?.recordAuto?.(this.device.id, event)

			switch (event.type) {
				case 'force':
				case 'warning':
					log.warn(text)
					break
				case 'side':
				case 'stop':
				case 'wouldForce':
				case 'hold':
				case 'release':
					log.info(text)
					break
				default:
					log.easyDebug(text)
			}
		}

		for (const type of DEDUPED_EVENTS) {
			if (!present.has(type)) {
				this.lastLogged.delete(type)
			}
		}
	}

	/**
	 * Steps the policy at once after a HomeKit write (rev 9 item 22) and sends what it wants. Waits for the first refresh
	 * (nothing is known about the pod before it), and does nothing for an offline pod.
	 * @returns {Promise<void>}
	 */
	async stepNow() {
		if (!this.reported || this.device.podOffline()) {
			return
		}

		try {
			this.runStep(Date.now(), null)
			await this.deliver(Date.now())
		} catch (error) {
			this.platform.log.warn(`${this.device.name} - Auto: stepping after a HomeKit change failed: ${error?.message ?? error}`)
		}
	}

	/**
	 * Second pass of a refresh: step the policy and send what differs. After a write lands, Sensibo's report is updated
	 * from it (assumed until the next refresh, and not for a stop-only Climate React) and the policy steps once more
	 * (rev 15 item 54d). An offline pod gets no step and no sends.
	 * @param   {Object}       raw   the device from the Sensibo response
	 * @param   {null|number}  pass  this refresh, so pods stepped earlier in it count as armed for the group rule
	 * @returns {Promise<void>}
	 */
	async onRefresh(raw, pass) {
		const now = Date.now()

		if (this.device.podOffline()) {
			this.offlineSince ??= now

			return
		}

		if (this.offlineSince !== null) {
			this.resumeAfterOffline(now)
		}

		const settling = this.device.podSettling()

		// The readings have settled: AUTO starts afresh from the readings from now on, not the low ones of the window
		if (this.settling && !settling) {
			this.resume(now)
		}

		this.settling = settling

		if (raw && this.raw !== raw) {
			this.observe(raw)
		}

		if (!this.reported) {
			return
		}

		// Manual COOL/HEAT keeps the alpha.16/17 Climate React re-send; the policy leaves it alone there
		if (this.state.active && !this.state.auto) {
			this.resendClimateReactIfNeeded(now)
		}

		const holdBefore = this.memory.manualHold

		this.runStep(now, pass)

		// sharedOutdoorUnit in manual COOL/HEAT: a hold writes Climate React without its start side, a release with it
		if (this.memory.manualHold !== holdBefore && this.state.active && !this.state.auto) {
			this.device.stateManager.updateClimateReact()
		}

		if (await this.deliver(now)) {
			this.runStep(Date.now(), pass)
			await this.deliver(Date.now())
		}
	}

	/**
	 * The pod is back: the time it was offline does not count towards the re-send clocks, and AUTO starts afresh from the
	 * readings from now on (resume)
	 * @param {number} now
	 */
	resumeAfterOffline(now) {
		const offline = now - this.offlineSince

		if (this.climateReactMismatchSince !== null) {
			this.climateReactMismatchSince += offline
		}

		if (this.climateReactSent) {
			this.climateReactSent.since += offline
		}

		if (this.acSent) {
			this.acSent.since += offline
		}

		this.offlineSince = null
		this.resume(now)
	}

	/**
	 * AUTO drops the readings and the last stop it had (resumeAfterOutage), keeping what it learned
	 * @param {number} now
	 */
	resume(now) {
		this.memory = resumeAfterOutage(this.memory, now)
		this.state.memory = persistedMemory(this.memory, now)
		this.save()
	}

	/**
	 * Sends what the policy wants and Sensibo does not report: Climate React first, then the AC
	 * @param   {number}  now
	 * @returns {Promise<boolean>}  whether a write landed
	 */
	async deliver(now) {
		const wanted = this.wanted

		if (!wanted || !this.reported) {
			return false
		}

		let landed = false
		const climateReact = this.climateReactToSend(wanted, now)

		if (climateReact) {
			landed = await this.sendClimateReact(climateReact) || landed
		}

		const ac = this.acToSend(wanted, now)

		if (ac) {
			landed = await this.sendAc(ac, now) || landed
		}

		return landed
	}

	/**
	 * The Climate React to send now, or null: what differs from Sensibo, at once when it is new, then every 3 minutes
	 * (every refresh for a disable the policy retries each refresh), backing off to 15 minutes after 30. After 30
	 * minutes, Sensibo's target is adopted only when its setup starts the wanted direction (rev 6); otherwise the
	 * user's target stays and sending goes on.
	 * @param   {Wanted}  wanted
	 * @param   {number}  now
	 * @returns {null|WantedClimateReact}
	 */
	climateReactToSend(wanted, now) {
		const climateReact = wanted.climateReact
		const reported = this.reported

		if (!climateReact) {
			this.climateReactSent = null

			return null
		}

		const matches = climateReactMatches(reported.climateReact, climateReact, this.device.usesFahrenheit)

		// Only Sensibo's own report ends the mismatch: a write it accepts but does not store keeps its pacing
		if (matches && !this.climateReactAssumed) {
			this.climateReactSent = null
		}

		// The thresholds and states match, but the on state sets another temperature than the plugin sends (e.g. not the
		// brokenThermostat extreme): written again, with exactly the value that is then compared
		if (matches && climateReact.enabled && this.reportedStartTemperature !== null
			&& Math.abs(this.reportedStartTemperature - this.climateReactStateTemperature(climateReact.direction)) > 0.01) {
			this.climateReactDirty = true
		}

		if (matches && !(this.climateReactDirty && climateReact.enabled)) {
			return null
		}

		const key = JSON.stringify(climateReact)
		const sent = this.climateReactSent

		if (!sent || sent.key !== key) {
			this.climateReactSent = {
				key,
				at: now,
				since: now,
				gaveUp: false
			}

			return climateReact
		}

		const mismatchFor = now - sent.since

		if (mismatchFor >= RESEND_GIVE_UP_MILLISECONDS && !sent.gaveUp) {
			sent.gaveUp = true

			if (this.adoptSensiboTarget(climateReact)) {
				return null
			}
		}

		const interval = wanted.climateReactEveryRefresh
			? 0
			: mismatchFor >= RESEND_BACKOFF_AFTER_MILLISECONDS ? RESEND_BACKOFF_MILLISECONDS : RESEND_MILLISECONDS

		if (now - sent.at < interval) {
			return null
		}

		sent.at = now
		this.platform.log.easyDebug(`${this.device.name} - Auto: Climate React in Sensibo does not match, sending it again`)

		return climateReact
	}

	/**
	 * Sensibo kept refusing the Climate React setup for 30 minutes. When the setup Sensibo holds starts the AC in the
	 * wanted direction, HomeKit shows the range its lines stand for (alpha.16/17); otherwise the user's range stays and
	 * the setup keeps being sent every 15 minutes.
	 * @param   {WantedClimateReact}  climateReact
	 * @returns {boolean}  whether Sensibo's range was adopted
	 */
	adoptSensiboTarget(climateReact) {
		const setup = this.reported.climateReact
		const log = this.platform.log
		const starting = setup && (climateReact.direction === 'HEAT' ? setup.lowState : setup.highState)

		if (!climateReact.enabled || !setup?.enabled || setup.direction !== climateReact.direction
			|| !starting?.on || setup.low === null || setup.high === null) {
			log.warn(`${this.device.name} - Auto: Sensibo did not take Climate React for 30 minutes, still sending it every 15 minutes`)

			return false
		}

		const offset = thresholdSettings(this.platform, this.device).offset
		const heatTo = Math.round((setup.low - offset) * 100) / 100
		const coolTo = Math.round((setup.high - offset) * 100) / 100

		log.warn(`${this.device.name} - Auto: Sensibo did not take Climate React for 30 minutes, showing its range ${heatTo}-${coolTo} in HomeKit`)
		this.state.heatTo = heatTo
		this.state.coolTo = coolTo
		this.climateReactSent = null
		this.save()
		this.device.updateHeaterCoolerTarget()

		return true
	}

	/**
	 * The AC command to send now, or null. A null wanted AC sends nothing, except a force-off (Review 14). A failed
	 * force-off goes again at the next refresh while the AC is still wanted off and reported off (Review 14 S1).
	 * @param   {Wanted}  wanted
	 * @param   {number}  now
	 * @returns {null|{on: boolean, mode: null|string, force: boolean, key: string}}
	 */
	acToSend(wanted, now) {
		const reported = this.reported
		const wantedOff = !wanted.ac || !wanted.ac.on

		if (this.forceOffPending && !(wantedOff && !reported.on)) {
			this.forceOffPending = false
		}

		if (wanted.force === 'off' || this.forceOffPending) {
			return {
				on: false,
				mode: null,
				force: true,
				key: 'off'
			}
		}

		if (wanted.force === 'start' && wanted.ac?.on) {
			return {
				on: true,
				mode: wanted.ac.mode,
				force: true,
				key: acKey(wanted.ac)
			}
		}

		if (!wanted.ac) {
			return null
		}

		const differs = wanted.ac.on !== reported.on || (wanted.ac.on && reported.mode !== wanted.ac.mode)

		if (!differs) {
			// Only Sensibo's own report ends the mismatch: a command it accepts but does not take keeps its pacing
			if (!this.acAssumed) {
				this.acSent = null
			}

			return null
		}

		const key = acKey(wanted.ac)
		const sent = this.acSent?.key === key ? this.acSent : null
		// Every 3 minutes, backing off to every 15 after 30 minutes of mismatch, like Climate React
		const interval = sent && now - sent.since >= RESEND_BACKOFF_AFTER_MILLISECONDS ? RESEND_BACKOFF_MILLISECONDS : RESEND_MILLISECONDS

		if (this.stateHandlerPending || this.stateHandlerInFlight > 0 || (sent && now - sent.at < interval)) {
			return null
		}

		return {
			on: wanted.ac.on,
			mode: wanted.ac.mode,
			force: false,
			key
		}
	}

	/**
	 * The AC state StateHandler's formatting is given: the policy's on and mode, fan, swing and light from the latest
	 * reported acState (rev 15 item 54e), the mode's stop line as its target. An off keeps the reported mode.
	 * @param   {boolean}      on
	 * @param   {null|string}  mode
	 * @returns {Object}
	 */
	acStateToSend(on, mode) {
		const device = this.device
		const current = device.Utils.airConditionerStateFromDevice(this.raw)
		const offMode = current.mode !== 'AUTO' && device.capabilities[current.mode] ? current.mode : this.memory.direction ?? 'COOL'
		const sendMode = on ? mode : offMode

		return {
			...current,
			active: on,
			mode: sendMode,
			// Manual COOL/HEAT (a start after a sharedOutdoorUnit hold): the user's target
			targetTemperature: !this.state.auto ? this.manualTarget() ?? current.targetTemperature : isDirection(sendMode) ? this.stopLine(sendMode) : current.targetTemperature
		}
	}

	/**
	 * Queues an AC write. At fire time it is dropped while a StateHandler command for this pod waits for its debounce or
	 * is in flight, and (forces excepted) if StateHandler sent a command since it was queued or the policy now wants
	 * something else. The send time is recorded when queued.
	 * @param   {{on: boolean, mode: null|string, force: boolean, key: string}}  ac
	 * @param   {number}  now
	 * @returns {Promise<boolean>}  whether it landed
	 */
	sendAc(ac, now) {
		const stamp = this.stateHandlerSends
		const device = this.device

		this.acSent = {
			key: ac.key,
			at: now,
			since: this.acSent?.key === ac.key ? this.acSent.since : now
		}

		return this.enqueue(async () => {
			// The user's command wins
			if (this.stateHandlerPending || this.stateHandlerInFlight > 0) {
				return false
			}

			if (!ac.force && (this.stateHandlerSends !== stamp || !this.wanted?.ac || acKey(this.wanted.ac) !== ac.key)) {
				return false
			}

			// sharedOutdoorUnit: another pod started the opposite mode since the step
			if (ac.on && this.startHeld(ac.mode)) {
				return false
			}

			const state = this.acStateToSend(ac.on, ac.mode)
			const payload = sensiboFormattedACState(device, state, this.platform.brokenThermostat)
			const log = this.platform.log

			if (ac.force) {
				log.warn(`${device.name} - Auto: force-sending ${ac.on ? `start in ${ac.mode}` : 'off'} (missed IR command)`)
			} else {
				log.info(`${device.name} - Auto: AC ${ac.on ? `on in ${ac.mode}` : 'off'}`)
			}

			try {
				await this.platform.sensiboApi.setDeviceACState(device.id, payload)
			} catch (error) {
				log.warn(`${device.name} - Auto: sending AC ${ac.on ? 'on' : 'off'} failed: ${error?.message ?? error}`)
				this.recordSend('ac', payload, 'failed', error)

				if (ac.force && !ac.on) {
					this.forceOffPending = true
				}

				return false
			}

			if (ac.force && !ac.on) {
				this.forceOffPending = false
			}

			this.recordSend('ac', payload, 'ok')

			const landedAt = Date.now()
			const changed = this.reported.on !== ac.on || (ac.on && this.reported.mode !== state.mode)

			this.acAssumed = true
			this.reported = {
				...this.reported,
				on: ac.on,
				mode: state.mode,
				changedAt: changed ? landedAt : this.reported.changedAt
			}
			this.state.reportedBefore = {
				on: ac.on,
				mode: state.mode,
				changedAt: this.reported.changedAt
			}

			// The plugin's cached copy (not the proxy, which would send or refresh): HomeKit and StateHandler's next
			// command see the AC as it now is
			const cached = this.platform.cachedState.devices?.[device.id]

			if (cached) {
				cached.active = ac.on
				cached.mode = state.mode
			}

			// Inside a refresh the proxy reads of updateHomeKit start nothing; outside one, the next refresh updates HomeKit
			if (this.platform.refreshStateProcessing) {
				device.updateHomeKit()
			}

			return true
		})
	}

	/**
	 * Where a run in `mode` stops: HEAT at the top of the range, COOL at the bottom (the AC's own thermostat then does
	 * not stop it early)
	 * @param   {'COOL'|'HEAT'}  mode
	 * @returns {number}  °C
	 */
	stopLine(mode) {
		return mode === 'HEAT' ? this.state.coolTo : this.state.heatTo
	}

	/**
	 * The target temperature a Climate React state for `mode` carries, as sent: the mode's stop line, or the
	 * brokenThermostat extreme, in the AC's unit
	 * @param   {string}  mode  'COOL' or 'HEAT'
	 * @returns {number}
	 */
	climateReactStateTemperature(mode) {
		const device = this.device
		const temperature = this.platform.brokenThermostat ? device.Utils.brokenThermostatTemperature(mode) : this.stopLine(isDirection(mode) ? mode : 'COOL')

		return device.usesFahrenheit ? device.Utils.toFahrenheit(temperature) : temperature
	}

	/**
	 * The smartMode payload for a wanted Climate React: thresholds and states from the policy, each state carrying the
	 * mode's fan and swing capabilities, the light, the AUTO target (the brokenThermostat extreme), in the AC's unit
	 * @param   {WantedClimateReact}  climateReact
	 * @returns {Object}
	 */
	climateReactPayload(climateReact) {
		const device = this.device
		const raw = this.raw

		if (!climateReact.enabled) {
			return sensiboFormattedClimateReactState(device, {
				smartMode: {
					...raw.smartMode,
					lowTemperatureState: this.sendableClimateReactState(raw.smartMode?.lowTemperatureState ?? null),
					highTemperatureState: this.sendableClimateReactState(raw.smartMode?.highTemperatureState ?? null),
					enabled: false
				}
			})
		}

		const current = device.Utils.airConditionerStateFromDevice(raw)
		const states = climateReactStates(climateReact)
		/**
		 * @param   {null|{on: boolean, mode: null|string}}  state
		 * @returns {null|Object}
		 */
		const build = state => {
			if (!state) {
				return null
			}

			const mode = state.mode
			const capabilities = device.capabilities[mode] ?? {}
			const built = {
				on: state.on,
				mode: mode.toLowerCase(),
				targetTemperature: this.climateReactStateTemperature(mode),
				temperatureUnit: device.temperatureUnit
			}

			if ('fanSpeeds' in capabilities && 'fanSpeed' in current) {
				built.fanLevel = device.Utils.percentToFanLevel(current.fanSpeed, capabilities.fanSpeeds)
			}

			// Never the auto fan in AUTO
			if (built.fanLevel === 'auto' && this.autoActive()) {
				const quiet = quietFanLevel(capabilities.fanSpeeds)

				if (quiet) {
					built.fanLevel = quiet
				} else {
					delete built.fanLevel
				}
			}

			if ('light' in current) {
				built.light = current.light ? 'on' : 'off'
			}

			Object.assign(built, device.Utils.sensiboFormattedSwingModes(capabilities, current))
			// AUTO's fan and swing for this run, the same as its AC writes carry
			this.applyRunFanSwing(built, mode, 'climateReact')

			return built
		}

		return sensiboFormattedClimateReactState(device, {
			smartMode: {
				enabled: true,
				type: 'temperature',
				lowTemperatureThreshold: climateReact.low,
				highTemperatureThreshold: climateReact.high,
				lowTemperatureState: build(states.lowState),
				highTemperatureState: build(states.highState),
				sync_with_ac_power: raw.smartMode?.sync_with_ac_power ?? false
			}
		})
	}

	/**
	 * Active off and the range changed from HomeKit: Climate React in Sensibo gets the new range's thresholds for the side
	 * AUTO holds, still disabled, so it shows the range and starts from it once the AC is switched on. Not before the
	 * first refresh (the payload is built from Sensibo's report).
	 * @returns {Promise<boolean>}  whether it landed
	 */
	sendRangeDisabled() {
		const device = this.device

		if (!this.raw || !this.reported) {
			return Promise.resolve(false)
		}

		const side = this.memory.direction ?? (isDirection(this.state.lastMode) ? this.state.lastMode : 'HEAT')
		const {
			low, high
		} = rangeThresholds(side, {
			low: this.state.heatTo,
			high: this.state.coolTo
		}, thresholdSettings(this.platform, device))

		return this.enqueue(async () => {
			const payload = {
				...this.climateReactPayload({
					enabled: true,
					direction: side,
					stopOnly: false,
					low,
					high
				}),
				enabled: false
			}

			try {
				await this.platform.sensiboApi.setDeviceClimateReactState(device.id, payload)
			} catch (error) {
				this.platform.log.warn(`${device.name} - Auto: sending Climate React's new range failed: ${error?.message ?? error}`)
				this.recordSend('smartMode', payload, 'failed', error)

				return false
			}

			this.recordSend('smartMode', payload, 'ok')
			this.reported = {
				...this.reported,
				climateReact: {
					enabled: false,
					low,
					high,
					...climateReactStates({
						enabled: true,
						direction: side,
						stopOnly: false,
						low,
						high
					}),
					direction: side
				},
				climateReactEnabled: false
			}

			return true
		})
	}

	/**
	 * Queues a Climate React write
	 * @param   {WantedClimateReact}  climateReact
	 * @returns {Promise<boolean>}  whether it landed
	 */
	sendClimateReact(climateReact) {
		const device = this.device

		return this.enqueue(async () => {
			// The payload carries the fan, swing and light as they are now; a change after this point marks it dirty again
			const dirty = climateReact.enabled && this.climateReactDirty

			if (dirty) {
				this.climateReactDirty = false
			}

			const payload = this.climateReactPayload(climateReact)
			const log = this.platform.log

			log.easyDebug(`${device.name} - Auto: sending Climate React ${climateReact.enabled
				? `${climateReact.direction} ${climateReact.low}-${climateReact.high}`
				: 'disabled'}`)

			try {
				await this.platform.sensiboApi.setDeviceClimateReactState(device.id, payload)
			} catch (error) {
				log.warn(`${device.name} - Auto: sending Climate React failed: ${error?.message ?? error}`)
				this.recordSend('smartMode', payload, 'failed', error)
				// The fan, swing or light change is still to be written
				this.climateReactDirty ||= dirty

				return false
			}

			this.recordSend('smartMode', payload, 'ok')

			const states = climateReact.enabled ? climateReactStates(climateReact) : null

			if (climateReact.enabled) {
				this.reportedStartTemperature = this.climateReactStateTemperature(climateReact.direction)
			}

			this.climateReactAssumed = true
			this.reported = {
				...this.reported,
				climateReact: climateReact.enabled
					? {
							enabled: true,
							low: climateReact.low,
							high: climateReact.high,
							lowState: states.lowState,
							highState: states.highState,
							direction: climateReact.direction
						}
					: {
							...(this.reported.climateReact ?? {
								low: null,
								high: null,
								lowState: null,
								highState: null,
								direction: null
							}),
							enabled: false
						},
				climateReactEnabled: climateReact.enabled
			}

			return true
		})
	}

	/**
	 * Manual COOL/HEAT (as shipped in alpha.16/17): how Sensibo's Climate React differs from what the plugin last asked
	 * for, or null when it matches
	 * @returns {null|string}
	 */
	climateReactMismatch() {
		const smartMode = this.acState.smartMode
		const mode = this.acState.mode
		const target = this.acState.targetTemperature

		if ((mode !== 'COOL' && mode !== 'HEAT') || target == null) {
			return null
		}

		if (!smartMode?.enabled) {
			return 'Climate React is off'
		}

		const {
			low, high
		} = climateReactThresholds(mode, target, thresholdSettings(this.platform, this.device))
		const starting = mode === 'HEAT' ? smartMode.lowTemperatureState : smartMode.highTemperatureState

		if (Math.abs(smartMode.lowTemperatureThreshold - low) > 0.1 || Math.abs(smartMode.highTemperatureThreshold - high) > 0.1) {
			return `thresholds ${smartMode.lowTemperatureThreshold}-${smartMode.highTemperatureThreshold}, expected ${low}-${high}`
		}

		// sharedOutdoorUnit: while the mode is held, Climate React has no start side
		if (this.memory.manualHold === mode) {
			return starting?.on ? `it can start the AC in ${mode}, which is held` : null
		}

		if (!starting?.on || starting.mode !== mode.toLowerCase()) {
			return `it does not start the AC in ${mode}`
		}

		return null
	}

	/**
	 * Manual COOL/HEAT: send Climate React again when Sensibo does not have what the plugin asked for
	 * @param {number} now
	 */
	resendClimateReactIfNeeded(now) {
		const mismatch = this.climateReactEnabled() ? this.climateReactMismatch() : null

		if (mismatch === null) {
			this.resetClimateReactResend()

			return
		}

		if (this.climateReactGaveUp) {
			return
		}

		this.climateReactMismatchSince ??= now

		if (now - this.climateReactMismatchSince >= RESEND_GIVE_UP_MILLISECONDS) {
			this.giveUpClimateReact(mismatch)

			return
		}

		if (now - this.lastClimateReactResend < RESEND_MILLISECONDS) {
			return
		}

		const message = `${this.device.name} - Auto: Climate React in Sensibo does not match (${mismatch}), sending it again`

		if (this.climateReactResends === 0) {
			this.platform.log.info(message)
		} else {
			this.platform.log.easyDebug(message)
		}

		this.climateReactResends++
		this.lastClimateReactResend = now
		this.device.stateManager.updateClimateReact()
	}

	/**
	 * Manual COOL/HEAT: Sensibo kept refusing the Climate React settings: stop sending them and show in HomeKit the
	 * target Sensibo's thresholds stand for, so HomeKit matches what the AC actually does
	 * @param {string} mismatch
	 */
	giveUpClimateReact(mismatch) {
		const smartMode = this.acState.smartMode
		const mode = this.acState.mode
		const platform = this.platform
		const sensiboTarget = !smartMode?.enabled || smartMode.lowTemperatureThreshold == null || smartMode.highTemperatureThreshold == null
			? null
			: targetFromThresholds(mode, smartMode.lowTemperatureThreshold, smartMode.highTemperatureThreshold, thresholdSettings(platform, this.device))

		this.climateReactGaveUp = true
		this.recordSend('smartMode', { mismatch }, 'reverted')

		if (sensiboTarget === null) {
			platform.log.warn(`${this.device.name} - Auto: Sensibo did not take Climate React for 30 minutes (${mismatch}), stopped sending it`)

			return
		}

		const target = Math.round(sensiboTarget * 100) / 100

		platform.log.warn(`${this.device.name} - Auto: Sensibo did not take Climate React for 30 minutes (${mismatch}),`
			+ ` stopped sending it and showing its target ${target} in HomeKit`)

		// update() changes the plugin's copy without sending anything, and refreshes HomeKit
		this.acState.update({ targetTemperature: target })
		this.device.updateHeaterCoolerTarget()
	}

}
