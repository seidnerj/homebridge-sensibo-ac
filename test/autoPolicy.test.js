import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
	climateReactMatches, climateReactStates, currentEstimate, initialMemory, lastMode, legacyDirection, migrateMemory, persistedMemory,
	resumeAfterOutage, startAllowed, step
} from '../homekit/autoPolicy.js'
import { climateReactThresholds } from '../homekit/climateReactThresholds.js'

const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
const NOW = Date.parse('2026-12-05T10:00:00Z')
const READING = 90 * 1000
const settings = {
	thresholds: {
		usesFahrenheit: false,
		overshoot: 1,
		restartDrift: 0,
		offset: 0
	},
	shortTermRun: false,
	// Rev 14 item 43: off in alpha.18
	sharedOutdoorUnit: false,
	// Rev 19 item 77 (Jonathan's decision A.1): force-off armed for lost stops, force-start log-only
	armForces: {
		off: true,
		start: false
	}
}
// With the shared outdoor unit rule on (item 40, behind the flag)
const shared = {
	...settings,
	sharedOutdoorUnit: true
}
// Both force-sends armed (force-start waits for a night of alpha.18 logs)
const armed = {
	...settings,
	armForces: {
		off: true,
		start: true
	}
}
// Both force-sends log-only (alpha.18 before rev 19 item 77)
const logOnly = {
	...settings,
	armForces: {
		off: false,
		start: false
	}
}

/**
 * An observation at `time`, AC off and Climate React off unless overridden
 * @param {number} time
 * @param {Object} overrides
 * @returns {import('../homekit/autoPolicy.js').Observation}
 */
function observation(time, overrides) {
	return {
		active: true,
		auto: true,
		manualMode: null,
		target: 25,
		room: 25,
		readingTime: time,
		userTransition: false,
		otherPods: [],
		stopOnlyRejected: false,
		...overrides,
		reported: {
			on: false,
			mode: 'COOL',
			climateReact: null,
			// As the setup says, unless a test says otherwise (a setup the caller cannot read reports null)
			climateReactEnabled: !!overrides.reported?.climateReact?.enabled,
			...overrides.reported
		}
	}
}

/**
 * The setup Sensibo holds once a wanted Climate React lands (rev 15 item 54b)
 * @param {import('../homekit/autoPolicy.js').WantedClimateReact} wanted
 * @returns {import('../homekit/autoPolicy.js').ClimateReactSetup}
 */
function held(wanted) {
	return {
		enabled: wanted.enabled,
		low: wanted.low,
		high: wanted.high,
		...climateReactStates(wanted),
		direction: wanted.direction
	}
}

/**
 * The setup Sensibo holds for ARMED(direction) at `target` (stop-only while the gap blocks it)
 * @param {'COOL'|'HEAT'} direction
 * @param {number} target
 * @param {boolean} stopOnly
 * @returns {import('../homekit/autoPolicy.js').ClimateReactSetup}
 */
function armedSetup(direction, target, stopOnly) {
	const {
		low, high
	} = climateReactThresholds(direction, target, settings.thresholds)

	return held({
		enabled: true,
		direction,
		stopOnly,
		low,
		high
	})
}

/**
 * A fresh estimate formed at `time`
 * @param {number} base
 * @param {number} sigma
 * @param {number} time
 * @returns {import('../homekit/baseTemperature.js').BaseEstimate}
 */
function estimate(base, sigma, time) {
	return {
		base,
		sigma,
		statVariance: sigma ** 2,
		tauTerm: 0,
		slope: 0,
		time,
		paused: 0,
		source: 'level',
		segmentStart: time
	}
}

/**
 * Memory in a phase, with overrides
 * @param {Object} overrides
 * @returns {import('../homekit/autoPolicy.js').Memory}
 */
function memoryWith(overrides) {
	return {
		...initialMemory(null),
		...overrides
	}
}

/**
 * Step every 90 s from `from` to `to`, with the observation `at(time)` returns
 * @param {import('../homekit/autoPolicy.js').Memory} memory
 * @param {number} from
 * @param {number} to
 * @param {(time: number) => Object} at
 * @param {Object} options
 * @returns {{memory: Object, wanted: Object, events: Object[], history: {time: number, memory: Object, wanted: Object, events: Object[]}[]}}
 */
function run(memory, from, to, at, options) {
	let current = memory
	let result = null
	const history = []

	for (let time = from; time <= to; time += READING) {
		result = step(current, observation(time, at(time)), options, time)
		current = result.memory
		history.push({
			time,
			...result
		})
	}

	return {
		...result,
		history
	}
}

/**
 * Readings from `from` to `to` moving at `slope` °C/h from `start`
 * @param {number} start
 * @param {number} slope
 * @param {number} from
 * @returns {(time: number) => number}
 */
function ramp(start, slope, from) {
	return time => {
		return start + slope * (time - from) / HOUR
	}
}

test('migration: HEAT/COOL becomes ARMED, null UNDECIDED, and invalid timers count as expired', () => {
	assert.equal(migrateMemory(undefined, 'HEAT', null, NOW).phase, 'ARMED')
	assert.equal(migrateMemory(undefined, 'HEAT', null, NOW).direction, 'HEAT')
	assert.equal(migrateMemory(undefined, 'COOL', null, NOW).direction, 'COOL')
	assert.equal(migrateMemory(undefined, null, null, NOW).phase, 'UNDECIDED')
	assert.equal(migrateMemory({ version: 7 }, null, null, NOW).phase, 'UNDECIDED')
	assert.equal(migrateMemory({
		version: 1,
		phase: 'BOGUS'
	}, 'COOL', null, NOW).phase, 'ARMED')

	const migrated = migrateMemory({
		version: 1,
		phase: 'HELD',
		direction: 'HEAT',
		heldUntil: 'tomorrow',
		cooldownUntil: { COOL: Number.NaN },
		lastRunEnd: null,
		estimates: 'none'
	}, null, null, NOW)

	assert.equal(migrated.phase, 'HELD')
	assert.equal(migrated.heldUntil, null)
	assert.deepEqual(migrated.cooldownUntil, {
		COOL: null,
		HEAT: null
	})
	assert.deepEqual(migrated.lastRunEnd, {
		COOL: null,
		HEAT: null
	})
	assert.deepEqual(migrated.estimates, [])
	assert.equal(migrateMemory({
		version: 1,
		phase: 'ARMED',
		direction: null
	}, null, null, NOW).phase, 'UNDECIDED')
	assert.equal(migrateMemory({
		version: 1,
		phase: 'RUN',
		direction: 'HEAT',
		run: null
	}, null, null, NOW).phase, 'ARMED')
	// Plain JSON survives a round trip
	assert.deepEqual(JSON.parse(JSON.stringify(migrated)), migrated)

	// An expired-by-invalidity heldUntil ends HELD at once
	const result = step(migrated, observation(NOW, { room: 25.5 }), settings, NOW)

	assert.equal(result.memory.phase, 'ARMED')
	assert.equal(result.memory.direction, 'HEAT')
})

test('legacyDirection keeps state.direction meaningful for a rollback', () => {
	assert.equal(legacyDirection(memoryWith({
		phase: 'ARMED',
		direction: 'COOL'
	})), 'COOL')
	assert.equal(legacyDirection(memoryWith({
		phase: 'HELD',
		direction: 'HEAT'
	})), 'HEAT')
	assert.equal(legacyDirection(memoryWith({ phase: 'REST' })), null)
	assert.equal(legacyDirection(memoryWith({ phase: 'UNDECIDED' })), null)
})

test('step does not modify the memory it is given', () => {
	const memory = memoryWith({
		phase: 'ARMED',
		direction: 'HEAT'
	})
	const copy = structuredClone(memory)

	step(memory, observation(NOW, { room: 23 }), settings, NOW)
	assert.deepEqual(memory, copy)
})

/**
 * Freeze value and everything it holds: in an ES module (strict mode), any write into it then throws
 * @template T
 * @param {T} value
 * @returns {T}
 */
function deepFreeze(value) {
	if (value && typeof value === 'object') {
		Object.freeze(value)

		for (const child of Object.values(value)) {
			deepFreeze(child)
		}
	}

	return value
}

/**
 * Step through `script` twice: once from deep-frozen memory (every memory step returns is frozen before the next step,
 * so a write into anything the caller handed in throws), once the way step copied its memory before (a deep clone of
 * every input); both must return the same memory, wanted and events at every step. A script entry with `resume` calls
 * resumeAfterOutage first.
 * @param {import('../homekit/autoPolicy.js').Memory} memory
 * @param {{time: number, observation: Object, resume?: boolean}[]} script
 * @param {import('../homekit/autoPolicy.js').Settings} stepSettings
 * @returns {{memory: import('../homekit/autoPolicy.js').Memory, events: Object[]}}  the last memory, and every event
 */
function frozenRun(memory, script, stepSettings) {
	let frozen = deepFreeze(structuredClone(memory))
	let reference = structuredClone(memory)
	const events = []

	for (const {
		time, observation: seen, resume
	} of script) {
		if (resume) {
			frozen = deepFreeze(resumeAfterOutage(frozen, time))
			reference = resumeAfterOutage(structuredClone(reference), time)
		}

		const result = step(frozen, seen, stepSettings, time)
		const expected = step(structuredClone(reference), seen, stepSettings, time)

		assert.deepEqual(result, expected)
		frozen = deepFreeze(result.memory)
		reference = expected.memory
		events.push(...result.events)
	}

	return {
		memory: frozen,
		events
	}
}

test('step and resumeAfterOutage never write into the memory they are given, in any phase', () => {
	const stepSettings = {
		...armed,
		shortTermRun: true,
		sharedOutdoorUnit: true
	}
	const heatSetup = armedSetup('HEAT', 25, false)
	const means = [0, 1, 2, 3].map(index => {
		return {
			time: NOW - 4.5 * HOUR + index * 15 * MINUTE,
			value: 22.6 - 0.1 * index
		}
	})
	// Every field populated: mid-way through a HEAT run Climate React started, with an AC-off stretch and estimates
	// from before it
	const memory = memoryWith({
		phase: 'ARMED',
		direction: 'HEAT',
		heldUntil: NOW - HOUR,
		pending: {
			decision: 'HEAT',
			since: NOW - 20 * MINUTE,
			last: NOW - READING,
			stretch: NOW - 5 * HOUR,
			stretches: 1
		},
		cooldownUntil: {
			COOL: NOW + HOUR,
			HEAT: NOW - HOUR
		},
		lastRunEnd: {
			COOL: NOW - 6 * HOUR,
			HEAT: NOW - 5 * HOUR
		},
		runGap: {
			COOL: HOUR,
			HEAT: 15 * MINUTE
		},
		lastRan: {
			COOL: NOW - 6 * HOUR,
			HEAT: NOW - READING
		},
		offStretch: {
			since: NOW - 5 * HOUR,
			bucket: {
				start: NOW - 3.5 * HOUR,
				sum: 44.4,
				count: 2
			},
			low: 22.3,
			high: 22.6,
			highAtLow: 22.6,
			lowAtHigh: 22.6,
			preRunLevel: 22.8,
			means,
			tauMeans: means
		},
		waitSince: NOW - 3 * MINUTE,
		waitWarnedAt: NOW - 2 * HOUR,
		stopOnly: {
			since: NOW - 30 * MINUTE,
			matched: true
		},
		disableSince: NOW - 20 * MINUTE,
		lastUserTransition: NOW - 8 * HOUR,
		license: {
			mode: 'HEAT',
			since: NOW - 8 * HOUR
		},
		lastActive: true,
		activeOffAt: NOW - 10 * HOUR,
		lastStep: NOW - READING,
		readings: Array.from({ length: 20 }, (_, index) => {
			return {
				time: NOW - (20 - index) * READING,
				value: 21.8 + 0.03 * index,
				on: true
			}
		}),
		unseenRunEnd: NOW - 12 * HOUR,
		resumedAt: NOW - 20 * HOUR,
		segment: Array.from({ length: 10 }, (_, index) => {
			return {
				time: NOW - 4 * HOUR + index * READING,
				value: 22.4 - 0.01 * index
			}
		}),
		segmentStart: NOW - 4 * HOUR,
		estimates: [estimate(22, 0.5, NOW - 4.5 * HOUR), estimate(22.2, 0.5, NOW - 4.25 * HOUR), estimate(22.1, 0.4, NOW - 4 * HOUR)].map(made => {
			return {
				...made,
				paused: 20 * MINUTE
			}
		}),
		tauFits: [1.5, 1.8, 2].map((tau, index) => {
			return {
				tau,
				width: 0.3,
				time: NOW - (30 - index) * HOUR,
				since: NOW - (36 - index) * HOUR
			}
		}),
		acRun: {
			mode: 'HEAT',
			started: NOW - 25 * MINUTE,
			since: NOW - 25 * MINUTE,
			startTemperature: 21.8,
			low: 21.8,
			high: 22.4,
			nextCheck: NOW - MINUTE,
			starvedSeen: false
		},
		lastStop: {
			mode: 'HEAT',
			time: NOW - 5 * HOUR,
			temperature: 22.8
		},
		lastForcedOff: NOW - 5 * HOUR
	})
	/** @type {{time: number, observation: Object, resume?: boolean}[]} */
	const script = []
	/**
	 * @param {number} time
	 * @param {Object} overrides
	 * @param {boolean} [resume]
	 */
	const at = (time, overrides, resume) => {
		script.push({
			time,
			observation: observation(time, overrides),
			resume
		})
	}

	// The run goes on (missed start checked, a starved minute, a refresh gap restarting its timing), then Climate React
	// stops it
	for (let k = 0; k <= 12; k++) {
		at(NOW + k * READING, {
			room: 22.4 + 0.03 * k,
			otherPods: k === 4
				? [{
						on: true,
						mode: 'COOL',
						climateReact: null,
						armed: null
					}]
				: [],
			reported: {
				on: true,
				mode: 'HEAT',
				climateReact: heatSetup,
				changedAt: NOW - 25 * MINUTE
			}
		})
	}

	at(NOW + 28 * MINUTE, {
		room: 22.9,
		reported: {
			on: true,
			mode: 'HEAT',
			climateReact: heatSetup,
			changedAt: NOW - 25 * MINUTE
		}
	})

	// The AC off for hours: the stretch's means, estimates, a time constant fit, the user's Active off and back on with a
	// new target, an outage, a reading spike
	for (let time = NOW + 30 * MINUTE; time <= NOW + 4 * HOUR; time += READING) {
		const hours = (time - NOW) / HOUR

		at(time, {
			room: time === NOW + 3.5 * HOUR ? 27.5 : 23 + Math.exp(-hours / 2),
			active: time !== NOW + 2 * HOUR,
			target: time > NOW + 2 * HOUR ? 26 : 25,
			userTransition: time === NOW + 2 * HOUR + READING,
			reported: {
				on: false,
				mode: 'HEAT',
				climateReact: heatSetup,
				changedAt: NOW + 29 * MINUTE
			}
		}, time === NOW + 3 * HOUR)
	}

	// HEAT again
	for (let time = NOW + 4 * HOUR + READING; time <= NOW + 4.5 * HOUR; time += READING) {
		at(time, {
			room: 23.5,
			target: 26,
			reported: {
				on: true,
				mode: 'HEAT',
				climateReact: armedSetup('HEAT', 26, false),
				changedAt: NOW + 4 * HOUR
			}
		})
	}

	const {
		memory: last, events
	} = frozenRun(memory, script, stepSettings)

	// The paths that write into memory ran: the run's end, the stretch's means, new estimates, a user transition
	assert.equal(last.acRun?.mode, 'HEAT')
	assert.ok(last.lastRunEnd.HEAT > NOW)
	assert.ok(last.offStretch.means.length >= 2)
	assert.ok(events.some(event => {
		return event.type === 'estimate'
	}))
	assert.ok(last.lastUserTransition > NOW)
	assert.ok(last.resumedAt === NOW + 3 * HOUR)

	// A RUN lands, then aborts with a cooldown
	const runSettings = {
		...settings,
		shortTermRun: true
	}
	const runSetup = held({
		enabled: true,
		direction: 'COOL',
		stopOnly: true,
		low: 25,
		high: climateReactThresholds('COOL', 25, settings.thresholds).high
	})
	const { memory: ran } = frozenRun({
		...memory,
		phase: 'RUN',
		run: {
			direction: 'COOL',
			start: NOW - 5 * MINUTE,
			preSlope: 0,
			landedAt: null,
			acStart: null,
			acStartTemperature: null,
			resent: false
		},
		acRun: null,
		readings: [],
		pending: null
	}, [{
		time: NOW,
		observation: observation(NOW, {
			room: 27,
			reported: {
				on: true,
				mode: 'COOL',
				climateReact: runSetup
			}
		})
	}, {
		time: NOW + READING,
		observation: observation(NOW + READING, {
			room: 26.9,
			otherPods: [{
				on: true,
				mode: 'HEAT',
				climateReact: null,
				armed: null
			}],
			reported: {
				on: true,
				mode: 'COOL',
				climateReact: runSetup
			}
		})
	}], runSettings)

	assert.equal(ran.phase, 'HELD')
	assert.ok(ran.cooldownUntil.COOL > NOW + READING)

	// A stop-only Climate React Sensibo reports matching, inside the gap
	const { memory: gapped } = frozenRun({
		...memory,
		phase: 'ARMED',
		direction: 'COOL',
		lastRunEnd: {
			COOL: null,
			HEAT: NOW - 10 * MINUTE
		},
		runGap: {
			COOL: null,
			HEAT: null
		},
		license: null,
		stopOnly: {
			since: NOW - 2 * MINUTE,
			matched: false
		},
		acRun: null
	}, [{
		time: NOW,
		observation: observation(NOW, {
			room: 25,
			reported: {
				on: false,
				mode: 'HEAT',
				climateReact: armedSetup('COOL', 25, true)
			}
		})
	}], settings)

	assert.equal(gapped.stopOnly?.matched, true)
})

test('rule 1: not active closes an open RUN, records its end, and wants the AC and Climate React off', () => {
	const memory = memoryWith({
		phase: 'RUN',
		direction: 'HEAT',
		run: {
			direction: 'COOL',
			start: NOW - 5 * MINUTE,
			preSlope: 0,
			landedAt: NOW - 4 * MINUTE,
			acStart: NOW - 3 * MINUTE,
			acStartTemperature: 27,
			resent: false
		},
		lastActive: true
	})
	const result = step(memory, observation(NOW, {
		active: false,
		room: 26.5,
		reported: {
			on: true,
			mode: 'COOL'
		}
	}), settings, NOW)

	assert.equal(result.memory.phase, 'ARMED')
	assert.equal(result.memory.direction, 'HEAT')
	assert.equal(result.memory.run, null)
	assert.equal(result.memory.lastRunEnd.COOL, NOW)
	assert.equal(result.memory.cooldownUntil.COOL, null)
	// Rev 9 item 13: the user's Active off holds the AC off until Sensibo reports it off once, then leaves it alone
	assert.deepEqual(result.wanted.ac, {
		on: false,
		mode: null
	})
	assert.equal(result.wanted.climateReact.enabled, false)

	const after = step(result.memory, observation(NOW + READING, {
		active: false,
		room: 26.4
	}), settings, NOW + READING)

	assert.equal(after.wanted.ac, null)
	assert.equal(after.wanted.climateReact.enabled, false)
	assert.equal(step(after.memory, observation(NOW + 2 * READING, {
		active: false,
		reported: {
			on: true,
			mode: 'HEAT'
		}
	}), settings, NOW + 2 * READING).wanted.ac, null)
})

test('rev 13 item 36: the Active off latch holds until Sensibo reports the AC off and Climate React disabled', () => {
	const latched = step(memoryWith({
		phase: 'ARMED',
		direction: 'HEAT',
		lastActive: true
	}), observation(NOW, {
		active: false,
		reported: {
			on: true,
			mode: 'HEAT',
			climateReactEnabled: true
		}
	}), settings, NOW)

	assert.equal(latched.memory.offLatch, true)

	// Off, but Climate React (a foreign setup, so no shape) is still enabled and would start it again
	const foreign = step(latched.memory, observation(NOW + READING, {
		active: false,
		reported: {
			on: false,
			mode: 'HEAT',
			climateReact: null,
			climateReactEnabled: true
		}
	}), settings, NOW + READING)

	assert.equal(foreign.memory.offLatch, true)
	assert.deepEqual(foreign.wanted.ac, {
		on: false,
		mode: null
	})
	assert.equal(foreign.wanted.climateReact.enabled, false)

	const cleared = step(foreign.memory, observation(NOW + 2 * READING, {
		active: false,
		reported: {
			on: false,
			mode: 'HEAT',
			climateReactEnabled: false
		}
	}), settings, NOW + 2 * READING)

	assert.equal(cleared.memory.offLatch, false)
	assert.equal(cleared.wanted.ac, null)
})

