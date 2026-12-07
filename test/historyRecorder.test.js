import {
	beforeEach, test
} from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'crypto'
import fs from 'fs/promises'
import {
	existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync
} from 'fs'
import os from 'os'
import path from 'path'
import nodePersist from 'node-persist'
import { createHistory } from '../sensibo/history.js'
import { HistoryRecorder } from '../sensibo/historyRecorder.js'
import { updatePodConnections } from '../sensibo/podConnection.js'
import {
	acDevice, fakePlatform, makeAirConditioner
} from './helpers.js'

const NOW = Date.parse('2026-12-06T15:00:00Z')
let platform
let history
let eve
let accessory

/**
 * @param   {object}  [overrides]
 * @returns {object}
 */
function device(overrides) {
	return acDevice({}, {
		connectionStatus: {
			isAlive: true,
			lastSeen: {
				time: new Date(NOW).toISOString(),
				secondsAgo: 10
			}
		},
		measurements: {
			time: {
				time: '2026-12-06T14:59:30Z',
				secondsAgo: 30
			},
			temperature: 22.4,
			humidity: 61
		},
		smartMode: {
			enabled: true,
			type: 'temperature',
			lowTemperatureThreshold: 23,
			highTemperatureThreshold: 24
		},
		...overrides
	})
}

/**
 * @param   {string}  type
 * @returns {object[]}
 */
function written(type) {
	return history.appends.filter(([, record]) => {
		return record.type === type
	}).map(([, record]) => {
		return record
	})
}

/**
 * @returns {HistoryRecorder}
 */
function recorder() {
	return new HistoryRecorder(platform, history, () => {
		return NOW
	}, {})
}

beforeEach(() => {
	platform = fakePlatform({ enableHistoryStorage: true })
	history = {
		appends: [],
		append(podId, record) {
			this.appends.push([podId, record])
		},
		flush: async () => {}
	}
	eve = []
	accessory = {
		type: 'AirConditioner',
		id: 'pod1',
		state: { targetTemperature: 24 },
		loggingService: {
			addEntry: entry => {
				eve.push(entry)
			}
		}
	}
	platform.activeAccessories = [accessory]
})

test('first refresh writes measurements, acStateSeen and smartMode once', () => {
	const r = recorder()

	r.recordRefresh(accessory, device())

	assert.equal(written('measurements').length, 1)
	assert.equal(written('acStateSeen').length, 1)
	assert.equal(written('smartMode').length, 1)
	assert.deepEqual(written('measurements')[0], {
		time: '2026-12-06T14:59:30Z',
		source: 'sensibo',
		type: 'measurements',
		measurements: device().measurements
	})
	assert.equal(history.appends[0][0], 'pod1')

	r.recordRefresh(accessory, device())

	assert.equal(history.appends.length, 3)
})

test('a new measurement time writes one measurements line and one Eve entry with the measurement\'s own time', () => {
	const r = recorder()

	r.recordRefresh(accessory, device())
	r.recordRefresh(accessory, device({
		measurements: {
			time: {
				time: '2026-12-06T15:01:00Z',
				secondsAgo: 5
			},
			temperature: 22.6,
			humidity: 60
		}
	}))

	assert.equal(written('measurements').length, 2)
	assert.deepEqual(eve, [{
		time: Date.parse('2026-12-06T14:59:30Z') / 1000,
		temp: 22.4,
		humidity: 61
	}, {
		time: Date.parse('2026-12-06T15:01:00Z') / 1000,
		temp: 22.6,
		humidity: 60
	}])
})

test('offline pod writes no measurements and no Eve entry', () => {
	const offline = device({ connectionStatus: { isAlive: false } })

	updatePodConnections(platform, [offline], NOW)
	updatePodConnections(platform, [offline], NOW)
	recorder().recordRefresh(accessory, offline)

	assert.equal(written('measurements').length, 0)
	assert.deepEqual(eve, [])
})

