/**
 * The Climate React thresholds the plugin sets up around a target: the AC keeps working past the target by the
 * overshoot (cooling down, or heating up) and starts again once the room drifts back past it by the restart drift.
 * Both are degrees of the AC's own unit; climateReactAutoSetupOffset shifts the whole band.
 * @param   {'COOL'|'HEAT'}  direction
 * @param   {number}         target            °C
 * @param   {Object}         settings
 * @param   {boolean}        settings.usesFahrenheit
 * @param   {number}         settings.overshoot     climateReactOvershoot
 * @param   {number}         settings.restartDrift  climateReactRestartDrift
 * @param   {number}         settings.offset        climateReactAutoSetupOffset, °C
 * @returns {{low: number, high: number, start: number, stop: number}}  °C; start and stop are low/high by direction
 */
export function climateReactThresholds(direction, target, settings) {
	const degree = settings.usesFahrenheit ? 1.8 : 1
	const overshoot = degree * settings.overshoot
	const restartDrift = degree * settings.restartDrift
	const heating = direction === 'HEAT'
	const high = target + (heating ? overshoot : restartDrift) + settings.offset
	const low = target - (heating ? restartDrift : overshoot) + settings.offset

	return {
		low,
		high,
		start: heating ? low : high,
		stop: heating ? high : low
	}
}

/**
 * AUTO's Climate React thresholds for one side of the range (the range model): HEAT starts below the bottom and stops
 * above the top, COOL starts above the top and stops below the bottom. climateReactAutoSetupOffset shifts both lines.
 * @param   {'COOL'|'HEAT'}  direction
 * @param   {{low: number, high: number}}  range  heat-to and cool-to, °C
 * @param   {{offset: number}}  settings
 * @returns {{low: number, high: number, start: number, stop: number}}  °C; start and stop are low/high by direction
 */
export function rangeThresholds(direction, range, settings) {
	const low = range.low + settings.offset
	const high = range.high + settings.offset
	const heating = direction === 'HEAT'

	return {
		low,
		high,
		start: heating ? low : high,
		stop: heating ? high : low
	}
}

/**
 * The target a pair of thresholds stands for, the inverse of climateReactThresholds
 * @param   {'COOL'|'HEAT'}  direction
 * @param   {number}         low
 * @param   {number}         high
 * @param   {Object}         settings  as for climateReactThresholds
 * @returns {number}
 */
export function targetFromThresholds(direction, low, high, settings) {
	const degree = settings.usesFahrenheit ? 1.8 : 1

	return direction === 'HEAT'
		? high - degree * settings.overshoot - settings.offset
		: low + degree * settings.overshoot - settings.offset
}

/**
 * The settings climateReactThresholds needs, from the platform and an AC
 * @param   {Object}  platform
 * @param   {{usesFahrenheit: boolean}}  device
 * @returns {{usesFahrenheit: boolean, overshoot: number, restartDrift: number, offset: number}}
 */
export function thresholdSettings(platform, device) {
	return {
		usesFahrenheit: device.usesFahrenheit,
		overshoot: platform.climateReactOvershoot,
		restartDrift: platform.climateReactRestartDrift,
		offset: platform.climateReactAutoSetupOffset ?? 0
	}
}
