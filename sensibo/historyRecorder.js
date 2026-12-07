import { createHash } from 'crypto'
import {
	renameSync, writeFileSync
} from 'fs'
import path from 'path'
import { isPodOffline } from './podConnection.js'
import { selectNewEvents } from './sensiboEvents.js'

// Fetches of Sensibo's event log for different pods are spaced this far apart, to stay clear of its rate limit
const EVENT_FETCH_SPACING_MILLISECONDS = 2000
// One apiError line per request path per this long, so a stretch of 429s does not flood the history
const API_ERROR_SPACING_MILLISECONDS = 60 * 1000
// Config keys whose values never reach the history
const SECRET_CONFIG_KEYS = new Set(['apiKey', 'username', 'password'])
// The key in `last` for records that belong to no pod
const PLATFORM_KEY = '_platform'
// How long the targets the plugin wanted are remembered, for events Sensibo lists late (as sensiboEvents.js remembers keys)
const TARGET_MEMORY_MILLISECONDS = 24 * 60 * 60 * 1000

/**
 * @typedef {import('./history.js').History} History
 */

/**
 * @typedef {object} PodLast  what was last recorded for a pod, so only changes are written
 * @property {string} [measurementTime]  the last measurement's own time
 * @property {string} [acState]  the last acState, as JSON without its timestamp
 * @property {string} [smartMode]  the last smartMode, as JSON
 * @property {import('./sensiboEvents.js').EventCursor | null} [eventCursor]  which Sensibo events were recorded
 * @property {Array<[string, number | null]>} [targets]  when the target the plugin wanted changed, and to what, oldest
 *   first
 * @property {Record<string, string>} [learned]  the last learned values, as JSON per field
 * @property {Record<string, string>} [config]  (platform only) the config at the last start, as JSON per key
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
		/** @type {Promise<void> | null} a change fetch waiting for the running one */
		this.followUp = null
		/** Pods whose event log was fetched in this run (by any fetch) */
		this.fetchedThisRun = new Set()
		/** @type {Map<string, number>} when an apiError line was last written, per request path */
		this.apiErrorAt = new Map()
		/** @type {Promise<void>} the chain of historyLast saves */
		this.saving = Promise.resolve()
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
	 * Notes the target the plugin wants now when it changed, so an event fetched later gets the target of its own time.
	 * Keeps a day of changes, and the last one before it.
	 * @param   {string}   podId
	 * @returns {boolean}  whether it changed (the caller saves)
	 */
	noteTarget(podId) {
		const target = this.requestedTarget(podId)
		const targets = (this.last[podId] ??= {}).targets ??= []

		if (targets.length > 0 && targets[targets.length - 1][1] === target) {
			return false
		}

		const now = this.now()
		const cutoff = now - TARGET_MEMORY_MILLISECONDS
		let first = 0

		targets.push([new Date(now).toISOString(), target])

		while (first + 1 < targets.length && Date.parse(targets[first + 1][0]) <= cutoff) {
			first++
		}

		targets.splice(0, first)

		return true
	}

	/**
	 * @param   {string}  podId
	 * @param   {string}  time  ISO
	 * @returns {number | null}  the target the plugin wanted at that time, null when it had noted none yet
	 */
	targetAt(podId, time) {
		const at = Date.parse(time)
		let target = null

		for (const [since, value] of this.last[podId]?.targets ?? []) {
			if (Date.parse(since) > at) {
				break
			}

			target = value
		}

		return target
	}

	/**
	 * A requested target (°C, as the plugin holds it) as record fields in the AC's own unit, so it compares with the
	 * acState's targetTemperature
	 * @param   {string}         podId
	 * @param   {number | null}  target
	 * @returns {{requestedTargetTemperature: number | null, requestedTargetTemperatureUnit: string}}
	 */
	requestedTargetFields(podId, target) {
		const unit = this.accessoryOf(podId)?.temperatureUnit === 'F' ? 'F' : 'C'

		return {
			requestedTargetTemperature: target === null || unit === 'C' ? target : Math.round((target * 1.8 + 32) * 10) / 10,
			requestedTargetTemperatureUnit: unit
		}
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

	/**
	 * Saves what was last recorded as it is now, once every line appended so far is written, so after a restart the
	 * saved state never runs ahead of the lines on disk (which would lose records). Saves run in order.
	 */
	save() {
		const snapshot = structuredClone(this.last)

		this.saving = this.saving
			.then(() => {
				return this.history.flush()
			})
			.then(() => {
				return this.platform.storage.setItem('historyLast', snapshot)
			})
			.catch(error => {
				this.platform.log.easyDebug(`History - saving historyLast failed: ${error?.message ?? error}`)
			})
	}

	/**
	 * Resolves once every queued line and save is written (Homebridge's shutdown waits a few seconds); never rejects
	 * @returns {Promise<void>}
	 */
	async flush() {
		try {
			await this.saving
			await this.history.flush()
		} catch (error) {
			this.platform.log.easyDebug(`History - flushing failed: ${error?.message ?? error}`)
		}
	}

	/**
	 * Writes every queued line and then historyLast synchronously, for Homebridge's shutdown, which does not wait for a
	 * promise. historyLast is written only when the history says every line is on disk, so the saved state never runs
	 * ahead of the lines (one still being written asynchronously leaves it to the async save, a step behind at worst).
	 * The file is node-persist 4's own: named by the key's sha256 in the now store's directory, holding {key, value}
	 * (no ttl, as the store is opened without one). Never throws.
	 */
	flushSync() {
		try {
			if (!this.history.flushSync()) {
				this.platform.log.easyDebug('History - a line was still being written at shutdown, historyLast is left to the async save')

				return
			}

			const file = path.join(this.platform.nowPath, createHash('sha256').update('historyLast').digest('hex'))
			const temp = `${file}.tmp`

			writeFileSync(temp, JSON.stringify({
				key: 'historyLast',
				value: this.last
			}), 'utf8')
			renameSync(temp, file)
		} catch (error) {
			this.platform.log.easyDebug(`History - writing the history at shutdown failed: ${error?.message ?? error}`)
		}
	}

	/**
	 * Records what a refresh brought for an AC: a fresh measurement (also passed to Eve), and acState or smartMode
	 * when they changed
	 * @param {Object}  accessory  the AirConditioner accessory
	 * @param {Object}  device     the pod as getAllDevices returned it
	 */
	recordRefresh(accessory, device) {
		this.guard(`${device.id}'s refresh`, () => {
			let wrote = this.noteTarget(device.id)
			const last = this.last[device.id] ??= {}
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
						...this.requestedTargetFields(device.id, this.requestedTarget(device.id))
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
	 * @param {import("../types.js").SensiboConnectionDetails | null | undefined}  details  Sensibo's last seen time
	 *   and dead reasons, written only when present
	 */
	recordConnection(podId, online, reason, details) {
		this.guard(`${podId}'s connection`, () => {
			this.write(podId, {
				source: 'plugin',
				type: 'connection',
				online,
				reason,
				...(details?.lastSeen === undefined ? {} : { lastSeen: details.lastSeen }),
				...(details?.deadReasons === undefined ? {} : { deadReasons: details.deadReasons })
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
		this.fetchedThisRun.add(podId)
		this.guard(`${podId}'s Sensibo events`, () => {
			const last = this.last[podId] ??= {}
			const {
				fresh, cursor
			} = selectNewEvents(events, last.eventCursor ?? null)

			if (fresh.length === 0) {
				return
			}

			for (const event of fresh) {
				this.history.append(podId, {
					time: event.timestamp,
					source: 'sensibo',
					type: 'event',
					event,
					...this.requestedTargetFields(podId, this.targetAt(podId, event.timestamp)),
					backfilled: Date.parse(event.timestamp) < this.startedAt
				})
			}

			last.eventCursor = cursor
			this.save()
		})
	}

	/**
	 * Fetches Sensibo's event log for each pod whose state changed and whose log no fetch covered since, spaced apart;
	 * a pod is skipped while a command is being sent (also from AUTO's queue) and when a fetch fails, and stays for the next call. One fetch runs
	 * at a time: a call during one runs once after it, for the pods still waiting.
	 * @returns {Promise<void>}
	 */
	fetchChangedEvents() {
		if (this.followUp) {
			return this.followUp
		}

		if (this.fetching) {
			this.followUp = this.fetching.then(() => {
				this.followUp = null

				return this.fetchChangedEvents()
			})

			return this.followUp
		}

		this.fetching = this.fetchEvents([...this.changed]).finally(() => {
			this.fetching = null
		})

		return this.fetching
	}

	/**
	 * At startup: each AC whose event log no fetch covered yet in this run waits for one, to record what happened while
	 * Homebridge was down; it goes through the same queue as the change fetch, so no pod is fetched twice
	 * @returns {Promise<void>}
	 */
	backfill() {
		for (const accessory of this.platform.activeAccessories ?? []) {
			if (accessory.type === 'AirConditioner' && !this.fetchedThisRun.has(accessory.id)) {
				this.changed.add(accessory.id)
			}
		}

		return this.fetchChangedEvents()
	}

	/**
	 * @param   {string[]}  ids
	 * @returns {Promise<void>}
	 */
	async fetchEvents(ids) {
		let first = true

		for (const id of ids) {
			// A pod whose command is being sent (HomeKit's, or AUTO's queue) waits for the next call: the log fetched after
			// it holds its event, and the fetch does not compete with the send for Sensibo's rate limit
			if (this.platform.setProcessing || this.accessoryOf(id)?.autoClimateReact?.inFlight > 0 || !this.changed.has(id)) {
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

	/**
	 * A change the user made from HomeKit
	 * @param {string}   podId
	 * @param {string}   prop  the state property, e.g. targetTemperature, mode, active
	 * @param {unknown}  from
	 * @param {unknown}  to
	 */
	recordHomeKit(podId, prop, from, to) {
		this.guard(`${podId}'s HomeKit change`, () => {
			if (this.noteTarget(podId)) {
				this.save()
			}

			this.write(podId, {
				source: 'plugin',
				type: 'homekit',
				prop,
				from,
				to,
				...this.requestedTargetFields(podId, prop === 'targetTemperature' ? /** @type {number} */ (to) : this.requestedTarget(podId))
			})
		})
	}

	/**
	 * An AUTO decision or phase change, as AUTO logged it
	 * @param {string}  podId
	 * @param {{type: string, [key: string]: unknown}}  event  a policy event
	 */
	recordAuto(podId, event) {
		this.guard(`${podId}'s AUTO event`, () => {
			if (this.noteTarget(podId)) {
				this.save()
			}

			const {
				type, ...fields
			} = event

			this.write(podId, {
				source: 'plugin',
				type: 'auto',
				event: type,
				...fields
			})
		})
	}

	/**
	 * What AUTO learned about the room, written when a field changed (only the changed fields)
	 * @param {string}  podId
	 * @param {Record<string, unknown>}  learned  e.g. {tau, lastMode}
	 */
	recordLearned(podId, learned) {
		this.guard(`${podId}'s learned state`, () => {
			const last = (this.last[podId] ??= {}).learned ??= {}
			const changed = {}

			for (const [key, value] of Object.entries(learned)) {
				const json = JSON.stringify(value ?? null)

				if (json !== last[key]) {
					last[key] = json
					changed[key] = value
				}
			}

			if (Object.keys(changed).length > 0) {
				this.write(podId, {
					source: 'plugin',
					type: 'learned',
					...changed
				})
				this.save()
			}
		})
	}

	/**
	 * A command the plugin sent and how it ended
	 * @param {string}  podId
	 * @param {{origin: string, kind: string, payload: Object, outcome: string, error?: string}}  send
	 */
	recordSend(podId, send) {
		this.guard(`${podId}'s send`, () => {
			if (this.noteTarget(podId)) {
				this.save()
			}

			this.write(podId, {
				source: 'plugin',
				type: 'send',
				...send
			})
		})
	}

	/**
	 * A failed Sensibo request; at most one line per path per minute
	 * @param {string}         path    the request path, e.g. /pods/<id>/events
	 * @param {number | null}  status
	 * @param {string}         message
	 */
	recordApiError(path, status, message) {
		this.guard(`an API error on ${path}`, () => {
			const now = this.now()

			if (now - (this.apiErrorAt.get(path) ?? -Infinity) < API_ERROR_SPACING_MILLISECONDS) {
				return
			}

			this.apiErrorAt.set(path, now)
			this.write(/^\/pods\/([^/?]+)/.exec(path)?.[1] ?? null, {
				source: 'plugin',
				type: 'apiError',
				path,
				status,
				message
			})
		})
	}

	/**
	 * The plugin started: its version and the config keys that changed since the last start (secret keys left out)
	 * @param {string}  version
	 * @param {Record<string, unknown>}  config  the platform config as Homebridge passed it
	 */
	recordStart(version, config) {
		this.guard('the start', () => {
			const platformLast = this.last[PLATFORM_KEY] ??= {}
			const before = platformLast.config ?? {}
			/** @type {Record<string, string>} */
			const now = {}

			for (const [key, value] of Object.entries(config)) {
				if (!SECRET_CONFIG_KEYS.has(key)) {
					now[key] = JSON.stringify(value)
				}
			}

			const changedKeys = [...new Set([...Object.keys(before), ...Object.keys(now)])].filter(key => {
				return before[key] !== now[key]
			}).sort()

			platformLast.config = now
			this.write(null, {
				source: 'plugin',
				type: 'start',
				version,
				changedKeys
			})
			this.save()
		})
	}

}
