/**
 * Fan speed and swing settings: what AUTO picks for the fan and the vertical louver (autoFanSpeed, autoSwing), and which
 * swing positions each AC really has (verticalSwing, horizontalSwing per AC in `devices`). Every command the plugin
 * sends passes through gateSwingFields, so no command carries a swing position the config says the AC lacks.
 */

export const AUTO_FAN_SPEEDS = ['manual', 'quiet', 'fast']
// Sensibo's names for the positions of its `swing` field (which also carries 3D swing) and `horizontalSwing` field
export const VERTICAL_POSITIONS = [
	'stopped', 'fixedTop', 'fixedMiddleTop', 'fixedMiddle', 'fixedMiddleBottom', 'fixedBottom', 'rangeTop', 'rangeMiddle',
	'rangeBottom', 'rangeFull', 'horizontal', 'both'
]
export const HORIZONTAL_POSITIONS = [
	'stopped', 'fixedLeft', 'fixedCenterLeft', 'fixedCenter', 'fixedCenterRight', 'fixedRight', 'fixedLeftRight',
	'rangeCenter', 'rangeFull'
]
// AUTO's vertical position, then the nearest fallbacks on the same side
const AUTO_POSITIONS = {
	HEAT: ['fixedBottom', 'fixedMiddleBottom', 'fixedMiddle'],
	COOL: ['fixedTop', 'fixedMiddleTop', 'fixedMiddle']
}

// With autoFanSpeed "fast", a run starting further than this from the target (°C) gets the high fan
export const FAST_DISTANCE = 2

/**
 * @typedef {false|string[]} Positions  false: the AC has no such louver; else the positions it takes
 *
 * @typedef {Object} FanSwingSettings  as written in the config, unset ones left out
 * @property {'manual'|'quiet'|'fast'}  [autoFanSpeed]
 * @property {boolean}                  [autoSwing]
 * @property {Positions}                [verticalSwing]
 * @property {Positions}                [horizontalSwing]
 *
 * @typedef {Object} FanSwing  one AC's settings, resolved
 * @property {'manual'|'quiet'|'fast'}  autoFanSpeed
 * @property {boolean}                  autoSwing
 * @property {{[mode: string]: {vertical: Positions, horizontal: Positions}}}  positions  per mode (COOL, HEAT, ...)
 * @property {{vertical: null|Positions, horizontal: null|Positions}}         configured  null: Sensibo's list
 */

/**
 * @param   {unknown}   value
 * @param   {string}    name   the setting, for errors
 * @param   {string[]}  known  the position names Sensibo uses for this axis
 * @param   {string}    where  'global' or the AC's room or ID, for errors
 * @returns {Positions}
 */
function parsePositions(value, name, known, where) {
	if (value === false) {
		return false
	}

	if (!Array.isArray(value) || !value.length || value.some(position => {
		return typeof position !== 'string'
	})) {
		throw new Error(`${where}: ${name} must be false (no such louver) or a list of positions, got ${JSON.stringify(value)}`)
	}

	const unknown = value.filter(position => {
		return !known.includes(position)
	})

	if (unknown.length) {
		throw new Error(`${where}: ${name} has unknown positions ${unknown.map(position => {
			return `"${position}"`
		}).join(', ')}, expected some of ${known.join(', ')}`)
	}

	return [...value]
}

/**
 * The fan and swing settings of one config level. A bad value throws, which stops the plugin before it sends anything.
 * @param   {any}      config     the platform config, or one entry of `devices`
 * @param   {string}   where      'global' or the AC's room or ID, for errors
 * @param   {boolean}  perDevice  whether verticalSwing and horizontalSwing may be set (only per AC)
 * @returns {FanSwingSettings}
 */
export function parseFanSwing(config, where, perDevice) {
	/** @type {FanSwingSettings} */
	const parsed = {}
	const fanSpeed = config?.autoFanSpeed
	const swing = config?.autoSwing

	if (fanSpeed !== undefined) {
		if (!AUTO_FAN_SPEEDS.includes(fanSpeed)) {
			throw new Error(`${where}: autoFanSpeed must be "manual", "quiet" or "fast", got ${JSON.stringify(fanSpeed)}`)
		}

		parsed.autoFanSpeed = fanSpeed
	}

	if (swing !== undefined) {
		if (typeof swing !== 'boolean') {
			throw new Error(`${where}: autoSwing must be true or false, got ${JSON.stringify(swing)}`)
		}

		parsed.autoSwing = swing
	}

	for (const [name, known] of /** @type {const} */ ([['verticalSwing', VERTICAL_POSITIONS], ['horizontalSwing', HORIZONTAL_POSITIONS]])) {
		if (config?.[name] === undefined) {
			continue
		}

		if (!perDevice) {
			throw new Error(`${where}: ${name} is set per AC, in devices`)
		}

		parsed[name] = parsePositions(config[name], name, known, where)
	}

	return parsed
}

/**
 * One AC's fan and swing settings: its `devices` entry (by device ID, else room name), then the global ones, then the
 * defaults; swing positions from the config, else everything Sensibo lists for the mode
 * @param   {{fanSwing?: FanSwingSettings, deviceFanSwing?: {room: string, settings: FanSwingSettings}[]}}  platform
 * @param   {any}  device  the device from the Sensibo response
 * @returns {FanSwing}
 */