test('acStateSeen carries requestedTargetTemperature from AUTO\'s target, not the 30 sent', () => {
	accessory.autoClimateReact = { state: { target: 23 } }

	recorder().recordRefresh(accessory, device({
		acState: {
			on: true,
			mode: 'heat',
			targetTemperature: 30,
			temperatureUnit: 'C',
			fanLevel: 'low'
		}
	}))

	const [seen] = written('acStateSeen')

	assert.equal(seen.requestedTargetTemperature, 23)
	assert.equal(seen.acState.targetTemperature, 30)
	assert.equal(seen.source, 'plugin')
})

test('a fan change alone writes acStateSeen; a timestamp-only change does not', () => {
	const r = recorder()
	const base = device()

	r.recordRefresh(accessory, base)
	r.recordRefresh(accessory, device({
		acState: {
			...base.acState,
			timestamp: { time: '2026-12-06T15:00:10Z' }
		}
	}))

	assert.equal(written('acStateSeen').length, 1)

	r.recordRefresh(accessory, device({
		acState: {
			...base.acState,
			fanLevel: 'low'
		}
	}))

	assert.equal(written('acStateSeen').length, 2)
	assert.deepEqual([...r.changed], ['pod1'])
})

test('humidity is left out of Eve when the AC does not log it', () => {
	accessory.disableHumidity = true

	recorder().recordRefresh(accessory, device())

	assert.deepEqual(eve, [{
		time: Date.parse('2026-12-06T14:59:30Z') / 1000,
		temp: 22.4
	}])
})

test('connection lines carry the state and reason', () => {
	const r = recorder()

	r.recordConnection('pod1', false, 'not alive', {})
	r.recordConnection('pod1', true, null, {})

	assert.deepEqual(written('connection').map(record => {
		return [record.online, record.reason]
	}), [[false, 'not alive'], [true, null]])
})

test('an offline connection line carries Sensibo\'s last seen time and dead reasons, only when given', () => {
	const r = recorder()

	r.recordConnection('pod1', false, 'not alive', {
		lastSeen: '2026-12-07T06:57:28Z',
		deadReasons: ['staleConnection', 'disconnected:unexpectedDisconnection']
	})
	r.recordConnection('pod1', false, 'not alive', { deadReasons: [] })
	r.recordConnection('pod1', true, null, {})

	const records = written('connection').map(record => {
		const copy = { ...record }

		delete copy.time

		return copy
	})

	assert.deepEqual(records, [
		{
			source: 'plugin',
			type: 'connection',
			online: false,
			reason: 'not alive',
			lastSeen: '2026-12-07T06:57:28Z',
			deadReasons: ['staleConnection', 'disconnected:unexpectedDisconnection']
		},
		{
			source: 'plugin',
			type: 'connection',
			online: false,
			reason: 'not alive',
			deadReasons: []
		},
		{
			source: 'plugin',
			type: 'connection',
			online: true,
			reason: null
		}
	])
})

test('a connection line with missing Sensibo details does not throw', () => {
	const r = recorder()

	assert.doesNotThrow(() => {
		r.recordConnection('pod1', false, 'stale', null)
		r.recordConnection('pod1', false, 'stale', undefined)
	})
	assert.equal(written('connection').length, 2)
	assert.deepEqual(Object.keys(written('connection')[0]).sort(), ['online', 'reason', 'source', 'time', 'type'])
})

test('the last recorded values are saved to the now store', async () => {
	const saved = {}

	platform.storage.setItem = async (key, value) => {
		saved[key] = value
	}

	const r = recorder()

	r.recordRefresh(accessory, device())
	await r.flush()

	assert.equal(saved.historyLast.pod1.measurementTime, '2026-12-06T14:59:30Z')
})

