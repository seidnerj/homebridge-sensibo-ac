import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as hap from 'hap-nodejs'
import registerPlugin from '../index.js'

function fakeLog() {
	const messages = []
	const log = (...args) => {
		messages.push(['log', ...args])
	}

	for (const level of ['info', 'warn', 'error', 'success', 'debug']) {
		log[level] = (...args) => {
			messages.push([level, ...args])
		}
	}
	log.messages = messages

	return log
}

function construct(config) {
	const registered = []
	const listeners = []
	const api = {
		hap,
		registerPlatform: (...args) => {
			registered.push(args)
		},
		on: (event, handler) => {
			listeners.push([event, handler])
		},
		user: {
			persistPath: () => {
				return '/hb/persist'
			}
		}
	}

	registerPlugin(api)

	const [[pluginName, platformName, Platform]] = registered
	const log = fakeLog()
	const platform = new Platform(log, config, api)

	return {
		platform,
		log,
		listeners,
		pluginName,
		platformName
	}
}

function levels(log, level) {
	return log.messages.filter(message => {
		return message[0] === level
	})
}

test('the default export registers the SensiboAC platform', () => {
	const {
		pluginName, platformName
	} = construct({ apiKey: 'k' })

	assert.equal(pluginName, 'homebridge-sensibo-ac')
	assert.equal(platformName, 'SensiboAC')
})

test('defaults when only an apiKey is configured', () => {
	const {
		platform, listeners
	} = construct({ apiKey: 'k' })

	assert.equal(platform.name, 'SensiboAC')
	assert.equal(platform.carbonDioxideAlertThreshold, 1500)
	assert.equal(platform.enableClimateReactSwitch, false)
	assert.equal(platform.climateReactSwitchInAccessory, false)
	assert.equal(platform.externalHumiditySensor, false)
	assert.deepEqual(platform.devicesToExclude, [])
	assert.deepEqual(platform.locationsToInclude, [])
	assert.deepEqual(platform.modesToExclude, [])
	assert.equal(platform.disableAirConditioner, false)
	assert.equal(platform.refreshDelay, 5000)
	assert.equal(platform.pollingInterval, 85000)
	assert.equal(platform.persistPath, '/hb/sensibo-persist')
	assert.equal(platform.nowPath, '/hb/sensibo-persist/now')
	assert.equal(platform.evePath, '/hb/sensibo-persist/eve')
	assert.equal(platform.historyPath, '/hb/sensibo-persist/history')
	assert.deepEqual(listeners.map(([event]) => {
		return event
	}), ['didFinishLaunching', 'shutdown'])
})

test('shutdown writes the history\'s queued lines and cursor synchronously, as Homebridge does not wait for a promise', () => {
	const {
		platform, listeners
	} = construct({ apiKey: 'k' })
	const [, onShutdown] = listeners.find(([event]) => {
		return event === 'shutdown'
	})
	let flushed = 0

	platform.historyRecorder = {
		flushSync: () => {
			flushed++
		}
	}
	onShutdown()

	assert.equal(flushed, 1)
	delete platform.historyRecorder
	assert.doesNotThrow(onShutdown)
})

test('configured values override the defaults', () => {
	const { platform } = construct({
		apiKey: 'k',
		name: 'My AC',
		carbonDioxideAlertThreshold: 900,
		enableClimateReactSwitch: true,
		devicesToExclude: ['pod1']
	})

	assert.equal(platform.name, 'My AC')
	assert.equal(platform.carbonDioxideAlertThreshold, 900)
	assert.equal(platform.enableClimateReactSwitch, true)
	assert.deepEqual(platform.devicesToExclude, ['pod1'])
})

test('explicit 0, false and empty-string values are kept instead of replaced with defaults', () => {
	const { platform } = construct({
		apiKey: 'k',
		name: '',
		carbonDioxideAlertThreshold: 0,
		debug: false
	})

	assert.equal(platform.name, '')
	assert.equal(platform.carbonDioxideAlertThreshold, 0)
	assert.equal(platform.debug, false)
})

test('modesToExclude is uppercased; excluding AUTO, COOL and HEAT disables the AirConditioner', () => {
	const partial = construct({
		apiKey: 'k',
		modesToExclude: ['cool', 'Heat']
	}).platform
	const all = construct({
		apiKey: 'k',
		modesToExclude: ['auto', 'cool', 'heat', 'dry']
	}).platform

	assert.deepEqual(partial.modesToExclude, ['COOL', 'HEAT'])
	assert.equal(partial.disableAirConditioner, false)
	assert.equal(all.disableAirConditioner, true)
})

test('username and password are accepted instead of an apiKey', () => {
	const {
		platform, log
	} = construct({
		username: 'u',
		password: 'p'
	})

	assert.equal(platform.username, 'u')
	assert.equal(platform.name, 'SensiboAC')
	assert.equal(levels(log, 'error').length, 0)
})

