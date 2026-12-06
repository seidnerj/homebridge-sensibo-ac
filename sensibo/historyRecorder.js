import { isPodOffline } from './podConnection.js'
import { selectNewEvents } from './sensiboEvents.js'

// Fetches of Sensibo's event log for different pods are spaced this far apart, to stay clear of its rate limit
const EVENT_FETCH_SPACING_MILLISECONDS = 2000

/**
 * @typedef {import('./history.js').History} History
 */

/**
 * @typedef {object} PodLast  what was last recorded for a pod, so only changes are written
 * @property {string} [measurementTime]  the last measurement's own time
 * @property {string} [acState]  the last acState, as JSON without its timestamp
 * @property {string} [smartMode]  the last smartMode, as JSON
 * @property {import('./sensiboEvents.js').EventCursor | null} [eventCursor]  the last Sensibo event recorded
 */

/**
 * Decides what goes into the history and writes it. Every entry point is synchronous for its caller and swallows its
 * own errors: history must never slow or break the refresh, a send or a HomeKit set.
 */
export class HistoryRecorder {

	/**
	 * @param {Object}                   platform  the SensiboACPlatform (log, storage, activeAccessories, offlinePods)
	 * @param {History}                  history
	 * @param {() => number}             now       the clock, epoch milliseconds
	 * @param {Record<string, PodLast>}  last      the state saved under the now-store key historyLast ({} on first start)
	 */
	constructor(platform, history, now, last) {
		this.platform = platform
		this.history = history
		this.now = now
		/** @type {Record<string, PodLast>} */
		this.last = last
		/** Pods whose acState or smartMode changed since Sensibo's event log was last fetched for them */
		this.changed = new Set()
		/** Events older than this happened before this run: a startup fetch backfills them */
		this.startedAt = now()
		/** @type {Promise<void> | null} the change fetch running now */
		this.fetching = null
	}

	/**
	 * @param   {string}  podId
	 * @returns {Object | undefined}  the pod's AirConditioner accessory
	 */
	accessoryOf(podId) {
		return this.platform.activeAccessories?.find(accessory => {
			return accessory.type === 'AirConditioner' && accessory.id === podId
		})
	}

	/**
	 * The target the plugin wants for the pod: AUTO's target when AUTO runs that AC, else HomeKit's
	 * @param   {string}  podId
	 * @returns {number | null}
	 */
	requestedTarget(podId) {
		const accessory = this.accessoryOf(podId)

		return accessory?.autoClimateReact?.state?.target ?? accessory?.state?.targetTemperature ?? null
	}

	/**
	 * @param {string | null}  podId
	 * @param {Object}         record  without time; time defaults to now
	 */
	write(podId, record) {
		this.history.append(podId, {
			time: new Date(this.now()).toISOString(),
			...record
		})
	}

	/**
	 * Runs one recording step, logging instead of throwing
	 * @param {string}    what
	 * @param {Function}  step
	 */
	guard(what, step) {
		try {
			step()
		} catch (error) {
			this.platform.log.easyDebug(`History - recording ${what} failed: ${error?.message ?? error}`)
		}
	}

	save() {
		Promise.resolve(this.platform.storage.setItem('historyLast', this.last)).catch(error => {
			this.platform.log.easyDebug(`History - saving historyLast failed: ${error?.message ?? error}`)
		})
	}

	/**
	 * Records what a refresh brought for an AC: a fresh measurement (also passed to Eve), and acState or smartMode
	 * when they changed
	 * @param {Object}  accessory  the AirConditioner accessory
	 * @param {Object}  device     the pod as getAllDevices returned it
	 */
	recordRefresh(accessory, device) {
		this.guard(`${device.id}'s refresh`, () => {
			const last = this.last[device.id] ??= {}
			let wrote = false
			const measurementTime = device.measurements?.time?.time

			if (measurementTime && measurementTime !== last.measurementTime && !isPodOffline(this.platform, device.id)) {
				last.measurementTime = measurementTime
				wrote = true
				this.history.append(device.id, {
					time: measurementTime,
					source: 'sensibo',
					type: 'measurements',
					measurements: device.measurements
				})
				this.passToEve(accessory, device.measurements)
			}

			if (device.acState) {
				// The timestamp is Sensibo's response time, not a change (CLAUDE.md), so it is left out of the comparison
				const json = JSON.stringify({
					...device.acState,
					timestamp: undefined
				})

				if (json !== last.acState) {
					last.acState = json
					wrote = true
					this.changed.add(device.id)
					this.write(device.id, {
						source: 'plugin',
						type: 'acStateSeen',
						acState: device.acState,
						requestedTargetTemperature: this.requestedTarget(device.id)
					})
				}
			}

			if (device.smartMode) {
				const json = JSON.stringify(device.smartMode)

				if (json !== last.smartMode) {
					last.smartMode = json
					wrote = true
					this.changed.add(device.id)
					this.write(device.id, {
						source: 'plugin',
						type: 'smartMode',
						smartMode: device.smartMode
					})
				}
			}

			if (wrote) {
				this.save()
			}
		})
	}

