import {
	afterEach, beforeEach, describe, mock, test
} from 'node:test'
import assert from 'node:assert/strict'
import * as hap from 'hap-nodejs'
import AutoClimateReact from '../homekit/AutoClimateReact.js'
import {
	autoFanLevel, autoSwingPosition, fastFanLevel, gateSwingFields, homeKitSwing, parseFanSwing, quietFanLevel, resolveFanSwing
} from '../sensibo/fanSwing.js'
import {
	acDevice, callsTo, homeKitSet, makeAirConditioner, pressMode, settle
} from './helpers.js'

const { TargetHeaterCoolerState } = hap.Characteristic
const MINUTE = 60 * 1000
const NOW = Date.parse('2026-12-05T08:00:00Z')
const ALL_VERTICAL = ['stopped', 'fixedTop', 'fixedMiddleTop', 'fixedMiddle', 'fixedMiddleBottom', 'fixedBottom', 'rangeFull']
const temperatures = {
	C: {
		isNative: true,
		values: [16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30]
	}
}

/**
 * Sensibo's remote capabilities with every fixed vertical position in COOL and HEAT
 * @returns {Object}
 */
function fixedPositionsCapabilities() {
	const mode = {
		temperatures,
		fanLevels: ['quiet', 'low', 'medium', 'high', 'strong', 'auto'],
		swing: ALL_VERTICAL,
		horizontalSwing: ['stopped', 'fixedLeft', 'rangeFull'],
		light: ['on', 'off']
	}

	return {
		modes: {
			cool: mode,
			heat: mode,
			fan: {
				fanLevels: ['low', 'medium', 'high'],
				swing: ALL_VERTICAL
			}
		}
	}
}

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
 * An AC in Climate React as auto with a fake Sensibo that stores every field the plugin writes (fan and swing too), so a
 * refresh reports back exactly what was sent
 * @param   {Object}  settings  {global, device}: the config's fan and swing settings, global and for this AC
 * @param   {Object}  initial   {on, mode, room}
 * @param   {Object}  [config]  other platform settings
 * @returns {Object}
 */
