/**
 * @typedef {object} EventCursor
 * @property {string}         time    the latest event timestamp recorded
 * @property {string | null}  [since] keys holds every recorded event from this time on; an event before it counts as
 *   recorded. Unset in cursors saved by earlier releases, which kept only the keys at `time`: since is then `time`.
 * @property {string[]}       keys    the keys of the events recorded from since on, oldest first
 */

// Sensibo can list an event after newer ones were recorded (stamped earlier than them): an event up to this long before
// the newest recorded one is still recorded if its key is new
const BACKDATE_WINDOW_MILLISECONDS = 24 * 60 * 60 * 1000
// At most this many keys are kept per pod; the oldest go first and move since past them
const MAX_KEYS = 500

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
 * @param   {string}  key
 * @returns {number}  the key's event time, epoch milliseconds
 */
function keyTime(key) {
	return Date.parse(key.slice(0, key.indexOf('|')))
}

/**
 * The events not recorded yet, oldest first, and the cursor after recording them. An event is new when its key was not
 * recorded, however it sits in time against the newest one, unless it is older than the keys the cursor remembers.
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
	const sinceText = cursor ? cursor.since === undefined ? cursor.time : cursor.since : null
	const since = sinceText === null ? -Infinity : Date.parse(sinceText)
	const fresh = sorted.filter(event => {
		return Date.parse(event.timestamp) >= since && !seen.has(eventKey(event))
	})

	if (fresh.length === 0) {
		return {
			fresh,
			cursor
		}
	}

	const newest = fresh[fresh.length - 1].timestamp
	const time = cursor && Date.parse(cursor.time) > Date.parse(newest) ? cursor.time : newest
	let floor = Math.max(since, Date.parse(time) - BACKDATE_WINDOW_MILLISECONDS)
	let keys = [...new Set([...(cursor?.keys ?? []), ...fresh.map(eventKey)])].sort((left, right) => {
		return keyTime(left) - keyTime(right)
	})

	if (keys.length > MAX_KEYS) {
		floor = Math.max(floor, keyTime(keys[keys.length - MAX_KEYS - 1]) + 1)
	}

	keys = keys.filter(key => {
		return keyTime(key) >= floor
	})

	return {
		fresh,
		cursor: {
			time,
			since: new Date(floor).toISOString(),
			keys
		}
	}
}
