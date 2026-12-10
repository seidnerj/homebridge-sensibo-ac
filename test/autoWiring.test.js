import {
	afterEach, before, beforeEach, describe, mock, test
} from 'node:test'
import assert from 'node:assert/strict'
import * as hap from 'hap-nodejs'
import AirConditioner from '../homekit/AirConditioner.js'
import axios, { AxiosError } from 'axios'
import AutoClimateReact, {
	climateReactSetupFrom, parseArmForces
} from '../homekit/AutoClimateReact.js'
import SensiboApi from '../sensibo/SensiboAPI.js'
import { updatePodConnections } from '../sensibo/podConnection.js'
import {
	acDevice, callsTo, fakePlatform, homeKitGet, homeKitSet, makeAirConditioner, pressMode, settle
} from './helpers.js'

const { TargetHeaterCoolerState } = hap.Characteristic
const MINUTE = 60 * 1000
const NOW = Date.parse('2026-12-05T08:00:00Z')
/**
 * What SensiboAPI.js rejects a Climate React write with, per Sensibo answer, made by the real SensiboAPI.js behind a
 * scripted axios adapter: a 400, a 429 (after its retries) and a 200 whose status is not success
 * @type {Record<string, any>}
 */
const rejections = {}

/**
 * @param {any} adapter  what axios answers requests with
 */
function useAdapter(adapter) {
	axios.defaults.adapter = adapter
}

before(async () => {
	const adapter = axios.defaults.adapter
	const api = await SensiboApi(fakePlatform({
		apiKey: 'key',
		PLUGIN_VERSION: '3.0.2',
		locationsToInclude: [],
		devicesToExclude: []
	}))
	const answers = {
		badRequest: {
			status: 400,
			data: {
				status: 'failure',
				reason: 'badRequest',
				message: 'invalid smart mode'
			}
		},
		tooMany: {
			status: 429,
			data: { message: 'Too many requests' }
		},
		failure: {
			status: 200,
			data: {
				status: 'failure',
				reason: 'invalid',
				message: 'invalid smart mode'
			}
		}
	}

	mock.timers.enable({ apis: ['setTimeout'] })

	try {
		for (const [name, answer] of Object.entries(answers)) {
			useAdapter(async config => {
				const response = {
					data: answer.data,
					status: answer.status,
					statusText: String(answer.status),
					headers: {},
					config,
					request: {}
				}

				if (answer.status === 200) {
					return response
				}

				throw new AxiosError(`Request failed with status code ${answer.status}`, AxiosError.ERR_BAD_REQUEST, config, {}, response)
			})

			let settled = false
			const pending = api.setDeviceClimateReactState('pod1', { enabled: true }).then(() => {
				settled = true

				return null
			}, error => {
				settled = true

				return error
			})

			// 429 retries wait on (mocked) timers
			while (!settled) {
				await new Promise(resolve => {
					setImmediate(resolve)
				})
				mock.timers.tick(10000)
			}

			rejections[name] = await pending
			assert.ok(rejections[name], name)
		}
	} finally {
		useAdapter(adapter)
		mock.timers.reset()
	}
})

beforeEach(() => {
	mock.timers.enable({
		apis: ['setTimeout', 'Date'],
		now: NOW
	})
	AutoClimateReact.podSpacingMilliseconds = 0
})

afterEach(() => {
	mock.timers.reset()
	AutoClimateReact.podSpacingMilliseconds = 2000
})

/** Let StateHandler's 1s debounce send the command, then its 0.5s timer release setProcessing */
async function flushCommands() {
	mock.timers.tick(1000)
	await settle()
	mock.timers.tick(500)
	await settle()
}

/**
 * An AC in Climate React as auto, with a fake Sensibo behind it that takes the plugin's writes: a refresh returns what
 * was last written, the room at `room`
 * @param   {Object}  config     platform settings to override
 * @param   {Object}  initial    {on, mode, room, smartMode, fanLevel}
 * @param   {Object}  [cached]   cachedState.autoClimateReact.pod1, as an earlier version saved it
 * @returns {Object}
 */
function autoAc(config, initial, cached) {
	const sensibo = {
		on: initial.on,
		mode: initial.mode,
		targetTemperature: 24,
		smartMode: initial.smartMode ?? { enabled: false },
		fanLevel: initial.fanLevel,
		changed: NOW - 60 * MINUTE,
		room: initial.room
	}
	const cachedState = cached
		? {
				devices: {},
				sensors: {},
				occupancy: {},
				airQuality: {},
				autoClimateReact: { pod1: cached }
			}
		: undefined
	const made = makeAirConditioner({
		climateReactAsAuto: true,
		...(cachedState ? { cachedState } : {}),
		...config
	}, {
		on: initial.on,
		mode: initial.mode,
		...(initial.fanLevel ? { fanLevel: initial.fanLevel } : {})
	})
	const api = made.platform.sensiboApi
	const failures = []

	made.platform.activeAccessories = [made.ac]
	api.setDeviceACState = async (id, acState) => {
		made.calls.push(['setDeviceACState', id, acState])

		const failure = failures.shift()

		if (failure) {
			throw failure
		}

		if (sensibo.on !== acState.on || sensibo.mode !== acState.mode) {
			sensibo.changed = Date.now()
		}

		sensibo.on = acState.on
		sensibo.mode = acState.mode
	}
	api.setDeviceClimateReactState = async (id, smartMode) => {
		made.calls.push(['setDeviceClimateReactState', id, smartMode])

		const failure = failures.shift()

		if (failure) {
			throw failure
		}

		sensibo.smartMode = smartMode
	}

	/** The device as Sensibo returns it now */
	const device = () => {
		return acDevice({
			on: sensibo.on,
			mode: sensibo.mode,
			targetTemperature: sensibo.targetTemperature,
			...(sensibo.fanLevel ? { fanLevel: sensibo.fanLevel } : {})
		}, {
			lastStateChange: { time: new Date(sensibo.changed).toISOString() },
			measurements: {
				time: { time: new Date(Date.now()).toISOString() },
				temperature: sensibo.room,
				humidity: 50
			},
			smartMode: sensibo.smartMode
		})
	}
	let pass = 0

	return {
		...made,
		auto: made.ac.autoClimateReact,
		sensibo,
		failures,
		device,
		/** One refresh as refreshState runs it: update, observe, then decide */
		refresh: async () => {
			const raw = device()

			made.ac.state.update(made.ac.Utils.airConditionerStateFromDevice(raw))
			made.ac.autoClimateReact.observe(raw)
			await made.ac.autoClimateReact.onRefresh(raw, ++pass)
			await settle()
		},
		acSends: () => {
			return callsTo(made.calls, 'setDeviceACState').map(call => {
				return call[1]
			})
		},
		climateReactSends: () => {
			return callsTo(made.calls, 'setDeviceClimateReactState').map(call => {
				return call[1]
			})
		}
	}
}

/**
 * Sets AUTO's range as the Home app's two handles would
 * @param {Object} auto  the AutoClimateReact
 * @param {number} low   heat-to
 * @param {number} high  cool-to
 */
function setRange(auto, low, high) {
	auto.setHandle('heatTo', low)
	auto.setHandle('coolTo', high)
}

/**
 * Refreshes every 90 s for `minutes`, the room moving `perHour` °C per hour
 * @param {Object} ac      from autoAc
 * @param {number} minutes
 * @param {number} perHour
 */
async function run(ac, minutes, perHour) {
	for (let minute = 0; minute < minutes; minute += 1.5) {
		mock.timers.tick(1.5 * MINUTE)
		ac.sensibo.room = Math.round((ac.sensibo.room + perHour * 1.5 / 60) * 1000) / 1000
		await ac.refresh()
	}
}

