// Sensibo keeps returning a pod that lost Wi-Fi or power, with its last readings frozen and acState.timestamp set to
// the response time. A pod counts as offline when Sensibo says so, or when its reading is older than this.
export const STALE_READING_MILLISECONDS = 15 * 60 * 1000

/**
 * How old the pod's latest reading is, or null when it has none
 * @param   {import("../types.js").Device}  device  the device from the Sensibo response
 * @param   {number}                         now     epoch milliseconds
 * @returns {null|number}                            milliseconds
 */
function readingAge(device, now) {
	const time = device.measurements?.time

	// secondsAgo is counted by Sensibo when it answers, so a wrong clock on the Homebridge host does not matter
	if (typeof time?.secondsAgo === 'number') {
		return time.secondsAgo * 1000
	}

	const parsed = Date.parse(time?.time)

	return Number.isNaN(parsed) ? null : now - parsed
}

/**
 * Why the pod's readings cannot be trusted, or null when they can
 * @param   {import("../types.js").Device}  device  the device from the Sensibo response
 * @param   {number}                         now     epoch milliseconds
 * @returns {null|string}
 */
export function podOfflineReason(device, now) {
	const age = readingAge(device, now)
	const ageText = age === null ? 'no reading' : `reading ${Math.round(age / 60000)} min old`

	if (device.connectionStatus?.isAlive === false) {
		return `Sensibo reports it is not connected, ${ageText}`
	}

	if (age === null) {
		return 'no reading'
	}

	return age > STALE_READING_MILLISECONDS ? ageText : null
}

/**
 * Records which pods are offline after a fetch, logging once when a pod goes offline and once when it is back
 * @param   {Object}                          platform
 * @param   {import("../types.js").Device[]}  devices   the devices from the Sensibo response
 * @param   {number}                          now       epoch milliseconds
 * @returns {void}
 */
export function updatePodConnections(platform, devices, now) {
	platform.offlinePods ??= new Map()

	for (const device of devices) {
		const reason = podOfflineReason(device, now)
		const name = device.room?.name ?? device.id
		const wasOffline = platform.offlinePods.has(device.id)

		if (reason === null) {
			if (wasOffline) {
				platform.offlinePods.delete(device.id)
				platform.log.info(`${name} - the Sensibo pod is back online, its readings are shown again`)
			}

			continue
		}

		if (!wasOffline) {
			platform.log.warn(`${name} - the Sensibo pod is offline (${reason}), HomeKit shows its readings as No Response until it is back`)
		}

		platform.offlinePods.set(device.id, reason)
	}
}

/**
 * Whether the pod was offline at the last fetch
 * @param   {Object}  platform
 * @param   {string}  id        the device id
 * @returns {boolean}
 */
export function isPodOffline(platform, id) {
	return platform.offlinePods?.has(id) ?? false
}