test('the cursor is saved only after the lines appended before it are written, as it was then', async () => {
	const saves = []
	let release

	history.flush = () => {
		return new Promise(resolve => {
			release = resolve
		})
	}
	platform.storage.setItem = async (key, value) => {
		saves.push(value)
	}

	const r = recorder()

	r.recordRefresh(accessory, device())
	await new Promise(resolve => {
		setImmediate(resolve)
	})

	assert.deepEqual(saves, [], 'not saved while its lines are still queued')

	r.last.pod1.measurementTime = 'changed later'
	release()
	await new Promise(resolve => {
		setImmediate(resolve)
	})

	assert.equal(saves.length, 1)
	assert.equal(saves[0].pod1.measurementTime, '2026-12-06T14:59:30Z')
})

test('saves are written in order and flush waits for the last one', async () => {
	const saves = []

	platform.storage.setItem = async (key, value) => {
		await new Promise(resolve => {
			setTimeout(resolve, saves.length === 0 ? 20 : 0)
		})
		saves.push(value.pod1.measurementTime)
	}

	const r = recorder()

	r.recordRefresh(accessory, device())
	r.recordRefresh(accessory, device({
		measurements: {
			time: {
				time: '2026-12-06T15:01:00Z',
				secondsAgo: 5
			},
			temperature: 22.6,
			humidity: 60
		}
	}))
	await r.flush()

	assert.deepEqual(saves, ['2026-12-06T14:59:30Z', '2026-12-06T15:01:00Z'])
})

test('flush never rejects when saving fails', async () => {
	platform.storage.setItem = async () => {
		throw new Error('disk full')
	}

	const r = recorder()

	r.recordRefresh(accessory, device())
	await assert.doesNotReject(r.flush())
})

test('a restored state does not re-write an unchanged pod', () => {
	const first = recorder()

	first.recordRefresh(accessory, device())
	history.appends = []

	const restored = new HistoryRecorder(platform, history, () => {
		return NOW
	}, JSON.parse(JSON.stringify(first.last)))

	restored.recordRefresh(accessory, device())

	assert.equal(history.appends.length, 0)
})

test('a recorder failure never throws', () => {
	const r = recorder()

	history.append = () => {
		throw new Error('disk full')
	}

	assert.doesNotThrow(() => {
		r.recordRefresh(accessory, device())
		r.recordConnection('pod1', false, 'stale', {})
	})
})

/**
 * An /events entry as Sensibo returns it
 * @param   {string}  timestamp
 * @param   {string}  requestId
 * @returns {object}
 */
function sensiboEvent(timestamp, requestId) {
	return {
		objectId: 'pod1',
		objectKind: 'device',
		eventKind: 1000000,
		timestamp,
		details: {
			requestId,
			reason: 'Trigger'
		},
		eventDescription: 'ac state changed'
	}
}

test('events are copied as is, oldest first, with the requested target', () => {
	accessory.autoClimateReact = { state: { target: 23 } }

	const r = new HistoryRecorder(platform, history, () => {
		return NOW
	}, { pod1: { targets: [['2026-12-06T14:00:00.000Z', 23]] } })
	const newer = sensiboEvent('2026-12-06T14:50:00Z', 'B')
	const older = sensiboEvent('2026-12-06T14:40:00Z', 'A')

	r.recordEvents('pod1', [newer, older])
	r.recordEvents('pod1', [newer, older])

	assert.deepEqual(written('event'), [{
		time: '2026-12-06T14:40:00Z',
		source: 'sensibo',
		type: 'event',
		event: older,
		requestedTargetTemperature: 23,
		requestedTargetTemperatureUnit: 'C',
		backfilled: true
	}, {
		time: '2026-12-06T14:50:00Z',
		source: 'sensibo',
		type: 'event',
		event: newer,
		requestedTargetTemperature: 23,
		requestedTargetTemperatureUnit: 'C',
		backfilled: true
	}])
})

