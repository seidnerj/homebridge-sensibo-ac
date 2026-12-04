import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
	decide, estimateBase, estimateTau, offSegments
} from '../homekit/baseTemperature.js'

const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
const NOW = Date.parse('2026-12-04T20:00:00Z')

/**
 * A room cooling or warming toward `base` with time constant `tauHours`, one reading every 90s rounded to 0.1
 * @returns {{time: number, value: number}[]}
 */
function curve(from, to, start, base, tauHours) {
	const samples = []

	for (let time = from; time <= to; time += 90 * 1000) {
		const value = base + (start - base) * Math.exp(-(time - from) / HOUR / tauHours)

		samples.push({
			time,
			value: Math.round(value * 10) / 10
		})
	}

	return samples
}

test('offSegments skips the first 10 minutes after the AC stops and splits on jumps and gaps', () => {
	const samples = curve(NOW - 2 * HOUR, NOW, 26, 22, 2)
	const segments = offSegments(samples, [{
		start: NOW - 2 * HOUR,
		end: NOW
	}])

	assert.equal(segments.length, 1)
	assert.ok(segments[0][0].time >= NOW - 2 * HOUR + 10 * MINUTE)

	const jumped = samples.map(sample => {
		return sample.time > NOW - HOUR
			? {
					...sample,
					value: sample.value + 1.5
				}
			: sample
	})

	assert.equal(offSegments(jumped, [{
		start: NOW - 2 * HOUR,
		end: NOW
	}]).length, 2)
	assert.equal(offSegments(samples, [{
		start: NOW - 30 * MINUTE,
		end: NOW - 20 * MINUTE
	}]).length, 0)
})

test('estimateTau recovers the time constant from long off periods', () => {
	const segments = offSegments([
		...curve(NOW - 10 * HOUR, NOW - 6 * HOUR, 27, 22, 2),
		...curve(NOW - 5 * HOUR, NOW - HOUR, 18, 22, 2)
	], [{
		start: NOW - 10 * HOUR,
		end: NOW - 6 * HOUR
	}, {
		start: NOW - 5 * HOUR,
		end: NOW - HOUR
	}])
	const tau = estimateTau(segments, NOW, 3 * 24 * HOUR)

	assert.ok(tau > 1.3 && tau < 3, `tau ${tau}`)
})

test('estimateTau gives null for a room that barely moved', () => {
	const flat = curve(NOW - 3 * HOUR, NOW, 22.4, 22.4, 2)

	assert.equal(estimateTau(offSegments(flat, [{
		start: NOW - 3 * HOUR,
		end: NOW
	}]), NOW, 3 * 24 * HOUR), null)
})

test('a steady room settles where it is', () => {
	const segment = curve(NOW - HOUR, NOW, 22.4, 22.4, 2)
	const estimate = estimateBase(segment, 2)

	assert.equal(estimate.source, 'level')
	assert.ok(Math.abs(estimate.base - 22.4) < 0.1, `base ${estimate.base}`)
	assert.ok(estimate.sigma <= 0.3)
})

test('a drifting room settles past where it is, toward its base', () => {
	// 40 minutes into a cool-down from 26 toward 22: the room reads about 24.6
	const segment = curve(NOW - 40 * MINUTE, NOW, 26, 22, 2)
	const estimate = estimateBase(segment, 2)

	assert.equal(estimate.source, 'slope')
	assert.ok(estimate.base < 23.5 && estimate.base > 21, `base ${estimate.base}`)
	assert.ok(estimate.base - estimate.sigma <= 22 + 0.3 && estimate.base + estimate.sigma >= 22 - 0.3, JSON.stringify(estimate))
})

test('too short a stretch gives no estimate', () => {
	assert.equal(estimateBase(curve(NOW - 10 * MINUTE, NOW, 22, 22, 2), 2), null)
})

test('decide: heat, cool, off and unsure', () => {
	const at = (base, sigma) => {
		return {
			base,
			sigma,
			time: NOW,
			tauHours: 2,
			source: 'level'
		}
	}

	assert.equal(decide(at(22.4, 0.2), 25, 0), 'HEAT')
	assert.equal(decide(at(27, 0.3), 25, 0), 'COOL')
	assert.equal(decide(at(25, 0.2), 25, 0), 'UNSURE')
	assert.equal(decide(at(25, 0.2), 25, 1), 'OFF')
	assert.equal(decide(at(24.9, 0.4), 25, 0), 'UNSURE')
	assert.equal(decide(at(23.5, 0.2), 25, 1), 'HEAT')
})
