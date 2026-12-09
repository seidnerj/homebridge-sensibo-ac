import path from 'path'
import { createHistory } from './history.js'
import { HistoryRecorder } from './historyRecorder.js'
import { openNowStore } from './persistLayout.js'
import { parseArmForces } from '../homekit/AutoClimateReact.js'
import refreshState from './refreshState.js'
import SensiboApi from './SensiboAPI.js'
import storage from 'node-persist'
import syncHomeKitCache from './syncHomeKitCache.js'

import pjson from '../package.json' with { type: 'json' }
import { parseFanSwing } from './fanSwing.js'
import { parseRangeList } from './temperatureRanges.js'
const PLATFORM_NAME = pjson.config.platformName
const PLUGIN_NAME = pjson.config.pluginName
const PLUGIN_VERSION = pjson.version
// extract the smallest (minimum) major version number of Node that we support from package.json, pulled from engines.node field
const MINIMUM_NODE = Math.min(...[...pjson.engines.node.matchAll(/(\d{2})(?:[.\d]+)/g)].map(m => {
	return Number(m[1])
}))
const expiringLTSNodeVersion = 18

/**
 * Logs a config at debug level, one line at a time, with the API key and password redacted
 * @param   {Object}  log     the Homebridge logger
 * @param   {Object}  config  the config to log, not modified
 * @returns {void}
 */
function logRedactedConfig(log, config) {
	const configForLogging = { ...config }

	for (const secret of ['apiKey', 'password']) {
		if (configForLogging[secret]) {
			configForLogging[secret] = '[REDACTED]'
		}
	}

	JSON.stringify(configForLogging, null, 2).split('\n').forEach(line => {
		log.debug(line)
	})
}

class SensiboACPlatform {