test('an event gets the target the plugin wanted at the event\'s time, not at the fetch', () => {
	let now = NOW
	const r = new HistoryRecorder(platform, history, () => {
		return now
	}, {})

	accessory.autoClimateReact = { state: { target: 23 } }
	r.recordRefresh(accessory, device())
	now += 10 * 60 * 1000
	accessory.autoClimateReact.state.target = 25
	r.recordAuto('pod1', { type: 'phase' })
	now += 5 * 60 * 1000
	r.recordEvents('pod1', [
		sensiboEvent('2026-12-06T15:12:00Z', 'AFTER'),
		sensiboEvent('2026-12-06T15:05:00Z', 'BETWEEN'),
		sensiboEvent('2026-12-06T14:50:00Z', 'BEFORE')
	])

	assert.deepEqual(written('event').map(line => {
		return [line.event.details.requestId, line.requestedTargetTemperature]
	}), [['BEFORE', null], ['BETWEEN', 23], ['AFTER', 25]])
})

test('the requested target is written in the AC\'s own unit, with the unit', () => {
	accessory.temperatureUnit = 'F'
	accessory.usesFahrenheit = true
	accessory.state.targetTemperature = 24

	const r = recorder()

	r.recordRefresh(accessory, device({
		acState: {
			on: true,
			mode: 'cool',
			targetTemperature: 75,
			temperatureUnit: 'F',
			fanLevel: 'low'
		}
	}))
	r.recordHomeKit('pod1', 'targetTemperature', 23, 24)

	assert.deepEqual([written('acStateSeen')[0], written('homekit')[0]].map(line => {
		return [line.requestedTargetTemperature, line.requestedTargetTemperatureUnit]
	}), [[75.2, 'F'], [75.2, 'F']])
})

test('the remembered targets keep one day, and the last one before it', () => {
	let now = NOW
	const r = new HistoryRecorder(platform, history, () => {
		return now
	}, {})

	for (const target of [20, 21, 22, 23, 24]) {
		accessory.state.targetTemperature = target
		r.recordAuto('pod1', { type: 'phase' })
		now += 10 * 60 * 60 * 1000
	}

	assert.deepEqual(r.last.pod1.targets.map(([, target]) => {
		return target
	}), [21, 22, 23, 24])
})

test('an event after the recorder started is not marked backfilled', () => {
	recorder().recordEvents('pod1', [sensiboEvent('2026-12-06T15:00:05Z', 'C')])

	assert.equal(written('event')[0].backfilled, false)
})

test('recording a pod\'s events clears its change, so it is not fetched again', async () => {
	const r = recorder()

	r.recordRefresh(accessory, device())
	r.recordEvents('pod1', [])
	await r.fetchChangedEvents()

	assert.equal(platform.sensiboApi.calls.length, 0)
})

test('a seen change with no events fetched makes exactly one getDeviceEvents call', async () => {
	const r = recorder()

	platform.sensiboApi.getDeviceEvents = async id => {
		platform.sensiboApi.calls.push(['getDeviceEvents', id])

		return [sensiboEvent('2026-12-06T14:59:00Z', 'D')]
	}
	r.recordRefresh(accessory, device())
	await r.fetchChangedEvents()
	await r.fetchChangedEvents()

	assert.deepEqual(platform.sensiboApi.calls, [['getDeviceEvents', 'pod1']])
	assert.equal(written('event').length, 1)
})

test('no change, no fetch', async () => {
	const r = recorder()

	r.recordRefresh(accessory, device())
	await r.fetchChangedEvents()
	platform.sensiboApi.calls.length = 0
	r.recordRefresh(accessory, device())
	await r.fetchChangedEvents()

	assert.equal(platform.sensiboApi.calls.length, 0)
})

