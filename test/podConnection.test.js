import {
	afterEach, beforeEach, describe, mock, test
} from 'node:test'
import assert from 'node:assert/strict'
import * as hap from 'hap-nodejs'
import AirConditioner from '../homekit/AirConditioner.js'
import AirQualitySensor from '../homekit/AirQualitySensor.js'
import HumiditySensor from '../homekit/HumiditySensor.js'
import refreshState from '../sensibo/refreshState.js'
import { HistoryRecorder } from '../sensibo/historyRecorder.js'
import {
	SETTLE_MILLISECONDS, isPodOffline, isPodSettling, podOfflineReason, updatePodConnections
} from '../sensibo/podConnection.js'
import {
	acDevice, callsTo, fakePlatform, homeKitSet, makeAirConditioner, pressMode, settle
} from './helpers.js'

const {
	CurrentRelativeHumidity, CurrentTemperature
} = hap.Characteristic
const MINUTE = 60 * 1000

/**
 * The pod as Sensibo returned it after it went offline: not alive, its last reading frozen 8.8 hours ago
 * @param   {Object}  overrides  device fields to override
 * @returns {Object}
 */
function offlineDevice(overrides) {
	return acDevice({}, {
		connectionStatus: {
			isAlive: false,
			lastSeen: { secondsAgo: 31500 }
		},
		measurements: {
			time: {
				time: new Date(Date.now() - 528 * MINUTE).toISOString(),
				secondsAgo: 528 * 60
			},
			temperature: 23,
			humidity: 77.5
		},
		...overrides
	})
}

/**
 * A device whose latest reading is `temperature`, taken just now
 * @param   {number}  temperature
 * @returns {Object}
 */
function freshDevice(temperature) {
	return acDevice({}, {
		measurements: {
			time: {
				time: new Date().toISOString(),
				secondsAgo: 20
			},
			temperature,
			humidity: 45
		}
	})
}

/**
 * Invoke a StateManager getter the way HomeKit does, returning the error and value it answers with
 * @param   {Object}  accessory
 * @param   {string}  characteristic  StateManager.get key
 * @returns {Promise<{error: *, value: *}>}
 */
function read(accessory, characteristic) {
	return new Promise(resolve => {
		accessory.stateManager.get[characteristic]((error, value) => {
			resolve({
				error,
				value
			})
		})
	})
}

/**
 * Assert that a read answered No Response
 * @param {{error: *, value: *}} result
 */
function assertNoResponse(result) {
	assert.ok(result.error instanceof hap.HapStatusError, `expected a HapStatusError, got ${result.error}`)
	assert.equal(result.error.hapStatus, hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE)
	assert.equal(result.value, undefined)
}

/**
 * Collect the platform's warn and info lines
 * @param   {Object}  platform
 * @returns {{warnings: string[], infos: string[]}}
 */
function captureLog(platform) {
	const lines = {
		warnings: [],
		infos: []
	}

	platform.log.warn = message => {
		lines.warnings.push(message)
	}
	platform.log.info = message => {
		lines.infos.push(message)
	}

	return lines
}

/**
 * Moves the end of every settle window to now, so the next fetch ends it
 * @param {Object} platform
 */
function endSettleWindow(platform) {
	for (const id of Object.keys(platform.cachedState.settleUntil ?? {})) {
		platform.cachedState.settleUntil[id] = Date.now()
	}
}

/**
 * A pod that went offline at `now` and is back with a fresh reading at `now + backAfter`
 * @param   {Object}  platform
 * @param   {number}  now
 * @param   {number}  backAfter  milliseconds
 * @returns {number}             when it was back
 */
function offlineThenBack(platform, now, backAfter) {
	updatePodConnections(platform, [offlineDevice({})], now)
	updatePodConnections(platform, [freshDevice(19.2)], now + backAfter)

	return now + backAfter
}

