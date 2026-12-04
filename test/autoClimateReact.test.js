import {
	afterEach, beforeEach, describe, mock, test
} from 'node:test'
import assert from 'node:assert/strict'
import * as hap from 'hap-nodejs'
import {
	driftSlope, historicalDriftSlope, nextDirection
} from '../homekit/AutoClimateReact.js'
import AirConditioner from '../homekit/AirConditioner.js'
import { parseRangeList } from '../sensibo/temperatureRanges.js'
import {
	acDevice, callsTo, fakePlatform, homeKitGet, homeKitSet, makeAirConditioner, pressMode, settle
} from './helpers.js'

const {
	Active, CoolingThresholdTemperature, CurrentHeaterCoolerState, HeatingThresholdTemperature, TargetHeaterCoolerState
} = hap.Characteristic
const MINUTE = 60 * 1000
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

/**
 * One sample per 90s from `from` to `to` (epoch ms), temperature changing at `perHour` °C/h from `start`
 * @returns {{time: number, value: number}[]}
 */
function samples(from, to, start, perHour) {
	const result = []

	for (let time = from; time <= to; time += 90 * 1000) {
		result.push({
			time,
			value: start + (time - from) / (60 * MINUTE) * perHour
		})
	}

	return result
}

/**
 * An AC state change event as Sensibo's events API returns it
 * @param {number} time
 * @param {boolean} on
 */
function acEvent(time, on) {
	return {
		eventKind: 1000000,
		timestamp: new Date(time).toISOString(),
		details: {
			reason: 'UserAPI',
			resultingAcState: { on }
		}
	}
}

/** @param {{time: number, value: number}[]} list */
function asMeasurements(list) {
	return list.map(sample => {
		return {
			time: new Date(sample.time).toISOString(),
			value: sample.value
		}
	})
}

describe('nextDirection', () => {
	test('with no direction yet, the drift alone decides, beyond 0.4°C/h', () => {
		assert.equal(nextDirection(null, 24, 0.5, 22, 24), 'COOL')
		assert.equal(nextDirection(null, 24, -0.5, 22, 24), 'HEAT')
		assert.equal(nextDirection(null, 24, 0.3, 22, 24), null)
		assert.equal(nextDirection(null, 24, -0.4, 22, 24), null)
	})

	test('an unknown slope keeps the current direction', () => {
		assert.equal(nextDirection('COOL', 10, null, 22, 24), 'COOL')
	})

	test('with no direction and no drift, the room is judged by where it sits', () => {
		assert.equal(nextDirection(null, 22.4, null, 24, 26), 'HEAT')
		assert.equal(nextDirection(null, 22.4, 0.1, 24, 26), 'HEAT')
		assert.equal(nextDirection(null, 27, 0, 24, 26), 'COOL')
		assert.equal(nextDirection(null, 25, null, 24, 26), null)
	})

	test('the direction is sticky: COOL at 23 rising stays COOL', () => {
		assert.equal(nextDirection('COOL', 23, 1, 22, 24), 'COOL')
	})

	test('COOL flips to HEAT only when falling AND below heat-to', () => {
		assert.equal(nextDirection('COOL', 23, -1, 22, 24), 'COOL')
		assert.equal(nextDirection('COOL', 21, 0.1, 22, 24), 'COOL')
		assert.equal(nextDirection('COOL', 21, -1, 22, 24), 'HEAT')
	})

	test('HEAT flips to COOL only when rising AND above cool-to', () => {
		assert.equal(nextDirection('HEAT', 23, 1, 22, 24), 'HEAT')
		assert.equal(nextDirection('HEAT', 25, -1, 22, 24), 'HEAT')
		assert.equal(nextDirection('HEAT', 25, 1, 22, 24), 'COOL')
	})
})

