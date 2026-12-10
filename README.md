# homebridge-sensibo-ac

<img src="branding/sensibo_homebridge.png" width="500" alt="Sensibo and Homebridge logos" />

[![Downloads](https://img.shields.io/npm/dt/homebridge-sensibo-ac.svg?color=critical)](https://www.npmjs.com/package/homebridge-sensibo-ac) [![Version](https://img.shields.io/npm/v/homebridge-sensibo-ac)](https://www.npmjs.com/package/homebridge-sensibo-ac)

[![verified-by-homebridge](https://badgen.net/badge/homebridge/verified/purple)](https://github.com/homebridge/homebridge/wiki/Verified-Plugins) [![Homebridge Discord](https://img.shields.io/discord/432663330281226270?color=728ED5&logo=discord&label=discord)](https://discord.gg/yguuVAX)

[![certified-hoobs-plugin](https://badgen.net/badge/HOOBS/Certified/yellow)](https://plugins.hoobs.org?ref=10876) [![hoobs-support](https://badgen.net/badge/HOOBS/Support/yellow)](https://support.hoobs.org?ref=10876)

[Homebridge](https://github.com/homebridge/homebridge) plugin for [Sensibo](https://sensibo.com/) - Smart AC Controller and Air Purifier

<img src="branding/products.jpg" width="500" alt="Sensibo products" />

## Requirements

![Version](https://img.shields.io/badge/node-%3E%3D18.17-brightgreen)
![Version](https://img.shields.io/badge/homebridge-%3E%3D1.6-brightgreen)
![Version](https://img.shields.io/badge/iOS-%3E%3D11.0-brightgreen)

Check with: `node -v` & `homebridge -V` and update if needed

## Devices Supported

- **Sensibo Sky**
- **Sensibo Air** including additional **Room Sensors**
- **Sensibo Air Pro** (sometimes called Plus) including air quality, CO2 and additional **Room Sensors**
- **Sensibo Elements** including air quality, CO2 and PM2.5
- **Sensibo Pure** (Air Purifier) control, including fan speed and boost control

## Plugin Features

- Login with **username & password** or **API-key** visit [https://home.sensibo.com/me/api](https://home.sensibo.com/me/api) to get your unique API-key
- **Auto Detect Configurations** - Automatically detect your devices, their capabilities and add available control options to the Apple Home app (HomeKit)
- **HeaterCooler** (Air Conditioner) control, including adjusting fan speed (Rotation Speed) & vertical swing (Oscillate) from within the accessory in the Apple Home app.
- **AC Sync Button** - easily toggle the state of the AC between ON/OFF in case your AC is out of sync (does not send commands to the AC)
- **Climate React** - enable/disable Climate React (Smart mode). To adjust the settings, use the Sensibo app or turn on `Climate React Auto Setup`
- **Occupancy Sensor** - show the Home/Away status from Sensibo in the Home app via Occupancy sensor
- **History Storage** - store temperature and humidity measurements over time, review them in the Eve app as a graph, and keep a full per-AC history (Sensibo's event log, readings, AUTO's decisions, commands) for analysis

Depending on your AC device and which remote code you've setup in the Sensibo app you may also have access to:

- **Dry Mode** (dehumidifer) control, including fan speed and (vertical) swing control
- **Fan Mode** control, including fan speed and (vertical) swing control
- **Horizontal Swing** - allows you to enable/disable horizontal swing
- **Filter Cleaning Indication** - show filter status in the Home app for your accessories. Can be reset in the Eve app

Depending on your Sensibo device, you may also have access to:

- **Air Quality Sensor** - Sensibo Air Pro, Sensibo Pure and Sensibo Elements devices only, see the current air quality, CO2 and PM2.5 (PM2.5 on Elements only)
- **Air Purifier** - Sensibo Pure only - control, including fan speed and boost control

## Installation

This plugin is Homebridge verified (and previously HOOBS certified) and can be easily installed and configured through their UI.

1. Install Homebridge, see [https://homebridge.io/how-to-install-homebridge](https://homebridge.io/how-to-install-homebridge)
2. Install this plugin, login to your Homebridge instance and navigate to Plugins
3. Search for homebridge-sensibo-ac
4. Click the down arrow icon to install
5. Once installed, restart Homebridge
6. To start using the plugin, click the three dots (menu) for this plugin on the Plugins page and then click `Plugin Config`, at a minimum provide your Sensibo API key or username and password.

See `config-sample.json` in this repository for an example.

### Manual install

If you don't use Homebridge UI or HOOBS keep reading...

On a device with Homebridge already installled:

1. Install this plugin (Note: this is global) using NPM from:
    - NPM: `sudo npm install -g homebridge-sensibo-ac`, or
    - GIT: `sudo npm install -g git+https://github.com/nitaybz/homebridge-sensibo-ac.git`
2. Update your configuration file manually. See `config-sample.json` in this repository for an example

## Configuration

### Easy config (required)

```json
"platforms": [
    {
        "platform": "SensiboAC",
        "username": "******@*******.***",
        "password": "******"
    }
]
```

### Advanced config (optional)

```json
"platforms": [
    {
        "platform": "SensiboAC",
        "apiKey": "***************",
        "allowRepeatedCommands": false,
        "carbonDioxideAlertThreshold": 1500,
        "climateReactSwitchInAccessory": false,
        "disableAirQuality": false,
        "disableCarbonDioxide": false,
        "disableDry": false,
        "disableFan": false,
        "disableHorizontalSwing": false,
        "disableHumidity": false,
        "disableLightSwitch": false,
        "disableVerticalSwing": false,
        "enableClimateReactAutoSetup": false,
        "climateReactAutoSetupOffset": 0,
        "climateReactOvershoot": 1,
        "climateReactRestartDrift": 1,
        "climateReactAsAuto": false,
        "autoModeSwitchDelay": 15,
        "autoStopInsideRange": false,
        "brokenThermostat": false,
        "enableRepeatClimateReactAction": false,
        "commandRepeatCount": 1,
        "commandRepeatDelaySeconds": 1,
        "enableClimateReactSwitch": true,
        "enableHistoryStorage": true,
        "enableOccupancySensor": true,
        "enableSyncButton": true,
        "externalHumiditySensor": false,
        "ignoreHomeKitDevices": false,
        "syncButtonInAccessory": false,
        "devicesToExclude": [],
        "locationsToInclude": [],
        "modesToExclude": [],
        "debug": false
    }
]
```

### Available settings

See below the table for additional details on these settings.

|          Parameter         |                       Description                                | Required |  Default |   type   |
| -------------------------- | ---------------------------------------------------------------- |:--------:|:--------:|:--------:|
| `platform`                 |  Always "SensiboAC"                                              |     ✓    | `SensiboAC` |  String  |
| `apiKey`                   |  Your Sensibo account API key (can be used instead of username/password)    |     ✓*   |     -    |  String  |
| `username`                 |  Your Sensibo account username/email                             |     ✓*   |     -    |  String  |
| `password`                 |  Your Sensibo account password                                   |     ✓*   |     -    |  String  |
| `allowRepeatedCommands`    |  Allow the plugin to send the same state command again           |          |  `false` |  Boolean |
| `carbonDioxideAlertThreshold` |  Value, in PPM, over which the Home app will alert you to high CO2 readings. Requires the Carbon Dioxide Sensor be enabled  |          |  `1500` |  Integer |
| `disableAirQuality`        |  When set to `true`, will remove Air Quality, TVOC and PM2.5 readings   |          |  `false` |  Boolean |
| `disableCarbonDioxide`     |  When set to `true`, will remove Carbon Dioxide readings and warnings       |          |  `false` |  Boolean |
| ~~`disableDry`~~           |  ***Deprecated - use modesToExclude*** When set to `true`, will remove the DRY accessory  |          |  `false` |  Boolean |
| ~~`disableFan`~~           |  ***Deprecated - use modesToExclude*** When set to `true`, will remove the FAN accessory  |          |  `false` |  Boolean |
| `disableHumidity`          |  When set to `true`, will remove Current Relative Humidity readings from the (AC) accessory. Humidity will still be shown if you have Dry mode enabled for the accessory  |          |  `false` |  Boolean |
| `externalHumiditySensor`   |  Creates a separate Humidity sensor accessory, ignores the `disableHumidity` setting  |          |  `false` |  Boolean |
| `disableLightSwitch`       |  When set to `true`, will remove the light switch        |          |  `false` |  Boolean |
| `disableHorizontalSwing`   |  When set to `true`, will remove the horizontal swing switch     |          |  `false` |  Boolean |
| `disableVerticalSwing`     |  When set to `true`, will remove the vertical swing control (Oscillate) from the accessory  |          |  `false` |  Boolean |
| `enableClimateReactSwitch` |  Adds a switch to enable/disable Climate React (Smart mode)      |          |  `false` |  Boolean |
| `climateReactSwitchInAccessory` |  When set to `true`, adds a **Climate React** switch (like `enableClimateReactSwitch` above) but within the AC accessory. It will also remove the standalone AC Climate React switch (if one exists). Works only when `enableClimateReactSwitch` is also set to true  |          |  `false` |  Boolean  |
| `enableClimateReactAutoSetup` |  When set to `true`, will auto-update the Climate React (Smart mode) configuration to align whenever the AC state is set or changed  |          |  `false` |  Boolean  |
| `climateReactAutoSetupOffset` |  Degrees added to both Climate React auto setup thresholds (can be negative)  |          |  `0` |  Number  |
| `climateReactOvershoot` |  Degrees (1.8 per step in F) past the target the AC keeps working before Climate React turns it off: below the target when cooling, above it when heating  |          |  `1` |  Number  |
| `climateReactRestartDrift` |  Degrees (1.8 per step in F) the room may drift back past the target before Climate React turns the AC on again: above the target when cooling, below it when heating  |          |  `1` |  Number  |
| `climateReactAsAuto` |  When set to `true`, HomeKit AUTO is implemented with Climate React instead of the AC's own auto mode, and COOL/HEAT also run through Climate React. Climate React is fully managed by the plugin (no switch). See below  |          |  `false` |  Boolean  |
| `autoModeSwitchDelay` |  With `climateReactAsAuto`, minutes the AC must be off after a run before AUTO starts the opposite mode. The mode that ran last never waits. `0` switches at once  |          |  `15` |  Integer  |
| `armForces` |  With `climateReactAsAuto`, which commands AUTO sends again when the AC seems to have missed one: `off` after a lost stop (the room keeps moving the way the AC pushed it after Sensibo reports it off), `start` after a lost start. Unsent ones are only logged. Must be an object with both keys, e.g. `{"off": true, "start": false}`  |          |  `{"off": true, "start": false}` |  Object  |
| `autoFanSpeed` |  With `climateReactAsAuto`, the fan in AUTO: `manual` keeps your level, `quiet` always sends low, `fast` sends high when a run starts more than 2 °C outside the range, else low. An entry in `devices` overrides it for one AC. See below  |          |  `"manual"` |  String  |
| `autoSwing` |  With `climateReactAsAuto`, `true` points the louver down when heating (`fixedBottom`) and up when cooling (`fixedTop`) in AUTO. An entry in `devices` overrides it for one AC. See below  |          |  `false` |  Boolean  |
| `autoStopInsideRange` |  With `climateReactAsAuto`, when you switch to AUTO (from COOL, HEAT or Active off), change the range, or the plugin starts, and the AC is heating or cooling with the room inside the range, AUTO turns it off instead of letting it run on to the far end of the range. A run AUTO started itself under an unchanged range is not affected  |          |  `false` |  Boolean  |
| `sharedOutdoorUnit` |  With `climateReactAsAuto`, for ACs on one outdoor unit: An AC never starts cooling or heating while another AC runs the opposite mode, whoever asks: AUTO, HEAT or COOL picked in HomeKit, or Climate React. The AC that runs first wins; the other one is held (HomeKit keeps showing its mode and target, the log says which AC holds it, and its Climate React keeps only its stop side) and starts by itself once no AC runs the opposite mode, if its room still needs it. An AC already running is never stopped by this, and fan, dry and off are never held. The one exception: two ACs started in opposite modes before the plugin saw either (Climate React acts between refreshes), and the one that started later (by Sensibo's last change; a tie goes to the lower pod id) is turned off and held within a refresh  |          |  `false` |  Boolean  |
| `brokenThermostat` |  When set to `true`, always sends the AC its coldest setting in COOL and hottest in HEAT, so the AC never stops on its own. Something else (e.g. Climate React) must turn it off  |          |  `false` |  Boolean  |
| `enableRepeatClimateReactAction` |  When set to `true`, re-sends the last Climate React action when nothing changed the AC since, in case the AC missed it. It looks at Sensibo's event log only when the AC's state changed, a look is due again, or every 10th refresh  |          |  `false` |  Boolean  |
| `commandRepeatCount` |  How many times the repeated Climate React action is sent (1-3)  |          |  `1` |  Integer  |
| `commandRepeatDelaySeconds` |  Seconds between repeated Climate React commands (1-60)  |          |  `1` |  Integer  |
| `enableHistoryStorage`     |  When set to `true`, temperature & humidity measurements will be stored over time, viewable as History in the Eve app, and each AC's full history is kept in `sensibo-persist/history` (see History storage)  |          |  `false` |   Boolean |
| `enableOccupancySensor`    |  Adds an occupancy sensor to represent the state of someone at home  |          |  `false` |  Boolean  |
| `enableSyncButton`         |  When set to `true`, adds an **AC Sync** switch to toggle the state of the accessory in the Home app, without sending a command to the unit  |          |  `false` |  Boolean  |
| `syncButtonInAccessory`    |  When set to `true`, adds an **AC Sync** switch (like `enableSyncButton` above) but within the acessory. It will also remove the standalone Sync Switch (if one exists)  |          |  `false` |  Boolean  |
| `ignoreHomeKitDevices`     |  Automatically ignore, skip or remove HomeKit supported devices  |          |  `false` |  Boolean |
| `devicesToExclude`         |  Add device identifiers (Name, ID from logs or serial from the Home app) to exclude them from Homebridge  |          |     -    |  String[]  |
| `locationsToInclude`       |  Add device location IDs or names to include when discovering Sensibo devices (leave empty for all locations)  |          |     -    |  String[]  |
| `modesToExclude`           |  Add modes to *exclude* from the accessory in the Home app (leave empty to keep all available modes). Valid values: AUTO, COOL, DRY, FAN, HEAT  |          |     -    |  String[]  |
| `recreateAccessories` |  Sensibo device IDs whose AC accessory HomeKit should see as new: it gets a new identity and the old one is removed, so its room, name and automations are lost. For when the Home app keeps showing stale data for an AC  |          |     -    |  String[]  |
| `temperatureRanges` |  Temperatures (Celsius) each mode really supports, for all ACs: `{"cool": ["[16,30]"], "heat": ["[8]", "[16,30]"]}`. See below  |          |     -    |  Object  |
| `devices` |  Per-AC overrides of `temperatureRanges`, `autoFanSpeed` and `autoSwing`, and the swing positions the AC really has (`verticalSwing`, `horizontalSwing`): `[{"room": "Study", "temperatureRanges": {"heat": ["[18,30]"]}, "verticalSwing": false}]`, matched by device ID, else Sensibo room name  |          |     -    |  Object[]  |
| `debug`                    |  When set to `true`, the plugin will write extra logs for debugging purposes  |          |  `false` |  Boolean  |

\* *only apiKey OR username / password are required, not both*

## Advanced Control

### Options available

The plugin will scan for all your devices and retrieve each device capabilities separately. Therefore in the Home app you will see only the things that the Sensibo app allows you to control, based on your AC units remote capabilities.

***Note**: you can ask Sensibo Support to change your Sensibo remote codes if there is any functions missing within Sensibo.*

In practice:

- Minimum and Maximum temperatures are taken from Sensibo API
- Temperature unit (Celsius/Fahrenheit) is taken from Sensibo API
- "AUTO" mode is available (in the AC modes), and will only appear if it is available in the Sensibo app
- "DRY" (dehumidifier) and "FAN" modes will create their own accessories, and will only appear if it is available in the Sensibo app
- Fan Speed ("Rotation Speed" in the Home app) will show within the accessory sub-settings, and will only appear if it is available in the Sensibo app
- Horizontal Swing will create a separate switch in the Home app (because there is no other way to control horizontal swing), and will only appear if it is avaiable in the Sensibo app
- Vertical Swing ("Oscillate" in the Home app) will show in the accessory sub-settings, and will only appear if it is available in the Sensibo app
- Use `"ignoreHomeKitDevices": true` to automatically ignore, skip or remove HomeKit supported devices like Sensibo Air and Sensibo Pure. For example if you have added them to the Home app directly.

### State polling

The accessory state will be updated in the background every 90 seconds, this is hard coded and requested specifically by Sensibo. The state will also refresh every time you open the Home app, or any related HomeKit app (such as the Eve app).

### Disabling AC modes

If desired, you can choose to hide AC modes from the Home app, preventing you from changing the unit to that mode.

To disable a mode, add `"modesToExclude": ["MODE_TO_HIDE","ANOTHER_MODE_TO_HIDE"]` to your config. Valid values are: `AUTO, COOL, DRY, FAN & HEAT`.

*Note: Including `DRY` or `FAN` in `modesToExclude` will ignore/overwrite the `disableDry` and `disableFan` settings.*

### Dry mode

If your unit has **DRY** mode in the Sensibo app, the plugin will create a dehumidifier accessory in the Home app to control the DRY mode of your device. It will also include all the fan speeds and swing possibilities available from Sensibo.

To remove the separate **Dry** (dehumidifier) accessory, add `DRY` to `modesToExclude`, example: `"modesToExclude": ["DRY"]`, to your config.

><span style="color:red">***The following setting is deprecated, please use `modesToExclude` instead.***</span>
>
>To remove the separate **Dry** (dehumidifier) accessory, add `"disableDry": true` to your config. `modesToExclude` will overwrite this setting.

### Fan mode

If your unit **FAN** mode in the Sensibo app, this plugin will create a fan accessory in the Home app to control the FAN mode of your device. It will include all the fan speeds and swing possibilities available from Sensibo.

To remove the separate **Fan** accessory, add `FAN` to `modesToExclude`, example: `"modesToExclude": ["FAN"]`, to your config.

><span style="color:red">***The following setting is deprecated, please use `modesToExclude` instead.***</span>
>
>To remove the separate **Fan** accessory, add `"disableFan": true` to your config. `modesToExclude` will overwrite this setting.

### Auto & Fan speeds

Fan speed steps are determined by the steps you have available in the Sensibo app. Since the Home app control over fan speed is with a slider between 0-100, the plugin converts the steps you have in the Sensibo app to values between 1 to 100, when 100 is highest and 1 is lowest. If "Auto" speed is available in your setup, setting the fan speed to 0, will set the unit to "Auto" speed.

*Note: There is a known issue where setting your fan to Auto (0) may result in a subsequent Off command being ignored. Triggering the Off command a second time should update the unit correctly.*

### Horizontal swing

If your Sensibo app has **Horizontal Swing** control, a standalone switch will be added in the Home app to control it.

To remove the **Horizontal Swing** switch, add `"disableHorizontalSwing": true` to your config.

### Vertical swing

If your Sensibo app has **Vertical Swing** control, an "Oscillate" toggle will be added to the existing AC accessory sub-settings (it's a little hidden!) in the Home app to control it.

To disable the **Vertical Swing** (oscillate) toggle, add `"disableVerticalSwing": true` to your config.

Note: Due to Homebridge and Apple (Home app) caching you may need to manually remove the AC accessory to see the change. See [Issue #90](https://github.com/nitaybz/homebridge-sensibo-ac/issues/90) for details. For details on how to remove an accessory take a look at the steps in [Troubleshooting and Debug](#troubleshooting-and-debug) below.

### Climate React

Climate React (Smart mode) works similarly to Auto mode on ACs. It aims to keep the temperature between given thresholds.

Use in conjunction with the occupancy sensor and you'll be able to get the "Sensibo Plus" feature that allows turning units on/off according to your geolocation.

Note: To see the full options, setup "Climate React" in the Sensibo app first.

#### Climate React switch

When enabled, a switch will be added to the Home app to enable or disable the Climate React mode you've set up in the Sensibo app.

To add the **Climate React** switch, add `"enableClimateReactSwitch": true` to your config.

To show the **Climate React** switch within the AC accessory, instead of a separate switch, also add `"climateReactSwitchInAccessory": true` to your config.

#### Climate React auto setup

When enabled, every time the AC's temperature or speed is set or changed, the plugin takes over the Climate React configuration and rewrites it so that the desired temperature is maintained. Settings made in the Sensibo app are replaced.

For example, if setting an AC to Cool and 25°C, Climate React will be set such that when the temperature rises above 26°C (the target plus 1 degree C, or 1.8 degrees F) the AC starts to cool, and when it drops below 24°C (the target minus 1 degree C, or 1.8 degrees F) the AC is turned off. In Heat it is the other way round: on below 24°C, off above 26°C.

`climateReactOvershoot` sets how far past the target the AC keeps working (down when cooling, up when heating), and `climateReactRestartDrift` how far the room may drift back before it starts again. For example, an overshoot of 1 and a restart drift of 0 cool a 25°C target from above 25°C down to 24°C, and heat it from below 25°C up to 26°C. `climateReactAutoSetupOffset` shifts both thresholds. In F each step is 1.8 degrees. The older `positiveClimateReactAutoSetupMultiplier` (now `climateReactRestartDrift`) and `negativeClimateReactAutoSetupMultiplier` (now `climateReactOvershoot`) still work, with a warning.

To enable **Climate React Auto Setup**, add `"enableClimateReactAutoSetup": true` to your config.

Note: only temperature thresholds are supported by Climate React auto setup, for full options, see "Climate React" in the Sensibo app.

Note 2: currently this does not work on Dry or Fan modes (as these are treated as separate accessories).

#### Climate React as auto

Many ACs have no real auto mode, or a poor one. With `"climateReactAsAuto": true` the plugin implements HomeKit AUTO itself:

- AUTO's range is the two handles the Home app shows: heat-to (the bottom) and cool-to (the top). For a range of 24-26:
  1. Room below 24: the AC heats (HomeKit stays in AUTO) until the room reaches 26, then it is off.
  2. Room above 26: the AC cools until the room reaches 24, then it is off.
  3. Room from 24 to 26: the AC is off. Crossing above 26 leads to rule 2, below 24 to rule 1.
  A run already going when you switch to AUTO, change the range, or the plugin starts, with the room inside the range, runs on to the far end (heating to 26, cooling to 24); with `"autoStopInsideRange": true` it is turned off instead.
  4. After any run, the opposite mode waits until the AC has been off `autoModeSwitchDelay` minutes (default 15; the room coasts past where a run stops, and heating's stop is cooling's start line). This also applies after your own switch to AUTO or range change, and after a manual run. The mode that ran last never waits.
- Moving a handle while the AC is off in the Home app (Active off) only stores the range: the AC stays off, and Climate React in Sensibo gets the new thresholds but stays disabled. The range applies when you switch the AC on. (In COOL or HEAT, changing the target still switches the AC on, as before.)
- The plugin keeps the two ends at least 1 °C apart (2 °F on Fahrenheit ACs): moving one handle closer pushes the other away.
- After upgrading from a version with a single AUTO target, that target becomes heat-to and cool-to sits 1 °C above it: set each room's range in the Home app.
- Climate React holds one side at a time: the side of the mode that runs or ran last starts the AC when the room crosses its line. Climate React acts only on crossings, so when the room is already past the other side's line (after the wait), the plugin switches Climate React to that side and starts the AC itself.
- `sharedOutdoorUnit`, the 30 minute settle after a pod reconnects (AUTO starts nothing by itself, Climate React is left alone meanwhile), the re-sends and the off sent after a missed stop work as before. `climateReactOvershoot` and `climateReactRestartDrift` apply to COOL and HEAT only; `climateReactAutoWindow` is no longer used.
- After the AC stops, a room that keeps moving the way the AC pushed it (a stop command the AC missed) is switched off again; `armForces` controls this (see Available settings).
- COOL and HEAT work the same way with the direction fixed and a single target. FAN and DRY take the AC out of Climate React.
- While Climate React holds the AC off, the Home app shows it on and idle.
- In AUTO the plugin never sends the AC's own auto mode or auto fan, to the AC or in Climate React: an auto fan is sent as `low` (or the lowest other level the AC has), and an AC found in its own auto mode is sent the direction AUTO is in. COOL, HEAT, FAN and DRY send the fan as set.

Requires both COOL and HEAT. AUTO is always shown: if `modesToExclude` lists it, that entry is ignored with a warning. The Climate React switches are turned off, since the plugin owns Climate React.

#### Fan and swing in AUTO

With `climateReactAsAuto`, AUTO can also pick the fan speed and point the louver for each run:

- `"autoFanSpeed"`: `"manual"` (default) keeps the fan level you set (an auto fan is still sent as low), `"quiet"` always sends low, and `"fast"` sends high when a run starts more than 2 °C outside the range (below heat-to when heating, above cool-to when cooling), else low.
- `"autoSwing": true` points the vertical louver down when heating (`fixedBottom`) and up when cooling (`fixedTop`). If the AC does not have that position, the nearest one it has on the same side is used (down: `fixedMiddleBottom`, then `fixedMiddle`; up: `fixedMiddleTop`, then `fixedMiddle`), else the louver is left as it is. The horizontal louver is not changed.
- Both are chosen once, when a run starts (AUTO picked or switched on, or a new heating or cooling direction), and go into Climate React and the AC command together, so they cost no extra commands (and no extra beeps). They do not change during the run.
- A fan speed or swing you change in HomeKit while in AUTO wins until you switch AUTO off and on, or pick AUTO again. It is kept across restarts.

Each AC can override `autoFanSpeed` and `autoSwing` in `devices`, and can say which louvers and positions it really has, since Sensibo's list is not always right. `verticalSwing` and `horizontalSwing` are each `false` (the AC has no such louver) or a list of the positions it takes, by Sensibo's names (vertical: `stopped`, `fixedTop`, `fixedMiddleTop`, `fixedMiddle`, `fixedMiddleBottom`, `fixedBottom`, `rangeTop`, `rangeMiddle`, `rangeBottom`, `rangeFull`, `horizontal`, `both`; horizontal: `stopped`, `fixedLeft`, `fixedCenterLeft`, `fixedCenter`, `fixedCenterRight`, `fixedRight`, `fixedLeftRight`, `rangeCenter`, `rangeFull`). Left out, everything Sensibo lists for the mode counts. The plugin never sends a swing position the AC does not take: with `false`, no command sends anything for that louver (AUTO, COOL, HEAT, Climate React and HomeKit's swing), and HomeKit shows no swing control for it; a list without `rangeFull` also hides HomeKit's swing control, which can only turn the full swing on and off. An unknown position name stops Homebridge at startup with an error naming the AC.

```json
"autoFanSpeed": "quiet",
"autoSwing": true,
"devices": [
    {"room": "Living Room", "verticalSwing": false, "horizontalSwing": false},
    {"room": "Study", "autoFanSpeed": "fast", "verticalSwing": ["stopped", "fixedTop", "fixedBottom", "rangeFull"]}
]
```

In AUTO, control the AC only from HomeKit (the Home app or Siri). Use the Sensibo app only to view: its Auto mode is the AC's own auto mode, its Climate React edits are overwritten by the plugin, and mode, target or on/off changes there bypass AUTO. The AC's own remote is invisible to Sensibo, and within 45 minutes of a stop the plugin's lost-stop recovery switches such a start off after 10-20 minutes.

#### Sensor placement

AUTO and Climate React decide everything from the Sensibo pod's temperature reading, so the pod should read the room, not a spot in it. A reading that is off for a while can make AUTO start the wrong mode (see Known limitations).

- Keep it out of direct sunlight at every time of day, including sun through a window that only reaches it in the morning or afternoon.
- Keep it out of the AC's own airflow and away from other vents, fans and drafts from doors or windows.
- Keep it away from heat sources: radiators, lamps, TVs, computers, chargers, the kitchen stove or oven.
- Do not put it on an outside wall or a cold window sill, or inside a cabinet, shelf or behind curtains.
- Place it at about chest height (1-1.5 m), in a spot where people spend time, with free air around it.
- After moving it, give AUTO a day to learn the room again before judging how it behaves.

#### Temperature ranges

Sensibo reports which temperatures each mode supports, but that list does not always match what the AC really does. `temperatureRanges` sets the supported temperatures per mode, in Celsius, for all ACs, and an entry in `devices` overrides it for one AC. For each AC and mode the plugin uses the AC's own entry, then the global one, then Sensibo's list.

Each range is a string: `[` and `]` include that end, `(` and `)` exclude it, and `[8]` is a single value, so `"[16,30]"`, `"(16.5, 30]"` and `"[8]"` are all valid. A mode can list several ranges, but they must not share any temperature (`[15,20]` and `[20,25]` both contain 20; `[15,20)` and `[20,25]` are fine). An invalid range stops Homebridge at startup (only this plugin's child bridge, if it runs as one) with an error naming the AC and mode.

HomeKit can show only one continuous span per mode, so it gets the longest range, and the plugin warns about the others (Sensibo's heat list `8, 16-30` shows as 16-30, with a warning that `[8]` is not offered). Broken thermostat uses the coldest cool and hottest heat of the whole list.

#### Broken thermostat

For ACs whose own thermostat stops them too early or too late, `"brokenThermostat": true` always sends the AC its coldest setting in COOL and its hottest in HEAT (Climate React's states included), so it never stops on its own. The Home app keeps showing the temperature you picked. Something else, usually Climate React auto setup or Climate React as auto, has to turn the AC off.

#### Repeat Climate React action

Some ACs miss an IR command sent by Climate React while Sensibo still believes it arrived. With `"enableRepeatClimateReactAction": true`, the plugin checks the device's events and re-sends the state the last Climate React action produced, as long as nothing else changed the AC since and it is at least 45 seconds old. It looks at Sensibo's event log only on a refresh where the AC's state changed (or Sensibo re-posted it), when the last look found a Climate React change too recent to repeat or failed, and otherwise every 10th refresh; each look covers everything since the previous one, and looks for different pods are at least 2 seconds apart.

`commandRepeatCount` (1-3) and `commandRepeatDelaySeconds` (1-60) control how many times it is sent and how far apart. Long delays make it more likely that a repeat overrides a change you made in between.

### Known limitations

**An offline pod shows No Response for its readings.** When a pod loses Wi-Fi or power, Sensibo keeps returning it with its last readings frozen. The plugin treats a pod as offline when its latest reading is more than 15 minutes old, or when Sensibo reports it as not connected (or gives no reading while not reporting it as connected) at two fetches in a row; not connected counts at once when Sensibo has not heard from the pod for more than 3 minutes. While it is offline, its temperature, humidity and air quality readings show No Response in the Home app and nothing is added to the history (Eve), `climateReactAsAuto` makes no decisions and sends nothing for it, and the repeat Climate React action skips it. The log shows one warning when a pod goes offline and one line when it is back. The moment a pod is back, the Home app shows its readings and its controls work again. Its first readings after a power cut read 2 to 5 degrees low and settle over 20 to 75 minutes, so for 30 minutes after every reconnect AUTO (`climateReactAsAuto`) does not start the AC by itself: a run already going continues to its stop line, off stays off, and anything you change in the Home app is sent at once. A log line says when the readings have settled; AUTO then starts afresh from the readings from then on, keeping what it learned about the room. A Homebridge restart during those 30 minutes keeps the wait.

**After a pod is back, the Home app may show its room a couple of degrees too cold for up to half an hour.** The history (Eve) records these readings as shown. Climate React, which keeps running on Sensibo and is left alone, may act on them: it can start heating a room that only reads cold.

**ACs sharing one outdoor unit (multi-split or VRF).** In many such systems the indoor units can only all heat or all cool at the same time. What happens when they disagree depends on the system: often the first unit to start sets the mode, and units asking for the other mode stand by or only blow air. Any setup can cause this: two rooms set to COOL and HEAT by hand, Climate React heating one room while it cools another, or `climateReactAsAuto` picking cooling or heating from each room's own drift. The plugin does not know which ACs share an outdoor unit and does not prevent this by default; `"sharedOutdoorUnit": true` (with `climateReactAsAuto`) holds any start, by AUTO, HEAT or COOL picked in HomeKit, or Climate React, in the mode opposite to one another AC runs, until that AC stops. Two ACs whose Climate React starts them within one refresh of each other disagree until that refresh turns the later one off. ACs the plugin does not manage (off in HomeKit, or set from the remote) are not held, and a run whose start Sensibo does not report is never stopped.

**AUTO follows the range, not a forecast.** It does not anticipate sun or an evening warm-up. A range moved past the room starts the other mode after the wait. A reading dip can overrun the top of the range and lead to a COOL run. After an outage, Climate React (which keeps running on Sensibo) can heat on the pod's low first readings, and COOL follows once they settle. A 1 °C range cycles the AC about 24 times a day.

**AUTO trusts a single sensor.** `climateReactAsAuto` assumes the pod's reading is the room's temperature. A change that reaches only the pod, such as sun falling on it for an hour, a draft, or a lamp next to it, looks to the plugin exactly like the room warming or cooling. It can make AUTO switch to the opposite mode, for example a short COOL run on a winter afternoon, until the reading settles and AUTO switches back. Following the sensor placement advice above avoids most of this. Comparing the pod with a second sensor in the room would let the plugin tell the two apart, but that is not supported.

**`brokenThermostat` relies on the AC's own sensor not stopping it.** It sends the AC its hottest setting when heating and its coldest when cooling, so the AC keeps running until the plugin stops it. If the AC's sensor reads higher than the room, the AC can still stop heating early: with a sensor 2°C high, sending 30°C stops heating once the room reaches about 28°C, so heating targets above about 28°C may not be reached. A sensor that reads low limits cooling in the same way. Targets well inside the AC's range are not affected. The plugin cannot see whether the AC is really heating or cooling, only that it is on.

### Filter cleaning indication

If you have the Filter Cleaning notifications feature in Sensibo (from Sensibo "Plus" subscription or via old account) it will appear in the AC settings in the Home app in this form:

1. **Filer Life Level** - Relative (0-100%) representation of the filter life level. Calculated from the last time it was cleaned until the next time it should be cleaned
2. **Filter Change Indication** - Whether the filter should be cleaned or not (based on usage time).
3. **Reset Filter Indication** - Stateless button (appears only in Eve app due to Apple limitations in the Home app) that resets the counter of the filter life. Normally you would click this button right after you cleaned the filters.

### AC Sync

- Does Sensibo shows your AC is ON while it's actually OFF?
- Does your sensibo state get out of sync with your AC?
- Do you find yourself changing commands from the original remote just for the AC and Sensibo to be in sync?

If you have ever found yourself struggling with the above, this feature is exactly for you! It allows you to toggle the state in the Home app (and update Sensibo) without changing the real state of your device, this will help you to sync between them.

When enabled, a switch will be added. The switch is stateless, which means that when clicked, it turns back OFF after 1 second. Behind the scenes, the plugin toggles the state of the device from ON to OFF (or the other way around, depending on the current state of the device), without sending actual commands to the AC.

*This maybe be required if your AC has the same command for ON and OFF because it can go out of sync easily.*

To add the **AC Sync** switch, add `"enableSyncButton": true` to your config.

To show the **AC Sync** switch within the AC accessory, instead of a separate switch, add `"syncButtonInAccessory": true` to your config.

Note: Setting `"syncButtonInAccessory": true` by itself will create the switch, regardless of `enableSyncButton` value.

### Sensor readings

#### Humidity

The current relative humidity, as reported by the Sensibo device, are shown within the Home app under Climate.

To remove AC accessory **Humidity** readings from the Home app, add `"disableHumidity": true` to your config.

Note: If you have `Dry` mode (dehumidifier) enabled, Humidity will always be shown. Additionally, currently add-on room sensors always add Humidity readings.

To show the **Humidity** reading as a separate sensor, add `"externalHumiditySensor": true` to your config.

Note: Setting `"externalHumiditySensor": true` by itself will create the sensor accessory, regardless of `disableHumidity` value.

#### Air Quality and Carbon Dioxide

***Requires** Sensibo Air Pro, Sensibo Pure or Sensibo Elements*

The following air quality readings, as reported by your Sensibo device, are shown within the Home app where available:

- Indoor Air Quality (IAQ), 0-5 (where 0 is Unknown, 1 is Excellent and 5 is Poor)
- Total Volatile Organic Compounds (TVOCs), in µg/㎥ (micrograms per metre cubed)
- Carbon Dioxide (CO2), in Parts Per Million (PPM)
- Fine Particulate Matter (PM2.5), in µg/㎥ (micrograms per metre cubed) - **Elements only**

The Home app can also alert you to high CO2 readings. The default for this plugin is 1500 (PPM). You can change the threshold, by adding `"carbonDioxideAlertThreshold": 1500` to your config, the value must be a whole number. Requires the Carbon Dioxide Sensor be enabled.

To remove **CO2** readings and warnings from the Home app, add `"disableAirQuality": true` to your config.

To remove **Air Quality**, **TVOC** and **PM2.5** (where available) readings from the Home app, add `"disableAirQuality": true` to your config.

### Occupancy Sensor

Enabling this feature will add an **Occupancy Sensor** to the Home app, representing the Home/Away state of the geofence feature in Sensibo app.

Note: Geofencing must be enabled in Sensibo app for it to work.

To add the **Occupancy Sensor**, add `"enableOccupancySensor": true` to your config.

### History storage

Enabling this feature will store measurements of temperature, humidity and TVOCs (where relevant). This historic data can then be viewed as a graph in the Eve app under the accessory.

For each AC it also keeps a full history of its own, for analysis, in `sensibo-persist/history/<pod id>/<YYYY-MM>.jsonl` (one JSON object per line; past months are gzipped, nothing is deleted). It holds:

- every reading the pod sends (temperature, humidity), as Sensibo returns it; the Eve graph is fed from these same readings, so it only gets fresh ones
- Sensibo's event log for the pod, copied as is: every AC state change with its reason (Climate React, the Sensibo app, the plugin, a schedule), Climate React triggers and connection events, each with the target the plugin wanted at the event's time, in the AC's own unit (with `brokenThermostat` the AC is sent 30 or 16)
- what the plugin itself saw and did: AC state and Climate React changes it noticed, the pod going offline (with Sensibo's last seen time and dead reasons, which Sensibo reports only while the pod is offline) and back, HomeKit changes, AUTO's decisions, the mode the AC last ran in, every command it sent and how it ended, Sensibo API errors, and each start with the plugin version and the config keys that changed (never the API key, username or password)

The event log is fetched only when a pod's state changed (or reused from the repeat Climate React action's fetch), and once per pod at startup. About 1 MB a day for five pods before gzip. Copied events include the Sensibo account's name and email; the files stay on the Homebridge host.

The plugin's current state (AUTO's memory, the cached state, the device list, the login token) lives in `sensibo-persist/now/`, and Eve's history files in `sensibo-persist/eve/`. Versions before 3.0.2-alpha.23 kept both in `sensibo-persist/` itself; a start copies them over and then deletes the originals, so going back to a version before 3.0.2-alpha.23 starts without them.

To enable the **History storage** feature, add `"enableHistoryStorage": true` to your config.

## Troubleshooting and Debug

Start by turning on debug logs, this is done by adding `"debug": true` to your config, saving and restarting Homebridge. This will print additional info in the Homebridge Console Logs, which will give more details on what's happening and may help isolate the issue.

Note: Remember to remove any personal information, including tokens and ids, before sharing payloads or logs.

If you are having issues with a particular Sensibo acessory, you could try removing just that accessory from the Homebridge cache (rather than having to reset all of Homebridge which will remove *all* accessories).

To do this, if you are using Homebridge UI (homebridge-config-ui-x) on top of your Homebridge install, try:

- Navigate to `http://<your_homebridge_instance>/settings` in your browser (`Homebridge Settings`)
- Scroll down and click the right hand button next to `Remove Single Cached Accessory`
- From the list presented, click to remove the desired accessory
- Restart Homebridge, hopefully the accessory will then be re-added correctly from the API response!

Note: The accessory may need to be moved back to the correct room in the Home app once re-added.

### Raising an Issue

If you experience any issues with the plugins please refer to the [Issues](https://github.com/nitaybz/homebridge-sensibo-ac/issues) tab or [Sensibo-AC Discord channel](https://discord.gg/yguuVAX) and check if your issue is already described there. If it isn't, please create a new issue with as much detailed information as you can, and please include ***debug logs*** (this is crucial).

## Special thanks

Great thanks to Sensibo company and especially Omer Enbar, their CEO & CO-Founder, who helped tremendously understanding the Sensibo best practices, limitations, needs and extra *undocumented* features.

## Support homebridge-sensibo-ac

**homebridge-sensibo-ac** is a free plugin under the GNU license. It was originally developed as a contribution to the Homebridge/HOOBS community with lots of love and thoughts by [nitaybz](https://github.com/nitaybz). Now maintained by volunteers.

Creating and maintaining Homebridge plugins takes time and effort, if you would like to share your appreciation, feel free to "Star" or donate.

[![Downloads](https://img.shields.io/badge/PayPal-Donate%20to%20nitaybz-blue.svg?logo=paypal)](https://www.paypal.me/nitaybz) [![Downloads](https://img.shields.io/badge/Ko--Fi-Buy%20nitaybz%20a%20coffee-29abe0.svg?logo=ko-fi)](https://ko-fi.com/nitaybz)
