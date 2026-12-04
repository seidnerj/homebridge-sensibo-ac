import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
	combineEstimates, decide, estimateBase, isFresh, offSegments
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

test('a steady room settles where it is', () => {
	const segment = curve(NOW - HOUR, NOW, 22.4, 22.4, 2)
	const estimate = estimateBase(segment, 3)

	assert.equal(estimate.source, 'level')
	assert.ok(Math.abs(estimate.base - 22.4) < 0.1, `base ${estimate.base}`)
	assert.ok(estimate.sigma <= 0.3)
})

test('a drifting room settles past where it is, toward its base', () => {
	// 40 minutes into a cool-down from 26 toward 22: the room reads about 24.6
	const segment = curve(NOW - 40 * MINUTE, NOW, 26, 22, 3)
	const estimate = estimateBase(segment, 3)

	assert.equal(estimate.source, 'slope')
	assert.ok(estimate.base < 23.5 && estimate.base > 21, `base ${estimate.base}`)
	assert.ok(estimate.base - estimate.sigma <= 22 + 0.3 && estimate.base + estimate.sigma >= 22 - 0.3, JSON.stringify(estimate))
})

test('too short a stretch gives no estimate', () => {
	assert.equal(estimateBase(curve(NOW - 10 * MINUTE, NOW, 22, 22, 2), 3), null)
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

test('a flat room at 0.1 steps still gets a slope error, so sigma never collapses below the floor', () => {
	const estimate = estimateBase(curve(NOW - 30 * MINUTE, NOW, 22.4, 22.4, 3), 3)

	assert.ok(estimate.statVariance > 0)
	assert.ok(estimate.sigma >= 0.2 && estimate.sigma < 0.5, JSON.stringify(estimate))
})

test('noisy short stretches do not swing the base by degrees', () => {
	let seed = 1
	const noise = () => {
		seed = (seed * 16807) % 2147483647

		return (seed / 2147483647 - 0.5) * 0.4
	}
	const noisy = curve(NOW - 20 * MINUTE, NOW, 23, 23, 3).map(sample => {
		return {
			...sample,
			value: Math.round((sample.value + noise()) * 10) / 10
		}
	})
	const estimate = estimateBase(noisy, 3)

	assert.ok(Math.abs(estimate.base - 23) < estimate.sigma + 0.5, JSON.stringify(estimate))
	assert.ok(estimate.sigma >= 0.4, JSON.stringify(estimate))
})

test('combining weighs the steadier estimate more and keeps the shared tau term', () => {
	const steady = {
		base: 22,
		sigma: 0.3,
		statVariance: 0.01,
		tauTerm: 0.2,
		slope: 0.1,
		time: NOW - HOUR,
		paused: 0,
		source: 'level'
	}
	const shaky = {
		...steady,
		base: 24,
		statVariance: 1,
		time: NOW
	}
	const combined = combineEstimates([steady, shaky])

	assert.ok(combined.base > 22 && combined.base < 22.1, `base ${combined.base}`)
	assert.ok(Math.abs(combined.tauTerm - 0.2) < 1e-9)
	assert.ok(combined.sigma >= Math.sqrt(1 / 101 + 0.04) - 1e-9)
	assert.equal(combined.time, NOW)
	assert.equal(combineEstimates([]), null)
	assert.equal(combineEstimates([steady]), steady)
})

test('an estimate stays fresh for 3 hours, not counting time the AC ran in its direction', () => {
	const estimate = {
		base: 22,
		sigma: 0.3,
		statVariance: 0.01,
		tauTerm: 0.2,
		slope: 0,
		time: NOW - 4 * HOUR,
		paused: 0,
		source: 'level'
	}

	assert.equal(isFresh(estimate, NOW), false)
	assert.equal(isFresh({
		...estimate,
		paused: 1.5 * HOUR
	}, NOW), true)
})

test('a slope steeper than 2 °C/h is clamped for the base and widens sigma instead of being rejected', () => {
	// A cooking pulse: 5 °C/h for 30 minutes
	const ramp = []

	for (let time = NOW - 30 * MINUTE; time <= NOW; time += 90 * 1000) {
		ramp.push({
			time,
			value: Math.round((20 + 5 * (time - NOW + 30 * MINUTE) / HOUR) * 10) / 10
		})
	}

	const estimate = estimateBase(ramp, 3)

	assert.ok(estimate.base < 22.5 + 2 * 3 + 0.3, `base ${estimate.base}`)
	assert.ok(estimate.base > 22.5, `base ${estimate.base}`)
	assert.ok(Math.abs(estimate.slope - 5) < 0.2, `slope ${estimate.slope}`)
	assert.ok(estimate.statVariance > 4, JSON.stringify(estimate))
	assert.equal(estimate.sigma, 3)

	// Below the clamp nothing changes: base = mean + slope * (tau - xMean)
	const gentle = curve(NOW - 30 * MINUTE, NOW, 22, 25, 3)
	const unclamped = estimateBase(gentle, 3)

	assert.ok(Math.abs(unclamped.slope) < 2)
	assert.ok(unclamped.statVariance < 0.5, JSON.stringify(unclamped))
})
