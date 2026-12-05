/**
 * A room's base temperature: where it settles with the AC off. The room follows Newton's law of cooling,
 * dT/dt = (base - T) / tau, so base = T + tau * dT/dt. tau is TAU_HOURS until the room's own is learned from AC-off
 * stretches of at least 2 hours (fitTau, roomTau). Each estimate reads the trend over up to 30 minutes of one AC-off
 * stretch; recent estimates are combined.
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
// The room's time constant, hours, until the room's own is learned (see roomTau)
export const TAU_HOURS = 3
// How uncertain that default is, as a fraction of it
export const TAU_ERROR = 0.5
// The room's time constant before it is learned (see roomTau)
export const DEFAULT_TAU = Object.freeze({
	hours: TAU_HOURS,
	error: TAU_ERROR,
	learned: false
})
// A learned time constant is clamped to this range, hours
export const MIN_TAU_HOURS = 1
export const MAX_TAU_HOURS = 40
// A fit needs an AC-off stretch at least this long
export const MIN_FIT_MILLISECONDS = 2 * 60 * 60 * 1000
// Fits kept per room, and how many must agree before the room's own time constant is used
export const FITS_KEPT = 12
export const MIN_CONSISTENT_FITS = 3
// A fit agrees with the room's time constant within this factor
const CONSISTENT_FACTOR = 1.5
// A fit's residuals above this (°C, RMS) are a disturbance, not the room settling
const MAX_FIT_RESIDUAL = 0.08
// The 15 minute means are this noisy at least (0.1 °C quantization and jitter over about ten readings)
const MIN_MEAN_NOISE = 0.02
// The time constants a fit tries, hours: log spaced, wider than the clamp so a clamped value is still pinned
const TAU_GRID = Array.from({ length: 161 }, (_, index) => {
	return 0.5 * 160 ** (index / 160)
})
// A learned time constant is never trusted closer than this fraction
const MIN_TAU_ERROR = 0.1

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
 * @property {number} tauTerm         the extrapolation times tau's relative error (half until tau is learned)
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
 * @typedef {{tau: number, width: number, time: number, since: number}} TauFit  tau in hours; width is ln(high / low)
 *   of the range the stretch allows at about two sigma; time is the last mean's; since identifies the stretch
 * @typedef {{hours: number, error: number, learned: boolean}} RoomTau  error is a fraction of hours
 */

/**
 * The least squares fit of T = base + amplitude * e^(-t / tau) for one tau: its sum of squared residuals
 * @param   {number[]}  hours   since the first mean
 * @param   {number[]}  values
 * @param   {number}    tau
 * @returns {number}
 */
function exponentialResiduals(hours, values, tau) {
	const n = hours.length
	const xs = hours.map(hour => {
		return Math.exp(-hour / tau)
	})
	const xMean = xs.reduce((sum, x) => {
		return sum + x
	}, 0) / n
	const yMean = values.reduce((sum, y) => {
		return sum + y
	}, 0) / n
	let sxx = 0
	let sxy = 0
	let syy = 0

	for (let i = 0; i < n; i++) {
		sxx += (xs[i] - xMean) ** 2
		sxy += (xs[i] - xMean) * (values[i] - yMean)
		syy += (values[i] - yMean) ** 2
	}

	return sxx > 0 ? Math.max(syy - sxy ** 2 / sxx, 0) : syy
}

/**
 * The room's time constant from one AC-off stretch's 15 minute means, by fitting T = base + (T0 - base) e^(-t / tau).
 * Null when the stretch is under MIN_FIT_MILLISECONDS, is not shaped like the room settling (a disturbance), or does
 * not curve enough to pin tau within a factor of 2 either way (a straight or flat stretch).
 * @param   {{time: number, value: number}[]}  means  sorted by time, 15 minutes apart
 * @param   {number}                           since  the stretch's identity, kept on the fit
 * @returns {null|TauFit}
 */
export function fitTau(means, since) {
	const n = means.length

	if (n < 5 || means[n - 1].time - means[0].time < MIN_FIT_MILLISECONDS - 15 * 60 * 1000) {
		return null
	}

	const hours = means.map(mean => {
		return (mean.time - means[0].time) / HOUR
	})
	const values = means.map(mean => {
		return mean.value
	})
	const profile = TAU_GRID.map(tau => {
		return exponentialResiduals(hours, values, tau)
	})
	let best = 0

	for (let i = 1; i < profile.length; i++) {
		if (profile[i] < profile[best]) {
			best = i
		}
	}

	if (Math.sqrt(profile[best] / n) > MAX_FIT_RESIDUAL) {
		return null
	}

	// The range of tau whose fit is within about two sigma of the best (a rise of 4 sigma squared)
	const limit = profile[best] + 4 * Math.max(profile[best] / (n - 3), MIN_MEAN_NOISE ** 2)
	let low = best
	let high = best

	while (low > 0 && profile[low - 1] <= limit) {
		low--
	}

	while (high < profile.length - 1 && profile[high + 1] <= limit) {
		high++
	}

	const clamp = (/** @type {number} */ tau) => {
		return Math.min(MAX_TAU_HOURS, Math.max(MIN_TAU_HOURS, tau))
	}
	// A range running off the grid is open on that side; clamped, it still pins tau at the clamp
	const lowTau = low === 0 ? MIN_TAU_HOURS : clamp(TAU_GRID[low])
	const highTau = high === profile.length - 1 ? MAX_TAU_HOURS : clamp(TAU_GRID[high])
	const width = Math.log(highTau / lowTau)

	if (width > Math.log(4)) {
		return null
	}

	return {
		tau: clamp(TAU_GRID[best]),
		width: Math.max(width, Math.log(1 + 2 * MIN_TAU_ERROR)),
		time: means[n - 1].time,
		since
	}
}