describe('podOfflineReason', () => {
	test('a pod Sensibo reports as not alive is offline, with its reading age', () => {
		assert.match(podOfflineReason(offlineDevice({}), Date.now()), /not connected, reading 528 min old/)
	})

	test('a stale reading makes a pod offline even when Sensibo says it is alive', () => {
		const device = acDevice({}, {
			measurements: {
				time: { secondsAgo: 20 * 60 },
				temperature: 23
			}
		})

		assert.equal(podOfflineReason(device, Date.now()), 'reading 20 min old')
	})

	test('a missing reading makes a pod offline only when Sensibo does not say it is alive', () => {
		const now = Date.now()
		const unknown = { connectionStatus: undefined }

		assert.equal(podOfflineReason(acDevice({}, {
			...unknown,
			measurements: { temperature: 23 }
		}), now), 'no reading')
		assert.equal(podOfflineReason(acDevice({}, {
			...unknown,
			measurements: undefined
		}), now), 'no reading')
		assert.match(podOfflineReason(acDevice({}, {
			connectionStatus: { isAlive: false },
			measurements: undefined
		}), now), /not connected, no reading/)
		// alive with no reading time yet: trusted
		assert.equal(podOfflineReason(acDevice({}, { measurements: { temperature: 23 } }), now), null)
		assert.equal(podOfflineReason(acDevice({}, { measurements: undefined }), now), null)
	})

	test('a reading up to 15 minutes old is live; without secondsAgo its time is used', () => {
		const now = Date.now()

		assert.equal(podOfflineReason(acDevice({}, { measurements: { time: { secondsAgo: 15 * 60 } } }), now), null)
		assert.equal(podOfflineReason(acDevice({}, { measurements: { time: { time: new Date(now - 14 * MINUTE).toISOString() } } }), now), null)
		assert.equal(podOfflineReason(acDevice({}, { measurements: { time: { time: new Date(now - 16 * MINUTE).toISOString() } } }), now), 'reading 16 min old')
	})
})

describe('logging', () => {
	test('one warning when a pod goes offline and one info line when it is back, however many refreshes', () => {
		const platform = fakePlatform({})
		const log = captureLog(platform)

		for (let i = 0; i < 5; i++) {
			updatePodConnections(platform, [offlineDevice({})], Date.now())
		}

		assert.equal(isPodOffline(platform, 'pod1'), true)
		assert.equal(log.warnings.length, 1)
		assert.match(log.warnings[0], /Study - the Sensibo pod is offline \(Sensibo reports it is not connected, reading 528 min old\)/)

		for (let i = 0; i < 5; i++) {
			updatePodConnections(platform, [freshDevice(22)], Date.now())
		}

		assert.equal(isPodOffline(platform, 'pod1'), false)
		assert.equal(log.warnings.length, 1)
		assert.equal(log.infos.length, 1)
		assert.match(log.infos[0], /Study - the Sensibo pod is back online/)
	})
})

describe('Sensibo last seen and dead reasons', () => {
	const LAST_SEEN = '2026-12-07T06:57:28Z'
	const DEAD_REASONS = ['staleConnection', 'disconnected:unexpectedDisconnection']

	/**
	 * A platform whose history recorder keeps its recordConnection calls
	 * @returns {{platform: Object, log: {warnings: string[], infos: string[]}, calls: Array[]}}
	 */
	function recordingPlatform() {
		const platform = fakePlatform({})
		const calls = []

		platform.historyRecorder = {
			recordConnection(...args) {
				calls.push(args)
			}
		}

		return {
			platform,
			log: captureLog(platform),
			calls
		}
	}

	/**
	 * @param   {Object}  connectionStatus
	 * @returns {Object}
	 */
	function deadDevice(connectionStatus) {
		return offlineDevice({ connectionStatus })
	}

	test('the offline record and warning carry Sensibo\'s last seen time and dead reasons; online carries neither', () => {
		const {
			platform, log, calls
		} = recordingPlatform()

		updatePodConnections(platform, [deadDevice({
			isAlive: false,
			lastSeen: {
				time: LAST_SEEN,
				secondsAgo: 9237
			},
			deadReasons: DEAD_REASONS
		})], Date.now())
		updatePodConnections(platform, [freshDevice(22)], Date.now())

		assert.deepEqual(calls, [
			['pod1', false, 'Sensibo reports it is not connected, reading 528 min old', {
				lastSeen: LAST_SEEN,
				deadReasons: DEAD_REASONS
			}],
			['pod1', true, 'settling', {}]
		])
		assert.equal(log.warnings.length, 1)
		assert.match(log.warnings[0], /offline \(Sensibo reports it is not connected, reading 528 min old, last seen 2026-12-07T06:57:28Z, dead reasons: staleConnection, disconnected:unexpectedDisconnection\), HomeKit/)
	})

	test('changed dead reasons while the pod stays offline write no new record or warning', () => {
		const {
			platform, log, calls
		} = recordingPlatform()

		for (const deadReasons of [['staleConnection'], DEAD_REASONS, ['disconnected']]) {
			updatePodConnections(platform, [deadDevice({
				isAlive: false,
				lastSeen: { secondsAgo: 9237 },
				deadReasons
			})], Date.now())
		}

		assert.equal(calls.length, 1)
		assert.deepEqual(calls[0][3], { deadReasons: ['staleConnection'] })
		assert.equal(log.warnings.length, 1)
	})

	test('absent or malformed fields are left out and do not throw', () => {
		for (const connectionStatus of [
			{
				isAlive: false,
				lastSeen: { secondsAgo: 31500 }
			},
			{
				isAlive: false,
				lastSeen: { time: 5 },
				deadReasons: 'staleConnection'
			},
			{
				isAlive: false,
				lastSeen: null,
				deadReasons: null
			},
			undefined
		]) {
			const {
				platform, log, calls
			} = recordingPlatform()

			assert.doesNotThrow(() => {
				updatePodConnections(platform, [deadDevice(connectionStatus)], Date.now())
			})
			assert.deepEqual(calls[0][3], {})
			assert.doesNotMatch(log.warnings[0], /last seen|dead reasons/)
		}
	})
})

