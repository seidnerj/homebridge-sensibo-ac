/**
 * Supported temperature ranges per mode, written as interval strings: "[16,30]" includes both ends, "(16,30]" excludes
 * the low one, and "[8]" is a single value. Whitespace is allowed around the brackets, numbers and comma.
 */

const NUMBER = '-?\\d+(?:\\.\\d+)?'

/** Regex source for one range string, also used by config.schema.json */
export const RANGE_PATTERN = `^\\s*([\\[(])\\s*(${NUMBER})\\s*(?:,\\s*(${NUMBER})\\s*)?([\\])])\\s*$`

const RANGE_REGEX = new RegExp(RANGE_PATTERN)

/**
 * @param   {string}  text  e.g. "[16,30]", "(16.5, 30]" or "[8]"
 * @returns {import('../types.js').Range}
 */
export function parseRange(text) {
	const match = typeof text === 'string' ? RANGE_REGEX.exec(text) : null

	if (!match) {
		throw new Error(`"${text}" is not a temperature range, expected e.g. "[16,30]", "(16.5,30]" or "[8]"`)
	}

	const [, open, first, second, close] = match
	const lowClosed = open === '['
	const highClosed = close === ']'
	const low = Number(first)
	const high = second === undefined ? low : Number(second)

	if (second === undefined && !(lowClosed && highClosed)) {
		throw new Error(`"${text}" is not a temperature range: a single value is written "[${first}]"`)
	}

	if (low > high || (low === high && !(lowClosed && highClosed))) {
		throw new Error(`"${text}" is not a temperature range: it contains no temperature`)
	}

	return {
		low,
		lowClosed,
		high,
		highClosed
	}
}

/**
 * @param   {import('../types.js').Range}  range
 * @returns {string}                       e.g. "[16,30]", "(16,30]" or "[8]"
 */
export function formatRange(range) {
	if (range.low === range.high) {
		return `[${range.low}]`
	}

	return `${range.lowClosed ? '[' : '('}${range.low},${range.high}${range.highClosed ? ']' : ')'}`
}

/**
 * Parses one mode's list of ranges, which must not share any temperature
 * @param   {string[]}  texts
 * @param   {string}    label  where the list comes from, for errors (e.g. "Study AC HEAT")
 * @returns {import('../types.js').Range[]}  sorted by their low end
 */
export function parseRangeList(texts, label) {
	const ranges = texts.map(text => {
		try {
			return parseRange(text)
		} catch (error) {
			throw new Error(`${label}: ${error.message}`)
		}
	}).sort((a, b) => {
		return a.low - b.low
	})

	for (let i = 1; i < ranges.length; i++) {
		const previous = ranges[i - 1]
		const current = ranges[i]
		const shared = current.low < previous.high || (current.low === previous.high && previous.highClosed && current.lowClosed)

		if (shared) {
			throw new Error(`${label}: temperature ranges ${formatRange(previous)} and ${formatRange(current)} overlap`)
		}
	}

	return ranges
}

const EPSILON = 1e-9

/**
 * @param   {number}  value
 * @param   {number}  other
 * @returns {boolean}
 */
function same(value, other) {
	return Math.abs(value - other) < EPSILON
}

/**
 * Sensibo's per-mode temperature list as closed ranges in Celsius: values one step apart join up, the step being the
 * smallest gap in the list (1, or 0.5 on ACs with half degrees)
 * @param   {number[]}    values  the temperatures Sensibo lists for a mode
 * @param   {'C'|'F'}     unit
 * @returns {import('../types.js').Range[]}
 */
export function rangesFromSensiboValues(values, unit) {
	const toCelsius = unit === 'F'
		? value => {
			return (value - 32) / 1.8
		}
		: value => {
			return value
		}
	const sorted = [...new Set(values)].sort((a, b) => {
		return a - b
	})
	const step = Math.min(...sorted.slice(1).map((value, i) => {
		return value - sorted[i]
	}))
	/** @type {import('../types.js').Range[]} */
	const ranges = []
	let start = 0

	for (let i = 1; i <= sorted.length; i++) {
		if (i === sorted.length || !same(sorted[i] - sorted[i - 1], step)) {
			ranges.push({
				low: toCelsius(sorted[start]),
				lowClosed: true,
				high: toCelsius(sorted[i - 1]),
				highClosed: true
			})
			start = i
		}
	}

	return ranges
}

/**
 * The longest continuous range, the one HomeKit can show. Ranges that touch count as one; a tie goes to the range
 * nearer the mode's extreme (higher for HEAT, lower for COOL).
 * @param   {import('../types.js').Range[]}  ranges  sorted, not overlapping (see parseRangeList)
 * @param   {'COOL'|'HEAT'}                  mode
 * @returns {import('../types.js').Range}
 */
export function longestRange(ranges, mode) {
	/** @type {import('../types.js').Range[]} */
	const merged = []

	for (const range of ranges) {
		const previous = merged[merged.length - 1]

		if (previous && same(previous.high, range.low) && (previous.highClosed || range.lowClosed)) {
			merged[merged.length - 1] = {
				...previous,
				high: range.high,
				highClosed: range.highClosed
			}
		} else {
			merged.push({ ...range })
		}
	}

	return merged.reduce((best, range) => {
		const length = range.high - range.low
		const bestLength = best.high - best.low

		if (same(length, bestLength)) {
			return mode === 'HEAT' ? range : best
		}

		return length > bestLength ? range : best
	})
}

