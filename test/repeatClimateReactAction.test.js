import {
	afterEach, beforeEach, mock, test
} from 'node:test'
import assert from 'node:assert/strict'
import AirConditioner from '../homekit/AirConditioner.js'
import refreshState from '../sensibo/refreshState.js'
import {
	acDevice, callsTo, makeAirConditioner, settle
} from './helpers.js'

const NOW = Date.parse('2026-09-01T12:00:00Z')
const SECOND = 1000

beforeEach(() => {
	mock.timers.enable({
		apis: ['setTimeout', 'Date'],
		now: NOW
	})
})

afterEach(() => {
	mock.timers.reset()
})

/**
 * An AC state change event as Sensibo's events API returns it
 * @param {number} time
 * @param {string} reason 'Trigger' (Climate React) or 'UserAPI'
 * @param {Object} resultingAcState
 */
function acEvent(time, reason, resultingAcState) {
	return {
		eventKind: 1000000,
		timestamp: new Date(time).toISOString(),
		details: {
			reason,
			resultingAcState
		}
	}
}

const climateReactResult = {
	on: true,
	mode: 'cool',
	targetTemperature: 20,
	temperatureUnit: 'C',
	fanLevel: 'high',
	swing: 'stopped',
	horizontalSwing: 'stopped',
	light: 'on'
}

/** A device refresh with Climate React enabled (or not) */
function refreshedDevice(climateReactEnabled) {
	return acDevice({}, {
		location: { id: 'loc1' },
		smartMode: { enabled: climateReactEnabled }
	})
}

function makeAc(config) {
	const made = makeAirConditioner({
		enableRepeatClimateReactAction: true,
		refreshDelay: 5 * SECOND,
		pollingInterval: 0,
		syncHomeKitCache: () => {},
		...config
	}, {})

	made.platform.activeAccessories = [made.ac]

	return made
}

/** Run one polling refresh (sensibo/refreshState.js) against the given devices */
async function refreshOnce(platform, devices) {
	platform.sensiboApi.getAllDevices = async () => {
		return devices
	}

	const done = refreshState(platform)

	mock.timers.tick(platform.refreshDelay)
	await settle()
	// release the post-refresh block without running other timers
	Object.assign(platform, { refreshStateProcessing: false })
	await done
}

/**
 * Two refreshes 90s apart; `events(firstRefreshAt)` is what Sensibo reports on the second one
 * @returns {Promise<{ac: Object, calls: Array}>}
 */
async function refreshTwice(config, events, climateReactEnabled) {
	const {
		ac, platform, calls
	} = makeAc(config)

	await refreshOnce(platform, [refreshedDevice(climateReactEnabled)])

	const firstRefreshAt = ac.lastStateRefresh.getTime()

	platform.sensiboApi.setEvents(events(firstRefreshAt))
	mock.timers.tick(85 * SECOND)
	await refreshOnce(platform, [refreshedDevice(climateReactEnabled)])

	return {
		ac,
		calls
	}
}

/** Run the repeat timers and StateHandler's send timers for `seconds` */
async function runFor(seconds) {
	for (let i = 0; i < seconds * 10; i++) {
		mock.timers.tick(100)
		await settle()
	}
}

test('before the first look, the events since the plugin started count; the first refresh looks', async () => {
	const {
		ac, platform, calls
	} = makeAc({})

	assert.equal(ac.lastStateRefresh.getTime(), NOW)
	await refreshOnce(platform, [refreshedDevice(true)])

	assert.equal(callsTo(calls, 'getDeviceEvents').length, 1)
	assert.equal(ac.lastStateRefresh.getTime(), NOW + 5 * SECOND)
})

test('re-sends the last Climate React result once by default', async () => {
	const {
		ac, calls
	} = await refreshTwice({}, since => {
		return [acEvent(since + 10 * SECOND, 'Trigger', climateReactResult)]
	}, true)

	await runFor(3)

	const sent = callsTo(calls, 'setDeviceACState')

	assert.equal(sent.length, 1)
	assert.equal(sent[0][1].targetTemperature, 20)
	assert.equal(sent[0][1].fanLevel, 'high')
	assert.equal(ac.state.targetTemperature, 20)
	assert.equal(ac.state.smartMode.enabled, true)
})