test('a 429 on the change fetch loses nothing and duplicates nothing', async () => {
	const r = recorder()
	let fail = true

	platform.sensiboApi.getDeviceEvents = async () => {
		if (fail) {
			fail = false

			throw {
				errorURL: 'https://home.sensibo.com/api/v2/pods/pod1/events',
				message: 'Request failed with status code 429',
				response: {},
				status: 429
			}
		}

		return [sensiboEvent('2026-12-06T14:58:00Z', 'E'), sensiboEvent('2026-12-06T14:57:00Z', 'F')]
	}
	r.recordRefresh(accessory, device())
	await r.fetchChangedEvents()

	assert.equal(written('event').length, 0)
	assert.equal(written('acStateSeen').length, 1)

	await r.fetchChangedEvents()
	await r.fetchChangedEvents()

	assert.deepEqual(written('event').map(record => {
		return record.event.details.requestId
	}), ['F', 'E'])
})

test('no fetch while a command is being sent; it waits for the next call', async () => {
	const r = recorder()

	r.recordRefresh(accessory, device())
	platform.setProcessing = true
	await r.fetchChangedEvents()

	assert.equal(platform.sensiboApi.calls.length, 0)

	platform.setProcessing = false
	await r.fetchChangedEvents()

	assert.equal(platform.sensiboApi.calls.length, 1)
})

test('no fetch for a pod while AUTO has a send in its queue; it waits for the next call', async () => {
	const r = recorder()
	const auto = {
		state: { target: 23 },
		inFlight: 1
	}

	accessory.autoClimateReact = auto
	r.recordRefresh(accessory, device())
	await r.fetchChangedEvents()

	assert.equal(platform.sensiboApi.calls.length, 0)

	auto.inFlight = 0
	await r.fetchChangedEvents()

	assert.deepEqual(platform.sensiboApi.calls, [['getDeviceEvents', 'pod1']])
})

test('backfill fetches each AC pod once', async () => {
	await recorder().backfill()

	assert.deepEqual(platform.sensiboApi.calls, [['getDeviceEvents', 'pod1']])
})

test('a HomeKit change writes homekit with from, to and the requested target', () => {
	recorder().recordHomeKit('pod1', 'targetTemperature', 23, 24)

	const [line] = written('homekit')

	assert.equal(line.prop, 'targetTemperature')
	assert.equal(line.from, 23)
	assert.equal(line.to, 24)
	assert.equal(line.requestedTargetTemperature, 24)
})

test('an AUTO event writes one auto line with its fields', () => {
	recorder().recordAuto('pod1', {
		type: 'phase',
		from: 'REST',
		to: 'ARMED',
		reason: 'estimate',
		base: 21.5,
		sigma: 0.3
	})

	assert.deepEqual(written('auto').map(line => {
		return {
			...line,
			time: undefined,
			source: undefined,
			type: undefined
		}
	}), [{
		time: undefined,
		source: undefined,
		type: undefined,
		event: 'phase',
		from: 'REST',
		to: 'ARMED',
		reason: 'estimate',
		base: 21.5,
		sigma: 0.3
	}])
})

test('learned state writes only what changed', () => {
	const r = recorder()

	r.recordLearned('pod1', {
		tau: { hours: 1.2 },
		lastMode: 'HEAT'
	})
	r.recordLearned('pod1', {
		tau: { hours: 1.2 },
		lastMode: 'HEAT'
	})
	r.recordLearned('pod1', {
		tau: { hours: 1.4 },
		lastMode: 'HEAT'
	})

	assert.deepEqual(written('learned').map(line => {
		return [line.tau, line.lastMode]
	}), [[{ hours: 1.2 }, 'HEAT'], [{ hours: 1.4 }, undefined]])
})

test('a send writes its origin, payload and outcome', () => {
	recorder().recordSend('pod1', {
		origin: 'auto',
		kind: 'ac',
		payload: { on: true },
		outcome: 'failed',
		error: '504'
	})

	const [line] = written('send')

	assert.equal(line.origin, 'auto')
	assert.equal(line.outcome, 'failed')
	assert.equal(line.error, '504')
	assert.deepEqual(line.payload, { on: true })
})

