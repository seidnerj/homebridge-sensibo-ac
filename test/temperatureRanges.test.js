import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
	formatRange, homeKitBounds, longestRange, parseRange, parseRangeList, rangesFromSensiboValues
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