describe('AUTO wiring: the policy drives the AC through the queue', () => {
	test('a cold room heats: Climate React for HEAT first, then the AC on in HEAT, in one refresh', async () => {
		const ac = autoAc({}, {
			on: false,
			mode: 'cool',
			room: 20
		})

		setRange(ac.auto, 24, 26)
		await pressMode(ac.ac, TargetHeaterCoolerState.AUTO)
		await ac.refresh()

		const climateReact = ac.climateReactSends()
		const acStates = ac.acSends()

		assert.equal(ac.auto.memory.direction, 'HEAT')
		assert.equal(ac.auto.state.direction, 'HEAT')
		assert.equal(climateReact.length, 1)
		assert.equal(climateReact[0].enabled, true)
		assert.equal(climateReact[0].lowTemperatureThreshold, 24)
		assert.equal(climateReact[0].highTemperatureThreshold, 26)
		assert.equal(climateReact[0].lowTemperatureState.on, true)
		assert.equal(climateReact[0].lowTemperatureState.mode, 'heat')
		assert.equal(climateReact[0].highTemperatureState.on, false)
		assert.equal(acStates.length, 1)
		assert.equal(acStates[0].on, true)
		assert.equal(acStates[0].mode, 'heat')
		// HEAT carries its stop line, the top of the range
		assert.equal(acStates[0].targetTemperature, 26)
		// fan, swing and light from what Sensibo reports
		assert.equal(acStates[0].fanLevel, 'medium')
		assert.equal(acStates[0].light, 'on')
		assert.ok(ac.auto.sendCount >= 2)

		// steady: nothing more is sent
		await run(ac, 6, 0)
		assert.equal(ac.climateReactSends().length, 1)
		assert.equal(ac.acSends().length, 1)
	})

	test('past the stop line the AC is sent off, keeping the reported mode', async () => {
		const ac = autoAc({}, {
			on: false,
			mode: 'cool',
			room: 20
		})

		setRange(ac.auto, 24, 26)
		await pressMode(ac.ac, TargetHeaterCoolerState.AUTO)
		await ac.refresh()
		ac.sensibo.room = 26.3
		mock.timers.tick(1.5 * MINUTE)
		await ac.refresh()

		const last = ac.acSends().at(-1)

		assert.equal(last.on, false)
		assert.equal(last.mode, 'heat')
		assert.equal(ac.sensibo.on, false)
	})

	for (const [delay, wait] of [[undefined, 15], [5, 5], [0, 0]]) {
		test(`after a HEAT run COOL starts only once the AC has been off ${wait} minutes (autoModeSwitchDelay ${delay})`, async () => {
			const ac = autoAc(delay === undefined ? {} : { autoModeSwitchDelay: delay }, {
				on: false,
				mode: 'cool',
				room: 20
			})

			setRange(ac.auto, 24, 26)
			await pressMode(ac.ac, TargetHeaterCoolerState.AUTO)
			await ac.refresh()
			assert.equal(ac.sensibo.mode, 'heat')
			// The run ends at the top; the room coasts on past it
			ac.sensibo.room = 26.4
			mock.timers.tick(1.5 * MINUTE)
			await ac.refresh()
			assert.equal(ac.sensibo.on, false)

			const off = Date.now()

			while (!(ac.sensibo.on && ac.sensibo.mode === 'cool') && Date.now() - off < 40 * MINUTE) {
				mock.timers.tick(1.5 * MINUTE)
				await ac.refresh()
			}

			const started = (Date.now() - off) / MINUTE

			assert.equal(ac.sensibo.mode, 'cool')
			assert.ok(started >= wait && started < wait + 1.5 + 1e-9, `COOL ${started} minutes after HEAT went off`)
			// Climate React moved to the COOL side before the start
			assert.equal(ac.climateReactSends().at(-1).highTemperatureState.mode, 'cool')
		})
	}

	test('a target change from HomeKit rewrites Climate React at once, without waiting for a refresh', async () => {
		const ac = autoAc({}, {
			on: false,
			mode: 'cool',
			room: 20
		})

		setRange(ac.auto, 24, 26)
		await pressMode(ac.ac, TargetHeaterCoolerState.AUTO)
		await ac.refresh()
		setRange(ac.auto, 22, 24)
		await ac.auto.stepNow()
		await settle()

		const last = ac.climateReactSends().at(-1)

		assert.equal(ac.climateReactSends().length, 2)
		assert.equal(last.lowTemperatureThreshold, 22)
		assert.equal(last.highTemperatureThreshold, 24)
	})

	test('Active off: the user\'s off goes out once, Climate React is disabled, and nothing is started again', async () => {
		const ac = autoAc({}, {
			on: false,
			mode: 'cool',
			room: 20
		})

		setRange(ac.auto, 24, 26)
		await pressMode(ac.ac, TargetHeaterCoolerState.AUTO)
		await ac.refresh()
		assert.equal(ac.sensibo.on, true)

		await homeKitSet(ac.ac, 'ACActive', 0)
		await flushCommands()
		await run(ac, 6, 0)

		const afterOff = ac.acSends().slice(1)

		assert.equal(ac.auto.state.active, false)
		// StateHandler sends the user's off; the queue does not send it again
		assert.equal(afterOff.length, 1)
		assert.ok(afterOff.every(acState => {
			return acState.on === false
		}), JSON.stringify(afterOff))
		assert.equal(ac.sensibo.on, false)
		assert.equal(ac.sensibo.smartMode.enabled, false)
		assert.equal(ac.auto.memory.offLatch, false)

		// the room is far below the target, but AUTO is off: nothing is sent
		const sends = ac.acSends().length + ac.climateReactSends().length

		await run(ac, 15, 0)
		assert.equal(ac.acSends().length + ac.climateReactSends().length, sends)
	})

	test('with AUTO off, a null wanted AC sends no AC write even when Sensibo reports the AC on', async () => {
		const ac = autoAc({}, {
			on: true,
			mode: 'cool',
			room: 27
		}, {
			active: false,
			auto: true,
			direction: 'COOL',
			target: 25
		})

		await run(ac, 15, 0)

		assert.equal(ac.auto.state.active, false)
		assert.deepEqual(ac.acSends(), [])
	})

	test('a lost stop is force-sent off, and a force-off that failed with a 429 goes again at the next refresh', async () => {
		const ac = autoAc({}, {
			on: false,
			mode: 'cool',
			room: 20
		})

		setRange(ac.auto, 24, 26)
		await pressMode(ac.ac, TargetHeaterCoolerState.AUTO)
		await ac.refresh()
		// heating up to past the stop line, where the plugin sends off
		ac.sensibo.room = 25.5
		await run(ac, 6, 8)
		assert.equal(ac.sensibo.on, false)

		const stopSends = ac.acSends().length

		// the AC missed the IR off: the room keeps rising at 3 °C/h while Sensibo reports it off. The first force fails.
		ac.failures.push(rejections.tooMany)

		let failedAt = null

		for (let minute = 0; minute < 40 && failedAt === null; minute += 1.5) {
			await run(ac, 1.5, 3)

			if (ac.auto.forceOffPending) {
				failedAt = ac.acSends().length
			}
		}

		assert.ok(failedAt !== null, 'a force-off was tried')
		assert.equal(ac.acSends().length, stopSends + 1)
		assert.equal(ac.acSends().at(-1).on, false)

		await run(ac, 1.5, 3)

		assert.equal(ac.acSends().length, stopSends + 2)
		assert.equal(ac.acSends().at(-1).on, false)
		assert.equal(ac.auto.forceOffPending, false)
	})

	test('an offline pod gets no step and no sends, and is stepped again once it is back', async () => {
		const ac = autoAc({}, {
			on: false,
			mode: 'cool',
			room: 20
		})

		setRange(ac.auto, 24, 26)
		await pressMode(ac.ac, TargetHeaterCoolerState.AUTO)
		ac.platform.offlinePods = new Map([['pod1', 'reading 20 min old']])

		await run(ac, 15, 0)

		assert.deepEqual(ac.acSends(), [])
		assert.deepEqual(ac.climateReactSends(), [])
		assert.equal(ac.auto.memory.lastStep, null)

		ac.platform.offlinePods.clear()
		await ac.refresh()

		assert.equal(ac.auto.memory.lastStep, Date.now())
		assert.equal(ac.acSends().at(-1).on, true)
	})

	test('restart from alpha.17 stored state: Climate React starts on the stored side', () => {
		const heat = autoAc({}, {
			on: false,
			mode: 'heat',
			room: 24
		}, {
			active: true,
			auto: true,
			direction: 'HEAT',
			target: 25
		})
		const cool = autoAc({}, {
			on: false,
			mode: 'cool',
			room: 24
		}, {
			active: true,
			auto: true,
			direction: 'COOL',
			target: 25
		})
		const none = autoAc({}, {
			on: false,
			mode: 'cool',
			room: 24
		}, {
			active: true,
			auto: true,
			direction: null,
			target: 25
		})

		assert.equal(heat.auto.memory.direction, 'HEAT')
		assert.equal(cool.auto.memory.direction, 'COOL')
		assert.deepEqual([cool.auto.state.heatTo, cool.auto.state.coolTo], [25, 26])
		assert.equal(none.auto.memory.direction, null)
	})

	test('the policy memory, last mode and reported on/mode are saved and restored', async () => {
		const saved = {}
		const ac = autoAc({
			storage: {
				setItem: async (key, value) => {
					saved[key] = JSON.parse(JSON.stringify(value))
				}
			}
		}, {
			on: false,
			mode: 'cool',
			room: 20
		})

		setRange(ac.auto, 24, 26)
		await pressMode(ac.ac, TargetHeaterCoolerState.AUTO)
		await ac.refresh()
		await run(ac, 3, 0)

		const stored = saved.state.autoClimateReact.pod1

		assert.equal(stored.direction, 'HEAT')
		assert.equal(stored.lastMode, 'HEAT')
		assert.equal(stored.reportedBefore.on, true)
		assert.equal(stored.reportedBefore.mode, 'HEAT')

		const restarted = autoAc({}, {
			on: true,
			mode: 'heat',
			room: 20
		}, stored)

		assert.equal(restarted.auto.memory.direction, 'HEAT')
		assert.equal(restarted.auto.state.reportedBefore.changedAt, stored.reportedBefore.changedAt)
	})

	test('manual COOL: the smartMode write goes through the pod\'s queue', async () => {
		const ac = autoAc({}, {
			on: false,
			mode: 'cool',
			room: 27
		})
		const before = ac.auto.sendCount

		await pressMode(ac.ac, TargetHeaterCoolerState.COOL)
		await flushCommands()
		await ac.auto.queue

		assert.ok(ac.climateReactSends().length >= 1)
		assert.ok(ac.auto.sendCount > before)
		assert.equal(ac.climateReactSends().at(-1).highTemperatureState.mode, 'cool')
	})

	test('a fan change in AUTO rewrites Climate React from the policy at the next refresh, not from the AC mode', async () => {
		const ac = autoAc({}, {
			on: false,
			mode: 'cool',
			room: 20
		})

		setRange(ac.auto, 24, 26)
		await pressMode(ac.ac, TargetHeaterCoolerState.AUTO)
		await ac.refresh()

		const writes = ac.climateReactSends().length

		ac.ac.stateManager.updateClimateReact()
		await settle()
		assert.equal(ac.climateReactSends().length, writes)

		mock.timers.tick(1.5 * MINUTE)
		await ac.refresh()

		const last = ac.climateReactSends().at(-1)

		assert.equal(ac.climateReactSends().length, writes + 1)
		assert.equal(last.lowTemperatureState.mode, 'heat')
		assert.equal(last.lowTemperatureThreshold, 24)
	})
})