/**
 * The lowest and highest settings the AC accepts inside the range: whole degrees C, or whole degrees F converted
 * to Celsius on a Fahrenheit AC. Open ends move inward to the next accepted setting.
 * @param   {import('../types.js').Range}  range
 * @param   {boolean}                      usesFahrenheit
 * @returns {null|{minValue: number, maxValue: number}}  null when no accepted setting falls inside the range
 */
export function homeKitBounds(range, usesFahrenheit) {
	const toUnit = usesFahrenheit
		? value => {
			return value * 1.8 + 32
		}
		: value => {
			return value
		}
	const toCelsius = usesFahrenheit
		? value => {
			return (value - 32) / 1.8
		}
		: value => {
			return value
		}
	const low = toUnit(range.low)
	const high = toUnit(range.high)
	const min = range.lowClosed ? Math.ceil(low - EPSILON) : Math.floor(low + EPSILON) + 1
	const max = range.highClosed ? Math.floor(high + EPSILON) : Math.ceil(high - EPSILON) - 1

	if (min > max) {
		return null
	}

	return {
		minValue: toCelsius(min),
		maxValue: toCelsius(max)
	}
}

/**
 * Sensibo's temperature list for a mode as ranges, in the AC's own unit when Sensibo lists it
 * @param   {Object}         device  the Sensibo device
 * @param   {'COOL'|'HEAT'}  mode
 * @returns {import('../types.js').Range[]}  empty when Sensibo lists no temperatures for the mode
 */
function sensiboRanges(device, mode) {
	const temperatures = device.remoteCapabilities?.modes?.[mode.toLowerCase()]?.temperatures
	// The AC's native list: the other unit's list is converted from it and skips values (61, 63, 64, 66 °F...)
	/** @type {('C'|'F')[]} */
	const units = /** @type {('C'|'F')[]} */ (['C', 'F']).filter(candidate => {
		return temperatures?.[candidate]?.values?.length
	})
	const unit = units.find(candidate => {
		return temperatures[candidate].isNative
	}) ?? units[0]

	return unit ? rangesFromSensiboValues(temperatures[unit].values, unit) : []
}

/**
 * The supported COOL and HEAT ranges of one AC and what HomeKit shows of them. Each mode takes the AC's own entry
 * under `devices` (matched by device ID, else room name), then the global setting, then Sensibo's list. A mode with
 * none of these is left out.
 * @param   {Object}  platform  reads temperatureRanges and deviceTemperatureRanges
 * @param   {Object}  device    the Sensibo device
 * @param   {Object}  log       logs a warning per range HomeKit can't show, an error per unusable configured range
 * @returns {{COOL?: import('../types.js').ResolvedRanges, HEAT?: import('../types.js').ResolvedRanges}}
 */
export function resolveTemperatureRanges(platform, device, log) {
	const roomName = device.room?.name ?? device.roomName
	const name = `${roomName} AC`
	const usesFahrenheit = device.temperatureUnit === 'F'
	// A device ID entry wins over a room name entry, since two ACs can share a room name
	const entry = platform.deviceTemperatureRanges.find(candidate => {
		return candidate.room === device.id
	}) ?? platform.deviceTemperatureRanges.find(candidate => {
		return candidate.room === roomName
	})
	/** @type {{COOL?: import('../types.js').ResolvedRanges, HEAT?: import('../types.js').ResolvedRanges}} */
	const resolved = {}

	for (const mode of /** @type {('COOL'|'HEAT')[]} */ (['COOL', 'HEAT'])) {
		const configured = entry?.ranges[mode] ?? platform.temperatureRanges[mode]
		let ranges = configured ?? sensiboRanges(device, mode)

		if (!ranges.length) {
			continue
		}

		let published = longestRange(ranges, mode)
		let bounds = homeKitBounds(published, usesFahrenheit)

		if (!bounds && configured) {
			log.error(`${name} - ${mode}: ${formatRange(published)} holds no temperature the AC accepts, using Sensibo's range instead`)
			ranges = sensiboRanges(device, mode)

			if (!ranges.length) {
				continue
			}

			published = longestRange(ranges, mode)
			bounds = homeKitBounds(published, usesFahrenheit)
		}

		if (!bounds) {
			continue
		}

		const hidden = ranges.filter(range => {
			return range.low < published.low || range.high > published.high
		})

		if (hidden.length) {
			log.warn(`${name} - ${mode}: ${hidden.map(formatRange).join(', ')} not offered in HomeKit, only ${formatRange(published)}`)
		}

		resolved[mode] = {
			ranges,
			published,
			bounds
		}
	}

	return resolved
}

/**
 * The `devices` entries that name no known AC, by room name or device ID
 * @param   {{room: string}[]}                        entries
 * @param   {{id: string, room?: {name: string}}[]}  devices
 * @returns {string[]}  the unmatched entries' room values
 */
export function unmatchedDeviceEntries(entries, devices) {
	return entries.filter(entry => {
		return !devices.some(device => {
			return device.room?.name === entry.room || device.id === entry.room
		})
	}).map(entry => {
		return entry.room
	})
}
