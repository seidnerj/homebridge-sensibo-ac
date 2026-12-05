import eventKinds from '../sensibo/eventKinds.json' with { type: 'json' }

// Direction (COOL/HEAT) is decided from how the room drifts while the AC is off, using the pod's readings (~every 90s).
// Readings right after the AC stops are skipped, since the room still coasts on the last cycle.
const SETTLE_MILLISECONDS = 5 * 60 * 1000
// Passive drift needed before its direction is trusted
const WINDOW_MILLISECONDS = 30 * 60 * 1000
// °C per hour; a flatter drift means the room is holding on its own
const MIN_SLOPE_PER_HOUR = 0.4
// How often a failed Sensibo history read is tried again
const HISTORY_RETRY_MILLISECONDS = 5 * 60 * 1000
// Climate React settings that Sensibo does not have (a send failed, e.g. during a 429 outage) are sent again this often,
// for at most RESEND_GIVE_UP_MILLISECONDS; then HomeKit is moved back to what Sensibo has
const RESEND_MILLISECONDS = 3 * 60 * 1000
const RESEND_GIVE_UP_MILLISECONDS = 30 * 60 * 1000

/**
 * Least-squares slope of the samples, in degrees per hour
 * @param {{time: number, value: number}[]} samples time is epoch milliseconds
 * @returns {number}
 */
function slopePerHour(samples) {
	const meanTime = samples.reduce((sum, sample) => {
		return sum + sample.time
	}, 0) / samples.length
	const meanValue = samples.reduce((sum, sample) => {
		return sum + sample.value
	}, 0) / samples.length
	let numerator = 0
	let denominator = 0

	for (const sample of samples) {
		numerator += (sample.time - meanTime) * (sample.value - meanValue)
		denominator += (sample.time - meanTime) ** 2
	}

	return denominator === 0 ? 0 : numerator / denominator * 60 * 60 * 1000
}

/**
 * Passive drift over the trailing window of one continuous AC-off period, or null if the period is too short
 * @param {{time: number, value: number}[]} samples
 * @param {number} offSince when the AC turned off
 * @param {number} until end of the off period
 * @returns {null|number}
 */
export function driftSlope(samples, offSince, until) {
	const windowStart = until - WINDOW_MILLISECONDS

	if (windowStart < offSince + SETTLE_MILLISECONDS) {
		return null
	}

	const windowed = samples.filter(sample => {
		return sample.time >= windowStart && sample.time <= until
	})

	if (windowed.length < 3) {
		return null
	}

	return slopePerHour(windowed)
}

/**
 * The direction is sticky: being past the opposite setpoint is not enough, the room must also be drifting further
 * past it with the AC off. With no direction yet the drift decides, and a room that is not drifting (or whose drift is
 * unknown) is judged by where it sits: below heatBelow it needs heat, above coolAbove cooling.
 * @param {null|string} direction 'COOL', 'HEAT' or null
 * @param {number} temperature
 * @param {null|number} slope
 * @param {number} heatBelow  target minus the switch margin
 * @param {number} coolAbove  target plus the switch margin
 * @returns {null|string}
 */
export function nextDirection(direction, temperature, slope, heatBelow, coolAbove) {
	const rising = slope !== null && slope > MIN_SLOPE_PER_HOUR
	const falling = slope !== null && slope < -MIN_SLOPE_PER_HOUR

	if (direction === null) {
		if (rising) {
			return 'COOL'
		}

		if (falling) {
			return 'HEAT'
		}

		// A steady room settles where it is
		if (temperature < heatBelow) {
			return 'HEAT'
		}

		return temperature > coolAbove ? 'COOL' : null
	}

	if (slope === null) {
		return direction
	}

	if (direction === 'COOL' && falling && temperature < heatBelow) {
		return 'HEAT'
	}

	if (direction === 'HEAT' && rising && temperature > coolAbove) {
		return 'COOL'
	}

	return direction
}