describe('debounce', () => {
	/**
	 * Sensibo calling a pod not alive that it heard from `secondsAgo` seconds ago, with a fresh reading
	 * @param   {number|undefined}  secondsAgo
	 * @returns {Object}
	 */
	function notAliveDevice(secondsAgo) {
		return acDevice({}, {
			connectionStatus: {
				isAlive: false,
				...(secondsAgo === undefined ? {} : { lastSeen: { secondsAgo } })
			}
		})
	}

	test('one not alive fetch of a pod seen recently neither marks it offline nor logs; two in a row do', () => {
		const platform = fakePlatform({})
		const log = captureLog(platform)

		updatePodConnections(platform, [notAliveDevice(30)], Date.now())
		assert.equal(isPodOffline(platform, 'pod1'), false)
		assert.deepEqual(log.warnings, [])

		updatePodConnections(platform, [notAliveDevice(60)], Date.now())
		assert.equal(isPodOffline(platform, 'pod1'), true)
		assert.equal(log.warnings.length, 1)
	})

	test('a healthy fetch in between starts the count again, and no back online line is logged', () => {
		const platform = fakePlatform({})
		const log = captureLog(platform)

		for (let i = 0; i < 3; i++) {
			updatePodConnections(platform, [notAliveDevice(30)], Date.now())
			updatePodConnections(platform, [freshDevice(22)], Date.now())
		}

		assert.equal(isPodOffline(platform, 'pod1'), false)
		assert.deepEqual(log.warnings, [])
		assert.deepEqual(log.infos, [])
	})

	test('not alive for over 3 minutes, or a reading over 15 minutes old, is offline at once', () => {
		const now = Date.now()
		const platform = fakePlatform({})

		updatePodConnections(platform, [notAliveDevice(181)], now)
		assert.equal(isPodOffline(platform, 'pod1'), true)

		const stale = fakePlatform({})

		updatePodConnections(stale, [acDevice({}, { measurements: { time: { secondsAgo: 16 * 60 } } })], now)
		assert.equal(isPodOffline(stale, 'pod1'), true)
	})

	test('not alive with no lastSeen, or no reading and no connection status, takes two fetches', () => {
		for (const device of [notAliveDevice(undefined), acDevice({}, {
			connectionStatus: undefined,
			measurements: undefined
		})]) {
			const platform = fakePlatform({})

			updatePodConnections(platform, [device], Date.now())
			assert.equal(isPodOffline(platform, 'pod1'), false)
			updatePodConnections(platform, [device], Date.now())
			assert.equal(isPodOffline(platform, 'pod1'), true)
		}
	})
})