	constructor(log, config, api) {
		logRedactedConfig(log, config)

		this.activeAccessories = []
		this.cachedAccessories = []
		this.log = log
		this.api = api
		this.storage = storage

		this.refreshState = async () => {
			return await refreshState(this)
		}
		this.syncHomeKitCache = syncHomeKitCache(this)

		this.debug = config['debug'] ?? false
		this.devDebug = config['devDebug'] ?? false
		this.PLATFORM_NAME = PLATFORM_NAME
		this.PLUGIN_NAME = PLUGIN_NAME
		this.PLUGIN_VERSION = PLUGIN_VERSION
		this.MINIMUM_NODE = MINIMUM_NODE

		this.log.info(`Starting ${this.PLUGIN_NAME}...`)

		// ~~~~~~~~~~~~~~~~~~~~~ Sensibo Specials ~~~~~~~~~~~~~~~~~~~~~ //

		this.apiKey = config['apiKey']
		this.username = config['username']
		this.password = config['password']

		if (!this.apiKey && !(this.username && this.password)) {
			this.log.warn('XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX  --  ERROR  --  XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX\n')
			this.log.error('Can\'t start homebridge-sensibo-ac plugin without username and password or API key!\n')
			this.log.warn('XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX\n')

			// throw new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);

			return
		}

		this.name = config['name'] ?? PLATFORM_NAME
		this.allowRepeatedCommands = config['allowRepeatedCommands'] ?? false
		this.brokenThermostat = config['brokenThermostat'] ?? false
		this.carbonDioxideAlertThreshold = config['carbonDioxideAlertThreshold'] ?? 1500
		this.climateReactSwitchInAccessory = config['climateReactSwitchInAccessory'] ?? false
		this.devicesToExclude = config['devicesToExclude'] ?? []
		this.disableAirQuality = config['disableAirQuality'] ?? false
		this.disableCarbonDioxide = config['disableCarbonDioxide'] ?? false
		this.disableDry = config['disableDry'] ?? false
		this.disableFan = config['disableFan'] ?? false
		this.disableHorizontalSwing = config['disableHorizontalSwing'] ?? false
		this.disableHumidity = config['disableHumidity'] ?? false
		this.disableLightSwitch = config['disableLightSwitch'] ?? false
		this.disableVerticalSwing = config['disableVerticalSwing'] ?? false
		this.enableClimateReactAutoSetup = config['enableClimateReactAutoSetup'] ?? false
		this.climateReactAutoSetupOffset = config['climateReactAutoSetupOffset'] ?? 0
		// Degrees past the target the AC keeps working (cooling down, or heating up), and how far the room may drift
		// back before it starts again. The old fixed above/below options map onto them as they behaved in COOL.
		this.climateReactRestartDrift = this.renamedOption(config, 'climateReactRestartDrift', 'positiveClimateReactAutoSetupMultiplier', 1)
		this.climateReactOvershoot = this.renamedOption(config, 'climateReactOvershoot', 'negativeClimateReactAutoSetupMultiplier', 1)
		this.enableClimateReactSwitch = config['enableClimateReactSwitch'] ?? false
		this.enableRepeatClimateReactAction = config['enableRepeatClimateReactAction'] ?? false
		this.commandRepeatCount = Math.max(1, Math.min(3, config['commandRepeatCount'] ?? 1))
		// Minimum 1s: HomeKit sends a single user action as several characteristic writes (e.g. Active, mode and
		// temperature) within about a second, which StateHandler groups with its 1s debounce. Repeated commands skip that
		// debounce (see StateHandler's '_' property), so keeping them at least 1s apart stops them arriving faster than
		// HomeKit's own grouping window.
		this.commandRepeatDelayMilliseconds = Math.max(1, Math.min(60, config['commandRepeatDelaySeconds'] ?? 1)) * 1000
		// must be shorter than the polling interval, so a missed Climate React action is repeated on the next refresh
		this.repeatClimateReactActionMinGapMilliseconds = 45000
		this.enableHistoryStorage = config['enableHistoryStorage'] ?? false
		this.enableOccupancySensor = config['enableOccupancySensor'] ?? false
		this.enableSyncButton = config['enableSyncButton'] ?? false
		this.ignoreHomeKitDevices = config['ignoreHomeKitDevices'] ?? false
		this.syncButtonInAccessory = config['syncButtonInAccessory'] ?? false
		this.externalHumiditySensor = config['externalHumiditySensor'] ?? false
		this.locationsToInclude = config['locationsToInclude'] ?? []
		// Sensibo device IDs whose AC accessory HomeKit should see as new (a new UUID; the old accessory is removed)
		this.recreateAccessories = config['recreateAccessories'] ?? []
		// Supported temperature ranges per mode, globally and per AC (matched by room name or device ID); a bad range
		// throws, which stops the plugin before it touches any AC
		this.temperatureRanges = this.parseTemperatureRanges(config['temperatureRanges'], 'global')
		this.deviceTemperatureRanges = (config['devices'] ?? []).map(entry => {
			return {
				room: entry.room,
				ranges: this.parseTemperatureRanges(entry.temperatureRanges, entry.room)
			}
		})
		// AUTO's fan speed and swing, globally and per AC, and the swing positions each AC really has (per AC only); a bad
		// value throws, which stops the plugin before it touches any AC
		this.fanSwing = parseFanSwing(config, 'global', false)
		this.deviceFanSwing = (config['devices'] ?? []).map(entry => {
			return {
				room: entry.room,
				settings: parseFanSwing(entry, entry.room, true)
			}
		})

		this.climateReactAsAuto = config['climateReactAsAuto'] ?? false
		// AUTO's range model: after a run, the opposite mode waits until the AC has been off this many minutes
		this.autoModeSwitchDelay = config['autoModeSwitchDelay'] ?? 15
		this.autoStopInsideRange = config['autoStopInsideRange'] ?? false

		// Gone with the range model: the Home app's two handles are AUTO's range
		if (config['climateReactAutoWindow'] !== undefined) {
			this.log.info('climateReactAutoWindow is no longer used: AUTO\'s range is the two handles in the Home app')
		}
		// AUTO's force-sends for a missed IR command: off (a lost stop) is sent, start only logged, unless set otherwise; a
		// value of the wrong shape throws, which stops the plugin before it touches any AC
		this.armForces = parseArmForces(config['armForces'])
		// AUTO's rule for ACs that share one outdoor unit: no start against another AC running the opposite mode
		this.sharedOutdoorUnit = config['sharedOutdoorUnit'] ?? false

		// Climate React as auto: the plugin owns Climate React, so it is always set up and never user-facing
		if (this.climateReactAsAuto) {
			this.enableClimateReactAutoSetup = true
			this.enableClimateReactSwitch = false
			this.climateReactSwitchInAccessory = false
		}

		this.modesToExclude = config['modesToExclude']?.map(mode => {
			return mode.toUpperCase()
		}) ?? []

		// Climate React as auto is HomeKit AUTO, so excluding AUTO would leave it with nothing to show
		if (this.climateReactAsAuto && this.modesToExclude.includes('AUTO')) {
			this.log.warn('climateReactAsAuto is enabled, so AUTO in modesToExclude is ignored')
			this.modesToExclude = this.modesToExclude.filter(mode => {
				return mode !== 'AUTO'
			})
		}

		this.disableAirConditioner = ['AUTO', 'COOL', 'HEAT'].every(mode => {
			return this.modesToExclude.indexOf(mode) !== -1
		})

		this.persistPath = path.join(this.api.user.persistPath(), '/../sensibo-persist')
		this.nowPath = path.join(this.persistPath, 'now')
		this.evePath = path.join(this.persistPath, 'eve')
		this.historyPath = path.join(this.persistPath, 'history')
		// The config as Homebridge passed it, for the history's start record (which leaves out its secret keys)
		this.rawConfig = config

		/** @type {import("../types.js").PlatformState} */
		this.emptyState = {
			airQuality: {},
			devices: {},
			occupancy: {},
			sensors: {}
		}

		this.CELSIUS_UNIT = 'C'
		this.FAHRENHEIT_UNIT = 'F'
		this.PM2_5DENSITY_MAX = 10000
		this.VOCDENSITY_MAX = 10000
		this.locations = []

		// requested interval is hardcoded to 90 seconds (requested by the Sensibo)
		const requestedInterval = 90000

		this.refreshDelay = 5000
		this.pollingInterval = requestedInterval - this.refreshDelay
		this.pollingTimeout = null
		this.refreshStateProcessing = false
		this.setProcessing = false

		// Log the resolved configuration too, so defaults and overrides (e.g. from climateReactAsAuto) are visible
		logRedactedConfig(log, {
			name: this.name,
			debug: this.debug,
			apiKey: this.apiKey,
			username: this.username,
			password: this.password,
			allowRepeatedCommands: this.allowRepeatedCommands,
			brokenThermostat: this.brokenThermostat,
			carbonDioxideAlertThreshold: this.carbonDioxideAlertThreshold,
			climateReactAsAuto: this.climateReactAsAuto,
			armForces: this.armForces,
			sharedOutdoorUnit: this.sharedOutdoorUnit,
			climateReactSwitchInAccessory: this.climateReactSwitchInAccessory,
			devicesToExclude: this.devicesToExclude,
			disableAirConditioner: this.disableAirConditioner,
			disableAirQuality: this.disableAirQuality,
			disableCarbonDioxide: this.disableCarbonDioxide,
			disableDry: this.disableDry,
			disableFan: this.disableFan,
			disableHorizontalSwing: this.disableHorizontalSwing,
			disableHumidity: this.disableHumidity,
			disableLightSwitch: this.disableLightSwitch,
			disableVerticalSwing: this.disableVerticalSwing,
			enableClimateReactAutoSetup: this.enableClimateReactAutoSetup,
			climateReactAutoSetupOffset: this.climateReactAutoSetupOffset,
			climateReactOvershoot: this.climateReactOvershoot,
			climateReactRestartDrift: this.climateReactRestartDrift,
			enableClimateReactSwitch: this.enableClimateReactSwitch,
			enableRepeatClimateReactAction: this.enableRepeatClimateReactAction,
			commandRepeatCount: this.commandRepeatCount,
			commandRepeatDelayMilliseconds: this.commandRepeatDelayMilliseconds,
			repeatClimateReactActionMinGapMilliseconds: this.repeatClimateReactActionMinGapMilliseconds,
			enableHistoryStorage: this.enableHistoryStorage,
			enableOccupancySensor: this.enableOccupancySensor,
			enableSyncButton: this.enableSyncButton,
			ignoreHomeKitDevices: this.ignoreHomeKitDevices,
			syncButtonInAccessory: this.syncButtonInAccessory,
			externalHumiditySensor: this.externalHumiditySensor,
			locationsToInclude: this.locationsToInclude,
			recreateAccessories: this.recreateAccessories,
			autoFanSpeed: this.fanSwing.autoFanSpeed ?? 'manual',
			autoSwing: this.fanSwing.autoSwing ?? false,
			temperatureRanges: config['temperatureRanges'],
			devices: config['devices'],
			modesToExclude: this.modesToExclude,
			persistPath: this.persistPath,
			pollingInterval: this.pollingInterval,
			refreshDelay: this.refreshDelay
		})

		// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~ //

		// Defines a logging method to output debugging info when 'debug' is enabled in the config
		this.log.easyDebug = (...content) => {
			if (this.debug) {
				this.log(content.reduce((previous, current) => {
					return previous + ' ' + current
				}))
			} else {
				// This bubbles up to "platform" level (Homebridge) and then logs when the Homebridge "debug" is enabled
				this.log.debug(content.reduce((previous, current) => {
					return previous + ' ' + current
				}))
			}
		}

		// Defines a logging method to output developer level debugging info when 'devDebug' is enabled in the config
		this.log.devDebug = (...content) => {
			if (this.devDebug) {
				// TODO: once min version is Node 20 and above, move to using the below to colour log messages
				// https://nodejs.org/docs/latest/api/util.html#utilstyletextformat-text-options
				// e.g. this.log(util.styleText(['bgRed', 'bold', 'doubleunderline'], 'devDebug'), content.reduce((previous, current) => {
				this.log('\x1b[44mdevDebug\x1b[0m ' + content.reduce((previous, current) => {
					return previous + ' ' + current
				}))
				// console.trace('tracing')
			}
		}

		this.api.on('didFinishLaunching', async () => {
			this.log.info('Loading API and devices...')
			const dirs = await openNowStore(this.persistPath, this.storage, this.log)

			// Accessories add their Eve history after this point (syncHomeKitCache), so a fallback to the flat directory reaches them
			this.nowPath = dirs.nowDir
			this.evePath = dirs.eveDir

			if (this.enableHistoryStorage) {
				this.history = createHistory({
					dir: this.historyPath,
					log: this.log
				})
				this.historyRecorder = new HistoryRecorder(this, this.history, Date.now, await this.storage.getItem('historyLast') ?? {})
				this.historyRecorder.recordStart(PLUGIN_VERSION, this.rawConfig)
			}

			try {
				this.log.easyDebug(`index.js didFinishLaunching - running getItem('state'), SensiboAPI() and refreshState()`)

				this.cachedState = await this.storage.getItem('state') || this.emptyState

				if (!this.cachedState.devices) {
					this.cachedState = this.emptyState
				}

				this.sensiboApi = await SensiboApi(this)

				// In a try/catch block so no need for refreshState().catch
				await this.refreshState()
					.then(result => {
						this.log.easyDebug('index.js refreshState.then - result:')
						this.log.easyDebug(result)

						if (!this.devices || !this.devices.length) {
							log.easyDebug('index.js refreshState.then - this.devices is not set!')

							throw ('this.devices is not set')
						}

						// What happened while Homebridge was down, from Sensibo's event log; not awaited, never rejects
						this.historyRecorder?.backfill()
					})

				this.log.info(`Found ${this.devices.length} Sensibo devices, restored existing or added new accessories to Homebridge based on your plugin settings.`)
			} catch (error) {
				this.log.error('index.js didFinishLaunching - getItem state or refreshState failed. Error message:')
				this.log.warn(error.message || error)

				this.log.info('Trying to retrieve "devices" from storage instead, otherwise will create an empty list.')

				this.devices = await this.storage.getItem('devices') || []

				this.syncHomeKitCache()
			}

			this.log.success(`✓ Finished initialisation. ${this.activeAccessories.length} of ${this.cachedAccessories.length} services running on ${this.devices.length} devices.`)
			this.log.warn('This plugin is maintained by volunteers, please consider a ☆ on GitHub if you find it useful!')

			const [major, minor, patch] = process.versions.node.split('.').map(Number)

			if (major < MINIMUM_NODE) {
				this.log.error(`Warning: you are using an old version of Node.js (v${major}.${minor}.${patch}), please update to Node.js v${MINIMUM_NODE} at a minimum.`)
			}

			if (major <= expiringLTSNodeVersion) {
				this.log.warn(`Note: Node.js v${expiringLTSNodeVersion} support ends April 30 2025, Homebridge recommend you upgrade to at least Node.js v20. See https://github.com/homebridge/homebridge/wiki/How-To-Update-Node.js. From May 2025 Homebridge v2.0 will require at least Node.js v20.`)
			}

			if (this.disableDry || this.disableFan) {
				this.log.warn('Deprecation warning: The disableDry and disableFan options have been deprecated, please use modesToExclude instead. See README.md for more details')
			}
		})

		// Homebridge does not wait for a shutdown listener's promise, so the queued history lines and then their cursor
		// are written synchronously here; writes already running finish on their own in the seconds before it exits
		this.api.on('shutdown', () => {
			this.historyRecorder?.flushSync()
		})
	}