/**
 * Drift of the most recent AC-off period found in Sensibo's history
 * @param {Object[]} events  Sensibo device events
 * @param {{time: string, value: number}[]} measurements
 * @param {number} now
 * @returns {null|number}
 */
export function historicalDriftSlope(events, measurements, now) {
	const acStateChanges = events
		.filter(event => {
			return event.eventKind == eventKinds.AC_STATE.CHANGED && event.details?.resultingAcState
		})
		.map(event => {
			return {
				time: Date.parse(event.timestamp),
				on: event.details.resultingAcState.on
			}
		})
		.sort((a, b) => {
			return a.time - b.time
		})
	const offPeriods = []
	let offSince = null

	for (const change of acStateChanges) {
		if (!change.on && offSince === null) {
			offSince = change.time
		} else if (change.on && offSince !== null) {
			offPeriods.push({
				offSince,
				until: change.time
			})
			offSince = null
		}
	}

	if (offSince !== null) {
		offPeriods.push({
			offSince,
			until: now
		})
	}

	const samples = measurements.map(measurement => {
		return {
			time: Date.parse(measurement.time),
			value: measurement.value
		}
	})

	for (const period of offPeriods.reverse()) {
		const slope = driftSlope(samples, period.offSince, period.until)

		if (slope !== null) {
			return slope
		}
	}

	return null
}

/**
 * Climate React as auto: HomeKit AUTO is implemented by the plugin instead of the AC. Climate React cycles the AC
 * around one target, and the plugin picks cooling or heating from the room's passive drift. HomeKit shows AUTO as a
 * heat-to/cool-to pair, so both handles show the target (or, with climateReactAutoWindow, a window one degree either
 * side of it) and moving either one sets it.
 */
export default class AutoClimateReact {

	/**
	 * @param {Object} device    the AirConditioner accessory
	 * @param {Object} platform
	 */
	constructor(device, platform) {
		this.device = device
		this.platform = platform

		// How far past the target the room must drift with the AC off before AUTO switches direction: one degree of the
		// AC's own unit
		/** @type {number} */
		this.switchMargin = device.usesFahrenheit ? 5 / 9 : 1
		// How far either AUTO handle sits from the target in HomeKit: 0 shows the target on both, or with
		// climateReactAutoWindow a 2-degree window around it
		/** @type {number} */
		this.displayMargin = platform.climateReactAutoWindow ? this.switchMargin : 0

		const acState = this.acState

		platform.cachedState.autoClimateReact ??= {}
		// Persisted with the rest of the cached state (see save), so a restart keeps the direction and target
		this.state = platform.cachedState.autoClimateReact[device.id] ??= {
			active: acState.active && (acState.mode === 'COOL' || acState.mode === 'HEAT'),
			auto: false,
			direction: null,
			target: acState.targetTemperature ?? 25
		}

		// Saved by a version that kept separate cool-to and heat-to setpoints: their middle becomes the target
		if (this.state.target === undefined) {
			const middle = (this.state.coolTo + this.state.heatTo) / 2

			this.state.target = device.usesFahrenheit ? middle : Math.round(middle)
			delete this.state.coolTo
			delete this.state.heatTo
		}

		this.state.target = this.clampTarget(this.state.target)

		const {
			COOL, HEAT
		} = device.temperatureRanges ?? {}

		if (COOL && HEAT && (HEAT.bounds.minValue > COOL.bounds.maxValue || COOL.bounds.minValue > HEAT.bounds.maxValue)) {
			platform.log.warn(`${device.name} - Auto: the COOL and HEAT ranges share no temperature, targets are not limited`)
		}

		/** @type {null|Promise<null|number>} */
		this.historyLookup = null
		// A failed history read is retried from onRefresh, at most every HISTORY_RETRY_MILLISECONDS
		this.historyPending = false
		this.lastHistoryAttempt = 0
		/** @type {null|number} */
		this.offSince = null
		/** @type {{time: number, value: number}[]} */
		this.samples = []
		// When the pod was first seen offline: AUTO waits, and the re-send give-up clock stops (see onRefresh)
		/** @type {null|number} */
		this.offlineSince = null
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
		return Promise.resolve(this.platform.storage.setItem('state', this.platform.cachedState))
			.catch(error => {
				this.platform.log.warn(`${this.device.name} - Auto: could not save its state: ${error?.message ?? error}`)
			})
	}