/**
 * Where an AC-off stretch settles, from all its 15 minute means and a known time constant: the least squares fit of
 * T = base + amplitude * e^(-t / tau) for that tau. sigma counts the fit's noise and tau's error (the base moved by tau
 * at its error either way). Null for fewer than 4 means or a stretch not shaped like the room settling.
 * @param   {{time: number, value: number}[]}  means  sorted by time
 * @param   {RoomTau}                          tau
 * @returns {null|{base: number, sigma: number, statVariance: number, tauTerm: number}}
 */
export function projectBase(means, tau) {
	const n = means.length

	if (n < 4) {
		return null
	}

	const hours = means.map(mean => {
		return (mean.time - means[n - 1].time) / HOUR
	})
	const values = means.map(mean => {
		return mean.value
	})
	/**
	 * @param   {number}  tauHours
	 * @returns {null|{base: number, error: number, residuals: number}}
	 */
	const fit = tauHours => {
		// x is 1 at the last mean and grows into the past, so base sits at x = 0
		const xs = hours.map(hour => {
			return Math.exp(-hour / tauHours)
		})
		const xMean = xs.reduce((sum, x) => {
			return sum + x
		}, 0) / n
		const yMean = values.reduce((sum, y) => {
			return sum + y
		}, 0) / n
		let sxx = 0
		let sxy = 0

		for (let i = 0; i < n; i++) {
			sxx += (xs[i] - xMean) ** 2
			sxy += (xs[i] - xMean) * (values[i] - yMean)
		}

		if (sxx <= 0) {
			return null
		}

		const slope = sxy / sxx
		let residuals = 0

		for (let i = 0; i < n; i++) {
			residuals += (values[i] - yMean - slope * (xs[i] - xMean)) ** 2
		}

		const variance = Math.max(residuals / (n - 2), MIN_MEAN_NOISE ** 2)

		return {
			base: yMean - slope * xMean,
			error: Math.sqrt(variance * (1 / n + xMean ** 2 / sxx)),
			residuals
		}
	}
	const center = fit(tau.hours)
	const low = fit(tau.hours * (1 - tau.error))
	const high = fit(tau.hours * (1 + tau.error))

	if (!center || !low || !high || Math.sqrt(center.residuals / n) > MAX_FIT_RESIDUAL) {
		return null
	}

	const tauTerm = Math.abs(high.base - low.base) / 2

	return {
		base: center.base,
		sigma: clampSigma(Math.sqrt(center.error ** 2 + tauTerm ** 2)),
		statVariance: center.error ** 2,
		tauTerm
	}
}

/**
 * The room's time constant from its fits: the weighted median of ln tau (weights 1 / width squared), used once at least
 * MIN_CONSISTENT_FITS fits agree with it within a factor of 1.5; TAU_HOURS before that
 * @param   {TauFit[]}  fits
 * @returns {RoomTau}
 */
export function roomTau(fits) {
	const fallback = DEFAULT_TAU

	if (fits.length < MIN_CONSISTENT_FITS) {
		return fallback
	}

	const weighted = fits.map(fit => {
		return {
			log: Math.log(fit.tau),
			weight: 1 / fit.width ** 2
		}
	}).sort((a, b) => {
		return a.log - b.log
	})
	const total = weighted.reduce((sum, fit) => {
		return sum + fit.weight
	}, 0)
	let running = 0
	let median = weighted[weighted.length - 1].log

	for (const fit of weighted) {
		running += fit.weight

		if (running >= total / 2) {
			median = fit.log
			break
		}
	}

	const consistent = weighted.filter(fit => {
		return Math.abs(fit.log - median) <= Math.log(CONSISTENT_FACTOR)
	})

	if (consistent.length < MIN_CONSISTENT_FITS) {
		return fallback
	}

	const weights = consistent.reduce((sum, fit) => {
		return sum + fit.weight
	}, 0)
	const log = consistent.reduce((sum, fit) => {
		return sum + fit.weight * fit.log
	}, 0) / weights
	// How far the agreeing fits spread, and how well they pin it together; the larger counts
	const spread = Math.sqrt(consistent.reduce((sum, fit) => {
		return sum + fit.weight * (fit.log - log) ** 2
	}, 0) / weights)
	// A width spans about four sigma of ln tau
	const pinned = 1 / Math.sqrt(weights) / 4

	return {
		hours: Math.exp(log),
		error: Math.min(TAU_ERROR, Math.max(MIN_TAU_ERROR, spread, pinned)),
		learned: true
	}
}

/**
 * Where the room settles, from the trend over the last 30 minutes of one AC-off stretch
 * @param   {Sample[]}  segment
 * @param   {RoomTau}   tau  the room's time constant (see roomTau)
 * @returns {null|BaseEstimate}
 */
export function estimateBase(segment, tau) {
	const tauHours = tau.hours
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
	const tauTerm = Math.abs(tauHours * slope) * tau.error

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
