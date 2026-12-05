import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
	combineEstimates, decide, estimateBase, fitTau, isFresh, MAX_TAU_HOURS, MIN_TAU_HOURS, offSegments, projectBase, roomTau, TAU_ERROR,
	TAU_HOURS
} from '../homekit/baseTemperature.js'

const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
const NOW = Date.parse('2026-12-04T20:00:00Z')
const DEFAULT_TAU = {
	hours: TAU_HOURS,
	error: TAU_ERROR,
	learned: false
}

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
	const estimate = estimateBase(segment, DEFAULT_TAU)

	assert.equal(estimate.source, 'level')
	assert.ok(Math.abs(estimate.base - 22.4) < 0.1, `base ${estimate.base}`)
	assert.ok(estimate.sigma <= 0.3)
})

test('a drifting room settles past where it is, toward its base', () => {
	// 40 minutes into a cool-down from 26 toward 22: the room reads about 24.6
	const segment = curve(NOW - 40 * MINUTE, NOW, 26, 22, 3)
	const estimate = estimateBase(segment, DEFAULT_TAU)

	assert.equal(estimate.source, 'slope')
	assert.ok(estimate.base < 23.5 && estimate.base > 21, `base ${estimate.base}`)
	assert.ok(estimate.base - estimate.sigma <= 22 + 0.3 && estimate.base + estimate.sigma >= 22 - 0.3, JSON.stringify(estimate))
})

test('too short a stretch gives no estimate', () => {
	assert.equal(estimateBase(curve(NOW - 10 * MINUTE, NOW, 22, 22, 2), DEFAULT_TAU), null)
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
	const estimate = estimateBase(curve(NOW - 30 * MINUTE, NOW, 22.4, 22.4, 3), DEFAULT_TAU)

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
	const estimate = estimateBase(noisy, DEFAULT_TAU)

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

	const estimate = estimateBase(ramp, DEFAULT_TAU)

	assert.ok(estimate.base < 22.5 + 2 * 3 + 0.3, `base ${estimate.base}`)
	assert.ok(estimate.base > 22.5, `base ${estimate.base}`)
	assert.ok(Math.abs(estimate.slope - 5) < 0.2, `slope ${estimate.slope}`)
	assert.ok(estimate.statVariance > 4, JSON.stringify(estimate))
	assert.equal(estimate.sigma, 3)

	// Below the clamp nothing changes: base = mean + slope * (tau - xMean)
	const gentle = curve(NOW - 30 * MINUTE, NOW, 22, 25, 3)
	const unclamped = estimateBase(gentle, DEFAULT_TAU)

	assert.ok(Math.abs(unclamped.slope) < 2)
	assert.ok(unclamped.statVariance < 0.5, JSON.stringify(unclamped))
})

/**
 * 15 minute means of a room settling from `start` toward `base` with time constant `tauHours`, each the mean of ten
 * readings rounded to 0.1 with a deterministic +/-0.1 jitter when `jitter` is set
 * @returns {{time: number, value: number}[]}
 */
function settlingMeans(start, base, tauHours, hours, jitter) {
	const means = []
	let step = 0

	for (let quarter = 0; quarter < hours * 4; quarter++) {
		let sum = 0

		for (let reading = 0; reading < 10; reading++) {
			const t = quarter / 4 + reading * 1.5 / 60
			const wobble = jitter ? [0, 0.1, 0, -0.1][step++ % 4] : 0

			sum += Math.round((base + (start - base) * Math.exp(-t / tauHours) + wobble) * 10) / 10
		}

		means.push({
			time: NOW + quarter * 15 * MINUTE,
			value: sum / 10
		})
	}

	return means
}

test('fitTau recovers a known time constant from 15 minute means', () => {
	for (const [tau, hours, start] of [[2, 3, 26], [6, 4, 26], [15, 8, 26.5], [25, 12, 27]]) {
		const fit = fitTau(settlingMeans(start, 22, tau, hours, false), NOW)

		assert.ok(fit, `tau ${tau}`)
		assert.ok(Math.abs(Math.log(fit.tau / tau)) < Math.log(1.15), `tau ${tau}: fitted ${fit.tau}`)
		assert.equal(fit.since, NOW)
		assert.equal(fit.time, NOW + (hours * 4 - 1) * 15 * MINUTE)
	}
})

test('fitTau recovers a known time constant through quantization and jitter', () => {
	for (const tau of [3, 6, 12]) {
		const fit = fitTau(settlingMeans(26, 22, tau, 6, true), NOW)

		assert.ok(fit, `tau ${tau}`)
		assert.ok(Math.abs(Math.log(fit.tau / tau)) < Math.log(1.3), `tau ${tau}: fitted ${fit.tau}`)
	}
})