describe('AUTO wiring: fan and swing changes in AUTO', () => {
	for (const [characteristic, value] of [['ACRotationSpeed', 75], ['ACSwing', hap.Characteristic.SwingMode.SWING_ENABLED]]) {
		test(`${characteristic} from HomeKit in AUTO rewrites Climate React at the next refresh`, async () => {
			const ac = autoAc({}, {
				on: false,
				mode: 'cool',
				room: 20
			})

			setRange(ac.auto, 24, 26)
			await pressMode(ac.ac, TargetHeaterCoolerState.AUTO)
			await ac.refresh()
			mock.timers.tick(1.5 * MINUTE)
			await ac.refresh()

			const writes = ac.climateReactSends().length

			await homeKitSet(ac.ac, characteristic, value)
			await flushCommands()
			mock.timers.tick(1.5 * MINUTE)
			await ac.refresh()

			assert.equal(ac.climateReactSends().length, writes + 1)
			assert.equal(ac.climateReactSends().at(-1).lowTemperatureState.mode, 'heat')
		})
	}

	test('a fan change whose Climate React write failed is written again', async () => {
		const ac = autoAc({}, {
			on: false,
			mode: 'cool',
			room: 20
		})

		setRange(ac.auto, 24, 26)
		await pressMode(ac.ac, TargetHeaterCoolerState.AUTO)
		await ac.refresh()
		mock.timers.tick(1.5 * MINUTE)
		await ac.refresh()

		const writes = ac.climateReactSends().length

		ac.auto.climateReactChanged()
		ac.failures.push(rejections.tooMany)
		mock.timers.tick(1.5 * MINUTE)
		await ac.refresh()
		assert.equal(ac.climateReactSends().length, writes + 1)
		assert.equal(ac.auto.climateReactDirty, true)

		await run(ac, 4.5, 0)
		assert.equal(ac.climateReactSends().length, writes + 2)
		assert.equal(ac.auto.climateReactDirty, false)
	})
})

describe('AUTO wiring: leaving AUTO for COOL', () => {
	for (const refreshed of [false, true]) {
		test(`COOL after AUTO starts from AUTO's cool-to${refreshed ? ', also after a refresh reported the old one' : ''}`, async () => {
			const ac = autoAc({}, {
				on: false,
				mode: 'cool',
				room: 23
			})

			await pressMode(ac.ac, TargetHeaterCoolerState.AUTO)
			setRange(ac.auto, 21, 23)

			if (refreshed) {
				await ac.refresh()
				assert.equal(ac.sensibo.targetTemperature, 24)
				assert.ok(ac.acSends().every(acState => {
					return acState.targetTemperature !== 23
				}), JSON.stringify(ac.acSends()))
			}

			await pressMode(ac.ac, TargetHeaterCoolerState.COOL)
			await flushCommands()
			await ac.auto.queue

			const climateReact = ac.climateReactSends().at(-1)

			assert.equal(ac.acSends().at(-1).targetTemperature, 23)
			assert.equal(ac.acSends().at(-1).mode, 'cool')
			assert.equal(climateReact.highTemperatureState.targetTemperature, 23)
			assert.equal(climateReact.lowTemperatureThreshold, 22)
			assert.equal(climateReact.highTemperatureThreshold, 24)
		})
	}
})