function fanSwingAc(settings, initial, config) {
	const sensibo = {
		acState: {
			on: initial.on,
			mode: initial.mode,
			targetTemperature: 24,
			temperatureUnit: 'C',
			fanLevel: 'medium',
			swing: 'stopped',
			horizontalSwing: 'stopped',
			light: 'on'
		},
		smartMode: { enabled: false },
		changed: NOW - 60 * MINUTE,
		room: initial.room
	}
	const made = makeAirConditioner({
		climateReactAsAuto: true,
		fanSwing: parseFanSwing(settings.global ?? {}, 'global', false),
		deviceFanSwing: settings.device
			? [{
					room: 'pod1',
					settings: parseFanSwing(settings.device, 'pod1', true)
				}]
			: [],
		...config
	}, sensibo.acState, { remoteCapabilities: fixedPositionsCapabilities() })
	const api = made.platform.sensiboApi

	made.platform.activeAccessories = [made.ac]
	api.setDeviceACState = async (id, acState) => {
		made.calls.push(['setDeviceACState', id, acState])

		if (sensibo.acState.on !== acState.on || sensibo.acState.mode !== acState.mode) {
			sensibo.changed = Date.now()
		}

		// Sensibo keeps what a command leaves out
		sensibo.acState = {
			...sensibo.acState,
			...acState
		}
	}
	api.setDeviceClimateReactState = async (id, smartMode) => {
		made.calls.push(['setDeviceClimateReactState', id, smartMode])
		sensibo.smartMode = smartMode
	}

	const device = () => {
		return acDevice(sensibo.acState, {
			remoteCapabilities: fixedPositionsCapabilities(),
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
		device,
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
 * Refreshes every 90 s for `minutes`, the room steady
 * @param {Object} ac
 * @param {number} minutes
 */
async function run(ac, minutes) {
	for (let minute = 0; minute < minutes; minute += 1.5) {
		mock.timers.tick(1.5 * MINUTE)
		await ac.refresh()
	}
}

/**
 * Enters AUTO with the range [target, target + 2], and refreshes once
 * @param {Object} ac
 * @param {number} target
 */
async function enterAuto(ac, target) {
	ac.auto.setHandle('heatTo', target)
	ac.auto.setHandle('coolTo', target + 2)
	await pressMode(ac.ac, TargetHeaterCoolerState.AUTO)
	await ac.refresh()
}

/**
 * @param   {Object[]}  sends  AC states and Climate React setups as sent
 * @returns {Object[]}         every AC state and Climate React state in them
 */
function statesIn(sends) {
	return sends.flatMap(sent => {
		return [sent, sent.lowTemperatureState, sent.highTemperatureState].filter(Boolean)
	}).filter(state => {
		return 'mode' in state || 'on' in state
	})
}

describe('fan and swing settings', () => {
	test('parsed globally and per AC; unset ones are left out', () => {
		assert.deepEqual(parseFanSwing({}, 'global', false), {})
		assert.deepEqual(parseFanSwing({
			autoFanSpeed: 'fast',
			autoSwing: true
		}, 'global', false), {
			autoFanSpeed: 'fast',
			autoSwing: true
		})
		assert.deepEqual(parseFanSwing({
			room: 'Living Room',
			autoFanSpeed: 'quiet',
			verticalSwing: false,
			horizontalSwing: ['stopped', 'rangeFull']
		}, 'Living Room', true), {
			autoFanSpeed: 'quiet',
			verticalSwing: false,
			horizontalSwing: ['stopped', 'rangeFull']
		})
	})

	test('a bad value is a config error naming the AC', () => {
		assert.throws(() => {
			return parseFanSwing({ autoFanSpeed: 'turbo' }, 'Study', true)
		}, /Study: autoFanSpeed must be "manual", "quiet" or "fast", got "turbo"/)
		assert.throws(() => {
			return parseFanSwing({ autoSwing: 'yes' }, 'global', false)
		}, /global: autoSwing must be true or false/)
		assert.throws(() => {
			return parseFanSwing({ verticalSwing: true }, 'Study', true)
		}, /Study: verticalSwing must be false \(no such louver\) or a list of positions, got true/)
		assert.throws(() => {
			return parseFanSwing({ verticalSwing: [] }, 'Study', true)
		}, /Study: verticalSwing must be false/)
		assert.throws(() => {
			return parseFanSwing({ verticalSwing: ['fixedTop', 'fixedDown'] }, 'Study', true)
		}, /Study: verticalSwing has unknown positions "fixedDown"/)
		assert.throws(() => {
			return parseFanSwing({ horizontalSwing: ['fixedTop'] }, 'Study', true)
		}, /Study: horizontalSwing has unknown positions "fixedTop"/)
		assert.throws(() => {
			return parseFanSwing({ verticalSwing: false }, 'global', false)
		}, /global: verticalSwing is set per AC, in devices/)
	})

	test('an AC\'s entry wins over the global settings, a device ID over a room name; positions default to Sensibo\'s', () => {
		const device = acDevice({}, { remoteCapabilities: fixedPositionsCapabilities() })
		const platform = {
			fanSwing: {
				autoFanSpeed: 'fast',
				autoSwing: true
			},
			deviceFanSwing: [{
				room: 'Study',
				settings: {
					autoFanSpeed: 'manual',
					verticalSwing: ['fixedBottom']
				}
			}, {
				room: 'pod1',
				settings: {
					autoFanSpeed: 'quiet',
					horizontalSwing: false
				}
			}]
		}
		const resolved = resolveFanSwing(platform, device)

		assert.equal(resolved.autoFanSpeed, 'quiet')
		assert.equal(resolved.autoSwing, true)
		assert.deepEqual(resolved.positions.HEAT.vertical, ALL_VERTICAL)
		assert.equal(resolved.positions.HEAT.horizontal, false)
		assert.deepEqual(resolveFanSwing({}, device).configured, {
			vertical: null,
			horizontal: null
		})
		assert.equal(resolveFanSwing({}, device).autoFanSpeed, 'manual')
		assert.equal(resolveFanSwing({}, device).autoSwing, false)
		assert.deepEqual(resolveFanSwing({ deviceFanSwing: [platform.deviceFanSwing[0]] }, device).positions.COOL.vertical, ['fixedBottom'])
	})

	test('the nearest listed position on the same side, else none', () => {
		assert.equal(autoSwingPosition('HEAT', ALL_VERTICAL), 'fixedBottom')
		assert.equal(autoSwingPosition('COOL', ALL_VERTICAL), 'fixedTop')
		assert.equal(autoSwingPosition('HEAT', ['fixedTop', 'fixedMiddleBottom', 'fixedMiddle']), 'fixedMiddleBottom')
		assert.equal(autoSwingPosition('COOL', ['fixedBottom', 'fixedMiddleTop']), 'fixedMiddleTop')
		assert.equal(autoSwingPosition('HEAT', ['fixedTop', 'fixedMiddle']), 'fixedMiddle')
		assert.equal(autoSwingPosition('COOL', ['fixedBottom', 'rangeFull', 'stopped']), null)
		assert.equal(autoSwingPosition('HEAT', false), null)
	})

	test('the fast fan is high, else the highest level that is not auto', () => {
		assert.equal(fastFanLevel(['low', 'medium', 'high', 'strong', 'auto']), 'high')
		assert.equal(fastFanLevel(['low', 'medium', 'auto']), 'medium')
		assert.equal(fastFanLevel(['auto']), null)
	})

	test('the quiet fan is low, else the lowest level that is not auto', () => {
		assert.equal(quietFanLevel(['quiet', 'low', 'medium', 'high', 'auto']), 'low')
		assert.equal(quietFanLevel(['auto', 'medium', 'high']), 'medium')
		assert.equal(quietFanLevel(['auto']), null)
		assert.equal(quietFanLevel(undefined), null)
	})

	test('AUTO\'s fan level: none with manual, low with quiet, high with fast only past 2 °C from the target', () => {
		const levels = ['low', 'medium', 'high', 'auto']

		assert.equal(autoFanLevel('manual', levels, 18, 25), null)
		assert.equal(autoFanLevel('quiet', levels, 18, 25), 'low')
		assert.equal(autoFanLevel('fast', levels, 22.9, 25), 'high')
		assert.equal(autoFanLevel('fast', levels, 27.1, 25), 'high')
		assert.equal(autoFanLevel('fast', levels, 23, 25), 'low')
		assert.equal(autoFanLevel('fast', levels, NaN, 25), 'low')
		assert.equal(autoFanLevel('quiet', undefined, 18, 25), null)
	})

	test('the gate drops a field for a missing louver and a position not listed; 3D swing needs the horizontal louver', () => {
		const device = {
			fanSwing: {
				positions: {
					COOL: {
						vertical: ['stopped', 'fixedTop', 'horizontal', 'both'],
						horizontal: false
					},
					HEAT: {
						vertical: false,
						horizontal: ['stopped', 'rangeFull']
					}
				}
			}
		}

		assert.deepEqual(gateSwingFields(device, 'cool', {
			swing: 'fixedTop',
			horizontalSwing: 'rangeFull'
		}), { swing: 'fixedTop' })
		assert.deepEqual(gateSwingFields(device, 'COOL', { swing: 'rangeFull' }), {})
		assert.deepEqual(gateSwingFields(device, 'cool', { swing: 'both' }), {})
		assert.deepEqual(gateSwingFields(device, 'heat', {
			swing: 'stopped',
			horizontalSwing: 'rangeFull'
		}), { horizontalSwing: 'rangeFull' })
		assert.deepEqual(gateSwingFields(device, 'heat', { horizontalSwing: 'fixedLeft' }), {})
		// An AC without the settings (or a mode Sensibo does not list) is left as it is
		assert.deepEqual(gateSwingFields({}, 'cool', { swing: 'rangeFull' }), { swing: 'rangeFull' })
		assert.deepEqual(gateSwingFields(device, 'fan', { swing: 'rangeFull' }), { swing: 'rangeFull' })
	})

	test('HomeKit shows a swing control unless the axis is false or its list lacks the full range', () => {
		assert.equal(homeKitSwing(undefined, 'vertical'), true)
		assert.equal(homeKitSwing({
			configured: {
				vertical: null,
				horizontal: false
			}
		}, 'horizontal'), false)
		assert.equal(homeKitSwing({
			configured: {
				vertical: ['fixedTop'],
				horizontal: null
			}
		}, 'vertical'), false)
		assert.equal(homeKitSwing({
			configured: {
				vertical: ['fixedTop', 'rangeFull'],
				horizontal: null
			}
		}, 'vertical'), true)
	})
})

describe('automatic fan and swing in AUTO', () => {
	test('fast and autoSwing: a cold room far from the target heats on high, louver down, in one Climate React and one AC write', async () => {
		const ac = fanSwingAc({
			global: {
				autoFanSpeed: 'fast',
				autoSwing: true
			}
		}, {
			on: false,
			mode: 'cool',
			room: 20
		})

		await enterAuto(ac, 25)

		const [acState] = ac.acSends()
		const [climateReact] = ac.climateReactSends()

		assert.equal(ac.acSends().length, 1)
		assert.equal(ac.climateReactSends().length, 1)
		assert.equal(acState.mode, 'heat')
		assert.equal(acState.fanLevel, 'high')
		assert.equal(acState.swing, 'fixedBottom')
		// Horizontal untouched: as Sensibo reports it
		assert.equal(acState.horizontalSwing, 'stopped')

		for (const state of [climateReact.lowTemperatureState, climateReact.highTemperatureState]) {
			assert.equal(state.fanLevel, 'high')
			assert.equal(state.swing, 'fixedBottom')
		}

		// Sensibo now reports high and fixedBottom: nothing is sent again, so no extra beeps
		await run(ac, 30)
		assert.equal(ac.acSends().length, 1, JSON.stringify(ac.acSends()))
		assert.equal(ac.climateReactSends().length, 1)
	})

	test('fast near the target is low; quiet is low even far from it', async () => {
		const near = fanSwingAc({ global: { autoFanSpeed: 'fast' } }, {
			on: false,
			mode: 'cool',
			room: 23.5
		})
		const quiet = fanSwingAc({ global: { autoFanSpeed: 'quiet' } }, {
			on: false,
			mode: 'cool',
			room: 20
		})

		await enterAuto(near, 25)
		await enterAuto(quiet, 25)

		for (const ac of [near, quiet]) {
			const sends = statesIn([...ac.acSends(), ...ac.climateReactSends()])

			assert.ok(ac.acSends().length === 1 && ac.climateReactSends().length === 1, JSON.stringify(sends))
			assert.ok(sends.every(state => {
				return state.fanLevel === 'low'
			}), JSON.stringify(sends))
			// autoSwing off: the louver as Sensibo reports it
			assert.ok(sends.every(state => {
				return state.swing === 'stopped'
			}), JSON.stringify(sends))
		}
	})

	test('manual keeps the user\'s fan level; a hot room cools with the louver up', async () => {
		const ac = fanSwingAc({ global: { autoSwing: true } }, {
			on: false,
			mode: 'heat',
			room: 28
		})

		await enterAuto(ac, 24)

		const sends = statesIn([...ac.acSends(), ...ac.climateReactSends()])

		assert.equal(ac.acSends()[0].mode, 'cool')
		assert.ok(sends.every(state => {
			return state.fanLevel === 'medium' && state.swing === 'fixedTop'
		}), JSON.stringify(sends))
	})

	test('a per-AC list without fixedBottom heats at the nearest listed position down', async () => {
		const ac = fanSwingAc({
			global: { autoSwing: true },
			device: { verticalSwing: ['stopped', 'fixedTop', 'fixedMiddleBottom', 'rangeFull'] }
		}, {
			on: false,
			mode: 'cool',
			room: 20
		})

		await enterAuto(ac, 25)
		assert.ok(statesIn([...ac.acSends(), ...ac.climateReactSends()]).every(state => {
			return state.swing === 'fixedMiddleBottom'
		}))
	})

	test('a per-AC list with no position down sends the louver as it is, and only listed positions', async () => {
		const ac = fanSwingAc({
			global: { autoSwing: true },
			device: { verticalSwing: ['fixedTop', 'rangeFull'] }
		}, {
			on: false,
			mode: 'cool',
			room: 20
		})

		await enterAuto(ac, 25)

		const sends = statesIn([...ac.acSends(), ...ac.climateReactSends()])

		assert.ok(sends.length >= 3)
		// Sensibo reports 'stopped', which this AC's list does not have: no swing field at all
		assert.ok(sends.every(state => {
			return !('swing' in state)
		}), JSON.stringify(sends))
	})

	test('the fan and swing are chosen once per run: the room moving does not change them, a new direction does', async () => {
		const ac = fanSwingAc({
			global: {
				autoFanSpeed: 'fast',
				autoSwing: true
			}
		}, {
			on: false,
			mode: 'cool',
			room: 20
		})

		await enterAuto(ac, 25)
		ac.sensibo.room = 24.5
		await run(ac, 6)
		assert.equal(ac.auto.state.fanSwing.HEAT.fanLevel, 'high')
		assert.equal(ac.climateReactSends().length, 1)

		// The other direction is a new run: cooling from 29.5 (2.5 above the range 25-27) starts high, louver up
		ac.auto.memory.direction = 'COOL'
		ac.auto.endFanSwingRuns()
		assert.equal(ac.auto.state.fanSwing.HEAT, undefined)
		ac.sensibo.room = 29.5
		ac.auto.observe(ac.device())
		assert.deepEqual(ac.auto.runFanSwing('COOL', 'ac'), {
			fanLevel: 'high',
			swing: 'fixedTop'
		})
	})

	test('a fan the user picks in AUTO wins, is saved, and lasts until AUTO is switched off and on', async () => {
		const ac = fanSwingAc({
			global: {
				autoFanSpeed: 'quiet',
				autoSwing: true
			}
		}, {
			on: false,
			mode: 'cool',
			room: 20
		})

		await enterAuto(ac, 25)
		assert.equal(ac.acSends()[0].fanLevel, 'low')

		const before = ac.acSends().length

		await homeKitSet(ac.ac, 'ACRotationSpeed', 100)
		await flushCommands()

		const userSend = ac.acSends().slice(before)

		assert.equal(userSend.length, 1, JSON.stringify(userSend))
		assert.equal(userSend[0].fanLevel, 'strong')
		// The swing stays AUTO's
		assert.equal(userSend[0].swing, 'fixedBottom')
		assert.deepEqual(ac.platform.cachedState.autoClimateReact.pod1.fanSwingOverride, { fan: true })

		mock.timers.tick(1.5 * MINUTE)
		await ac.refresh()

		const rewritten = ac.climateReactSends().at(-1)

		assert.equal(rewritten.lowTemperatureState.fanLevel, 'strong')
		assert.equal(rewritten.lowTemperatureState.swing, 'fixedBottom')
		await run(ac, 30)
		assert.equal(ac.climateReactSends().at(-1), rewritten)

		// AUTO off and on: AUTO's own choice again
		await homeKitSet(ac.ac, 'ACActive', 0)
		await flushCommands()
		await homeKitSet(ac.ac, 'ACActive', 1)
		await flushCommands()
		assert.deepEqual(ac.auto.state.fanSwingOverride, {})
		assert.deepEqual(ac.auto.runFanSwing('HEAT', 'ac'), {
			fanLevel: 'low',
			swing: 'fixedBottom'
		})
	})

	test('a swing the user picks in AUTO wins over autoSwing; the fan stays AUTO\'s', async () => {
		const ac = fanSwingAc({
			global: {
				autoFanSpeed: 'quiet',
				autoSwing: true
			}
		}, {
			on: false,
			mode: 'cool',
			room: 20
		})

		await enterAuto(ac, 25)

		const before = ac.acSends().length

		await homeKitSet(ac.ac, 'ACSwing', hap.Characteristic.SwingMode.SWING_ENABLED)
		await flushCommands()

		const [userSend] = ac.acSends().slice(before)

		assert.equal(userSend.swing, 'rangeFull')
		assert.equal(userSend.fanLevel, 'low')
		assert.deepEqual(ac.auto.state.fanSwingOverride, { swing: true })
	})

	test('a restart keeps the run\'s choice and the user\'s change: nothing is sent again', async () => {
		const ac = fanSwingAc({
			global: {
				autoFanSpeed: 'fast',
				autoSwing: true
			}
		}, {
			on: false,
			mode: 'cool',
			room: 20
		})

		await enterAuto(ac, 25)
		ac.auto.userChangedFanSwing('swing')

		const saved = structuredClone(ac.platform.cachedState.autoClimateReact.pod1)
		const restarted = new AutoClimateReact(ac.ac, {
			...ac.platform,
			cachedState: { autoClimateReact: { pod1: saved } }
		})

		assert.deepEqual(restarted.state.fanSwingOverride, { swing: true })
		assert.deepEqual(restarted.runFanSwing('HEAT', 'ac'), {
			fanLevel: 'high',
			swing: null
		})
	})
})

describe('an AC configured without louvers gets no swing field in any command', () => {
	const noLouvers = {
		verticalSwing: false,
		horizontalSwing: false
	}
	/**
	 * @param {Object[]} sends
	 */
	const assertNoSwing = sends => {
		const states = statesIn(sends)

		assert.ok(states.length > 0)
		assert.ok(states.every(state => {
			return !('swing' in state) && !('horizontalSwing' in state)
		}), JSON.stringify(states))
	}

	test('AUTO with autoSwing: Climate React and AC writes', async () => {
		const ac = fanSwingAc({
			global: {
				autoFanSpeed: 'quiet',
				autoSwing: true
			},
			device: noLouvers
		}, {
			on: false,
			mode: 'cool',
			room: 20
		})

		await enterAuto(ac, 25)
		ac.sensibo.room = 27.3
		await run(ac, 3)
		assert.ok(ac.acSends().length >= 2)
		assertNoSwing([...ac.acSends(), ...ac.climateReactSends()])
	})

	test('manual COOL and HEAT: the AC command and Climate React', async () => {
		const ac = fanSwingAc({ device: noLouvers }, {
			on: false,
			mode: 'cool',
			room: 27
		})

		await pressMode(ac.ac, TargetHeaterCoolerState.COOL)
		await flushCommands()
		await ac.auto.queue
		await pressMode(ac.ac, TargetHeaterCoolerState.HEAT)
		await flushCommands()
		await ac.auto.queue
		assert.ok(ac.acSends().length >= 2 && ac.climateReactSends().length >= 2)
		assertNoSwing([...ac.acSends(), ...ac.climateReactSends()])
	})

	test('without Climate React as auto, and from HomeKit\'s swing setters', async () => {
		const {
			ac, calls
		} = makeAirConditioner({
			enableClimateReactAutoSetup: true,
			deviceFanSwing: [{
				room: 'Study',
				settings: noLouvers
			}]
		}, { swing: 'rangeFull' })

		await homeKitSet(ac, 'ACSwing', hap.Characteristic.SwingMode.SWING_ENABLED)
		await homeKitSet(ac, 'HorizontalSwing', true)
		await pressMode(ac, TargetHeaterCoolerState.HEAT)
		await flushCommands()

		const sends = [...callsTo(calls, 'setDeviceACState'), ...callsTo(calls, 'setDeviceClimateReactState')].map(call => {
			return call[1]
		})

		assert.ok(callsTo(calls, 'setDeviceACState').length >= 1)
		assertNoSwing(sends)
	})

	test('HomeKit shows no swing controls for it', () => {
		const { ac } = makeAirConditioner({
			deviceFanSwing: [{
				room: 'pod1',
				settings: noLouvers
			}]
		}, {})
		const { ac: withLouvers } = makeAirConditioner({}, {})

		assert.equal(ac.HeaterCoolerService.testCharacteristic(hap.Characteristic.SwingMode), false)
		assert.equal(ac.HorizontalSwingSwitchService, undefined)
		assert.equal(withLouvers.HeaterCoolerService.testCharacteristic(hap.Characteristic.SwingMode), true)
		assert.ok(withLouvers.HorizontalSwingSwitchService)
	})
})

describe('the fan and swing log line says what was written', () => {
	/**
	 * Starts AUTO on a fan-and-swing AC with the room at `room` and the range 25-27, collecting the info lines
	 * @param   {number}  room
	 * @returns {Promise<{ac: Object, lines: string[]}>}
	 */
	async function autoWithLog(room) {
		const ac = fanSwingAc({
			global: {
				autoFanSpeed: 'quiet',
				autoSwing: true
			}
		}, {
			on: false,
			mode: 'cool',
			room
		})
		const lines = []

		ac.platform.log.info = message => {
			lines.push(String(message))
		}
		await enterAuto(ac, 25)

		return {
			ac,
			lines
		}
	}

	test('the room inside the range with the AC off: Climate React set for a side, no run', async () => {
		const {
			ac, lines
		} = await autoWithLog(26)
		const side = ac.auto.memory.direction

		assert.deepEqual(ac.acSends().filter(acState => {
			return acState.on
		}), [])
		assert.ok(lines.some(line => {
			return line.includes(`Auto: Climate React set for the ${side} side (fan low, swing `)
		}), JSON.stringify(lines))
		assert.ok(lines.every(line => {
			return !line.includes(' run with ')
		}), JSON.stringify(lines))
	})

	test('a cold room: Climate React set for the HEAT side, and the AC on in HEAT logged by the send', async () => {
		const {
			ac, lines
		} = await autoWithLog(20)

		assert.equal(ac.sensibo.acState.on, true)
		assert.ok(lines.some(line => {
			return line.includes('Auto: Climate React set for the HEAT side (fan low, swing ')
		}), JSON.stringify(lines))
		assert.ok(lines.some(line => {
			return line.includes('Auto: AC on in HEAT')
		}), JSON.stringify(lines))
	})
})
