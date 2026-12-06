/**
 * @typedef {object} EventCursor
 * @property {string}   time  the latest event timestamp recorded
 * @property {string[]} keys  the keys of every event recorded at that timestamp
 */

/**
 * Identifies a Sensibo /events entry: events carry no id of their own, but an AC state change's requestId is the id of
 * its /acStates entry, and time plus kind tells the rest apart
 * @param   {{timestamp: string, eventKind: number, details?: {requestId?: string}}}  event
 * @returns {string}
 */
export function eventKey(event) {
	return `${event.timestamp}|${event.eventKind}|${event.details?.requestId ?? ''}`
}

/**
 * The events not recorded yet, oldest first, and the cursor after recording them. Sensibo returns its log newest
 * first; an event at or before the cursor's time is new only if its key was not seen at that time.
 * @param   {Array<{timestamp: string, eventKind: number, details?: object}>}  events
 * @param   {EventCursor | null}  cursor
 * @returns {{fresh: object[], cursor: EventCursor | null}}
 */
export function selectNewEvents(events, cursor) {
	// Reversed first: Sensibo lists newest first, so events in the same second keep their real order after the stable sort
	const sorted = [...events].reverse().sort((left, right) => {
		return Date.parse(left.timestamp) - Date.parse(right.timestamp)
	})
	const seen = new Set(cursor?.keys ?? [])
	const after = cursor ? Date.parse(cursor.time) : -Infinity
	const fresh = sorted.filter(event => {
		const time = Date.parse(event.timestamp)

		return time > after || (time === after && !seen.has(eventKey(event)))
	})

	if (fresh.length === 0) {
		return {
			fresh,
			cursor
		}
	}

	const time = fresh[fresh.length - 1].timestamp
	const atTime = sorted.filter(event => {
		return event.timestamp === time
	}).map(eventKey)
	const keys = time === cursor?.time ? [...new Set([...cursor.keys, ...atTime])] : atTime

	return {
		fresh,
		cursor: {
			time,
			keys
		}
	}
}
