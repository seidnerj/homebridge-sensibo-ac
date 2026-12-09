import {
	afterEach, beforeEach, describe, mock, test
} from 'node:test'
import assert from 'node:assert/strict'
import * as hap from 'hap-nodejs'
import AirConditioner from '../homekit/AirConditioner.js'
import AutoClimateReact from '../homekit/AutoClimateReact.js'
import { parseRangeList } from '../sensibo/temperatureRanges.js'
import {
	acDevice, fakePlatform, homeKitGet, homeKitSet, makeAirConditioner, pressMode, settle
} from './helpers.js'

const {
	Active, CoolingThresholdTemperature, CurrentHeaterCoolerState, HeatingThresholdTemperature, TargetHeaterCoolerState
} = hap.Characteristic
const NOW = Date.parse('2026-09-01T12:00:00Z')

beforeEach(() => {
	mock.timers.enable({
		apis: ['setTimeout', 'Date'],
		now: NOW
	})
})

afterEach(() => {
	mock.timers.reset()
})

/** Let StateHandler's 1s debounce send the command, then its 0.5s timer release setProcessing and update HomeKit */
async function flushCommands() {
	mock.timers.tick(1000)
	await settle()
	mock.timers.tick(500)
	await settle()
}

describe('climateReactAsAuto integration', () => {
	/** An AC in Climate React as auto */
	function autoAc(_perHour, acState, deviceOverrides) {
		return makeAirConditioner({ climateReactAsAuto: true }, acState, deviceOverrides)
	}

	test('AUTO is offered even though the AC\'s own auto mode is hidden', () => {
		const { ac } = makeAirConditioner({ climateReactAsAuto: true }, {})
		const validValues = ac.HeaterCoolerService.getCharacteristic(TargetHeaterCoolerState).props.validValues

		assert.deepEqual([...validValues].sort(), [TargetHeaterCoolerState.AUTO, TargetHeaterCoolerState.HEAT, TargetHeaterCoolerState.COOL].sort())
	})

	test('AUTO is not offered without both COOL and HEAT', () => {
		const { ac } = makeAirConditioner({
			climateReactAsAuto: true,
			modesToExclude: ['HEAT']
		}, {})

		assert.deepEqual(ac.HeaterCoolerService.getCharacteristic(TargetHeaterCoolerState).props.validValues, [TargetHeaterCoolerState.COOL])
	})

	test('AUTO shows its range on the two handles', async () => {
		const { ac } = makeAirConditioner({ climateReactAsAuto: true }, {})
		const auto = ac.autoClimateReact
		const service = ac.HeaterCoolerService

		await pressMode(ac, TargetHeaterCoolerState.AUTO)
		await settle()
		auto.setHandle('heatTo', 23)
		auto.setHandle('coolTo', 26)
		ac.updateHeaterCoolerTarget()

		assert.deepEqual([service.getCharacteristic(HeatingThresholdTemperature).value, service.getCharacteristic(CoolingThresholdTemperature).value], [23, 26])
	})

	test('a handle moved within 1 °C of the other pushes the other away', () => {
		const { ac } = makeAirConditioner({ climateReactAsAuto: true }, {})
		const auto = ac.autoClimateReact

		auto.setHandle('heatTo', 22)
		auto.setHandle('coolTo', 24)
		auto.setHandle('heatTo', 24)
		assert.deepEqual([auto.heatTo, auto.coolTo], [24, 25])
		auto.setHandle('coolTo', 23)
		assert.deepEqual([auto.heatTo, auto.coolTo], [22, 23])
	})

	test('the range stays inside the supported ranges, the pushed handle giving way at a bound', () => {
		const { ac } = makeAirConditioner({ climateReactAsAuto: true }, {})
		const auto = ac.autoClimateReact

		auto.setHandle('heatTo', 10)
		assert.equal(auto.heatTo, 16)
		auto.setHandle('coolTo', 16)
		assert.deepEqual([auto.heatTo, auto.coolTo], [16, 17])
		auto.setHandle('coolTo', 31)
		assert.equal(auto.coolTo, 30)
		auto.setHandle('heatTo', 30)
		assert.deepEqual([auto.heatTo, auto.coolTo], [29, 30])
	})

	test('heat-to stays inside HEAT\'s range and cool-to inside COOL\'s', () => {
		const { ac } = makeAirConditioner({
			climateReactAsAuto: true,
			temperatureRanges: {
				COOL: parseRangeList(['[18,32]'], 'x'),
				HEAT: parseRangeList(['[10,26]'], 'x')
			}
		}, {})
		const auto = ac.autoClimateReact

		auto.setHandle('coolTo', 17)
		assert.equal(auto.coolTo, 18)
		auto.setHandle('heatTo', 28)
		assert.equal(auto.heatTo, 26)
		assert.ok(auto.coolTo >= 27)
	})

	test('Fahrenheit: both handles land on whole Fahrenheit degrees, at least 2 °F apart', () => {
		const { ac } = makeAirConditioner({ climateReactAsAuto: true }, {
			temperatureUnit: 'F',
			targetTemperature: 75
		}, { temperatureUnit: 'F' })
		const auto = ac.autoClimateReact

		auto.setHandle('heatTo', 22.2)
		auto.setHandle('coolTo', 22.3)

		const heat = auto.heatTo * 1.8 + 32
		const cool = auto.coolTo * 1.8 + 32

		assert.ok(Math.abs(heat - Math.round(heat)) < 1e-6, String(heat))
		assert.ok(Math.abs(cool - Math.round(cool)) < 1e-6, String(cool))
		assert.ok(Math.round(heat) <= 72 && Math.round(cool) - Math.round(heat) === 2, `${heat} ${cool}`)
	})

	test('a stored range outside the configured ranges is clamped on start', () => {
		const { ac } = makeAirConditioner({
			climateReactAsAuto: true,
			temperatureRanges: { HEAT: parseRangeList(['[20,30]'], 'x') }
		}, { targetTemperature: 18 })

		assert.equal(ac.autoClimateReact.state.heatTo, 20)
		assert.ok(ac.autoClimateReact.state.coolTo >= 21)
	})

	test('with no range stored, alpha.34\'s single target is heat-to and cool-to sits 1 °C above it', () => {
		const { ac } = makeAirConditioner({
			climateReactAsAuto: true,
			cachedState: {
				devices: {},
				sensors: {},
				occupancy: {},
				airQuality: {},
				autoClimateReact: {
					pod1: {
						active: true,
						auto: true,
						direction: 'COOL',
						target: 24
					}
				}
			}
		}, {})
		const state = ac.autoClimateReact.state

		assert.deepEqual([state.active, state.auto, state.direction, state.heatTo, state.coolTo], [true, true, 'COOL', 24, 25])
		assert.equal(state.target, undefined)
	})

	test('setpoints saved before alpha.34 are kept as the range', () => {
		const { ac } = makeAirConditioner({
			climateReactAsAuto: true,
			cachedState: {
				devices: {},
				sensors: {},
				occupancy: {},
				airQuality: {},
				autoClimateReact: {
					pod1: {
						active: true,
						auto: true,
						direction: 'COOL',
						coolTo: 25,
						heatTo: 23
					}
				}
			}
		}, {})

		assert.deepEqual([ac.autoClimateReact.heatTo, ac.autoClimateReact.coolTo], [23, 25])
	})

	test('Home writing both handles: only the moved one changes, both show the range', async () => {
		const { ac } = autoAc(1, {})
		const service = ac.HeaterCoolerService

		await pressMode(ac, TargetHeaterCoolerState.AUTO)
		await settle()
		ac.autoClimateReact.setHandle('heatTo', 22)
		ac.autoClimateReact.setHandle('coolTo', 24)
		ac.updateHeaterCoolerTarget()
		// the cool-to handle dragged from 24 to 26; Home sends the unchanged heat-to along with it
		service.getCharacteristic(HeatingThresholdTemperature).setValue(22)
		service.getCharacteristic(CoolingThresholdTemperature).setValue(26)
		await settle()

		assert.deepEqual([ac.autoClimateReact.heatTo, ac.autoClimateReact.coolTo], [22, 26])
		assert.equal(service.getCharacteristic(HeatingThresholdTemperature).value, 22)
		assert.equal(service.getCharacteristic(CoolingThresholdTemperature).value, 26)
	})

	test('handles written closer than 1 °C from outside: the one not moved is pushed, and Home is notified of both', async () => {
		const { ac } = autoAc(1, {})
		const service = ac.HeaterCoolerService
		const heat = service.getCharacteristic(HeatingThresholdTemperature)
		const cool = service.getCharacteristic(CoolingThresholdTemperature)

		await pressMode(ac, TargetHeaterCoolerState.AUTO)
		await settle()
		ac.autoClimateReact.setHandle('heatTo', 22)
		ac.autoClimateReact.setHandle('coolTo', 24)
		ac.updateHeaterCoolerTarget()

		const notified = []

		cool.on('change', change => {
			notified.push([change.reason, change.newValue])
		})
		// heat-to moved onto cool-to
		heat.setValue(24)
		cool.setValue(24)
		await settle()

		assert.deepEqual([heat.value, cool.value], [24, 25])
		assert.ok(notified.some(([reason, value]) => {
			return reason === 'event' && value === 25
		}), JSON.stringify(notified))
	})

	test('both handles moving together: each is set, heat-to kept when they would meet', async () => {
		const { ac } = autoAc(1, {})
		const service = ac.HeaterCoolerService

		await pressMode(ac, TargetHeaterCoolerState.AUTO)
		await settle()
		ac.autoClimateReact.setHandle('heatTo', 22)
		ac.autoClimateReact.setHandle('coolTo', 24)
		ac.updateHeaterCoolerTarget()
		service.getCharacteristic(HeatingThresholdTemperature).setValue(25)
		service.getCharacteristic(CoolingThresholdTemperature).setValue(27)
		await settle()

		assert.deepEqual([ac.autoClimateReact.heatTo, ac.autoClimateReact.coolTo], [25, 27])
	})

	test('FAN and DRY take the AC out of Climate React', async () => {
		for (const [characteristic, mode] of [['FanActive', 'FAN'], ['DryActive', 'DRY']]) {
			const { ac } = makeAirConditioner({ climateReactAsAuto: true }, {})

			await pressMode(ac, TargetHeaterCoolerState.COOL)
			assert.equal(ac.state.smartMode.enabled, true)
			await homeKitSet(ac, characteristic, 1)

			assert.equal(ac.state.mode, mode)
			assert.equal(ac.autoClimateReact.state.active, false)
			assert.equal(ac.state.smartMode.enabled, false)
		}
	})
})

