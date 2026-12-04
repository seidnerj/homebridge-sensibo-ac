import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
	parseRange, parseRangeList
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