test('re-sends commandRepeatCount times, commandRepeatDelaySeconds apart', async () => {
	const { calls } = await refreshTwice({
		commandRepeatCount: 3,
		commandRepeatDelayMilliseconds: 5 * SECOND
	}, since => {
		return [acEvent(since + 10 * SECOND, 'Trigger', climateReactResult)]
	}, true)

	await runFor(4)
	assert.equal(callsTo(calls, 'setDeviceACState').length, 1)
	await runFor(5)
	assert.equal(callsTo(calls, 'setDeviceACState').length, 2)
	await runFor(5)
	assert.equal(callsTo(calls, 'setDeviceACState').length, 3)
})

test('with a 1s repeat delay every repeat is sent, 1s apart, despite the 1s debounce', async () => {
	const { calls } = await refreshTwice({
		commandRepeatCount: 3,
		commandRepeatDelayMilliseconds: SECOND
	}, since => {
		return [acEvent(since + 10 * SECOND, 'Trigger', climateReactResult)]
	}, true)

	await runFor(0.5)
	assert.equal(callsTo(calls, 'setDeviceACState').length, 1)
	await runFor(1)
	assert.equal(callsTo(calls, 'setDeviceACState').length, 2)
	await runFor(1)
	assert.equal(callsTo(calls, 'setDeviceACState').length, 3)
})

test('skips when a newer non-Climate React change exists', async () => {
	const { calls } = await refreshTwice({}, since => {
		return [
			acEvent(since + 10 * SECOND, 'Trigger', climateReactResult),
			acEvent(since + 20 * SECOND, 'UserAPI', {
				...climateReactResult,
				on: false
			})
		]
	}, true)

	await runFor(3)

	assert.equal(callsTo(calls, 'setDeviceACState').length, 0)
})

test('skips a Climate React change younger than 45s, and looks at it again next time', async () => {
	const {
		ac, calls
	} = await refreshTwice({}, since => {
		return [acEvent(since + 60 * SECOND, 'Trigger', climateReactResult)]
	}, true)

	await runFor(3)

	assert.equal(callsTo(calls, 'setDeviceACState').length, 0)
	assert.equal(ac.lastStateRefresh.getTime(), NOW + 5 * SECOND + 60 * SECOND)
})

test('skips when Climate React is disabled', async () => {
	const { calls } = await refreshTwice({}, since => {
		return [acEvent(since + 10 * SECOND, 'Trigger', climateReactResult)]
	}, false)

	await runFor(3)

	assert.equal(callsTo(calls, 'getDeviceEvents').length, 0)
	assert.equal(callsTo(calls, 'setDeviceACState').length, 0)
})

test('skips Climate React changes from before the previous refresh', async () => {
	const { calls } = await refreshTwice({}, since => {
		return [acEvent(since - 10 * SECOND, 'Trigger', climateReactResult)]
	}, true)

	await runFor(3)

	assert.equal(callsTo(calls, 'setDeviceACState').length, 0)
})

test('does nothing without enableRepeatClimateReactAction', async () => {
	const { calls } = await refreshTwice({ enableRepeatClimateReactAction: false }, since => {
		return [acEvent(since + 10 * SECOND, 'Trigger', climateReactResult)]
	}, true)

	await runFor(3)

	assert.equal(callsTo(calls, 'getDeviceEvents').length, 0)
	assert.equal(callsTo(calls, 'setDeviceACState').length, 0)
})

test('a failing events request is logged, not thrown, and the refresh still completes', async () => {
	const {
		ac, platform
	} = makeAc({})
	const warnings = []

	platform.log.warn = message => {
		warnings.push(message)
	}
	await refreshOnce(platform, [refreshedDevice(true)])
	platform.sensiboApi.getDeviceEvents = async () => {
		throw { message: 'Request failed with status code 504' }
	}
	mock.timers.tick(85 * SECOND)
	await refreshOnce(platform, [acDevice({ targetTemperature: 21 }, {
		location: { id: 'loc1' },
		smartMode: { enabled: true }
	})])

	assert.equal(ac.state.targetTemperature, 21)
	assert.ok(warnings.some(message => {
		return /refreshing a device failed: Request failed with status code 504/.test(message)
	}), warnings.join('\n'))
})

