// Sensibo keeps returning a pod that lost Wi-Fi or power, with its last readings frozen and acState.timestamp set to
// the response time. A pod counts as offline when Sensibo says so, or when its reading is older than this.
export const STALE_READING_MILLISECONDS = 15 * 60 * 1000
// Sensibo reports a healthy pod as not alive for a moment now and then. Not alive counts at once only when Sensibo has
// not heard from the pod for longer than this; otherwise a pod is offline after this many offline fetches in a row.
const NOT_ALIVE_AT_ONCE_SECONDS = 180
const OFFLINE_FETCHES = 2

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
	const isAlive = device.connectionStatus?.isAlive

	if (isAlive === false) {
		return `Sensibo reports it is not connected, ${ageText}`
	}

	// A pod Sensibo calls alive but that has no reading time yet is trusted
	if (age === null) {
		return isAlive === true ? null : 'no reading'
	}

	return age > STALE_READING_MILLISECONDS ? ageText : null
}

/**
 * Whether an offline pod counts as offline from this fetch alone: its reading is stale, which already means a long
 * outage, or Sensibo has not heard from it for a while
 * @param   {import("../types.js").Device}  device  the device from the Sensibo response
 * @param   {number}                         now     epoch milliseconds
 * @returns {boolean}
 */
function offlineAtOnce(device, now) {
	const age = readingAge(device, now)
	const lastSeen = device.connectionStatus?.lastSeen?.secondsAgo

	return (age !== null && age > STALE_READING_MILLISECONDS)
		|| (device.connectionStatus?.isAlive === false && typeof lastSeen === 'number' && lastSeen > NOT_ALIVE_AT_ONCE_SECONDS)
}

/**
 * Records which pods are offline after a fetch, logging once when a pod goes offline and once when it is back. A pod
 * that only looks offline briefly (see offlineAtOnce) is offline after OFFLINE_FETCHES offline fetches in a row.
 * @param   {Object}                          platform
 * @param   {import("../types.js").Device[]}  devices   the devices from the Sensibo response
 * @param   {number}                          now       epoch milliseconds
 * @returns {void}
 */
export function updatePodConnections(platform, devices, now) {
	platform.offlinePods ??= new Map()
	// Pods seen offline at the last fetches but not yet counted as offline: id -> offline fetches in a row
	platform.offlinePodSuspects ??= new Map()

	for (const device of devices) {
		const reason = podOfflineReason(device, now)
		const name = device.room?.name ?? device.id
		const wasOffline = platform.offlinePods.has(device.id)

		if (reason === null) {
			platform.offlinePodSuspects.delete(device.id)

			if (wasOffline) {
				platform.offlinePods.delete(device.id)
				platform.log.info(`${name} - the Sensibo pod is back online, its readings are shown again`)
				platform.historyRecorder?.recordConnection(device.id, true, null)
			}

			continue
		}

		if (!wasOffline) {
			const fetches = (platform.offlinePodSuspects.get(device.id) ?? 0) + 1

			if (fetches < OFFLINE_FETCHES && !offlineAtOnce(device, now)) {
				platform.offlinePodSuspects.set(device.id, fetches)

				continue
			}

			platform.offlinePodSuspects.delete(device.id)
			platform.log.warn(`${name} - the Sensibo pod is offline (${reason}), HomeKit shows its readings as No Response until it is back`)
			platform.historyRecorder?.recordConnection(device.id, false, reason)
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
