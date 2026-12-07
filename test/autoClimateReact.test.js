import {
	afterEach, beforeEach, describe, mock, test
} from 'node:test'
import assert from 'node:assert/strict'
import * as hap from 'hap-nodejs'
import AirConditioner from '../homekit/AirConditioner.js'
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

	test('AUTO shows the target on both handles', async () => {
		const { ac } = makeAirConditioner({ climateReactAsAuto: true }, {})
		const auto = ac.autoClimateReact
		const service = ac.HeaterCoolerService

		await pressMode(ac, TargetHeaterCoolerState.AUTO)
		await settle()
		auto.setTarget(24)
		ac.updateHeaterCoolerTarget()

		assert.deepEqual([service.getCharacteristic(HeatingThresholdTemperature).value, service.getCharacteristic(CoolingThresholdTemperature).value], [24, 24])
	})

	test('with climateReactAutoWindow, AUTO shows a 2-degree window and a moved handle slides it', async () => {
		const { ac } = makeAirConditioner({
			climateReactAsAuto: true,
			climateReactAutoWindow: true
		}, {})
		const auto = ac.autoClimateReact
		const service = ac.HeaterCoolerService
		const heat = service.getCharacteristic(HeatingThresholdTemperature)
		const cool = service.getCharacteristic(CoolingThresholdTemperature)

		await pressMode(ac, TargetHeaterCoolerState.AUTO)
		await settle()
		auto.setTarget(24)
		ac.updateHeaterCoolerTarget()
		assert.deepEqual([heat.value, cool.value], [23, 25])

		// the cool-to handle dragged to 27; Home sends the unchanged heat-to along with it
		heat.setValue(23)
		cool.setValue(27)
		await settle()

		assert.equal(auto.state.target, 26)
		assert.deepEqual([heat.value, cool.value], [25, 27])
	})

	test('with climateReactAutoWindow, the window stays inside the supported ranges', () => {
		const { ac } = makeAirConditioner({
			climateReactAsAuto: true,
			climateReactAutoWindow: true
		}, {})
		const auto = ac.autoClimateReact

		auto.setTarget(16)
		assert.deepEqual([auto.heatTo, auto.state.target, auto.coolTo], [16, 17, 18])
		auto.setTarget(31)
		assert.deepEqual([auto.heatTo, auto.state.target, auto.coolTo], [28, 29, 30])
	})

	test('an AUTO target outside the supported ranges is clamped', () => {
		const { ac } = makeAirConditioner({ climateReactAsAuto: true }, {})
		const auto = ac.autoClimateReact

		auto.setTarget(10)
		assert.equal(auto.state.target, 16)
		auto.setTarget(31)
		assert.equal(auto.state.target, 30)
	})

	test('the AUTO target stays inside both modes', () => {
		const { ac } = makeAirConditioner({
			climateReactAsAuto: true,
			temperatureRanges: {
				COOL: parseRangeList(['[18,32]'], 'x'),
				HEAT: parseRangeList(['[10,30]'], 'x')
			}
		}, {})
		const auto = ac.autoClimateReact

		auto.setTarget(17)
		assert.equal(auto.state.target, 18)
		auto.setTarget(31)
		assert.equal(auto.state.target, 30)
	})

	test('a Fahrenheit AUTO target lands on a whole Fahrenheit degree', () => {
		const { ac } = makeAirConditioner({ climateReactAsAuto: true }, {
			temperatureUnit: 'F',
			targetTemperature: 75
		}, { temperatureUnit: 'F' })
		const auto = ac.autoClimateReact

		auto.setTarget(22.2)
		const fahrenheit = auto.state.target * 1.8 + 32

		assert.ok(Math.abs(fahrenheit - Math.round(fahrenheit)) < 1e-9)
	})

	test('a stored AUTO target outside the configured ranges is clamped on start', () => {
		const { ac } = makeAirConditioner({
			climateReactAsAuto: true,
			temperatureRanges: { HEAT: parseRangeList(['[20,30]'], 'x') }
		}, { targetTemperature: 18 })

		assert.equal(ac.autoClimateReact.state.target, 20)
	})

	test('setpoints saved by an older version become the window middle', () => {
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
		const state = ac.autoClimateReact.state

		assert.deepEqual([state.active, state.auto, state.direction, state.target], [true, true, 'COOL', 24])
		assert.equal(state.coolTo, undefined)
		assert.equal(state.heatTo, undefined)
	})

	test('Home writing both handles: the moved one sets the target, both show it', async () => {
		const { ac } = autoAc(1, {})
		const service = ac.HeaterCoolerService

		await pressMode(ac, TargetHeaterCoolerState.AUTO)
		await settle()
		ac.autoClimateReact.setTarget(22)
		ac.updateHeaterCoolerTarget()
		// the cool-to handle dragged from 22 to 25; Home sends the unchanged heat-to along with it
		service.getCharacteristic(HeatingThresholdTemperature).setValue(22)
		service.getCharacteristic(CoolingThresholdTemperature).setValue(25)
		await settle()

		assert.equal(ac.autoClimateReact.state.target, 25)
		assert.equal(service.getCharacteristic(HeatingThresholdTemperature).value, 25)
		assert.equal(service.getCharacteristic(CoolingThresholdTemperature).value, 25)
	})

	test('a second write during one drag still notifies Home of both handles', async () => {
		const { ac } = autoAc(1, {})
		const service = ac.HeaterCoolerService
		const heat = service.getCharacteristic(HeatingThresholdTemperature)
		const cool = service.getCharacteristic(CoolingThresholdTemperature)

		await pressMode(ac, TargetHeaterCoolerState.AUTO)
		await settle()
		ac.autoClimateReact.setTarget(22)
		ac.updateHeaterCoolerTarget()
		// Home writes 16-20, the plugin answers 18-18, then Home writes cool-to 20 again, which HAP already holds
		heat.setValue(16)
		cool.setValue(20)
		await settle()

		const notified = []

		cool.on('change', change => {
			notified.push([change.reason, change.newValue])
		})
		heat.setValue(18)
		cool.setValue(20)
		await settle()

		assert.deepEqual([heat.value, cool.value], [20, 20])
		assert.ok(notified.some(([reason, value]) => {
			return reason === 'event' && value === 20
		}), JSON.stringify(notified))
	})

	test('both handles moving together set the target to their middle', async () => {
		const { ac } = autoAc(1, {})
		const service = ac.HeaterCoolerService

		await pressMode(ac, TargetHeaterCoolerState.AUTO)
		await settle()
		ac.autoClimateReact.setTarget(22)
		ac.updateHeaterCoolerTarget()
		service.getCharacteristic(HeatingThresholdTemperature).setValue(24)
		service.getCharacteristic(CoolingThresholdTemperature).setValue(26)
		await settle()

		assert.equal(ac.autoClimateReact.state.target, 25)
		assert.equal(service.getCharacteristic(HeatingThresholdTemperature).value, 25)
		assert.equal(service.getCharacteristic(CoolingThresholdTemperature).value, 25)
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
	/** One refresh with the room at the target: AUTO, undecided, wants the AC off and sends it */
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
		first.ac.autoClimateReact.setTarget(21)
		await settle()

		assert.equal(saved.state.autoClimateReact.pod1.direction, 'HEAT')

		// a restart reads the cached state back from storage (SensiboACPlatform.js getItem('state'))
		const second = makeAirConditioner({
			climateReactAsAuto: true,
			cachedState: saved.state
		}, {})
		const state = second.ac.autoClimateReact.state

		assert.deepEqual([state.active, state.auto, state.direction, state.manualMode, state.target], [true, false, 'HEAT', 'HEAT', 21])
	})
})

test('the history gets a repeated wait, memory, group or gap event once, and again after it was gone; other events every time', () => {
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
		type: 'phase',
		from: 'REST',
		to: 'ARMED',
		reason: 'estimate'
	}

	auto.logEvents([wait('A'), phase])
	auto.logEvents([wait('A'), phase])
	auto.logEvents([wait('B'), {
		type: 'gap',
		reason: 'G'
	}])
	auto.logEvents([{
		type: 'gap',
		reason: 'G'
	}])
	auto.logEvents([wait('B')])

	assert.deepEqual(recorded, ['pod1 wait A', 'pod1 phase estimate', 'pod1 phase estimate', 'pod1 wait B', 'pod1 gap G', 'pod1 wait B'])
})