test('with brokenThermostat, the re-send keeps the user target and still sends the extreme', async () => {
	const {
		ac, calls
	} = await refreshTwice({ brokenThermostat: true }, since => {
		return [acEvent(since + 10 * SECOND, 'Trigger', climateReactResult)]
	}, true)

	await runFor(3)

	const sent = callsTo(calls, 'setDeviceACState')

	assert.equal(sent.length, 1)
	assert.equal(sent[0][1].targetTemperature, 16)
	assert.equal(ac.state.targetTemperature, 24)
})

test('the events the repeat fetched are recorded in the history, without a second fetch', async () => {
	const {
		platform, calls
	} = makeAc({})
	const recorded = []

	platform.historyRecorder = {
		recordRefresh: () => {},
		recordEvents: (id, events) => {
			recorded.push([id, events.length])
		},
		fetchChangedEvents: async () => {}
	}
	await refreshOnce(platform, [refreshedDevice(true)])
	platform.sensiboApi.setEvents([acEvent(NOW + 20 * SECOND, 'UserAPI', climateReactResult)])
	mock.timers.tick(85 * SECOND)
	await refreshOnce(platform, [refreshedDevice(true)])

	// one fetch per refresh: the first refresh's empty log, then the second's
	assert.deepEqual(recorded, [['pod1', 0], ['pod1', 1]])
	assert.equal(callsTo(calls, 'getDeviceEvents').length, 2)
})

// The event log is looked at only when something hints at a Climate React action (see repeatClimateReactAction)

const EARLIER = NOW - 3600 * SECOND

/**
 * A device refresh with Climate React enabled and Sensibo's lastStateChange
 * @param {number | null} lastStateChange  null: Sensibo did not send one
 * @param {Object}        [acState]        acState fields to override
 */
function trackedDevice(lastStateChange, acState) {
	return acDevice(acState ?? {}, {
		location: { id: 'loc1' },
		smartMode: { enabled: true },
		...lastStateChange === null ? {} : { lastStateChange: { time: new Date(lastStateChange).toISOString() } }
	})
}

/** Refreshes 90s apart, the first one now; each entry is the device that refresh reports */
async function refreshSeries(platform, devices) {
	for (const [index, device] of devices.entries()) {
		if (index > 0) {
			mock.timers.tick(85 * SECOND)
		}

		await refreshOnce(platform, [device])
	}
}

test('a refresh whose lastStateChange and acState did not move does not look at the event log', async () => {
	const {
		ac, platform, calls
	} = makeAc({})

	await refreshSeries(platform, [trackedDevice(EARLIER), trackedDevice(EARLIER), trackedDevice(EARLIER)])

	// only the first refresh looks
	assert.equal(callsTo(calls, 'getDeviceEvents').length, 1)
	// the next look still goes back to the first refresh
	assert.equal(ac.lastStateRefresh.getTime(), NOW + 5 * SECOND)
})

test('a refresh whose lastStateChange moved looks at the event log', async () => {
	const {
		platform, calls
	} = makeAc({})

	await refreshSeries(platform, [
		trackedDevice(EARLIER),
		trackedDevice(EARLIER),
		trackedDevice(NOW + 100 * SECOND, { targetTemperature: 22 })
	])

	// the first refresh and the third
	assert.equal(callsTo(calls, 'getDeviceEvents').length, 2)
})

test('a same-state re-post (lastStateChange moved, acState the same) looks at the event log', async () => {
	const {
		platform, calls
	} = makeAc({})

	await refreshSeries(platform, [trackedDevice(EARLIER), trackedDevice(NOW + 50 * SECOND)])

	assert.equal(callsTo(calls, 'getDeviceEvents').length, 2)
})

test('a changed acState with the same lastStateChange looks at the event log', async () => {
	const {
		platform, calls
	} = makeAc({})

	await refreshSeries(platform, [trackedDevice(EARLIER), trackedDevice(EARLIER, { targetTemperature: 22 })])

	assert.equal(callsTo(calls, 'getDeviceEvents').length, 2)
})

test('without lastStateChange every refresh looks at the event log', async () => {
	const {
		platform, calls
	} = makeAc({})

	await refreshSeries(platform, [trackedDevice(null), trackedDevice(null), trackedDevice(null), trackedDevice(null)])

	assert.equal(callsTo(calls, 'getDeviceEvents').length, 4)
})