	/**
	 * Whether Climate React should be enabled, given the user's selection
	 * @returns {boolean}
	 */
	climateReactEnabled() {
		if (!this.state.active) {
			return false
		}

		if (this.state.auto) {
			return this.state.direction !== null
		}

		return this.acState.mode === 'COOL' || this.acState.mode === 'HEAT'
	}

	/**
	 * @param {boolean} active
	 */
	setActive(active) {
		this.state.active = active
		this.save()
	}

	/**
	 * Manual COOL/HEAT: Climate React with the direction pinned. Also becomes the direction AUTO resumes from.
	 * @param {string} mode 'COOL' or 'HEAT'
	 */
	selectManual(mode) {
		this.state.active = true
		this.state.auto = false
		this.state.direction = mode
		this.save()
	}

	/** What HomeKit shows as heat-to */
	get heatTo() {
		return this.state.target - this.displayMargin
	}

	/** What HomeKit shows as cool-to */
	get coolTo() {
		return this.state.target + this.displayMargin
	}

	/** Below this, a room falling with the AC off switches AUTO from cooling to heating */
	get heatBelow() {
		return this.state.target - this.switchMargin
	}

	/** Above this, a room rising with the AC off switches AUTO from heating to cooling */
	get coolAbove() {
		return this.state.target + this.switchMargin
	}

	/**
	 * The nearest target the AC accepts (a whole degree in its unit) inside both the COOL and HEAT ranges HomeKit shows
	 * @param {number} target
	 * @returns {number}
	 */
	clampTarget(target) {
		const {
			COOL, HEAT
		} = this.device.temperatureRanges ?? {}
		// Whole degrees, so the AC reports back exactly the stored target (see onRefresh)
		const snapped = this.device.usesFahrenheit ? (Math.round(target * 1.8 + 32) - 32) / 1.8 : Math.round(target)
		// The shown handles must also stay inside their ranges: heat-to within HEAT's, cool-to within COOL's
		const low = Math.max((HEAT?.bounds.minValue ?? -Infinity) + this.displayMargin, COOL?.bounds.minValue ?? -Infinity)
		const high = Math.min((COOL?.bounds.maxValue ?? Infinity) - this.displayMargin, HEAT?.bounds.maxValue ?? Infinity)

		if (low > high) {
			return snapped
		}

		return Math.min(Math.max(snapped, low), high)
	}

	/**
	 * @param {number} target  clamped to the ranges HomeKit shows
	 */
	setTarget(target) {
		const clamped = this.clampTarget(target)

		if (Math.abs(clamped - target) > 0.01) {
			this.platform.log.easyDebug(`${this.device.name} - Auto: target ${target} moved to ${clamped} to stay within the supported temperatures`)
		}

		this.state.target = clamped
		// A new target gets a fresh 30 minutes of re-sends
		this.resetClimateReactResend()
		this.save()
	}