test('fitTau needs a stretch of at least 2 hours', () => {
	assert.equal(fitTau(settlingMeans(26, 22, 3, 1.5, false), NOW), null)
	assert.equal(fitTau([], NOW), null)
	assert.ok(fitTau(settlingMeans(26, 22, 3, 2, false), NOW))
})

test('fitTau gives nothing for a flat or straight stretch (too little curvature to pin tau)', () => {
	assert.equal(fitTau(settlingMeans(22, 22, 3, 6, true), NOW), null)
	// tau 200 h over 3 hours is a straight line
	assert.equal(fitTau(settlingMeans(26, 22, 200, 3, true), NOW), null)
})

test('fitTau gives nothing for a stretch a disturbance bent out of shape', () => {
	const means = settlingMeans(26, 22, 4, 4, false).map((mean, index) => {
		return {
			...mean,
			value: mean.value + (index >= 6 && index < 9 ? 0.8 : 0)
		}
	})

	assert.equal(fitTau(means, NOW), null)
})

test('fitTau clamps to 1-40 hours', () => {
	const fast = fitTau(settlingMeans(26, 22, 0.6, 3, false), NOW)
	const slow = fitTau(settlingMeans(30, 20, 60, 12, false), NOW)

	assert.equal(fast?.tau, MIN_TAU_HOURS)
	assert.equal(slow?.tau, MAX_TAU_HOURS)
})

test('roomTau keeps the default until 3 fits agree, then takes their weighted center', () => {
	const fit = (tau, width, index) => {
		return {
			tau,
			width,
			time: NOW + index * HOUR,
			since: NOW + index * HOUR
		}
	}

	assert.deepEqual(roomTau([]), DEFAULT_TAU)
	assert.deepEqual(roomTau([fit(8, 0.3, 0), fit(8, 0.3, 1)]), DEFAULT_TAU)
	// Three fits, each from its own corner: none agrees with the median
	assert.deepEqual(roomTau([fit(2, 0.3, 0), fit(8, 0.3, 1), fit(30, 0.3, 2)]), DEFAULT_TAU)

	const learned = roomTau([fit(7, 0.3, 0), fit(8, 0.3, 1), fit(9, 0.3, 2), fit(1, 0.3, 3)])

	assert.equal(learned.learned, true)
	assert.ok(Math.abs(learned.hours - 8) < 0.3, `${learned.hours}`)
	assert.ok(learned.error >= 0.1 && learned.error < TAU_ERROR, `${learned.error}`)
})

test('roomTau weighs a tightly pinned fit over loose ones', () => {
	const fits = [[5, 0.2], [5.5, 0.2], [12, 1.3], [13, 1.3], [5.2, 0.2]].map(([tau, width], index) => {
		return {
			tau,
			width,
			time: NOW + index * HOUR,
			since: NOW + index * HOUR
		}
	})

	assert.ok(Math.abs(roomTau(fits).hours - 5.2) < 0.3, `${roomTau(fits).hours}`)
})

test('estimateBase extrapolates with the room\'s learned time constant and its smaller error', () => {
	const segment = curve(NOW - 30 * MINUTE, NOW, 26, 22, 10).map(sample => {
		return {
			time: sample.time,
			value: 22 + 4 * Math.exp(-(sample.time - NOW + 30 * MINUTE) / HOUR / 10)
		}
	})
	const learned = estimateBase(segment, {
		hours: 10,
		error: 0.1,
		learned: true
	})
	const fixed = estimateBase(segment, DEFAULT_TAU)

	assert.ok(Math.abs(learned.base - 22) < 0.1, `${learned.base}`)
	assert.ok(fixed.base > 24, `${fixed.base}`)
	assert.ok(learned.tauTerm < fixed.tauTerm * 10 * 0.1 / (3 * TAU_ERROR) + 1e-9)
})

test('projectBase finds where a stretch settles from all its means and a known time constant', () => {
	const means = settlingMeans(25.5, 22.8, 15, 2.5, true)
	const projected = projectBase(means, {
		hours: 15,
		error: 0.1,
		learned: true
	})

	assert.ok(Math.abs(projected.base - 22.8) < 0.4, JSON.stringify(projected))
	assert.ok(projected.sigma < 0.5, JSON.stringify(projected))
	assert.ok(projected.tauTerm > 0 && projected.statVariance > 0, JSON.stringify(projected))
	// The default 3 h reads the same stretch about 2 °C warmer
	assert.ok(projectBase(means, DEFAULT_TAU).base > 24.5)
})

test('projectBase gives nothing for fewer than 4 means or a disturbed stretch', () => {
	const tau = {
		hours: 6,
		error: 0.1,
		learned: true
	}
	const disturbed = settlingMeans(26, 22, 6, 3, false).map((mean, index) => {
		return {
			...mean,
			value: mean.value + (index >= 8 ? 1 : 0)
		}
	})

	assert.equal(projectBase(settlingMeans(26, 22, 6, 0.75, false), tau), null)
	assert.equal(projectBase(disturbed, tau), null)
})