test('not active: a stop lost after the user\'s Active off is looked for for 45 minutes, and forced off (rev 19 item 77)', () => {
	// Sensibo reports off after the Active off, but the AC keeps cooling
	const room = ramp(26, -2, NOW)
	const memory = {
		phase: 'ARMED',
		direction: 'COOL',
		lastActive: true,
		// Where the room settles on its own: above it, so falling 2 °C/h is the AC
		estimates: [estimate(27, 0.3, NOW - 10 * MINUTE)],
		acRun: {
			mode: 'COOL',
			since: NOW - 30 * MINUTE,
			startTemperature: 27,
			low: 26,
			high: 27,
			nextCheck: NOW,
			starvedSeen: false
		}
	}
	/**
	 * @param {Object} options
	 * @param {string} type
	 * @returns {Object[]}  the refreshes with an event of that type
	 */
	const flagged = (options, type) => {
		return run(memoryWith(memory), NOW, NOW + 60 * MINUTE, time => {
			return {
				active: false,
				room: room(time)
			}
		}, options).history.filter(entry => {
			return entry.events.some(event => {
				return event.type === type
			})
		})
	}
	const forced = flagged(settings, 'force')
	const would = flagged(logOnly, 'wouldForce')

	assert.ok(forced.length >= 1 && forced.every(entry => {
		return entry.time - NOW <= 45 * MINUTE && entry.wanted.force === 'off' && entry.wanted.ac === null
	}), JSON.stringify(forced.map(entry => {
		return (entry.time - NOW) / MINUTE
	})))
	assert.ok(would.length >= 1 && would.every(entry => {
		return entry.time - NOW <= 45 * MINUTE && entry.wanted.force === null && entry.wanted.ac === null
	}), JSON.stringify(would.map(entry => {
		return (entry.time - NOW) / MINUTE
	})))
})

test('rule 1: manual COOL/HEAT is left as shipped and becomes the direction AUTO resumes from', () => {
	const result = step(memoryWith({ phase: 'REST' }), observation(NOW, {
		auto: false,
		manualMode: 'COOL'
	}), settings, NOW)

	assert.equal(result.wanted.ac, null)
	assert.equal(result.wanted.climateReact, null)
	assert.equal(result.memory.phase, 'ARMED')
	assert.equal(result.memory.direction, 'COOL')
})

test('rule 2: a user transition with a fresh estimate follows it at once', () => {
	const heat = [estimate(22, 0.3, NOW - 10 * MINUTE)]

	for (const phase of ['ARMED', 'HELD']) {
		const result = step(memoryWith({
			phase,
			direction: 'COOL',
			heldUntil: NOW + 30 * MINUTE,
			estimates: heat
		}), observation(NOW, {
			room: 24,
			userTransition: true
		}), settings, NOW)

		assert.equal(result.memory.phase, 'ARMED', phase)
		assert.equal(result.memory.direction, 'HEAT', phase)
		assert.equal(result.memory.heldUntil, null)
		assert.equal(result.memory.lastUserTransition, NOW)
		// Past start (25). Rev 13 item 35 replaces "on in HEAT within the same refresh": the same refresh wants Climate
		// React set up for HEAT (written first), and the AC starts in HEAT once Sensibo reports that setup
		assert.deepEqual(result.wanted.ac, {
			on: false,
			mode: null
		})
		assert.equal(result.wanted.climateReact.direction, 'HEAT')
		assert.equal(step(result.memory, observation(NOW + READING, {
			room: 24,
			reported: { climateReact: held(result.wanted.climateReact) }
		}), settings, NOW + READING).wanted.ac.mode, 'HEAT')
	}

	const rest = step(memoryWith({
		phase: 'ARMED',
		direction: 'COOL',
		estimates: [estimate(25, 0.2, NOW - 10 * MINUTE)]
	}), observation(NOW, { userTransition: true }), settings, NOW)

	assert.equal(rest.memory.phase, 'REST')
})

test('rule 2: an UNSURE estimate keeps d in ARMED, HELD and RUN, and takes the lean in REST and UNDECIDED', () => {
	const unsure = [estimate(24.4, 0.6, NOW - 10 * MINUTE)]
	const kept = step(memoryWith({
		phase: 'ARMED',
		direction: 'COOL',
		estimates: unsure
	}), observation(NOW, { userTransition: true }), settings, NOW)

	assert.equal(kept.memory.direction, 'COOL')

	for (const phase of ['REST', 'UNDECIDED']) {
		const leaned = step(memoryWith({
			phase,
			estimates: unsure
		}), observation(NOW, { userTransition: true }), settings, NOW)

		assert.equal(leaned.memory.phase, 'ARMED', phase)
		assert.equal(leaned.memory.direction, 'HEAT', phase)
	}

	const fromRun = step(memoryWith({
		phase: 'RUN',
		direction: 'HEAT',
		run: {
			direction: 'COOL',
			start: NOW - 5 * MINUTE,
			preSlope: 0,
			landedAt: null,
			acStart: null,
			acStartTemperature: null,
			resent: false
		},
		estimates: unsure
	}), observation(NOW, {
		room: 26.5,
		userTransition: true
	}), settings, NOW)

	assert.equal(fromRun.memory.phase, 'ARMED')
	assert.equal(fromRun.memory.direction, 'HEAT')
	assert.equal(fromRun.memory.lastRunEnd.COOL, NOW)
})

test('rule 2: with no estimate ARMED keeps d, unless the room guard says reverse; REST uses the room rule', () => {
	const target = step(memoryWith({
		phase: 'ARMED',
		direction: 'HEAT'
	}), observation(NOW, {
		target: 20,
		room: 22,
		userTransition: true
	}), settings, NOW)

	assert.equal(target.memory.direction, 'HEAT')
	// The new target moves Climate React within the same refresh
	assert.equal(target.wanted.climateReact.low, 20)
	assert.equal(target.wanted.climateReact.high, 21)
	assert.equal(target.wanted.ac.on, false)

	// The room rising past 22 (center 20 + HEAT's overshoot 1 + 1) with the AC off for 30 minutes: the guard reverses
	// to COOL
	const rising = run(memoryWith({
		phase: 'ARMED',
		direction: 'HEAT'
	}), NOW - 30 * MINUTE, NOW, time => {
		return {
			target: time === NOW ? 20 : 25,
			room: 22 + (time - NOW + 15 * MINUTE) / HOUR,
			userTransition: time === NOW
		}
	}, settings)

	assert.equal(rising.memory.direction, 'COOL')

	const cold = step(memoryWith({ phase: 'REST' }), observation(NOW, {
		room: 22,
		userTransition: true
	}), settings, NOW)

	assert.equal(cold.memory.phase, 'ARMED')
	assert.equal(cold.memory.direction, 'HEAT')

	const near = step(memoryWith({ phase: 'REST' }), observation(NOW, {
		room: 24.5,
		userTransition: true
	}), settings, NOW)

	assert.equal(near.memory.phase, 'REST')
})

/**
 * Memory with an open RUN(COOL) against ARMED(HEAT)
 * @param {Object} overrides  for the run
 * @param {Object} memory     for the memory
 * @returns {Object}
 */
function inRun(overrides, memory) {
	return memoryWith({
		phase: 'RUN',
		direction: 'HEAT',
		run: {
			direction: 'COOL',
			start: NOW - 10 * MINUTE,
			preSlope: 0,
			landedAt: NOW - 9 * MINUTE,
			acStart: NOW - 8 * MINUTE,
			acStartTemperature: 27.5,
			resent: false,
			...overrides
		},
		...memory
	})
}

// The RUN's Climate React for COOL at target 25: stop-only, stopping at the center
const runCool = held({
	enabled: true,
	direction: 'COOL',
	stopOnly: true,
	low: 25,
	high: 25
})
const runningCool = {
	on: true,
	mode: 'COOL',
	climateReact: runCool
}

test('rule 3: a RUN that reaches the center ends without a cooldown and holds d for an hour', () => {
	const result = step(inRun({}, {}), observation(NOW, {
		room: 24.9,
		reported: runningCool
	}), settings, NOW)

	assert.equal(result.memory.phase, 'HELD')
	assert.equal(result.memory.direction, 'HEAT')
	assert.equal(result.memory.heldUntil, NOW + HOUR)
	assert.equal(result.memory.lastRunEnd.COOL, NOW)
	assert.equal(result.memory.cooldownUntil.COOL, null)
	assert.equal(result.wanted.ac.on, false)
	assert.equal(result.wanted.climateReact.enabled, false)

	// Sensibo reporting off within 0.5 °C of the center is a normal end too
	const nearly = step(inRun({}, {}), observation(NOW, {
		room: 25.4,
		reported: {
			...runningCool,
			on: false
		}
	}), settings, NOW)

	assert.equal(nearly.memory.phase, 'HELD')
	assert.equal(nearly.memory.cooldownUntil.COOL, null)
})

test('rule 3: the cap, another pod heating, Climate React not landing and Sensibo reporting off abort with a 2 h cooldown', () => {
	const cases = [
		[inRun({ start: NOW - 45 * MINUTE }, {}), { reported: runningCool }],
		[inRun({}, {}), {
			reported: runningCool,
			otherPods: [{
				on: true,
				mode: 'HEAT',
				climateReact: null
			}]
		}],
		[inRun({
			start: NOW - 6 * MINUTE,
			landedAt: null,
			acStart: null
		}, {}), {}],
		[inRun({}, {}), {
			reported: {
				...runningCool,
				on: false
			}
		}]
	]

	for (const [memory, overrides] of cases) {
		const result = step(memory, observation(NOW, {
			room: 27,
			...overrides
		}), settings, NOW)

		assert.equal(result.memory.phase, 'HELD', JSON.stringify(result.events))
		assert.equal(result.memory.cooldownUntil.COOL, NOW + 2 * HOUR)
		assert.equal(result.memory.lastRunEnd.COOL, NOW)
	}
})

test('rule 3: no progress sends the start once more at minute 10, then aborts at minute 15', () => {
	const memory = inRun({
		start: NOW - 11 * MINUTE,
		acStart: NOW - 10 * MINUTE,
		acStartTemperature: 27,
		preSlope: -0.6
	}, {})
	// 0.2 °C cooler, but the room was already falling 0.6 °C/h: no progress beyond that
	const resend = step(memory, observation(NOW, {
		room: 26.8,
		reported: runningCool
	}), settings, NOW)

	assert.equal(resend.memory.phase, 'RUN')
	assert.equal(resend.wanted.force, 'start')
	assert.equal(resend.memory.run.resent, true)

	const again = step(resend.memory, observation(NOW + READING, {
		room: 26.8,
		reported: runningCool
	}), settings, NOW + READING)

	assert.equal(again.wanted.force, null)

	const abort = step(again.memory, observation(NOW + 5 * MINUTE, {
		room: 26.7,
		reported: runningCool
	}), settings, NOW + 5 * MINUTE)

	assert.equal(abort.memory.phase, 'HELD')
	assert.equal(abort.memory.cooldownUntil.COOL, NOW + 5 * MINUTE + 2 * HOUR)
})

// Rev 9 item 16 made the COOL estimate stale when RUN(COOL) reached the center (24.9); rev 10 item 23 adds the band
test('rule 3: any end goes to ARMED of a sustained HEAT/COOL decision', () => {
	const result = step(inRun({}, {
		estimates: [estimate(29, 0.3, NOW - 5 * MINUTE)],
		pending: {
			decision: 'COOL',
			since: NOW - 40 * MINUTE
		}
	}), observation(NOW, {
		room: 24.9,
		reported: runningCool
	}), settings, NOW)

	assert.equal(result.memory.phase, 'ARMED')
	assert.equal(result.memory.direction, 'COOL')
})

test('rule 4: HELD ends at heldUntil in ARMED of the sustained decision, else ARMED(d)', () => {
	const held = memoryWith({
		phase: 'HELD',
		direction: 'HEAT',
		heldUntil: NOW + MINUTE
	})

	assert.equal(step(held, observation(NOW, {}), settings, NOW).memory.phase, 'HELD')

	const ended = step(held, observation(NOW + MINUTE, {}), settings, NOW + MINUTE)

	assert.equal(ended.memory.phase, 'ARMED')
	assert.equal(ended.memory.direction, 'HEAT')

	const sustained = step({
		...held,
		estimates: [estimate(29, 0.3, NOW - 5 * MINUTE)],
		pending: {
			decision: 'COOL',
			since: NOW - 40 * MINUTE
		}
	}, observation(NOW + MINUTE, {}), settings, NOW + MINUTE)

	assert.equal(sustained.memory.direction, 'COOL')

	// A heldUntil further away than HELD ever lasts is invalid: expired
	assert.equal(step({
		...held,
		heldUntil: NOW + 5 * HOUR
	}, observation(NOW, {}), settings, NOW).memory.phase, 'ARMED')
})

test('rule 5: the opposite decision switches ARMED only once sustained for 30 minutes', () => {
	const memory = memoryWith({
		phase: 'ARMED',
		direction: 'HEAT',
		estimates: [estimate(28, 0.3, NOW)]
	})
	const result = run(memory, NOW, NOW + 31 * MINUTE, () => {
		return { room: 25.5 }
	}, settings)
	const switched = result.history.find(entry => {
		return entry.memory.direction === 'COOL'
	})

	assert.ok(switched, 'never switched')
	assert.ok(switched.time - NOW >= 30 * MINUTE && switched.time - NOW < 30 * MINUTE + 2 * READING, `${(switched.time - NOW) / MINUTE} min`)

	// A different decision in between restarts the clock
	const flipped = run(memory, NOW, NOW + 31 * MINUTE, time => {
		return {
			room: 25.5,
			target: time === NOW + 15 * MINUTE ? 30 : 25
		}
	}, settings)

	assert.equal(flipped.memory.direction, 'HEAT')

	// Rev 10 item 24: REST also needs its decision held across 2 separate AC-off stretches. At restartDrift 1: after the
	// COOL blip the target is a ceiling, and at restartDrift 0 a room at 25.5 would need COOL
	const drift1 = {
		...settings,
		thresholds: {
			...settings.thresholds,
			restartDrift: 1
		}
	}
	const restMemory = memoryWith({
		phase: 'ARMED',
		direction: 'HEAT',
		estimates: [estimate(25, 0.2, NOW)]
	})
	const oneStretch = run(restMemory, NOW, NOW + 31 * MINUTE, () => {
		return { room: 25.5 }
	}, drift1)

	assert.equal(oneStretch.memory.phase, 'ARMED')

	// The second stretch follows a short COOL blip: since rev 13 item 38 a HEAT blip that moved nothing, never seen
	// starved, ends a HEAT run, which makes this COOL-side estimate (base 25, center 25) stale
	const rest = run(restMemory, NOW, NOW + 40 * MINUTE, time => {
		const blip = time >= NOW + 32 * MINUTE && time < NOW + 35 * MINUTE

		return {
			room: 25.5,
			reported: {
				on: blip,
				mode: 'COOL'
			}
		}
	}, drift1)

	assert.equal(rest.memory.phase, 'REST')
})

test('rule 5: an estimate formed before the AC last stopped in the other mode is stale', () => {
	const memory = memoryWith({
		phase: 'ARMED',
		direction: 'HEAT',
		estimates: [estimate(28, 0.3, NOW - 10 * MINUTE)],
		lastRunEnd: {
			COOL: null,
			HEAT: NOW - 5 * MINUTE
		}
	})
	const ctx = {
		center: 25,
		band: 0.5,
		unit: 1
	}

	assert.equal(currentEstimate(memory, ctx, NOW), null)
	assert.equal(run(memory, NOW, NOW + 40 * MINUTE, () => {
		return { room: 25.5 }
	}, settings).memory.direction, 'HEAT')
})

test('an estimate older than 3 h is not used, unless the AC ran in its direction meanwhile', () => {
	const ctx = {
		center: 25,
		band: 0.5,
		unit: 1
	}
	const old = estimate(28, 0.3, NOW - 4 * HOUR)

	assert.equal(currentEstimate(memoryWith({ estimates: [old] }), ctx, NOW), null)
	assert.ok(currentEstimate(memoryWith({
		estimates: [{
			...old,
			paused: 2 * HOUR
		}]
	}), ctx, NOW))
})

test('rule 6: the room guard reverses ARMED at once when the room is well past the other side, the AC off, moving away', () => {
	const room = ramp(26.6, 1, NOW - 40 * MINUTE)
	const result = run(memoryWith({
		phase: 'ARMED',
		direction: 'HEAT'
	}), NOW - 40 * MINUTE, NOW + 40 * MINUTE, time => {
		return { room: room(time) }
	}, settings)
	const switched = result.history.find(entry => {
		return entry.memory.direction === 'COOL'
	})

	assert.ok(switched)
	assert.equal(switched.events.find(event => {
		return event.type === 'phase'
	}).reason, 'room guard')
	// In ARMED(HEAT) the reach is 1 past HEAT's stop: 25 + 1 + 1
	assert.ok(room(switched.time) > 27 && room(switched.time) < 27.1, `room ${room(switched.time)}`)

	// Not while the AC runs
	const running = run(memoryWith({
		phase: 'ARMED',
		direction: 'HEAT'
	}), NOW - 40 * MINUTE, NOW + 40 * MINUTE, time => {
		return {
			room: room(time),
			reported: {
				on: true,
				mode: 'HEAT'
			}
		}
	}, settings)

	assert.equal(running.memory.direction, 'HEAT')

	// REST: either side, band + 1 = 1.5 from the center
	const falling = ramp(24, -1, NOW - 20 * MINUTE)
	const rest = run(memoryWith({ phase: 'REST' }), NOW - 20 * MINUTE, NOW + 20 * MINUTE, time => {
		return { room: falling(time) }
	}, settings)

	assert.equal(rest.memory.phase, 'ARMED')
	assert.equal(rest.memory.direction, 'HEAT')
})

test('rule 6: the room guard reads only AC-off readings from 10 minutes after the stop, and stays quiet after a run', () => {
	// Rising with the AC off, but it stopped only 20 minutes ago: the 15 minute window starts 5 minutes after the stop
	const room = ramp(27, 1, NOW - 20 * MINUTE)
	const early = run(memoryWith({
		phase: 'ARMED',
		direction: 'HEAT',
		offSince: NOW - 20 * MINUTE
	}), NOW - 20 * MINUTE, NOW, time => {
		return { room: room(time) }
	}, settings)

	assert.equal(early.memory.direction, 'HEAT')

	// A HEAT run ended 30 minutes ago and the room keeps rising: still the run (or a stop that never reached the AC)
	const afterRun = run(memoryWith({
		phase: 'ARMED',
		direction: 'HEAT',
		offSince: NOW - 30 * MINUTE,
		lastStop: {
			mode: 'HEAT',
			time: NOW - 30 * MINUTE,
			temperature: 26
		}
	}), NOW - 30 * MINUTE, NOW + 40 * MINUTE, time => {
		return { room: ramp(27, 1, NOW - 30 * MINUTE)(time) }
	}, settings)
	const guarded = afterRun.history.filter(entry => {
		return entry.events.some(event => {
			return event.reason === 'room guard'
		})
	})

	assert.ok(guarded.every(entry => {
		return entry.time >= NOW + 30 * MINUTE - READING
	}), `guard at ${guarded.map(entry => {
		return (entry.time - NOW) / MINUTE
	})} min`)

	// The same room with no run before it: the guard fires as soon as it has its 15 minutes
	const noRun = run(memoryWith({
		phase: 'ARMED',
		direction: 'HEAT',
		offSince: NOW - 30 * MINUTE
	}), NOW - 30 * MINUTE, NOW, time => {
		return { room: ramp(27, 1, NOW - 30 * MINUTE)(time) }
	}, settings)

	assert.ok(noRun.history.some(entry => {
		return entry.events.some(event => {
			return event.reason === 'room guard'
		})
	}))
})

/**
 * ARMED(HEAT) in a room overheated to 27.5 and staying there, with a fresh HEAT estimate
 * @param {Object} overrides
 * @returns {Object}
 */
function overheated(overrides) {
	return memoryWith({
		phase: 'ARMED',
		direction: 'HEAT',
		estimates: [{
			...estimate(23, 0.3, NOW - 5 * MINUTE),
			base: 27
		}],
		readings: [{
			time: NOW - READING,
			value: 27.5,
			on: false
		}],
		...overrides
	})
}