/** An AC (with a humidity sensor and FakeGato recorded) refreshed through refreshState from `getDevice()` */
function refreshedAc() {
	const {
		ac, platform
	} = makeAirConditioner({}, {})
	const humiditySensor = new HumiditySensor(ac, platform)
	const fakeGato = []
	let device = acDevice({})

	ac.loggingService = humiditySensor.loggingService = {
		addEntry: entry => {
			fakeGato.push(entry)
		}
	}
	Object.assign(platform, {
		activeAccessories: [ac, humiditySensor],
		devices: [],
		syncHomeKitCache: () => {},
		refreshDelay: 1,
		pollingInterval: 0
	})
	// The AC's Eve entries come from the history recorder, one per fresh measurement
	platform.historyRecorder = new HistoryRecorder(platform, {
		append: () => {},
		flush: async () => {}
	}, Date.now, {})
	platform.sensiboApi.getAllDevices = async () => {
		return [device]
	}

	return {
		ac,
		humiditySensor,
		platform,
		fakeGato,
		log: captureLog(platform),
		refresh: async next => {
			device = next
			await refreshState(platform)

			while (platform.refreshStateProcessing) {
				await new Promise(resolve => {
					setTimeout(resolve, 1)
				})
			}
		}
	}
}

describe('HomeKit while the pod is offline', () => {
	test('readings answer No Response, keep the cached values and are not pushed or logged; they are shown again as soon as the pod is back', async () => {
		const {
			ac, humiditySensor, platform, fakeGato, log, refresh
		} = refreshedAc()
		const heaterCooler = ac.HeaterCoolerService
		const humidity = humiditySensor.HumiditySensorService

		await refresh(offlineDevice({}))

		assertNoResponse(await read(ac, 'CurrentTemperature'))
		assertNoResponse(await read(ac, 'CurrentRelativeHumidity'))
		assertNoResponse(await read(humiditySensor, 'CurrentRelativeHumidity'))
		// the frozen 23 and 77.5 neither replace the cached reading nor reach HomeKit or the history
		assert.equal(ac.state.currentTemperature, 26.5)
		assert.equal(ac.state.relativeHumidity, 50)
		assert.equal(ac.cachedState.devices.pod1.currentTemperature, 26.5)
		assert.equal(heaterCooler.getCharacteristic(CurrentTemperature).value, 26.5)
		assert.equal(heaterCooler.getCharacteristic(CurrentRelativeHumidity).value, 50)
		assert.notEqual(humidity.getCharacteristic(CurrentRelativeHumidity).value, 77.5)
		assert.deepEqual(fakeGato, [])

		await refresh(offlineDevice({}))
		assert.equal(log.warnings.length, 1)

		// back online: the readings are shown at once, though they may still read low (see 'settle window after reconnect')
		await refresh(freshDevice(22))

		assert.equal(isPodSettling(platform, 'pod1'), true)
		assert.deepEqual(await read(ac, 'CurrentTemperature'), {
			error: null,
			value: 22
		})
		assert.equal((await read(humiditySensor, 'CurrentRelativeHumidity')).value, 45)
		assert.equal(heaterCooler.getCharacteristic(CurrentTemperature).value, 22)
		assert.equal(humidity.getCharacteristic(CurrentRelativeHumidity).value, 45)
		assert.ok(fakeGato.length >= 2)
		assert.equal(log.warnings.length, 1)
		assert.deepEqual(log.infos, ['Study - the Sensibo pod is back online'])
	})

	test('refreshes through offline, online and offline again write one connection record per change, and readings only while online', async () => {
		const {
			platform, refresh
		} = refreshedAc()
		const lines = []

		platform.historyRecorder.history = {
			append: (podId, record) => {
				lines.push([podId, record])
			},
			flush: async () => {}
		}

		await refresh(offlineDevice({}))
		await refresh(offlineDevice({}))
		await refresh(freshDevice(22))
		await refresh(freshDevice(22.5))
		await refresh(offlineDevice({}))

		const kinds = lines.filter(([, record]) => {
			return record.type === 'connection' || record.type === 'measurements'
		}).map(([podId, record]) => {
			return record.type === 'connection' ? `${podId} ${record.online ? 'online' : 'offline'}` : `${podId} reading ${record.measurements.temperature}`
		})

		assert.deepEqual(kinds, ['pod1 offline', 'pod1 online', 'pod1 reading 22', 'pod1 reading 22.5', 'pod1 offline'])
		assert.equal(lines.find(([, record]) => {
			return record.type === 'connection'
		})[1].reason, 'Sensibo reports it is not connected, reading 528 min old')
	})

	test('one not alive fetch of a pod seen recently keeps its readings in HomeKit and logs nothing', async () => {
		const {
			ac, humiditySensor, fakeGato, log, refresh
		} = refreshedAc()

		await refresh(acDevice({}, {
			connectionStatus: {
				isAlive: false,
				lastSeen: { secondsAgo: 40 }
			},
			measurements: {
				time: {
					time: new Date(Date.now() - 40000).toISOString(),
					secondsAgo: 40
				},
				temperature: 23.5,
				humidity: 48
			}
		}))

		assert.deepEqual(await read(ac, 'CurrentTemperature'), {
			error: null,
			value: 23.5
		})
		assert.equal((await read(humiditySensor, 'CurrentRelativeHumidity')).error, null)
		assert.equal(fakeGato.length, 2)
		assert.deepEqual(log.warnings, [])
	})

	test('a stale reading from a pod Sensibo calls alive also answers No Response', async () => {
		const {
			ac, refresh
		} = refreshedAc()

		await refresh(acDevice({}, {
			measurements: {
				time: { secondsAgo: 30 * 60 },
				temperature: 23,
				humidity: 77.5
			}
		}))

		assertNoResponse(await read(ac, 'CurrentTemperature'))
		assert.equal(ac.state.currentTemperature, 26.5)
	})

	test('settings that are not readings still answer', async () => {
		const {
			ac, refresh
		} = refreshedAc()

		await refresh(offlineDevice({}))

		assert.equal((await read(ac, 'ACActive')).error, null)
		assert.equal((await read(ac, 'CoolingThresholdTemperature')).value, 24)
	})

	test('an accessory created while its pod is offline keeps the stored readings', () => {
		const platform = fakePlatform({})

		platform.cachedState.devices.pod1 = {
			currentTemperature: 25,
			relativeHumidity: 40
		}
		updatePodConnections(platform, [offlineDevice({})], Date.now())

		const ac = new AirConditioner(offlineDevice({}), platform)

		assert.equal(ac.state.currentTemperature, 25)
		assert.equal(ac.state.relativeHumidity, 40)
	})

	test('air quality readings answer No Response and are not updated', async () => {
		const platform = fakePlatform({})
		const measurements = {
			time: { secondsAgo: 30 },
			temperature: 24,
			humidity: 50,
			co2: 600,
			tvoc: 100,
			iaq: 20
		}
		const airQuality = new AirQualitySensor(acDevice({}, { measurements }), platform)

		Object.assign(platform, {
			activeAccessories: [airQuality],
			devices: [],
			syncHomeKitCache: () => {},
			refreshDelay: 1,
			pollingInterval: 0
		})
		platform.sensiboApi.getAllDevices = async () => {
			return [offlineDevice({
				measurements: {
					...measurements,
					time: { secondsAgo: 528 * 60 },
					co2: 2500
				}
			})]
		}

		await refreshState(platform)

		assertNoResponse(await read(airQuality, 'CarbonDioxideLevel'))
		assertNoResponse(await read(airQuality, 'CarbonDioxideDetected'))
		assertNoResponse(await read(airQuality, 'AirQuality'))
		assertNoResponse(await read(airQuality, 'VOCDensity'))
		assert.equal(airQuality.state.carbonDioxideLevel, 600)
	})
})