describe('climateReactAsAuto in v3', () => {
	beforeEach(() => {
		AutoClimateReact.podSpacingMilliseconds = 0
	})

	afterEach(() => {
		AutoClimateReact.podSpacingMilliseconds = 2000
	})

	/** One refresh with the room inside the range: AUTO wants the AC off and sends it */
	async function refreshAuto(ac) {
		const raw = acDevice({}, {
			measurements: {
				time: { time: new Date(Date.now()).toISOString() },
				temperature: 24,
				humidity: 50
			}
		})
		const { platform } = ac

		platform.refreshStateProcessing = true
		ac.autoClimateReact.observe(raw)
		await ac.autoClimateReact.onRefresh(raw, 1)
		await settle()
		platform.refreshStateProcessing = false
	}

	test('logs the HomeKit modes it advertises, by name', () => {
		const platform = fakePlatform({ climateReactAsAuto: true })
		const lines = []

		platform.log.info = line => {
			lines.push(line)
		}
		new AirConditioner(acDevice({}), platform)

		assert.ok(lines.some(line => {
			return /HomeKit modes: COOL, HEAT, AUTO$/.test(line)
		}), lines.join('\n'))
	})

	test('IDLE, with the HeaterCooler still on, while Climate React as auto holds the AC off', async () => {
		const { ac } = makeAirConditioner({ climateReactAsAuto: true }, {}, {
			measurements: {
				temperature: 24,
				humidity: 50
			}
		})

		await pressMode(ac, TargetHeaterCoolerState.AUTO)
		await refreshAuto(ac)

		assert.equal(ac.state.active, false)
		assert.equal(await homeKitGet(ac, 'CurrentHeaterCoolerState'), CurrentHeaterCoolerState.IDLE)
		assert.equal(await homeKitGet(ac, 'ACActive'), 1)
		assert.equal(ac.HeaterCoolerService.getCharacteristic(Active).value, 1)
		assert.equal(ac.HeaterCoolerService.getCharacteristic(CurrentHeaterCoolerState).value, CurrentHeaterCoolerState.IDLE)
	})

	test('horizontal swing does not start an AC that Climate React as auto holds off', async () => {
		const { ac } = makeAirConditioner({ climateReactAsAuto: true }, {}, {
			measurements: {
				temperature: 24,
				humidity: 50
			}
		})

		await pressMode(ac, TargetHeaterCoolerState.AUTO)
		await refreshAuto(ac)
		await homeKitSet(ac, 'HorizontalSwing', true)
		await flushCommands()

		assert.equal(ac.state.horizontalSwing, 'SWING_ENABLED')
		assert.equal(ac.state.active, false)
	})

	test('horizontal swing still switches a plain AC on, as before', async () => {
		const { ac } = makeAirConditioner({}, { on: false })

		await homeKitSet(ac, 'HorizontalSwing', true)

		assert.equal(ac.state.active, true)
	})

	test('the direction and setpoints are saved with the cached state and restored after a restart', async () => {
		const saved = {}
		const storage = {
			setItem: async (key, value) => {
				saved[key] = JSON.parse(JSON.stringify(value))
			}
		}
		const first = makeAirConditioner({
			climateReactAsAuto: true,
			storage
		}, {})

		await pressMode(first.ac, TargetHeaterCoolerState.HEAT)
		first.ac.autoClimateReact.setHandle('heatTo', 21)
		await settle()

		assert.equal(saved.state.autoClimateReact.pod1.direction, 'HEAT')

		// a restart reads the cached state back from storage (SensiboACPlatform.js getItem('state'))
		const second = makeAirConditioner({
			climateReactAsAuto: true,
			cachedState: saved.state
		}, {})
		const state = second.ac.autoClimateReact.state

		assert.deepEqual([state.active, state.auto, state.direction, state.manualMode, state.heatTo], [true, false, 'HEAT', 'HEAT', 21])
	})
})

test('the history gets a repeated wait or group event once, and again after it was gone; other events every time', () => {
	const {
		ac, platform
	} = makeAirConditioner({ climateReactAsAuto: true }, {})
	const recorded = []

	platform.historyRecorder = {
		recordAuto: (podId, event) => {
			recorded.push(`${podId} ${event.type} ${event.reason ?? ''}`)
		}
	}

	const auto = ac.autoClimateReact
	const wait = reason => {
		return {
			type: 'wait',
			reason
		}
	}
	const phase = {
		type: 'side',
		from: 'HEAT',
		to: 'COOL',
		reason: 'estimate'
	}

	auto.logEvents([wait('A'), phase])
	auto.logEvents([wait('A'), phase])
	auto.logEvents([wait('B'), {
		type: 'group',
		reason: 'G'
	}])
	auto.logEvents([{
		type: 'group',
		reason: 'G'
	}])
	auto.logEvents([wait('B')])

	assert.deepEqual(recorded, ['pod1 wait A', 'pod1 side estimate', 'pod1 side estimate', 'pod1 wait B', 'pod1 group G', 'pod1 wait B'])
})