test('rule 7: off by default; with shortTermRun a RUN writes its Climate React first and starts the AC once it lands', () => {
	const short = {
		...shared,
		shortTermRun: true
	}
	// base 27 projects the room to stay above 26 (stop(HEAT)) for 30 minutes; the decision is REST/UNSURE, not COOL
	const memory = overheated({ estimates: [estimate(27, 1.5, NOW - 5 * MINUTE)] })

	assert.equal(step(memory, observation(NOW, { room: 27.5 }), settings, NOW).memory.phase, 'ARMED')

	const opened = step(memory, observation(NOW, { room: 27.5 }), short, NOW)

	assert.equal(opened.memory.phase, 'RUN', JSON.stringify(opened.events))
	assert.equal(opened.memory.run.direction, 'COOL')
	assert.equal(opened.memory.direction, 'HEAT')
	assert.deepEqual(opened.wanted.climateReact, {
		enabled: true,
		direction: 'COOL',
		stopOnly: true,
		low: 25,
		high: 25
	})
	assert.equal(opened.wanted.ac.on, false)

	// Rev 15 item 54b: landed means Sensibo holds that setup, thresholds included; the right shape at other thresholds
	// has not landed
	assert.equal(step(opened.memory, observation(NOW + READING, {
		room: 27.5,
		reported: {
			climateReact: {
				...runCool,
				low: 24
			}
		}
	}), short, NOW + READING).memory.run.landedAt, null)

	const landed = step(opened.memory, observation(NOW + READING, {
		room: 27.5,
		reported: { climateReact: held(opened.wanted.climateReact) }
	}), short, NOW + READING)

	assert.deepEqual(landed.wanted.ac, {
		on: true,
		mode: 'COOL'
	})
	assert.equal(legacyDirection(landed.memory), 'HEAT')
})

test('rule 7: the gap, a cooldown, another pod heating and a COOL decision each prevent a short-term run', () => {
	const short = {
		...shared,
		shortTermRun: true
	}
	const base = { estimates: [estimate(27, 1.5, NOW - 5 * MINUTE)] }
	const blocked = [
		[overheated({
			...base,
			lastRunEnd: {
				COOL: null,
				HEAT: NOW - 30 * MINUTE
			}
		}), {}],
		[overheated({
			...base,
			cooldownUntil: {
				COOL: NOW + HOUR,
				HEAT: null
			}
		}), {}],
		[overheated(base), {
			otherPods: [{
				on: false,
				mode: 'HEAT',
				climateReact: armedSetup('HEAT', 25, false),
				armed: null
			}]
		}],
		[overheated(base), { readingTime: NOW - 6 * MINUTE }]
	]

	for (const [memory, overrides] of blocked) {
		const result = step(memory, observation(NOW, {
			room: 27.5,
			...overrides
		}), short, NOW)

		assert.notEqual(result.memory.phase, 'RUN', JSON.stringify(overrides))
	}

	// With the estimate saying COOL, rule 5 handles it, not a run
	const cool = step(overheated({ estimates: [estimate(29, 0.3, NOW - 5 * MINUTE)] }), observation(NOW, { room: 27.5 }), short, NOW)

	assert.equal(cool.memory.phase, 'ARMED')
})

test('rule 8: REST goes to ARMED once HEAT or COOL is sustained; UNSURE stays', () => {
	const heat = run(memoryWith({
		phase: 'REST',
		estimates: [estimate(22, 0.3, NOW)]
	}), NOW, NOW + 31 * MINUTE, () => {
		return { room: 24.6 }
	}, settings)

	assert.equal(heat.memory.phase, 'ARMED')
	assert.equal(heat.memory.direction, 'HEAT')

	const unsure = run(memoryWith({
		phase: 'REST',
		estimates: [estimate(24.4, 0.6, NOW)]
	}), NOW, NOW + 40 * MINUTE, () => {
		return { room: 24.6 }
	}, settings)

	assert.equal(unsure.memory.phase, 'REST')
})

test('rule 9: UNDECIDED takes a fresh estimate at once, UNSURE its lean, and without one the alpha.14 room rule', () => {
	const cases = [
		[estimate(28, 0.3, NOW), 25, 'ARMED', 'COOL'],
		[estimate(25, 0.2, NOW), 25, 'REST', null],
		[estimate(25.3, 0.6, NOW), 25, 'REST', null],
		[estimate(25.6, 0.6, NOW), 25, 'ARMED', 'COOL'],
		[null, 22, 'ARMED', 'HEAT'],
		[null, 26.5, 'ARMED', 'COOL'],
		[null, 25.5, 'UNDECIDED', null]
	]

	for (const [made, room, phase, direction] of cases) {
		const result = step(memoryWith({ estimates: made ? [made] : [] }), observation(NOW, { room }), settings, NOW)

		assert.equal(result.memory.phase, phase, JSON.stringify(made))
		assert.equal(result.memory.direction, direction)
	}

	// A drifting room goes the way it drifts, even near the target
	const drift = ramp(24.6, 1, NOW - 40 * MINUTE)
	const drifting = run(memoryWith({}), NOW - 40 * MINUTE, NOW, time => {
		return { room: drift(time) }
	}, settings)

	assert.equal(drifting.memory.direction, 'COOL')
})

test('the target is a floor in a HEAT season and a ceiling in a COOL one: no REST on the uncomfortable side past the restart drift', () => {
	const ran = mode => {
		return {
			COOL: mode === 'COOL' ? NOW - 2 * HOUR : null,
			HEAT: mode === 'HEAT' ? NOW - 2 * HOUR : null
		}
	}
	const drift1 = {
		...settings,
		thresholds: {
			...settings.thresholds,
			restartDrift: 1
		}
	}
	const pod = armedIn => {
		return {
			on: false,
			mode: 'COOL',
			climateReact: null,
			armed: armedIn
		}
	}
	// [estimate base, the mode last run, the other pods' armed directions, settings, phase, direction]
	const cases = [
		// Drift 0: a room settling 0.3 under the target in winter heats; 0.3 over it rests
		[24.7, 'HEAT', [], settings, 'ARMED', 'HEAT'],
		[25.3, 'HEAT', [], settings, 'REST', null],
		// In summer the other way round
		[25.3, 'COOL', [], settings, 'ARMED', 'COOL'],
		[24.7, 'COOL', [], settings, 'REST', null],
		// No run of its own: the other pods' majority sets the season; a tie keeps REST
		[24.7, null, ['HEAT', 'HEAT', 'COOL'], settings, 'ARMED', 'HEAT'],
		[24.7, null, ['HEAT', 'COOL'], settings, 'REST', null],
		[24.7, null, [], settings, 'REST', null],
		// Drift 1: the room may sit up to 1 °C under the target in winter
		[24.2, 'HEAT', [], drift1, 'REST', null]
	]

	for (const [base, mode, others, chosen, phase, direction] of cases) {
		const result = step(memoryWith({
			estimates: [estimate(base, 0.2, NOW)],
			lastRan: ran(mode)
		}), observation(NOW, {
			room: base,
			otherPods: others.map(pod)
		}), chosen, NOW)

		assert.equal(result.memory.phase, phase, JSON.stringify([base, mode, others, chosen.thresholds.restartDrift]))
		assert.equal(result.memory.direction, direction)
	}

	// A resting pod arms once the decision holds: 0.3 under at drift 0, 1.1 under at drift 1 (UNSURE before, so it stayed)
	for (const [base, chosen] of [[24.7, settings], [23.9, drift1]]) {
		const rested = run(memoryWith({
			phase: 'REST',
			estimates: [estimate(base, 0.2, NOW)],
			lastRan: ran('HEAT')
		}), NOW, NOW + 31 * MINUTE, () => {
			return { room: base }
		}, chosen)

		assert.equal(rested.memory.phase, 'ARMED', `${base} at drift ${chosen.thresholds.restartDrift}`)
		assert.equal(rested.memory.direction, 'HEAT')
	}
})

/**
 * Sensibo's report with Climate React set up for `direction` (rev 13 item 35: ARMED starts only then)
 * @param {'COOL'|'HEAT'} direction
 * @param {Object} overrides
 * @returns {Object}
 */
function setUpFor(direction, overrides) {
	return {
		climateReact: armedSetup(direction, 25, false),
		...overrides
	}
}

test('the gap: no start in one mode within an hour of a run in the other ending, unless the user did something since', () => {
	const memory = memoryWith({
		phase: 'ARMED',
		direction: 'COOL',
		lastRunEnd: {
			COOL: null,
			HEAT: NOW - 30 * MINUTE
		}
	})
	const cool = setUpFor('COOL', {})
	// While the gap blocks COOL, Sensibo holds the stop-only setup the plugin wrote (rev 7 item 1)
	const blocked = step(memory, observation(NOW, {
		room: 26,
		reported: { climateReact: armedSetup('COOL', 25, true) }
	}), settings, NOW)

	assert.equal(blocked.wanted.ac.on, false)
	assert.ok(blocked.events.some(event => {
		return event.type === 'gap'
	}))
	assert.equal(blocked.memory.phase, 'ARMED')
	assert.equal(step(memory, observation(NOW + 30 * MINUTE, {
		room: 26,
		reported: cool
	}), settings, NOW + 30 * MINUTE).wanted.ac.on, true)
	// Rev 9 item 14: a user transition's license exempts its mode from the gap
	assert.equal(step({
		...memory,
		license: {
			mode: 'COOL',
			since: NOW - 10 * MINUTE
		}
	}, observation(NOW, {
		room: 26,
		reported: cool
	}), settings, NOW).wanted.ac.on, true)
	assert.equal(step({
		...memory,
		license: {
			mode: 'HEAT',
			since: NOW - 10 * MINUTE
		}
	}, observation(NOW, {
		room: 26,
		reported: cool
	}), settings, NOW).wanted.ac.on, false)
	// Already running in COOL is not a start
	assert.equal(step(memory, observation(NOW, {
		room: 26,
		reported: {
			on: true,
			mode: 'COOL'
		}
	}), settings, NOW).wanted.ac.on, true)
	// An invalid end time counts as expired
	assert.equal(startAllowed({
		...memory,
		lastRunEnd: {
			COOL: null,
			HEAT: NOW + HOUR
		}
	}, 'COOL', observation(NOW, {}).reported, NOW), true)
})

test('the license lasts until a run in the other mode starts after it', () => {
	const licensed = memoryWith({
		phase: 'ARMED',
		direction: 'COOL',
		license: {
			mode: 'COOL',
			since: NOW - HOUR
		}
	})
	const heatRun = step(licensed, observation(NOW, {
		room: 24,
		reported: {
			on: true,
			mode: 'HEAT'
		}
	}), settings, NOW)

	assert.equal(heatRun.memory.license, null)

	const coolRun = step(licensed, observation(NOW, {
		room: 26,
		reported: {
			on: true,
			mode: 'COOL'
		}
	}), settings, NOW)

	assert.deepEqual(coolRun.memory.license, licensed.license)

	const user = step(memoryWith({
		phase: 'ARMED',
		direction: 'HEAT'
	}), observation(NOW, { userTransition: true }), settings, NOW)

	assert.deepEqual(user.memory.license, {
		mode: 'HEAT',
		since: NOW
	})
})

test('a run that never moved the room 0.3 °C does not open the gap (a starved pod)', () => {
	const memory = memoryWith({
		phase: 'ARMED',
		direction: 'COOL',
		acRun: {
			mode: 'HEAT',
			since: NOW - 20 * MINUTE,
			startTemperature: 25.9,
			low: 25.8,
			high: 26.1,
			nextCheck: NOW + HOUR,
			starvedSeen: true
		}
	})
	const ended = step(memory, observation(NOW, {
		room: 26,
		reported: setUpFor('COOL', {})
	}), settings, NOW)

	assert.equal(ended.memory.lastRunEnd.HEAT, null)
	assert.equal(ended.wanted.ac.on, true)
	assert.equal(step({
		...memory,
		acRun: {
			...memory.acRun,
			high: 26.2
		}
	}, observation(NOW, { room: 26 }), settings, NOW).memory.lastRunEnd.HEAT, NOW)
	// Rev 13 item 38: a run that moved nothing but was never seen starved does open the gap
	assert.equal(step({
		...memory,
		acRun: {
			...memory.acRun,
			starvedSeen: false
		}
	}, observation(NOW, { room: 26 }), settings, NOW).memory.lastRunEnd.HEAT, NOW)
})

test('rev 14 item 44: a run shorter than 10 minutes opens a 15 minute gap, a longer one (or one no refresh saw) an hour', () => {
	/**
	 * A HEAT run that started `minutes` ago and moved the room 0.5 °C, ending now
	 * @param {number} minutes
	 * @returns {Object}
	 */
	const ended = minutes => {
		return step(memoryWith({
			phase: 'ARMED',
			direction: 'COOL',
			lastStep: NOW - READING,
			acRun: {
				mode: 'HEAT',
				started: NOW - minutes * MINUTE,
				since: NOW - minutes * MINUTE,
				startTemperature: 25.5,
				low: 25.5,
				high: 26,
				nextCheck: NOW + HOUR,
				starvedSeen: false
			}
		}), observation(NOW, { room: 26 }), settings, NOW).memory
	}
	const short = ended(9)
	const long = ended(10)
	const off = observation(NOW, {}).reported

	assert.equal(short.runGap.HEAT, 15 * MINUTE)
	assert.equal(startAllowed(short, 'COOL', off, NOW + 14 * MINUTE), false)
	assert.equal(startAllowed(short, 'COOL', off, NOW + 15 * MINUTE), true)
	assert.equal(long.runGap.HEAT, HOUR)
	assert.equal(startAllowed(long, 'COOL', off, NOW + 59 * MINUTE), false)

	// The run's length counts from its real start, not from where a refresh gap restarted its timing
	const restarted = step(memoryWith({
		phase: 'ARMED',
		direction: 'HEAT',
		lastStep: NOW - 7 * MINUTE,
		acRun: {
			mode: 'HEAT',
			started: NOW - 30 * MINUTE,
			since: NOW - 30 * MINUTE,
			startTemperature: 24,
			low: 24,
			high: 25,
			nextCheck: NOW + HOUR,
			starvedSeen: false
		}
	}), observation(NOW, {
		room: 25,
		reported: {
			on: true,
			mode: 'HEAT'
		}
	}), settings, NOW).memory

	assert.equal(restarted.acRun.started, NOW - 30 * MINUTE)
	assert.equal(restarted.acRun.since, NOW)

	// A run Sensibo started and stopped during a refresh gap, which no refresh saw: its length is unknown, so an hour
	const unseen = step(memoryWith({
		phase: 'ARMED',
		direction: 'COOL',
		lastStep: NOW - 10 * MINUTE
	}), observation(NOW, {
		reported: {
			on: false,
			mode: 'HEAT',
			changedAt: NOW - 2 * MINUTE
		}
	}), settings, NOW).memory

	assert.equal(unseen.runGap.HEAT, HOUR)
})

test('rev 13 item 38: Sensibo stopping the AC during a gap in the refreshes ends that run when Sensibo says', () => {
	const changedAt = NOW - 6 * MINUTE
	// Nothing saw this run: Climate React started and stopped the AC during a 10 minute gap
	const unseen = step(memoryWith({
		phase: 'ARMED',
		direction: 'COOL',
		lastStep: NOW - 10 * MINUTE
	}), observation(NOW, {
		room: 25.5,
		reported: {
			on: false,
			mode: 'HEAT',
			changedAt
		}
	}), settings, NOW)

	assert.equal(unseen.memory.lastRunEnd.HEAT, changedAt)
	assert.equal(unseen.memory.lastRunEnd.COOL, null)

	// A run seen before the gap: the gap no longer resets its timing into "moved nothing"
	const seen = step(memoryWith({
		phase: 'ARMED',
		direction: 'HEAT',
		lastStep: NOW - 10 * MINUTE,
		acRun: {
			mode: 'HEAT',
			since: NOW - 30 * MINUTE,
			startTemperature: 24,
			low: 24,
			high: 24.1,
			nextCheck: NOW + HOUR,
			starvedSeen: true
		}
	}), observation(NOW, {
		room: 26,
		reported: {
			on: false,
			mode: 'HEAT',
			changedAt
		}
	}), settings, NOW)

	assert.equal(seen.memory.lastRunEnd.HEAT, changedAt)
	assert.equal(seen.memory.acRun, null)
	assert.deepEqual(seen.memory.lastStop, {
		mode: 'HEAT',
		time: changedAt,
		temperature: 26
	})

	// No gap, or a change Sensibo made before the last step: nothing stamped here
	for (const memory of [memoryWith({ lastStep: NOW - READING }), memoryWith({ lastStep: NOW - 10 * MINUTE })]) {
		assert.equal(step(memory, observation(NOW, {
			reported: {
				on: false,
				mode: 'HEAT',
				changedAt: memory.lastStep === NOW - READING ? NOW - 30 * 1000 : NOW - 11 * MINUTE
			}
		}), settings, NOW).memory.lastRunEnd.HEAT, null)
	}
})

test('ARMED: on past start, off past stop, as Sensibo reports in between, and an AC on in the wrong mode is a mismatch', () => {
	const memory = memoryWith({
		phase: 'ARMED',
		direction: 'HEAT'
	})
	const at = (room, reported) => {
		return step(memory, observation(NOW, {
			room,
			reported
		}), settings, NOW).wanted.ac
	}

	assert.deepEqual(at(24.9, setUpFor('HEAT', {})), {
		on: true,
		mode: 'HEAT'
	})

	// Rev 13 item 35: no start until Sensibo reports Climate React set up for d; none, a disabled one, a stale COOL setup,
	// or HEAT at the old target's thresholds (rev 15 item 54b) is not
	for (const climateReact of [null, {
		...armedSetup('HEAT', 25, false),
		enabled: false
	}, armedSetup('COOL', 25, false), armedSetup('HEAT', 26, false)]) {
		const waiting = step(memory, observation(NOW, {
			room: 24.9,
			reported: { climateReact }
		}), settings, NOW)

		assert.equal(waiting.wanted.ac.on, false, JSON.stringify(climateReact))
		assert.equal(waiting.wanted.climateReact.direction, 'HEAT')
		assert.ok(waiting.events.some(event => {
			return event.type === 'wait'
		}))
	}

	// Rev 15 item 49 replaces rev 14 item 43's stop-only rewrite: another pod cooling holds no start, whatever the flag
	const cooling = [{
		on: true,
		mode: 'COOL',
		climateReact: armedSetup('COOL', 25, false),
		armed: 'COOL'
	}]

	for (const each of [settings, shared]) {
		const busy = step(memory, observation(NOW, {
			room: 24.9,
			otherPods: cooling,
			reported: setUpFor('HEAT', {})
		}), each, NOW)

		assert.equal(busy.wanted.ac.on, true)
		assert.equal(busy.wanted.climateReact.stopOnly, false)
	}

	assert.equal(at(26.1, {
		on: true,
		mode: 'HEAT'
	}).on, false)
	assert.equal(at(25.5, {
		on: true,
		mode: 'HEAT'
	}).on, true)
	assert.equal(at(25.5, {}).on, false)
	assert.equal(at(25.5, {
		on: true,
		mode: 'COOL'
	}).on, false)

	const climateReact = step(memory, observation(NOW, { room: 25.5 }), settings, NOW).wanted.climateReact

	assert.deepEqual(climateReact, {
		enabled: true,
		direction: 'HEAT',
		stopOnly: false,
		low: 25,
		high: 26
	})

	for (const phase of ['HELD', 'REST', 'UNDECIDED']) {
		const result = step(memoryWith({
			phase,
			direction: phase === 'HELD' ? 'HEAT' : null,
			heldUntil: NOW + HOUR
		}), observation(NOW, { room: 24.5 }), settings, NOW)

		assert.equal(result.wanted.ac.on, false, phase)
		assert.equal(result.wanted.climateReact.enabled, false, phase)
	}
})

test('the estimator forms an estimate 25 minutes into an AC-off stretch and AUTO decides on it', () => {
	const room = ramp(24.4, 0, NOW)
	const result = run(memoryWith({}), NOW, NOW + 40 * MINUTE, time => {
		return { room: room(time) }
	}, settings)
	const first = result.history.find(entry => {
		return entry.events.some(event => {
			return event.type === 'estimate'
		})
	})

	assert.ok(first)
	assert.ok(first.time - NOW >= 25 * MINUTE && first.time - NOW < 27 * MINUTE, `${(first.time - NOW) / MINUTE} min`)
	assert.ok(result.memory.estimates.length >= 1)
	// 24.4 steady: base 24.4, inside 25 +/- 0.5 only if sigma is small enough; it decides REST or leans HEAT
	assert.ok(result.memory.phase === 'REST' || result.memory.direction === 'HEAT', result.memory.phase)
	assert.ok(JSON.stringify(result.memory).length < 20000)
})