	/**
	 * A handle written from HomeKit in AUTO. Home sends both handles even when only one moved, so the writes of one
	 * request are taken together: the handle that moved sets the target (sliding the window, with
	 * climateReactAutoWindow), and both moving (e.g. Siri) set it to their middle. Both handles are pushed back after
	 * HAP has stored the written values, which would otherwise overwrite them.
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
			// Each moved handle asks for the target it would show around; both moving give their middle
			const moved = [
				heatTo === undefined ? undefined : heatTo + this.displayMargin,
				coolTo === undefined ? undefined : coolTo - this.displayMargin
			].filter(wanted => {
				return wanted !== undefined
			})

			this.pendingHandles = {}
			this.pendingHandlesFlush = false

			if (moved.length) {
				const target = moved.reduce((sum, written) => {
					return sum + written
				}, 0) / moved.length

				this.platform.log.info(`${this.device.name} - Auto: target set to ${target}`)
				this.setTarget(target)
			}

			this.apply()
			this.device.updateHeaterCoolerTarget()

			// HAP sends an update only when the value changed, and it already holds the value Home just wrote, which may
			// equal the target while Home shows an older one. Notify both handles regardless.
			const service = this.device.HeaterCoolerService
			const { Characteristic } = this.platform.api.hap

			for (const characteristic of [Characteristic.HeatingThresholdTemperature, Characteristic.CoolingThresholdTemperature]) {
				const characteristicHandle = service?.getCharacteristic(characteristic)

				characteristicHandle?.sendEventNotification(characteristicHandle.value)
			}
		})
	}

	async enterAuto() {
		this.state.active = true
		this.state.auto = true
		this.save()
		this.apply()

		if (this.state.direction !== null) {
			return
		}

		await this.decideFromHistory()
	}

	/**
	 * With no direction yet, decide from Sensibo's history of the room with the AC off, or from where the room sits
	 */
	async decideFromHistory() {
		// The room's reading is frozen: decide once the pod is back (onRefresh retries a pending history read)
		if (this.device.podOffline()) {
			this.historyPending = true

			return
		}

		// HomeKit sends several characteristics at once (Active, mode, setpoints), so share one history lookup
		this.historyLookup ??= this.historicalSlope().finally(() => {
			this.historyLookup = null
		})

		const slope = await this.historyLookup
		const direction = nextDirection(null, this.acState.currentTemperature, slope, this.heatBelow, this.coolAbove)

		if (direction !== null && this.state.active && this.state.auto && this.state.direction === null) {
			this.switchDirection(direction, slope, 'history')
		}
	}

	/**
	 * @returns {Promise<null|number>}
	 */
	async historicalSlope() {
		this.lastHistoryAttempt = Date.now()

		try {
			const events = await this.platform.sensiboApi.getDeviceEvents(this.device.id)
			const measurements = await this.platform.sensiboApi.getDeviceHistoricalMeasurements(this.device.id, 1)

			this.historyPending = false

			return historicalDriftSlope(events, measurements.temperature, Date.now())
		} catch (err) {
			this.historyPending = true
			this.platform.log.warn(`${this.device.name} - Auto: could not read Sensibo history, will try again: ${err?.message ?? JSON.stringify(err)}`)

			return null
		}
	}

	/**
	 * @param {string} direction
	 * @param {null|number} slope
	 * @param {string} source
	 */
	switchDirection(direction, slope, source) {
		const drift = slope === null ? 'no drift known' : `drifting ${slope.toFixed(2)}°C/h with the AC off`

		this.platform.log.info(`${this.device.name} - Auto: ${this.state.direction ?? 'undecided'} -> ${direction}`
			+ ` (${source}: room ${this.acState.currentTemperature}°C, target ${this.state.target}°C, ${drift})`)
		this.state.direction = direction
		this.save()
		this.apply()
	}

