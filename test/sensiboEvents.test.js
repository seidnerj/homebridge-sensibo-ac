import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
	eventKey, selectNewEvents
} from '../sensibo/sensiboEvents.js'

/**
 * An event shaped like Sensibo's /events entries (6 Dec 2026 probe)
 * @param   {string}       timestamp
 * @param   {number}       eventKind
 * @param   {string|null}  requestId
 * @returns {object}
 */
function event(timestamp, eventKind, requestId) {
	return {
		objectId: 'pod1',
		objectKind: 'device',
		eventKind,
		timestamp,
		details: requestId ? { requestId } : {},
		eventDescription: 'ac state changed'
	}
}

const a = event('2026-12-06T06:40:14Z', 1000000, 'U2xJHpKpwz')
const b = event('2026-12-06T06:41:00Z', 1000000, 'Q9')
const c = event('2026-12-06T06:41:00Z', 3000000, null)

test('eventKey joins time, kind and request id', () => {
	assert.equal(eventKey(a), '2026-12-06T06:40:14Z|1000000|U2xJHpKpwz')
	assert.equal(eventKey(c), '2026-12-06T06:41:00Z|3000000|')
})

test('first call returns all, oldest first', () => {
	const {
		fresh, cursor
	} = selectNewEvents([c, b, a], null)

	assert.deepEqual(fresh, [a, b, c])
	assert.deepEqual(cursor, {
		time: '2026-12-06T06:41:00Z',
		since: '2026-12-05T06:41:00.000Z',
		keys: [eventKey(a), eventKey(b), eventKey(c)]
	})
})

test('second call with the cursor returns only newer events', () => {
	const first = selectNewEvents([b, a], null)
	const d = event('2026-12-06T07:00:00Z', 1000000, 'Z1')
	const { fresh } = selectNewEvents([d, b, a], first.cursor)

	assert.deepEqual(fresh, [d])
})

test('same-second events with different keys are both kept; a repeat of one is not', () => {
	const first = selectNewEvents([b, a], null)
	const {
		fresh, cursor
	} = selectNewEvents([c, b, a], first.cursor)

	assert.deepEqual(fresh, [c])
	assert.deepEqual(cursor.keys, [eventKey(a), eventKey(b), eventKey(c)])
	assert.deepEqual(selectNewEvents([c, b, a], cursor).fresh, [])
})

test('an event listed after newer ones were recorded is recorded once, and the cursor keeps the newest time', () => {
	const first = selectNewEvents([b, a], null)
	const late = event('2026-12-06T06:30:00Z', 1000000, 'LATE')
	const {
		fresh, cursor
	} = selectNewEvents([b, a, late], first.cursor)

	assert.deepEqual(fresh, [late])
	assert.equal(cursor.time, '2026-12-06T06:41:00Z')
	assert.deepEqual(selectNewEvents([b, a, late], cursor).fresh, [])
})

test('an event older than the remembered window counts as recorded', () => {
	const first = selectNewEvents([b], null)
	const old = event('2026-12-05T06:00:00Z', 1000000, 'OLD')

	assert.deepEqual(selectNewEvents([b, old], first.cursor).fresh, [])
})

test('keys older than the window are forgotten as newer events come', () => {
	const first = selectNewEvents([a], null)
	const nextDay = event('2026-12-07T08:00:00Z', 1000000, 'N')
	const { cursor } = selectNewEvents([nextDay, a], first.cursor)

	assert.deepEqual(cursor.keys, [eventKey(nextDay)])
	assert.equal(cursor.since, '2026-12-06T08:00:00.000Z')
	assert.deepEqual(selectNewEvents([nextDay, a], cursor).fresh, [])
})

test('a cursor saved before since existed keeps its meaning: earlier events count as recorded', () => {
	const legacy = {
		time: '2026-12-06T06:41:00Z',
		keys: [eventKey(b)]
	}
	const {
		fresh, cursor
	} = selectNewEvents([c, b, a], legacy)

	assert.deepEqual(fresh, [c])
	assert.equal(cursor.since, '2026-12-06T06:41:00.000Z')
	assert.deepEqual(cursor.keys, [eventKey(b), eventKey(c)])
})

test('at most 500 keys are kept, and the forgotten ones count as recorded', () => {
	const many = Array.from({ length: 600 }, (_, i) => {
		return event(new Date(Date.parse('2026-12-06T00:00:00Z') + i * 1000).toISOString(), 1000000, `R${i}`)
	})
	const { cursor } = selectNewEvents(many, null)

	assert.equal(cursor.keys.length, 500)
	assert.equal(cursor.keys[0], eventKey(many[100]))
	assert.deepEqual(selectNewEvents(many, cursor).fresh, [])
})

test('unsorted input is sorted by timestamp', () => {
	const d = event('2026-12-06T07:00:00Z', 1000000, 'Z1')

	assert.deepEqual(selectNewEvents([b, d, a], null).fresh.map(eventKey), [a, b, d].map(eventKey))
})

test('no events keeps the cursor', () => {
	const cursor = {
		time: '2026-12-06T06:41:00Z',
		keys: [eventKey(b)]
	}

	assert.deepEqual(selectNewEvents([], cursor), {
		fresh: [],
		cursor
	})
})