describe('AUTO wiring: never the AC\'s own auto in AUTO', () => {
	const autoSmartMode = {
		enabled: false,
		type: 'temperature',
		lowTemperatureThreshold: 24,
		highTemperatureThreshold: 26,
		lowTemperatureState: {
			on: true,
			mode: 'auto',
			fanLevel: 'auto',
			targetTemperature: 25,
			temperatureUnit: 'C'
		},
		highTemperatureState: {
			on: false,
			mode: 'heat',
			fanLevel: 'auto',
			targetTemperature: 25,
			temperatureUnit: 'C'
		}
	}
	/**
	 * @param   {Object[]}  sends  AC states and Climate React setups as sent
	 * @returns {string[]}         every mode and fanLevel in them that is 'auto'
	 */
	const autos = sends => {
		return sends.flatMap(sent => {
			return [sent, sent.lowTemperatureState, sent.highTemperatureState].filter(Boolean)
		}).flatMap(state => {
			return [state.mode, state.fanLevel]
		}).filter(value => {
			return value === 'auto'
		})
	}

	test('an AC on the auto fan, with Climate React states on auto, gets low in AUTO: AC writes and Climate React', async () => {
		const ac = autoAc({}, {
			on: false,
			mode: 'cool',
			room: 20,
			smartMode: autoSmartMode,
			fanLevel: 'auto'
		})

		await pressMode(ac.ac, TargetHeaterCoolerState.AUTO)
		setRange(ac.auto, 24, 26)
		await run(ac, 6, 0)
		ac.sensibo.room = 26.3
		await run(ac, 3, 0)

		const sends = [...ac.acSends(), ...ac.climateReactSends()]

		assert.ok(ac.acSends().length >= 2 && ac.climateReactSends().length >= 1, JSON.stringify(sends))
		assert.deepEqual(autos(sends), [], JSON.stringify(sends))
		assert.equal(ac.acSends()[0].fanLevel, 'low')
		assert.equal(ac.climateReactSends()[0].lowTemperatureState.fanLevel, 'low')
	})

	test('an AC in its own auto mode is sent off in a direction, not in auto', async () => {
		const ac = autoAc({}, {
			on: true,
			mode: 'auto',
			room: 27,
			fanLevel: 'auto'
		}, {
			active: true,
			auto: true,
			direction: 'HEAT',
			target: 25
		})

		await run(ac, 6, 0)

		assert.ok(ac.acSends().length >= 1)
		assert.deepEqual(autos([...ac.acSends(), ...ac.climateReactSends()]), [])
	})

	test('a Climate React disable carries Sensibo\'s states without auto mode or fan', async () => {
		const ac = autoAc({}, {
			on: false,
			mode: 'cool',
			room: 20,
			smartMode: {
				...autoSmartMode,
				enabled: true
			}
		})

		await pressMode(ac.ac, TargetHeaterCoolerState.AUTO)
		await ac.refresh()

		const payload = ac.auto.climateReactPayload({ enabled: false })

		assert.equal(payload.enabled, false)
		assert.deepEqual(autos([payload]), [], JSON.stringify(payload))
		assert.equal(payload.lowTemperatureState.mode, ac.auto.memory.direction.toLowerCase())
	})

	test('a HomeKit fan speed of 0 (auto) in AUTO is sent as low', async () => {
		const ac = autoAc({}, {
			on: false,
			mode: 'cool',
			room: 20
		})

		setRange(ac.auto, 24, 26)
		await pressMode(ac.ac, TargetHeaterCoolerState.AUTO)
		await ac.refresh()

		const before = ac.acSends().length

		await homeKitSet(ac.ac, 'ACRotationSpeed', 0)
		await flushCommands()

		const fanSend = ac.acSends().slice(before)

		mock.timers.tick(1.5 * MINUTE)
		await ac.refresh()

		const sends = [...ac.acSends(), ...ac.climateReactSends()]

		assert.equal(fanSend.length, 1, JSON.stringify(fanSend))
		assert.equal(fanSend[0].fanLevel, 'low')
		assert.deepEqual(autos(sends), [], JSON.stringify(sends))
	})

	test('manual COOL keeps the auto fan as it is', async () => {
		const ac = autoAc({}, {
			on: false,
			mode: 'cool',
			room: 27
		})

		await homeKitSet(ac.ac, 'ACRotationSpeed', 0)
		await pressMode(ac.ac, TargetHeaterCoolerState.COOL)
		await flushCommands()
		await ac.auto.queue

		assert.equal(ac.acSends().at(-1).fanLevel, 'auto')
	})
})

describe('AUTO wiring: what Sensibo answers', () => {
	test('a Climate React write Sensibo accepts but does not store is sent again every 3 minutes, not every refresh', async () => {
		const ac = autoAc({}, {
			on: false,
			mode: 'cool',
			room: 20
		})

		ac.platform.sensiboApi.setDeviceClimateReactState = async (id, smartMode) => {
			ac.calls.push(['setDeviceClimateReactState', id, smartMode])
		}
		setRange(ac.auto, 24, 26)
		await pressMode(ac.ac, TargetHeaterCoolerState.AUTO)
		await ac.refresh()
		await run(ac, 12, 0)

		// at 0, 3, 6, 9 and 12 minutes (refreshes every 90 s)
		assert.equal(ac.climateReactSends().length, 5, JSON.stringify(ac.climateReactSends().map(smartMode => {
			return smartMode.enabled
		})))
	})

	for (const [name, failure] of [['accepts but does not take', null], ['fails with a 429', 'tooMany']]) {
		test(`an AC command Sensibo ${name} is sent again every 3 minutes, then every 15 after 30`, async () => {
			const ac = autoAc({}, {
				on: false,
				mode: 'cool',
				room: 20
			})
			const sentAt = []

			ac.platform.sensiboApi.setDeviceACState = async (id, acState) => {
				ac.calls.push(['setDeviceACState', id, acState])
				sentAt.push((Date.now() - NOW) / MINUTE)

				if (failure) {
					throw rejections[failure]
				}
			}
			setRange(ac.auto, 24, 26)
			await pressMode(ac.ac, TargetHeaterCoolerState.AUTO)
			await ac.refresh()
			await run(ac, 60, 0)

			assert.ok(ac.acSends().every(acState => {
				return acState.on && acState.mode === 'heat'
			}), JSON.stringify(ac.acSends()))
			assert.deepEqual(sentAt, [0, 3, 6, 9, 12, 15, 18, 21, 24, 27, 42, 57])
		})
	}
})

describe('AUTO wiring: the temperature Climate React starts the AC at', () => {
	for (const [name, brokenThermostat, sent] of [['the brokenThermostat extreme', true, 30], ['HEAT\'s stop line, the top of the range', false, 26]]) {
		test(`a setup with the right thresholds but another start temperature is rewritten to ${name}, once`, async () => {
			const ac = autoAc({ brokenThermostat }, {
				on: false,
				mode: 'cool',
				room: 20,
				smartMode: {
					enabled: true,
					type: 'temperature',
					lowTemperatureThreshold: 24,
					highTemperatureThreshold: 26,
					lowTemperatureState: {
						on: true,
						mode: 'heat',
						targetTemperature: 23,
						temperatureUnit: 'C'
					},
					highTemperatureState: {
						on: false,
						mode: 'heat',
						targetTemperature: 23,
						temperatureUnit: 'C'
					}
				}
			})

			setRange(ac.auto, 24, 26)
			await pressMode(ac.ac, TargetHeaterCoolerState.AUTO)
			await ac.refresh()
			await run(ac, 9, 0)

			const writes = ac.climateReactSends()

			assert.equal(writes.length, 1, JSON.stringify(writes))
			assert.equal(writes[0].lowTemperatureThreshold, 24)
			assert.equal(writes[0].highTemperatureThreshold, 26)
			assert.equal(writes[0].lowTemperatureState.targetTemperature, sent)
			assert.equal(ac.auto.climateReactDirty, false)
		})
	}
})