test('missed stop: 10 to 45 minutes after a stop, the room 0.5 past its value at the stop and moving away over 1 °C/h forces off', () => {
	/**
	 * A COOL run that Sensibo reports stopped at NOW, the room then going as `room` says
	 * @param {(time: number) => number} room
	 * @param {Object} options
	 * @returns {Object[]}  the refreshes that forced off
	 */
	const forcedOff = (room, options) => {
		return run(memoryWith({
			phase: 'ARMED',
			direction: 'COOL',
			acRun: {
				mode: 'COOL',
				since: NOW - 20 * MINUTE,
				startTemperature: 26.6,
				low: 25.6,
				high: 26.6,
				nextCheck: NOW + HOUR,
				starvedSeen: false
			}
		}), NOW, NOW + 60 * MINUTE, time => {
			return { room: room(time) }
		}, options).history.filter(entry => {
			return entry.wanted.force === 'off'
		})
	}
	// Rev 12 item 31: no estimate involved; the stop is at 25.5 (the first refresh)
	const stuck = ramp(25.5, -3, NOW)
	const forced = forcedOff(stuck, armed)

	// Not before minute 10 (25.0 by then, 0.5 past); rechecked every 30 minutes up to 45
	assert.equal(forced.length, 2, `forced ${forced.map(entry => {
		return (entry.time - NOW) / MINUTE
	})}`)
	assert.ok(forced[0].time - NOW >= 10 * MINUTE && forced[0].time - NOW <= 12 * MINUTE)
	assert.ok(stuck(forced[0].time) <= 25 + 1e-9, `room ${stuck(forced[0].time)}`)
	assert.ok(forced[1].time - forced[0].time >= 30 * MINUTE && forced[1].time - NOW <= 45 * MINUTE)

	// Rev 19 item 77: alpha.18 sends it (force-off armed, force-start log-only); unarmed, it is only logged
	assert.equal(forcedOff(stuck, settings).length, 2)
	assert.deepEqual(forcedOff(stuck, logOnly), [])

	// Falling only 0.9 °C/h, or not 0.5 past the stop within the window, is not flagged
	assert.deepEqual(forcedOff(ramp(25.5, -0.9, NOW), armed), [])
	assert.deepEqual(forcedOff(time => {
		return time < NOW + 20 * MINUTE ? 25.5 : 25.5 - 3 * (time - NOW - 20 * MINUTE) / HOUR
	}, armed).filter(entry => {
		return entry.time - NOW > 45 * MINUTE
	}), [])

	// A sun or cooking drift hours after a stop is not a missed stop
	const later = run(memoryWith({
		phase: 'ARMED',
		direction: 'HEAT',
		lastStop: {
			mode: 'HEAT',
			time: NOW - 2 * HOUR,
			temperature: 26
		}
	}), NOW, NOW + 30 * MINUTE, time => {
		return { room: ramp(26.5, 3, NOW)(time) }
	}, armed)

	assert.ok(later.history.every(entry => {
		return entry.wanted.force === null
	}))
})

test('missed start: at minute 15, no progress past the lowest reading and still falling forces the start, rechecked every 30 min', () => {
	// Rev 9 item 12: the room must also still be moving away
	const falling = ramp(24.8, -0.6, NOW)
	const result = run(memoryWith({
		phase: 'ARMED',
		direction: 'HEAT'
	}), NOW, NOW + 50 * MINUTE, time => {
		return {
			room: falling(time),
			reported: {
				on: true,
				mode: 'HEAT'
			}
		}
	}, armed)
	const forced = result.history.filter(entry => {
		return entry.wanted.force === 'start'
	})

	assert.equal(forced.length, 2)
	assert.ok(forced[0].time - NOW >= 15 * MINUTE && forced[0].time - NOW < 17 * MINUTE)
	assert.ok(forced[1].time - forced[0].time >= 30 * MINUTE)

	// Unarmed (alpha.18): logged, nothing sent
	const logged = run(memoryWith({
		phase: 'ARMED',
		direction: 'HEAT'
	}), NOW, NOW + 20 * MINUTE, time => {
		return {
			room: falling(time),
			reported: {
				on: true,
				mode: 'HEAT'
			}
		}
	}, settings)

	assert.ok(logged.history.every(entry => {
		return entry.wanted.force === null
	}))
	assert.equal(logged.history.filter(entry => {
		return entry.events.some(event => {
			return event.type === 'wouldForce' && event.reason === 'missed start'
		})
	}).length, 1)

	// A steady room (no slope away) is not a missed start
	assert.ok(run(memoryWith({
		phase: 'ARMED',
		direction: 'HEAT'
	}), NOW, NOW + 30 * MINUTE, () => {
		return {
			room: 24.8,
			reported: {
				on: true,
				mode: 'HEAT'
			}
		}
	}, armed).history.every(entry => {
		return entry.wanted.force === null
	}))

	// Starved: another pod runs the other way, so the outdoor unit gives this one nothing
	const starved = run(memoryWith({
		phase: 'ARMED',
		direction: 'HEAT'
	}), NOW, NOW + 30 * MINUTE, () => {
		return {
			room: 24.8,
			reported: {
				on: true,
				mode: 'HEAT'
			},
			otherPods: [{
				on: true,
				mode: 'COOL',
				climateReact: null
			}]
		}
	}, armed)

	assert.ok(starved.history.every(entry => {
		return entry.wanted.force === null
	}))
})

test('review 6: a wrong ARMED direction after a cooking pulse (base 15) is corrected within 60 minutes', () => {
	// Heating at base 15; the oven drives the room up to 28.5 with the AC off (the last heat cycle just ended), then
	// the room falls back toward 15 on its own
	const pulseStart = NOW
	const pulseEnd = NOW + 40 * MINUTE
	const room = time => {
		if (time < pulseStart) {
			return 25.5
		}

		if (time <= pulseEnd) {
			return 25.5 + 3 * (time - pulseStart) / (pulseEnd - pulseStart)
		}

		return 15 + 13.5 * Math.exp(-(time - pulseEnd) / HOUR / 3)
	}
	const result = run(memoryWith({
		phase: 'ARMED',
		direction: 'HEAT',
		lastRunEnd: {
			COOL: null,
			HEAT: pulseStart
		},
		offSince: pulseStart
	}), pulseStart, pulseEnd + 2 * HOUR, time => {
		return { room: Math.round(room(time) * 10) / 10 }
	}, settings)
	const wrong = result.history.find(entry => {
		return entry.memory.direction === 'COOL'
	})
	const corrected = result.history.find(entry => {
		return entry.time > (wrong?.time ?? 0) && entry.memory.direction === 'HEAT'
	})

	assert.ok(wrong, 'the pulse should have flipped AUTO to COOL (room guard)')
	assert.ok(corrected, 'never corrected')
	assert.ok(corrected.time - pulseEnd <= HOUR, `corrected ${(corrected.time - pulseEnd) / MINUTE} min after the pulse ended`)
})

test('review 6: RUN, then HELD, then ARMED of the decision sustained meanwhile', () => {
	const short = {
		...shared,
		shortTermRun: true
	}
	const opened = step(overheated({ estimates: [estimate(27, 1.5, NOW - 5 * MINUTE)] }), observation(NOW, { room: 27.5 }), short, NOW)

	assert.equal(opened.memory.phase, 'RUN')

	// It lands, runs and reaches the center
	let memory = step(opened.memory, observation(NOW + READING, {
		room: 27.4,
		reported: runningCool
	}), short, NOW + READING).memory

	memory = step(memory, observation(NOW + 20 * MINUTE, {
		room: 24.9,
		reported: runningCool
	}), short, NOW + 20 * MINUTE).memory
	assert.equal(memory.phase, 'HELD')
	assert.equal(memory.direction, 'HEAT')

	// While held, a fresh estimate says COOL for over 30 minutes
	memory = {
		...memory,
		estimates: [...memory.estimates, estimate(29, 0.3, NOW + 25 * MINUTE)]
	}

	const held = run(memory, NOW + 25 * MINUTE, NOW + 81 * MINUTE, () => {
		return { room: 25.5 }
	}, short)
	const armed = held.history.find(entry => {
		return entry.memory.phase === 'ARMED'
	})

	assert.ok(armed)
	assert.equal(armed.memory.direction, 'COOL')
	assert.ok(armed.time >= NOW + 80 * MINUTE, `armed ${(armed.time - NOW) / MINUTE} min`)
})

test('review 6: no start and no force after a user Active off', () => {
	const result = run(memoryWith({
		phase: 'ARMED',
		direction: 'HEAT',
		lastStop: {
			mode: 'COOL',
			time: NOW - HOUR,
			temperature: 26
		}
	}), NOW, NOW + 2 * HOUR, time => {
		return {
			active: false,
			room: 22 - (time - NOW) / HOUR
		}
	}, armed)

	for (const entry of result.history) {
		// Rev 9 item 13: not active leaves the AC alone (null), never starts it
		assert.ok(entry.wanted.ac === null || entry.wanted.ac.on === false, JSON.stringify(entry.wanted.ac))
		assert.equal(entry.wanted.climateReact.enabled, false)
		assert.equal(entry.wanted.force, null)
	}
})

test('the gap: switching an AC that runs the other way is a start right after that run ends', () => {
	const memory = memoryWith({
		phase: 'ARMED',
		direction: 'COOL'
	})
	const heating = {
		on: true,
		mode: 'HEAT'
	}
	const blocked = step(memory, observation(NOW, {
		room: 26,
		reported: heating
	}), settings, NOW)

	assert.deepEqual(blocked.wanted.ac, {
		on: false,
		mode: null
	})

	// A user transition in the same refresh lifts the gap (once Sensibo reports Climate React set up for COOL, rev 13
	// item 35)
	const user = step(memory, observation(NOW, {
		room: 26,
		reported: setUpFor('COOL', heating),
		userTransition: true
	}), settings, NOW)

	assert.deepEqual(user.wanted.ac, {
		on: true,
		mode: 'COOL'
	})

	// Once off, the hour runs from that end (the HEAT run moved the room, rev 9 item 17)
	const next = step({
		...blocked.memory,
		acRun: {
			...blocked.memory.acRun,
			startTemperature: 25,
			low: 25
		}
	}, observation(NOW + READING, { room: 26 }), settings, NOW + READING)

	assert.equal(next.memory.lastRunEnd.HEAT, NOW + READING)
	assert.equal(next.wanted.ac.on, false)
})

test('rev 16 item 56: a refresh gap under 15 minutes pauses the sustain clock, 15 minutes or more restarts it, and migration keeps a clock saved under 15 minutes ago', () => {
	/**
	 * ARMED(HEAT) with COOL pending since `since`, last fed `gap` ago
	 * @param {number} since
	 * @param {number} gap
	 * @returns {Object}
	 */
	const memory = (since, gap) => {
		return memoryWith({
			phase: 'ARMED',
			direction: 'HEAT',
			estimates: [estimate(28, 0.3, NOW)],
			pending: {
				decision: 'COOL',
				since: NOW - since,
				last: NOW - gap
			},
			lastStep: NOW - gap
		})
	}
	/**
	 * @param {Object} from
	 * @returns {Object}
	 */
	const at = from => {
		return step(from, observation(NOW, { room: 25.5 }), settings, NOW).memory
	}

	// 4 minutes is no gap: 40 minutes count
	assert.equal(at(memory(40 * MINUTE, 4 * MINUTE)).direction, 'COOL')
	// A 6 minute gap pauses the clock: of 40 minutes, 34 count (sustained); of 35, 29 (not yet)
	assert.equal(at(memory(40 * MINUTE, 6 * MINUTE)).direction, 'COOL')

	const paused = at(memory(35 * MINUTE, 6 * MINUTE))

	assert.equal(paused.direction, 'HEAT')
	assert.equal(paused.pending.since, NOW - 29 * MINUTE)
	assert.equal(paused.pending.last, NOW)
	// 14 minutes still pauses; 15 restarts
	assert.equal(at(memory(60 * MINUTE, 14 * MINUTE)).direction, 'COOL')

	const restarted = at(memory(60 * MINUTE, 15 * MINUTE))

	assert.equal(restarted.direction, 'HEAT')
	assert.deepEqual(restarted.pending, {
		decision: 'COOL',
		since: NOW,
		last: NOW,
		stretch: NOW,
		stretches: 1
	})

	const saved = JSON.parse(JSON.stringify(memory(40 * MINUTE, 6 * MINUTE)))

	assert.ok(migrateMemory(saved, null, null, NOW).pending)
	assert.equal(migrateMemory({
		...saved,
		lastStep: NOW - 15 * MINUTE
	}, null, null, NOW).pending, null)
	assert.equal(migrateMemory({
		...saved,
		lastStep: null
	}, null, null, NOW).pending, null)
})

test('a gap in the refreshes restarts the AC run\'s timing', () => {
	const result = step(memoryWith({
		phase: 'ARMED',
		direction: 'HEAT',
		lastStep: NOW - 20 * MINUTE,
		acRun: {
			mode: 'HEAT',
			since: NOW - 3 * HOUR,
			startTemperature: 22,
			low: 22,
			high: 26,
			nextCheck: NOW - 2 * HOUR,
			starvedSeen: true
		}
	}), observation(NOW, {
		room: 24.5,
		reported: {
			on: true,
			mode: 'HEAT'
		}
	}), settings, NOW)

	assert.deepEqual(result.memory.acRun, {
		mode: 'HEAT',
		since: NOW,
		startTemperature: 24.5,
		low: 24.5,
		high: 24.5,
		nextCheck: NOW + 15 * MINUTE,
		starvedSeen: false
	})
})

test('an estimate on one side is stale once a newer reading goes past the other side\'s start', () => {
	const ctx = {
		center: 25,
		band: 0.5,
		unit: 1
	}
	const memory = memoryWith({
		phase: 'ARMED',
		direction: 'HEAT',
		estimates: [estimate(28, 0.3, NOW - 10 * MINUTE)]
	})
	// COOL side: start(HEAT) is 25 with restartDrift 0; rev 10 item 23 adds the band (0.5) and reads AC-off readings
	const near = step(memory, observation(NOW, { room: 24.9 }), settings, NOW)
	const below = step(memory, observation(NOW, { room: 24.4 }), settings, NOW)
	const heating = step(memory, observation(NOW, {
		room: 24.4,
		reported: {
			on: true,
			mode: 'HEAT'
		}
	}), settings, NOW)

	assert.ok(currentEstimate(near.memory, ctx, NOW))
	assert.ok(currentEstimate(heating.memory, ctx, NOW))
	assert.equal(currentEstimate(below.memory, ctx, NOW), null)
	assert.equal(below.memory.estimates[0].stale, true)
})

test('estimates are kept for 24 hours', () => {
	const result = step(memoryWith({ estimates: [estimate(22, 0.3, NOW - 25 * HOUR), estimate(22, 0.3, NOW - 23 * HOUR)] }), observation(NOW, { room: 22 }), settings, NOW)

	assert.deepEqual(result.memory.estimates.map(kept => {
		return kept.time
	}), [NOW - 23 * HOUR])
})

test('reading guard: a reading that is not a number or older than 10 minutes wants the AC as reported and starts nothing', () => {
	const memory = memoryWith({
		phase: 'ARMED',
		direction: 'HEAT'
	})

	for (const overrides of [{ room: Number.NaN }, {
		room: 23,
		readingTime: NOW - 11 * MINUTE
	}]) {
		const off = step(memory, observation(NOW, overrides), settings, NOW)

		assert.deepEqual(off.wanted.ac, {
			on: false,
			mode: null
		}, JSON.stringify(overrides))
		assert.deepEqual(off.memory.readings, [])

		const on = step(memory, observation(NOW, {
			...overrides,
			reported: {
				on: true,
				mode: 'COOL'
			}
		}), settings, NOW)

		assert.deepEqual(on.wanted.ac, {
			on: true,
			mode: 'COOL'
		})
	}

	// A user transition still acts on the estimate
	const user = step(memoryWith({
		phase: 'ARMED',
		direction: 'COOL',
		estimates: [estimate(22, 0.3, NOW - 10 * MINUTE)]
	}), observation(NOW, {
		room: Number.NaN,
		userTransition: true
	}), settings, NOW)

	assert.equal(user.memory.direction, 'HEAT')
	assert.equal(user.wanted.ac.on, false)
})

test('the room rule reads the center (target plus offset)', () => {
	const offset = {
		...settings,
		thresholds: {
			...settings.thresholds,
			offset: 2
		}
	}

	assert.equal(step(memoryWith({}), observation(NOW, { room: 25.5 }), offset, NOW).memory.phase, 'ARMED')
	assert.equal(step(memoryWith({}), observation(NOW, { room: 25.5 }), offset, NOW).memory.direction, 'HEAT')
	assert.equal(step(memoryWith({}), observation(NOW, { room: 25.5 }), settings, NOW).memory.phase, 'UNDECIDED')
})

test('after a stop the live estimate waits only 45 minutes for the room to stop moving the run\'s way', () => {
	// HEAT stopped 50 minutes ago and the room keeps rising: the live estimate counts again (COOL)
	const room = ramp(26, 1, NOW - 50 * MINUTE)
	const result = run(memoryWith({
		phase: 'REST',
		offSince: NOW - 50 * MINUTE,
		lastStop: {
			mode: 'HEAT',
			time: NOW - 50 * MINUTE,
			temperature: 26
		}
	}), NOW - 50 * MINUTE, NOW, time => {
		return { room: room(time) }
	}, settings)
	const ctx = {
		center: 25,
		band: 0.5,
		unit: 1
	}
	// The live estimate alone (stored ones are not held back)
	const live = time => {
		const entry = result.history.find(logged => {
			return logged.time >= time
		})

		return currentEstimate({
			...entry.memory,
			estimates: []
		}, ctx, entry.time)
	}

	assert.equal(live(NOW - 15 * MINUTE), null)
	assert.ok(live(NOW - READING))
})

test('no plugin start or stop when Sensibo changed the AC after the reading (Climate React acted on a newer one)', () => {
	const memory = memoryWith({
		phase: 'ARMED',
		direction: 'HEAT'
	})
	// The reading (24.9, past start) is from before Climate React stopped the AC
	const stopped = step(memory, observation(NOW, {
		room: 24.9,
		readingTime: NOW - 2 * MINUTE,
		reported: {
			on: false,
			mode: 'HEAT',
			changedAt: NOW - MINUTE
		}
	}), settings, NOW)

	assert.deepEqual(stopped.wanted.ac, {
		on: false,
		mode: null
	})
	assert.ok(stopped.events.some(event => {
		return event.type === 'wait'
	}))
	// Climate React is still written
	assert.equal(stopped.wanted.climateReact.enabled, true)

	// The same past Climate React's change starts it
	assert.equal(step(memory, observation(NOW, {
		room: 24.9,
		readingTime: NOW - 2 * MINUTE,
		reported: setUpFor('HEAT', {
			on: false,
			mode: 'HEAT',
			changedAt: NOW - 3 * MINUTE
		})
	}), settings, NOW).wanted.ac.on, true)

	// Nor is an AC that Climate React just started stopped on an older reading past stop
	assert.deepEqual(step(memory, observation(NOW, {
		room: 26.5,
		readingTime: NOW - 2 * MINUTE,
		reported: {
			on: true,
			mode: 'HEAT',
			changedAt: NOW - MINUTE
		}
	}), settings, NOW).wanted.ac, {
		on: true,
		mode: 'HEAT'
	})
})

/**
 * AC-off readings before NOW, one every 90 s, the last READING before NOW: `count` of them along `value(i)` (i = 1 is
 * the latest)
 * @param {number} count
 * @param {(i: number) => number} value
 * @returns {{time: number, value: number, on: boolean}[]}
 */
function offReadings(count, value) {
	return Array.from({ length: count }, (_, index) => {
		const i = count - index

		return {
			time: NOW - i * READING,
			value: value(i),
			on: false
		}
	})
}

/**
 * 15 minute means of an AC-off stretch along `value(k)`, k = 1 the latest (its bucket started 15 minutes before NOW)
 * @param {number} count
 * @param {(k: number) => number} value
 * @returns {{time: number, value: number}[]}
 */
function offMeans(count, value) {
	return Array.from({ length: count }, (_, index) => {
		const k = count - index

		return {
			time: NOW - k * 15 * MINUTE,
			value: value(k)
		}
	})
}

