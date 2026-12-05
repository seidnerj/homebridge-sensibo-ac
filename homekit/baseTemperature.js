/**
 * A room's base temperature: where it settles with the AC off. The room follows Newton's law of cooling,
 * dT/dt = (base - T) / tau, so base = T + tau * dT/dt, with tau fixed at TAU_HOURS. Each estimate reads the trend over
 * up to 30 minutes of one AC-off stretch; recent estimates are combined.
 */

// The room recovers quickly from the last cycle right after the AC stops; only what follows tells where it settles
export const SETTLE_MILLISECONDS = 10 * 60 * 1000
// Samples further apart than this belong to different stretches
export const MAX_GAP_MILLISECONDS = 5 * 60 * 1000
// A bigger step between consecutive samples is a door or window, not the room
export const MAX_JUMP = 1
// The trend is read over this long, and needs at least MIN_SPAN of it
export const TREND_MILLISECONDS = 30 * 60 * 1000
export const MIN_SPAN_MILLISECONDS = 15 * 60 * 1000
// The room's time constant, hours
export const TAU_HOURS = 3
// An estimate is used for this long, counting only time the AC is not running in its direction
export const FRESH_MILLISECONDS = 3 * 60 * 60 * 1000
// A steeper slope is clamped to this (°C per hour) for the base; the clipped part widens sigma instead
export const MAX_SLOPE_PER_HOUR = 2
const HOUR = 60 * 60 * 1000
const MIN_SIGMA = 0.2
const MAX_SIGMA = 3
// The pod reports temperatures rounded to 0.1 °C
const QUANTUM = 0.1

/**
 * @typedef {{time: number, value: number}} Sample  time is epoch milliseconds, value °C
 * @typedef {{start: number, end: number}} OffPeriod
 * @typedef {Object} BaseEstimate
 * @property {number} base
 * @property {number} sigma           one standard deviation, °C
 * @property {number} statVariance    from the level and slope noise
 * @property {number} tauTerm         half the extrapolation: tau being uncertain by about half
 * @property {number} slope           °C per hour
 * @property {number} time            the last sample's time
 * @property {number} paused          milliseconds the AC ran in this estimate's direction since (see isFresh)
 * @property {string} source          'level', 'slope', 'history' or 'combined'
 * @property {number} [segmentStart]  the first sample's time of the stretch it came from
 * @property {boolean} [stale]        a newer reading went past the other side's start (see autoPolicy)
 */

/**
 * Whether a sample starts a new stretch after the previous one: too long a gap, or a jump
 * @param   {undefined|Sample}  previous
 * @param   {Sample}            sample
 * @returns {boolean}
 */