describe('AUTO wiring: guards around the user\'s commands', () => {
	/**
	 * An AC heating in AUTO: Climate React for HEAT set up and the AC on in HEAT
	 * @returns {Promise<Object>}  from autoAc
	 */
	async function heating() {
		const ac = autoAc({}, {
			on: false,
			mode: 'cool',
			room: 20
		})

		setRange(ac.auto, 24, 26)
		await pressMode(ac.ac, TargetHeaterCoolerState.AUTO)
		await ac.refresh()
		assert.equal(ac.sensibo.on, true)
		assert.equal(ac.sensibo.mode, 'heat')

		return ac
	}

	test('after the user\'s Active off, a remaining Climate React repeat of an "on" is not allowed', async () => {
		const ac = await heating()

		await homeKitSet(ac.ac, 'ACActive', 0)

		assert.deepEqual(ac.auto.wanted.ac, {
			on: false,
			mode: null
		})
		assert.equal(ac.auto.repeatAllowed({
			active: true,
			mode: 'HEAT'
		}), false)
		assert.equal(ac.auto.repeatAllowed({
			active: false,
			mode: 'HEAT'
		}), true)
	})

	test('Active off from HomeKit sends one Climate React disable, not one from the queue and one from StateManager', async () => {
		const ac = await heating()
		const before = ac.climateReactSends().length

		await homeKitSet(ac.ac, 'ACActive', 0)
		await flushCommands()
		await ac.auto.queue
		await settle()

		const disables = ac.climateReactSends().slice(before)

		assert.equal(disables.length, 1, JSON.stringify(disables))
		assert.equal(disables[0].enabled, false)
		assert.equal(ac.sensibo.smartMode.enabled, false)
	})

	test('an offline pod is no neighbor: its frozen report does not count for the other pods', async () => {
		const ac = await heating()

		assert.equal(ac.auto.asOtherPod(1).on, true)

		ac.platform.offlinePods = new Map([['pod1', 'reading 20 min old']])
		assert.equal(ac.auto.asOtherPod(1), null)
	})

	test('ACActive reads 1 while AUTO is on, even when Sensibo last reported FAN or DRY', async () => {
		for (const mode of ['fan', 'dry']) {
			const ac = await heating()

			ac.sensibo.mode = mode
			mock.timers.tick(1.5 * MINUTE)
			await ac.refresh()

			assert.equal(ac.auto.state.active, true)
			assert.equal(ac.ac.state.mode, mode.toUpperCase())
			assert.equal(await homeKitGet(ac.ac, 'ACActive'), 1, mode)
		}
	})

	test('a StateHandler command scheduled while another is in flight still holds the queue after the first lands', async () => {
		const ac = await heating()
		const auto = ac.auto

		auto.noteStateHandlerScheduled()
		auto.noteStateHandlerSend({
			on: true,
			mode: 'heat'
		})
		auto.noteStateHandlerScheduled()
		auto.stateHandlerSendDone()

		assert.equal(auto.stateHandlerPending, true)
		assert.equal(auto.stateHandlerInFlight, 0)

		auto.noteStateHandlerSend({
			on: true,
			mode: 'heat'
		})
		auto.stateHandlerSendDone()
		assert.equal(auto.stateHandlerPending, false)
	})

	test('FAN picked while an AUTO AC send waits in the queue: the queued send is dropped', async () => {
		const ac = await heating()
		const before = ac.acSends().length

		ac.platform.autoNextSend = Date.now() + 500

		const queued = ac.auto.sendAc({
			on: true,
			mode: 'HEAT',
			force: false,
			key: 'on HEAT'
		}, Date.now())

		await homeKitSet(ac.ac, 'FanActive', 1)
		assert.equal(ac.auto.wanted, null)
		mock.timers.tick(500)
		await settle()

		assert.equal(await queued, false)
		assert.equal(ac.acSends().length, before)

		await flushCommands()
		assert.deepEqual(ac.acSends().slice(before).map(acState => {
			return acState.mode
		}), ['fan'])
	})
})

describe('AUTO wiring: the send queues', () => {
	test('sends queued on three pods at once go out one spacing apart, not two at the same time', async () => {
		AutoClimateReact.podSpacingMilliseconds = 1000

		const platform = {}
		const sentAt = []
		const pods = ['pod1', 'pod2', 'pod3', 'pod1'].map(id => {
			const pod = Object.create(AutoClimateReact.prototype)

			return Object.assign(pod, {
				platform,
				device: { id },
				queue: Promise.resolve(),
				inFlight: 0,
				sendCount: 0
			})
		})
		const sends = pods.map(pod => {
			return pod.enqueue(async () => {
				sentAt.push(Date.now() - NOW)
			})
		})

		for (let elapsed = 0; elapsed < 5000; elapsed += 250) {
			await settle()
			mock.timers.tick(250)
		}

		await Promise.all(sends)
		assert.deepEqual(sentAt.sort((a, b) => {
			return a - b
		}), [0, 1000, 2000, 3000])
	})
})

describe('AUTO wiring: settings and reading Sensibo', () => {
	test('armForces: missing is off armed and start log-only; anything but {off, start} booleans is a config error', () => {
		assert.deepEqual(parseArmForces(undefined), {
			off: true,
			start: false
		})
		assert.deepEqual(parseArmForces({
			off: false,
			start: true
		}), {
			off: false,
			start: true
		})

		for (const bad of [true, false, null, {}, { off: true }, {
			off: 'yes',
			start: false
		}, {
			off: true,
			start: false,
			extra: 1
		}, []]) {
			assert.throws(() => {
				return parseArmForces(bad)
			}, /armForces must be/, JSON.stringify(bad))
		}
	})

	test('the setup Sensibo holds: direction from its on state, a stop-only setup from its off state', () => {
		assert.deepEqual(climateReactSetupFrom({
			enabled: true,
			lowTemperatureThreshold: 24,
			highTemperatureThreshold: 26,
			lowTemperatureState: {
				on: true,
				mode: 'heat'
			},
			highTemperatureState: {
				on: false,
				mode: 'heat'
			}
		}), {
			enabled: true,
			low: 24,
			high: 26,
			lowState: {
				on: true,
				mode: 'HEAT'
			},
			highState: {
				on: false,
				mode: 'HEAT'
			},
			direction: 'HEAT',
			startTemperature: null
		})
		assert.equal(climateReactSetupFrom({
			enabled: true,
			lowTemperatureThreshold: 24,
			highTemperatureThreshold: 26,
			lowTemperatureState: {
				on: false,
				mode: 'cool',
				targetTemperature: 16
			},
			highTemperatureState: {
				on: true,
				mode: 'cool',
				targetTemperature: 25
			}
		}).startTemperature, 25)
		assert.equal(climateReactSetupFrom({
			enabled: true,
			lowTemperatureThreshold: 24,
			highTemperatureThreshold: 26,
			lowTemperatureState: null,
			highTemperatureState: {
				on: false,
				mode: 'heat'
			}
		}).direction, 'HEAT')
		assert.equal(climateReactSetupFrom(null), null)
	})

	test('changedAt moves only when on or mode changed, not on a re-post of the same state', async () => {
		const ac = autoAc({}, {
			on: false,
			mode: 'cool',
			room: 24
		})

		await ac.refresh()

		const first = ac.auto.reported.changedAt

		ac.sensibo.changed = Date.now()
		mock.timers.tick(1.5 * MINUTE)
		await ac.refresh()
		assert.equal(ac.auto.reported.changedAt, first)

		ac.sensibo.on = true
		ac.sensibo.changed = Date.now()
		mock.timers.tick(1.5 * MINUTE)
		await ac.refresh()
		assert.equal(ac.auto.reported.changedAt, NOW + 1.5 * MINUTE)
	})
})

