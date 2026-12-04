/**
 * A room's base temperature: where it settles with the AC off. The room follows Newton's law of cooling,
 * dT/dt = (base - T) / tau, so base = T + tau * dT/dt. tau (hours) is learned from long AC-off periods; the base comes
 * from the trend at the end of the latest one.
 */

// The room recovers quickly from the last cycle right after the AC stops; only what follows tells where it settles
export const SETTLE_MILLISECONDS = 10 * 60 * 1000
// Samples further apart than this belong to different stretches
const MAX_GAP_MILLISECONDS = 5 * 60 * 1000
// A bigger step between consecutive samples is a door or window, not the room
const MAX_JUMP = 1
// The trend at the end of an off period is read over this long, and needs at least MIN_SPAN of it
const TREND_MILLISECONDS = 30 * 60 * 1000
const MIN_SPAN_MILLISECONDS = 15 * 60 * 1000
const HOUR = 60 * 60 * 1000
const MIN_TAU_HOURS = 0.5
const MAX_TAU_HOURS = 12
const MIN_SIGMA = 0.2
const MAX_SIGMA = 3

/**
 * @typedef {{time: number, value: number}} Sample  time is epoch milliseconds, value °C
 * @typedef {{start: number, end: number}} OffPeriod
 * @typedef {{base: number, sigma: number, time: number, tauHours: number, source: 'level'|'slope'}} BaseEstimate
 */

/**
 * The samples taken while the AC was off, past the settling time, as one array per unbroken stretch
 * @param   {Sample[]}     samples     sorted by time
 * @param   {OffPeriod[]}  offPeriods  end is the time the AC came back on (or now)
 * @returns {Sample[][]}
 */
export function offSegments(samples, offPeriods) {
	/** @type {Sample[][]} */
	const segments = []

	for (const period of offPeriods) {
		/** @type {Sample[]} */
		let segment = []

		for (const sample of samples) {
			if (sample.time < period.start + SETTLE_MILLISECONDS || sample.time > period.end) {
				continue
			}

			const previous = segment[segment.length - 1]

			if (previous && (sample.time - previous.time > MAX_GAP_MILLISECONDS || Math.abs(sample.value - previous.value) > MAX_JUMP)) {
				segments.push(segment)
				segment = []
			}

			segment.push(sample)
		}

		segments.push(segment)
	}

	return segments.filter(segment => {
		return segment.length >= 2
	})
}

/**
 * Weighted least squares fit of y = intercept + slope * x
 * @param   {number[]}  xs
 * @param   {number[]}  ys
 * @param   {number[]}  weights
 * @returns {null|{slope: number, intercept: number, slopeError: number, interceptError: number, xSpread: number, xMean: number}}
 */
function weightedFit(xs, ys, weights) {
	const total = weights.reduce((sum, weight) => {
		return sum + weight
	}, 0)

	if (xs.length < 3 || total <= 0) {
		return null
	}

	const xMean = xs.reduce((sum, x, i) => {
		return sum + weights[i] * x
	}, 0) / total
	const yMean = ys.reduce((sum, y, i) => {
		return sum + weights[i] * y
	}, 0) / total
	let sxx = 0
	let sxy = 0

	for (let i = 0; i < xs.length; i++) {
		sxx += weights[i] * (xs[i] - xMean) ** 2
		sxy += weights[i] * (xs[i] - xMean) * (ys[i] - yMean)
	}

	if (sxx === 0) {
		return null
	}

	const slope = sxy / sxx
	const intercept = yMean - slope * xMean
	let residuals = 0

	for (let i = 0; i < xs.length; i++) {
		residuals += weights[i] * (ys[i] - intercept - slope * xs[i]) ** 2
	}

	// Effective sample count, so weighting doesn't overstate certainty
	const effective = total ** 2 / weights.reduce((sum, weight) => {
		return sum + weight ** 2
	}, 0)
	const variance = residuals / total * effective / Math.max(1, effective - 2)

	return {
		slope,
		intercept,
		slopeError: Math.sqrt(variance / sxx * total / effective),
		interceptError: Math.sqrt(variance / effective),
		xSpread: Math.sqrt(sxx / total),
		xMean
	}
}

/**
 * The room's time constant from its AC-off stretches: the rate of change against the temperature is a line whose
 * slope is -1/tau. Needs stretches that cover a real range of temperatures; otherwise null.
 * @param   {Sample[][]}  segments
 * @param   {number}      now
 * @param   {number}      halfLifeMilliseconds  older stretches count for less
 * @returns {null|number} hours
 */
export function estimateTau(segments, now, halfLifeMilliseconds) {
	const temperatures = []
	const rates = []
	const weights = []
	const lag = 10 * 60 * 1000

	for (const segment of segments) {
		let j = 0

		for (let i = 0; i < segment.length; i++) {
			while (j < segment.length && segment[j].time - segment[i].time < lag) {
				j++
			}

			if (j >= segment.length) {
				break
			}

			const hours = (segment[j].time - segment[i].time) / HOUR

			if (hours * HOUR > 1.5 * lag) {
				continue
			}

			temperatures.push((segment[i].value + segment[j].value) / 2)
			rates.push((segment[j].value - segment[i].value) / hours)
			weights.push(0.5 ** ((now - segment[i].time) / halfLifeMilliseconds))
		}
	}

	const fit = weightedFit(temperatures, rates, weights)

	if (!fit || temperatures.length < 20 || fit.xSpread < 0.5 || fit.slope >= 0) {
		return null
	}

	return Math.min(MAX_TAU_HOURS, Math.max(MIN_TAU_HOURS, -1 / fit.slope))
}

/**
 * Where the room settles, from the trend over the last 30 minutes of one AC-off stretch
 * @param   {Sample[]}  segment
 * @param   {number}    tauHours
 * @returns {null|BaseEstimate}
 */
export function estimateBase(segment, tauHours) {
	const end = segment[segment.length - 1]?.time
	const recent = segment.filter(sample => {
		return sample.time >= end - TREND_MILLISECONDS
	})

	if (recent.length < 4 || end - recent[0].time < MIN_SPAN_MILLISECONDS) {
		return null
	}

	const fit = weightedFit(recent.map(sample => {
		return (sample.time - end) / HOUR
	}), recent.map(sample => {
		return sample.value
	}), recent.map(() => {
		return 1
	}))

	if (!fit) {
		return null
	}

	const level = fit.intercept
	const slope = fit.slope
	const extrapolation = tauHours * slope
	// Level and slope noise, plus tau itself being uncertain by about half
	const sigma = Math.sqrt(fit.interceptError ** 2 + (tauHours * fit.slopeError) ** 2 + (extrapolation / 2) ** 2)

	return {
		base: level + extrapolation,
		sigma: Math.min(MAX_SIGMA, Math.max(MIN_SIGMA, sigma)),
		time: end,
		tauHours,
		source: Math.abs(slope) < 0.1 ? 'level' : 'slope'
	}
}

/**
 * Heat, cool or rest, from where the room settles compared with the target. margin is how far the room may sit from
 * the target before Climate React starts the AC (the restart drift).
 * @param   {BaseEstimate}  estimate
 * @param   {number}        target
 * @param   {number}        margin
 * @returns {'HEAT'|'COOL'|'OFF'|'UNSURE'}
 */
export function decide(estimate, target, margin) {
	const low = estimate.base - estimate.sigma
	const high = estimate.base + estimate.sigma

	if (high < target - margin) {
		return 'HEAT'
	}

	if (low > target + margin) {
		return 'COOL'
	}

	if (low >= target - margin && high <= target + margin) {
		return 'OFF'
	}

	return 'UNSURE'
}