export function breaksSegment(previous, sample) {
	return !!previous && (sample.time - previous.time > MAX_GAP_MILLISECONDS || Math.abs(sample.value - previous.value) > MAX_JUMP)
}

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

			if (breaksSegment(segment[segment.length - 1], sample)) {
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
 * Least squares fit of y = intercept + slope * x
 * @param   {number[]}  xs
 * @param   {number[]}  ys
 * @returns {null|{slope: number, mean: number, xMean: number, slopeError: number, meanError: number}}
 */
function fitLine(xs, ys) {
	const n = xs.length

	if (n < 3) {
		return null
	}

	const xMean = xs.reduce((sum, x) => {
		return sum + x
	}, 0) / n
	const mean = ys.reduce((sum, y) => {
		return sum + y
	}, 0) / n
	let sxx = 0
	let sxy = 0

	for (let i = 0; i < n; i++) {
		sxx += (xs[i] - xMean) ** 2
		sxy += (xs[i] - xMean) * (ys[i] - mean)
	}

	if (sxx === 0) {
		return null
	}

	const slope = sxy / sxx
	let residuals = 0

	for (let i = 0; i < n; i++) {
		residuals += (ys[i] - mean - slope * (xs[i] - xMean)) ** 2
	}

	const variance = residuals / (n - 2)

	return {
		slope,
		mean,
		xMean,
		slopeError: Math.sqrt(variance / sxx),
		meanError: Math.sqrt(variance / n)
	}
}

/**
 * @param   {number}  sigma
 * @returns {number}
 */
function clampSigma(sigma) {
	return Math.min(MAX_SIGMA, Math.max(MIN_SIGMA, sigma))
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

	// Hours before the last sample
	const fit = fitLine(recent.map(sample => {
		return (sample.time - end) / HOUR
	}), recent.map(sample => {
		return sample.value
	}))

	if (!fit) {
		return null
	}

	const spanHours = (end - recent[0].time) / HOUR
	// Readings rounded to 0.1 can look perfectly flat or perfectly straight; they still only pin the slope this well
	const slopeError = Math.max(fit.slopeError, QUANTUM / (spanHours * Math.sqrt(recent.length)))
	const meanError = Math.max(fit.meanError, QUANTUM / Math.sqrt(12 * recent.length))
	// A cooking or sun pulse can read several degrees an hour: the base uses the slope clamped to MAX_SLOPE_PER_HOUR,
	// and half of what the clipped part would have moved it counts as noise (so a clamped estimate also weighs less)
	const slope = Math.min(MAX_SLOPE_PER_HOUR, Math.max(-MAX_SLOPE_PER_HOUR, fit.slope))
	const clampTerm = Math.abs((fit.slope - slope) * (tauHours - fit.xMean)) / 2
	// base = mean + slope * (tau - xMean), and the mean and slope of a least squares fit are independent
	const base = fit.mean + slope * (tauHours - fit.xMean)
	const statVariance = meanError ** 2 + ((tauHours - fit.xMean) * slopeError) ** 2 + clampTerm ** 2
	const tauTerm = Math.abs(tauHours * slope) / 2

	return {
		base,
		sigma: clampSigma(Math.sqrt(statVariance + tauTerm ** 2)),
		statVariance,
		tauTerm,
		slope: fit.slope,
		time: end,
		paused: 0,
		source: Math.abs(fit.slope) < 0.1 ? 'level' : 'slope'
	}
}

/**
 * Whether an estimate is recent enough to use; time the AC spent running in its direction does not count (it stops
 * new estimates from forming, and does not make the old one wrong)
 * @param   {BaseEstimate}  estimate
 * @param   {number}        now
 * @returns {boolean}
 */
export function isFresh(estimate, now) {
	return now - estimate.time - (estimate.paused ?? 0) <= FRESH_MILLISECONDS
}

/**
 * Inverse-variance combination of estimates, on their level and slope noise only; the tau term is shared by all, so
 * it is added back in full rather than averaged down
 * @param   {BaseEstimate[]}  estimates
 * @returns {null|BaseEstimate}
 */
export function combineEstimates(estimates) {
	if (!estimates.length) {
		return null
	}

	if (estimates.length === 1) {
		return estimates[0]
	}

	let weights = 0
	let base = 0
	let tauSquared = 0

	for (const estimate of estimates) {
		const weight = 1 / Math.max(estimate.statVariance, 1e-4)

		weights += weight
		base += weight * estimate.base
		tauSquared += weight * estimate.tauTerm ** 2
	}

	const statVariance = 1 / weights
	const tauTerm = Math.sqrt(tauSquared / weights)
	const latest = estimates.reduce((last, estimate) => {
		return estimate.time > last.time ? estimate : last
	})

	return {
		base: base / weights,
		sigma: clampSigma(Math.sqrt(statVariance + tauTerm ** 2)),
		statVariance,
		tauTerm,
		slope: latest.slope,
		time: latest.time,
		paused: 0,
		source: 'combined'
	}
}

/**
 * Heat, cool or rest, from where the room settles compared with the target. band is how far the room may sit from the
 * target without the AC (the restart drift, at least half a degree).
 * @param   {{base: number, sigma: number}}  estimate
 * @param   {number}                         target
 * @param   {number}                         band
 * @returns {'HEAT'|'COOL'|'OFF'|'UNSURE'}
 */
export function decide(estimate, target, band) {
	const low = estimate.base - estimate.sigma
	const high = estimate.base + estimate.sigma

	if (high < target - band) {
		return 'HEAT'
	}

	if (low > target + band) {
		return 'COOL'
	}

	if (low >= target - band && high <= target + band) {
		return 'OFF'
	}

	return 'UNSURE'
}