describe('AUTO wiring: a reconnected pod\'s settle window', () => {
	/**
	 * Refreshes every 90 s for `minutes` with the pod's connection judged as refreshState does it: offline (not alive for
	 * 10 minutes) or online
	 * @param {Object}   ac
	 * @param {number}   minutes
	 * @param {boolean}  alive
	 */
	async function connected(ac, minutes, alive) {
		for (let minute = 0; minute < minutes; minute += 1.5) {
			mock.timers.tick(1.5 * MINUTE)

			const raw = ac.device()

			if (!alive) {
				raw.connectionStatus = {
					isAlive: false,
					lastSeen: { secondsAgo: 600 }
				}
			}

			updatePodConnections(ac.platform, [raw], Date.now())
			await ac.refresh()
		}
	}

	/**
	 * An AC off in HEAT in AUTO with the room at the target, refreshed for 6 minutes, then offline for 80 minutes, then
	 * back with the room at `roomAfter` for `settleMinutes`
	 * @param   {number}  roomAfter
	 * @param   {number}  settleMinutes
	 * @returns {Promise<{ac: Object, back: number, sends: number}>}
	 */
	async function outage(roomAfter, settleMinutes) {
		const ac = autoAc({}, {
			on: false,
			mode: 'heat',
			room: 24
		})

		setRange(ac.auto, 23, 25)
		await pressMode(ac.ac, TargetHeaterCoolerState.AUTO)
		await connected(ac, 6, true)

		const sends = ac.acSends().length + ac.climateReactSends().length

		await connected(ac, 80, false)
		ac.sensibo.room = roomAfter

		const back = Date.now() + 1.5 * MINUTE

		await connected(ac, settleMinutes, true)

		return {
			ac,
			back,
			sends
		}
	}

	test('outage, then back: the tile is live, a user command is sent, and AUTO starts nothing until the window ends', async () => {
		const {
			ac, back, sends
		} = await outage(20, 28.5)

		assert.equal(Date.now(), back + 27 * MINUTE)
		assert.equal(ac.auto.memory.lastStep, Date.now(), 'stepped while the readings settle')
		assert.equal(ac.acSends().length + ac.climateReactSends().length, sends, 'Climate React is left alone, nothing started')
		assert.equal(await homeKitGet(ac.ac, 'CurrentTemperature'), 20)

		// The user moves the bottom of the range from the Home app: Climate React gets it at once, still no start
		await homeKitSet(ac.ac, 'HeatingThresholdTemperature', 22)
		await flushCommands()

		assert.equal(ac.climateReactSends().length, sends - ac.acSends().length + 1)
		assert.equal(ac.climateReactSends().at(-1).lowTemperatureThreshold, 22)
		assert.equal(ac.acSends().some(acState => {
			return acState.on
		}), false)

		await connected(ac, 1.5, true)
		assert.equal(ac.sensibo.on, false)

		// The window ends at back + 30 minutes
		await connected(ac, 1.5, true)

		assert.equal(ac.auto.memory.lastStep, Date.now())
		assert.equal(ac.acSends().at(-1).on, true)
		assert.equal(ac.acSends().at(-1).mode, 'heat')
	})

	test('after the window AUTO decides from fresh readings only, and keeps when each mode ran', async () => {
		const ac = autoAc({}, {
			on: false,
			mode: 'heat',
			room: 24
		})

		setRange(ac.auto, 23, 25)
		await pressMode(ac.ac, TargetHeaterCoolerState.AUTO)
		await connected(ac, 6, true)

		const lastRan = { ...ac.auto.memory.lastRan }

		await connected(ac, 80, false)
		ac.sensibo.room = 22
		await connected(ac, 31.5, true)

		const memory = ac.auto.state.memory

		assert.deepEqual(memory.readings.map(reading => {
			return reading.value
		}), [22])
		assert.deepEqual(memory.lastRan, lastRan)
	})

	test('reset happens once per window', async () => {
		const { ac } = await outage(22, 31.5)

		assert.equal(ac.auto.memory.readings.length, 1)

		await connected(ac, 4.5, true)

		assert.equal(ac.auto.memory.readings.length, 4)
	})

	test('a HEAT run Climate React starts on the low readings during the window runs on, and is stopped at the top', async () => {
		const ac = autoAc({}, {
			on: false,
			mode: 'heat',
			room: 24
		})

		setRange(ac.auto, 23, 25)
		await pressMode(ac.ac, TargetHeaterCoolerState.AUTO)
		await connected(ac, 6, true)
		await connected(ac, 80, false)
		Object.assign(ac.sensibo, { room: 20 })
		await connected(ac, 3, true)

		// Climate React heats on the low settling readings
		Object.assign(ac.sensibo, {
			on: true,
			changed: Date.now()
		})
		await connected(ac, 6, true)

		const offs = () => {
			return ac.acSends().filter(acState => {
				return !acState.on
			}).length
		}
		const offsBefore = offs()

		Object.assign(ac.sensibo, { room: 24.5 })
		await connected(ac, 3, true)
		assert.equal(offs(), offsBefore, 'not stopped short of the top')
		assert.equal(ac.sensibo.on, true)

		// Still inside the window, the room reaches the top: AUTO sends it off
		Object.assign(ac.sensibo, { room: 25 })
		await connected(ac, 1.5, true)

		assert.equal(ac.platform.cachedState.settleUntil.pod1 > Date.now(), true)
		assert.equal(ac.sensibo.on, false)
		assert.equal(offs(), offsBefore + 1)
	})
})

describe('AUTO wiring: switching into AUTO with the room inside the range', () => {
	test('an AC that is off stays off: nothing is sent to the AC', async () => {
		const ac = autoAc({}, {
			on: false,
			mode: 'heat',
			room: 25
		})

		setRange(ac.auto, 24, 26)
		await pressMode(ac.ac, TargetHeaterCoolerState.AUTO)
		await flushCommands()
		await run(ac, 30, 0)

		assert.deepEqual(ac.acSends().filter(acState => {
			return acState.on
		}), [])
		assert.equal(ac.sensibo.on, false)
	})

	for (const [mode, room, perHour, stop] of [['heat', 25, 2, 26], ['cool', 25, -2, 24]]) {
		test(`a ${mode.toUpperCase()} run from manual ${mode.toUpperCase()} runs on to the far end of the range, then is sent off`, async () => {
			const ac = autoAc({}, {
				on: true,
				mode,
				room
			}, {
				active: true,
				auto: false,
				manualMode: mode.toUpperCase(),
				direction: mode.toUpperCase(),
				heatTo: 24,
				coolTo: 26
			})

			await pressMode(ac.ac, TargetHeaterCoolerState.AUTO)
			await flushCommands()
			assert.equal(ac.auto.state.auto, true)
			// About 25 minutes: the room is still inside the range, short of the far end
			await run(ac, 25, perHour)

			assert.equal(ac.sensibo.on, true, JSON.stringify(ac.acSends()))
			assert.equal(ac.sensibo.mode, mode)
			assert.ok(mode === 'heat' ? ac.sensibo.room < stop : ac.sensibo.room > stop, String(ac.sensibo.room))
			assert.deepEqual(ac.acSends().filter(acState => {
				return !acState.on
			}), [])

			// On past the far end: off
			await run(ac, 12, perHour)
			assert.equal(ac.sensibo.on, false, JSON.stringify(ac.acSends()))
			assert.equal(ac.acSends().at(-1).on, false)
		})
	}

	for (const mode of ['fan', 'dry']) {
		test(`an AC running ${mode.toUpperCase()} is sent off`, async () => {
			const ac = autoAc({}, {
				on: true,
				mode,
				room: 25
			})

			setRange(ac.auto, 24, 26)
			await pressMode(ac.ac, TargetHeaterCoolerState.AUTO)
			await flushCommands()
			await ac.refresh()

			assert.equal(ac.sensibo.on, false, JSON.stringify(ac.acSends()))
			assert.equal(ac.acSends().at(-1).on, false)
			assert.ok(ac.acSends().every(acState => {
				return acState.mode !== 'auto'
			}), JSON.stringify(ac.acSends()))

			await run(ac, 15, 0)
			assert.equal(ac.sensibo.on, false)
		})
	}

	test('an AC running FAN with the room below the range is switched to HEAT', async () => {
		const ac = autoAc({}, {
			on: true,
			mode: 'fan',
			room: 22
		})

		setRange(ac.auto, 24, 26)
		await pressMode(ac.ac, TargetHeaterCoolerState.AUTO)
		await flushCommands()
		await ac.refresh()

		assert.equal(ac.sensibo.on, true)
		assert.equal(ac.sensibo.mode, 'heat')
	})
})

