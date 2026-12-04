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