test('missing credentials log an error and stop before the rest of the config is parsed', () => {
	const {
		platform, log, listeners
	} = construct({ username: 'u' })

	assert.match(levels(log, 'error')[0][1], /without username and password or API key/)
	assert.equal(platform.name, undefined)
	assert.equal(platform.modesToExclude, undefined)
	assert.equal(listeners.length, 0)
	// configureAccessory still works, so cached accessories are kept but never synced
	assert.deepEqual(platform.activeAccessories, [])
})

test('disableDry/disableFan are stored but the deprecation warning is deferred to didFinishLaunching', () => {
	const {
		platform, log
	} = construct({
		apiKey: 'k',
		disableDry: true,
		disableFan: true
	})

	assert.equal(platform.disableDry, true)
	assert.equal(platform.disableFan, true)
	assert.equal(levels(log, 'warn').some(message => {
		return /Deprecation warning/.test(message[1])
	}), false)
})

test('configureAccessory collects cached accessories', () => {
	const { platform } = construct({ apiKey: 'k' })
	const accessory = { UUID: 'x' }

	platform.configureAccessory(accessory)

	assert.deepEqual(platform.cachedAccessories, [accessory])
})

test('explicit Climate React auto setup values, including 0, are kept', () => {
	const zeros = construct({
		apiKey: 'k',
		climateReactAutoSetupOffset: 0,
		climateReactOvershoot: 0,
		climateReactRestartDrift: 0
	}).platform
	const custom = construct({
		apiKey: 'k',
		climateReactAutoSetupOffset: -1.5,
		climateReactOvershoot: 0.5,
		climateReactRestartDrift: 2
	}).platform
	const defaults = construct({ apiKey: 'k' }).platform

	assert.equal(zeros.climateReactAutoSetupOffset, 0)
	assert.equal(zeros.climateReactOvershoot, 0)
	assert.equal(zeros.climateReactRestartDrift, 0)
	assert.equal(custom.climateReactAutoSetupOffset, -1.5)
	assert.equal(custom.climateReactOvershoot, 0.5)
	assert.equal(custom.climateReactRestartDrift, 2)
	assert.equal(defaults.climateReactAutoSetupOffset, 0)
	assert.equal(defaults.climateReactOvershoot, 1)
	assert.equal(defaults.climateReactRestartDrift, 1)
	assert.equal(defaults.commandRepeatCount, 1)
	assert.equal(defaults.commandRepeatDelayMilliseconds, 1000)
})

for (const [input, expected] of [[0, 1], [-5, 1], [1, 1], [2, 2], [3, 3], [4, 3], [100, 3]]) {
	test(`commandRepeatCount ${input} is clamped to ${expected}`, () => {
		assert.equal(construct({
			apiKey: 'k',
			commandRepeatCount: input
		}).platform.commandRepeatCount, expected)
	})
}

for (const [input, expected] of [[0, 1000], [-1, 1000], [1, 1000], [2.5, 2500], [60, 60000], [61, 60000], [3600, 60000]]) {
	test(`commandRepeatDelaySeconds ${input} is clamped to ${expected}ms`, () => {
		assert.equal(construct({
			apiKey: 'k',
			commandRepeatDelaySeconds: input
		}).platform.commandRepeatDelayMilliseconds, expected)
	})
}

test('climateReactAsAuto forces auto setup on and the Climate React switches off', () => {
	const withAuto = construct({
		apiKey: 'k',
		climateReactAsAuto: true,
		enableClimateReactAutoSetup: false,
		enableClimateReactSwitch: true,
		climateReactSwitchInAccessory: true
	}).platform
	const without = construct({
		apiKey: 'k',
		enableClimateReactSwitch: true,
		climateReactSwitchInAccessory: true
	}).platform

	assert.equal(withAuto.enableClimateReactAutoSetup, true)
	assert.equal(withAuto.enableClimateReactSwitch, false)
	assert.equal(withAuto.climateReactSwitchInAccessory, false)
	assert.equal(without.enableClimateReactAutoSetup, false)
	assert.equal(without.enableClimateReactSwitch, true)
	assert.equal(without.climateReactSwitchInAccessory, true)
})

test('climateReactAsAuto ignores AUTO in modesToExclude, with a warning', () => {
	const withAuto = construct({
		apiKey: 'k',
		climateReactAsAuto: true,
		modesToExclude: ['auto', 'DRY']
	})
	const plain = construct({
		apiKey: 'k',
		modesToExclude: ['AUTO']
	})

	assert.deepEqual(withAuto.platform.modesToExclude, ['DRY'])
	assert.equal(levels(withAuto.log, 'warn').length, 1)
	assert.match(levels(withAuto.log, 'warn')[0][1], /climateReactAsAuto.*AUTO/)
	assert.deepEqual(plain.platform.modesToExclude, ['AUTO'])
	assert.equal(levels(plain.log, 'warn').length, 0)
})