describe('settle window after reconnect', () => {
	const T0 = Date.parse('2026-12-08T05:17:00Z')

	test('a reconnected pod settles for 30 minutes and is not offline meanwhile', () => {
		const platform = fakePlatform({})
		const back = offlineThenBack(platform, T0, 80 * MINUTE)

		assert.equal(SETTLE_MILLISECONDS, 30 * MINUTE)
		assert.equal(isPodSettling(platform, 'pod1'), true)
		assert.equal(isPodOffline(platform, 'pod1'), false)

		updatePodConnections(platform, [freshDevice(20)], back + 29 * MINUTE)
		assert.equal(isPodSettling(platform, 'pod1'), true)
		assert.equal(isPodOffline(platform, 'pod1'), false)

		updatePodConnections(platform, [freshDevice(22)], back + 30 * MINUTE)
		assert.equal(isPodSettling(platform, 'pod1'), false)
		assert.equal(isPodOffline(platform, 'pod1'), false)
	})

	test('one info line at reconnect and one when the readings have settled, however many fetches', () => {
		const platform = fakePlatform({})
		const log = captureLog(platform)
		const back = offlineThenBack(platform, T0, 80 * MINUTE)

		for (let minutes = 1; minutes <= 40; minutes++) {
			updatePodConnections(platform, [freshDevice(20)], back + minutes * MINUTE)
		}

		assert.deepEqual(log.infos, [
			'Study - the Sensibo pod is back online',
			'Study - the Sensibo pod\'s readings have settled'
		])
	})

	test('in AUTO the lines say that AUTO waits for the readings before starting the AC', () => {
		const platform = fakePlatform({ climateReactAsAuto: true })
		const log = captureLog(platform)
		const state = {
			active: true,
			auto: true
		}

		platform.activeAccessories = [{
			id: 'pod1',
			autoClimateReact: { state }
		}]

		const back = offlineThenBack(platform, T0, 80 * MINUTE)

		updatePodConnections(platform, [freshDevice(22)], back + 30 * MINUTE)
		// Not in AUTO (Active off): the first half only
		state.active = false
		offlineThenBack(platform, back + 40 * MINUTE, 20 * MINUTE)

		assert.deepEqual(log.infos, [
			'Study - the Sensibo pod is back online; AUTO waits 30 min for its readings to settle before starting the AC',
			'Study - the Sensibo pod\'s readings have settled; AUTO may start the AC again',
			'Study - the Sensibo pod is back online'
		])
	})

	test('a window saved by an older version (60 minutes) ends no later than one opened at the first fetch', () => {
		const platform = fakePlatform({})

		platform.cachedState.settleUntil = {
			pod1: T0 + 55 * MINUTE,
			pod2: T0 + 20 * MINUTE,
			pod3: 'garbage'
		}
		updatePodConnections(platform, [freshDevice(20)], T0)

		assert.deepEqual(platform.cachedState.settleUntil, {
			pod1: T0 + 30 * MINUTE,
			pod2: T0 + 20 * MINUTE,
			pod3: T0
		})

		updatePodConnections(platform, [freshDevice(22)], T0 + 30 * MINUTE)
		assert.equal(isPodSettling(platform, 'pod1'), false)
	})

	test('history records the connection at reconnect as settling and again when it ends', () => {
		const platform = fakePlatform({})
		const calls = []

		platform.historyRecorder = {
			recordConnection(...args) {
				calls.push(args)
			}
		}

		const back = offlineThenBack(platform, T0, 80 * MINUTE)

		updatePodConnections(platform, [freshDevice(20)], back + 10 * MINUTE)
		updatePodConnections(platform, [freshDevice(22)], back + 30 * MINUTE)
		updatePodConnections(platform, [freshDevice(22)], back + 31 * MINUTE)

		assert.deepEqual(calls.slice(1), [
			['pod1', true, 'settling', {}],
			['pod1', true, null, {}]
		])
	})

	test('offline again while settling: the window restarts from the next reconnect and never ends early', () => {
		const platform = fakePlatform({})
		const back = offlineThenBack(platform, T0, 80 * MINUTE)

		updatePodConnections(platform, [offlineDevice({})], back + 10 * MINUTE)
		assert.equal(isPodOffline(platform, 'pod1'), true)
		assert.equal(isPodSettling(platform, 'pod1'), false)

		updatePodConnections(platform, [freshDevice(19)], back + 20 * MINUTE)
		// past the first window's end, inside the second's
		updatePodConnections(platform, [freshDevice(21)], back + 40 * MINUTE)
		assert.equal(isPodSettling(platform, 'pod1'), true)

		updatePodConnections(platform, [freshDevice(22)], back + 50 * MINUTE)
		assert.equal(isPodSettling(platform, 'pod1'), false)
	})

	test('the settle window survives a restart', () => {
		const before = fakePlatform({})
		const back = offlineThenBack(before, T0, 80 * MINUTE)
		// Homebridge restarts 10 minutes later with the saved state
		const after = fakePlatform({})
		const log = captureLog(after)

		after.cachedState = JSON.parse(JSON.stringify(before.cachedState))

		assert.equal(isPodSettling(after, 'pod1'), true)

		updatePodConnections(after, [freshDevice(20)], back + 10 * MINUTE)
		assert.equal(isPodSettling(after, 'pod1'), true)
		assert.deepEqual(log.infos, [])

		updatePodConnections(after, [freshDevice(22)], back + 30 * MINUTE)
		assert.equal(isPodSettling(after, 'pod1'), false)
		assert.deepEqual(log.infos, ['Study - the Sensibo pod\'s readings have settled'])
	})

	test('a blip below the debounce opens no window', () => {
		const platform = fakePlatform({})
		const log = captureLog(platform)

		updatePodConnections(platform, [acDevice({}, {
			connectionStatus: {
				isAlive: false,
				lastSeen: { secondsAgo: 30 }
			}
		})], T0)
		updatePodConnections(platform, [freshDevice(22)], T0 + MINUTE)

		assert.equal(isPodSettling(platform, 'pod1'), false)
		assert.deepEqual(log.infos, [])
	})

	test('HomeKit shows the live reading while settling, and after', async () => {
		const {
			ac, platform, refresh
		} = refreshedAc()
		const heaterCooler = ac.HeaterCoolerService

		await refresh(offlineDevice({}))
		await refresh(freshDevice(19.2))

		assert.equal(isPodSettling(platform, 'pod1'), true)
		assert.deepEqual(await read(ac, 'CurrentTemperature'), {
			error: null,
			value: 19.2
		})
		assert.equal(Math.round(ac.state.currentTemperature * 10) / 10, 19.2)
		assert.equal(Math.round(Number(heaterCooler.getCharacteristic(CurrentTemperature).value) * 10) / 10, 19.2)

		endSettleWindow(platform)
		await refresh(freshDevice(23.5))

		assert.deepEqual(await read(ac, 'CurrentTemperature'), {
			error: null,
			value: 23.5
		})
		assert.equal(heaterCooler.getCharacteristic(CurrentTemperature).value, 23.5)
	})

	test('settling readings are recorded and shown', async () => {
		const {
			ac, platform, refresh
		} = refreshedAc()
		const lines = []

		platform.historyRecorder.history = {
			append: (podId, record) => {
				lines.push(record)
			},
			flush: async () => {}
		}

		await refresh(offlineDevice({}))
		await refresh(acDevice({}, {
			measurements: {
				time: {
					time: new Date(Date.now() - 2 * MINUTE).toISOString(),
					secondsAgo: 120
				},
				temperature: 19.2,
				humidity: 45
			}
		}))
		await refresh(freshDevice(20.4))

		assert.equal((await read(ac, 'CurrentTemperature')).value, 20.4)

		const kinds = lines.filter(record => {
			return record.type === 'connection' || record.type === 'measurements'
		}).map(record => {
			return record.type === 'connection' ? `${record.online ? 'online' : 'offline'} ${record.reason}` : `reading ${record.measurements.temperature}`
		})

		assert.deepEqual(kinds, ['offline Sensibo reports it is not connected, reading 528 min old', 'online settling', 'reading 19.2', 'reading 20.4'])
	})

	test('the air quality sensor shows its live readings while settling', async () => {
		const platform = fakePlatform({})
		const measurements = {
			time: { secondsAgo: 30 },
			temperature: 24,
			humidity: 50,
			co2: 600,
			tvoc: 100,
			iaq: 20
		}
		const airQuality = new AirQualitySensor(acDevice({}, { measurements }), platform)
		let device = offlineDevice({})

		Object.assign(platform, {
			activeAccessories: [airQuality],
			devices: [],
			syncHomeKitCache: () => {},
			refreshDelay: 1,
			pollingInterval: 0
		})
		platform.sensiboApi.getAllDevices = async () => {
			return [device]
		}

		await refreshState(platform)

		while (platform.refreshStateProcessing) {
			await new Promise(resolve => {
				setTimeout(resolve, 1)
			})
		}

		device = acDevice({}, {
			measurements: {
				...measurements,
				co2: 2500
			}
		})
		await refreshState(platform)

		assert.equal(isPodSettling(platform, 'pod1'), true)
		assert.deepEqual(await read(airQuality, 'CarbonDioxideLevel'), {
			error: null,
			value: 2500
		})
		assert.equal(airQuality.state.carbonDioxideLevel, 2500)
	})
})

