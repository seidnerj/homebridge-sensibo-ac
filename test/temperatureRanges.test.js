import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
	formatRange, homeKitBounds, longestRange, parseRange, parseRangeList, rangesFromSensiboValues, resolveTemperatureRanges,
	unmatchedDeviceEntries
} from '../sensibo/temperatureRanges.js'

function escapeRegExp(text) {
	return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

test('parseRange accepts brackets, single values, decimals and whitespace', () => {
	assert.deepEqual(parseRange('[16,30]'), {
		low: 16,
		lowClosed: true,
		high: 30,
		highClosed: true
	})
	assert.deepEqual(parseRange(' ( 16.5 ,   30 ] '), {
		low: 16.5,
		lowClosed: false,
		high: 30,
		highClosed: true
	})
	assert.deepEqual(parseRange('[-2]'), {
		low: -2,
		lowClosed: true,
		high: -2,
		highClosed: true
	})
	assert.deepEqual(parseRange('[20,20]'), {
		low: 20,
		lowClosed: true,
		high: 20,
		highClosed: true
	})
})

test('parseRange rejects malformed input, quoting it', () => {
	for (const text of ['16,30', '[1e3,30]', '[.5,30]', '[5.,30]', '[16;30]', '[16,5,30]', '(8)', '(8]', '[8)', '[30,16]', '(20,20]', '[a,b]', '']) {
		assert.throws(() => {
			return parseRange(text)
		}, new RegExp(escapeRegExp(`"${text}"`)), text)
	}
})

test('parseRangeList sorts the ranges', () => {
	const ranges = parseRangeList(['[20,25]', '[15,20)'], 'x')

	assert.deepEqual(ranges.map(range => {
		return range.low
	}), [15, 20])
})

test('parseRangeList rejects ranges sharing a point, naming where they are', () => {
	assert.throws(() => {
		return parseRangeList(['[15,20]', '[20,25]'], 'Study AC HEAT')
	}, /Study AC HEAT.*\[15,20\].*\[20,25\]/)
	assert.throws(() => {
		return parseRangeList(['[16,30]', '[16,30]'], 'global COOL')
	}, /global COOL/)
	assert.throws(() => {
		return parseRangeList(['[8]', '[8,10]'], 'global HEAT')
	}, /global HEAT/)
	assert.throws(() => {
		return parseRangeList(['[10,20]', '[12,14]'], 'global HEAT')
	}, /global HEAT/)
})

test('parseRangeList allows ranges that only touch', () => {
	assert.equal(parseRangeList(['[15,20)', '[20,25]'], 'x').length, 2)
	assert.equal(parseRangeList(['[15,20]', '(20,25]'], 'x').length, 2)
	assert.equal(parseRangeList(['[15,20)', '(20,25]'], 'x').length, 2)
})

test('parseRangeList reports which entry is malformed', () => {
	assert.throws(() => {
		return parseRangeList(['[16,30]', '16-30'], 'global COOL')
	}, /global COOL.*"16-30"/)
})

test('Sensibo heat values with a gap become two closed ranges', () => {
	const values = [8, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30]

	assert.deepEqual(rangesFromSensiboValues(values, 'C').map(formatRange), ['[8]', '[16,30]'])
	assert.deepEqual(rangesFromSensiboValues([30, 16, 17, 16], 'C').map(formatRange), ['[16,17]', '[30]'])
})

test('Fahrenheit values merge at the 1F step and convert to Celsius', () => {
	const ranges = rangesFromSensiboValues([61, 62, 63, 64, 86], 'F')

	assert.equal(ranges.length, 2)
	assert.ok(Math.abs(ranges[0].low - 16.111) < 0.001)
	assert.ok(Math.abs(ranges[0].high - 17.778) < 0.001)
	assert.ok(Math.abs(ranges[1].low - 30) < 1e-9)
})

test('longestRange merges touching ranges and breaks ties toward the mode extreme', () => {
	assert.equal(formatRange(longestRange(parseRangeList(['[8]', '[16,30]'], 'x'), 'HEAT')), '[16,30]')
	assert.equal(formatRange(longestRange(parseRangeList(['[15,20)', '[20,25]'], 'x'), 'HEAT')), '[15,25]')
	assert.equal(formatRange(longestRange(parseRangeList(['[15,20)', '(20,25]'], 'x'), 'HEAT')), '(20,25]')
	assert.equal(formatRange(longestRange(parseRangeList(['[10,12]', '[20,22]'], 'x'), 'HEAT')), '[20,22]')
	assert.equal(formatRange(longestRange(parseRangeList(['[10,12]', '[20,22]'], 'x'), 'COOL')), '[10,12]')
	assert.equal(formatRange(longestRange(parseRangeList(['[8]'], 'x'), 'HEAT')), '[8]')
})

test('homeKitBounds keeps only values the AC accepts, moving open ends inward', () => {
	assert.deepEqual(homeKitBounds(parseRange('[16,30]'), false), {
		minValue: 16,
		maxValue: 30
	})
	assert.deepEqual(homeKitBounds(parseRange('(16,30)'), false), {
		minValue: 17,
		maxValue: 29
	})
	assert.deepEqual(homeKitBounds(parseRange('[16.5,29.5]'), false), {
		minValue: 17,
		maxValue: 29
	})
	assert.equal(homeKitBounds(parseRange('(16,17)'), false), null)
})

test('homeKitBounds on a Fahrenheit AC lands on whole Fahrenheit degrees', () => {
	const bounds = homeKitBounds(rangesFromSensiboValues([61, 62, 63, 64], 'F')[0], true)

	assert.ok(Math.abs(bounds.minValue - (61 - 32) / 1.8) < 1e-9)
	assert.ok(Math.abs(bounds.maxValue - (64 - 32) / 1.8) < 1e-9)
	assert.ok(Math.abs(homeKitBounds(parseRange('[16,30]'), true).minValue - (61 - 32) / 1.8) < 1e-9)
})

function values(from, to) {
	return Array.from({ length: to - from + 1 }, (_, i) => {
		return from + i
	})
}

function sensiboDevice(modeValues, unit) {
	const modes = {}

	for (const [mode, list] of Object.entries(modeValues)) {
		modes[mode] = {
			temperatures: list
				? {
						[unit ?? 'C']: {
							isNative: true,
							values: list
						}
					}
				: {}
		}
	}

	return {
		id: 'pod1',
		temperatureUnit: unit ?? 'C',
		room: { name: 'Study' },
		remoteCapabilities: { modes }
	}
}

function platformWith(global, devices) {
	return {
		temperatureRanges: global,
		deviceTemperatureRanges: devices ?? []
	}
}

function recordingLog() {
	const log = {
		warnings: [],
		errors: []
	}

	log.warn = message => {
		log.warnings.push(message)
	}
	log.error = message => {
		log.errors.push(message)
	}

	return log
}

test('Sensibo heat 8,16-30 publishes 16-30 and warns about [8]', () => {
	const log = recordingLog()
	const resolved = resolveTemperatureRanges(platformWith({}), sensiboDevice({
		cool: values(16, 30),
		heat: [8, ...values(16, 30)]
	}), log)

	assert.deepEqual(resolved.HEAT.bounds, {
		minValue: 16,
		maxValue: 30
	})
	assert.deepEqual(resolved.HEAT.ranges.map(formatRange), ['[8]', '[16,30]'])
	assert.deepEqual(log.warnings, ['Study AC - HEAT: [8] not offered in HomeKit, only [16,30]'])
	assert.deepEqual(log.errors, [])
})

test('an AC override beats the global setting per mode', () => {
	const log = recordingLog()
	const device = sensiboDevice({
		cool: values(16, 30),
		heat: values(16, 30)
	})
	const global = { HEAT: parseRangeList(['[10,30]'], 'x') }
	const byRoom = resolveTemperatureRanges(platformWith(global, [{
		room: 'Study',
		ranges: { HEAT: parseRangeList(['[18,30]'], 'x') }
	}]), device, log)
	const byId = resolveTemperatureRanges(platformWith(global, [{
		room: 'pod1',
		ranges: { HEAT: parseRangeList(['[19,30]'], 'x') }
	}]), device, log)
	const globalOnly = resolveTemperatureRanges(platformWith(global, [{
		room: 'Bedroom',
		ranges: { HEAT: parseRangeList(['[20,30]'], 'x') }
	}]), device, log)

	assert.equal(byRoom.HEAT.bounds.minValue, 18)
	assert.equal(byId.HEAT.bounds.minValue, 19)
	assert.equal(globalOnly.HEAT.bounds.minValue, 10)
	assert.deepEqual(byRoom.COOL.bounds, {
		minValue: 16,
		maxValue: 30
	})
})

test('a range with no accepted value falls back to Sensibo with an error', () => {
	const log = recordingLog()
	const resolved = resolveTemperatureRanges(platformWith({ COOL: parseRangeList(['(16,17)'], 'x') }), sensiboDevice({
		cool: values(16, 30),
		heat: values(16, 30)
	}), log)

	assert.deepEqual(resolved.COOL.bounds, {
		minValue: 16,
		maxValue: 30
	})
	assert.equal(log.errors.length, 1)
	assert.match(log.errors[0], /Study AC - COOL: \(16,17\).*Sensibo/)
})

test('a mode with no Sensibo temperatures and no config is left out', () => {
	const resolved = resolveTemperatureRanges(platformWith({}), sensiboDevice({
		cool: values(16, 30),
		heat: null
	}), recordingLog())

	assert.equal(resolved.HEAT, undefined)
	assert.ok(resolved.COOL)
})

test('a Fahrenheit AC gets bounds on whole Fahrenheit degrees', () => {
	const resolved = resolveTemperatureRanges(platformWith({ HEAT: parseRangeList(['[16,30]'], 'x') }), sensiboDevice({
		cool: values(61, 86),
		heat: values(61, 86)
	}, 'F'), recordingLog())

	assert.ok(Math.abs(resolved.COOL.bounds.minValue - (61 - 32) / 1.8) < 1e-9)
	assert.ok(Math.abs(resolved.COOL.bounds.maxValue - 30) < 1e-9)
	// 16°C is 60.8°F, so the first whole degree inside is 61°F
	assert.ok(Math.abs(resolved.HEAT.bounds.minValue - (61 - 32) / 1.8) < 1e-9)
	assert.ok(Math.abs(resolved.HEAT.bounds.maxValue - 30) < 1e-9)
})

test('devices entries that match no AC are reported', () => {
	assert.deepEqual(unmatchedDeviceEntries([{ room: 'Study' }, { room: 'pod2' }, { room: 'Studdy' }], [{
		id: 'pod2',
		room: { name: 'Bedroom' }
	}, {
		id: 'pod1',
		room: { name: 'Study' }
	}]), ['Studdy'])
})

test('Sensibo lists join on their own step, and the native list is used', () => {
	assert.deepEqual(rangesFromSensiboValues([16, 16.5, 17, 17.5, 18], 'C').map(formatRange), ['[16,18]'])

	const device = sensiboDevice({
		cool: null,
		heat: null
	})

	device.temperatureUnit = 'F'
	device.remoteCapabilities.modes.cool.temperatures = {
		C: {
			isNative: true,
			values: values(16, 30)
		},
		F: {
			isNative: false,
			values: [61, 63, 64, 66, 68, 70, 72, 73, 75, 77, 79, 81, 82, 84, 86]
		}
	}

	const log = recordingLog()
	const resolved = resolveTemperatureRanges(platformWith({}), device, log)

	assert.deepEqual(resolved.COOL.ranges.map(formatRange), ['[16,30]'])
	assert.deepEqual(log.warnings, [])
})

test('a device ID entry wins over a room name entry', () => {
	const resolved = resolveTemperatureRanges(platformWith({}, [{
		room: 'Study',
		ranges: { HEAT: parseRangeList(['[18,30]'], 'x') }
	}, {
		room: 'pod1',
		ranges: { HEAT: parseRangeList(['[19,30]'], 'x') }
	}]), sensiboDevice({
		cool: values(16, 30),
		heat: values(16, 30)
	}), recordingLog())

	assert.equal(resolved.HEAT.bounds.minValue, 19)
})

test('a range touching the published one at an excluded end is reported', () => {
	const log = recordingLog()

	resolveTemperatureRanges(platformWith({ HEAT: parseRangeList(['[16,20)', '(20,30]'], 'x') }), sensiboDevice({
		cool: values(16, 30),
		heat: values(16, 30)
	}), log)

	assert.deepEqual(log.warnings, ['Study AC - HEAT: [16,20) not offered in HomeKit, only (20,30]'])
})