test('a Climate React change too recent to repeat is looked at again on the next refresh, and repeated then', async () => {
	const {
		platform, calls
	} = makeAc({})
	// 15s before the second refresh (at NOW + 95s)
	const changedAt = NOW + 80 * SECOND

	await refreshOnce(platform, [trackedDevice(EARLIER)])
	platform.sensiboApi.setEvents([acEvent(changedAt, 'Trigger', climateReactResult)])
	mock.timers.tick(85 * SECOND)
	await refreshOnce(platform, [trackedDevice(changedAt)])
	await runFor(3)

	assert.equal(callsTo(calls, 'getDeviceEvents').length, 2)
	assert.equal(callsTo(calls, 'setDeviceACState').length, 0)

	mock.timers.tick(82 * SECOND)
	await refreshOnce(platform, [trackedDevice(changedAt)])
	await runFor(3)

	assert.equal(callsTo(calls, 'getDeviceEvents').length, 3)
	assert.equal(callsTo(calls, 'setDeviceACState').length, 1)
})

test('a failed look is tried again on the next refresh', async () => {
	const {
		platform, calls
	} = makeAc({})
	const getDeviceEvents = platform.sensiboApi.getDeviceEvents

	await refreshOnce(platform, [trackedDevice(EARLIER)])
	platform.sensiboApi.getDeviceEvents = async id => {
		calls.push(['getDeviceEvents', id])
		throw {
			message: 'Request failed with status code 429',
			status: 429
		}
	}
	mock.timers.tick(85 * SECOND)
	await refreshOnce(platform, [trackedDevice(NOW + 50 * SECOND)])
	platform.sensiboApi.getDeviceEvents = getDeviceEvents
	mock.timers.tick(85 * SECOND)
	await refreshOnce(platform, [trackedDevice(NOW + 50 * SECOND)])

	// the first refresh, the failed look and its retry
	assert.equal(callsTo(calls, 'getDeviceEvents').length, 3)
})

test('the event log is looked at every 10th refresh even when nothing moved', async () => {
	const {
		platform, calls
	} = makeAc({})

	// the first refresh looks
	await refreshSeries(platform, Array.from({ length: 10 }, () => {
		return trackedDevice(EARLIER)
	}))
	assert.equal(callsTo(calls, 'getDeviceEvents').length, 1)

	mock.timers.tick(85 * SECOND)
	await refreshOnce(platform, [trackedDevice(EARLIER)])
	assert.equal(callsTo(calls, 'getDeviceEvents').length, 2)

	for (let index = 0; index < 10; index++) {
		mock.timers.tick(85 * SECOND)
		await refreshOnce(platform, [trackedDevice(EARLIER)])
	}

	assert.equal(callsTo(calls, 'getDeviceEvents').length, 3)
})

test('a Climate React action between refreshes that did not look is found by the next look and repeated once', async () => {
	const {
		platform, calls
	} = makeAc({})

	await refreshOnce(platform, [trackedDevice(EARLIER)])
	// Between the first and the second refresh, with nothing in the refreshes hinting at it
	platform.sensiboApi.setEvents([acEvent(NOW + 50 * SECOND, 'Trigger', climateReactResult)])

	for (let index = 0; index < 10; index++) {
		mock.timers.tick(85 * SECOND)
		await refreshOnce(platform, [trackedDevice(EARLIER)])
	}

	await runFor(3)

	assert.equal(callsTo(calls, 'getDeviceEvents').length, 2)
	assert.equal(callsTo(calls, 'setDeviceACState').length, 1)

	for (let index = 0; index < 10; index++) {
		mock.timers.tick(85 * SECOND)
		await refreshOnce(platform, [trackedDevice(EARLIER)])
	}

	await runFor(3)
	assert.equal(callsTo(calls, 'getDeviceEvents').length, 3)
	assert.equal(callsTo(calls, 'setDeviceACState').length, 1)
})

test('a refresh that does not look records no events, and one that does records them', async () => {
	const { platform } = makeAc({})
	const recorded = []

	platform.historyRecorder = {
		recordRefresh: () => {},
		recordEvents: (id, events) => {
			recorded.push([id, events.length])
		},
		fetchChangedEvents: async () => {}
	}
	await refreshOnce(platform, [trackedDevice(EARLIER)])
	platform.sensiboApi.setEvents([acEvent(NOW + 50 * SECOND, 'UserAPI', climateReactResult)])
	for (const device of [trackedDevice(EARLIER), trackedDevice(NOW + 50 * SECOND)]) {
		mock.timers.tick(85 * SECOND)
		await refreshOnce(platform, [device])
	}

	// the first refresh's empty log, nothing from the second, the third's
	assert.deepEqual(recorded, [['pod1', 0], ['pod1', 1]])
})