/**
 * ARMED(HEAT) three hours after a HEAT run, target lowered to 22: the AC off since, the stretch's closest and farthest
 * 15 minute means given, the room at `current` for the last 9 minutes, a COOL estimate (tau 3 h over-reads a slow room)
 * and COOL sustained for 40 minutes
 * @param {number} current
 * @param {{low: number, high: number}} stretch
 * @param {Object} overrides
 * @returns {Object}
 */
function afterHeat(current, stretch, overrides) {
	const offSince = overrides.offSince ?? NOW - 3 * HOUR

	return memoryWith({
		phase: 'ARMED',
		direction: 'HEAT',
		lastRan: {
			COOL: null,
			HEAT: offSince - READING
		},
		offSince,
		offStretch: {
			since: offSince,
			bucket: null,
			...stretch
		},
		readings: offReadings(6, () => {
			return current
		}),
		estimates: [estimate(28, 0.3, NOW - 5 * MINUTE)],
		pending: {
			decision: 'COOL',
			since: NOW - 40 * MINUTE,
			last: NOW - READING,
			stretch: offSince,
			stretches: 1
		},
		lastStep: NOW - READING,
		...overrides
	})
}

test('rev 15 item 46: within 12 h of a HEAT run, rule 5 arms COOL only once the room rose 0.2 °C or sat flat for 2 h', () => {
	/**
	 * @param {Object} memory
	 * @param {number} room
	 * @returns {Object}
	 */
	const at = (memory, room) => {
		return step(memory, observation(NOW, {
			target: 22,
			room
		}), settings, NOW)
	}
	// Still falling from the run: the COOL estimate is the slow room's over-read
	const falling = at(afterHeat(24.4, {
		low: 24.4,
		high: 25.4
	}, {}), 24.4)

	assert.equal(falling.memory.phase, 'ARMED')
	assert.equal(falling.memory.direction, 'HEAT', JSON.stringify(falling.events))
	assert.ok(falling.events.some(event => {
		return event.type === 'memory'
	}))

	// Rev 17 item 64: 25.4 -> 24.4 -> 24.7 is a dip and its rebound, not a rise: the room is 0.3 °C past the stretch's
	// lowest point but well under its highest, so no COOL (rev 15 armed COOL here)
	const rebound = at(afterHeat(24.7, {
		low: 24.4,
		high: 25.4,
		// Rev 18 item 72: the level before the lowest point
		highAtLow: 25.4,
		means: offMeans(6, k => {
			return [24.6, 24.5, 24.4, 24.6, 25.0, 25.4][k - 1]
		})
	}, {}), 24.7)

	assert.equal(rebound.memory.direction, 'HEAT', JSON.stringify(rebound.events))
	// Rev 18 item 72: with no means left, the level before the lowest point still says it: no COOL either
	assert.equal(at(afterHeat(24.7, {
		low: 24.4,
		high: 25.4,
		highAtLow: 25.4
	}, {}), 24.7).memory.direction, 'HEAT')

	// Rising 0.3 °C past the stretch's lowest point and at its highest: the room wants COOL
	const rising = at(afterHeat(24.7, {
		low: 24.4,
		high: 24.65,
		means: offMeans(6, k => {
			return 24.65 - 0.05 * (k - 1)
		})
	}, {}), 24.7)

	assert.equal(rising.memory.direction, 'COOL', JSON.stringify(rising.events))
	// 0.1 °C is not enough
	assert.equal(at(afterHeat(24.5, {
		low: 24.4,
		high: 25.4,
		means: offMeans(3, k => {
			return 24.45 - 0.025 * (k - 1)
		})
	}, {}), 24.5).memory.direction, 'HEAT')

	// Rev 18 item 72 replaces rev 17's three values: a room 0.3 °C over the stretch's first and lowest mean with nothing
	// before it has moved; the room at the stop that began the stretch is a level it must pass too
	const stopped = {
		mode: 'HEAT',
		time: NOW - 3 * HOUR,
		temperature: 24.3
	}
	const twoMeans = {
		low: 24.4,
		high: 24.6,
		means: offMeans(2, k => {
			return [24.6, 24.4][k - 1]
		})
	}

	assert.equal(at(afterHeat(24.7, twoMeans, {}), 24.7).memory.direction, 'COOL')
	assert.equal(at(afterHeat(24.7, twoMeans, { lastStop: stopped }), 24.7).memory.direction, 'COOL')
	// A stop that ended at a higher room holds COOL back until the room passes it; one from another mode, or one that did
	// not begin the stretch, is not a level of this stretch
	assert.equal(at(afterHeat(24.7, twoMeans, {
		lastStop: {
			...stopped,
			temperature: 25.4
		}
	}), 24.7).memory.direction, 'HEAT')
	assert.equal(at(afterHeat(24.7, twoMeans, {
		lastStop: {
			...stopped,
			mode: 'COOL',
			temperature: 25.4
		}
	}), 24.7).memory.direction, 'COOL')
	assert.equal(at(afterHeat(24.7, twoMeans, {
		lastStop: {
			...stopped,
			time: NOW - 3 * HOUR - 6 * MINUTE,
			temperature: 25.4
		}
	}), 24.7).memory.direction, 'COOL')

	// Flat within 0.2 °C over the whole 3 h stretch
	assert.equal(at(afterHeat(24.45, {
		low: 24.35,
		high: 24.5
	}, {}), 24.45).memory.direction, 'COOL')

	// Flat, but off only an hour
	assert.equal(at(afterHeat(24.45, {
		low: 24.35,
		high: 24.5
	}, { offSince: NOW - HOUR }), 24.45).memory.direction, 'HEAT')

	// Rule 8 the same way: REST stays REST while the room still falls
	assert.equal(at(afterHeat(24.4, {
		low: 24.4,
		high: 25.4
	}, {
		phase: 'REST',
		direction: null
	}), 24.4).memory.phase, 'REST')

	// The mirror for summer: within 12 h of a COOL run, a room still rising does not arm HEAT
	const summer = step(afterHeat(24.6, {
		low: 23.6,
		high: 24.6
	}, {
		direction: 'COOL',
		lastRan: {
			COOL: NOW - 3 * HOUR,
			HEAT: null
		},
		estimates: [estimate(20, 0.3, NOW - 5 * MINUTE)],
		pending: {
			decision: 'HEAT',
			since: NOW - 40 * MINUTE,
			last: NOW - READING,
			stretch: NOW - 3 * HOUR,
			stretches: 1
		}
	}), observation(NOW, {
		target: 25,
		room: 24.6
	}), settings, NOW)

	assert.equal(summer.memory.direction, 'COOL', JSON.stringify(summer.events))
})

test('rev 16 item 55: more than 12 h after a HEAT run, rule 5 still needs evidence for COOL: a 0.2 °C rise, or 2 h of level means with the room at the last one', () => {
	/**
	 * Rule 5 at target 22, the HEAT run 13 hours ago
	 * @param {number} current
	 * @param {Object} stretch
	 * @returns {Object}
	 */
	const at = (current, stretch) => {
		return step(afterHeat(current, stretch, {
			lastRan: {
				COOL: null,
				HEAT: NOW - 13 * HOUR
			}
		}), observation(NOW, {
			target: 22,
			room: current
		}), settings, NOW)
	}
	// A slow room still falling 0.1 °C/h: no evidence (before item 55 the expired 12 h window let the estimate arm COOL)
	const falling = at(24.4, {
		low: 24.45,
		high: 25.4,
		means: offMeans(8, k => {
			return 24.45 + 0.025 * (k - 1)
		})
	})

	assert.equal(falling.memory.direction, 'HEAT', JSON.stringify(falling.events))
	assert.ok(falling.events.some(event => {
		return event.type === 'memory'
	}))
	// Rising 0.3 °C past the stretch's lowest mean
	assert.equal(at(24.7, {
		low: 24.4,
		high: 25.4,
		means: offMeans(8, () => {
			return 24.4
		})
	}).memory.direction, 'COOL')

	// Level: 2 hours of means within 0.05 °C/h, the room within 0.15 °C of the last one
	const level = at(24.45, {
		low: 24.4,
		high: 25.4,
		means: offMeans(8, k => {
			return k % 2 ? 24.42 : 24.4
		})
	})

	assert.equal(level.memory.direction, 'COOL', JSON.stringify(level.events))
	assert.ok(level.events.some(event => {
		return event.type === 'info'
	}), JSON.stringify(level.events))
	// Level means, but the room 0.2 °C away from the last one
	assert.equal(at(24.2, {
		low: 24.2,
		high: 25.4,
		means: offMeans(8, () => {
			return 24.4
		})
	}).memory.direction, 'HEAT')
	// The whole stretch within 0.2 °C (item 46's flat inside 12 h), but its means still fall 0.086 °C/h
	assert.equal(at(24.36, {
		low: 24.35,
		high: 24.5,
		means: offMeans(8, k => {
			return 24.35 + 0.15 * (k - 1) / 7
		})
	}).memory.direction, 'HEAT')
	// Fewer than 8 means (2 hours of them)
	assert.equal(at(24.45, {
		low: 24.4,
		high: 25.4,
		means: offMeans(7, () => {
			return 24.42
		})
	}).memory.direction, 'HEAT')
	// 8 means, but with a gap: the oldest started more than 2.5 hours ago
	assert.equal(at(24.45, {
		low: 24.4,
		high: 25.4,
		means: offMeans(8, () => {
			return 24.42
		}).map((mean, index) => {
			return index === 0
				? {
						...mean,
						time: NOW - 3 * HOUR
					}
				: mean
		})
	}).memory.direction, 'HEAT')
	// 8 recent means, but the newest started more than 30 minutes ago
	assert.equal(at(24.45, {
		low: 24.4,
		high: 25.4,
		means: offMeans(8, () => {
			return 24.42
		}).map(mean => {
			return {
				...mean,
				time: mean.time - 20 * MINUTE
			}
		})
	}).memory.direction, 'HEAT')
})

test('rev 16 item 55: more than 12 h after a HEAT run, a user transition and the room guard arm COOL only on evidence', () => {
	const old = {
		COOL: null,
		HEAT: NOW - 13 * HOUR
	}
	const fallingMeans = {
		low: 24.45,
		high: 25.4,
		means: offMeans(8, k => {
			return 24.45 + 0.025 * (k - 1)
		})
	}
	/**
	 * A user transition at target 22
	 * @param {Object} memory
	 * @param {number} room
	 * @returns {Object}
	 */
	const user = (memory, room) => {
		return step(memory, observation(NOW, {
			target: 22,
			room,
			userTransition: true
		}), settings, NOW)
	}

	// Within 12 h nothing arms COOL, as item 46; after 12 h a room still falling keeps HEAT too
	assert.equal(user(afterHeat(24.4, fallingMeans, { lastRan: old }), 24.4).memory.direction, 'HEAT')
	assert.equal(user(afterHeat(24.4, fallingMeans, {
		lastRan: old,
		phase: 'REST',
		direction: null
	}), 24.4).memory.phase, 'REST')
	// After 12 h a level room arms COOL from the estimate
	assert.equal(user(afterHeat(24.45, {
		low: 24.4,
		high: 25.4,
		means: offMeans(8, () => {
			return 24.42
		})
	}, { lastRan: old }), 24.45).memory.direction, 'COOL')

	// Rule 6, both call sites: the room rising 0.8 °C/h at 27.5 (target 25) with the stretch's lowest mean at 27.4 is not
	// evidence yet (moved 0.1); once the lowest mean is 26.5 it is (moved 1.0). At 1 °C/h or faster the guard needs no
	// evidence (the next test)
	/**
	 * @param {Object} overrides
	 * @param {number} low
	 * @returns {Object}
	 */
	const guard = (overrides, low) => {
		return step(memoryWith({
			offSince: NOW - 2 * HOUR,
			offStretch: {
				since: NOW - 2 * HOUR,
				bucket: null,
				low,
				high: 27.5,
				// Rising from the lowest mean to 27.3 (rev 17 item 64: the room at its extreme of the stretch)
				means: offMeans(3, k => {
					return [27.3, (low + 27.3) / 2, low][k - 1]
				})
			},
			lastRan: old,
			readings: offReadings(19, i => {
				return 27.5 - 0.8 * i * READING / HOUR
			}),
			...overrides
		}), observation(NOW, { room: 27.5 }), settings, NOW)
	}

	for (const phase of [{ phase: 'REST' }, {
		phase: 'ARMED',
		direction: 'HEAT'
	}]) {
		const held = guard(phase, 27.4)

		assert.equal(held.memory.phase, phase.phase, JSON.stringify(held.events))
		assert.equal(held.memory.direction, phase.direction ?? null)
		assert.ok(held.events.some(event => {
			return event.type === 'memory'
		}))

		const reversed = guard(phase, 26.5)

		assert.deepEqual([reversed.memory.phase, reversed.memory.direction], ['ARMED', 'COOL'], JSON.stringify(phase))
		assert.ok(reversed.events.some(event => {
			return event.type === 'info'
		}))

		// Rev 17 item 64: the same rise coming back from a dip (the stretch was at 28 before it) is not evidence
		const rebound = step(memoryWith({
			offSince: NOW - 2 * HOUR,
			offStretch: {
				since: NOW - 2 * HOUR,
				bucket: null,
				low: 26.5,
				high: 28,
				// Rev 18 item 72: the level before the lowest point
				highAtLow: 28,
				means: offMeans(3, k => {
					return [27, 26.5, 28][k - 1]
				})
			},
			lastRan: old,
			readings: offReadings(19, i => {
				return 27.5 - 0.8 * i * READING / HOUR
			}),
			...phase
		}), observation(NOW, { room: 27.5 }), settings, NOW)

		assert.deepEqual([rebound.memory.phase, rebound.memory.direction], [phase.phase, phase.direction ?? null], JSON.stringify(rebound.events))
		// With no run remembered, the guard needs no evidence
		assert.equal(guard({
			...phase,
			lastRan: {
				COOL: null,
				HEAT: null
			}
		}, 27.4).memory.direction, 'COOL')
	}
})

test('the room guard arms the opposite mode without the opposite-mode memory\'s evidence when the room moves at least 1 °C/h that way', () => {
	/**
	 * 100 minutes after a run in the mode opposite `side`, the AC off since (too short to read as flat): the room at `room` (target 25), moving
	 * `slope` °C/h toward `side` over the last 28.5 minutes, and the stretch's closest mean 0.1 °C behind it, so the
	 * opposite-mode memory alone holds `side`
	 * @param {'COOL'|'HEAT'} side
	 * @param {number} room
	 * @param {number} slope
	 * @param {Object} phase
	 * @returns {Object}
	 */
	const guard = (side, room, slope, phase) => {
		const toward = side === 'COOL' ? 1 : -1
		const closest = room - toward * 0.1

		return step(memoryWith({
			offSince: NOW - 100 * MINUTE,
			offStretch: {
				since: NOW - 100 * MINUTE,
				bucket: null,
				low: side === 'COOL' ? closest : room,
				high: side === 'COOL' ? room : closest,
				means: offMeans(3, () => {
					return closest
				})
			},
			lastRan: {
				COOL: side === 'COOL' ? null : NOW - 100 * MINUTE - READING,
				HEAT: side === 'COOL' ? NOW - 100 * MINUTE - READING : null
			},
			readings: offReadings(19, i => {
				return room - toward * slope * i * READING / HOUR
			}),
			...phase
		}), observation(NOW, { room }), settings, NOW)
	}
	/**
	 * @param {Object} result
	 * @returns {boolean}
	 */
	const blocked = result => {
		return result.events.some(event => {
			return event.type === 'memory'
		})
	}

	// After a HEAT run, 2.3 °C above the target (past the reach in REST and in ARMED(HEAT)): the sun rising 1.5 °C/h
	// arms COOL; rising 1 °C/h (0.82 °C/h once the guard shrinks it for noise) the memory still holds COOL
	for (const phase of [{
		phase: 'REST',
		direction: null
	}, {
		phase: 'ARMED',
		direction: 'HEAT'
	}]) {
		const fast = guard('COOL', 27.3, 1.5, phase)

		assert.deepEqual([fast.memory.phase, fast.memory.direction], ['ARMED', 'COOL'], JSON.stringify(fast.events))

		const slow = guard('COOL', 27.3, 1, phase)

		assert.deepEqual([slow.memory.phase, slow.memory.direction], [phase.phase, phase.direction], JSON.stringify(slow.events))
		assert.ok(blocked(slow))
	}

	// The HEAT side mirrors it after a COOL run
	const heat = guard('HEAT', 22.7, 1.5, {
		phase: 'REST',
		direction: null
	})

	assert.deepEqual([heat.memory.phase, heat.memory.direction], ['ARMED', 'HEAT'], JSON.stringify(heat.events))

	const slowHeat = guard('HEAT', 22.7, 1, {
		phase: 'REST',
		direction: null
	})

	assert.equal(slowHeat.memory.phase, 'REST')
	assert.ok(blocked(slowHeat))
})

test('within 3 h of a run, an estimate arms the opposite mode only once the room is more than 1.2 °C past the target that way, unless the room was at or past the target that way before the run', () => {
	/**
	 * Target 25, `hours` after a run in the mode opposite `side`, the AC off since: the room at `past` °C past the target
	 * toward `side`, having moved 0.4 °C that way over the stretch's last four means (so the opposite-mode memory allows
	 * `side`), and an estimate deciding `side`, sustained for 40 minutes. `before`: the room before that run (the
	 * stretch's preRunLevel), °C past the target toward `side` (negative: short of it), or null for unknown
	 * @param {'COOL'|'HEAT'} side
	 * @param {number} past
	 * @param {number} hours
	 * @param {Object} phase
	 * @param {null|number} before
	 * @returns {Object}
	 */
	const at = (side, past, hours, phase, before) => {
		const toward = side === 'COOL' ? 1 : -1
		const room = 25 + toward * past
		const offSince = NOW - hours * HOUR
		const ran = side === 'COOL' ? 'HEAT' : 'COOL'

		return step(memoryWith({
			phase: 'ARMED',
			direction: ran,
			lastRan: {
				COOL: null,
				HEAT: null,
				[ran]: offSince - READING
			},
			offSince,
			offStretch: {
				since: offSince,
				bucket: null,
				low: side === 'COOL' ? room - 0.4 : room,
				high: side === 'COOL' ? room : room + 0.4,
				means: offMeans(4, k => {
					return room - toward * 0.1 * k
				}),
				preRunLevel: before === null ? null : 25 + toward * before
			},
			readings: offReadings(6, () => {
				return room
			}),
			estimates: [estimate(25 + toward * 3, 0.3, NOW - 5 * MINUTE)],
			pending: {
				decision: side,
				since: NOW - 40 * MINUTE,
				last: NOW - READING,
				stretch: offSince,
				stretches: 1
			},
			lastStep: NOW - READING,
			...phase
		}), observation(NOW, { room }), settings, NOW)
	}

	for (const phase of [{}, {
		phase: 'REST',
		direction: null
	}, {
		phase: 'UNDECIDED',
		direction: null
	}]) {
		for (const side of /** @type {('COOL'|'HEAT')[]} */ (['COOL', 'HEAT'])) {
			const ran = side === 'COOL' ? 'HEAT' : 'COOL'
			const before = phase.phase ? [phase.phase, phase.direction] : ['ARMED', ran]
			// 1 h after the run, 1 °C past the target: the room still carries the run's heat (or cold), resting peaks
			// about 1.0-1.4 °C past the target in MG
			const near = at(side, 1, 1, phase, null)

			assert.deepEqual([near.memory.phase, near.memory.direction], before, `${side} ${JSON.stringify(phase)}: ${JSON.stringify(near.events)}`)
			assert.ok(near.events.some(event => {
				return event.type === 'memory'
			}), JSON.stringify(near.events))

			// 1.3 °C past the target: arms
			const far = at(side, 1.3, 1, phase, null)

			assert.deepEqual([far.memory.phase, far.memory.direction], ['ARMED', side], `${side} ${JSON.stringify(phase)}: ${JSON.stringify(far.events)}`)

			// 4 h after the run, 1 °C past the target: arms as before
			const later = at(side, 1, 4, phase, null)

			assert.deepEqual([later.memory.phase, later.memory.direction], ['ARMED', side], `${side} ${JSON.stringify(phase)}: ${JSON.stringify(later.events)}`)

			// The run brought the room from 1 °C short of the target: it waits as without a known level
			const fromShort = at(side, 1, 1, phase, -1)

			assert.deepEqual([fromShort.memory.phase, fromShort.memory.direction], before, `${side} ${JSON.stringify(phase)}: ${JSON.stringify(fromShort.events)}`)

			// The room was at the target, or 0.3 °C past it that way, before the run (a reading dip started it, item 75's
			// rampDips): arms at 1 °C past, 1 h after the run
			for (const level of [0, 0.3]) {
				const dipRun = at(side, 1, 1, phase, level)

				assert.deepEqual([dipRun.memory.phase, dipRun.memory.direction], ['ARMED', side], `${side} ${level} ${JSON.stringify(phase)}: ${JSON.stringify(dipRun.events)}`)
			}
		}
	}
})