test('apiError is rate-limited per path and goes to the pod named in the path', () => {
	let now = NOW
	const r = new HistoryRecorder(platform, history, () => {
		return now
	}, {})

	r.recordApiError('/pods/pod1/events', 429, 'Too Many Requests')
	now += 30000
	r.recordApiError('/pods/pod1/events', 429, 'Too Many Requests')
	r.recordApiError('/users/me/pods', 500, 'boom')
	now += 31000
	r.recordApiError('/pods/pod1/events', 429, 'Too Many Requests')

	assert.deepEqual(history.appends.filter(([, line]) => {
		return line.type === 'apiError'
	}).map(([pod, line]) => {
		return [pod, line.path, line.status]
	}), [['pod1', '/pods/pod1/events', 429], [null, '/users/me/pods', 500], ['pod1', '/pods/pod1/events', 429]])
})

test('start writes the version and changed config keys, never secrets', () => {
	const r = recorder()

	r.recordStart('3.0.2-alpha.23', {
		apiKey: 'k',
		autoFanSpeed: 'quiet',
		climateReactAsAuto: true
	})
	r.recordStart('3.0.2-alpha.23', {
		apiKey: 'other',
		autoFanSpeed: 'fast',
		climateReactAsAuto: true
	})

	const lines = written('start')

	assert.deepEqual(lines.map(line => {
		return [line.version, line.changedKeys]
	}), [['3.0.2-alpha.23', ['autoFanSpeed', 'climateReactAsAuto']], ['3.0.2-alpha.23', ['autoFanSpeed']]])
	assert.equal(history.appends[0][0], null)
	assert.doesNotMatch(JSON.stringify(history.appends) + JSON.stringify(r.last), /"k"|other/)
})

test('a HomeKit write on the AC reaches the recorder with the old and new value', async () => {
	const {
		ac, platform: acPlatform
	} = makeAirConditioner({}, {})
	const changes = []

	acPlatform.historyRecorder = {
		recordHomeKit: (...args) => {
			changes.push(args)
		},
		recordSend: () => {}
	}

	const before = ac.state.targetTemperature

	ac.state.targetTemperature = before + 1

	assert.deepEqual(changes, [['pod1', 'targetTemperature', before, before + 1]])
})

test('coverage: every row of the design\'s coverage table has a record type the recorder writes', async () => {
	const coverage = {
		'Room temperature, humidity': 'measurements',
		'AC on/off, mode, target sent, fan, swing, light': 'acStateSeen',
		'Who changed it (reason)': 'event',
		'Climate React triggers, enable/disable, thresholds': 'smartMode',
		'Pod offline/online': 'connection',
		'AUTO decisions and the estimate behind them': 'auto',
		'Learned room speed, last mode': 'learned',
		'HomeKit changes': 'homekit',
		'Commands sent and outcome': 'send',
		'API errors, 429s': 'apiError',
		'Plugin start, version, config changes': 'start'
	}
	const r = recorder()

	platform.sensiboApi.getDeviceEvents = async () => {
		return [sensiboEvent('2026-12-06T14:59:00Z', 'G')]
	}
	r.recordRefresh(accessory, device())
	await r.fetchChangedEvents()
	r.recordConnection('pod1', false, 'stale', {})
	r.recordAuto('pod1', { type: 'phase' })
	r.recordLearned('pod1', { lastMode: 'HEAT' })
	r.recordHomeKit('pod1', 'mode', 'COOL', 'HEAT')
	r.recordSend('pod1', {
		origin: 'auto',
		kind: 'ac',
		payload: {},
		outcome: 'ok'
	})
	r.recordApiError('/pods/pod1/acStates', 500, 'boom')
	r.recordStart('3.0.2-alpha.23', {})

	const types = new Set(history.appends.map(([, line]) => {
		return line.type
	}))

	for (const [row, type] of Object.entries(coverage)) {
		assert.ok(types.has(type), `${row}: no ${type} line`)
	}

	assert.ok(written('acStateSeen')[0].requestedTargetTemperature !== undefined, 'the requested target is recorded')
})