describe('AUTO wiring: autoStopInsideRange', () => {
	for (const enabled of [true, false]) {
		test(`switching from manual HEAT into AUTO with the room inside the range ${enabled ? 'sends the AC off' : 'lets HEAT run on (setting off)'}`, async () => {
			const ac = autoAc({ autoStopInsideRange: enabled }, {
				on: true,
				mode: 'heat',
				room: 25
			}, {
				active: true,
				auto: false,
				manualMode: 'HEAT',
				direction: 'HEAT',
				heatTo: 24,
				coolTo: 26
			})

			await pressMode(ac.ac, TargetHeaterCoolerState.AUTO)
			await flushCommands()
			await run(ac, 6, 0)

			assert.equal(ac.sensibo.on, !enabled, JSON.stringify(ac.acSends()))
		})

		test(`the plugin's start with AUTO on and HEAT running inside the range ${enabled ? 'sends the AC off' : 'lets HEAT run on (setting off)'}`, async () => {
			const ac = autoAc({ autoStopInsideRange: enabled }, {
				on: true,
				mode: 'heat',
				room: 25
			}, {
				active: true,
				auto: true,
				direction: 'HEAT',
				heatTo: 24,
				coolTo: 26
			})

			await run(ac, 6, 0)

			assert.equal(ac.sensibo.on, !enabled, JSON.stringify(ac.acSends()))
			assert.equal(ac.auto.firstStep, false)
		})
	}

	test('a range moved under a HEAT run, the room still inside it, sends the AC off', async () => {
		const ac = autoAc({ autoStopInsideRange: true }, {
			on: false,
			mode: 'heat',
			room: 23
		})

		setRange(ac.auto, 24, 26)
		await pressMode(ac.ac, TargetHeaterCoolerState.AUTO)
		await run(ac, 6, 0)
		assert.equal(ac.sensibo.on, true)
		// AUTO's own run, the room now inside the range: it runs on
		ac.sensibo.room = 24.5
		await run(ac, 6, 0)
		assert.equal(ac.sensibo.on, true)

		setRange(ac.auto, 23, 25)
		await run(ac, 3, 0)
		assert.equal(ac.sensibo.on, false, JSON.stringify(ac.acSends()))
	})
})

describe('AUTO wiring: a range written while the HeaterCooler is off', () => {
	/**
	 * AUTO on at 24-26 with a cold room (heating), then the user's Active off
	 * @returns {Promise<Object>}
	 */
	async function offInAuto() {
		const ac = autoAc({}, {
			on: false,
			mode: 'cool',
			room: 21
		})

		setRange(ac.auto, 24, 26)
		await pressMode(ac.ac, TargetHeaterCoolerState.AUTO)
		await ac.refresh()
		assert.equal(ac.sensibo.on, true)
		await homeKitSet(ac.ac, 'ACActive', 0)
		await flushCommands()
		await run(ac, 3, 0)
		assert.equal(ac.sensibo.on, false)
		assert.equal(ac.sensibo.smartMode.enabled, false)

		return ac
	}

	for (const [characteristic, value, low, high] of [['HeatingThresholdTemperature', 22, 22, 26], ['CoolingThresholdTemperature', 28, 24, 28]]) {
		test(`${characteristic} is stored, Climate React gets the new range disabled, and the AC and Active stay off`, async () => {
			const ac = await offInAuto()
			const acSends = ac.acSends().length

			await homeKitSet(ac.ac, characteristic, value)
			await settle()
			await flushCommands()

			assert.equal(ac.auto.state.active, false)
			assert.equal(ac.ac.state.active, false)
			assert.deepEqual([ac.auto.heatTo, ac.auto.coolTo], [low, high])
			assert.equal(ac.acSends().length, acSends, JSON.stringify(ac.acSends().slice(acSends)))

			const written = ac.climateReactSends().at(-1)

			assert.equal(written.enabled, false)
			assert.deepEqual([written.lowTemperatureThreshold, written.highTemperatureThreshold], [low, high])

			// Refreshes leave it all off and send nothing more
			const sends = ac.acSends().length + ac.climateReactSends().length

			await run(ac, 15, 0)
			assert.equal(ac.sensibo.on, false)
			assert.equal(ac.sensibo.smartMode.enabled, false)
			assert.equal(ac.acSends().length + ac.climateReactSends().length, sends)
			assert.equal(await homeKitGet(ac.ac, 'ACActive'), 0)
		})
	}

	test('switched on again, the stored range applies', async () => {
		const ac = await offInAuto()

		// 21 °C is inside 20-26: switched on, nothing starts
		await homeKitSet(ac.ac, 'HeatingThresholdTemperature', 20)
		await settle()
		await homeKitSet(ac.ac, 'ACActive', 1)
		await flushCommands()
		await run(ac, 3, 0)

		assert.equal(ac.auto.state.active, true)
		assert.equal(ac.sensibo.on, false, JSON.stringify(ac.acSends()))
		assert.equal(ac.sensibo.smartMode.enabled, true)
		assert.equal(ac.sensibo.smartMode.lowTemperatureThreshold, 20)
	})

	test('manual HEAT off: a target write still switches it on (upstream behavior, kept)', async () => {
		const ac = autoAc({}, {
			on: false,
			mode: 'heat',
			room: 21
		})

		await pressMode(ac.ac, TargetHeaterCoolerState.HEAT)
		await flushCommands()
		await homeKitSet(ac.ac, 'ACActive', 0)
		await flushCommands()
		assert.equal(ac.ac.state.active, false)

		await homeKitSet(ac.ac, 'HeatingThresholdTemperature', 23)
		await flushCommands()

		assert.equal(ac.ac.state.active, true)
		assert.equal(ac.sensibo.on, true)
		assert.equal(ac.sensibo.mode, 'heat')
	})
})