test('rev 16 item 55a: the mode the AC last ran in is remembered until the other mode runs, however long ago', () => {
	/**
	 * Rule 5 at target 22 with the last runs at these times, the room still falling
	 * @param {{COOL: null|number, HEAT: null|number}} lastRan
	 * @returns {string}
	 */
	const direction = lastRan => {
		return step(afterHeat(24.4, {
			low: 24.45,
			high: 25.4,
			means: offMeans(8, k => {
				return 24.45 + 0.025 * (k - 1)
			})
		}, { lastRan }), observation(NOW, {
			target: 22,
			room: 24.4
		}), settings, NOW).memory.direction
	}

	assert.equal(direction({
		COOL: null,
		HEAT: NOW - 30 * 24 * HOUR
	}), 'HEAT')
	// A later COOL run: COOL is the mode remembered, so arming COOL needs nothing
	assert.equal(direction({
		COOL: NOW - 20 * HOUR,
		HEAT: NOW - 30 * HOUR
	}), 'COOL')
})

test('rev 16 item 55b: offStretch keeps its last 12 means, through migration', () => {
	let memory = memoryWith({
		phase: 'ARMED',
		direction: 'HEAT',
		offSince: NOW - 10 * MINUTE,
		lastStep: NOW - READING
	})

	// 4 hours of AC-off readings, one every 90 s
	for (let time = NOW; time <= NOW + 4 * HOUR; time += READING) {
		memory = step(memory, observation(time, { room: 24 + (time - NOW) / HOUR * 0.1 }), settings, time).memory
	}

	const means = memory.offStretch.means

	assert.equal(means.length, 12)
	assert.ok(means.every((mean, index) => {
		return index === 0 || mean.time - means[index - 1].time === 15 * MINUTE
	}), JSON.stringify(means))
	assert.ok(Math.abs(means[11].value - (24 + (means[11].time + 7 * MINUTE - NOW) / HOUR * 0.1)) < 0.01, JSON.stringify(means))

	const saved = JSON.parse(JSON.stringify(memory))

	assert.deepEqual(migrateMemory(saved, 'HEAT', null, NOW + 4 * HOUR).offStretch.means, means)
	assert.deepEqual(migrateMemory({
		...saved,
		offStretch: {
			...saved.offStretch,
			means: [...means, {
				time: 'later',
				value: 1
			}, null]
		}
	}, 'HEAT', null, NOW + 4 * HOUR).offStretch.means, means)
	assert.deepEqual(migrateMemory({
		...saved,
		offStretch: {
			...saved.offStretch,
			means: undefined
		}
	}, 'HEAT', null, NOW + 4 * HOUR).offStretch.means, [])
})

/**
 * Step AC-off readings of a room settling from 25 toward 22 with time constant tauHours, rounded to 0.1
 * @returns {Object} the memory after `hours`
 */
function settle(memory, tauHours, hours) {
	let next = memory

	for (let time = NOW; time <= NOW + hours * HOUR; time += READING) {
		const room = Math.round((22 + 3 * Math.exp(-(time - NOW) / HOUR / tauHours)) * 10) / 10

		next = step(next, observation(time, { room }), settings, time).memory
	}

	return next
}

const AC_OFF = {
	phase: 'ARMED',
	direction: 'HEAT',
	offSince: NOW - 10 * MINUTE,
	lastStep: NOW - READING
}

test('rev 20 item 86: a long AC-off stretch gives one time constant fit, kept through migration and saves', () => {
	const memory = settle(memoryWith(AC_OFF), 5, 6)

	assert.equal(memory.tauFits.length, 1, JSON.stringify(memory.tauFits))
	assert.ok(Math.abs(Math.log(memory.tauFits[0].tau / 5)) < Math.log(1.2), JSON.stringify(memory.tauFits))
	assert.equal(memory.tauFits[0].since, memory.offStretch.since)
	assert.ok(memory.offStretch.tauMeans.length > 12 && memory.offStretch.tauMeans.length <= 48)

	const saved = JSON.parse(JSON.stringify(persistedMemory(memory, NOW + 6 * HOUR)))
	const migrated = migrateMemory(saved, 'HEAT', null, NOW + 6 * HOUR)

	assert.deepEqual(migrated.tauFits, memory.tauFits)
	assert.deepEqual(migrated.offStretch.tauMeans, memory.offStretch.tauMeans)
})

test('rev 20 item 86: migration drops invalid time constant fits, keeps the last 12, and starts with none', () => {
	const fit = index => {
		return {
			tau: 5 + index,
			width: 0.4,
			time: NOW + index * HOUR,
			since: NOW + index * HOUR
		}
	}
	const valid = Array.from({ length: 14 }, (_, index) => {
		return fit(index)
	})
	const stored = {
		...initialMemory('HEAT'),
		tauFits: [...valid, null, {
			...fit(20),
			tau: 'slow'
		}, {
			...fit(21),
			width: 0
		}, {
			...fit(22),
			since: undefined
		}]
	}

	assert.deepEqual(migrateMemory(stored, 'HEAT', null, NOW).tauFits, valid.slice(-12))
	assert.deepEqual(migrateMemory({
		...stored,
		tauFits: 'none'
	}, 'HEAT', null, NOW).tauFits, [])
	assert.deepEqual(migrateMemory(null, 'HEAT', null, NOW).tauFits, [])
	assert.deepEqual(initialMemory(null).tauFits, [])
	assert.deepEqual(migrateMemory({
		...stored,
		offStretch: {
			since: NOW,
			means: [],
			tauMeans: [{
				time: NOW,
				value: 24
			}, {
				time: 'x',
				value: 1
			}]
		}
	}, 'HEAT', null, NOW).offStretch.tauMeans, [{
		time: NOW,
		value: 24
	}])
})

test('rev 20 item 86: with the room\'s time constant learned, a room coming back from a HEAT run toward a base above the target arms COOL within 2 hours; unlearned, it waits', () => {
	const fits = [0, 1, 2].map(index => {
		return {
			tau: 10,
			width: 0.3,
			time: NOW - (index + 1) * 24 * HOUR,
			since: NOW - (index + 1) * 24 * HOUR
		}
	})
	const afterHeat = {
		...AC_OFF,
		lastRan: {
			COOL: null,
			HEAT: NOW - 20 * MINUTE
		},
		lastRunEnd: {
			COOL: null,
			HEAT: NOW - 20 * MINUTE
		}
	}
	/**
	 * When AUTO first arms COOL, with the room settling from 25 toward 23 (tau 10 h) at target 21
	 * @returns {null|number} hours after NOW
	 */
	const armsCool = memory => {
		let next = memory

		for (let time = NOW; time <= NOW + 4 * HOUR; time += READING) {
			const room = Math.round((23 + 2 * Math.exp(-(time - NOW) / HOUR / 10)) * 10) / 10

			next = step(next, observation(time, {
				room,
				target: 21
			}), settings, time).memory

			if (next.phase === 'ARMED' && next.direction === 'COOL') {
				return (time - NOW) / HOUR
			}
		}

		return null
	}
	const learned = armsCool(memoryWith({
		...afterHeat,
		tauFits: fits
	}))
	const unlearned = armsCool(memoryWith(afterHeat))

	assert.ok(learned !== null && learned <= 2, `learned: ${learned}`)
	assert.equal(unlearned, null)
})

test('rev 16 item 55e, rev 17 item 66a: migration with no stored memory counts the stored direction as the mode the AC last ran in, 12 h 1 min ago', () => {
	assert.deepEqual(migrateMemory(null, 'HEAT', null, NOW).lastRan, {
		COOL: null,
		HEAT: NOW - 12 * HOUR - MINUTE
	})
	assert.deepEqual(migrateMemory({ version: 7 }, 'COOL', null, NOW).lastRan, {
		COOL: NOW - 12 * HOUR - MINUTE,
		HEAT: null
	})
	assert.deepEqual(migrateMemory(null, null, null, NOW).lastRan, {
		COOL: null,
		HEAT: null
	})

	// A stored memory keeps its own
	assert.deepEqual(migrateMemory({
		...initialMemory('HEAT'),
		lastRan: {
			COOL: NOW - HOUR,
			HEAT: null
		}
	}, 'HEAT', null, NOW).lastRan, {
		COOL: NOW - HOUR,
		HEAT: null
	})

	// So a lost memory does not let the COOL over-read of a slow room arm COOL at the first estimate
	const lost = migrateMemory(null, 'HEAT', null, NOW)
	const result = step({
		...lost,
		estimates: [estimate(28, 0.3, NOW)]
	}, observation(NOW, {
		target: 22,
		room: 24.4,
		userTransition: true
	}), settings, NOW)

	assert.equal(result.memory.direction, 'HEAT', JSON.stringify(result.events))
})

test('rev 15 item 46: within 12 h of a HEAT run, a user transition arms COOL only far past the target and on the room\'s evidence', () => {
	/**
	 * @param {Object} memory
	 * @returns {Object}
	 */
	const user = memory => {
		return step(memory, observation(NOW, {
			target: 22,
			room: 24.4,
			userTransition: true
		}), settings, NOW)
	}
	const fallingFrom = {
		low: 24.4,
		high: 25.4
	}
	// From the estimate: ARMED(HEAT) keeps HEAT
	const kept = user(afterHeat(24.4, fallingFrom, {}))

	assert.equal(kept.memory.phase, 'ARMED')
	assert.equal(kept.memory.direction, 'HEAT')
	assert.deepEqual(kept.memory.license, {
		mode: 'HEAT',
		since: NOW
	})
	assert.ok(kept.events.some(event => {
		return event.type === 'memory'
	}))

	// From REST, the estimate or an UNSURE lean toward COOL rests
	assert.equal(user(afterHeat(24.4, fallingFrom, {
		phase: 'REST',
		direction: null
	})).memory.phase, 'REST')

	const unsure = user(afterHeat(24.4, fallingFrom, {
		phase: 'UNDECIDED',
		direction: null,
		estimates: [estimate(23, 1, NOW - 5 * MINUTE)]
	}))

	assert.equal(unsure.memory.phase, 'REST', JSON.stringify(unsure.events))

	// From the room's position: the room guard's reversal (2 °C/h up, 2.5 °C above the target) is held too: the stretch
	// fell from 25.4 to 24.4 and the room is back only 0.1 °C over its low
	const rising = {
		estimates: [],
		readings: offReadings(19, i => {
			return 24.5 - 2 * i * READING / HOUR
		})
	}

	assert.equal(user(afterHeat(24.5, fallingFrom, rising)).memory.direction, 'HEAT')
	// Without the HEAT run it reverses
	assert.equal(user(afterHeat(24.5, fallingFrom, {
		...rising,
		lastRan: {
			COOL: null,
			HEAT: null
		}
	})).memory.direction, 'COOL')
})

/**
 * After a run in `ran` 6.5 hours ago, REST, the AC off since: the stretch's 15 minute means fell from `from` to `low`
 * and the room is at `room` now, flat over the last 9 minutes, an estimate on the other side; the user sets `target`
 * @param {'COOL'|'HEAT'} ran
 * @param {{from: number, low: number, room: number, target: number}} shape
 * @returns {Object}
 */
function userAfterRun(ran, shape) {
	const offSince = NOW - 6.4 * HOUR
	const down = ran === 'COOL'
	const values = Array.from({ length: 12 }, (_, index) => {
		// The first four means fall from `from` to `low`, the rest climb back to `room`
		return index < 4
			? shape.from + (shape.low - shape.from) * index / 3
			: shape.low + (shape.room - shape.low) * (index - 3) / 8
	})

	return step(memoryWith({
		phase: 'REST',
		direction: null,
		lastRan: {
			COOL: ran === 'COOL' ? offSince - READING : null,
			HEAT: ran === 'HEAT' ? offSince - READING : null
		},
		offSince,
		offStretch: {
			since: offSince,
			bucket: null,
			low: Math.min(...values),
			high: Math.max(...values),
			highAtLow: down ? shape.from : null,
			lowAtHigh: down ? null : shape.from,
			preRunLevel: null,
			means: offMeans(12, k => {
				return values[12 - k]
			})
		},
		readings: offReadings(6, () => {
			return shape.room
		}),
		estimates: [estimate(down ? shape.target - 3.5 : shape.target + 3.5, 0.5, NOW - 5 * MINUTE)],
		lastStep: NOW - READING
	}), observation(NOW, {
		target: shape.target,
		room: shape.room,
		userTransition: true
	}), settings, NOW)
}

test('8 Dec: within 12 h of a COOL run, a user transition arms HEAT with the room more than the guard\'s reach under the new target and the stretch\'s evidence that it is not coming back', () => {
	// The Living Room at 15:04: the stretch fell from 23.7 to 21.3 after the COOL run and the room has climbed back to
	// 22.75; the target is raised to 26 (3.25 °C under it, 1 °C under the stretch's first mean)
	const living = userAfterRun('COOL', {
		from: 23.7,
		low: 21.3,
		room: 22.75,
		target: 26
	})

	assert.deepEqual([living.memory.phase, living.memory.direction], ['ARMED', 'HEAT'], JSON.stringify(living.events))
	assert.ok(living.events.some(event => {
		return event.type === 'memory' && event.reason.includes('arming HEAT')
	}), JSON.stringify(living.events))
	// Within the reach (band + 1 unit = 1.5 °C) of the target: waits, as before
	assert.equal(userAfterRun('COOL', {
		from: 23.7,
		low: 21.3,
		room: 22.75,
		target: 24
	}).memory.phase, 'REST')
	// Far under the target but no evidence: the room is back where the stretch began (no move away, not flat)
	assert.equal(userAfterRun('COOL', {
		from: 22.75,
		low: 21.3,
		room: 22.75,
		target: 26
	}).memory.phase, 'REST')
	// The summer mirror: after a HEAT run, the target lowered to 21 with the room 3.25 °C over it and further over than
	// where the stretch began
	assert.equal(userAfterRun('HEAT', {
		from: 23.25,
		low: 25.7,
		room: 24.25,
		target: 21
	}).memory.direction, 'COOL')
})

test('item 55 with the 8 Dec exception: a target lowered 4 °C under a room drifting back toward it after a HEAT run does not arm COOL; a room flat there for 2 h does', () => {
	/**
	 * ARMED(HEAT) three hours after a HEAT run, a COOL estimate; the user lowers the target to 21 with the room at 25
	 * @param {{low: number, high: number}} stretch
	 * @returns {Object}
	 */
	const user = stretch => {
		return step(afterHeat(25, stretch, {}), observation(NOW, {
			target: 21,
			room: 25,
			userTransition: true
		}), settings, NOW)
	}
	// Falling from 26 to 25 since the run: coming back toward the target
	const falling = user({
		low: 25,
		high: 26
	})

	assert.deepEqual([falling.memory.phase, falling.memory.direction], ['ARMED', 'HEAT'], JSON.stringify(falling.events))
	// Within 0.2 °C for the whole 3 h stretch: flat far past the target
	const flat = user({
		low: 24.95,
		high: 25.1
	})

	assert.deepEqual([flat.memory.phase, flat.memory.direction], ['ARMED', 'COOL'], JSON.stringify(flat.events))
})

test('rev 15 item 47: the room guard does not read 0.1 °C noise as moving, and needs 8 readings over 12 minutes', () => {
	/**
	 * REST at target 25 with the room at 27 after these readings
	 * @param {{time: number, value: number, on: boolean}[]} readings
	 * @param {number} room
	 * @returns {Object}
	 */
	const rest = (readings, room) => {
		return step(memoryWith({
			phase: 'REST',
			offSince: NOW - 2 * HOUR,
			readings
		}), observation(NOW, { room }), settings, NOW).memory
	}
	// Flat at 26.95 with the pod's quantization: a 15 minute slope of 0.4 °C/h (rev 14 flipped on it), shrunk to 0
	const noise = [26.9, 26.9, 27.0, 26.9, 26.9, 27.0, 26.9, 27.0, 27.0, 27.0]

	assert.equal(rest(offReadings(noise.length, i => {
		return noise[noise.length - i]
	}), 27).phase, 'REST')
	// A real rise of 2 °C/h over 30 minutes
	assert.deepEqual([rest(offReadings(19, i => {
		return 27 - 2 * i * READING / HOUR
	}), 27).phase, rest(offReadings(19, i => {
		return 27 - 2 * i * READING / HOUR
	}), 27).direction], ['ARMED', 'COOL'])

	// 3 °C/h: 8 readings (10.5 minutes) are not enough, 9 (12 minutes) are
	assert.equal(rest(offReadings(7, i => {
		return 27 - 3 * i * READING / HOUR
	}), 27).phase, 'REST')
	assert.equal(rest(offReadings(8, i => {
		return 27 - 3 * i * READING / HOUR
	}), 27).direction, 'COOL')
})

test('rev 15 item 48: with a stale Climate React setup in Sensibo, ARMED leaves the AC as reported, but switches off the opposite mode', () => {
	const memory = memoryWith({
		phase: 'ARMED',
		direction: 'HEAT'
	})
	/**
	 * Target lowered from 25 to 23 while Sensibo still holds HEAT at 25 (start 25, stop 26)
	 * @param {number} room
	 * @param {Object} reported
	 * @returns {Object}
	 */
	const at = (room, reported) => {
		return step(memory, observation(NOW, {
			target: 23,
			room,
			reported: {
				climateReact: armedSetup('HEAT', 25, false),
				...reported
			}
		}), settings, NOW)
	}
	// Past the new start (23): no plugin start; past the new stop (24) while running: no plugin stop
	const cold = at(22.5, {})

	assert.deepEqual(cold.wanted.ac, {
		on: false,
		mode: null
	})
	assert.ok(cold.events.some(event => {
		return event.type === 'wait'
	}))
	assert.equal(cold.wanted.climateReact.low, 23)
	assert.deepEqual(at(24.5, {
		on: true,
		mode: 'HEAT'
	}).wanted.ac, {
		on: true,
		mode: 'HEAT'
	})
	// A COOL run is still switched off
	assert.deepEqual(at(24.5, {
		on: true,
		mode: 'COOL'
	}).wanted.ac, {
		on: false,
		mode: null
	})
	// Once the new setup lands, the thresholds act again
	assert.equal(at(22.5, { climateReact: armedSetup('HEAT', 23, false) }).wanted.ac.on, true)
	assert.equal(at(24.5, {
		on: true,
		mode: 'HEAT',
		climateReact: armedSetup('HEAT', 23, false)
	}).wanted.ac.on, false)
})

test('rev 15 item 48: REST and the Active off latch retry a Climate React disable every refresh', () => {
	const everyRefresh = (memory, overrides) => {
		return step(memoryWith(memory), observation(NOW, overrides), settings, NOW).wanted.climateReactEveryRefresh
	}

	assert.equal(everyRefresh({ phase: 'REST' }, {}), true)
	assert.equal(everyRefresh({
		phase: 'ARMED',
		direction: 'HEAT'
	}, {}), false)
	assert.equal(everyRefresh({
		phase: 'HELD',
		direction: 'HEAT',
		heldUntil: NOW + HOUR
	}, {}), false)
	assert.equal(everyRefresh({ lastActive: true }, {
		active: false,
		reported: {
			on: true,
			mode: 'HEAT',
			climateReact: armedSetup('HEAT', 25, false)
		}
	}), true)
	// Not active and nothing latched
	assert.equal(everyRefresh({ lastActive: false }, { active: false }), false)
	assert.equal(everyRefresh({}, {
		auto: false,
		manualMode: 'HEAT'
	}), false)
})

