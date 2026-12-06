import {
	beforeEach, test
} from 'node:test'
import assert from 'node:assert/strict'
import { HistoryRecorder } from '../sensibo/historyRecorder.js'
import { updatePodConnections } from '../sensibo/podConnection.js'
import {
	acDevice, fakePlatform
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

	r.recordConnection('pod1', false, 'not alive')
	r.recordConnection('pod1', true, null)

	assert.deepEqual(written('connection').map(record => {
		return [record.online, record.reason]
	}), [[false, 'not alive'], [true, null]])
})

test('the last recorded values are saved to the now store', async () => {
	const saved = {}

	platform.storage.setItem = async (key, value) => {
		saved[key] = value
	}
	recorder().recordRefresh(accessory, device())

	assert.equal(saved.historyLast.pod1.measurementTime, '2026-12-06T14:59:30Z')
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
		r.recordConnection('pod1', false, 'stale')
	})
})