describe('AUTO wiring: sharedOutdoorUnit across two pods', () => {
	/**
	 * A second AC in AUTO's platform, observed running `mode` as Sensibo reports it, since a minute ago
	 * @param   {Object}  ac    from autoAc
	 * @param   {string}  mode  Sensibo's mode, lower case
	 * @returns {AirConditioner}
	 */
	function neighborRunning(ac, mode) {
		const raw = {
			...acDevice({
				on: true,
				mode
			}),
			id: 'pod2',
			room: { name: 'Master Bedroom' },
			lastStateChange: { time: new Date(Date.now() - MINUTE).toISOString() }
		}
		const neighbor = new AirConditioner(raw, ac.platform)

		ac.platform.activeAccessories.push(neighbor)
		neighbor.autoClimateReact.observe(raw)

		return neighbor
	}

	/**
	 * The Climate React writes that would start `mode` by themselves: enabled with that mode's on state
	 * @param   {Object[]}  sends
	 * @param   {string}    mode  lower case
	 * @returns {Object[]}
	 */
	function startingSetups(sends, mode) {
		return sends.filter(send => {
			return send.enabled && [send.lowTemperatureState, send.highTemperatureState].some(state => {
				return state?.on && state.mode === mode
			})
		})
	}

	test('live 9 Dec: past the top while another pod heats, no COOL start and no Climate React setup that starts COOL', async () => {
		const ac = autoAc({ sharedOutdoorUnit: true }, {
			on: false,
			mode: 'heat',
			room: 22
		})

		setRange(ac.auto, 23, 24)
		await pressMode(ac.ac, TargetHeaterCoolerState.AUTO)
		await ac.refresh()
		assert.equal(ac.sensibo.on, true, 'heats below the range')

		// Heated to the top and stopped, then the room rests inside the range past the switch delay
		ac.sensibo.room = 24
		mock.timers.tick(1.5 * MINUTE)
		await ac.refresh()
		assert.equal(ac.sensibo.on, false)
		ac.sensibo.room = 23.8
		await run(ac, 18, 0)
		assert.equal(ac.auto.memory.direction, 'HEAT')

		neighborRunning(ac, 'heat')

		const acBefore = ac.acSends().length
		const climateReactBefore = ac.climateReactSends().length

		ac.sensibo.room = 24.8
		mock.timers.tick(1.5 * MINUTE)
		await ac.refresh()
		await run(ac, 6, 0)

		assert.deepEqual(ac.acSends().slice(acBefore).filter(send => {
			return send.on
		}), [])
		assert.deepEqual(startingSetups(ac.climateReactSends().slice(climateReactBefore), 'cool'), [])
		assert.equal(ac.auto.memory.direction, 'HEAT', 'the side is not switched to the blocked mode')
	})

	test('a COOL side held while another pod heats is written stop-only, and the full setup and the start follow once it stops', async () => {
		const ac = autoAc({ sharedOutdoorUnit: true }, {
			on: false,
			mode: 'cool',
			room: 25
		})

		setRange(ac.auto, 23, 24)
		await pressMode(ac.ac, TargetHeaterCoolerState.AUTO)
		await ac.refresh()
		assert.equal(ac.sensibo.on, true, 'cools above the range')

		// Cooled to the bottom and stopped: the COOL side is held, enabled
		ac.sensibo.room = 22.8
		mock.timers.tick(1.5 * MINUTE)
		await ac.refresh()
		assert.equal(ac.sensibo.on, false)
		assert.equal(ac.auto.memory.direction, 'COOL')

		const neighbor = neighborRunning(ac, 'heat')
		const before = ac.climateReactSends().length

		ac.sensibo.room = 23.5
		mock.timers.tick(1.5 * MINUTE)
		await ac.refresh()

		const held = ac.climateReactSends().slice(before)

		assert.equal(held.length, 1, JSON.stringify(held))
		assert.equal(held[0].enabled, true)
		assert.equal(held[0].highTemperatureState, null, 'no start side')
		assert.equal(held[0].lowTemperatureState.on, false)
		assert.equal(held[0].lowTemperatureState.mode, 'cool')

		// Past the top: still no start, and nothing written that could start COOL
		ac.sensibo.room = 24.8
		await run(ac, 6, 0)
		assert.equal(ac.sensibo.on, false)
		assert.deepEqual(startingSetups(ac.climateReactSends().slice(before), 'cool'), [])

		// The other pod stops: the full COOL setup, then the start
		neighbor.autoClimateReact.observe({
			...acDevice({
				on: false,
				mode: 'heat'
			}),
			id: 'pod2'
		})
		await run(ac, 3, 0)
		assert.equal(startingSetups(ac.climateReactSends().slice(before), 'cool').length, 1)
		assert.equal(ac.sensibo.on, true)
		assert.equal(ac.sensibo.mode, 'cool')
	})

	test('manual COOL picked while another pod heats: no AC start, Climate React without its start side, one log line; the start follows the release', async () => {
		const ac = autoAc({ sharedOutdoorUnit: true }, {
			on: false,
			mode: 'cool',
			room: 26
		})
		const logged = []

		ac.platform.log.info = message => {
			logged.push(message)
		}
		await ac.refresh()

		const neighbor = neighborRunning(ac, 'heat')

		await pressMode(ac.ac, TargetHeaterCoolerState.COOL)
		await flushCommands()
		await ac.auto.queue
		await settle()

		const held = ac.climateReactSends().at(-1)

		assert.deepEqual(ac.acSends().filter(send => {
			return send.on
		}), [])
		assert.equal(ac.sensibo.on, false)
		assert.equal(ac.sensibo.mode, 'cool', 'the off carries the chosen mode, so HomeKit keeps showing it')
		assert.equal(held.enabled, true)
		assert.equal(held.highTemperatureState, null, 'no start side')
		assert.equal(held.lowTemperatureState.on, false)
		assert.equal(held.lowTemperatureState.mode, 'cool')
		assert.equal(ac.ac.HeaterCoolerService.getCharacteristic(TargetHeaterCoolerState).value, TargetHeaterCoolerState.COOL)

		// Refreshes while held: no start, no second log line, and Climate React is not sent its start side again
		await run(ac, 6, 0)
		assert.deepEqual(ac.acSends().filter(send => {
			return send.on
		}), [])
		assert.deepEqual(startingSetups(ac.climateReactSends(), 'cool'), [])
		assert.deepEqual(logged.filter(message => {
			return message.includes('held')
		}), ['Study AC - Auto: COOL held, Master Bedroom AC is heating on the shared outdoor unit'])

		// A target change and a repeat of a Climate React action while held go out as off too
		await homeKitSet(ac.ac, 'CoolingThresholdTemperature', 23)
		await flushCommands()
		ac.ac.state._ = {
			active: true,
			mode: 'COOL'
		}
		await settle()
		assert.deepEqual(ac.acSends().filter(send => {
			return send.on
		}), [])
		assert.equal(ac.climateReactSends().at(-1).highTemperatureState, null)
		assert.equal(ac.climateReactSends().at(-1).lowTemperatureThreshold, 22)

		// The other pod stops: Climate React gets its start side back, then the AC starts (the room is above the stop line)
		neighbor.autoClimateReact.observe({
			...acDevice({
				on: false,
				mode: 'heat'
			}),
			id: 'pod2',
			room: { name: 'Master Bedroom' }
		})
		mock.timers.tick(1.5 * MINUTE)
		await ac.refresh()
		await ac.auto.queue
		await settle()

		assert.equal(startingSetups(ac.climateReactSends(), 'cool').length, 1)
		assert.equal(ac.sensibo.on, true)
		assert.equal(ac.sensibo.mode, 'cool')
		assert.ok(logged.includes('Study AC - Auto: COOL no longer held'))
	})

	test('manual HEAT running is never stopped by a later COOL elsewhere, and COOL picked next to a cooling pod is not held', async () => {
		const ac = autoAc({ sharedOutdoorUnit: true }, {
			on: true,
			mode: 'heat',
			room: 20
		})

		await pressMode(ac.ac, TargetHeaterCoolerState.HEAT)
		await flushCommands()
		await ac.refresh()
		neighborRunning(ac, 'cool')
		await run(ac, 3, 0)
		assert.equal(ac.sensibo.on, true)
		assert.equal(ac.auto.memory.manualHold, null)

		// Switched to COOL by the user while the other pod cools: COOL is not held (same mode)
		await pressMode(ac.ac, TargetHeaterCoolerState.COOL)
		await flushCommands()
		assert.equal(ac.auto.memory.manualHold, null)
	})

	test('a COOL run Climate React started after the other pod\'s HEAT run is turned off, held stop-only, and started again once that pod stops', async () => {
		const ac = autoAc({ sharedOutdoorUnit: true }, {
			on: false,
			mode: 'cool',
			room: 23.5
		})

		setRange(ac.auto, 23, 24)
		await pressMode(ac.ac, TargetHeaterCoolerState.AUTO)
		await ac.refresh()
		await run(ac, 18, 0)

		// The other pod heats since before the refresh; Climate React started this one cooling just now
		const neighbor = neighborRunning(ac, 'heat')

		ac.sensibo.room = 24.8
		ac.sensibo.on = true
		ac.sensibo.mode = 'cool'
		ac.sensibo.changed = Date.now()
		mock.timers.tick(1.5 * MINUTE)
		await ac.refresh()
		await ac.auto.queue
		await settle()

		assert.equal(ac.sensibo.on, false, 'the later run is turned off')
		assert.equal(ac.climateReactSends().at(-1).highTemperatureState, null, 'its side held stop-only')

		neighbor.autoClimateReact.observe({
			...acDevice({
				on: false,
				mode: 'heat'
			}),
			id: 'pod2',
			room: { name: 'Master Bedroom' }
		})
		await run(ac, 3, 0)
		assert.equal(ac.sensibo.on, true)
		assert.equal(ac.sensibo.mode, 'cool')
	})
})