test('rev 15 item 50: after 6 minutes waiting for Climate React, a disabled one lets the start go ahead, with one warning', () => {
	const memory = memoryWith({
		phase: 'ARMED',
		direction: 'HEAT'
	})
	const waited = run(memory, NOW, NOW + 9 * MINUTE, () => {
		return { room: 24.9 }
	}, settings)
	const on = waited.history.map(entry => {
		return entry.wanted.ac.on
	})
	const warnings = waited.history.filter(entry => {
		return entry.events.some(event => {
			return event.type === 'warning'
		})
	}).map(entry => {
		return (entry.time - NOW) / MINUTE
	})

	assert.deepEqual(on, [false, false, false, false, true, true, true])
	assert.deepEqual(warnings, [6])

	// A foreign setup Sensibo reports enabled never lets it start (rev 15 item 48)
	assert.ok(run(memory, NOW, NOW + 12 * MINUTE, () => {
		return {
			room: 24.9,
			reported: { climateReact: armedSetup('COOL', 25, false) }
		}
	}, settings).history.every(entry => {
		return !entry.wanted.ac.on
	}))

	// The room leaving the start line ends the wait: the clock starts again
	const left = run(memory, NOW, NOW + 9 * MINUTE, time => {
		return { room: time === NOW + 3 * MINUTE ? 25.5 : 24.9 }
	}, settings)

	assert.equal(left.history[4].wanted.ac.on, false)
	assert.equal(left.history[6].wanted.ac.on, false)
})

test('rev 15 item 49: with sharedOutdoorUnit, an estimate never arms against a direction another pod is armed in', () => {
	const heating = [{
		on: false,
		mode: 'HEAT',
		climateReact: armedSetup('HEAT', 25, false),
		armed: null
	}]
	// Armed earlier in this pass, its Climate React not written yet
	const armedThisPass = [{
		on: false,
		mode: 'COOL',
		climateReact: null,
		armed: 'HEAT'
	}]
	const cool = [estimate(28, 0.3, NOW - 5 * MINUTE)]
	const sustainedCool = {
		decision: 'COOL',
		since: NOW - 40 * MINUTE,
		last: NOW - READING,
		stretch: null,
		stretches: 0
	}
	/**
	 * @param {Object} memory
	 * @param {Object} overrides
	 * @param {Object} options
	 * @returns {Object}
	 */
	const at = (memory, overrides, options) => {
		return step(memoryWith({
			estimates: cool,
			...memory
		}), observation(NOW, {
			room: 26,
			...overrides
		}), options, NOW)
	}

	for (const otherPods of [heating, armedThisPass]) {
		// Rule 2
		const user = at({}, {
			userTransition: true,
			otherPods
		}, shared)

		assert.equal(user.memory.phase, 'REST', JSON.stringify(otherPods))
		assert.ok(user.events.some(event => {
			return event.type === 'group'
		}))
		// Rule 9
		assert.equal(at({}, { otherPods }, shared).memory.phase, 'REST')
		// Rule 5: rests instead
		assert.equal(at({
			phase: 'ARMED',
			direction: 'HEAT',
			pending: sustainedCool
		}, { otherPods }, shared).memory.phase, 'REST')
		// Rule 8: stays
		assert.equal(at({
			phase: 'REST',
			pending: sustainedCool
		}, { otherPods }, shared).memory.phase, 'REST')
		// The flag off (the alpha.18 default): not gated
		assert.equal(at({}, { otherPods }, settings).memory.direction, 'COOL')
	}

	// A neighbor armed the same way, or one whose setup only stops the AC, does not gate
	for (const otherPods of [[{
		...heating[0],
		climateReact: armedSetup('COOL', 25, false)
	}], [{
		...heating[0],
		climateReact: armedSetup('HEAT', 25, true)
	}]]) {
		assert.equal(at({}, { otherPods }, shared).memory.direction, 'COOL', JSON.stringify(otherPods))
	}

	// A mode the user picked is not gated, nor is the room guard
	assert.equal(at({}, {
		auto: false,
		manualMode: 'COOL',
		otherPods: heating
	}, shared).memory.direction, 'COOL')
	assert.equal(at({
		phase: 'REST',
		estimates: [],
		offSince: NOW - 2 * HOUR,
		readings: offReadings(19, i => {
			return 27.5 - 2 * i * READING / HOUR
		})
	}, {
		room: 27.5,
		otherPods: heating
	}, shared).memory.direction, 'COOL')
})

test('rev 16 item 57: a stop-only Climate React Sensibo has not reported 6 minutes after the gap opened is replaced by a disable for the rest of the gap', () => {
	// ARMED(HEAT) 10 minutes after a COOL run: the gap blocks HEAT for 50 more minutes
	const memory = memoryWith({
		phase: 'ARMED',
		direction: 'HEAT',
		lastRunEnd: {
			COOL: NOW - 10 * MINUTE,
			HEAT: null
		},
		runGap: {
			COOL: HOUR,
			HEAT: null
		}
	})
	/**
	 * @param {Object} reported
	 * @returns {Object[]}
	 */
	const wantedOver = reported => {
		return run(memory, NOW, NOW + 9 * MINUTE, () => {
			return {
				room: 25.5,
				reported
			}
		}, settings).history.map(entry => {
			return entry.wanted.climateReact
		})
	}
	// Sensibo keeps the full HEAT setup (it rejected the null start side)
	const rejected = wantedOver({ climateReact: armedSetup('HEAT', 25, false) })

	assert.deepEqual(rejected.map(wanted => {
		return wanted.enabled ? wanted.stopOnly : 'off'
	}), [true, true, true, true, 'off', 'off', 'off'])

	// Once Sensibo reported it, stop-only stays
	assert.ok(wantedOver({ climateReact: armedSetup('HEAT', 25, true) }).every(wanted => {
		return wanted.enabled && wanted.stopOnly
	}))

	// With the disable in Sensibo, the gap still blocks the start; when the gap ends the full setup is wanted again
	const later = run(memory, NOW, NOW + 52 * MINUTE, time => {
		return {
			room: 24.5,
			// The disable lands at minute 6
			reported: {
				climateReact: {
					...armedSetup('HEAT', 25, false),
					enabled: time < NOW + 6 * MINUTE
				}
			}
		}
	}, settings)
	const inGap = later.history.filter(entry => {
		return entry.time >= NOW + 6 * MINUTE && entry.time < NOW + 50 * MINUTE
	})

	assert.ok(inGap.every(entry => {
		return !entry.wanted.climateReact.enabled && !entry.wanted.ac.on
	}), JSON.stringify(inGap.map(entry => {
		return entry.wanted
	})))
	assert.deepEqual([later.wanted.climateReact.enabled, later.wanted.climateReact.stopOnly], [true, false])
	assert.equal(later.memory.stopOnly, null)
})

test('rev 16 item 58: a failing Climate React disable is retried every refresh for 10 minutes, then every 3 minutes', () => {
	const enabled = { climateReact: armedSetup('HEAT', 25, false) }
	const failing = run(memoryWith({ phase: 'REST' }), NOW, NOW + 12 * MINUTE, () => {
		return { reported: enabled }
	}, settings)

	assert.deepEqual(failing.history.map(entry => {
		return entry.wanted.climateReactEveryRefresh
	}), [true, true, true, true, true, true, true, false, false])
	assert.equal(failing.memory.disableSince, NOW)

	// Once Sensibo reports it disabled the clock resets, and a later failing disable gets its 10 minutes again
	const taken = step(failing.memory, observation(NOW + 13.5 * MINUTE, {}), settings, NOW + 13.5 * MINUTE)

	assert.equal(taken.memory.disableSince, null)
	assert.equal(step(taken.memory, observation(NOW + 15 * MINUTE, { reported: enabled }), settings, NOW + 15 * MINUTE).wanted.climateReactEveryRefresh, true)
})

test('rev 16 item 59: the warning that a start went ahead without Climate React is logged at most once an hour', () => {
	const waited = run(memoryWith({
		phase: 'ARMED',
		direction: 'HEAT'
	}), NOW, NOW + 70 * MINUTE, time => {
		// The room leaves the start line once, which ends the first wait
		return { room: time === NOW + 12 * MINUTE ? 25.5 : 24.9 }
	}, settings)

	assert.deepEqual(waited.history.filter(entry => {
		return entry.events.some(event => {
			return event.type === 'warning'
		})
	}).map(entry => {
		return (entry.time - NOW) / MINUTE
	}), [6, 66])
	assert.equal(migrateMemory(JSON.parse(JSON.stringify(waited.memory)), null, null, NOW + 70 * MINUTE).waitWarnedAt, NOW + 66 * MINUTE)
})

test('rev 16 item 60: a run Sensibo stopped during a refresh gap that no refresh saw starts a new AC-off stretch at its stop', () => {
	// 12 AC-off samples over 16.5 minutes before the gap
	const segment = Array.from({ length: 12 }, (_, i) => {
		return {
			time: NOW - 45 * MINUTE + i * READING,
			value: 23 + (i % 2) * 0.1
		}
	})
	const result = step(memoryWith({
		phase: 'ARMED',
		direction: 'HEAT',
		lastStep: NOW - 25 * MINUTE,
		offSince: NOW - 3 * HOUR,
		segment,
		segmentStart: segment[0].time
	}), observation(NOW, {
		room: 25.8,
		reported: {
			mode: 'HEAT',
			changedAt: NOW - 8 * MINUTE
		}
	}), settings, NOW).memory

	assert.equal(result.offSince, NOW - 8 * MINUTE)
	assert.equal(result.offStretch.since, NOW - 8 * MINUTE)
	assert.equal(result.lastRunEnd.HEAT, NOW - 8 * MINUTE)
	// The 10 minute settle applies: the reading 8 minutes after the stop feeds neither the stretch nor the segment
	assert.equal(result.offStretch.bucket, null)
	assert.deepEqual(result.segment, [])
	// The stretch before the gap ended: its estimate is made
	assert.ok(result.estimates.some(made => {
		return made.time === segment[11].time
	}), JSON.stringify(result.estimates))

	// Rev 18 item 73: a run a refresh saw starts its AC-off stretch at Sensibo's stop too, and the stop (the run-ward
	// extreme of the readings) stays the stretch's first value
	const seen = step(memoryWith({
		phase: 'ARMED',
		direction: 'HEAT',
		lastStep: NOW - 25 * MINUTE,
		acRun: {
			mode: 'HEAT',
			started: NOW - 40 * MINUTE,
			since: NOW - 40 * MINUTE,
			startTemperature: 24,
			low: 24,
			high: 25,
			nextCheck: NOW,
			starvedSeen: false
		}
	}), observation(NOW, {
		room: 25.8,
		reported: {
			mode: 'HEAT',
			changedAt: NOW - 8 * MINUTE
		}
	}), settings, NOW).memory

	assert.equal(seen.offSince, NOW - 8 * MINUTE)
	assert.equal(seen.offStretch.since, NOW - 8 * MINUTE)
	assert.deepEqual(seen.lastStop, {
		mode: 'HEAT',
		time: NOW - 8 * MINUTE,
		temperature: 25.8
	})
})

test('rev 15 item 51: migration drops an Active off latch saved more than 5 minutes ago', () => {
	const saved = lastStep => {
		return migrateMemory({
			...initialMemory(null),
			offLatch: true,
			lastStep
		}, null, null, NOW).offLatch
	}

	assert.equal(saved(NOW - MINUTE), true)
	assert.equal(saved(NOW - 6 * MINUTE), false)
	assert.equal(saved(null), false)
})

test('rev 15 item 52: a short run in the armed direction keeps the hour gap', () => {
	const ended = step(memoryWith({
		phase: 'ARMED',
		direction: 'HEAT',
		lastStep: NOW - READING,
		acRun: {
			mode: 'HEAT',
			started: NOW - 4 * MINUTE,
			since: NOW - 4 * MINUTE,
			startTemperature: 24.5,
			low: 24.5,
			high: 25,
			nextCheck: NOW + HOUR,
			starvedSeen: false
		}
	}), observation(NOW, { room: 25 }), settings, NOW).memory

	assert.equal(ended.runGap.HEAT, HOUR)
	assert.equal(startAllowed(ended, 'COOL', observation(NOW, {}).reported, NOW + 30 * MINUTE), false)
})

test('rev 15 item 54b: climateReactMatches compares thresholds within 0.05 °C (0.3 °C on Fahrenheit ACs) and the states', () => {
	const wanted = {
		enabled: true,
		direction: 'HEAT',
		stopOnly: false,
		low: 25,
		high: 26
	}
	const setup = held(wanted)

	assert.equal(climateReactMatches(setup, wanted, false), true)
	assert.equal(climateReactMatches({
		...setup,
		low: 25.05
	}, wanted, false), true)
	assert.equal(climateReactMatches({
		...setup,
		low: 25.06
	}, wanted, false), false)
	assert.equal(climateReactMatches({
		...setup,
		high: 26.3
	}, wanted, true), true)
	assert.equal(climateReactMatches({
		...setup,
		high: 26.4
	}, wanted, true), false)
	// Disabled, stop-only, the other direction, or none
	assert.equal(climateReactMatches({
		...setup,
		enabled: false
	}, wanted, false), false)
	assert.equal(climateReactMatches(held({
		...wanted,
		stopOnly: true
	}), wanted, false), false)
	assert.equal(climateReactMatches({
		...setup,
		lowState: {
			on: true,
			mode: 'COOL'
		}
	}, wanted, false), false)
	assert.equal(climateReactMatches(null, wanted, false), false)

	// A wanted disable matches anything disabled
	const disabled = {
		enabled: false,
		direction: null,
		stopOnly: false,
		low: null,
		high: null
	}

	assert.equal(climateReactMatches(null, disabled, false), true)
	assert.equal(climateReactMatches({
		...setup,
		enabled: false
	}, disabled, false), true)
	assert.equal(climateReactMatches(setup, disabled, false), false)
})

test('rev 17 item 64: the room at a stop is the run-ward extreme of the last 5 minutes of readings, not one jittered reading', () => {
	/**
	 * A run in `mode` that Sensibo reports stopped at NOW, the last readings given (the newest arriving with the stop)
	 * @param {'HEAT'|'COOL'} mode
	 * @param {number[]} values  readings 4.5, 3 and 1.5 minutes before NOW, then the one at NOW
	 * @returns {number}
	 */
	const stopAt = (mode, values) => {
		return step(memoryWith({
			phase: 'ARMED',
			direction: mode,
			acRun: {
				mode,
				started: NOW - HOUR,
				since: NOW - HOUR,
				startTemperature: 23,
				low: 23,
				high: 25.1,
				nextCheck: NOW + HOUR,
				starvedSeen: false
			},
			readings: values.slice(0, 3).map((value, index) => {
				return {
					time: NOW - (3 - index) * READING,
					value,
					on: true
				}
			}),
			lastStep: NOW - READING
		}), observation(NOW, {
			room: values[3],
			reported: {
				on: false,
				mode
			}
		}), settings, NOW).memory.lastStop.temperature
	}

	// The 4.5 minute old reading is inside the window, the newest at the stop reads 0.2 °C low
	assert.equal(stopAt('HEAT', [25.1, 25.0, 25.1, 24.9]), 25.1)
	assert.equal(stopAt('COOL', [22.9, 23.0, 22.9, 23.1]), 22.9)
})

test('rev 17 item 65: more than 12 h after a HEAT run, flat also needs the 8 means within 0.25 °C of each other', () => {
	/**
	 * Rule 5 at target 22, the HEAT run 13 hours ago, the room at 24.45 near the last mean
	 * @param {number[]} values  the 8 means, oldest first
	 * @returns {Object}
	 */
	const at = values => {
		return step(afterHeat(24.45, {
			low: Math.min(...values),
			high: 25.4,
			means: offMeans(8, k => {
				return values[8 - k]
			})
		}, {
			lastRan: {
				COOL: null,
				HEAT: NOW - 13 * HOUR
			}
		}), observation(NOW, {
			target: 22,
			room: 24.45
		}), settings, NOW)
	}

	// A level window arms COOL
	assert.equal(at([24.42, 24.4, 24.42, 24.4, 24.4, 24.42, 24.4, 24.42]).memory.direction, 'COOL')
	// The same window with a 0.3 °C bump in it: its slope is still level (it cancels), but the means span 0.3 °C
	const bumped = at([24.42, 24.4, 24.42, 24.7, 24.4, 24.42, 24.4, 24.42])

	assert.equal(bumped.memory.direction, 'HEAT', JSON.stringify(bumped.events))
})

test('rev 17 item 66b: state.lastMode seeds a lost memory\'s last-ran mode, ahead of the stored direction', () => {
	const seeded = NOW - 12 * HOUR - MINUTE

	assert.deepEqual(migrateMemory(null, null, 'COOL', NOW).lastRan, {
		COOL: seeded,
		HEAT: null
	})
	assert.deepEqual(migrateMemory(null, 'HEAT', 'COOL', NOW).lastRan, {
		COOL: seeded,
		HEAT: null
	})
	assert.equal(migrateMemory(null, 'HEAT', 'COOL', NOW).direction, 'HEAT')
	assert.deepEqual(migrateMemory(null, null, 'bogus', NOW).lastRan, {
		COOL: null,
		HEAT: null
	})
	// A stored memory with no last-ran mode takes it too; one with its own keeps it
	assert.deepEqual(migrateMemory(initialMemory(null), null, 'HEAT', NOW).lastRan, {
		COOL: null,
		HEAT: seeded
	})
	assert.deepEqual(migrateMemory({
		...initialMemory(null),
		lastRan: {
			COOL: NOW - HOUR,
			HEAT: null
		}
	}, null, 'HEAT', NOW).lastRan, {
		COOL: NOW - HOUR,
		HEAT: null
	})

	// lastMode is the later of the two, and step reports a change with a 'lastMode' event (the wiring writes
	// state.lastMode on it), once
	assert.equal(lastMode(memoryWith({
		lastRan: {
			COOL: NOW - HOUR,
			HEAT: NOW - 2 * HOUR
		}
	})), 'COOL')
	assert.equal(lastMode(initialMemory(null)), null)

	const heating = {
		reported: {
			on: true,
			mode: 'HEAT'
		},
		room: 23
	}
	const first = step(memoryWith({
		phase: 'ARMED',
		direction: 'HEAT',
		lastRan: {
			COOL: NOW - HOUR,
			HEAT: null
		}
	}), observation(NOW, heating), settings, NOW)

	assert.deepEqual(first.events.filter(event => {
		return event.type === 'lastMode'
	}), [{
		type: 'lastMode',
		to: 'HEAT'
	}])

	const second = step(first.memory, observation(NOW + READING, heating), settings, NOW + READING)

	assert.equal(second.events.filter(event => {
		return event.type === 'lastMode'
	}).length, 0)
})

test('rev 17 item 66c: rule 9 honors the opposite-mode memory, for the estimate and the alpha.14 room rule alike', () => {
	const old = {
		COOL: null,
		HEAT: NOW - 13 * HOUR
	}
	const undecided = {
		phase: 'UNDECIDED',
		direction: null,
		pending: null
	}
	// A COOL estimate (the slow room's over-read) while the room still falls: UNDECIDED stays, the memory says why
	const estimated = step(afterHeat(24.4, {
		low: 24.45,
		high: 25.4,
		means: offMeans(8, k => {
			return 24.45 + 0.025 * (k - 1)
		})
	}, {
		...undecided,
		lastRan: old
	}), observation(NOW, {
		target: 22,
		room: 24.4
	}), settings, NOW)

	assert.equal(estimated.memory.phase, 'UNDECIDED', JSON.stringify(estimated.events))
	assert.ok(estimated.events.some(event => {
		return event.type === 'memory'
	}))

	// No estimate: the room rule would arm COOL (the room 2.4 °C over the target), but the last run was HEAT
	/**
	 * @param {Object} lastRan
	 * @returns {Object}
	 */
	const roomRule = lastRan => {
		return step(memoryWith({
			...undecided,
			lastRan,
			offSince: NOW - 2 * HOUR,
			readings: offReadings(19, () => {
				return 24.4
			})
		}), observation(NOW, {
			target: 22,
			room: 24.4
		}), settings, NOW).memory
	}

	assert.equal(roomRule(old).phase, 'UNDECIDED')
	assert.deepEqual([roomRule({
		COOL: null,
		HEAT: null
	}).phase, roomRule({
		COOL: null,
		HEAT: null
	}).direction], ['ARMED', 'COOL'])
	// The last run's own mode needs no evidence
	assert.equal(roomRule({
		COOL: NOW - 13 * HOUR,
		HEAT: null
	}).direction, 'COOL')
})

test('rev 17 item 67: migration drops the wait, stop-only and disable clocks of a save older than 5 minutes', () => {
	/**
	 * @param {null|number} lastStep
	 * @returns {Object}
	 */
	const saved = lastStep => {
		return migrateMemory({
			...initialMemory('HEAT'),
			waitSince: NOW - 2 * MINUTE,
			stopOnly: {
				since: NOW - 2 * MINUTE,
				matched: true
			},
			disableSince: NOW - 2 * MINUTE,
			lastStep
		}, 'HEAT', null, NOW)
	}
	const pick = memory => {
		return [memory.waitSince, memory.stopOnly, memory.disableSince]
	}

	assert.deepEqual(pick(saved(NOW - MINUTE)), [NOW - 2 * MINUTE, {
		since: NOW - 2 * MINUTE,
		matched: true
	}, NOW - 2 * MINUTE])
	assert.deepEqual(pick(saved(NOW - 6 * MINUTE)), [null, null, null])
	assert.deepEqual(pick(saved(null)), [null, null, null])
})