describe('driftSlope', () => {
	test('measures the slope in °C per hour', () => {
		const off = NOW - 60 * MINUTE

		assert.ok(Math.abs(driftSlope(samples(off, NOW, 20, 2), off, NOW) - 2) < 1e-9)
	})

	test('needs 5 minutes of settling plus a full 30-minute window', () => {
		const list = samples(NOW - 40 * MINUTE, NOW, 20, 1)

		assert.equal(driftSlope(list, NOW - 34 * MINUTE, NOW), null)
		assert.notEqual(driftSlope(list, NOW - 36 * MINUTE, NOW), null)
	})

	test('only the trailing 30 minutes count', () => {
		const off = NOW - 60 * MINUTE
		const list = [...samples(off, NOW - 31 * MINUTE, 30, -10), ...samples(NOW - 30 * MINUTE, NOW, 20, 1)]

		assert.ok(Math.abs(driftSlope(list, off, NOW) - 1) < 1e-9)
	})

	test('fewer than 3 samples in the window gives null', () => {
		const off = NOW - 60 * MINUTE
		const two = [{
			time: NOW - 10 * MINUTE,
			value: 20
		}, {
			time: NOW,
			value: 21
		}]

		assert.equal(driftSlope(two, off, NOW), null)
	})
})

describe('historicalDriftSlope', () => {
	test('uses the ongoing AC-off period up to now', () => {
		const off = NOW - 60 * MINUTE
		const events = [acEvent(off - 60 * MINUTE, true), acEvent(off, false)]
		const slope = historicalDriftSlope(events, asMeasurements(samples(off - 60 * MINUTE, NOW, 20, 1.5)), NOW)

		assert.ok(Math.abs(slope - 1.5) < 1e-9)
	})

	test('falls back to an earlier, long enough off period when the latest is too short', () => {
		const events = [
			acEvent(NOW - 120 * MINUTE, false),
			acEvent(NOW - 70 * MINUTE, true),
			acEvent(NOW - 10 * MINUTE, false)
		]
		const list = [...samples(NOW - 120 * MINUTE, NOW - 70 * MINUTE, 25, -2), ...samples(NOW - 69 * MINUTE, NOW, 20, 3)]
		const slope = historicalDriftSlope(events, asMeasurements(list), NOW)

		assert.ok(Math.abs(slope + 2) < 1e-9)
	})

	test('null when the AC never sat off long enough', () => {
		const events = [acEvent(NOW - 20 * MINUTE, false)]

		assert.equal(historicalDriftSlope(events, asMeasurements(samples(NOW - 60 * MINUTE, NOW, 20, 1)), NOW), null)
	})

	test('ignores events that are not AC state changes', () => {
		const off = NOW - 60 * MINUTE
		const events = [{
			...acEvent(off, false),
			eventKind: 1032000
		}]

		assert.equal(historicalDriftSlope(events, asMeasurements(samples(off, NOW, 20, 1)), NOW), null)
	})
})