test('Climate React enabled after the plugin started: its change is repeated once the minimum gap has passed', async () => {
	const {
		platform, calls
	} = makeAc({
		commandRepeatCount: 3,
		commandRepeatDelayMilliseconds: 5 * SECOND
	})
	/**
	 * @param {boolean} enabled
	 * @param {number}  lastStateChange
	 */
	const device = (enabled, lastStateChange) => {
		return acDevice({}, {
			location: { id: 'loc1' },
			smartMode: { enabled },
			lastStateChange: { time: new Date(lastStateChange).toISOString() }
		})
	}

	// The plugin starts with Climate React off and refreshes a few times
	await refreshSeries(platform, [device(false, EARLIER), device(false, EARLIER)])
	// AUTO enables Climate React, which turns the AC on; the first refresh that sees it enabled is 15s later
	const changedAt = NOW + 165 * SECOND

	platform.sensiboApi.setEvents([acEvent(changedAt, 'Trigger', climateReactResult)])
	mock.timers.tick(80 * SECOND)
	await refreshOnce(platform, [device(true, changedAt)])
	await runFor(3)
	assert.equal(callsTo(calls, 'setDeviceACState').length, 0)

	mock.timers.tick(85 * SECOND)
	await refreshOnce(platform, [device(true, changedAt)])
	await runFor(15)

	assert.equal(callsTo(calls, 'setDeviceACState').length, 3)
})

test('a Climate React change from before the plugin started is not repeated', async () => {
	const {
		platform, calls
	} = makeAc({})

	platform.sensiboApi.setEvents([acEvent(NOW - 30 * SECOND, 'Trigger', climateReactResult)])
	await refreshSeries(platform, [trackedDevice(null), trackedDevice(null), trackedDevice(null)])
	await runFor(3)

	assert.equal(callsTo(calls, 'getDeviceEvents').length, 3)
	assert.equal(callsTo(calls, 'setDeviceACState').length, 0)
})

test('two pods looking at their event logs on one refresh look at least 2s apart, after both are updated', async () => {
	const {
		ac, platform, calls
	} = makeAc({})
	const second = new AirConditioner({
		...trackedDevice(null),
		id: 'pod2'
	}, platform)
	const fetchedAt = []
	const getDeviceEvents = platform.sensiboApi.getDeviceEvents

	platform.activeAccessories.push(second)
	platform.sensiboApi.getAllDevices = async () => {
		return [trackedDevice(null), {
			...trackedDevice(null),
			id: 'pod2'
		}]
	}

	// The first refresh looks at both pods, 2s apart, too
	const first = refreshState(platform)

	mock.timers.tick(platform.refreshDelay)
	await settle()
	mock.timers.tick(2 * SECOND)
	await settle()
	Object.assign(platform, { refreshStateProcessing: false })
	await first
	platform.sensiboApi.getDeviceEvents = async id => {
		fetchedAt.push(Date.now())

		return getDeviceEvents(id)
	}
	mock.timers.tick(85 * SECOND)
	platform.sensiboApi.getAllDevices = async () => {
		return [trackedDevice(null, { targetTemperature: 21 }), {
			...trackedDevice(null, { targetTemperature: 22 }),
			id: 'pod2'
		}]
	}

	const done = refreshState(platform)

	mock.timers.tick(platform.refreshDelay)
	await settle()

	assert.equal(fetchedAt.length, 1)
	assert.equal(ac.state.targetTemperature, 21)
	assert.equal(second.state.targetTemperature, 22)

	mock.timers.tick(2 * SECOND)
	await settle()
	Object.assign(platform, { refreshStateProcessing: false })
	await done

	assert.equal(fetchedAt.length, 2)
	assert.ok(fetchedAt[1] - fetchedAt[0] >= 2 * SECOND, String(fetchedAt))
	assert.deepEqual(callsTo(calls, 'getDeviceEvents').map(call => {
		return call[0]
	}), ['pod1', 'pod2', 'pod1', 'pod2'])
})
