# homebridge-sensibo-ac (fork)

Homebridge plugin for Sensibo pods, forked from `nitaybz/homebridge-sensibo-ac` (remote `upstream`). The fork's
`master` carries everything: upstream v3, the fork's features (brokenThermostat, Climate React as auto, temperature
ranges, fan and swing in AUTO, offline pod handling) and their tests. User-facing behavior and every setting are
documented in README.md and config.schema.json; this file covers how to work on the code.

## Commands

- `npm test` runs `node --test 'test/**/*.test.js'`. The full suite takes under 10 seconds. While iterating, run one
  file: `node --test test/<name>.test.js`.
- `npm run lint` (ESLint flat config: tabs, single quotes, no semicolons, no trailing commas).
- `npx tsc -p . --noEmit` type-checks the JavaScript through JSDoc (`checkJs`, not strict). Keep JSDoc types accurate;
  shared types live in `types.d.ts`.
- All three must be clean before a commit. ES modules (`"type": "module"`), Node 22.10+ or 24.

## Architecture

- `index.js` registers `sensibo/SensiboACPlatform.js`, which logs in, discovers pods and creates accessories under
  `homekit/` (AirConditioner, sensors, Climate React switch, sync button, air purifier).
- `sensibo/SensiboAPI.js`: every HTTP call goes through `apiRequest` (30 s timeout, retries, Retry-After capped at
  30 s). Know the error shape it throws; callers classify failures from it.
- `sensibo/refreshState.js`: the polling loop. One pod's failure must never reject the loop (never
  `forEach(async ...)`; settle every promise). With Climate React as auto it runs in two passes: first every pod's
  report is applied and sampled, then each pod decides and queues sends, each AC in its own try/catch, so a decision
  sees every pod's fresh state. `repeatClimateReactAction` fetches `/events` only when `lastStateChange` or acState moved
  (or `lastStateChange` is missing), a recheck is due, or every 10th refresh, through one 2 s spaced queue per platform.
- `homekit/StateManager.js` maps HomeKit characteristic gets and sets to the device state; `homekit/StateHandler.js`
  turns a state change into Sensibo commands (brokenThermostat extremes, fan level substitution, swing gate).
- `homekit/AutoClimateReact.js`: the controller for Climate React as auto. It builds an observation from the refresh,
  calls `autoPolicy.step`, persists the returned memory, and sends `wanted` through a per-pod send queue: only what
  differs from Sensibo's report, payload recomputed at fire time from the controller's own state (never through the
  accessory proxy, which would start a refresh), a fire-time guard that drops a delayed send once anything else was
  sent to that pod, re-sends while Sensibo does not have what was asked, and sends to different pods spaced apart.
- `homekit/autoPolicy.js`: AUTO's decision core, pure: the range model. `step(memory, observation, settings, now)`
  returns `{memory, wanted, events}`; no I/O, every timer an absolute epoch-millisecond timestamp. Below the range
  (heat-to, `observation.range.low`) it heats to the top, above it (cool-to) it cools to the bottom, inside it the AC
  is off; after a run the opposite mode waits `settings.switchDelay` (`autoModeSwitchDelay`), the mode that ran last
  never does. Climate React holds one side (`memory.direction`): the mode that runs or ran last; the plugin itself
  starts the other side once the room is past its line, after switching Climate React.
  `settings.stopInsideRange` (`autoStopInsideRange`, off by default): a user transition or the controller's first step
  after a start (`observation.firstStep`) sets `memory.stopPending`, and the next usable step turns a HEAT or COOL run
  with the room inside the range off (`memory.stopRun`, held until Sensibo reports it stopped).
  `observation.settling` (a pod back from an outage, its readings still low): no start, no side switch to start and
  no missed-start force-start, one `wait` event instead; runs, stops, the off latch and force-off go on. Unit tests and the
  simulator drive it directly. Behavior changes to AUTO belong here first.
- `homekit/climateReactThresholds.js`: the one place Climate React thresholds are built: `climateReactThresholds` for
  manual COOL/HEAT (target, overshoot, restart drift, offset), `rangeThresholds` for AUTO's range (offset). Do not
  compute thresholds anywhere else.