test('rev 17 item 69: once Sensibo rejects a stop-only write, the pod remembers it and every later gap disables Climate React at once', () => {
	// ARMED(HEAT) 10 minutes after a COOL run: the gap blocks HEAT, so Climate React is wanted stop-only
	const inGap = memoryWith({
		phase: 'ARMED',
		direction: 'HEAT',
		lastRunEnd: {
			COOL: NOW - 10 * MINUTE,
			HEAT: null
		},
		runGap: {
			COOL: HOUR,
			HEAT: null
		}
	})
	const full = { climateReact: armedSetup('HEAT', 25, false) }
	const first = step(inGap, observation(NOW, {
		room: 25.5,
		reported: full
	}), settings, NOW)

	assert.deepEqual([first.wanted.climateReact.enabled, first.wanted.climateReact.stopOnly], [true, true])
	assert.equal(first.memory.stopOnlyRejected, false)

	// The sender reports the rejection: Climate React is disabled at once, not 6 minutes later
	const rejected = step(first.memory, observation(NOW + READING, {
		room: 25.5,
		reported: full,
		stopOnlyRejected: true
	}), settings, NOW + READING)

	assert.equal(rejected.memory.stopOnlyRejected, true)
	assert.equal(rejected.wanted.climateReact.enabled, false)

	// Kept while the plugin runs; a later gap disables at its first refresh
	const restored = {
		...rejected.memory,
		lastRunEnd: {
			COOL: NOW + 5 * HOUR - 10 * MINUTE,
			HEAT: null
		},
		stopOnly: null
	}
	const later = step(restored, observation(NOW + 5 * HOUR, {
		room: 25.5,
		reported: full
	}), settings, NOW + 5 * HOUR)

	assert.equal(later.wanted.climateReact.enabled, false, JSON.stringify(later.events))
	// Outside a gap the full setup is wanted as before
	const outside = step(restored, observation(NOW + 7 * HOUR, {
		room: 25.5,
		reported: full
	}), settings, NOW + 7 * HOUR)

	assert.deepEqual([outside.wanted.climateReact.enabled, outside.wanted.climateReact.stopOnly], [true, false])

	// Rev 18 item 74: a plugin start forgets the rejection (Sensibo may accept a null start state by then): the next gap
	// tries stop-only again
	const started = migrateMemory(JSON.parse(JSON.stringify(restored)), 'HEAT', null, NOW + 5 * HOUR)

	assert.equal(started.stopOnlyRejected, false)

	const retried = step(started, observation(NOW + 5 * HOUR, {
		room: 25.5,
		reported: full
	}), settings, NOW + 5 * HOUR)

	assert.deepEqual([retried.wanted.climateReact.enabled, retried.wanted.climateReact.stopOnly], [true, true])
})

/**
 * Rule 5 at target 22 three hours after a HEAT run (afterHeat): the stretch's 15 minute means oldest first
 * @param {number} current
 * @param {number[]} values
 * @param {Object} stretch  low, high, highAtLow, lowAtHigh, preRunLevel
 * @param {Object} overrides
 * @returns {Object}
 */
function afterHeatMeans(current, values, stretch, overrides) {
	return step(afterHeat(current, {
		means: offMeans(values.length, k => {
			return values[values.length - k]
		}),
		...stretch
	}, overrides), observation(NOW, {
		target: 22,
		room: current
	}), settings, NOW)
}

test('rev 18 item 71: a stretch that began inside a reading-only dip does not arm COOL when the dip ends; a room that keeps rising after it does', () => {
	// A HEAT run inside a dip stopped at 24.0 (the reading 0.9 °C low); the dip ends with a 0.9 °C step up
	const stop = {
		lastStop: {
			mode: 'HEAT',
			time: NOW - 3 * HOUR,
			temperature: 24.0
		}
	}
	const stretch = {
		low: 23.8,
		high: 24.7,
		highAtLow: 23.9,
		lowAtHigh: 23.8
	}

	// At the step: moved 0.9 °C, past every level, but the step is the disturbance ending
	assert.equal(afterHeatMeans(24.7, [23.9, 23.8, 24.7], stretch, stop).memory.direction, 'HEAT')
	// Two means after it, the room falls back toward its base (the disturbed run pushed it): still HEAT
	assert.equal(afterHeatMeans(24.4, [23.9, 23.8, 24.7, 24.6, 24.5], stretch, stop).memory.direction, 'HEAT')
	// One that keeps rising 0.2 °C past the means after the step has really moved
	const rising = afterHeatMeans(25.1, [23.9, 23.8, 24.7, 24.8, 24.9], {
		...stretch,
		high: 24.9
	}, stop)

	assert.equal(rising.memory.direction, 'COOL', JSON.stringify(rising.events))
	// A step split over two means (0.45 °C each) is one step
	assert.equal(afterHeatMeans(24.7, [23.9, 23.8, 24.25, 24.7], stretch, stop).memory.direction, 'HEAT')
	// A dip that began inside the stretch and its rebound are no disturbance: back past the level before the dip, COOL
	const rebound = afterHeatMeans(24.9, [24.5, 24.6, 23.9, 24.8], {
		low: 23.9,
		high: 24.8,
		highAtLow: 24.6,
		lowAtHigh: 23.9
	}, {
		lastStop: {
			mode: 'HEAT',
			time: NOW - 3 * HOUR,
			temperature: 24.3
		}
	})

	assert.equal(rebound.memory.direction, 'COOL', JSON.stringify(rebound.events))
})

test('rev 19 item 76: a one-interval step out of a room already rising is a fast room (sun), not a disturbance: COOL', () => {
	const stop = {
		lastStop: {
			mode: 'HEAT',
			time: NOW - 3 * HOUR,
			temperature: 24.0
		}
	}
	const stretch = {
		low: 24.0,
		high: 25.1,
		highAtLow: 24.0,
		lowAtHigh: 24.0
	}
	// Rising 1 °C/h, then 0.6 °C in one interval (rev 18 read the step alone and kept HEAT)
	const rising = afterHeatMeans(25.2, [24.0, 24.25, 24.5, 25.1], stretch, stop)

	assert.equal(rising.memory.direction, 'COOL', JSON.stringify(rising.events))
	// The same step out of a level room is still a disturbance
	assert.equal(afterHeatMeans(24.8, [24.0, 24.05, 24.1, 24.7], {
		...stretch,
		high: 24.7
	}, stop).memory.direction, 'HEAT')
})

test('rev 18 item 71: each stretch records the level before its run, and moved must pass it by 0.2 °C', () => {
	// The AC starts: the finished stretch is kept; when it stops, the new stretch reads the old one's last mean
	const before = memoryWith({
		phase: 'ARMED',
		direction: 'HEAT',
		offSince: NOW - 2 * HOUR,
		offStretch: {
			since: NOW - 2 * HOUR,
			bucket: null,
			low: 23.4,
			high: 23.9,
			highAtLow: 23.9,
			lowAtHigh: null,
			preRunLevel: null,
			means: offMeans(2, k => {
				return [23.4, 23.9][k - 1]
			})
		},
		lastStep: NOW - READING
	})
	const running = step(before, observation(NOW, {
		room: 23.4,
		reported: {
			on: true,
			mode: 'HEAT'
		}
	}), settings, NOW)

	assert.equal(running.memory.offSince, null)

	const stopped = step(running.memory, observation(NOW + 30 * MINUTE, {
		room: 25.5,
		reported: {
			on: false,
			mode: 'HEAT'
		}
	}), settings, NOW + 30 * MINUTE)

	assert.equal(stopped.memory.offStretch.since, NOW + 30 * MINUTE)
	assert.equal(stopped.memory.offStretch.preRunLevel, 23.4)

	// Rising 0.3 °C off the stretch's lowest mean (item 46's rising room) arms COOL, unless the room before the run was
	// higher than 0.2 °C under it
	const values = [24.4, 24.45, 24.5, 24.55, 24.6, 24.65]
	const rising = {
		low: 24.4,
		high: 24.65,
		highAtLow: null
	}

	assert.equal(afterHeatMeans(24.7, values, rising, {}).memory.direction, 'COOL')
	assert.equal(afterHeatMeans(24.7, values, {
		...rising,
		preRunLevel: 24.6
	}, {}).memory.direction, 'HEAT')
})

test('rev 18 item 72: a room that rose far after a HEAT run and now falls slowly arms COOL (rev 17 blocked it); a rebound still does not', () => {
	// The stretch began at 22.4 (its first, lowest mean), rose to 26.0, and falls 0.4 °C/h; the last 12 means
	const values = [25.0, 25.2, 25.4, 25.6, 25.8, 26.0, 26.0, 25.9, 25.8, 25.7, 25.6, 25.5]
	const falling = afterHeatMeans(25.45, values, {
		low: 22.4,
		high: 26.0,
		highAtLow: null,
		lowAtHigh: 22.4
	}, {
		lastStop: {
			mode: 'HEAT',
			time: NOW - 3 * HOUR,
			temperature: 22.5
		}
	})

	assert.equal(falling.memory.direction, 'COOL', JSON.stringify(falling.events))

	// The level before the lowest point: a room that fell from 25.4 to 24.4 and is back at 24.7 has not moved
	assert.equal(afterHeatMeans(24.7, [25.4, 25.0, 24.6, 24.4, 24.5, 24.6], {
		low: 24.4,
		high: 25.4,
		highAtLow: 25.4
	}, {}).memory.direction, 'HEAT')
})

test('rev 18 item 72: the stretch keeps the level before its lowest and highest means, through migration', () => {
	// A bucket of 23.0 finishes under the stretch's low: the high before it is kept
	const fed = step(memoryWith({
		phase: 'ARMED',
		direction: 'HEAT',
		offSince: NOW - 3 * HOUR,
		offStretch: {
			since: NOW - 3 * HOUR,
			bucket: {
				start: NOW - 16 * MINUTE,
				sum: 230,
				count: 10
			},
			low: 23.5,
			high: 24.5,
			highAtLow: 24.0,
			lowAtHigh: 23.5,
			preRunLevel: null,
			means: []
		},
		readings: offReadings(3, () => {
			return 23.1
		}),
		lastStep: NOW - READING
	}), observation(NOW, { room: 23.1 }), settings, NOW).memory.offStretch

	assert.deepEqual([fed.low, fed.high, fed.highAtLow, fed.lowAtHigh], [23, 24.5, 24.5, 23.5])

	/**
	 * @param {Object} stretch
	 * @returns {Object}
	 */
	const migrated = stretch => {
		return migrateMemory({
			...initialMemory('HEAT'),
			offStretch: {
				since: NOW - HOUR,
				bucket: null,
				low: 23.5,
				high: 24.5,
				means: [],
				...stretch
			}
		}, 'HEAT', null, NOW).offStretch
	}

	assert.deepEqual([migrated({}).highAtLow, migrated({}).lowAtHigh, migrated({}).preRunLevel], [24.5, 23.5, null])
	assert.deepEqual([migrated({
		highAtLow: null,
		lowAtHigh: 23.7,
		preRunLevel: 23.9
	}).highAtLow, migrated({
		highAtLow: null,
		lowAtHigh: 23.7,
		preRunLevel: 23.9
	}).lowAtHigh, migrated({ preRunLevel: 23.9 }).preRunLevel], [null, 23.7, 23.9])
})

test('persistedMemory leaves out the estimates that are no longer fresh, keeps paused ones, and changes nothing in memory', () => {
	const ctx = {
		center: 25,
		band: 0.5,
		unit: 1
	}
	const old = estimate(23, 0.3, NOW - 4 * HOUR)
	const paused = {
		...estimate(24, 0.3, NOW - 5 * HOUR),
		paused: 3 * HOUR
	}
	const recent = estimate(25, 0.3, NOW - HOUR)
	const memory = memoryWith({ estimates: [old, paused, recent] })
	const persisted = persistedMemory(memory, NOW)

	assert.deepEqual(persisted.estimates, [paused, recent])
	assert.equal(memory.estimates.length, 3)
	assert.deepEqual({
		...persisted,
		estimates: memory.estimates
	}, memory)
	// what a restart reads back decides the same
	assert.deepEqual(currentEstimate(migrateMemory(JSON.parse(JSON.stringify(persisted)), null, null, NOW), ctx, NOW), currentEstimate(memory, ctx, NOW))
})

test('resumeAfterOutage starts AUTO afresh, undecided, without reading-derived memory, and keeps AC history and learning', () => {
	const memory = memoryWith({
		phase: 'RUN',
		direction: 'HEAT',
		heldUntil: NOW + HOUR,
		run: {
			direction: 'COOL',
			start: NOW - 2 * HOUR,
			preSlope: 0,
			landedAt: null,
			acStart: null,
			acStartTemperature: null,
			resent: false
		},
		lastStop: {
			mode: 'HEAT',
			time: NOW - 3 * HOUR,
			temperature: 24.5
		},
		offSince: NOW - 3 * HOUR,
		acRun: {
			mode: 'COOL',
			started: NOW - 2 * HOUR,
			since: NOW - 2 * HOUR,
			startTemperature: 24,
			low: 23.5,
			high: 24,
			nextCheck: NOW - HOUR,
			starvedSeen: false
		},
		readings: [{
			time: NOW - 2 * HOUR,
			value: 24,
			on: false
		}],
		segment: [{
			time: NOW - 2 * HOUR,
			value: 24
		}],
		segmentStart: NOW - 3 * HOUR,
		offStretch: {
			since: NOW - 4 * HOUR,
			bucket: null,
			low: 23.8,
			high: 24.2,
			highAtLow: null,
			lowAtHigh: null,
			preRunLevel: null,
			means: [],
			tauMeans: []
		},
		estimates: [estimate(24, 0.3, NOW - 2 * HOUR)],
		pending: {
			decision: 'REST',
			since: NOW - 2 * HOUR,
			last: NOW - 2 * HOUR,
			stretch: NOW - 4 * HOUR,
			stretches: 1
		},
		tauFits: [{
			tau: 1.5,
			width: 0.3,
			time: NOW - 24 * HOUR,
			since: NOW - 30 * HOUR
		}],
		lastRan: {
			COOL: null,
			HEAT: NOW - 5 * HOUR
		},
		lastRunEnd: {
			COOL: null,
			HEAT: NOW - 5 * HOUR
		},
		cooldownUntil: {
			COOL: NOW + HOUR,
			HEAT: null
		}
	})
	const before = structuredClone(memory)
	const resumed = resumeAfterOutage(memory, NOW)

	assert.equal(resumed.resumedAt, NOW)
	assert.deepEqual(resumed.readings, [])
	assert.deepEqual(resumed.segment, [])
	assert.equal(resumed.segmentStart, null)
	assert.equal(resumed.offStretch, null)
	assert.deepEqual(resumed.estimates, [])
	assert.equal(resumed.pending, null)
	assert.equal(resumed.phase, 'UNDECIDED')
	assert.equal(resumed.direction, null)
	assert.equal(resumed.heldUntil, null)
	assert.equal(resumed.run, null)
	assert.equal(resumed.lastStop, null)
	assert.deepEqual({
		...resumed,
		phase: memory.phase,
		direction: memory.direction,
		heldUntil: memory.heldUntil,
		run: memory.run,
		lastStop: memory.lastStop,
		resumedAt: memory.resumedAt,
		readings: memory.readings,
		segment: memory.segment,
		segmentStart: memory.segmentStart,
		offStretch: memory.offStretch,
		estimates: memory.estimates,
		pending: memory.pending
	}, memory)
	assert.deepEqual(memory, before)
	// What step writes into in place is copied (tauFits is shared: step only ever replaces it)
	assert.notEqual(resumed.lastRan, memory.lastRan)
	assert.notEqual(resumed.cooldownUntil, memory.cooldownUntil)
})

test('the room rule reads no drift for 30 minutes after resumeAfterOutage: a reconnected pod\'s readings climbing back do not arm COOL; where the room sits still counts', () => {
	// The AC has been off for hours and never ran in either mode, so the opposite-mode memory holds nothing
	const before = memoryWith({ offSince: NOW - 3 * HOUR })
	/**
	 * When the room rule first armed (either of its paths), and which way
	 * @param {Object} result
	 * @returns {undefined|{time: number, direction: string}}
	 */
	const ruleArm = result => {
		const entry = result.history.find(item => {
			return item.events.some(event => {
				return event.type === 'phase' && event.reason.endsWith('room rule')
			})
		})

		return entry && {
			time: entry.time,
			direction: entry.memory.direction
		}
	}
	// Readings climbing back at 1.5 °C/h, near the target (as Living Room's on 8 Dec), for the first 14 minutes: no
	// estimate is formed yet, so only the room rule could arm
	const climb = ramp(24.4, 1.5, NOW)
	const climbing = memory => {
		return run(memory, NOW, NOW + 14 * MINUTE, time => {
			return { room: Math.round(climb(time) * 10) / 10 }
		}, settings)
	}
	// Without the hold the rule's slope reads the climb as drift and arms COOL within minutes
	const unheld = ruleArm(climbing({
		...resumeAfterOutage(before, NOW),
		resumedAt: null
	}))

	assert.equal(unheld?.direction, 'COOL')
	assert.ok(unheld.time < NOW + 10 * MINUTE)

	const held = climbing(resumeAfterOutage(before, NOW))

	assert.equal(ruleArm(held), undefined)
	assert.equal(held.memory.phase, 'UNDECIDED')

	// A room more than a unit under the target arms HEAT at once, with the user's transition or without
	for (const userTransition of [false, true]) {
		const low = step(resumeAfterOutage(before, NOW), observation(NOW, {
			room: 23.5,
			userTransition
		}), settings, NOW).memory

		assert.equal(low.phase, 'ARMED')
		assert.equal(low.direction, 'HEAT')
	}

	// It survives a restart
	assert.equal(migrateMemory(JSON.parse(JSON.stringify(held.memory)), null, null, NOW).resumedAt, NOW)
	assert.equal(migrateMemory(JSON.parse(JSON.stringify(before)), null, null, NOW).resumedAt, null)
})

test('no estimate arms within an hour of a run no refresh saw, on the AC-off stretch it began; a run a refresh saw holds nothing', () => {
	// A HEAT run that Sensibo stopped 10 minutes ago, during a 40 minute gap in the refreshes; its tail falls toward 24.6
	const stop = NOW - 10 * MINUTE
	const room = time => {
		return Math.round((24.6 + Math.exp(-(time - stop) / (23 * MINUTE))) * 10) / 10
	}
	const tail = seen => {
		return run(memoryWith({
			lastStep: NOW - 40 * MINUTE,
			lastRan: {
				COOL: null,
				HEAT: NOW - 40 * MINUTE
			},
			acRun: seen
				? {
						mode: 'HEAT',
						started: NOW - 40 * MINUTE,
						since: NOW - 40 * MINUTE,
						startTemperature: 24.5,
						low: 24.5,
						high: 25.5,
						nextCheck: NOW,
						starvedSeen: false
					}
				: null
		}), NOW, NOW + 2 * HOUR, time => {
			return {
				room: room(time),
				reported: {
					mode: 'HEAT',
					changedAt: stop
				}
			}
		}, settings)
	}
	/**
	 * When the estimate first armed
	 * @param {Object} result
	 * @returns {undefined|number}
	 */
	const armedAt = result => {
		return result.history.find(entry => {
			return entry.events.some(event => {
				return event.type === 'phase' && event.reason === 'estimate'
			})
		})?.time
	}
	const unseen = tail(false)
	const seen = tail(true)

	assert.equal(unseen.history[0].memory.unseenRunEnd, stop)
	assert.ok(unseen.history.some(entry => {
		return entry.events.some(event => {
			return event.type === 'memory' && event.reason.includes('no refresh saw')
		})
	}))
	assert.ok(armedAt(unseen) >= stop + HOUR, `armed ${(armedAt(unseen) - stop) / MINUTE} min after the stop`)
	assert.equal(unseen.memory.phase, 'ARMED')
	assert.equal(seen.history[0].memory.unseenRunEnd, null)
	assert.ok(armedAt(seen) < stop + 30 * MINUTE, `armed ${(armedAt(seen) - stop) / MINUTE} min after the stop`)
	// It survives a restart
	assert.equal(migrateMemory(JSON.parse(JSON.stringify(unseen.history[0].memory)), null, null, NOW).unseenRunEnd, stop)
})