	/**
	 * A config option that replaced an older one: the new name wins, the old one still works with a warning
	 * @param   {Object}  config
	 * @param   {string}  name      the current option name
	 * @param   {string}  oldName   the option it replaced
	 * @param   {number}  fallback  used when neither is set
	 * @returns {number}
	 */
	renamedOption(config, name, oldName, fallback) {
		if (config[oldName] !== undefined) {
			this.log.warn(`${oldName} is deprecated, use ${name} instead`)
		}

		return config[name] ?? config[oldName] ?? fallback
	}

	/**
	 * @param   {undefined|{cool?: string[], heat?: string[]}}  ranges  as written in the config
	 * @param   {string}                                        where   'global' or the AC's room, for errors
	 * @returns {{COOL?: import('../types.js').Range[], HEAT?: import('../types.js').Range[]}}  unset or empty modes left out
	 */
	parseTemperatureRanges(ranges, where) {
		/** @type {{COOL?: import('../types.js').Range[], HEAT?: import('../types.js').Range[]}} */
		const parsed = {}

		for (const mode of /** @type {const} */ (['COOL', 'HEAT'])) {
			const texts = ranges?.[mode.toLowerCase()]

			if (texts?.length) {
				parsed[mode] = parseRangeList(texts, `${where} ${mode}`)
			}
		}

		return parsed
	}

	configureAccessory(accessory) {
		this.cachedAccessories.push(accessory)
	}

}

export default SensiboACPlatform