- AUTO's range is `state.heatTo`/`state.coolTo` (°C, whole degrees of the AC's unit, at least 1 °C apart, inside the
  HEAT and COOL ranges), kept valid by `AutoClimateReact.clampRange`; the handle written stays, the other is pushed.
  State without a range (alpha.34's single `target`) takes the target as heat-to.
- History (`enableHistoryStorage`): `sensibo/history.js` appends JSON lines per pod per month under
  `sensibo-persist/history/` and gzips past months; `sensibo/historyRecorder.js` decides what to write (each refresh's
  measurements, which also feed Eve; acState and smartMode changes; Sensibo's `/events` copied as is with the requested
  target, deduped by `sensibo/sensiboEvents.js`; connection (offline ones keep Sensibo's `lastSeen` and
  `deadReasons`), HomeKit, AUTO, learned (the last mode), send, apiError and start records). Every recorder entry point is synchronous
  and never throws: history must not slow or break the refresh, a send or a HomeKit set. Homebridge does not await
  shutdown, so `flushSync` writes the queued lines and then `historyLast` synchronously (node-persist's own file
  format), the cursor only when every line is on disk. The event log is fetched only on a seen change (or reused from the Climate React repeat's fetch).
- `sensibo/persistLayout.js`: `sensibo-persist/now/` holds node-persist (state, devices, token, AUTO memory, the
  recorder's `historyLast`), `eve/` fakegato's files, `history/` the history. A start copies the pre-alpha.23 root
  files (again when a root file is newer than its copy), then `removeRootCopies` deletes each one whose copy is not older.
- `sensibo/podConnection.js`: decides a pod is offline (Sensibo says not alive, or the reading is stale), debounced.
  An offline pod (`podOffline()`) reports nothing to HomeKit (No Response, not frozen values) and AUTO pauses for it; on
  recovery one command is sent. A reconnected pod is settling (`podSettling()`) for `SETTLE_MILLISECONDS` (30 min,
  saved in `cachedState.settleUntil` so a restart keeps it; a longer window an older version saved is cut to 30 min at
  the first fetch): HomeKit shows it and its commands go out as online, only AUTO's own starts wait
  (`observation.settling`). AUTO's memory goes through `resumeAfterOutage` (its readings and last stop are dropped) at
  the reconnect and again when the window ends.
- `sensibo/fanSwing.js`: what AUTO picks for fan and vertical swing, and `gateSwingFields`, which every outgoing
  command passes so no command carries a swing position the config says that AC lacks.
- `sensibo/temperatureRanges.js`: per-mode range lists in interval notation; overlapping or invalid ranges stop the
  plugin at startup; HomeKit gets the longest continuous range, the rest is logged.
- `test/autoSimulator.js`: closed-loop simulation of five rooms on one shared outdoor unit (2-node thermal model,
  quantized and jittered pod readings, late refreshes, failed sends, restarts, pod outages whose readings come back low
  and settle) with `autoPolicy.step` in the loop, re-stepped after a landed write as the controller does. Each pod's
  range is `[target, target + rangeWidth]`; `switchDelay` is the wait. Rooms are either abstract (`wallHours`) or
  `HOUSE_ROOMS`, the house's five rooms fitted to its Eve history (`test/houseRooms.test.js` holds them to it).
  The AC's power scales with its fan level (low 0.6, medium 0.8, high 1.0 of full power, an assumption), and AUTO's
  fan comes from `fanSwing.js`'s `autoFanLevel`, the function the plugin ships. `acThermostat` models brokenThermostat
  off (the AC's own thermostat holds the stop line AUTO sends, its sensor `bias` °C warm; an assumption).
  `test/simulationChecks.js` holds the checks every simulation test shares: `assertRangeModel` (the design's
  pass/fail: no start inside the range, no opposite start within the wait, `lateStarts`, plus no sends after Active
  off, no plugin start against the shared outdoor unit and no Climate React start in a mode the pod's last step saw blocked
  and still wanted startable, no manual start against it and a held manual room started on release, no auto mode or
  fan, nothing sent while a pod is offline and no AUTO start by the plugin while it settles),
  `falseStartForces`, and the per-run costs reported as diagnostics (`addCost`/`costLine`: starts, AC-on and idle
  minutes outside the range, minutes the outdoor unit served the other mode, side flips, writes, how far past a line the
  room got, opposite starts within 3 h).
  `test/settingsMatrix.js` runs ten settings (range width, wait, sharedOutdoorUnit, autoStopInsideRange, fan, force-off, force-start,
  repeats, brokenThermostat, Fahrenheit) over nine scenario families (abstract rooms, house winter/summer/mild, sun and
  neighbors, disturbances, user actions, API failures and restarts, pod outages), 3 seeds each: the full combination
  of width x wait x sharedOutdoorUnit and every one-setting change of the live config, plus a greedy pairwise covering
  array; split over `test/autoSettingsMatrix1-4.test.js`. A false missed-start detection is a todo subtest with its
  count. `test/autoSimulation.test.js` keeps the 48-hour scenarios; `test/autoUserSwitch.test.js` (with
  `test/userSwitch.js`) has users switching rooms into AUTO, `test/autoPodOutage.test.js` outages with the settle
  window.
  `test/helpers.js` has the fake API and platform; `test/autoWiring.test.js` has a scripted adapter for controller
  tests.

## Invariants and gotchas

- Test doubles must throw the real error shape `SensiboAPI.apiRequest` throws, not axios-like objects. A mock with the
  wrong shape makes error-path tests pass while production misclassifies the failure.
- `acState.timestamp` is the time of Sensibo's response, not when the state changed. Use `lastStateChange` (requested
  in `getAllDevices`), and treat it as a change only when `on` or `mode` changed: it moves on same-state re-posts,
  for example `commandRepeatCount` repeats. It may also be absent.
- Sensibo keeps returning an offline pod with its last readings frozen. If a reading cannot be trusted, report
  nothing rather than a stale value.
- brokenThermostat sends the AC its mode's extreme (lowest COOL, highest HEAT temperature) and relies on Climate React
  to stop it. HomeKit and the plugin's own logic always show and use the user's target, never the extreme.
- In AUTO, never send the AC's own auto mode or auto fan. Pick a concrete fan level.
- StateManager's threshold set handlers end with `setMode`, which switches the AC on (upstream behavior). In Climate
  React as auto with the HeaterCooler off they stop before it: `writeHandle` stores the range and
  `sendRangeDisabled` writes Climate React's new thresholds, still disabled. Manual COOL/HEAT keeps the upstream path.
- HomeKit does not pick up a changed mode list (validValues) on an existing accessory, even across hub restarts; only a
  new accessory does. That is what `recreateAccessories` is for.
- Config resolution checks for `null`/`undefined` (`??`), never truthiness, so `0` is a valid value.
- Repeated commands are scheduled up front at `k * delay`, not chained.
- Opposite modes on ACs that share one outdoor unit can leave some idle. This is a documented limitation (README,
  Known limitations). With `sharedOutdoorUnit`, `autoPolicy.startBlocked` is the one place that decides whether a start
  is held. AUTO holds the start and its side's Climate React stop-only. Manual COOL/HEAT holds it in the policy
  (`memory.manualHold`, `manualWanted`, which also starts the AC on release), and `StateManager.updateClimateReact`
  then writes Climate React without its start side. Every AC command goes through `sensiboFormattedACState`, which
  sends a held start as off in that mode, so HomeKit keeps the mode. Two opposite runs started before the plugin saw
  either: `ranFirst` (by `changedAt`, tie by pod id, unknown never stopped) turns the later one off and holds it.
- Sensibo acts on a Climate React write at once: written with the room already past a threshold, it applies that
  side's state the same second (seen live 9 Dec). The simulator models it (`climateReactOnWrite`).
- A Homebridge child bridge restarted by a SIGTERM to its process (log: `Got SIGTERM` then `Child bridge ended (code
  143...)`, no `Child bridge restarting...`) comes back with the config the parent loaded at its own start; config.json
  edits need a full restart or the UI's child-bridge restart. History's `start` record lists the config keys the
  plugin saw change.
- Fahrenheit ACs: a configured degree counts as 1.8 °C in Climate React thresholds. Long-standing, documented.

## Simulation rule (AUTO and anything that changes AC behavior)

- Every setting that affects or could affect behavior (range width, autoModeSwitchDelay, fan speed, sharedOutdoorUnit,
  armForces, repeats, ...) is modeled in the simulator and run in combination: the full matrix around the
  recommended configuration, pairwise for the rest. A shipped setting the simulator never modeled makes its verdict
  meaningless.
- Measure a proposed feature's benefit in the simulator (starts per day, AC-on minutes, comfort, wrong-mode runs)
  against current behavior before building it.
- Bounds are never loosened to make a test pass. When the design misses its own bound, record it as `test.todo` with
  the measured numbers in its title.
- Keep the simulation deterministic (fixed seeds). Watch the suite time when adding scenarios.

## Tests

Every behavior change ships with tests in `node:test` + `node:assert`, matching the existing file per module. A bug
fix adds a test that fails without it. Policy rules get unit tests against `autoPolicy.step`; controller wiring gets
tests through the scripted adapter.

## Commits and releases

- Commit subjects are one plain sentence saying what changed (`Debounce offline pod detection and send one command on
  recovery`). One logical change per commit, every commit green. No AI attribution. Never commit the `.claude/`
  directory (it is deliberately not in `.gitignore`).
- Versions follow upstream's scheme: `X.Y.Z-alpha.N`, one alpha per release, in a commit of its own titled
  `Release X.Y.Z-alpha.N` that touches only `package.json` and `package-lock.json`.
- Bump with `npm version <version> --no-git-tag-version`: plain `npm version` creates the commit and then fails at
  the tag step when tag signing is configured without a key. Commit, then tag by hand with an annotated tag:
  `git tag -a vX.Y.Z-alpha.N -m "Release X.Y.Z-alpha.N"`.
- Push the branch and the tag explicitly (`git push origin master vX.Y.Z-alpha.N`). Never `--follow-tags`: it pushes
  stray upstream tags the fork is missing.
- The fork is not published to npm. Upstream PRs are kept independent of each other; fork-only features stay on the
  fork.