	/**
	 * Point the AC and Climate React at the current direction's setpoint. With no direction yet, keep the AC off
	 * so the room's passive drift can be observed.
	 */
	apply() {
		const device = this.device

		// An offline pod takes no commands and its reading is frozen: onRefresh applies again once it is back
		if (!this.state.active || !this.state.auto || device.podOffline()) {
			return
		}

		// Setting device.state goes through StateHandler, which sends the command
		if (this.state.direction === null) {
			// Always send off, even when the plugin already thinks the AC is off (it may have missed the IR command):
			// a plain set of an unchanged value is skipped without allowRepeatedCommands, '_' always sends
			if (device.state.active === false && !this.platform.allowRepeatedCommands) {
				device.state._ = {
					...device.state,
					active: false
				}
			} else {
				device.state.active = false
			}

			device.stateManager.updateClimateReact()

			return
		}

		const cooling = this.state.direction === 'COOL'
		const modeChanged = device.state.mode !== this.state.direction

		device.state.mode = this.state.direction
		device.state.targetTemperature = this.state.target
		device.stateManager.updateClimateReact()

		// Climate React only reacts to crossing a threshold, so start or stop the AC ourselves if the room is already
		// past one. Between the thresholds a running cycle is left to finish, unless the direction just changed.
		const smartMode = this.acState.smartMode
		const temperature = this.acState.currentTemperature
		const pastStart = cooling ? temperature > smartMode.highTemperatureThreshold : temperature < smartMode.lowTemperatureThreshold
		const pastStop = cooling ? temperature < smartMode.lowTemperatureThreshold : temperature > smartMode.highTemperatureThreshold

		if (pastStart) {
			device.state.active = true
		} else if (pastStop || modeChanged || !device.state.active) {
			device.state.active = false
		}
	}

	/**
	 * How Sensibo's Climate React differs from what the plugin last asked for (the thresholds updateClimateReact builds
	 * around the target, and the side that starts the AC), or null when it matches
	 * @returns {null|string}
	 */
	climateReactMismatch() {
		const smartMode = this.acState.smartMode
		const mode = this.state.auto ? this.state.direction : this.acState.mode
		const target = this.state.auto ? this.state.target : this.acState.targetTemperature

		if ((mode !== 'COOL' && mode !== 'HEAT') || target == null) {
			return null
		}

		// The AC itself is pointed elsewhere: onRefresh re-points it, which sends Climate React too
		if (this.state.auto && (this.acState.mode !== mode || Math.abs(this.acState.targetTemperature - target) > 0.01)) {
			return null
		}

		if (!smartMode?.enabled) {
			return 'Climate React is off'
		}

		const platform = this.platform
		const degree = this.device.usesFahrenheit ? 1.8 : 1
		const heating = mode === 'HEAT'
		const offset = platform.climateReactAutoSetupOffset ?? 0
		const high = target + degree * (heating ? platform.climateReactOvershoot : platform.climateReactRestartDrift) + offset
		const low = target - degree * (heating ? platform.climateReactRestartDrift : platform.climateReactOvershoot) + offset
		const starting = heating ? smartMode.lowTemperatureState : smartMode.highTemperatureState

		if (Math.abs(smartMode.lowTemperatureThreshold - low) > 0.1 || Math.abs(smartMode.highTemperatureThreshold - high) > 0.1) {
			return `thresholds ${smartMode.lowTemperatureThreshold}-${smartMode.highTemperatureThreshold}, expected ${low}-${high}`
		}

		if (!starting?.on || starting.mode !== mode.toLowerCase()) {
			return `it does not start the AC in ${mode}`
		}

		return null
	}

	/**
	 * Send Climate React again when Sensibo does not have what the plugin asked for: a failed send is not retried
	 * otherwise, and Climate React would keep cycling around an old target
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
	 * Sensibo kept refusing the Climate React settings: stop sending them and show in HomeKit the target Sensibo's
	 * thresholds stand for, so HomeKit matches what the AC actually does. A new target from HomeKit tries again.
	 * @param {string} mismatch
	 */
	giveUpClimateReact(mismatch) {
		const smartMode = this.acState.smartMode
		const mode = this.state.auto ? this.state.direction : this.acState.mode
		const platform = this.platform
		const degree = this.device.usesFahrenheit ? 1.8 : 1
		const offset = platform.climateReactAutoSetupOffset ?? 0
		const sensiboTarget = !smartMode?.enabled || smartMode.lowTemperatureThreshold == null || smartMode.highTemperatureThreshold == null
			? null
			: mode === 'HEAT'
				? smartMode.highTemperatureThreshold - degree * platform.climateReactOvershoot - offset
				: smartMode.lowTemperatureThreshold + degree * platform.climateReactOvershoot - offset

		this.climateReactGaveUp = true

		if (sensiboTarget === null) {
			platform.log.warn(`${this.device.name} - Auto: Sensibo did not take Climate React for 30 minutes (${mismatch}), stopped sending it`)

			return
		}

		const target = Math.round(sensiboTarget * 100) / 100

		platform.log.warn(`${this.device.name} - Auto: Sensibo did not take Climate React for 30 minutes (${mismatch}),`
			+ ` stopped sending it and showing its target ${target} in HomeKit`)

		if (this.state.auto) {
			this.state.target = target
			this.save()
		}

		// update() changes the plugin's copy without sending anything, and refreshes HomeKit
		this.acState.update({ targetTemperature: target })
		this.device.updateHeaterCoolerTarget()
	}