describe('HomeKit commands while the pod settles', () => {
	beforeEach(() => {
		mock.timers.enable({ apis: ['setTimeout'] })
	})

	afterEach(() => {
		mock.timers.reset()
	})

	test('Active, mode and target from the Home app are sent as when the pod is online', async () => {
		const {
			ac, platform, calls
		} = makeAirConditioner({}, {
			on: false,
			mode: 'cool'
		})

		offlineThenBack(platform, Date.now() - 90 * MINUTE, 80 * MINUTE)
		assert.equal(isPodSettling(platform, 'pod1'), true)

		await homeKitSet(ac, 'ACActive', 1)
		await pressMode(ac, hap.Characteristic.TargetHeaterCoolerState.HEAT)
		await homeKitSet(ac, 'HeatingThresholdTemperature', 23)
		mock.timers.tick(1000)

		const sent = callsTo(calls, 'setDeviceACState')

		assert.equal(sent.length, 1)
		assert.equal(sent[0][1].on, true)
		assert.equal(sent[0][1].mode, 'heat')
		assert.equal(sent[0][1].targetTemperature, 23)
	})
})

describe('Climate React as auto while the pod is offline', () => {
	const NOW = Date.parse('2026-12-05T00:46:00Z')

	beforeEach(() => {
		mock.timers.enable({
			apis: ['setTimeout', 'Date'],
			now: NOW
		})
	})

	afterEach(() => {
		mock.timers.reset()
	})

	async function flushCommands() {
		mock.timers.tick(1000)
		await settle()
		mock.timers.tick(500)
		await settle()
	}

	test('on recovery with no direction yet, AUTO sends nothing (no IR off for nothing)', async () => {
		const {
			ac, platform, calls
		} = makeAirConditioner({ climateReactAsAuto: true }, { on: false })
		const auto = ac.autoClimateReact

		// the room at the target, so watching the drift picks no direction either
		Object.assign(auto.state, {
			active: true,
			auto: true,
			direction: null,
			target: 26.5
		})
		updatePodConnections(platform, [offlineDevice({})], Date.now())
		auto.onRefresh()
		await flushCommands()

		updatePodConnections(platform, [freshDevice(26.5)], Date.now())
		auto.onRefresh()
		await flushCommands()

		assert.deepEqual(callsTo(calls, 'setDeviceACState'), [])
	})

	test('the repeat Climate React action is not sent to an offline pod', async () => {
		const {
			ac, platform, calls
		} = makeAirConditioner({ enableRepeatClimateReactAction: true }, {}, { smartMode: { enabled: true } })

		Object.assign(platform, {
			activeAccessories: [ac],
			devices: [],
			syncHomeKitCache: () => {},
			refreshDelay: 1,
			pollingInterval: 0
		})
		ac.lastStateRefresh = new Date(NOW - 10 * MINUTE)
		platform.sensiboApi.getAllDevices = async () => {
			return [offlineDevice({ smartMode: { enabled: true } })]
		}

		const refreshed = refreshState(platform)

		mock.timers.tick(1)
		await settle()
		mock.timers.tick(1)
		await refreshed

		assert.deepEqual(callsTo(calls, 'getDeviceEvents'), [])
		assert.equal(ac.lastStateRefresh.getTime(), NOW + 1)
	})

	test('a Climate React change after the plugin started is not repeated to an offline pod', async () => {
		const {
			ac, platform, calls
		} = makeAirConditioner({ enableRepeatClimateReactAction: true }, {}, { smartMode: { enabled: true } })

		Object.assign(platform, {
			activeAccessories: [ac],
			devices: [],
			syncHomeKitCache: () => {},
			refreshDelay: 1,
			pollingInterval: 0
		})
		platform.sensiboApi.setEvents([{
			eventKind: 1000000,
			timestamp: new Date(NOW).toISOString(),
			details: {
				reason: 'Trigger',
				resultingAcState: {
					on: true,
					mode: 'cool',
					targetTemperature: 20,
					temperatureUnit: 'C',
					fanLevel: 'high'
				}
			}
		}])
		platform.sensiboApi.getAllDevices = async () => {
			return [offlineDevice({ smartMode: { enabled: true } })]
		}

		const refreshed = refreshState(platform)

		mock.timers.tick(1)
		await settle()
		mock.timers.tick(1)
		await refreshed
		mock.timers.tick(60 * 1000)
		await settle()

		assert.deepEqual(callsTo(calls, 'getDeviceEvents'), [])
		assert.deepEqual(callsTo(calls, 'setDeviceACState'), [])
	})
})