	/**
	 * Eve gets the measurement as recorded, stamped with its own time; humidity only when the AC logs it
	 * @param {Object}  accessory
	 * @param {{time: {time: string}, temperature: number, humidity: number}}  measurements
	 */
	passToEve(accessory, measurements) {
		if (!accessory?.loggingService) {
			return
		}

		const entry = {
			time: Math.floor(Date.parse(measurements.time.time) / 1000),
			temp: measurements.temperature
		}

		if (!accessory.disableHumidity || accessory.DryService) {
			entry.humidity = measurements.humidity
		}

		accessory.loggingService.addEntry(entry)
	}

	/**
	 * @param {string}         podId
	 * @param {boolean}        online
	 * @param {string | null}  reason  why it is offline
	 */
	recordConnection(podId, online, reason) {
		this.guard(`${podId}'s connection`, () => {
			this.write(podId, {
				source: 'plugin',
				type: 'connection',
				online,
				reason
			})
		})
	}

	/**
	 * Copies the Sensibo events not yet recorded for a pod, as is, oldest first, and clears the pod's change
	 * @param {string}    podId
	 * @param {Object[]}  events  as getDeviceEvents returned them
	 */
	recordEvents(podId, events) {
		this.changed.delete(podId)
		this.guard(`${podId}'s Sensibo events`, () => {
			const last = this.last[podId] ??= {}
			const {
				fresh, cursor
			} = selectNewEvents(events, last.eventCursor ?? null)

			if (fresh.length === 0) {
				return
			}

			const requestedTargetTemperature = this.requestedTarget(podId)

			for (const event of fresh) {
				this.history.append(podId, {
					time: event.timestamp,
					source: 'sensibo',
					type: 'event',
					event,
					requestedTargetTemperature,
					backfilled: Date.parse(event.timestamp) < this.startedAt
				})
			}

			last.eventCursor = cursor
			this.save()
		})
	}

	/**
	 * Fetches Sensibo's event log for each pod whose state changed and whose log no refresh fetched since, spaced
	 * apart; skipped while a command is being sent. A failed fetch keeps the pod for the next call.
	 * @returns {Promise<void>}
	 */
	fetchChangedEvents() {
		if (this.fetching) {
			return this.fetching
		}

		this.fetching = this.fetchEvents([...this.changed], true).finally(() => {
			this.fetching = null
		})

		return this.fetching
	}

	/**
	 * At startup: one event-log fetch per AC, recording what happened while Homebridge was down
	 * @returns {Promise<void>}
	 */
	backfill() {
		const ids = (this.platform.activeAccessories ?? []).filter(accessory => {
			return accessory.type === 'AirConditioner'
		}).map(accessory => {
			return accessory.id
		})

		return this.fetchEvents(ids, false)
	}

	/**
	 * @param   {string[]}  ids
	 * @param   {boolean}   onlyChanged  skip a pod whose change was cleared meanwhile (a refresh fetched its log)
	 * @returns {Promise<void>}
	 */
	async fetchEvents(ids, onlyChanged) {
		let first = true

		for (const id of ids) {
			if (this.platform.setProcessing || (onlyChanged && !this.changed.has(id))) {
				continue
			}

			if (!first) {
				await new Promise(resolve => {
					setTimeout(resolve, EVENT_FETCH_SPACING_MILLISECONDS)
				})
			}

			first = false

			try {
				this.recordEvents(id, await this.platform.sensiboApi.getDeviceEvents(id))
			} catch (error) {
				this.platform.log.easyDebug(`History - fetching ${id}'s Sensibo events failed, will try again: ${error?.message ?? error}`)
			}
		}
	}

}