export function resolveFanSwing(platform, device) {
	const roomName = device.room?.name ?? device.roomName
	const entries = platform.deviceFanSwing ?? []
	// A device ID entry wins over a room name entry, since two ACs can share a room name
	const entry = (entries.find(candidate => {
		return candidate.room === device.id
	}) ?? entries.find(candidate => {
		return candidate.room === roomName
	}))?.settings ?? {}
	const global = platform.fanSwing ?? {}
	const configured = {
		vertical: entry.verticalSwing ?? null,
		horizontal: entry.horizontalSwing ?? null
	}
	/** @type {FanSwing['positions']} */
	const positions = {}

	for (const [key, modeCapabilities] of Object.entries(device.remoteCapabilities?.modes ?? {})) {
		positions[key.toUpperCase()] = {
			vertical: configured.vertical ?? [...(modeCapabilities?.swing ?? [])],
			horizontal: configured.horizontal ?? [...(modeCapabilities?.horizontalSwing ?? [])]
		}
	}

	return {
		autoFanSpeed: entry.autoFanSpeed ?? global.autoFanSpeed ?? 'manual',
		autoSwing: entry.autoSwing ?? global.autoSwing ?? false,
		positions,
		configured
	}
}

/**
 * Whether HomeKit shows a swing control for this axis: not when the config says the AC has no such louver, or lists
 * positions without the full range HomeKit's on/off swing stands for
 * @param   {undefined|FanSwing}        fanSwing
 * @param   {'vertical'|'horizontal'}  axis
 * @returns {boolean}
 */
export function homeKitSwing(fanSwing, axis) {
	const configured = fanSwing?.configured[axis] ?? null

	return configured === null || (configured !== false && configured.includes('rangeFull'))
}

/**
 * The vertical position AUTO sends in `mode` with autoSwing: down when heating, up when cooling, else the nearest listed
 * position on the same side; null when the AC takes none of them
 * @param   {string}     mode
 * @param   {Positions}  vertical  the positions the AC takes in that mode
 * @returns {null|string}
 */
export function autoSwingPosition(mode, vertical) {
	if (!vertical) {
		return null
	}

	return (AUTO_POSITIONS[mode] ?? []).find(position => {
		return vertical.includes(position)
	}) ?? null
}

/**
 * The fan level for a fast start: 'high', else the highest level that is not auto
 * @param   {undefined|string[]}  fanLevels  the mode's fan levels, as Sensibo lists them (lowest first)
 * @returns {null|string}
 */
export function fastFanLevel(fanLevels) {
	const levels = (fanLevels ?? []).filter(level => {
		return level !== 'auto'
	})

	return levels.includes('high') ? 'high' : levels.at(-1) ?? null
}

/**
 * The fan level sent instead of 'auto' while Climate React as auto runs AUTO: 'low' (quiet), else the lowest level that
 * is not auto; null when the mode has no other level
 * @param   {undefined|string[]}  fanLevels  the mode's fan levels, as Sensibo lists them (lowest first)
 * @returns {null|string}
 */
export function quietFanLevel(fanLevels) {
	const levels = (fanLevels ?? []).filter(level => {
		return level !== 'auto'
	})

	return levels.includes('low') ? 'low' : levels[0] ?? null
}

/**
 * AUTO's fan level for a run (autoFanSpeed): none with "manual" (the AC keeps the user's level), low with "quiet", and
 * with "fast" high when the room is more than FAST_DISTANCE from the target at the run's start, else low
 * @param   {'manual'|'quiet'|'fast'}  autoFanSpeed
 * @param   {undefined|string[]}       fanLevels  the mode's fan levels, as Sensibo lists them (lowest first)
 * @param   {number}                   room       the latest reading, °C (NaN when there is none)
 * @param   {number}                   target
 * @returns {null|string}              null: leave the fan as it is
 */
export function autoFanLevel(autoFanSpeed, fanLevels, room, target) {
	if (!fanLevels || autoFanSpeed === 'manual') {
		return null
	}

	const far = autoFanSpeed === 'fast' && Number.isFinite(room) && Math.abs(room - target) > FAST_DISTANCE

	return far ? fastFanLevel(fanLevels) : quietFanLevel(fanLevels)
}

/**
 * Removes from a command, or a Climate React state, every swing field the AC does not take in that mode: a field for
 * an axis the config says the AC lacks, and a position not in its list. 3D swing values ('horizontal', 'both') ride on
 * `swing` and also need the horizontal louver.
 * @param   {{fanSwing?: FanSwing}}  device
 * @param   {string}                 mode    the command's mode, any case
 * @param   {Object}                 fields  the command or state, changed in place
 * @returns {Object}                         fields
 */
export function gateSwingFields(device, mode, fields) {
	const positions = typeof mode === 'string' ? device.fanSwing?.positions[mode.toUpperCase()] : null

	if (!positions || !fields) {
		return fields
	}

	if ('swing' in fields) {
		const value = fields.swing
		const needsHorizontal = value === 'horizontal' || value === 'both'

		if (!positions.vertical || !positions.vertical.includes(value) || (needsHorizontal && !positions.horizontal)) {
			delete fields.swing
		}
	}

	if ('horizontalSwing' in fields && (!positions.horizontal || !positions.horizontal.includes(fields.horizontalSwing))) {
		delete fields.horizontalSwing
	}

	return fields
}