describe('climateReactAsAuto integration', () => {
	/** An AC in Climate React as auto, whose Sensibo history shows the room drifting `perHour` with the AC off */
	function autoAc(perHour, acState, deviceOverrides) {
		const made = makeAirConditioner({ climateReactAsAuto: true }, acState, deviceOverrides)
		const off = NOW - 60 * MINUTE

		made.platform.sensiboApi.setEvents([acEvent(off, false)])
		made.platform.sensiboApi.setHistory({ temperature: asMeasurements(samples(off, NOW, 24, perHour)) })

		return made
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

	test('entering AUTO with no usable history and the room at the target keeps the AC off', async () => {
		const {
			ac, calls
		} = autoAc(0, {}, {
			measurements: {
				temperature: 24,
				humidity: 50
			}
		})

		await pressMode(ac, TargetHeaterCoolerState.AUTO)
		await settle()
		await flushCommands()

		assert.equal(ac.autoClimateReact.state.auto, true)
		assert.equal(ac.autoClimateReact.state.direction, null)
		assert.equal(ac.state.active, false)
		assert.equal(ac.state.smartMode.enabled, false)
		assert.deepEqual(callsTo(calls, 'setDeviceACState').map(call => {
			return call[1].on
		}), [false])
		assert.equal(await homeKitGet(ac, 'TargetHeaterCoolerState'), TargetHeaterCoolerState.AUTO)
	})

	test('undecided AUTO heats a steady room well below the target without waiting for drift', async () => {
		const { ac } = autoAc(0, { on: false }, {
			measurements: {
				temperature: 22.4,
				humidity: 50
			}
		})

		ac.autoClimateReact.setTarget(25)
		await pressMode(ac, TargetHeaterCoolerState.AUTO)
		await settle()
		await flushCommands()

		assert.equal(ac.autoClimateReact.state.direction, 'HEAT')
		assert.equal(ac.state.active, true)
	})

	test('a failed history read is retried on a later refresh until it succeeds', async () => {
		const {
			ac, platform
		} = autoAc(-1, { on: false }, {
			measurements: {
				temperature: 24,
				humidity: 50
			}
		})
		let failures = 2
		const read = platform.sensiboApi.getDeviceHistoricalMeasurements

		platform.sensiboApi.getDeviceHistoricalMeasurements = async (...args) => {
			if (failures-- > 0) {
				throw new Error('Request failed with status code 429')
			}

			return read(...args)
		}

		await pressMode(ac, TargetHeaterCoolerState.AUTO)
		await settle()
		assert.equal(ac.autoClimateReact.state.direction, null)
		assert.equal(ac.autoClimateReact.historyPending, true)

		// too soon: no retry yet
		ac.autoClimateReact.onRefresh()
		await settle()
		assert.equal(failures, 1)

		mock.timers.tick(5 * MINUTE)
		ac.autoClimateReact.onRefresh()
		await settle()
		assert.equal(ac.autoClimateReact.state.direction, null)

		mock.timers.tick(5 * MINUTE)
		ac.autoClimateReact.onRefresh()
		await settle()
		assert.equal(ac.autoClimateReact.historyPending, false)
		assert.equal(ac.autoClimateReact.state.direction, 'HEAT')
	})

	test('undecided AUTO sends AC off even when the AC already looks off', async () => {
		const {
			ac, calls
		} = makeAirConditioner({
			climateReactAsAuto: true,
			allowRepeatedCommands: false
		}, { on: false }, {
			measurements: {
				temperature: 24,
				humidity: 50
			}
		})

		ac.autoClimateReact.state.active = true
		ac.autoClimateReact.state.auto = true
		ac.autoClimateReact.apply()
		await flushCommands()

		assert.deepEqual(callsTo(calls, 'setDeviceACState').map(call => {
			return call[1].on
		}), [false])
	})

	test('AUTO with a rising room picks COOL: Climate React bands around cool-to, AC started when already too warm', async () => {
		const {
			ac, calls
		} = autoAc(1, {})

		await pressMode(ac, TargetHeaterCoolerState.AUTO)
		await settle()
		await flushCommands()

		const smartMode = ac.state.smartMode

		assert.equal(ac.autoClimateReact.state.direction, 'COOL')
		assert.equal(ac.state.mode, 'COOL')
		assert.equal(ac.state.targetTemperature, 24)
		assert.equal(smartMode.enabled, true)
		assert.equal(smartMode.highTemperatureThreshold, 25)
		assert.equal(smartMode.lowTemperatureThreshold, 23)
		assert.equal(smartMode.highTemperatureState.on, true)
		assert.equal(ac.state.active, true)

		for (const call of callsTo(calls, 'setDeviceACState')) {
			assert.notEqual(call[1].mode, 'auto')
		}
	})

	test('AUTO with a falling room picks HEAT around heat-to', async () => {
		const {
			ac, calls
		} = autoAc(-1, {})

		await pressMode(ac, TargetHeaterCoolerState.AUTO)
		await settle()
		await flushCommands()

		const smartMode = ac.state.smartMode

		assert.equal(ac.autoClimateReact.state.direction, 'HEAT')
		// the same target as COOL: the window's middle, whole because Sensibo rejects fractional Celsius setpoints
		assert.equal(ac.state.targetTemperature, 24)
		for (const call of callsTo(calls, 'setDeviceACState')) {
			assert.ok(Number.isInteger(call[1].targetTemperature), `fractional setpoint sent: ${call[1].targetTemperature}`)
		}
		assert.equal(smartMode.enabled, true)
		assert.equal(smartMode.highTemperatureThreshold, 25)
		assert.equal(smartMode.lowTemperatureThreshold, 23)
		assert.equal(smartMode.lowTemperatureState.on, true)
		// the room (26.5) is above the heat band, so the AC is not started
		assert.equal(ac.state.active, false)
	})

	test('AUTO shows the target on both handles and switches direction one degree past it', async () => {
		const { ac } = makeAirConditioner({ climateReactAsAuto: true }, {})
		const auto = ac.autoClimateReact
		const service = ac.HeaterCoolerService

		await pressMode(ac, TargetHeaterCoolerState.AUTO)
		await settle()
		auto.setTarget(24)
		ac.updateHeaterCoolerTarget()

		assert.deepEqual([service.getCharacteristic(HeatingThresholdTemperature).value, service.getCharacteristic(CoolingThresholdTemperature).value], [24, 24])
		assert.deepEqual([auto.heatBelow, auto.coolAbove], [23, 25])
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
		assert.deepEqual([auto.heatBelow, auto.coolAbove], [25, 27])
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

	test('a Fahrenheit AC switches direction one Fahrenheit degree past the target', () => {
		const { ac } = makeAirConditioner({ climateReactAsAuto: true }, {
			temperatureUnit: 'F',
			targetTemperature: 75
		}, { temperatureUnit: 'F' })
		const auto = ac.autoClimateReact

		assert.ok(Math.abs(auto.coolAbove - auto.heatBelow - 10 / 9) < 1e-9)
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

		assert.deepEqual(ac.autoClimateReact.state, {
			active: true,
			auto: true,
			direction: 'COOL',
			target: 24
		})
	})

	test('setting a threshold in AUTO sets the target and shows it on the other handle', async () => {
		const { ac } = autoAc(1, {})

		await pressMode(ac, TargetHeaterCoolerState.AUTO)
		await settle()
		await homeKitSet(ac, 'CoolingThresholdTemperature', 23)
		await settle()

		assert.equal(ac.autoClimateReact.state.target, 23)
		assert.equal(ac.state.targetTemperature, 23)
		assert.equal(await homeKitGet(ac, 'HeatingThresholdTemperature'), 23)
		assert.equal(ac.HeaterCoolerService.getCharacteristic(HeatingThresholdTemperature).value, 23)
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

	test('re-pointing mid-cycle leaves a running heat cycle to finish', async () => {
		const { ac } = makeAirConditioner({
			climateReactAsAuto: true,
			climateReactRestartDrift: 0
		}, {
			mode: 'heat',
			targetTemperature: 25
		})
		const auto = ac.autoClimateReact

		Object.assign(auto.state, {
			active: true,
			auto: true,
			direction: 'HEAT',
			target: 25
		})
		auto.apply()
		await flushCommands()
		assert.deepEqual([ac.state.smartMode.lowTemperatureThreshold, ac.state.smartMode.highTemperatureThreshold], [25, 26])

		// heating, the room between the thresholds: still running toward 26
		ac.state.update({
			active: true,
			currentTemperature: 25.4
		})
		auto.apply()
		assert.equal(ac.state.active, true)

		// past the stop threshold: off
		ac.state.update({ currentTemperature: 26.3 })
		auto.apply()
		assert.equal(ac.state.active, false)
	})

	test('a refresh turns off Climate React left on while AUTO is off', async () => {
		const {
			ac, calls
		} = makeAirConditioner({ climateReactAsAuto: true }, { on: false })

		ac.autoClimateReact.setActive(false)
		ac.state.update({
			smartMode: {
				...ac.state.smartMode,
				enabled: true
			}
		})
		ac.autoClimateReact.onRefresh()
		await flushCommands()

		assert.equal(ac.state.smartMode.enabled, false)
		assert.ok(callsTo(calls, 'setDeviceClimateReactState').length + callsTo(calls, 'enableDisableClimateReact').length > 0)
	})

	test('manual COOL/HEAT pin the direction and run through Climate React', async () => {
		const { ac } = makeAirConditioner({ climateReactAsAuto: true }, {})

		await pressMode(ac, TargetHeaterCoolerState.HEAT)

		assert.equal(ac.autoClimateReact.state.auto, false)
		assert.equal(ac.autoClimateReact.state.direction, 'HEAT')
		assert.equal(ac.state.mode, 'HEAT')
		assert.equal(ac.state.smartMode.enabled, true)
		assert.equal(ac.state.smartMode.lowTemperatureState.on, true)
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

	test('onRefresh flips COOL to HEAT once the AC-off room keeps falling below heat-to', async () => {
		const {
			ac, platform
		} = makeAirConditioner({ climateReactAsAuto: true }, { on: false })
		const auto = ac.autoClimateReact
		const raw = platform.cachedState.devices.pod1

		Object.assign(auto.state, {
			active: true,
			auto: true,
			direction: 'COOL'
		})

		let temperature = 22.4

		// one refresh every 90s for 34.5 minutes: not enough settled drift yet
		for (let i = 0; i < 24; i++) {
			raw.currentTemperature = temperature
			auto.onRefresh()
			temperature -= 0.05
			mock.timers.tick(90 * 1000)
		}

		assert.equal(auto.state.direction, 'COOL')

		for (let i = 0; i < 2; i++) {
			raw.currentTemperature = temperature
			auto.onRefresh()
			temperature -= 0.05
			mock.timers.tick(90 * 1000)
		}

		assert.equal(auto.state.direction, 'HEAT')
		assert.equal(ac.state.mode, 'HEAT')
		assert.equal(ac.state.targetTemperature, auto.state.target)
	})

	test('Climate React that Sensibo did not take (a failed send) is sent again, at most every 3 minutes', async () => {
		const {
			ac, calls
		} = makeAirConditioner({
			climateReactAsAuto: true,
			climateReactRestartDrift: 0
		}, {
			on: false,
			mode: 'heat',
			targetTemperature: 24
		})
		const auto = ac.autoClimateReact
		const sends = () => {
			return callsTo(calls, 'setDeviceClimateReactState').length
		}

		Object.assign(auto.state, {
			active: true,
			auto: true,
			direction: 'HEAT',
			target: 24
		})
		auto.apply()
		await flushCommands()

		const before = sends()

		// Sensibo still has the thresholds of an earlier target of 26: the send for 24 failed
		ac.state.update({
			smartMode: {
				...ac.state.smartMode,
				lowTemperatureThreshold: 26,
				highTemperatureThreshold: 27
			}
		})
		auto.onRefresh()
		await flushCommands()
		assert.equal(sends(), before + 1)
		assert.deepEqual([ac.state.smartMode.lowTemperatureThreshold, ac.state.smartMode.highTemperatureThreshold], [24, 25])

		// still wrong in Sensibo a minute later: not yet
		ac.state.update({
			smartMode: {
				...ac.state.smartMode,
				lowTemperatureThreshold: 26,
				highTemperatureThreshold: 27
			}
		})
		mock.timers.tick(MINUTE)
		auto.onRefresh()
		await flushCommands()
		assert.equal(sends(), before + 1)

		mock.timers.tick(3 * MINUTE)
		auto.onRefresh()
		await flushCommands()
		assert.equal(sends(), before + 2)
	})

	test('after 30 minutes of refused Climate React, HomeKit shows the target Sensibo has and sending stops', async () => {
		const {
			ac, calls
		} = makeAirConditioner({
			climateReactAsAuto: true,
			climateReactRestartDrift: 0
		}, {
			on: false,
			mode: 'heat',
			targetTemperature: 24
		})
		const auto = ac.autoClimateReact
		const warnings = []
		const sends = () => {
			return callsTo(calls, 'setDeviceClimateReactState').length
		}
		const refuse = () => {
			ac.state.update({
				smartMode: {
					...ac.state.smartMode,
					lowTemperatureThreshold: 26,
					highTemperatureThreshold: 27
				}
			})
		}

		auto.platform.log.warn = message => {
			warnings.push(message)
		}
		Object.assign(auto.state, {
			active: true,
			auto: true,
			direction: 'HEAT',
			target: 24
		})
		auto.apply()
		await flushCommands()

		const before = sends()

		// Sensibo keeps the thresholds of a target of 26 through every refresh
		for (let minute = 0; minute < 30; minute += 1.5) {
			refuse()
			auto.onRefresh()
			await flushCommands()
			mock.timers.tick(1.5 * MINUTE)
		}

		assert.equal(sends() - before, 10)
		refuse()
		auto.onRefresh()
		await flushCommands()

		assert.equal(auto.state.target, 26)
		assert.equal(ac.state.targetTemperature, 26)
		assert.equal(ac.HeaterCoolerService.getCharacteristic(HeatingThresholdTemperature).value, 26)
		assert.equal(warnings.length, 1)
		assert.match(warnings[0], /stopped sending it and showing its target 26/)

		// a new target from HomeKit tries again
		const afterGivingUp = sends()

		auto.setTarget(23)
		auto.apply()
		await flushCommands()
		assert.ok(sends() > afterGivingUp)
	})

	test('matching Climate React is not sent again on refresh', async () => {
		const {
			ac, calls
		} = makeAirConditioner({
			climateReactAsAuto: true,
			climateReactRestartDrift: 0
		}, {
			on: false,
			mode: 'heat',
			targetTemperature: 24
		})
		const auto = ac.autoClimateReact

		Object.assign(auto.state, {
			active: true,
			auto: true,
			direction: 'HEAT',
			target: 24
		})
		auto.apply()
		await flushCommands()

		const before = callsTo(calls, 'setDeviceClimateReactState').length

		for (let i = 0; i < 10; i++) {
			mock.timers.tick(5 * MINUTE)
			auto.onRefresh()
			await flushCommands()
		}

		assert.equal(callsTo(calls, 'setDeviceClimateReactState').length, before)
	})

	test('onRefresh re-points the AC when its target differs from the AUTO target', () => {
		const { ac } = makeAirConditioner({ climateReactAsAuto: true }, {
			mode: 'heat',
			targetTemperature: 25
		})
		const auto = ac.autoClimateReact

		Object.assign(auto.state, {
			active: true,
			auto: true,
			direction: 'HEAT',
			target: 24
		})
		auto.onRefresh()

		assert.equal(ac.state.targetTemperature, 24)
		assert.equal(ac.state.mode, 'HEAT')
	})

	test('onRefresh does nothing while the AC is running', () => {
		const { ac } = makeAirConditioner({ climateReactAsAuto: true }, {})
		const auto = ac.autoClimateReact

		Object.assign(auto.state, {
			active: true,
			auto: true,
			direction: 'COOL'
		})

		for (let i = 0; i < 30; i++) {
			auto.onRefresh()
			mock.timers.tick(90 * 1000)
		}

		assert.equal(auto.offSince, null)
		assert.equal(auto.state.direction, 'COOL')
	})
})

describe('climateReactAsAuto in v3', () => {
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
		await settle()
		await flushCommands()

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
		await settle()
		await flushCommands()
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

		assert.deepEqual(second.ac.autoClimateReact.state, {
			active: true,
			auto: false,
			direction: 'HEAT',
			target: 21
		})
	})

	test('a refresh skipped while a command is pending does not feed the drift', async () => {
		const { default: refreshState } = await import('../sensibo/refreshState.js')
		const {
			ac, platform
		} = makeAirConditioner({
			climateReactAsAuto: true,
			syncHomeKitCache: () => {},
			refreshDelay: 5000,
			pollingInterval: 0
		}, { on: false })
		let getAllDevicesCalls = 0

		platform.activeAccessories = [ac]
		platform.sensiboApi.getAllDevices = async () => {
			getAllDevicesCalls++

			return [{
				...(await import('./helpers.js')).acDevice({ on: false }),
				location: { id: 'loc1' }
			}]
		}

		const done = refreshState(platform)

		// a command starts while the devices are being fetched: the results are discarded
		platform.setProcessing = true
		mock.timers.tick(5000)
		await settle()
		await done

		assert.equal(getAllDevicesCalls, 1)
		assert.equal(ac.autoClimateReact.offSince, null)
		assert.deepEqual(ac.autoClimateReact.samples, [])
	})
})