	/**
	 * The pod is back: the time it was offline does not count towards giving up on re-sends, and the drift is observed
	 * afresh (onRefresh then points the AC from the fresh reading)
	 * @param {number} now
	 */
	resumeAfterOffline(now) {
		if (this.climateReactMismatchSince !== null) {
			this.climateReactMismatchSince += now - this.offlineSince
		}

		this.offlineSince = null
		this.offSince = null
		this.samples = []
	}

	/**
	 * Called after every state refresh from Sensibo
	 */
	onRefresh() {
		const now = Date.now()
		const acState = this.acState

		// An offline pod's reading is frozen and commands to it fail: decide and send nothing until it is back
		if (this.device.podOffline()) {
			this.offlineSince ??= now

			return
		}

		const resumed = this.offlineSince !== null

		if (resumed) {
			this.resumeAfterOffline(now)
		}

		if (acState.active) {
			this.offSince = null
			this.samples = []
		} else {
			this.offSince ??= now
			this.samples.push({
				time: now,
				value: acState.currentTemperature
			})
			this.samples = this.samples.filter(sample => {
				return sample.time >= now - WINDOW_MILLISECONDS
			})
		}

		// Climate React left on when it should be off (e.g. the command to disable it failed during a Sensibo outage)
		if (acState.smartMode?.enabled && !this.climateReactEnabled()) {
			this.platform.log.info(`${this.device.name} - Auto: Climate React is still on in Sensibo, turning it off`)
			this.device.stateManager.updateClimateReact()
		}

		// After the pod was offline, AUTO points the AC from the fresh reading below (with a direction to point it at:
		// without one apply() would send off, an IR beep for nothing). That apply() sends Climate React too, so it counts
		// as this tick's re-send and a single command goes out.
		const reapply = resumed && this.state.active && this.state.auto && this.state.direction !== null

		if (reapply) {
			this.lastClimateReactResend = now
		}

		this.resendClimateReactIfNeeded(now)

		if (!this.state.active || !this.state.auto) {
			return
		}

		if (this.state.direction === null && this.historyPending && this.historyLookup === null
			&& now - this.lastHistoryAttempt >= HISTORY_RETRY_MILLISECONDS) {
			this.decideFromHistory()
				.catch(error => {
					this.platform.log.warn(`${this.device.name} - Auto: retrying Sensibo history failed: ${error?.message ?? error}`)
				})
		}

		// The AC drifted from what AUTO points it at (e.g. a target migrated from an older version, or a change made
		// outside HomeKit): point it back. After the pod was offline, point it from the fresh reading. Applied after the
		// re-send check above, so the re-send give-up clock carries on from where it stopped.
		if (reapply || (this.state.direction !== null
			&& (acState.mode !== this.state.direction || Math.abs(acState.targetTemperature - this.state.target) > 0.01))) {
			this.apply()
		}

		if (this.offSince === null) {
			return
		}

		const slope = driftSlope(this.samples, this.offSince, now)
		const direction = nextDirection(this.state.direction, acState.currentTemperature, slope, this.heatBelow, this.coolAbove)

		if (direction !== this.state.direction) {
			this.switchDirection(direction, slope, 'observed')
		}
	}

}