test('the startup backfill and the first change fetch fetch each pod once', async () => {
	const r = recorder()

	r.recordRefresh(accessory, device())

	const change = r.fetchChangedEvents()
	const backfill = r.backfill()

	await Promise.all([change, backfill])
	await r.fetchChangedEvents()

	assert.deepEqual(platform.sensiboApi.calls, [['getDeviceEvents', 'pod1']])
})

test('a pod the backfill skips while a command is sent is fetched by the next change fetch', async () => {
	const r = recorder()

	platform.setProcessing = true
	await r.backfill()
	platform.setProcessing = false
	await r.fetchChangedEvents()

	assert.deepEqual(platform.sensiboApi.calls, [['getDeviceEvents', 'pod1']])
})

/**
 * A recorder over a real history in a temporary persist directory, its now/ where the platform keeps node-persist
 * @returns {{r: HistoryRecorder, persistDir: string, cursorFile: string, order: Array<[string, boolean]>}}
 */
function recorderOnDisk() {
	const persistDir = mkdtempSync(path.join(os.tmpdir(), 'recorder-'))
	const real = createHistory({
		dir: path.join(persistDir, 'history'),
		log: platform.log
	})
	const cursorFile = path.join(persistDir, 'now', createHash('sha256').update('historyLast').digest('hex'))
	const order = []

	mkdirSync(path.join(persistDir, 'now'))
	platform.nowPath = path.join(persistDir, 'now')
	history = {
		append: real.append,
		flush: real.flush,
		flushSync() {
			order.push(['lines', existsSync(cursorFile)])

			return real.flushSync()
		}
	}

	return {
		r: recorder(),
		persistDir,
		cursorFile,
		order
	}
}

test('flushSync writes the queued lines, then historyLast in a file node-persist reads back', async () => {
	const {
		r, persistDir, cursorFile, order
	} = recorderOnDisk()

	try {
		r.recordRefresh(accessory, device())
		r.flushSync()

		assert.deepEqual(order, [['lines', false]])
		assert.equal(existsSync(cursorFile), true)
		assert.deepEqual(readdirSync(path.join(persistDir, 'now')), [path.basename(cursorFile)])
		assert.deepEqual(readFileSync(path.join(persistDir, 'history', 'pod1', '2026-12.jsonl'), 'utf8').trim().split('\n').map(line => {
			return JSON.parse(line).type
		}), ['measurements', 'acStateSeen', 'smartMode'])
		assert.deepEqual(await nodePersist.create({ dir: path.join(persistDir, 'now') }).getItem('historyLast'), r.last)
		await r.flush()
	} finally {
		await fs.rm(persistDir, {
			recursive: true,
			force: true
		})
	}
})

test('flushSync leaves historyLast to the async save while a line may not be on disk', async () => {
	const {
		r, persistDir, cursorFile
	} = recorderOnDisk()

	try {
		history.flushSync = () => {
			return false
		}
		r.recordRefresh(accessory, device())
		r.flushSync()

		assert.equal(existsSync(cursorFile), false)
		await r.flush()
	} finally {
		await fs.rm(persistDir, {
			recursive: true,
			force: true
		})
	}
})

test('flushSync never throws, and logs at debug', () => {
	const debug = []

	platform.log.easyDebug = message => {
		debug.push(message)
	}
	platform.nowPath = path.join(os.tmpdir(), 'no-such-dir-for-recorder', 'now')
	history.flushSync = () => {
		return true
	}

	const r = recorder()

	assert.doesNotThrow(() => {
		r.flushSync()
	})
	history.flushSync = () => {
		throw new Error('disk gone')
	}
	assert.doesNotThrow(() => {
		r.flushSync()
	})
	assert.equal(debug.length, 2)
})
