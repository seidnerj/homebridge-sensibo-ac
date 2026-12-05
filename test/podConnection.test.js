import {
	afterEach, beforeEach, describe, mock, test
} from 'node:test'
import assert from 'node:assert/strict'
import * as hap from 'hap-nodejs'
import AirConditioner from '../homekit/AirConditioner.js'
import AirQualitySensor from '../homekit/AirQualitySensor.js'
import HumiditySensor from '../homekit/HumiditySensor.js'
import refreshState from '../sensibo/refreshState.js'
import {
	isPodOffline, podOfflineReason, updatePodConnections
} from '../sensibo/podConnection.js'
import {
	acDevice, callsTo, fakePlatform, makeAirConditioner, settle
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

describe('HomeKit while the pod is offline', () => {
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

	test('readings answer No Response, keep the cached values and are not pushed or logged; they resume when it is back', async () => {
		const {
			ac, humiditySensor, fakeGato, log, refresh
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

		await refresh(freshDevice(22))

		assert.deepEqual(await read(ac, 'CurrentTemperature'), {
			error: null,
			value: 22
		})
		assert.equal((await read(humiditySensor, 'CurrentRelativeHumidity')).value, 45)
		assert.equal(heaterCooler.getCharacteristic(CurrentTemperature).value, 22)
		assert.equal(humidity.getCharacteristic(CurrentRelativeHumidity).value, 45)
		assert.equal(fakeGato.length, 2)
		assert.equal(log.warnings.length, 1)
		assert.equal(log.infos.length, 1)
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
				time: { secondsAgo: 40 },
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

	/** AUTO heating to 24 with the AC off and the room at 26.5 */
	async function heatingAuto() {
		const made = makeAirConditioner({
			climateReactAsAuto: true,
			climateReactRestartDrift: 0
		}, {
			on: false,
			mode: 'heat',
			targetTemperature: 24
		})
		const auto = made.ac.autoClimateReact

		Object.assign(auto.state, {
			active: true,
			auto: true,
			direction: 'HEAT',
			target: 24
		})
		auto.apply()
		await flushCommands()

		return {
			...made,
			auto,
			log: captureLog(made.platform),
			sends: () => {
				return callsTo(made.calls, 'setDeviceACState').length + callsTo(made.calls, 'setDeviceClimateReactState').length
			},
			// Sensibo still has the thresholds of a target of 26: the plugin's Climate React did not reach it
			refuse: () => {
				made.ac.state.update({
					smartMode: {
						...made.ac.state.smartMode,
						lowTemperatureThreshold: 26,
						highTemperatureThreshold: 27
					}
				})
			},
			goOffline: () => {
				updatePodConnections(made.platform, [offlineDevice({})], Date.now())
			},
			comeBack: temperature => {
				made.ac.state.update({ currentTemperature: temperature })
				updatePodConnections(made.platform, [freshDevice(temperature)], Date.now())
			}
		}
	}

	test('AUTO decides and sends nothing while offline, and resumes from the fresh reading', async () => {
		const {
			ac, auto, calls, sends, goOffline, comeBack
		} = await heatingAuto()
		const before = sends()

		goOffline()

		// a room far below the target, a mismatched AC and a falling drift: none of it is acted on
		for (let minute = 0; minute < 8 * 60; minute += 1.5) {
			ac.state.update({
				mode: 'COOL',
				targetTemperature: 18,
				currentTemperature: 15
			})
			auto.onRefresh()
			await flushCommands()
			mock.timers.tick(1.5 * MINUTE)
		}

		assert.equal(sends(), before)
		assert.equal(auto.state.direction, 'HEAT')
		assert.deepEqual(auto.samples, [])

		// back with the room at 20, below Climate React's low threshold of 23: AUTO points the AC back and heats
		ac.state.update({
			mode: 'HEAT',
			targetTemperature: 24
		})
		comeBack(20)
		auto.onRefresh()
		await flushCommands()

		const acStates = callsTo(calls, 'setDeviceACState')

		assert.ok(sends() > before)
		assert.equal(acStates.at(-1)[1].on, true)
		assert.equal(acStates.at(-1)[1].mode, 'heat')
	})

	test('the 30 minute re-send give-up is paused while the pod is offline', async () => {
		const {
			auto, log, sends, refuse, goOffline, comeBack
		} = await heatingAuto()
		const before = sends()

		// 15 minutes of refused Climate React while online: re-sent every 3 minutes
		for (let minute = 0; minute < 15; minute += 1.5) {
			refuse()
			auto.onRefresh()
			await flushCommands()
			mock.timers.tick(1.5 * MINUTE)
		}

		const resentOnline = sends() - before

		assert.ok(resentOnline > 0)

		// offline for 8 hours: nothing sent, the give-up does not fire
		goOffline()

		for (let minute = 0; minute < 8 * 60; minute += 1.5) {
			refuse()
			auto.onRefresh()
			await flushCommands()
			mock.timers.tick(1.5 * MINUTE)
		}

		assert.equal(sends() - before, resentOnline)
		assert.equal(auto.climateReactGaveUp, false)
		assert.deepEqual(log.warnings.filter(warning => {
			return /did not take Climate React/.test(warning)
		}), [])

		// back: still re-sending, the give-up comes after another 15 minutes online, not at once
		comeBack(24)
		refuse()
		auto.onRefresh()
		await flushCommands()
		assert.equal(auto.climateReactGaveUp, false)
		assert.ok(sends() - before > resentOnline)

		const backAt = Date.now()
		const gaveUp = () => {
			return log.warnings.filter(warning => {
				return /did not take Climate React for 30 minutes/.test(warning)
			})
		}

		while (gaveUp().length === 0 && Date.now() - backAt < 60 * MINUTE) {
			mock.timers.tick(1.5 * MINUTE)
			refuse()
			auto.onRefresh()
			await flushCommands()
		}

		// the 15 minutes before the outage count, the 8 hours offline do not
		const onlineAfterBack = (Date.now() - backAt) / MINUTE

		assert.equal(gaveUp().length, 1)
		assert.ok(onlineAfterBack > 13 && onlineAfterBack < 18, `gave up ${onlineAfterBack} minutes after the pod was back`)
	})

	test('on recovery a refused Climate React goes out once, not as a re-send and again from apply', async () => {
		const {
			calls, auto, refuse, goOffline, comeBack
		} = await heatingAuto()

		goOffline()

		for (let minute = 0; minute < 60; minute += 1.5) {
			refuse()
			auto.onRefresh()
			await flushCommands()
			mock.timers.tick(1.5 * MINUTE)
		}

		const before = callsTo(calls, 'setDeviceClimateReactState').length

		comeBack(24)
		refuse()
		auto.onRefresh()
		await flushCommands()

		assert.equal(callsTo(calls, 'setDeviceClimateReactState').length - before, 1)
	})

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
		auto.historyPending = false
		updatePodConnections(platform, [offlineDevice({})], Date.now())
		auto.onRefresh()
		await flushCommands()

		updatePodConnections(platform, [freshDevice(26.5)], Date.now())
		auto.onRefresh()
		await flushCommands()

		assert.deepEqual(callsTo(calls, 'setDeviceACState'), [])
	})

	test('entering AUTO while offline waits for the pod before reading history', async () => {
		const {
			ac, platform, calls
		} = makeAirConditioner({ climateReactAsAuto: true }, { on: false })
		const auto = ac.autoClimateReact

		updatePodConnections(platform, [offlineDevice({})], Date.now())
		await auto.enterAuto()
		await flushCommands()

		assert.deepEqual(callsTo(calls, 'getDeviceEvents'), [])
		assert.deepEqual(callsTo(calls, 'setDeviceACState'), [])
		assert.equal(auto.historyPending, true)

		updatePodConnections(platform, [freshDevice(26.5)], Date.now())
		auto.onRefresh()
		await settle()

		assert.equal(callsTo(calls, 'getDeviceEvents').length, 1)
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
})