test('the old multiplier options map to restart drift and overshoot, with a warning', () => {
	const {
		platform, log
	} = construct({
		apiKey: 'k',
		positiveClimateReactAutoSetupMultiplier: 0,
		negativeClimateReactAutoSetupMultiplier: 1
	})
	const both = construct({
		apiKey: 'k',
		positiveClimateReactAutoSetupMultiplier: 3,
		climateReactRestartDrift: 2
	})

	assert.equal(platform.climateReactRestartDrift, 0)
	assert.equal(platform.climateReactOvershoot, 1)
	assert.equal(levels(log, 'warn').length, 2)
	assert.match(levels(log, 'warn')[0][1], /positiveClimateReactAutoSetupMultiplier.*climateReactRestartDrift/)
	assert.equal(both.platform.climateReactRestartDrift, 2)
})

test('temperatureRanges and devices are parsed per mode; an empty list counts as unset', () => {
	const { platform } = construct({
		apiKey: 'k',
		temperatureRanges: {
			heat: ['[8]', '[16,30]'],
			cool: []
		},
		devices: [{
			room: 'Study',
			temperatureRanges: { heat: ['[18,30]'] }
		}]
	})

	assert.equal(platform.temperatureRanges.HEAT.length, 2)
	assert.equal(platform.temperatureRanges.COOL, undefined)
	assert.equal(platform.deviceTemperatureRanges[0].room, 'Study')
	assert.equal(platform.deviceTemperatureRanges[0].ranges.HEAT[0].low, 18)
	assert.deepEqual(construct({ apiKey: 'k' }).platform.temperatureRanges, {})
	assert.deepEqual(construct({ apiKey: 'k' }).platform.deviceTemperatureRanges, [])
})

test('an invalid temperature range stops the platform, naming where it is', () => {
	assert.throws(() => {
		return construct({
			apiKey: 'k',
			devices: [{
				room: 'Study',
				temperatureRanges: { heat: ['[15,20]', '[20,25]'] }
			}]
		})
	}, /Study HEAT/)
	assert.throws(() => {
		return construct({
			apiKey: 'k',
			temperatureRanges: { cool: ['16-30'] }
		})
	}, /global COOL.*"16-30"/)
})

test('autoFanSpeed and autoSwing are parsed globally and per AC, with each AC\'s swing positions', () => {
	const { platform } = construct({
		apiKey: 'k',
		autoFanSpeed: 'quiet',
		autoSwing: true,
		devices: [{
			room: '4oE5CRGE',
			verticalSwing: false,
			horizontalSwing: false
		}, {
			room: 'Study',
			autoFanSpeed: 'fast',
			verticalSwing: ['fixedTop', 'fixedBottom', 'rangeFull', 'stopped']
		}]
	})

	assert.deepEqual(platform.fanSwing, {
		autoFanSpeed: 'quiet',
		autoSwing: true
	})
	assert.deepEqual(platform.deviceFanSwing, [{
		room: '4oE5CRGE',
		settings: {
			verticalSwing: false,
			horizontalSwing: false
		}
	}, {
		room: 'Study',
		settings: {
			autoFanSpeed: 'fast',
			verticalSwing: ['fixedTop', 'fixedBottom', 'rangeFull', 'stopped']
		}
	}])
	assert.deepEqual(construct({ apiKey: 'k' }).platform.fanSwing, {})
})

test('a bad fan or swing setting stops the platform, naming the AC', () => {
	assert.throws(() => {
		return construct({
			apiKey: 'k',
			devices: [{
				room: 'Living Room',
				verticalSwing: ['fixedTop', 'up']
			}]
		})
	}, /Living Room: verticalSwing has unknown positions "up"/)
	assert.throws(() => {
		return construct({
			apiKey: 'k',
			autoFanSpeed: 'auto'
		})
	}, /global: autoFanSpeed must be "manual", "quiet" or "fast"/)
	assert.throws(() => {
		return construct({
			apiKey: 'k',
			horizontalSwing: false
		})
	}, /global: horizontalSwing is set per AC, in devices/)
})

test('the raw and resolved configs are logged at debug level with apiKey and password redacted', () => {
	const { log } = construct({
		apiKey: 'secret-key',
		username: 'me@example.com',
		password: 'hunter2'
	})
	const debugLines = levels(log, 'debug').map(message => {
		return message[1]
	})
	const logged = log.messages.map(message => {
		return message.slice(1).join(' ')
	}).join('\n')

	assert.ok(!logged.includes('secret-key'), logged)
	assert.ok(!logged.includes('hunter2'), logged)
	// once for the raw config, once for the resolved config
	assert.equal(debugLines.filter(line => {
		return line.includes('"apiKey": "[REDACTED]"')
	}).length, 2)
	assert.equal(debugLines.filter(line => {
		return line.includes('"password": "[REDACTED]"')
	}).length, 2)
	assert.ok(debugLines.some(line => {
		return line.includes('"username": "me@example.com"')
	}))
})

test('redacting the logged config does not modify the caller config', () => {
	const config = { apiKey: 'secret-key' }

	construct(config)

	assert.equal(config.apiKey, 'secret-key')
})
