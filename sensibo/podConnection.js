// Sensibo keeps returning a pod that lost Wi-Fi or power, with its last readings frozen and acState.timestamp set to
// the response time. A pod counts as offline when Sensibo says so, or when its reading is older than this.
export const STALE_READING_MILLISECONDS = 15 * 60 * 1000
// Sensibo reports a healthy pod as not alive for a moment now and then. Not alive counts at once only when Sensibo has
// not heard from the pod for longer than this; otherwise a pod is offline after this many offline fetches in a row.
const NOT_ALIVE_AT_ONCE_SECONDS = 180
const OFFLINE_FETCHES = 2

// A pod's first readings after it reconnects are 2 to 5 degrees off and settle over 20 to 75 minutes (8 Dec: 0.8 °C low
// after 30 minutes, 0.3 °C after 50): they are hidden from HomeKit and AUTO for this long after every reconnect. With 30
// minutes, AUTO read the rest of the climb as the room warming and armed COOL (test/autoPodOutage.test.js)
export const SETTLE_MILLISECONDS = 60 * 60 * 1000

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
 * What Sensibo itself says about a pod's connection: when it last heard from it and, only while the pod is dead, why.
 * Sensibo stops reporting the reasons once the pod is back, so they are kept when it goes offline. Each field is left
 * out when Sensibo did not give it in the expected shape.
 * @param   {import("../types.js").Device}  device  the device from the Sensibo response
 * @returns {import("../types.js").SensiboConnectionDetails}
 */
export function sensiboConnectionDetails(device) {
	const lastSeen = device.connectionStatus?.lastSeen?.time
	const deadReasons = device.connectionStatus?.deadReasons

	return {
		...(typeof lastSeen === 'string' ? { lastSeen } : {}),
		...(Array.isArray(deadReasons) ? { deadReasons } : {})
	}
}

/**
 * The offline warning's reason with Sensibo's own details appended
 * @param   {string}                                             reason
 * @param   {import("../types.js").SensiboConnectionDetails}  details
 * @returns {string}
 */
function describeOffline(reason, details) {
	const lastSeen = details.lastSeen === undefined ? '' : `, last seen ${details.lastSeen}`
	const deadReasons = details.deadReasons?.length ? `, dead reasons: ${details.deadReasons.join(', ')}` : ''

	return `${reason}${lastSeen}${deadReasons}`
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
 * Records which pods are offline after a fetch, logging once when a pod goes offline, once when it is back and once
 * when its readings have settled, SETTLE_MILLISECONDS later (the first fetch at or after that). A pod that only looks
 * offline briefly (see offlineAtOnce) is offline after OFFLINE_FETCHES offline fetches in a row.
 * @param   {Object}                          platform
 * @param   {import("../types.js").Device[]}  devices   the devices from the Sensibo response
 * @param   {number}                          now       epoch milliseconds
 * @returns {void}
 */
export function updatePodConnections(platform, devices, now) {
	platform.offlinePods ??= new Map()
	// Pods seen offline at the last fetches but not yet counted as offline: id -> offline fetches in a row
	platform.offlinePodSuspects ??= new Map()
	// Pods back online whose readings are still settling: id -> epoch milliseconds the window ends. Saved with the
	// cached state, so a restart keeps the window.
	const settleUntil = platform.cachedState.settleUntil ??= {}

	for (const device of devices) {
		const reason = podOfflineReason(device, now)
		const name = device.room?.name ?? device.id
		const wasOffline = platform.offlinePods.has(device.id)

		if (reason === null) {
			platform.offlinePodSuspects.delete(device.id)

			if (wasOffline) {
				platform.offlinePods.delete(device.id)
				settleUntil[device.id] = now + SETTLE_MILLISECONDS
				platform.log.info(`${name} - the Sensibo pod is back online, its readings are shown again in ${SETTLE_MILLISECONDS / 60000} min`)
				platform.historyRecorder?.recordConnection(device.id, true, 'settling', {})
			} else if (device.id in settleUntil && now >= settleUntil[device.id]) {
				delete settleUntil[device.id]
				platform.log.info(`${name} - the Sensibo pod's readings have settled and are shown again`)
				platform.historyRecorder?.recordConnection(device.id, true, null, {})
			}

			continue
		}

		if (!wasOffline) {
			const fetches = (platform.offlinePodSuspects.get(device.id) ?? 0) + 1

			if (fetches < OFFLINE_FETCHES && !offlineAtOnce(device, now)) {
				platform.offlinePodSuspects.set(device.id, fetches)

				continue
			}

			const details = sensiboConnectionDetails(device)

			platform.offlinePodSuspects.delete(device.id)
			platform.log.warn(`${name} - the Sensibo pod is offline (${describeOffline(reason, details)}), HomeKit shows its readings as No Response until it is back`)
			platform.historyRecorder?.recordConnection(device.id, false, reason, details)
			// Offline again while settling: the window starts over from the next reconnect
			delete settleUntil[device.id]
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

/**
 * Whether the pod was back online at the last fetch but its readings are still settling (see SETTLE_MILLISECONDS).
 * Its readings are then treated as an offline pod's.
 * @param   {Object}  platform
 * @param   {string}  id        the device id
 * @returns {boolean}
 */
export function isPodSettling(platform, id) {
	return id in (platform.cachedState?.settleUntil ?? {})
}

/**
 * Whether the pod's readings cannot be shown or acted on: it is offline, or back but still settling
 * @param   {Object}  platform
 * @param   {string}  id        the device id
 * @returns {boolean}
 */
export function podReadingsHidden(platform, id) {
	return isPodOffline(platform, id) || isPodSettling(platform, id)
}
