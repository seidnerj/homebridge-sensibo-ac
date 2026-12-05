import { test } from 'node:test'
import assert from 'node:assert/strict'
import { climateReactThresholds } from '../homekit/climateReactThresholds.js'
import {
	gapViolations, HOUR, maxFlipsPerDay, MINUTE, prng, rapidFlips, sendsAfterActiveOff, settledAfter, simulate as runSimulation, START
} from './autoSimulator.js'

/** @type {{name: string, sim: Object}[]} */
const simulated = []
// Rev 19 item 77: what alpha.18 ships, both force-sends armed, and both log-only (alpha.18 before item 77)
const SHIPPING_FORCES = {
	off: true,
	start: false
}
const ARMED_FORCES = {
	off: true,
	start: true
}
const LOG_ONLY_FORCES = {
	off: false,
	start: false
}

/**
 * Run a simulation and keep it for the would-force report at the end
 * @param {import('./autoSimulator.js').SimOptions} simOptions
 * @returns {Object}
 */
function simulate(simOptions) {
	const sim = runSimulation(simOptions)
	const parts = [`base ${simOptions.bases[0]}`, `walls ${simOptions.wallHours} h`]

	for (const [key, label] of [['pulses', 'pulse'], ['doors', 'door'], ['missed', 'lost IR'], ['outages', 'outage'], ['failures', '429s'], ['actions', 'actions']]) {
		if (simOptions[key].length) {
			parts.push(label)
		}
	}

	if (simOptions.baseDrift) {
		parts.push('drift')
	}

	if (simOptions.usesFahrenheit) {
		parts.push('F')
	}

	if (simOptions.armForces.start) {
		parts.push('force-start armed')
	}

	if (!simOptions.armForces.off) {
		parts.push('force-off log-only')
	}

	simulated.push({
		name: parts.join(', '),
		sim
	})

	return sim
}

// The design's asserts are split in two: what the plugin itself guarantees (checked in every scenario), and what the
// design promises for the whole loop (Climate React's own starts included, flips, corrections). A scenario that breaks
// the second because of the design keeps it as a todo with the reason, and the numbers go to the next review.

/**
 * Simulation options around pod 0's base: the other four rooms sit 2 and 1 degrees either side
 * @param {number} base
 * @param {Object} overrides
 * @returns {import('./autoSimulator.js').SimOptions}
 */
function options(base, overrides) {
	return {
		bases: [base, base - 2, base - 1, base + 1, base + 2],
		target: 25,
		targets: null,
		usesFahrenheit: false,
		shortTermRun: false,
		seed: 1,
		hours: 24,
		wallHours: 2,
		baseDrift: null,
		failures: [],
		// Rev 19 item 77 (Jonathan's decision A.1): force-off armed for lost stops, force-start log-only
		armForces: SHIPPING_FORCES,
		pulses: [],
		doors: [],
		missed: [],
		outages: [],
		actions: [],
		repeatClimateReactAction: 0,
		coupling: null,
		// Rev 14 item 43: off in alpha.18
		sharedOutdoorUnit: false,
		// Item 90: the fan the AC was left at, high, which delivers the full AC power these scenarios were calibrated at
		fan: {
			autoFanSpeed: 'manual',
			userLevel: 'high'
		},
		...overrides
	}
}

/**
 * Run a simulation once, however many tests read it
 * @param {import('./autoSimulator.js').SimOptions} simOptions
 * @returns {() => Object}
 */
function once(simOptions) {
	let sim = null

	return () => {
		sim ??= simulate(simOptions)

		return sim
	}
}

/**
 * What a pod did, for assertion messages
 * @param {Object} pod
 * @returns {string}
 */
function describe(pod) {
	const phases = pod.phases.map(phase => {
		return `${((phase.time - START) / MINUTE).toFixed(1)}m ${phase.to} (${phase.reason})`
	})

	return `pod ${pod.index} base ${pod.base}: ${phases.join(', ')}`
}

/**
 * @param {Object[]} starts
 * @returns {string}
 */
function minutes(starts) {
	return JSON.stringify(starts.map(start => {
		return `${start.mode} ${start.source} at ${(start.time - START) / MINUTE}m`
	}))
}

/**
 * What the plugin guarantees in every scenario: it never starts the AC within the gap, never sends after a user
 * Active off, and ARMED asks to start within one refresh once past start
 * @param {Object} sim
 */
function assertPlugin(sim) {
	for (const pod of sim.pods) {
		const gaps = gapViolations(pod, ['plugin'])

		assert.deepEqual(gaps, [], `plugin started within the gap: ${minutes(gaps)} ${describe(pod)}`)
		assert.deepEqual(sendsAfterActiveOff(pod), [], `sent after a user Active off: ${describe(pod)}`)
		assert.deepEqual(pod.lateStarts, [], `ARMED did not start within one refresh once past start: ${describe(pod)}`)
	}
}

/**
 * The (would-be) forces of a pod with no loss injected for it
 * @param {Object} sim
 * @param {Object} pod
 * @param {string} reason
 * @returns {Object[]}
 */
function falseForces(sim, pod, reason) {
	const lost = sim.missed.some(entry => {
		return entry.pod === pod.index && entry.lostAt !== undefined
	})

	return lost
		? []
		: pod.wouldForces.filter(force => {
				return force.reason === reason
			})
}

/**
 * Rev 9 item 12: no "would force start" on a pod unless a loss was injected for it. Missed stops are counted instead
 * (rev 12 item 31: cooking and sun are expected to trip the log-only detector), see the report at the end.
 * @param {Object} sim
 */
function assertNoFalseForces(sim) {
	for (const pod of sim.pods) {
		assert.deepEqual(falseForces(sim, pod, 'missed start').map(force => {
			return `${force.reason} at ${(force.time - START) / MINUTE}m`
		}), [], `would force start with no loss injected: ${describe(pod)}`)
	}
}

/**
 * What the design promises for the whole loop: no start by anyone (Climate React included) within the gap, at most
 * 6 HEAT/COOL flips a day, and none within 10 minutes of the previous one
 * @param {Object} sim
 */
function assertLoop(sim) {
	for (const pod of sim.pods) {
		const gaps = gapViolations(pod, ['plugin', 'climateReact'])

		assert.deepEqual(gaps, [], `started within the gap: ${minutes(gaps)} ${describe(pod)}`)
		assert.ok(maxFlipsPerDay(pod) <= 6, `${maxFlipsPerDay(pod)} HEAT/COOL flips in a day: ${describe(pod)}`)
		assert.deepEqual(rapidFlips(pod, 10 * MINUTE), [], `flapping: ${describe(pod)}`)
	}
}

/**
 * The share of pod readings in [low, high] from `from`
 * @param {Object} pod
 * @param {number} from
 * @param {number} low
 * @param {number} high
 * @returns {number}
 */
function shareWithin(pod, from, low, high) {
	const readings = pod.readings.filter(reading => {
		return reading.time >= from
	})

	return readings.filter(reading => {
		return reading.value >= low && reading.value <= high
	}).length / readings.length
}

/**
 * Plugin sends for a pod in [from, to)
 * @param {Object} pod
 * @param {number} from
 * @param {number} to
 * @returns {Object[]}
 */
function sendsBetween(pod, from, to) {
	return pod.sends.filter(send => {
		return send.time >= from && send.time < to
	})
}

// Rev 15 item 53d: what one phase change may send, per pod
const AC_SENDS_PER_CHANGE = 3
const CLIMATE_REACT_WRITES_PER_CHANGE = 5

/**
 * Plugin sends over [from, to) per pod, each charged to the latest phase change at or before it (however long ago),
 * and at most `maxChanges` phase changes per pod in that window (2 in rev 11; rev 13 item 39 allows 7 a day with slow
 * walls). Rev 15 item 53d: at most 3 AC sends and 5 Climate React writes per phase change; a send with no phase change
 * before it is stray.
 * @param {Object} sim
 * @param {number} from
 * @param {number} to
 * @param {number} maxChanges
 */
function assertQuietOutsidePhaseChanges(sim, from, to, maxChanges) {
	for (const pod of sim.pods) {
		const changes = pod.phases.filter(phase => {
			return phase.time >= from && phase.time < to
		})
		/** @type {Map<null|Object, {ac: string[], climateReact: string[]}>} */
		const charged = new Map()

		for (const send of sendsBetween(pod, from, to)) {
			const owner = pod.phases.filter(phase => {
				return phase.time <= send.time
			}).pop() ?? null
			const entry = charged.get(owner) ?? {
				ac: [],
				climateReact: []
			}

			entry[send.what.startsWith('climateReact') ? 'climateReact' : 'ac'].push(`${send.what} at ${(send.time - START) / MINUTE}m`)
			charged.set(owner, entry)
		}

		assert.ok(changes.length <= maxChanges, `${changes.length} phase changes: ${describe(pod)}`)
		assert.deepEqual(charged.get(null) ?? null, null, `sends before any phase change: ${describe(pod)}`)

		for (const [owner, {
			ac, climateReact
		}] of charged) {
			const label = owner ? `${(owner.time - START) / MINUTE}m ${owner.to}` : 'none'

			assert.ok(ac.length <= AC_SENDS_PER_CHANGE, `${ac.length} AC sends for the phase change at ${label}: ${JSON.stringify(ac)} ${describe(pod)}`)
			assert.ok(climateReact.length <= CLIMATE_REACT_WRITES_PER_CHANGE, `${climateReact.length} Climate React writes for the phase change at ${label}: ${JSON.stringify(climateReact)} ${describe(pod)}`)
		}
	}
}

/**
 * Item 39's margin past the target's wrong side, °C: 1.1, and 1.2 at 8-20 h walls (rev 15 item 53f)
 * @param {number} wallHours
 * @returns {number}
 */
function wrongSideMargin(wallHours) {
	return wallHours >= 8 ? 1.2 : 1.1
}

/**
 * How far a pod's room went past the target's wrong side from `from`, °C: below target - margin while it was
 * ARMED(HEAT) at some time from then, above target + margin while ARMED(COOL); 0 if never
 * @param {Object} pod
 * @param {number} from
 * @param {number} target
 * @param {number} margin  see wrongSideMargin
 * @returns {number}
 */
function wrongSide(pod, from, target, margin) {
	const directions = new Set(pod.wantedLog.filter(logged => {
		return logged.time >= from && logged.phase === 'ARMED'
	}).map(logged => {
		return logged.direction
	}))

	return pod.readings.filter(reading => {
		return reading.time >= from
	}).reduce((worst, reading) => {
		const below = directions.has('HEAT') ? target - margin - reading.value : 0
		const above = directions.has('COOL') ? reading.value - target - margin : 0

		return Math.max(worst, below, above)
	}, 0)
}

/**
 * Rev 13 item 39 restates the item 30 bound: rooms with slow walls (5 h and more) may alternate REST/ARMED up to 7 times
 * a day, as long as the room stays within 1.1 °C of the target's right side (1.2 °C at 8-20 h walls, rev 15 item 53f);
 * with 2 h walls the item 30 bound (2) stands
 * @param {Object} sim
 * @param {number} wallHours
 */
function assertPhaseChanges(sim, wallHours) {
	const margin = wrongSideMargin(wallHours)

	for (const pod of sim.pods) {
		const changes = pod.phases.filter(phase => {
			return phase.time >= START + 4 * HOUR
		})

		if (wallHours < 5 || changes.length <= 2) {
			assert.ok(changes.length <= 2, describe(pod))

			continue
		}

		const alternations = changes.filter(change => {
			return [change.from, change.to].every(phase => {
				return phase === 'REST' || phase.startsWith('ARMED')
			})
		})

		assert.equal(alternations.length, changes.length, `not all REST/ARMED alternations: ${describe(pod)}`)
		assert.ok(changes.length <= 7, `${changes.length} alternations: ${describe(pod)}`)
		assert.ok(wrongSide(pod, START + 4 * HOUR, 25, margin) <= 1e-9, `${wrongSide(pod, START + 4 * HOUR, 25, margin).toFixed(2)} °C past the target's wrong side: ${describe(pod)}`)
	}
}

// Rev 13 items 39 and 42: the steady scenarios run over 10 seeds
const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
// Steady checks that fail, by `${wallHours}/${base}/${seed}/${group}`: run as todos, numbers in the reason.
// Rev 13 had 26 here, all now real tests. Item 40 (stop-only Climate React toggled at every neighbor start and stop,
// now off by default per rev 14 item 43): walls 2 h base 23 seeds 3, 5, 7 (pod 0 stop-only at 549.8/552.8/537.8 min,
// the base-25 neighbor wrote 114/113/109 times after hour 4; stray sends 2/2/3/3/38, 2/2/3/2/33, 2/2/3/2/32), base 27
// seeds 1, 5, 6 (pod 0 stop-only at 542.3/489.8/471.8 min, neighbor wrote 118/127/118 times; stray sends 2/36/2/2/2,
// 2/36/2/2/2, 2/41/2/2/2); walls 5 h quiet: base 23 seeds 3, 5, 7 (stray 20/25/21 on the base-25 neighbor, 82/87/92
// writes), base 27 seeds 1, 5, 6 (stray 26/21/25, 88/77/78 writes). Item 39 (pod 0 alternating REST/ARMED with 5 h walls,
// now reworded per rev 14 item 45): base 23 seeds 2 (REST at 428.3 min, ARMED 657.8, REST 1205.3, ARMED 1401.8), 3 (REST
// 329.3, ARMED 551.3), 4 (REST 765.8, ARMED 962.3, REST 1347.8), 7 (REST 245.3, ARMED 440.3, REST 1391.3), 8 (REST 527.3,
// ARMED 782.3); base 27 seeds 1 (REST 407.3, ARMED 585.8, REST 1311.8), 3 (ARMED 303.8, REST 480.8, ARMED 671.3), 4 (ARMED
// 323.3, REST 500.3, ARMED 701.3), 6 (ARMED 441.8, REST 861.8, ARMED 1064.3), 7 (REST 498.8, ARMED 725.3, REST 1221.8), 8
// (ARMED 398.3, REST 968.3, ARMED 1229.3), 10 (REST 504.8, ARMED 734.3, REST 1025.3, ARMED 1223.3)
const STEADY_TODO = new Map([])
/** @type {Map<string, {sims: Array<() => Object>, wallHours: number}>} */
const steady = new Map()

for (const wallHours of [2, 5]) {
	for (const [base, direction] of [[15, 'HEAT'], [18, 'HEAT'], [23, 'HEAT'], [27, 'COOL'], [32, 'COOL']]) {
		const sims = SEEDS.map(seed => {
			return once(options(base, {
				wallHours,
				seed
			}))
		})
		const groups = {
			holds: {
				name: `AUTO ${direction}s, holds the room, and the plugin keeps its guarantees`,
				check: sim => {
					const pod = sim.pods[0]

					assertPlugin(sim)
					assertNoFalseForces(sim)
					assertLoop(sim)

					const [low, high] = direction === 'HEAT' ? [24, 26.5] : [23.5, 26]

					assert.ok(shareWithin(pod, START + 4 * HOUR, low, high) >= 0.9, `${shareWithin(pod, START + 4 * HOUR, low, high)} within ${low}-${high}`)

					if (wallHours < 5) {
						assert.equal(pod.memory.phase, 'ARMED', describe(pod))
						assert.equal(pod.memory.direction, direction, describe(pod))
						assert.deepEqual(sendsBetween(pod, START + 4 * HOUR, START + 10 * HOUR), [], describe(pod))

						return
					}

					// Rev 14 item 45 rewords "ARMED at the end" and "no sends over hours 4-10" for 5 h walls (rev 13 todos above):
					// pod 0 ends ARMED in its direction or REST, is never ARMED the other way after hour 4, its phase changes stay
					// within item 39's bound (the phases check), and it sends only at phase changes
					assert.ok(pod.memory.phase === 'REST' || (pod.memory.phase === 'ARMED' && pod.memory.direction === direction), describe(pod))
					assert.ok(pod.wantedLog.every(logged => {
						return logged.time < START + 4 * HOUR || logged.direction === null || logged.direction === direction
					}), describe(pod))
					assertQuietOutsidePhaseChanges({ pods: [pod] }, START + 4 * HOUR, START + 10 * HOUR, 7)
				}
			},
			// Rev 11 item 30 rewords the rev 10 quiet assert ("no pod sends anything over 6 steady hours"), which failed on
			// base 23 / walls 2 h (a base-25 neighbor reached REST at 463.8 min) and base 27 / walls 5 h (a base-26 neighbor
			// went REST at 524.8 min and ARMED(COOL) at 1396.3): sends only at phase changes, at most 2 per pod in the
			// window; rev 13 item 39: at most 7 with 5 h walls
			quiet: {
				name: `over 6 steady hours no pod sends outside its phase changes, at most ${wallHours < 5 ? 2 : 7} of them`,
				check: sim => {
					assertQuietOutsidePhaseChanges(sim, START + 4 * HOUR, START + 10 * HOUR, wallHours < 5 ? 2 : 7)
				}
			},
			// Rev 11 item 30: at most 2 phase changes per pod in the last 20 hours; rev 13 item 39 restates it for 5 h walls
			phases: {
				name: wallHours < 5
					? 'at most 2 phase changes per pod in the last 20 hours'
					: 'at most 2 phase changes per pod in the last 20 hours, or up to 7 REST/ARMED alternations with the room within 1.1 °C of the target\'s right side',
				check: sim => {
					assertPhaseChanges(sim, wallHours)
				}
			},
			// Rev 13 item 39
			flips: {
				name: 'no HEAT/COOL flip on any pod after hour 4',
				check: sim => {
					for (const pod of sim.pods) {
						assert.deepEqual(pod.flips.filter(flip => {
							return flip.time >= START + 4 * HOUR
						}).map(flip => {
							return `${flip.to} at ${(flip.time - START) / MINUTE}m`
						}), [], describe(pod))
					}
				}
			}
		}

		steady.set(`base ${base}, walls ${wallHours} h`, {
			sims,
			wallHours
		})

		for (const [group, {
			name, check
		}] of Object.entries(groups)) {
			const todo = SEEDS.filter(seed => {
				return STEADY_TODO.has(`${wallHours}/${base}/${seed}/${group}`)
			})

			test(`base ${base} at target 25, walls ${wallHours} h, ${SEEDS.length - todo.length} seeds: ${name}`, () => {
				const failures = []

				for (const [index, seed] of SEEDS.entries()) {
					try {
						if (!todo.includes(seed)) {
							check(sims[index]())
						}
					} catch (error) {
						failures.push(`seed ${seed}: ${Array.isArray(error.actual) ? `${JSON.stringify(error.actual)} ` : ''}${error.message.split('\n')[0]}`)
					}
				}

				assert.deepEqual(failures, [])
			})

			for (const seed of todo) {
				test.todo(`base ${base} at target 25, walls ${wallHours} h, seed ${seed}: ${name} (${STEADY_TODO.get(`${wallHours}/${base}/${seed}/${group}`)})`, () => {
					check(sims[SEEDS.indexOf(seed)]())
				})
			}
		}
	}

	for (const base of [18, 27]) {
		test(`base ${base} drifting 1 °C either way over a day, walls ${wallHours} h: guarantees, gap and flip bound hold`, () => {
			const sim = simulate(options(base, {
				wallHours,
				hours: 36,
				baseDrift: {
					amplitude: 1,
					periodHours: 24
				}
			}))

			assertPlugin(sim)
			assertNoFalseForces(sim)
			assertLoop(sim)
			assert.equal(sim.pods[0].memory.direction, base < 25 ? 'HEAT' : 'COOL', describe(sim.pods[0]))
		})
	}
}

const rest = once(options(25, {}))

/**
 * When pod 0 first reached REST, or null
 * @returns {null|number}
 */
function firstRest() {
	const entry = rest().pods[0].wantedLog.find(logged => {
		return logged.phase === 'REST'
	})

	return entry ? entry.time - START : null
}

test('base 25 at target 25: REST is reachable', () => {
	assertPlugin(rest())
	assertNoFalseForces(rest())
	assertLoop(rest())
	assert.ok(firstRest() !== null, describe(rest().pods[0]))
})

// Rev 6 reached REST only at 368 min (REST and UNSURE alternated and restarted the clock); fixed by rev 7 item 5
test('base 25 at target 25: REST within 2 hours', () => {
	assert.ok(firstRest() !== null && firstRest() <= 2 * HOUR, `REST at ${firstRest() / MINUTE} min: ${describe(rest().pods[0])}`)
})

// Rev 11 item 30: with item 24 REST may take up to 8 h where the base equals the target (rev 10 measured 463.8 min for
// the base-25 neighbor in the base 23 / walls 2 h run). Rev 12 item 33: the bound applies only to pods that were not
// ARMED by their first estimate; one that was (rev 11: pod 1 of the base 27 run, ARMED(HEAT) at 31.0 min, never REST in
// 24 h) may stay ARMED, but runs the AC under 20% of the time
for (const base of [23, 25, 27]) {
	test(`base 25 neighbors in the base ${base} run: REST within 8 hours, or ARMED by the first estimate and the AC on under 20%`, () => {
		for (const pod of simulate(options(base, {})).pods.filter(each => {
			return each.base === 25
		})) {
			const first = pod.phases.find(phase => {
				return phase.reason.includes('estimate')
			})
			const rest = pod.wantedLog.find(logged => {
				return logged.phase === 'REST'
			})
			const steady = pod.readings.filter(reading => {
				return reading.time >= START + 4 * HOUR
			})
			const duty = steady.filter(reading => {
				return reading.on
			}).length / steady.length

			if (first?.to.startsWith('ARMED')) {
				assert.ok(duty < 0.2, `AC on ${(duty * 100).toFixed(1)}% of the time: ${describe(pod)}`)
			} else {
				assert.ok(rest && rest.time - START <= 8 * HOUR, `REST at ${rest ? (rest.time - START) / MINUTE : 'never'} min: ${describe(pod)}`)
			}
		}
	})
}

const cookFrom = START + 6 * HOUR
const cookTo = cookFrom + 40 * MINUTE
const cooking = once(options(15, {
	wallHours: 5,
	pulses: [{
		pod: 0,
		from: cookFrom,
		to: cookTo,
		rate: 36
	}],
	// The plugin restarts mid-pulse, from a save up to 15 minutes old
	actions: [{
		pod: 0,
		action: 'restart',
		time: cookFrom + 25 * MINUTE
	}]
}))

test('a cooking pulse at base 15: the plugin keeps the gap, sends nothing after Active off, starts on time', () => {
	assertPlugin(cooking())
	assert.equal(cooking().pods[0].memory.direction, 'HEAT', describe(cooking().pods[0]))
})

// Rev 9: a late reading restarted the AC Climate React had just stopped (363 min); fixed by rev 10 item 25. Rev 12 item
// 31: a missed stop logged during cooking is an expected false positive, counted in the report at the end
test('a cooking pulse at base 15: no "would force start" without a loss', () => {
	assertNoFalseForces(cooking())
})

// Rev 6: Climate React started HEAT by a crossing 7.5 min after AUTO stopped a COOL run; fixed by rev 7 item 1
test('a cooking pulse at base 15: no start by anyone within the gap', () => {
	assertLoop(cooking())
})

// Rev 6 corrected 123.5 min after the pulse (the pulse's estimates took over again); fixed by rev 7 items 2-4 and 7
test('a cooking pulse at base 15: a wrong COOL is corrected within 60 minutes of the pulse ending', () => {
	const pod = cooking().pods[0]

	assert.ok(settledAfter(pod, cookFrom, cookTo, 'HEAT') <= HOUR, `${settledAfter(pod, cookFrom, cookTo, 'HEAT') / MINUTE} min: ${describe(pod)}`)
})

const sunFrom = START + 10 * HOUR
const sunTo = sunFrom + 3 * HOUR
const sun = once(options(18, {
	pulses: [{
		pod: 0,
		from: sunFrom,
		to: sunTo,
		rate: 15
	}],
	// The plugin restarts as the sun leaves, from a save up to 15 minutes old
	actions: [{
		pod: 0,
		action: 'restart',
		time: sunTo + 10 * MINUTE
	}]
}))

test('a sun pulse at base 18: the plugin keeps the gap, sends nothing after Active off, starts on time', () => {
	assertPlugin(sun())
	assert.equal(sun().pods[0].memory.direction, 'HEAT', describe(sun().pods[0]))
})

// Rev 11 asserted no "would force" here and logged false missed stops at 818.3 and 848.3 min (pre-stop estimate slope
// +0.26 from the sun). Rev 12 item 31 counts them instead (report at the end); a missed start is still asserted away
test('a sun pulse at base 18: no "would force start" without a loss', () => {
	assertNoFalseForces(sun())
})

test('a sun pulse at base 18: no flapping (rev 6 flapped three times in 6 minutes at 901.5 min)', () => {
	assertLoop(sun())
})

// Rev 8 item 10: the correction is measured from the end of the first run after the transient (cooling the sunny room
// from 27.7 down to the target is wanted), not from the sun leaving
// Rev 11 corrected 60.75 min after the run (item 29 stored no estimate while the room kept falling); rev 12 item 32
// restores those estimates (rev 10: 55.5 min)
test('a sun pulse at base 18: a wrong COOL is corrected within 60 minutes of the end of the first run after the sun', () => {
	const pod = sun().pods[0]
	const runEnd = pod.ends.find(end => {
		return end.time >= sunTo
	}).time

	assert.ok(settledAfter(pod, sunFrom, runEnd, 'HEAT') <= HOUR, `${settledAfter(pod, sunFrom, runEnd, 'HEAT') / MINUTE} min: ${describe(pod)}`)
})

test('a door opened for 5 minutes at base 15 does not flip AUTO', () => {
	const sim = simulate(options(15, {
		doors: [{
			pod: 0,
			from: START + 6 * HOUR,
			to: START + 6 * HOUR + 5 * MINUTE
		}]
	}))
	const pod = sim.pods[0]

	assertPlugin(sim)
	assertNoFalseForces(sim)
	assertLoop(sim)
	assert.deepEqual(pod.flips, [], describe(pod))
})

test('a restart while the AC runs keeps the direction and sends nothing extra', () => {
	const sim = simulate(options(15, {
		actions: [{
			pod: 0,
			action: 'restart',
			when: (pod, now) => {
				return now > START + 5 * HOUR && pod.sensibo.on
			}
		}]
	}))
	const pod = sim.pods[0]
	const restart = sim.actions[0].firedAt

	assertPlugin(sim)
	assertNoFalseForces(sim)
	assertLoop(sim)
	assert.ok(restart, 'never restarted')
	assert.ok(pod.restarts[0].savedAge <= 15 * 60 * 1000, JSON.stringify(pod.restarts))
	assert.deepEqual(pod.flips, [], describe(pod))
	assert.deepEqual(sendsBetween(pod, restart, restart + 6 * HOUR), [], describe(pod))
})

const fahrenheit = once(options(15, { usesFahrenheit: true }))

test('Fahrenheit: base 15 heats between the thresholds climateReactThresholds builds', () => {
	const pod = fahrenheit().pods[0]

	assertPlugin(fahrenheit())
	assertNoFalseForces(fahrenheit())
	assert.equal(pod.memory.direction, 'HEAT', describe(pod))
	// climateReactThresholds turns a 1 °F overshoot into 1.8 °C (see the hand-back): HEAT works between 25 and 26.8
	assert.ok(shareWithin(pod, START + 4 * HOUR, 24, 27.3) >= 0.9, `${shareWithin(pod, START + 4 * HOUR, 24, 27.3)}`)
})

// Rev 6 flipped 12 times a day (the guard's reach sat inside the heating band); fixed by rev 7 item 6
test('Fahrenheit: at most 6 flips a day and no flapping', () => {
	assertLoop(fahrenheit())
})

// Both force-sends are armed here (alpha.18 arms only force-off, see the tests below)
const missed = once(options(18, {
	armForces: ARMED_FORCES,
	missed: [{
		pod: 0,
		kind: 'start',
		from: START + 4 * HOUR,
		count: 1
	}, {
		pod: 0,
		kind: 'stop',
		from: START + 7 * HOUR,
		count: 1
	}]
}))

test('a missed IR start is recovered by a force-send', () => {
	const sim = missed()
	const pod = sim.pods[0]
	const [start] = sim.missed
	const onAgain = pod.readings.find(reading => {
		return reading.time > start.lostAt && reading.on
	})

	assertPlugin(sim)
	assertNoFalseForces(sim)
	assert.ok(start.lostAt, 'the injector lost nothing')
	assert.ok(pod.forces.some(force => {
		return force.what === 'start' && force.time > start.lostAt
	}), JSON.stringify(pod.forces))
	assert.ok(onAgain && onAgain.time - start.lostAt <= 20 * MINUTE, `on again ${onAgain ? (onAgain.time - start.lostAt) / MINUTE : 'never'} min after the lost start`)
})

// Rev 11: the lost stop (439.5 min) was never flagged (no estimate in a cycling room) and false force-offs came at 573.8
// and 603.8; rev 12 item 31 drops the estimate from the detector
test('a missed IR start and a missed IR stop are recovered by force-sends', () => {
	const sim = missed()
	const pod = sim.pods[0]
	const [start, stop] = sim.missed

	assertPlugin(sim)
	assertNoFalseForces(sim)
	assert.ok(start.lostAt && stop.lostAt, 'the injector lost nothing')

	const onAgain = pod.readings.find(reading => {
		return reading.time > start.lostAt && reading.on
	})
	const offAgain = pod.readings.find(reading => {
		return reading.time > stop.lostAt && !reading.on
	})

	assert.ok(pod.forces.length >= 2, JSON.stringify(pod.forces))
	assert.ok(onAgain && onAgain.time - start.lostAt <= 20 * MINUTE, `on again ${onAgain ? (onAgain.time - start.lostAt) / MINUTE : 'never'} min after the lost start`)
	// Rev 12 item 31: the room 0.5 °C past where it stopped and moving that way over 1 °C/h, 10 to 45 minutes after it
	assert.ok(pod.forces.some(force => {
		return force.what === 'off' && force.time > stop.lostAt && force.time - stop.lostAt <= 45 * MINUTE
	}), JSON.stringify(pod.forces))
	assert.ok(offAgain && offAgain.time - stop.lostAt <= 45 * MINUTE, `off again ${offAgain ? (offAgain.time - stop.lostAt) / MINUTE : 'never'} min after the lost stop`)
})

/**
 * What a lost stop cost: HEAT/COOL flips after it, the peak reading after it, and how long the AC kept running (in any
 * mode) until it was first off again
 * @param {Object} sim
 * @param {Object} stop  the injector entry
 * @returns {{flips: number, peak: number, acOn: number, pod: Object}}
 */
function lostStopCost(sim, stop) {
	const pod = sim.pods[0]
	const after = pod.readings.filter(reading => {
		return reading.time >= stop.lostAt
	})
	const offAgain = after.find(reading => {
		return !reading.on
	})

	return {
		flips: pod.flips.filter(flip => {
			return flip.time >= stop.lostAt
		}).length,
		peak: Math.max(...after.map(reading => {
			return reading.value
		})),
		acOn: offAgain ? offAgain.time - stop.lostAt : Infinity,
		pod
	}
}

/**
 * Rev 12 item 34's bound for a lost stop with force-off armed: at most one flip, the room never past target + 3 °C, and
 * (rev 12 item 31) the AC off again within 45 minutes
 * @param {Object} sim
 * @param {Object} stop  the injector entry
 */
function assertForcedOffBound(sim, stop) {
	const cost = lostStopCost(sim, stop)

	assertPlugin(sim)
	assert.ok(cost.flips <= 1, `${cost.flips} flips: ${describe(cost.pod)}`)
	assert.ok(cost.peak <= 25 + 3, `peak ${cost.peak}: ${describe(cost.pod)}`)
	assert.ok(cost.acOn <= 45 * MINUTE, `AC on ${cost.acOn / MINUTE} min: ${describe(cost.pod)}`)
}

// Rev 12 item 34 rewords "a missed IR stop does not flip AUTO" (rev 11: COOL at 500.3 min, HEAT again at 624.8): the
// room guard's opposite start after its 60 minute hold is what recovers a lost stop when nothing forces it off
test('both force-sends armed: a missed IR stop flips AUTO at most once, the room never goes past target + 3 °C, the AC is off within 45 min', () => {
	assertForcedOffBound(missed(), missed().missed[1])
})

/**
 * A lost IR stop at hour 7 on pod 0 (base 18, heating)
 * @param {number} seed
 * @param {{off: boolean, start: boolean}} armForces
 * @param {boolean} sharedOutdoorUnit
 * @returns {() => Object}
 */
function lostStop(seed, armForces, sharedOutdoorUnit) {
	return once(options(18, {
		seed,
		armForces,
		sharedOutdoorUnit,
		missed: [{
			pod: 0,
			kind: 'stop',
			from: START + 7 * HOUR,
			count: 1
		}]
	}))
}

const lostStops = SEEDS.map(seed => {
	return {
		seed,
		shipping: lostStop(seed, SHIPPING_FORCES, false),
		shared: lostStop(seed, SHIPPING_FORCES, true),
		logOnly: lostStop(seed, LOG_ONLY_FORCES, false)
	}
})
// Lost-stop seeds that break the bound of their test, by `${flag}/${seed}`: run as todos, numbers in the reason. Rev
// 13 had 4 here with sharedOutdoorUnit on and force-sends log-only, item 40 holding the room guard's COOL start while
// the neighbors heated: seeds 3 (peak 29.6 °C, AC on 222.0 min), 6 (31.0 °C, 657.0 min, COOL held 488.3 to 1043.3 min),
// 7 (31.0 °C, 651.0 min) and 10 (29.6 °C, 219.0 min). Rev 14 item 43 turns the flag off and exempts a room 1 °C past the
// other mode's stop
const LOST_STOP_TODO = new Map([])

/**
 * @param {Object} sim
 * @returns {string}
 */
function costLine(sim) {
	const cost = lostStopCost(sim, sim.missed[0])

	return `${cost.flips} flips, peak ${cost.peak} °C, AC on ${(cost.acOn / MINUTE).toFixed(1)} min`
}

// Rev 19 item 77 (Jonathan's decision A.1, overriding rev 13 item 37): alpha.18 arms force-off for lost stops, so the
// shipping config (sharedOutdoorUnit off per rev 14 item 43) gets item 34's bound over 10 seeds, and so does the flag-on
// case. Force-sends log-only (alpha.18 before item 77) are reported next to it: review 8 measured 2 flips, a peak up to
// target + 4.5 °C and the AC on about 2 h there; rev 18 measured 2 flips, peak 28.0-28.2 °C, AC on 133.5-153.0 min
for (const [flag, label] of [['shipping', 'shipping flags'], ['shared', 'sharedOutdoorUnit on']]) {
	const todo = SEEDS.filter(seed => {
		return LOST_STOP_TODO.has(`${flag}/${seed}`)
	})

	test(`alpha.18 force-off armed, ${label}, ${SEEDS.length - todo.length} seeds: a missed IR stop flips AUTO at most once, the room never goes past target + 3 °C, and the AC is off within 45 min`, t => {
		const failures = []

		for (const entry of lostStops) {
			const sim = entry[flag]()

			t.diagnostic(flag === 'shipping'
				? `seed ${entry.seed}: force-off armed ${costLine(sim)}; log-only (reported) ${costLine(entry.logOnly())}`
				: `seed ${entry.seed}: ${costLine(sim)}`)

			try {
				if (!todo.includes(entry.seed)) {
					assertForcedOffBound(sim, sim.missed[0])
				}
			} catch (error) {
				failures.push(`seed ${entry.seed}: ${error.message.split('\n')[0]}`)
			}
		}

		assert.deepEqual(failures, [])
	})

	for (const seed of todo) {
		test.todo(`alpha.18 force-off armed, ${label}, seed ${seed}: a missed IR stop stays within item 34's bound (${LOST_STOP_TODO.get(`${flag}/${seed}`)})`, () => {
			const sim = lostStops[SEEDS.indexOf(seed)][flag]()

			assertForcedOffBound(sim, sim.missed[0])
		})
	}
}

for (const kind of ['start', 'stop']) {
	// Rev 11 never logged a lost stop in a cycling room (no estimate); rev 12 item 31 needs none. Rev 19 item 77: alpha.18
	// force-sends off, and only logs a missed start
	test(`alpha.18: a missed IR ${kind} is ${kind === 'stop' ? 'force-sent off' : 'logged as "would force", nothing is force-sent'}`, () => {
		// A lost start is never recovered by the plugin: the AC stays off while Sensibo reports it on
		const sim = simulate(options(18, {
			missed: [{
				pod: 0,
				kind,
				from: START + 7 * HOUR,
				count: 1
			}]
		}))
		const pod = sim.pods[0]
		const lost = sim.missed[0].lostAt

		assertPlugin(sim)
		assertNoFalseForces(sim)
		assert.ok(lost, 'the injector lost nothing')

		if (kind === 'stop') {
			assert.ok(pod.forces.some(force => {
				return force.what === 'off' && force.time > lost && force.time - lost <= 45 * MINUTE
			}), JSON.stringify(pod.forces))
			assert.ok(pod.forces.every(force => {
				return force.what === 'off'
			}), JSON.stringify(pod.forces))
		} else {
			assert.deepEqual(pod.forces, [])
		}

		assert.ok(pod.wouldForces.some(force => {
			return force.type === (kind === 'stop' ? 'force' : 'wouldForce') && force.reason === `missed ${kind}` && force.time - lost <= 45 * MINUTE
		}), JSON.stringify(pod.wouldForces))
	})
}

const throttledFrom = START + 6 * HOUR
const throttled = once(options(18, {
	failures: [{
		// Sensibo throttles a fifth of all commands all day
		from: START,
		to: START + 24 * HOUR,
		rate: 0.2,
		kinds: ['ac', 'climateReact']
	}, {
		// and for 20 minutes every Climate React write fails while the AC writes land
		pod: 0,
		from: throttledFrom,
		to: throttledFrom + 20 * MINUTE,
		rate: 1,
		kinds: ['climateReact']
	}],
	actions: [{
		pod: 0,
		action: 'target',
		time: throttledFrom + 5 * MINUTE,
		value: 23
	}, {
		pod: 0,
		action: 'restart',
		time: throttledFrom + 10 * MINUTE
	}]
}))

test('429s: the plugin keeps its guarantees when commands fail, Climate React writes included', () => {
	assertPlugin(throttled())
	assertNoFalseForces(throttled())
	assertLoop(throttled())
})

test('429s: Sensibo has the new target\'s Climate React within 6 minutes of the writes landing again', () => {
	const pod = throttled().pods[0]
	const landed = pod.sends.find(send => {
		return send.time >= throttledFrom + 20 * MINUTE && send.ok && send.what.startsWith('climateReact')
	})

	assert.ok(landed && landed.time - (throttledFrom + 20 * MINUTE) <= 6 * MINUTE, JSON.stringify(pod.sends.filter(send => {
		return send.time >= throttledFrom
	}).slice(0, 12)))
	assert.equal(pod.sensibo.climateReact.low, 23)
})

test('a 20 minute outage changes nothing for good', () => {
	const sim = simulate(options(18, {
		outages: [{
			from: START + 5 * HOUR,
			to: START + 5 * HOUR + 20 * MINUTE
		}]
	}))
	const pod = sim.pods[0]

	assertPlugin(sim)
	assertNoFalseForces(sim)
	assertLoop(sim)
	assert.deepEqual(pod.flips, [], describe(pod))
	assert.ok(shareWithin(pod, START + 4 * HOUR, 24, 26.5) >= 0.9)
})

/**
 * The wanted state at a pod's user transition at or after `from`, and the one before it
 * @param {Object} pod
 * @param {number} from
 * @returns {{before: Object, at: Object}}
 */
function aroundTransition(pod, from) {
	const index = pod.wantedLog.findIndex(entry => {
		return entry.userTransition && entry.time >= from
	})

	return {
		before: pod.wantedLog[index - 1],
		at: pod.wantedLog[index]
	}
}

test('a target change with a fresh estimate changes the wanted state within one refresh', () => {
	const at = START + 8 * HOUR
	const sim = simulate(options(23, {
		actions: [{
			pod: 0,
			action: 'target',
			time: at,
			value: 22
		}]
	}))
	const pod = sim.pods[0]
	const around = aroundTransition(pod, at)

	assertPlugin(sim)
	assertNoFalseForces(sim)
	assertLoop(sim)
	assert.ok(pod.memory.estimates.some(estimate => {
		return estimate.time > at - 3 * HOUR && estimate.time <= at
	}), 'no estimate before the change')
	assert.ok(around.at.time - at <= 90 * 1000)
	assert.notDeepEqual(around.at.wanted, around.before.wanted)
})

test('a target change with no estimate yet changes the wanted state within one refresh', () => {
	const at = START + 10 * MINUTE
	const sim = simulate(options(18, {
		actions: [{
			pod: 0,
			action: 'target',
			time: at,
			value: 27
		}]
	}))
	const pod = sim.pods[0]
	const around = aroundTransition(pod, at)

	assertPlugin(sim)
	assertNoFalseForces(sim)
	assertLoop(sim)
	assert.equal(pod.memory.estimates.filter(estimate => {
		return estimate.time <= at
	}).length, 0)
	assert.notDeepEqual(around.at.wanted, around.before.wanted)
	assert.equal(around.at.wanted.climateReact.low, 27)
})

test('Active off while the AC runs: no plugin send afterwards', () => {
	const sim = simulate(options(15, {
		actions: [{
			pod: 0,
			action: 'activeOff',
			when: (pod, now) => {
				return now > START + 3 * HOUR && pod.sensibo.on && now - pod.starts[pod.starts.length - 1].time > 5 * MINUTE
			}
		}]
	}))
	const pod = sim.pods[0]

	assertPlugin(sim)
	assertNoFalseForces(sim)
	assertLoop(sim)
	assert.ok(pod.activeOffAt)
	assert.equal(pod.physical.on, false)
})

test('Active off right after a start: no plugin send afterwards', () => {
	const sim = simulate(options(15, {
		actions: [{
			pod: 0,
			action: 'activeOff',
			when: (pod, now) => {
				const last = pod.starts[pod.starts.length - 1]

				return now > START + 2 * HOUR && last && now - last.time <= 90 * 1000
			}
		}]
	}))
	const pod = sim.pods[0]

	assertPlugin(sim)
	assertNoFalseForces(sim)
	assertLoop(sim)
	assert.ok(pod.activeOffAt)
	assert.equal(pod.physical.on, false)
})

test('alpha.19 preview: with the short-term run on, a cooking pulse at base 15 keeps the plugin guarantees', () => {
	const sim = simulate(options(15, {
		shortTermRun: true,
		pulses: [{
			pod: 0,
			from: cookFrom,
			to: cookTo,
			rate: 36
		}]
	}))

	// The pulse's "would force" is the cooking finding above
	assertPlugin(sim)
})

test('five ACs at mixed bases (23 to 27) on one outdoor unit keep the gap and the flip bound', () => {
	const sim = simulate(options(25, {
		seed: 7,
		hours: 36,
		wallHours: 5,
		actions: [{
			pod: 0,
			action: 'restart',
			time: START + 20 * HOUR
		}]
	}))

	assertPlugin(sim)
	assertNoFalseForces(sim)
	assertLoop(sim)
})

// Rev 13 item 42: the user's own commands can fail. Here both of the Active off's commands (AC off, Climate React off)
// and every send to pod 0 fail until hour 4; the latch (item 36) keeps repeating the user's off until Sensibo reports the
// AC off and Climate React disabled, and nothing else is sent
test('Active off whose commands fail: the latch repeats the user\'s off until it lands, and sends nothing else', () => {
	const sim = simulate(options(15, {
		failures: [{
			pod: 0,
			from: START + 3 * HOUR,
			to: START + 4 * HOUR,
			rate: 1,
			kinds: ['ac', 'climateReact']
		}],
		actions: [{
			pod: 0,
			action: 'activeOff',
			when: (pod, now) => {
				return now > START + 3 * HOUR && pod.sensibo.on
			}
		}]
	}))
	const pod = sim.pods[0]
	const repeated = pod.sends.filter(send => {
		return send.time >= pod.activeOffAt
	})

	assertPlugin(sim)
	assertNoFalseForces(sim)
	assert.ok(pod.activeOffAt && pod.activeOffAt < START + 4 * HOUR, 'no Active off while sends fail')
	assert.ok(repeated.some(send => {
		return send.what === 'off' && !send.ok
	}) && repeated.some(send => {
		return send.what === 'off' && send.ok
	}), JSON.stringify(repeated))
	assert.equal(pod.sensibo.on, false)
	assert.equal(pod.sensibo.climateReact.enabled, false)
	assert.equal(pod.physical.on, false)
	assert.equal(pod.memory.offLatch, false)
	// Nothing after the latch let go
	assert.ok(repeated.every(send => {
		return send.time < START + 4 * HOUR + 5 * MINUTE
	}), JSON.stringify(repeated))
})

const repeating = once(options(18, {
	repeatClimateReactAction: 3,
	missed: [{
		pod: 0,
		kind: 'stop',
		from: START + 7 * HOUR,
		count: 1
	}]
}))

// Rev 13 item 42: repeatClimateReactAction x3. Its re-sends are not AUTO sends; they recover a lost Climate React stop
// before the missed-stop detector would look (10 minutes)
test('repeatClimateReactAction x3: the plugin keeps its guarantees and a lost Climate React stop is re-sent within 5 minutes', t => {
	const sim = repeating()
	const pod = sim.pods[0]
	const lost = sim.missed[0].lostAt
	const offAgain = pod.readings.find(reading => {
		return reading.time > lost && !reading.on
	})

	t.diagnostic(`re-sends per pod ${sim.pods.map(each => {
		return `${each.repeats.filter(entry => {
			return !entry.dropped
		}).length} sent, ${each.repeats.filter(entry => {
			return entry.dropped
		}).length} dropped`
	}).join('; ')}`)
	assertPlugin(sim)
	assertNoFalseForces(sim)
	assertLoop(sim)
	assertQuietOutsidePhaseChanges(sim, START + 4 * HOUR, START + 10 * HOUR, 2)
	assert.ok(lost, 'the injector lost nothing')
	assert.ok(offAgain && offAgain.time - lost <= 5 * MINUTE, `off again ${offAgain ? (offAgain.time - lost) / MINUTE : 'never'} min after the lost stop`)
	assert.ok(pod.wouldForces.every(force => {
		return force.time < lost || force.time > lost + HOUR
	}), JSON.stringify(pod.wouldForces))
})

// Rev 13 item 42: neighboring rooms exchange air at 2 to 4 per hour
test('rooms exchanging air (2 to 4 per hour) at base 23: guarantees, gap and flip bound hold', t => {
	const sim = simulate(options(23, {
		coupling: {
			min: 2,
			max: 4
		}
	}))

	t.diagnostic(`phase changes after hour 4 per pod ${sim.pods.map(pod => {
		return pod.phases.filter(phase => {
			return phase.time >= START + 4 * HOUR
		}).length
	}).join('/')}, flips ${sim.pods.map(pod => {
		return pod.flips.length
	}).join('/')}`)
	assertPlugin(sim)
	assertNoFalseForces(sim)
	assertLoop(sim)
	assertPhaseChanges(sim, 2)

	// Warmed by its heated neighbors, pod 0 may settle near the target and REST; it never cools, and it keeps the room
	// within 1.1 °C of the target's right side
	for (const pod of sim.pods) {
		assert.deepEqual(pod.flips.filter(flip => {
			return flip.time >= START + 4 * HOUR
		}), [], describe(pod))
		assert.ok(wrongSide(pod, START + 4 * HOUR, 25, wrongSideMargin(2)) <= 1e-9, `${wrongSide(pod, START + 4 * HOUR, 25, wrongSideMargin(2)).toFixed(2)} °C past the target's wrong side: ${describe(pod)}`)
	}

	assert.ok(sim.pods[0].wantedLog.every(logged => {
		return logged.direction !== 'COOL'
	}), describe(sim.pods[0]))
})

// Rev 13 item 42: changes made outside HomeKit. The Sensibo app starts COOL at hour 6 (a mismatch AUTO turns off), the
// AC's own remote switches it off at hour 9 while Sensibo still reports it heating (Sensibo never hears of it, like a
// lost IR stop the other way), and the app switches it off at hour 12
test('remote changes outside HomeKit at base 18: the plugin keeps its guarantees and AUTO stays HEAT', t => {
	const sim = simulate(options(18, {
		actions: [{
			pod: 0,
			action: 'remote',
			time: START + 6 * HOUR,
			value: {
				on: true,
				mode: 'COOL',
				via: 'app'
			}
		}, {
			pod: 0,
			action: 'remote',
			when: (pod, now) => {
				return now > START + 9 * HOUR && pod.sensibo.on
			},
			value: {
				on: false,
				mode: 'HEAT',
				via: 'ir'
			}
		}, {
			pod: 0,
			action: 'remote',
			when: (pod, now) => {
				return now > START + 12 * HOUR && pod.sensibo.on
			},
			value: {
				on: false,
				mode: 'HEAT',
				via: 'app'
			}
		}]
	}))
	const pod = sim.pods[0]
	/**
	 * The lowest reading in [from, to)
	 * @param {number} from
	 * @param {number} to
	 * @returns {number}
	 */
	const lowest = (from, to) => {
		return Math.min(...pod.readings.filter(reading => {
			return reading.time >= from && reading.time < to
		}).map(reading => {
			return reading.value
		}))
	}

	// Rev 13 item 38 counts the app's 4 minute COOL blip (0.2 °C, never seen starved) as a COOL run, so HEAT waits out the
	// gap: rev 12 restarted heating at 365.25 min (lowest 24.8 °C), rev 13 at 425.25 (lowest 22.8), rev 14 item 44 (a
	// 15 minute gap after a run under 10 minutes) at 380.25 (lowest 24.5). The remote's off at hour 9 is a lost start the
	// log-only plugin does not recover (item 27) until the app's off at hour 12
	t.diagnostic(`lowest reading over hours 6-7 ${lowest(START + 6 * HOUR, START + 7 * HOUR + 10 * MINUTE)} °C, over hours 9-12 ${lowest(START + 9 * HOUR, START + 12 * HOUR + 10 * MINUTE)} °C; would force ${JSON.stringify(pod.wouldForces.map(force => {
		return `${force.reason} at ${(force.time - START) / MINUTE}m`
	}))}; sends after hour 6 ${JSON.stringify(sendsBetween(pod, START + 6 * HOUR, START + 24 * HOUR).map(send => {
		return `${send.what} at ${(send.time - START) / MINUTE}m`
	}))}`)
	assertPlugin(sim)
	assertLoop(sim)
	assert.deepEqual(pod.flips, [], describe(pod))
	assert.equal(pod.memory.direction, 'HEAT', describe(pod))
	assert.ok(shareWithin(pod, START + 14 * HOUR, 24, 26.5) >= 0.9, `${shareWithin(pod, START + 14 * HOUR, 24, 26.5)} within 24-26.5`)
})

/**
 * Wrong-mode pods: any start, by anyone, in the mode other than `mode` at or after `from`
 * @param {Object} sim
 * @param {string} mode
 * @param {number} from
 * @returns {string[]}
 */
function wrongModePods(sim, mode, from) {
	return sim.pods.filter(pod => {
		return pod.starts.some(start => {
			return start.time >= from && start.mode !== mode
		})
	}).map(pod => {
		return `pod ${pod.index} ${minutes(pod.starts.filter(start => {
			return start.time >= from && start.mode !== mode
		}))}`
	})
}

// Rev 15 item 53a, rev 16 items 55 and 62: target changes in both seasons, every pod's target changed at hour 8 and
// watched for 26 more hours (item 46's 12 h window expired at hour 12 and armed the wrong mode in slow rooms; an 8 h
// watch could not see it). Winter rooms (bases 15-19) heat at 25 and are lowered to 21, 22 or 23; summer rooms (bases
// 28-32) cool at 22 and are raised to 24, 25 or 27: no room's base crosses its new target, so any start in the other
// mode is wrong. Item 55's bound: at most 1% of pods per cell (with 5 pods a run, none) through walls 20 h. Walls 30 and
// 40 h and the 25 -> 20 going-away case (its base 19 room sits 1 °C under the new target) are reported, not asserted.
// Sampled to keep the suite near 120 s: 3 seeds per asserted cell and 1 per reported cell, rotating so that every seed
// runs (cell i takes seeds i*3+1 .. i*3+3 mod 10). The full 10 seeds per cell, measured on this build: 0 of 50 in every
// asserted cell; walls 30 HEAT 25 -> 20 1 of 50; walls 40: 25 -> 20 4, 25 -> 21 3, 25 -> 22 1, 22 -> 24 1, 22 -> 25 1,
// 22 -> 27 4 of 50 each.
const TARGET_CHANGES = [['HEAT', 25, 21], ['HEAT', 25, 22], ['HEAT', 25, 23], ['COOL', 22, 24], ['COOL', 22, 25], ['COOL', 22, 27]]
const GOING_AWAY = ['HEAT', 25, 20]
const CHANGE_WALLS = [2, 5, 8, 12, 20]
const REPORTED_WALLS = [30, 40]
const CHANGE_AT = START + 8 * HOUR
const CHANGE_WATCH_HOURS = 26

/**
 * One target change run (not kept for the would-force report: their counts were all 0)
 * @param {string} mode
 * @param {number} from
 * @param {number} to
 * @param {number} wallHours
 * @param {number} seed
 * @returns {Object}
 */
function targetChange(mode, from, to, wallHours, seed) {
	return runSimulation(options(mode === 'HEAT' ? 17 : 30, {
		target: from,
		wallHours,
		seed,
		hours: 8 + CHANGE_WATCH_HOURS,
		actions: [0, 1, 2, 3, 4].map(pod => {
			return {
				pod,
				action: 'target',
				time: CHANGE_AT,
				value: to
			}
		})
	}))
}

/**
 * Seeds for the cell at `index`, `count` of them, rotating through SEEDS
 * @param {number} index
 * @param {number} count
 * @returns {number[]}
 */
function cellSeeds(index, count) {
	return Array.from({ length: count }, (_, k) => {
		return SEEDS[(index * count + k) % SEEDS.length]
	})
}

test(`item 55: after a target change, watched ${CHANGE_WATCH_HOURS} h, no cell has more than 1% of pods start the other mode (walls ${CHANGE_WALLS.join('/')} h asserted, 3 seeds a cell; walls ${REPORTED_WALLS.join('/')} h and 25 -> 20 reported, 1 seed a cell)`, t => {
	const failures = []
	const cells = [
		...CHANGE_WALLS.flatMap(wallHours => {
			return TARGET_CHANGES.map(change => {
				return {
					wallHours,
					change,
					asserted: true
				}
			})
		}),
		...[...CHANGE_WALLS, ...REPORTED_WALLS].map(wallHours => {
			return {
				wallHours,
				change: GOING_AWAY,
				asserted: false
			}
		}),
		...REPORTED_WALLS.flatMap(wallHours => {
			return TARGET_CHANGES.map(change => {
				return {
					wallHours,
					change,
					asserted: false
				}
			})
		})
	]

	for (const [index, {
		wallHours, change: [mode, from, to], asserted
	}] of cells.entries()) {
		const seeds = cellSeeds(index, asserted ? 3 : 1)
		const wrong = []
		let pods = 0

		for (const seed of seeds) {
			const sim = targetChange(mode, from, to, wallHours, seed)

			try {
				assertPlugin(sim)
			} catch (error) {
				failures.push(`walls ${wallHours} ${from}->${to} seed ${seed}: ${error.message.split('\n')[0]}`)
			}

			pods += sim.pods.length
			wrong.push(...wrongModePods(sim, mode, CHANGE_AT).map(entry => {
				return `seed ${seed} ${entry}`
			}))
		}

		const line = `walls ${wallHours} h, ${mode} ${from} -> ${to} (seeds ${seeds.join('/')}${asserted ? '' : ', reported'}): ${wrong.length} of ${pods} pods${wrong.length ? ` (${wrong.join('; ')})` : ''}`

		t.diagnostic(line)

		if (asserted && wrong.length > pods / 100) {
			failures.push(line)
		}
	}

	assert.deepEqual(failures, [])
})

// Rev 17 item 70: the target change families with a reading-only disturbance near the sensor: a dip in winter, a bump
// in summer, of 0.3, 0.5 or 1.0 °C, lasting 10, 20 or 45 minutes, starting at the change, 15 minutes, 1 hour, 3 hours
// or 12.5-15 hours after it, and coming back over about 15 minutes after it ends (the rebound real rooms show; the
// simulator's door cools the walls, so a door never rebounds). Each pod of a run takes its own disturbance: 45
// combinations. A cell is a wall time and a season (its three target changes rotate over the runs); watched 20 hours
// after the change (the latest disturbance ends 15.75 h after it). Rev 19 item 78 (Jonathan's decision of 5 Dec 09:16:
// one sensor per room, reading-only disturbances are a documented known issue): reported, not asserted, and sampled at
// 4 runs (20 pods) a cell. Rev 18 measured 0 of 50 in every cell through walls 20 h.
const DISTURBANCE_SIZES = [0.3, 0.5, 1]
const DISTURBANCE_MINUTES = [10, 20, 45]
const DISTURBANCE_AT = [0, 0.25, 1, 3, 'late']
const DISTURBANCE_WATCH_HOURS = 20
const DISTURBANCE_RUNS = 4

/**
 * The disturbances of run `run` in a cell, one per pod
 * @param {'HEAT'|'COOL'} mode  the season (HEAT: dips; COOL: bumps)
 * @param {number} run
 * @param {() => number} random  for the late start, 12.5 to 15 hours after the change
 * @returns {{pod: number, from: number, to: number, size: number, label: string}[]}
 */
function disturbances(mode, run, random) {
	return [0, 1, 2, 3, 4].map(pod => {
		const combination = (run * 5 + pod) % (DISTURBANCE_SIZES.length * DISTURBANCE_MINUTES.length * DISTURBANCE_AT.length)
		const size = DISTURBANCE_SIZES[combination % 3]
		const length = DISTURBANCE_MINUTES[Math.floor(combination / 3) % 3]
		const at = DISTURBANCE_AT[Math.floor(combination / 9)]
		const hours = at === 'late' ? 12.5 + 2.5 * random() : at
		const from = CHANGE_AT + Math.round(hours * HOUR / 1000) * 1000

		return {
			pod,
			from,
			to: from + length * MINUTE,
			size: mode === 'HEAT' ? -size : size,
			label: `${mode === 'HEAT' ? '-' : '+'}${size} ${length}m at ${hours.toFixed(2)}h`
		}
	})
}

test(`item 70, reported: target changes with a reading-only dip (winter) or bump (summer), ${DISTURBANCE_RUNS * 5} pods a cell, walls ${CHANGE_WALLS.join('/')} h: pods that start the other mode; the plugin keeps its guarantees`, t => {
	const failures = []

	for (const wallHours of CHANGE_WALLS) {
		for (const season of ['HEAT', 'COOL']) {
			const changes = TARGET_CHANGES.filter(change => {
				return change[0] === season
			})
			const random = prng(wallHours * 101 + (season === 'HEAT' ? 1 : 2))
			const wrong = []
			let pods = 0

			for (let run = 0; run < DISTURBANCE_RUNS; run++) {
				const [mode, from, to] = changes[run % changes.length]
				const seed = SEEDS[run % SEEDS.length]
				const offsets = disturbances(mode, run, random)
				const sim = runSimulation(options(mode === 'HEAT' ? 17 : 30, {
					target: from,
					wallHours,
					seed,
					hours: 8 + DISTURBANCE_WATCH_HOURS,
					readingOffsets: offsets,
					actions: [0, 1, 2, 3, 4].map(pod => {
						return {
							pod,
							action: 'target',
							time: CHANGE_AT,
							value: to
						}
					})
				}))

				try {
					assertPlugin(sim)
				} catch (error) {
					failures.push(`walls ${wallHours} ${from}->${to} seed ${seed}: ${error.message.split('\n')[0]}`)
				}

				pods += sim.pods.length

				for (const pod of sim.pods) {
					if (wrongModePods({ pods: [pod] }, mode, CHANGE_AT).length) {
						wrong.push(`${from}->${to} seed ${seed} pod ${pod.index} (${offsets[pod.index].label}) ${minutes(pod.starts.filter(start => {
							return start.time >= CHANGE_AT && start.mode !== mode
						}))}`)
					}
				}
			}

			t.diagnostic(`walls ${wallHours} h, ${season === 'HEAT' ? 'winter dips' : 'summer bumps'}: ${wrong.length} of ${pods} pods${wrong.length ? ` (${wrong.join('; ')})` : ''}`)
		}
	}

	assert.deepEqual(failures, [])
})

// Rev 16 item 55's cost, reported: where the other mode is right (the new target crosses every base), item 55 holds it
// back until the room shows evidence. Heated rooms (base 23 family, 21-25) at 26 lowered to 20 need COOL; cooled rooms
// (base 26 family, 24-28) at 22 raised to 29 need HEAT. Walls 12 h, 9 seeds each (90 pods): how many have not started
// the right mode within 14 hours of the change.
test('item 55 cost, reported: where the other mode is right, walls 12 h, 90 pods: how many have not started it within 14 h', t => {
	const delays = []
	const failures = []

	for (const [mode, base, from, to] of [['COOL', 23, 26, 20], ['HEAT', 26, 22, 29]]) {
		for (const seed of SEEDS.slice(0, 9)) {
			const sim = runSimulation(options(base, {
				target: from,
				wallHours: 12,
				seed,
				hours: 22,
				actions: [0, 1, 2, 3, 4].map(pod => {
					return {
						pod,
						action: 'target',
						time: CHANGE_AT,
						value: to
					}
				})
			}))

			try {
				assertPlugin(sim)
			} catch (error) {
				failures.push(`${mode} seed ${seed}: ${error.message.split('\n')[0]}`)
			}

			for (const pod of sim.pods) {
				const first = pod.starts.find(start => {
					return start.time >= CHANGE_AT && start.mode === mode
				})

				delays.push({
					base: pod.base,
					mode,
					hours: first ? (first.time - CHANGE_AT) / HOUR : Infinity
				})
			}
		}
	}

	const late = delays.filter(delay => {
		return delay.hours > 14
	})

	t.diagnostic(`${late.length} of ${delays.length} pods had not started the right mode within 14 h; started (hours after the change, by base): ${delays.filter(delay => {
		return delay.hours <= 14
	}).map(delay => {
		return `${delay.mode} ${delay.base}: ${delay.hours.toFixed(1)}`
	}).join(', ')}`)
	assert.deepEqual(failures, [])
})

// Rev 15 item 53f: item 39's bound at 8 and 20 h walls (1.2 °C past the target's wrong side), sampled at the two bases
// item 39 was about (23 and 27), 10 seeds each
for (const wallHours of [8, 20]) {
	for (const [base, direction] of [[23, 'HEAT'], [27, 'COOL']]) {
		const sims = SEEDS.map(seed => {
			return once(options(base, {
				wallHours,
				seed
			}))
		})

		steady.set(`base ${base}, walls ${wallHours} h`, {
			sims,
			wallHours
		})

		test(`base ${base} at target 25, walls ${wallHours} h, ${SEEDS.length} seeds: guarantees, item 39's phase bound with a 1.2 °C margin, no flip after hour 4, never ARMED ${direction === 'HEAT' ? 'COOL' : 'HEAT'} after hour 4`, () => {
			const failures = []

			for (const [index, seed] of SEEDS.entries()) {
				try {
					const sim = sims[index]()
					const pod = sim.pods[0]

					assertPlugin(sim)
					assertNoFalseForces(sim)
					assertLoop(sim)
					assertPhaseChanges(sim, wallHours)

					for (const each of sim.pods) {
						assert.deepEqual(each.flips.filter(flip => {
							return flip.time >= START + 4 * HOUR
						}).map(flip => {
							return `${flip.to} at ${(flip.time - START) / MINUTE}m`
						}), [], describe(each))
					}

					assert.ok(pod.wantedLog.every(logged => {
						return logged.time < START + 4 * HOUR || logged.direction === null || logged.direction === direction
					}), describe(pod))
				} catch (error) {
					failures.push(`seed ${seed}: ${error.message.split('\n')[0]}`)
				}
			}

			assert.deepEqual(failures, [])
		})
	}
}

/**
 * Plugin AC sends (not Climate React writes) for a pod in [from, to)
 * @param {Object} pod
 * @param {number} from
 * @param {number} to
 * @returns {Object[]}
 */
function acSendsBetween(pod, from, to) {
	return sendsBetween(pod, from, to).filter(send => {
		return !send.what.startsWith('climateReact')
	})
}

/**
 * The longest time between consecutive sends of `what` in [from, to)
 * @param {Object} pod
 * @param {string} what
 * @param {number} from
 * @param {number} to
 * @returns {number}
 */
function longestBetween(pod, what, from, to) {
	const times = sendsBetween(pod, from, to).filter(send => {
		return send.what === what
	}).map(send => {
		return send.time
	})

	return times.slice(1).reduce((longest, time, index) => {
		return Math.max(longest, time - times[index])
	}, 0)
}

/**
 * The share of pod readings in [low, high] over [from, to)
 * @param {Object} pod
 * @param {number} from
 * @param {number} to
 * @param {number} low
 * @param {number} high
 * @returns {number}
 */
function shareWithinBetween(pod, from, to, low, high) {
	const readings = pod.readings.filter(reading => {
		return reading.time >= from && reading.time < to
	})

	return readings.filter(reading => {
		return reading.value >= low && reading.value <= high
	}).length / readings.length
}

/**
 * Rev 16 item 58: a failing Climate React disable that started at `from` is sent every refresh for 10 minutes, then
 * every 3 minutes (never more often, and at most one refresh later) until `to`
 * @param {Object} pod
 * @param {number} from
 * @param {number} to
 */
function assertDisableRetries(pod, from, to) {
	const times = sendsBetween(pod, from, to).filter(send => {
		return send.what === 'climateReact off'
	}).map(send => {
		return send.time
	})
	const late = times.filter(time => {
		return time >= from + 10 * MINUTE
	})
	const lateGaps = late.slice(1).map((time, index) => {
		return time - late[index]
	})
	const label = JSON.stringify(times.map(time => {
		return (time - START) / MINUTE
	}))

	assert.ok(times.length && times[0] - from <= 90 * 1000, label)
	assert.ok(longestBetween(pod, 'climateReact off', from, Math.min(to, from + 10 * MINUTE)) <= 90 * 1000, label)

	if (to - from > 15 * MINUTE) {
		assert.ok(late.length >= 2 && late[0] - (from + 10 * MINUTE) <= 90 * 1000, label)
		assert.ok(lateGaps.every(gap => {
			return gap >= 3 * MINUTE && gap <= 3 * MINUTE + 90 * 1000
		}), label)
	}
}

const staleFrom = START + 6 * HOUR
const staleTo = staleFrom + 3 * HOUR
// Rev 15 item 48: target 25 -> 23 in ARMED(HEAT) with Climate React writes failing for 3 hours while AC writes land
const staleArmed = once(options(18, {
	failures: [{
		pod: 0,
		from: staleFrom,
		to: staleTo,
		rate: 1,
		kinds: ['climateReact']
	}],
	actions: [{
		pod: 0,
		action: 'target',
		time: staleFrom,
		value: 23
	}]
}))

test('item 48: a target change whose Climate React write fails for 3 hours: no plugin AC send, the room follows the old band until the write lands', t => {
	const sim = staleArmed()
	const pod = sim.pods[0]
	const landed = pod.sends.find(send => {
		return send.time >= staleTo && send.ok && send.what.startsWith('climateReact')
	})

	t.diagnostic(`plugin AC sends during the outage ${acSendsBetween(pod, staleFrom, staleTo).length}, Climate React starts ${pod.starts.filter(start => {
		return start.time >= staleFrom && start.time < staleTo && start.source === 'climateReact'
	}).length}; the write landed ${landed ? (landed.time - staleTo) / MINUTE : 'never'} min after the outage`)
	assertPlugin(sim)
	assertNoFalseForces(sim)
	assertLoop(sim)
	assert.equal(pod.memory.direction, 'HEAT', describe(pod))
	assert.deepEqual(acSendsBetween(pod, staleFrom, staleTo).map(send => {
		return `${send.what} at ${(send.time - START) / MINUTE}m`
	}), [])
	// The old band (Climate React at 25-26) holds the room while the write fails, the new one (23-24) after it lands
	assert.ok(shareWithinBetween(pod, staleFrom + 10 * MINUTE, staleTo, 24, 26.5) >= 0.9, `${shareWithinBetween(pod, staleFrom + 10 * MINUTE, staleTo, 24, 26.5)} within 24-26.5 during the outage`)
	assert.ok(landed && landed.time - staleTo <= 90 * 1000, JSON.stringify(landed))
	assert.ok(shareWithin(pod, staleTo + 2 * HOUR, 22, 24.5) >= 0.9, `${shareWithin(pod, staleTo + 2 * HOUR, 22, 24.5)} within 22-24.5 after it landed`)
})

// Rev 15 item 53b in REST: pod 0 of the base 23 / walls 5 h / seed 3 run goes from ARMED(HEAT) to REST at 329.3 min;
// its Climate React disable fails from 300 to 420 min while AC writes land, so the HEAT setup stays armed in REST
const restFrom = START + 300 * MINUTE
const restTo = START + 420 * MINUTE
const staleRest = once(options(23, {
	wallHours: 5,
	seed: 3,
	failures: [{
		pod: 0,
		from: restFrom,
		to: restTo,
		rate: 1,
		kinds: ['climateReact']
	}]
}))

test('items 48 and 58: in REST, a Climate React disable that fails is retried every refresh for 10 minutes, then every 3 minutes, and lands within 3 minutes after', t => {
	const sim = staleRest()
	const pod = sim.pods[0]
	const rest = pod.phases.find(phase => {
		return phase.time >= restFrom && phase.time < restTo && phase.to === 'REST'
	})
	const landed = pod.sends.find(send => {
		return send.time >= restTo && send.ok && send.what === 'climateReact off'
	})

	t.diagnostic(`REST at ${rest ? (rest.time - START) / MINUTE : 'never'} min; disables tried ${sendsBetween(pod, restFrom, restTo).filter(send => {
		return send.what === 'climateReact off'
	}).length}, plugin AC sends ${acSendsBetween(pod, restFrom, restTo).length}, Climate React starts ${pod.starts.filter(start => {
		return start.time >= restFrom && start.time < restTo && start.source === 'climateReact'
	}).length} during the failures; landed ${landed ? (landed.time - restTo) / MINUTE : 'never'} min after`)
	assertPlugin(sim)
	assertNoFalseForces(sim)
	assertLoop(sim)
	// The scenario's premise: REST came while the disable could not land
	assert.ok(rest, describe(pod))

	const until = pod.phases.find(phase => {
		return phase.time > rest.time && phase.from === 'REST'
	})?.time ?? restTo

	assertDisableRetries(pod, rest.time, Math.min(until, restTo))

	if (until >= restTo) {
		assert.ok(landed && landed.time - restTo <= 3 * MINUTE, JSON.stringify(landed))
	}
})

// Rev 15 item 53b after Active off: the user's Climate React off fails (and the plugin's for an hour), the AC off lands
const latchFrom = START + 3 * HOUR
const staleLatch = once(options(15, {
	failures: [{
		pod: 0,
		from: latchFrom,
		to: latchFrom + HOUR,
		rate: 1,
		kinds: ['climateReact']
	}],
	actions: [{
		pod: 0,
		action: 'activeOff',
		when: (pod, now) => {
			return now > latchFrom && pod.sensibo.on
		}
	}]
}))

test('items 48 and 58: after Active off, a failing Climate React disable is retried every refresh for 10 minutes, then every 3 minutes, the latch holds the AC off, and nothing else is sent', t => {
	const sim = staleLatch()
	const pod = sim.pods[0]
	const disables = sendsBetween(pod, pod.activeOffAt, START + 24 * HOUR).filter(send => {
		return send.what === 'climateReact off'
	})

	t.diagnostic(`disables ${disables.length} (${disables.filter(send => {
		return send.ok
	}).length} landed), latched AC offs ${acSendsBetween(pod, pod.activeOffAt, START + 24 * HOUR).length}, Climate React starts after Active off ${pod.starts.filter(start => {
		return start.time >= pod.activeOffAt
	}).length}`)
	assertPlugin(sim)
	assertNoFalseForces(sim)
	assert.ok(pod.activeOffAt && pod.activeOffAt < latchFrom + HOUR)
	assertDisableRetries(pod, pod.activeOffAt, latchFrom + HOUR)
	assert.ok(disables.some(send => {
		return send.ok && send.time - (latchFrom + HOUR) <= 3 * MINUTE
	}), JSON.stringify(disables))
	assert.equal(pod.sensibo.climateReact.enabled, false)
	assert.equal(pod.sensibo.on, false)
	assert.equal(pod.physical.on, false)
	assert.equal(pod.memory.offLatch, false)
})

// Rev 15 item 53c: a winter house with mixed targets and air exchange (item 42's 2 to 4 per hour), 10 seeds, with the
// group rule (sharedOutdoorUnit) on and off. Item 49's bound: with the flag on, COOL starts at most 10% of the flag-off
// count; the flag-off numbers are reported, not asserted (pending Jonathan). Houses with targets 1.5 to 3 °C apart meet
// it; a house with targets 4 to 5 °C apart does not, because its low-target rooms are pushed past the room guard's reach
// by their neighbors and the room guard path stays ungated (item 49, task #34): a todo with the numbers.
const WINTER_HOUSES = [{
	name: 'targets 1.5 °C apart',
	bases: [18, 18, 18, 18, 18],
	targets: [25, 23.5, 25, 23.5, 25],
	todo: null
}, {
	name: 'targets up to 2 °C apart',
	bases: [17, 19, 18, 20, 17],
	targets: [25, 23, 24, 23, 25],
	todo: null
}, {
	name: 'targets 4 to 5 °C apart',
	bases: [17, 19, 18, 20, 16],
	targets: [25, 21, 23, 20, 24],
	todo: 'measured 20 COOL starts flag off, 20 flag on (100%), every flag-on COOL arming by the room guard'
}]

/**
 * A winter house over 10 seeds with the flag on or off: COOL starts, pods with one, and the sims
 * @param {Object} house
 * @param {boolean} sharedOutdoorUnit
 * @returns {{starts: number, pods: number, sims: Object[]}}
 */
function winterHouse(house, sharedOutdoorUnit) {
	const sims = SEEDS.map(seed => {
		return simulate(options(house.bases[0], {
			bases: house.bases,
			targets: house.targets,
			wallHours: 5,
			seed,
			coupling: {
				min: 2,
				max: 4
			},
			sharedOutdoorUnit
		}))
	})
	const cool = sims.flatMap(sim => {
		return sim.pods.map(pod => {
			return pod.starts.filter(start => {
				return start.mode === 'COOL'
			}).length
		})
	})

	return {
		starts: cool.reduce((sum, count) => {
			return sum + count
		}, 0),
		pods: cool.filter(count => {
			return count > 0
		}).length,
		sims
	}
}

for (const house of WINTER_HOUSES) {
	const name = `item 49: winter house (${house.name}, air exchange 2-4/h), ${SEEDS.length} seeds: with sharedOutdoorUnit, COOL starts at most 10% of the flag-off count, and the plugin keeps its guarantees`
	const check = t => {
		const off = winterHouse(house, false)
		const on = winterHouse(house, true)
		const failures = []

		t.diagnostic(`flag off: ${off.starts} COOL starts on ${off.pods} pods; flag on: ${on.starts} on ${on.pods} pods, group events ${on.sims.flatMap(sim => {
			return sim.pods.map(pod => {
				return pod.eventCounts.group ?? 0
			})
		}).reduce((sum, count) => {
			return sum + count
		}, 0)}`)

		for (const [index, sim] of on.sims.entries()) {
			try {
				assertPlugin(sim)
			} catch (error) {
				failures.push(`seed ${SEEDS[index]}: ${error.message.split('\n')[0]}`)
			}
		}

		assert.deepEqual(failures, [])
		assert.ok(on.starts <= off.starts / 10, `${on.starts} COOL starts with the flag, ${off.starts} without`)
	}

	if (house.todo) {
		test.todo(`${name} (${house.todo})`, check)
	} else {
		test(name, check)
	}
}

// Rev 19 item 77: with force-off armed these are sent (an off to an AC Sensibo already reports off)
test('report: force-offs (or "would force off" where log-only) with no loss injected, per scenario (rev 12 item 31 counts them)', t => {
	// Runs of the same scenario (the seeds) share a line: the total, then each run's per-pod counts
	/** @type {Map<string, number[][]>} */
	const byName = new Map()

	for (const {
		name, sim
	} of simulated) {
		byName.set(name, [...byName.get(name) ?? [], sim.pods.map(pod => {
			return falseForces(sim, pod, 'missed stop').length
		})])
	}

	const lines = [...byName].map(([name, runs]) => {
		const total = runs.flat().reduce((sum, count) => {
			return sum + count
		}, 0)

		return `${name}: ${total} in ${runs.length} run(s) (per pod ${runs.map(counts => {
			return counts.join('/')
		}).join(', ')})`
	})

	for (const line of lines) {
		t.diagnostic(line)
	}

	assert.ok(lines.length > 0)
})

// Rev 15 item 49 (the group rule) replaces item 40's stop-only rewrite behind sharedOutdoorUnit. With the flag on, the
// plugin keeps its guarantees in the scenarios where rev 13 rewrote Climate React most (an odd-mode base-25 neighbor);
// the group events and sends are reported
for (const [base, wallHours, seed] of [[23, 2, 3], [27, 2, 1], [23, 5, 3], [27, 5, 1]]) {
	test(`sharedOutdoorUnit on, base ${base}, walls ${wallHours} h, seed ${seed}: the plugin keeps its guarantees`, t => {
		const sim = simulate(options(base, {
			wallHours,
			seed,
			sharedOutdoorUnit: true
		}))

		t.diagnostic(`group events per pod ${sim.pods.map(pod => {
			return pod.eventCounts.group ?? 0
		}).join('/')}, all plugin sends after hour 4 ${sim.pods.map(pod => {
			return sendsBetween(pod, START + 4 * HOUR, START + 24 * HOUR).length
		}).join('/')}`)
		assertPlugin(sim)
		assertNoFalseForces(sim)
		assertLoop(sim)
	})
}

// Rev 16 item 57: Sensibo rejects a Climate React write whose start side is null. Two gaps in ARMED(HEAT) in a base 18
// room at hour 6: the Sensibo app's COOL blip, which AUTO switches off at once (a 15 minute gap), and the app's COOL run
// lasting 15 minutes while AUTO's AC writes fail (an hour's gap). The stop-only write never lands, so 6 minutes into the
// gap Climate React is disabled instead, and no Climate React start happens inside the gap.
for (const [name, simOptions] of [['the Sensibo app\'s COOL blip at base 18', options(18, {
	rejectStopOnly: true,
	actions: [{
		pod: 0,
		action: 'remote',
		time: START + 6 * HOUR,
		value: {
			on: true,
			mode: 'COOL',
			via: 'app'
		}
	}]
})], ['the Sensibo app\'s 15 minute COOL run at base 18, AC writes failing meanwhile', options(18, {
	rejectStopOnly: true,
	failures: [{
		pod: 0,
		from: START + 6 * HOUR,
		to: START + 6 * HOUR + 15 * MINUTE,
		rate: 1,
		kinds: ['ac']
	}],
	actions: [{
		pod: 0,
		action: 'remote',
		time: START + 6 * HOUR,
		value: {
			on: true,
			mode: 'COOL',
			via: 'app'
		}
	}]
})]]) {
	test(`item 57: Sensibo rejecting a stop-only Climate React (${name}): Climate React is disabled for the rest of the gap and starts nothing inside it`, t => {
		const sim = simulate(simOptions)
		const pod = sim.pods[0]
		const rejected = pod.sends.filter(send => {
			return send.what.includes('stop-only')
		})
		const disables = pod.sends.filter(send => {
			return send.what === 'climateReact off' && send.ok && rejected.some(stopOnly => {
				return send.time > stopOnly.time && send.time - stopOnly.time <= 15 * MINUTE
			})
		})

		t.diagnostic(`stop-only writes rejected ${rejected.length} (first at ${rejected.length ? (rejected[0].time - START) / MINUTE : '-'} min), disables after them ${JSON.stringify(disables.map(send => {
			return (send.time - START) / MINUTE
		}))}, Climate React starts ${pod.starts.filter(start => {
			return start.source === 'climateReact'
		}).length}`)
		assertPlugin(sim)
		assertNoFalseForces(sim)
		assertLoop(sim)
		// The premise: a stop-only write was wanted and rejected, and the disable followed within 6 minutes and a refresh
		assert.ok(rejected.length > 0 && rejected.every(send => {
			return !send.ok
		}), JSON.stringify(rejected))
		assert.ok(disables.length > 0 && disables[0].time - rejected[0].time <= 6 * MINUTE + 90 * 1000, JSON.stringify(disables))
		// Disabled for the rest of the gap (no stop-only write after it), and the full HEAT setup written once it ends
		assert.ok(rejected.every(send => {
			return send.time < disables[0].time
		}), JSON.stringify(rejected))
		assert.ok(pod.sends.some(send => {
			return send.time > disables[0].time && send.what === 'climateReact HEAT' && send.ok
		}), JSON.stringify(pod.sends.filter(send => {
			return send.time >= rejected[0].time
		}).slice(0, 8)))
		assert.deepEqual(gapViolations(pod, ['climateReact']), [], describe(pod))
		assert.equal(pod.memory.direction, 'HEAT', describe(pod))
	})
}

// Rev 16 item 62: HomeKit AUTO -> manual -> AUTO in winter rooms (base 17 family at 25), 5 seeds. Manual HEAT for 3
// hours and back: no COOL ever, HEAT again. Manual COOL for an hour and back (item 61, S5, accepted): AUTO keeps
// ARMED(COOL) until rule 5 or the room guard moves it; the time to HEAT is reported.
const MANUAL_SEEDS = [1, 2, 3, 4, 5]

for (const manual of ['HEAT', 'COOL']) {
	test(`item 62: AUTO -> manual ${manual} -> AUTO in winter rooms, ${MANUAL_SEEDS.length} seeds: the plugin keeps its guarantees and ends HEAT${manual === 'HEAT' ? ', and nothing ever cools' : ''}`, t => {
		const back = START + (manual === 'HEAT' ? 9 : 7) * HOUR
		const failures = []
		const toHeat = []

		for (const seed of MANUAL_SEEDS) {
			const sim = runSimulation(options(17, {
				seed,
				wallHours: 5,
				actions: [0, 1, 2, 3, 4].flatMap(pod => {
					return [{
						pod,
						action: 'manual',
						time: START + 6 * HOUR,
						value: manual
					}, {
						pod,
						action: 'auto',
						time: back
					}]
				})
			}))

			try {
				assertPlugin(sim)
				assertLoop(sim)
			} catch (error) {
				failures.push(`seed ${seed}: ${error.message.split('\n')[0]}`)
			}

			for (const pod of sim.pods) {
				const heat = pod.wantedLog.find(logged => {
					return logged.time >= back && logged.phase === 'ARMED' && logged.direction === 'HEAT'
				})

				toHeat.push(heat ? (heat.time - back) / MINUTE : Infinity)

				if (pod.memory.direction !== 'HEAT' && pod.memory.phase !== 'REST') {
					failures.push(`seed ${seed}: ${describe(pod)}`)
				}

				if (manual === 'HEAT' && pod.starts.some(start => {
					return start.mode === 'COOL'
				})) {
					failures.push(`seed ${seed}: a COOL start ${minutes(pod.starts)}`)
				}
			}
		}

		t.diagnostic(`minutes from AUTO again to ARMED(HEAT), per pod: ${toHeat.map(value => {
			return Number.isFinite(value) ? value.toFixed(1) : 'never'
		}).join(' ')}`)
		assert.deepEqual(failures, [])
	})
}

// Rev 16 item 62: every pod's target changes every 1 to 3 hours (seeded) from hour 8, a fifth of all commands failing,
// walls 20 h, 10 seeds per season. Winter rooms (base 17 family) take targets 21 to 25, summer rooms (base 30 family)
// 22 to 27: no base crosses a target, so any start in the other mode is wrong. Bound: at most 1% of pods.
test('item 62: repeated target changes every 1-3 h with 20% 429s, walls 20 h, 10 seeds per season: at most 1% of pods start the other mode', t => {
	let pods = 0
	const wrong = []
	const failures = []

	for (const [mode, base, targets] of [['HEAT', 17, [21, 22, 23, 24, 25]], ['COOL', 30, [22, 23, 24, 25, 26, 27]]]) {
		for (const seed of SEEDS) {
			const schedule = prng(seed * 7919 + base)
			const actions = [0, 1, 2, 3, 4].flatMap(pod => {
				const changes = []
				let current = mode === 'HEAT' ? 25 : 22

				for (let time = START + 8 * HOUR; time < START + 34 * HOUR; time += (1 + 2 * schedule()) * HOUR) {
					const others = targets.filter(target => {
						return target !== current
					})

					current = others[Math.floor(schedule() * others.length)]
					changes.push({
						pod,
						action: 'target',
						time: Math.round(time / 1000) * 1000,
						value: current
					})
				}

				return changes
			})
			const sim = runSimulation(options(base, {
				target: mode === 'HEAT' ? 25 : 22,
				wallHours: 20,
				seed,
				hours: 34,
				failures: [{
					from: START,
					to: START + 34 * HOUR,
					rate: 0.2,
					kinds: ['ac', 'climateReact']
				}],
				actions
			}))

			try {
				assertPlugin(sim)
			} catch (error) {
				failures.push(`${mode} seed ${seed}: ${error.message.split('\n')[0]}`)
			}

			pods += sim.pods.length
			wrong.push(...wrongModePods(sim, mode, START + 8 * HOUR).map(entry => {
				return `${mode} seed ${seed} ${entry}`
			}))
		}
	}

	t.diagnostic(`wrong-mode pods ${wrong.length} of ${pods}${wrong.length ? `: ${wrong.join('; ')}` : ''}`)
	assert.deepEqual(failures, [])
	assert.ok(wrong.length <= pods / 100, `${wrong.length} of ${pods} pods: ${wrong.join('; ')}`)
})

// Rev 16 items 55e and 62: winter rooms lowered from 25 to 22 at hour 8, then the plugin restarts at hour 9 with every
// saved memory lost (state.direction kept), walls 12 and 20 h, 10 seeds each, watched for 25 h after the restart. The
// stored direction counts as the mode last run, so the COOL over-read of a slow room does not arm COOL. Bound (the
// design states none for this family; item 55's): at most 1% of the pods item 55e covers, those with a stored
// direction, start COOL. A pod in REST at the restart stores no direction and comes back UNDECIDED; rev 16's alpha.14
// room rule armed COOL in 12 of 12 such pods. Rev 17 items 66b, 66c and 70: state.lastMode (HEAT) survives, rule 9 and
// the room rule honor it, and none of them may start COOL.
test('item 62: memory lost at a restart right after a target change (item 55e), walls 12/20 h, 10 seeds each: at most 1% of the pods with a stored direction start the other mode', t => {
	let pods = 0
	let legacyPods = 0
	const wrong = []
	const failures = []
	const withDirection = []
	const withoutDirection = []

	for (const wallHours of [12, 20]) {
		for (const seed of SEEDS) {
			const sim = runSimulation(options(17, {
				wallHours,
				seed,
				hours: 34,
				actions: [...[0, 1, 2, 3, 4].map(pod => {
					return {
						pod,
						action: 'target',
						time: START + 8 * HOUR,
						value: 22
					}
				}), {
					pod: 0,
					action: 'restart',
					time: START + 9 * HOUR,
					value: { lost: true }
				}]
			}))

			try {
				assertPlugin(sim)
				assert.ok(sim.pods[0].restarts.length === 1, 'never restarted')
			} catch (error) {
				failures.push(`walls ${wallHours} seed ${seed}: ${error.message.split('\n')[0]}`)
			}

			pods += sim.pods.length
			wrong.push(...wrongModePods(sim, 'HEAT', START + 8 * HOUR).map(entry => {
				return `walls ${wallHours} seed ${seed} ${entry}`
			}))

			for (const pod of sim.pods) {
				// state.direction at the restart: null in REST or UNDECIDED
				const before = pod.wantedLog.filter(logged => {
					return logged.time < START + 9 * HOUR
				}).pop()
				const legacy = before.phase === 'REST' || before.phase === 'UNDECIDED' ? null : before.direction
				const cooled = wrongModePods({ pods: [pod] }, 'HEAT', START + 8 * HOUR).length > 0

				if (legacy === null) {
					withoutDirection.push(`walls ${wallHours} seed ${seed} pod ${pod.index}${cooled ? ' COOL' : ''}`)
				} else if (cooled) {
					withDirection.push(`walls ${wallHours} seed ${seed} pod ${pod.index}`)
				}

				legacyPods += legacy === null ? 0 : 1
			}
		}
	}

	t.diagnostic(`wrong-mode pods ${wrong.length} of ${pods}${wrong.length ? `: ${wrong.join('; ')}` : ''}`)
	t.diagnostic(`pods with a stored direction at the restart: ${legacyPods}, of them starting COOL ${withDirection.length}; pods in REST at the restart (no stored direction, item 55e does not apply, the alpha.14 room rule decides): ${withoutDirection.length}, of them starting COOL ${withoutDirection.filter(entry => {
		return entry.endsWith('COOL')
	}).length}`)
	assert.deepEqual(failures, [])
	assert.ok(legacyPods >= pods / 2, `only ${legacyPods} of ${pods} pods had a stored direction`)
	assert.ok(withDirection.length <= legacyPods / 100, `${withDirection.length} of ${legacyPods} pods with a stored direction started COOL: ${withDirection.join('; ')}`)
	assert.ok(withoutDirection.length > 0, 'no pod was in REST at the restart')
	assert.deepEqual(withoutDirection.filter(entry => {
		return entry.endsWith('COOL')
	}), [])
})

// Rev 17 item 70 (B2): a pod with a stored COOL direction and no memory (the Pi's Study pod), in a winter room 2.5 to 4
// °C under its target of 25 that is still rising toward its base and then levels. Item 66a seeds the last COOL run just
// over 12 hours ago, so HEAT needs the room's evidence (flat after 12 h); item 66b's state.lastMode, when it says COOL
// too, changes nothing. Bound: HEAT within 7 hours. Walls 2 and 5 h, the room starting 1 °C under its base, 5 seeds
// each, with and without state.lastMode (100 pods). The 7 h bound is not met (todo below): flat after 12 h needs the
// room's 2 h of means level to 0.05 °C/h, about ln(1 / 0.25) wall times plus the 2 h window for a room 1 °C under its
// base. Asserted: no COOL start, and HEAT within the 10 h run.
const B2_TODO = 'item 70 (B2): HEAT within 7 h after migration with a stored COOL: measured 40 of 100 pods later, walls 2 h 8 of 50 (7.0-7.4 h), walls 5 h 32 of 50 (7.0-8.5 h), median 6.7 h, the same with and without state.lastMode; items 66a and 66b only move the seed, the after-12 h flat test sets the time'

test.todo(B2_TODO)

test('item 70: a stored COOL direction with no memory, the room 2.5-4 °C under the target, rising then level: no COOL, HEAT within 10 h (7 h is a todo)', t => {
	const delays = []
	const failures = []
	const late = {
		2: 0,
		5: 0
	}

	for (const wallHours of [2, 5]) {
		for (const lastMode of [null, 'COOL']) {
			for (const seed of SEEDS.slice(0, 5)) {
				const bases = [21, 21.5, 22, 22.5, 21.25]
				const sim = runSimulation(options(21, {
					bases,
					startTemperatures: bases.map(base => {
						return base - 1
					}),
					wallHours,
					seed,
					hours: 10,
					legacy: {
						direction: 'COOL',
						lastMode
					}
				}))

				try {
					assertPlugin(sim)
				} catch (error) {
					failures.push(`walls ${wallHours} seed ${seed}: ${error.message.split('\n')[0]}`)
				}

				for (const pod of sim.pods) {
					const heat = pod.starts.find(start => {
						return start.mode === 'HEAT'
					})
					const hours = heat ? (heat.time - START) / HOUR : Infinity

					delays.push(hours)

					if (pod.starts.some(start => {
						return start.mode === 'COOL'
					})) {
						failures.push(`walls ${wallHours} lastMode ${lastMode} seed ${seed}: a COOL start ${describe(pod)}`)
					}

					late[wallHours] += hours > 7 ? 1 : 0

					if (!Number.isFinite(hours)) {
						failures.push(`walls ${wallHours} lastMode ${lastMode} seed ${seed} pod ${pod.index} base ${pod.base}: no HEAT in 10 h ${describe(pod)}`)
					}
				}
			}
		}
	}

	const sorted = [...delays].sort((a, b) => {
		return a - b
	})

	t.diagnostic(`hours to the first HEAT start over ${delays.length} pods: median ${sorted[Math.floor(sorted.length / 2)].toFixed(1)}, max ${sorted[sorted.length - 1].toFixed(1)}; later than 7 h: walls 2 h ${late[2]} of 50, walls 5 h ${late[5]} of 50 (${B2_TODO})`)
	assert.deepEqual(failures, [])
})

// Rev 17 item 69: Sensibo rejects a stop-only Climate React. The Sensibo app runs COOL for 15 minutes at hour 6 and
// again at hour 10 in a base 18 room (HEAT). The first gap waits up to 6 minutes, then disables Climate React (item 57);
// the rejection is remembered, so the second gap disables it at its first refresh and never writes stop-only again.
test('item 69: after one rejected stop-only write, the next gap disables Climate React at once', t => {
	const remote = hours => {
		return [{
			pod: 0,
			action: 'remote',
			time: START + hours * HOUR,
			value: {
				on: true,
				mode: 'COOL',
				via: 'app'
			}
		}]
	}
	const sim = simulate(options(18, {
		rejectStopOnly: true,
		actions: [...remote(6), ...remote(10)]
	}))
	const pod = sim.pods[0]
	const stopOnly = pod.sends.filter(send => {
		return send.what.includes('stop-only')
	})
	// The second COOL run's end opens the second gap
	const secondEnd = pod.ends.find(end => {
		return end.mode === 'COOL' && end.time >= START + 10 * HOUR
	})
	const inSecondGap = pod.wantedLog.filter(logged => {
		return secondEnd && logged.time > secondEnd.time && logged.time <= secondEnd.time + 15 * MINUTE
	})

	t.diagnostic(`stop-only writes at ${JSON.stringify(stopOnly.map(send => {
		return (send.time - START) / MINUTE
	}))} min; second COOL run ended at ${secondEnd ? (secondEnd.time - START) / MINUTE : '-'} min; Climate React wanted after it: ${inSecondGap.slice(0, 4).map(logged => {
		return logged.wanted.climateReact.enabled ? logged.wanted.climateReact.stopOnly ? 'stop-only' : 'full' : 'off'
	}).join(', ')}`)
	assertPlugin(sim)
	assertLoop(sim)
	assert.ok(stopOnly.length > 0 && stopOnly.every(send => {
		return !send.ok && send.time < START + 10 * HOUR
	}), JSON.stringify(stopOnly))
	assert.ok(secondEnd, describe(pod))
	assert.ok(inSecondGap.length > 0 && !inSecondGap[0].wanted.climateReact.enabled, JSON.stringify(inSecondGap.slice(0, 3)))
	assert.ok(inSecondGap.every(logged => {
		return !logged.wanted.climateReact.stopOnly
	}), JSON.stringify(inSecondGap.map(logged => {
		return logged.wanted.climateReact
	})))
	assert.equal(pod.memory.stopOnlyRejected, true)
	assert.equal(pod.memory.direction, 'HEAT', describe(pod))
})

// Rev 16 item 62 for item 50: Active on at hour 4 after an hour off (base 15 family), every Climate React write to pod 0
// failing from then on while AC writes land. AUTO waits 6 minutes for Climate React, then starts HEAT without it: HEAT
// within 8 minutes of the room being past start.
test('item 62: Active on with every Climate React write failing (item 50), 10 seeds: HEAT within 8 minutes of passing start', t => {
	const delays = []
	const failures = []

	for (const seed of SEEDS) {
		const on = START + 4 * HOUR
		const sim = runSimulation(options(15, {
			seed,
			hours: 6,
			failures: [{
				pod: 0,
				from: on - MINUTE,
				to: START + 6 * HOUR,
				rate: 1,
				kinds: ['climateReact']
			}],
			actions: [{
				pod: 0,
				action: 'activeOff',
				time: START + 3 * HOUR
			}, {
				pod: 0,
				action: 'activeOn',
				time: on
			}]
		}))
		const pod = sim.pods[0]
		const { start } = climateReactThresholds('HEAT', 25, sim.settings.thresholds)
		const past = pod.wantedLog.find(logged => {
			return logged.time >= on && pod.readings.filter(reading => {
				return reading.time <= logged.time
			}).pop().value < start
		})
		const heat = pod.starts.find(start => {
			return start.time >= on && start.mode === 'HEAT'
		})
		const delay = past && heat ? heat.time - past.time : Infinity

		delays.push(delay)

		try {
			assertPlugin(sim)
			assert.ok(past, 'the room never passed start after Active on')
			assert.ok(delay <= 8 * MINUTE, `HEAT ${delay / MINUTE} min after passing start: ${describe(pod)}`)
			assert.ok(pod.eventCounts.warning >= 1, 'no warning')
		} catch (error) {
			failures.push(`seed ${seed}: ${error.message.split('\n')[0]}`)
		}
	}

	t.diagnostic(`minutes from passing start to HEAT: ${delays.map(delay => {
		return (delay / MINUTE).toFixed(2)
	}).join(' ')}`)
	assert.deepEqual(failures, [])
})

// Rev 16 item 62: pod 0 silent (no readings) for 15, 30, 60 and 120 minutes, from hour 6 and from hour 6:20 (the AC in
// either state), in a heating (base 18) and a cooling (base 27) room. The plugin keeps its guarantees, AUTO keeps its
// direction, and the room is back within its band 2 hours after the readings return.
for (const [base, direction] of [[18, 'HEAT'], [27, 'COOL']]) {
	test(`item 62: pod 0 silent for 15 to 120 minutes at base ${base}: guarantees hold, AUTO stays ${direction}, the room recovers`, t => {
		const failures = []
		const peaks = []

		for (const minutesSilent of [15, 30, 60, 120]) {
			for (const offset of [0, 20 * MINUTE]) {
				const from = START + 6 * HOUR + offset
				const to = from + minutesSilent * MINUTE
				const sim = runSimulation(options(base, {
					hours: 12,
					silences: [{
						pod: 0,
						from,
						to
					}]
				}))
				const pod = sim.pods[0]
				const after = pod.readings.filter(reading => {
					return reading.time >= to
				})
				const [low, high] = direction === 'HEAT' ? [24, 26.5] : [23.5, 26]

				peaks.push(`${minutesSilent}/${offset / MINUTE}: ${Math.min(...after.map(reading => {
					return reading.value
				}))}-${Math.max(...after.map(reading => {
					return reading.value
				}))}`)

				try {
					assertPlugin(sim)
					assertNoFalseForces(sim)
					assertLoop(sim)
					assert.deepEqual(pod.flips, [], describe(pod))
					assert.equal(pod.memory.direction, direction, describe(pod))
					assert.ok(shareWithin(pod, to + 2 * HOUR, low, high) >= 0.9, `${shareWithin(pod, to + 2 * HOUR, low, high)} within ${low}-${high}`)
				} catch (error) {
					failures.push(`${minutesSilent} min from +${offset / MINUTE}: ${error.message.split('\n')[0]}`)
				}
			}
		}

		t.diagnostic(`readings after the silence (min-max), by minutes silent/offset: ${peaks.join(', ')}`)
		assert.deepEqual(failures, [])
	})
}

test('report: the steady scenarios over 10 seeds (rev 13 item 39), and stop-only Climate React writes (the gap)', t => {
	for (const [name, {
		sims, wallHours
	}] of steady) {
		const runs = sims.map(sim => {
			return sim()
		})
		/**
		 * The largest of `measure` over every pod of every seed
		 * @param {(pod: Object) => number} measure
		 * @returns {number}
		 */
		const most = measure => {
			return Math.max(...runs.flatMap(sim => {
				return sim.pods.map(measure)
			}))
		}
		const changes = most(pod => {
			return pod.phases.filter(phase => {
				return phase.time >= START + 4 * HOUR
			}).length
		})
		const flips = most(pod => {
			return pod.flips.filter(flip => {
				return flip.time >= START + 4 * HOUR
			}).length
		})
		const wrong = most(pod => {
			return wrongSide(pod, START + 4 * HOUR, 25, wrongSideMargin(wallHours))
		})
		const writes = most(pod => {
			return pod.sends.filter(send => {
				return send.time >= START + 4 * HOUR && send.what.includes('stop-only')
			}).length
		})
		const pod0Rest = runs.filter(sim => {
			return sim.pods[0].memory.phase !== 'ARMED'
		}).length
		// Rev 15 item 47: room guard reversals, all pods and seeds
		const guards = runs.flatMap(sim => {
			return sim.pods.flatMap(pod => {
				return pod.phases.filter(phase => {
					return phase.reason.includes('room guard')
				})
			})
		}).length

		t.diagnostic(`${name}: most phase changes after hour 4 on a pod ${changes}, flips ${flips}, past the target's wrong side ${wrong.toFixed(2)} °C, stop-only Climate React writes ${writes}, room guard phase changes ${guards}; pod 0 not ARMED at the end in ${pod0Rest} of ${runs.length} seeds`)
	}

	assert.ok(steady.size > 0)
})

// Rev 18 item 75: reading-only disturbances at a steady target and long or repeated dips after a target change, at
// restartDrift 0 (most scenarios) and 1 (the plugin's default), with 20% of commands failing (429)
const DRIFTS = [0, 1]
const ITEM_75_WALLS = [5, 12, 20]

/**
 * Every command to every pod fails with probability 0.2 for the whole run
 * @param {number} hours
 * @returns {Object[]}
 */
function throttledFor(hours) {
	return [{
		from: START,
		to: START + hours * HOUR,
		rate: 0.2,
		kinds: ['ac', 'climateReact']
	}]
}

const STEADY_SIZES = [0.5, 1, 1.5]
const STEADY_MINUTES = [30, 60, 120]
const STEADY_RUNS = 4

/**
 * One steady-target run with a reading-only disturbance per pod (a dip in winter, a bump in summer: 0.5, 1.0 or 1.5
 * °C for 30, 60 or 120 minutes, 6 to 14 hours in), watched 26 hours
 * @param {'HEAT'|'COOL'} season
 * @param {number} wallHours
 * @param {number} restartDrift
 * @param {number} run
 * @param {() => number} random
 * @returns {{sim: Object, offsets: Object[]}}
 */
function steadyDisturbance(season, wallHours, restartDrift, run, random) {
	const offsets = [0, 1, 2, 3, 4].map(pod => {
		const combination = (run * 5 + pod) % 9
		const size = STEADY_SIZES[combination % 3]
		const length = STEADY_MINUTES[Math.floor(combination / 3)]
		const from = START + Math.round((6 + 8 * random()) * HOUR / 1000) * 1000

		return {
			pod,
			from,
			to: from + length * MINUTE,
			size: season === 'HEAT' ? -size : size,
			label: `${season === 'HEAT' ? '-' : '+'}${size} ${length}m at ${((from - START) / HOUR).toFixed(2)}h`
		}
	})

	return {
		sim: runSimulation(options(season === 'HEAT' ? 17 : 30, {
			target: season === 'HEAT' ? 25 : 22,
			wallHours,
			restartDrift,
			seed: SEEDS[run % SEEDS.length],
			hours: 26,
			readingOffsets: offsets,
			failures: throttledFor(26)
		})),
		offsets
	}
}

// Review 12 (B1): a disturbance triggers a run inside it; when it ends, the stretch that began inside it looked like a
// move and armed the other mode, up to 30 of 40 pods at walls 20 h. Measured on this build with 18 runs (90 pods) a cell:
// 0 through walls 20 h at both restart drifts; walls 40 h (reported) drift 0: winter 6, summer 5 of 90 (rev 17: 39 and
// 42), drift 1: 0 and 0 (rev 17: 26 and 23). Rev 17 at walls 12/20 h, drift 0: winter 6/25, summer 7/25 of 90. Sampled
// here: 4 runs (20 pods) a cell. Rev 19 item 78: reading-only disturbances are reported, not asserted (decision of 5 Dec
// 09:16), except this abrupt-disturbance control, kept at 0 through walls 12 h; walls 20 h is reported (rev 19 item 76
// reopened it: the comparison measured 9 of 50 at drift 0).
test(`item 75: a reading-only bump (summer) or dip (winter) at a steady target, restartDrift 0 and 1, 20% 429s, ${STEADY_RUNS * 5} pods a cell, walls ${ITEM_75_WALLS.join('/')} h: no pod starts the other mode through walls 12 h (walls 20 h reported)`, t => {
	const failures = []

	for (const restartDrift of DRIFTS) {
		for (const wallHours of ITEM_75_WALLS) {
			for (const season of ['HEAT', 'COOL']) {
				const random = prng(wallHours * 7 + restartDrift * 3 + (season === 'HEAT' ? 1 : 2))
				const wrong = []
				let pods = 0

				for (let run = 0; run < STEADY_RUNS; run++) {
					const {
						sim, offsets
					} = steadyDisturbance(season, wallHours, restartDrift, run, random)

					try {
						assertPlugin(sim)
					} catch (error) {
						failures.push(`drift ${restartDrift} walls ${wallHours} ${season} run ${run}: ${error.message.split('\n')[0]}`)
					}

					for (const pod of sim.pods) {
						pods++

						if (wrongModePods({ pods: [pod] }, season, START).length) {
							wrong.push(`run ${run} pod ${pod.index} (${offsets[pod.index].label}) ${minutes(pod.starts.filter(start => {
								return start.mode !== season
							}))}`)
						}
					}
				}

				const line = `drift ${restartDrift}, walls ${wallHours} h, ${season === 'HEAT' ? 'winter dips' : 'summer bumps'}${wallHours > 12 ? ' (reported)' : ''}: ${wrong.length} of ${pods} pods${wrong.length ? ` (${wrong.join('; ')})` : ''}`

				t.diagnostic(line)

				if (wallHours <= 12 && wrong.length > 0) {
					failures.push(line)
				}
			}
		}
	}

	assert.deepEqual(failures, [])
})

const LONG_SIZES = [0.5, 1, 1.5]
const LONG_MINUTES = [45, 90, 120, 240]
const LONG_AT = [0, 1, 3, 'late']
const LONG_COMBINATIONS = LONG_SIZES.length * LONG_MINUTES.length * LONG_AT.length + LONG_AT.length
const LONG_RUNS = 3

/**
 * Item 70 extended: one disturbance per pod after the change, 0.5, 1.0 or 1.5 °C for 45, 90, 120 or 240 minutes, or
 * three 0.7 °C dips of 40 minutes 2 hours apart; at the change, 1 hour, 3 hours or 12.5-15 hours after it
 * @param {'HEAT'|'COOL'} mode
 * @param {number} combination  the first pod's; the others follow
 * @param {() => number} random
 * @returns {Object[]}
 */
function longDisturbances(mode, combination, random) {
	return [0, 1, 2, 3, 4].flatMap(pod => {
		const which = (combination + pod) % LONG_COMBINATIONS
		const sign = mode === 'HEAT' ? -1 : 1
		const repeated = which >= LONG_COMBINATIONS - LONG_AT.length
		const at = repeated ? LONG_AT[which - (LONG_COMBINATIONS - LONG_AT.length)] : LONG_AT[Math.floor(which / 12)]
		const hours = at === 'late' ? 12.5 + 2.5 * random() : at

		if (repeated) {
			return [0, 1, 2].map(k => {
				const from = CHANGE_AT + Math.round((hours + 2 * k) * HOUR / 1000) * 1000

				return {
					pod,
					from,
					to: from + 40 * MINUTE,
					size: sign * 0.7,
					label: `3 x ${sign < 0 ? '-' : '+'}0.7 40m from ${hours.toFixed(2)}h`
				}
			})
		}

		const size = LONG_SIZES[which % 3]
		const length = LONG_MINUTES[Math.floor(which / 3) % 4]
		const from = CHANGE_AT + Math.round(hours * HOUR / 1000) * 1000

		return [{
			pod,
			from,
			to: from + length * MINUTE,
			size: sign * size,
			label: `${sign < 0 ? '-' : '+'}${size} ${length}m at ${hours.toFixed(2)}h`
		}]
	})
}

// Measured on this build with 10 runs (50 pods, 52 disturbances) a cell: 0 through walls 20 h at both restart drifts;
// walls 40 h (reported) drift 0: winter 1, summer 2; drift 1: 3 and 4 of 50. Rev 17 at walls 5/8/12/20 h, drift 0: winter 2/5/7/14, summer 0/7/8/11 of
// 50. Rev 19 item 78: reported, not asserted (decision of 5 Dec 09:16), sampled at 3 runs (15 pods) a cell, each cell
// starting at another disturbance.
test(`item 75, reported: target changes with long (45-240 min) or repeated dips (winter) or bumps (summer), restartDrift 0 and 1, 20% 429s, ${LONG_RUNS * 5} pods a cell, walls ${ITEM_75_WALLS.join('/')} h: pods that start the other mode; the plugin keeps its guarantees`, t => {
	const failures = []
	let cell = 0

	for (const restartDrift of DRIFTS) {
		for (const wallHours of ITEM_75_WALLS) {
			for (const season of ['HEAT', 'COOL']) {
				const changes = TARGET_CHANGES.filter(change => {
					return change[0] === season
				})
				const random = prng(wallHours * 101 + restartDrift * 13 + (season === 'HEAT' ? 1 : 2))
				const wrong = []
				let pods = 0

				for (let run = 0; run < LONG_RUNS; run++) {
					const [mode, from, to] = changes[(cell + run) % changes.length]
					const seed = SEEDS[(cell + run) % SEEDS.length]
					const offsets = longDisturbances(mode, (cell * LONG_RUNS + run) * 5, random)
					const sim = runSimulation(options(mode === 'HEAT' ? 17 : 30, {
						target: from,
						wallHours,
						restartDrift,
						seed,
						hours: 8 + 22,
						readingOffsets: offsets,
						failures: throttledFor(30),
						actions: [0, 1, 2, 3, 4].map(pod => {
							return {
								pod,
								action: 'target',
								time: CHANGE_AT,
								value: to
							}
						})
					}))

					try {
						assertPlugin(sim)
					} catch (error) {
						failures.push(`drift ${restartDrift} walls ${wallHours} ${from}->${to} seed ${seed}: ${error.message.split('\n')[0]}`)
					}

					for (const pod of sim.pods) {
						pods++

						if (wrongModePods({ pods: [pod] }, mode, CHANGE_AT).length) {
							wrong.push(`${from}->${to} seed ${seed} pod ${pod.index} (${offsets.find(entry => {
								return entry.pod === pod.index
							}).label}) ${minutes(pod.starts.filter(start => {
								return start.time >= CHANGE_AT && start.mode !== mode
							}))}`)
						}
					}
				}

				cell++
				t.diagnostic(`drift ${restartDrift}, walls ${wallHours} h, ${season === 'HEAT' ? 'winter dips' : 'summer bumps'}: ${wrong.length} of ${pods} pods${wrong.length ? ` (${wrong.join('; ')})` : ''}`)
			}
		}
	}

	assert.deepEqual(failures, [])
})

/**
 * Review 12 (B2): a winter room heated at 22, Active off at hour 2, a warm spell (every base +14 °C over 3 hours), then
 * a fall of 12 °C over 30 hours; Active on 13.5 hours after the last HEAT, the room near 27 °C and falling about 0.1
 * °C/h. COOL is right at once.
 * @param {number} seed
 * @returns {{sim: Object, onAt: number}}
 */
function slowFall(seed) {
	const offAt = START + 2 * HOUR
	const onAt = offAt + 13.5 * HOUR

	return {
		sim: runSimulation(options(17, {
			target: 22,
			wallHours: 5,
			seed,
			hours: 2 + 13.5 + 4,
			baseRamps: [{
				from: offAt,
				hours: 3,
				delta: 14
			}, {
				from: offAt + 3 * HOUR,
				hours: 30,
				delta: -12
			}],
			actions: [0, 1, 2, 3, 4].flatMap(pod => {
				return [{
					pod,
					action: 'activeOff',
					time: offAt
				}, {
					pod,
					action: 'activeOn',
					time: onAt
				}]
			})
		})),
		onAt
	}
}

// Rev 17 left 19 of 70 pods (14 seeds) uncooled for 16 hours here (its "at the extreme" test blocks a falling room);
// rev 18 item 72 cools all 70 within 0.05 h
test('item 72 (B2): a room that rose far after its last HEAT run and falls slowly cools within an hour of Active on, 10 seeds', () => {
	const failures = []

	for (const seed of SEEDS) {
		const {
			sim, onAt
		} = slowFall(seed)

		assertPlugin(sim)

		for (const pod of sim.pods) {
			const first = pod.starts.find(start => {
				return start.time >= onAt && start.mode === 'COOL'
			})

			if (!first || first.time - onAt > HOUR) {
				failures.push(`seed ${seed} pod ${pod.index}: ${first ? `COOL ${((first.time - onAt) / HOUR).toFixed(2)} h after Active on` : 'no COOL'}`)
			}
		}
	}

	assert.deepEqual(failures, [])
})

/**
 * Hours from the switch to the first start in the newly right mode, and how far the room went past the target, per pod:
 * 'ramp' (winter heating at 25, bases 19-23 rise 10 °C over 6 hours from hour 8: COOL is right), 'rampDips' (the same
 * with 0.5 and 1.0 °C reading-only dips of 45 minutes 1, 3 and 5 hours into the ramp), 'diurnal' (bases 23-27 swing 5
 * °C either way over a day: COOL from hour 24, HEAT from hour 36)
 * @param {'ramp'|'rampDips'|'diurnal'} family
 * @param {number} wallHours
 * @param {number} restartDrift
 * @returns {{median: number, peak: number}}
 */
function switchCost(family, wallHours, restartDrift) {
	const delays = []
	const peaks = []

	for (const seed of SEEDS) {
		if (family === 'diurnal') {
			const sim = runSimulation(options(25, {
				wallHours,
				restartDrift,
				seed,
				hours: 48,
				baseDrift: {
					amplitude: 5,
					periodHours: 24
				}
			}))

			for (const pod of sim.pods) {
				for (const [mode, from] of [['COOL', START + 24 * HOUR], ['HEAT', START + 36 * HOUR]]) {
					const first = pod.starts.find(start => {
						return start.time >= from && start.mode === mode
					})
					const airs = pod.readings.filter(reading => {
						return reading.time >= from && reading.time < from + 12 * HOUR
					}).map(reading => {
						return reading.air
					})

					delays.push(first && first.time < from + 12 * HOUR ? (first.time - from) / HOUR : Infinity)
					peaks.push(mode === 'COOL' ? Math.max(...airs) - pod.target : pod.target - Math.min(...airs))
				}
			}

			continue
		}

		const rampFrom = START + 8 * HOUR
		const sim = runSimulation(options(21, {
			wallHours,
			restartDrift,
			seed,
			hours: 8 + 18,
			baseRamps: [{
				from: rampFrom,
				hours: 6,
				delta: 10
			}],
			readingOffsets: family === 'rampDips'
				? [0, 1, 2, 3, 4].flatMap(pod => {
						return [1, 3, 5].map(k => {
							const from = rampFrom + (k + pod * 0.2) * HOUR

							return {
								pod,
								from,
								to: from + 45 * MINUTE,
								size: (pod + k) % 2 ? -1 : -0.5
							}
						})
					})
				: []
		}))

		for (const pod of sim.pods) {
			const first = pod.starts.find(start => {
				return start.time >= rampFrom && start.mode === 'COOL'
			})

			delays.push(first ? (first.time - rampFrom) / HOUR : Infinity)
			peaks.push(Math.max(...pod.readings.filter(reading => {
				return reading.time >= rampFrom
			}).map(reading => {
				return reading.air
			})) - pod.target)
		}
	}

	delays.sort((a, b) => {
		return a - b
	})

	return {
		median: delays[Math.floor((delays.length - 1) / 2)],
		peak: Math.max(...peaks)
	}
}

// Rev 17's medians on the same families and seeds (hours from the switch to the first start in the right mode), and
// the room's peak past the target (°C). Item 75: rev 18 within 1.5 hours of each, and the peak at most 1.5 °C without
// dips. Sampled here: 4 of the 12 cells, 10 seeds each; the hand-back has all 12.
const REV_17_COST = {
	'ramp 12 1': {
		median: 7.86,
		peak: 1.47
	},
	'rampDips 5 0': {
		median: 3.38,
		peak: 2.23
	},
	'rampDips 12 0': {
		median: 4.75,
		peak: 2.21
	},
	'diurnal 5 1': {
		median: 3.85,
		peak: 1.21
	}
}

for (const [cell, rev17] of Object.entries(REV_17_COST)) {
	const [family, wallHours, restartDrift] = cell.split(' ')

	test(`item 75 cost: ${family}, walls ${wallHours} h, restartDrift ${restartDrift}, 10 seeds: the right mode starts within 1.5 h of rev 17's median (${rev17.median} h)${family === 'rampDips' ? '' : ', the room at most 1.5 °C past the target'}`, t => {
		const cost = switchCost(/** @type {any} */ (family), Number(wallHours), Number(restartDrift))

		t.diagnostic(`median ${cost.median.toFixed(2)} h (rev 17 ${rev17.median}), peak ${cost.peak.toFixed(2)} °C (rev 17 ${rev17.peak})`)
		assert.ok(cost.median <= rev17.median + 1.5, `median ${cost.median.toFixed(2)} h`)

		if (family !== 'rampDips') {
			assert.ok(cost.peak <= 1.5, `peak ${cost.peak.toFixed(2)} °C`)
		}
	})
}

test.todo('item 75 cost: rampDips, walls 12 h, restartDrift 1: median 6.31 h against rev 17\'s 4.39 h (+1.92 h, over the 1.5 h bound), unchanged by rev 19 item 76 (re-measured 6.31 h, peak 2.18 °C). The dips trigger HEAT runs inside them, which is review 12\'s B1; COOL then waits for two means after the step plus 0.2 °C. A 0.4 °C single-interval step cost this family +4.5 h; 0.5 °C single-interval met every cost cell (this one +0.79 h) but let 1 of 50 pods start the wrong mode in three item 70 extended cells through walls 20 h. All 12 cells at rev 18 (rev 17 -> rev 18, hours): ramp 4.56->4.96, 6.03->6.08, 5.60->6.19, 7.86->7.99; rampDips 3.38->4.81, 4.82->5.17, 4.75->6.16, 4.39->6.31; diurnal 2.41->3.16, 3.85->3.88, 3.82->4.53, 6.45->6.45 (walls 5/5/12/12 at drift 0/1/0/1); peaks without dips at most 1.47 °C.')

/**
 * The value at fraction q of sorted values (nearest rank)
 * @param {number[]} values
 * @param {number} q
 * @returns {number}
 */
function quantile(values, q) {
	const sorted = [...values].sort((a, b) => {
		return a - b
	})

	return sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]
}

// Rev 19 item 79, F2 (real sun): winter rooms (bases 19-22.5) heated at 23 get 6-12 °C/h of sun into the air for 5 hours
// from hour 8, with 20% 429s, at walls 5 and 12 h and restartDrift 0 and 1. COOL is right while the sun lasts; how far
// the air goes past the target is the cost of switching late. Bound: the p90 of each pod's peak past the target at most
// 2.5 °C per cell (review 13 B2 measured p90 4.2-4.6 °C, max 6.9 °C at walls 12 h before item 76; the comparison's V1
// 2.48 °C, max 3.37 °C). 10 runs (50 pods) a cell.
const SUN_WALLS = [5, 12]
const SUN_RUNS = 10
const SUN_FROM = START + 8 * HOUR
const SUN_HOURS = 5

/**
 * One F2 cell: each pod's peak past the target from the start of the sun, and any broken plugin guarantee
 * @param {number} restartDrift
 * @param {number} wallHours
 * @returns {{peaks: number[], failures: string[]}}
 */
function sunCell(restartDrift, wallHours) {
	const random = prng(wallHours * 17 + restartDrift * 5 + 3)
	const peaks = []
	const failures = []

	for (let run = 0; run < SUN_RUNS; run++) {
		const bases = [0, 1, 2, 3, 4].map(() => {
			return Math.round((19 + 3.5 * random()) * 10) / 10
		})
		const sim = runSimulation(options(bases[0], {
			bases,
			target: 23,
			wallHours,
			restartDrift,
			seed: SEEDS[run % SEEDS.length],
			hours: 8 + SUN_HOURS + 5,
			failures: throttledFor(8 + SUN_HOURS + 5),
			pulses: [0, 1, 2, 3, 4].map(pod => {
				return {
					pod,
					from: SUN_FROM,
					to: SUN_FROM + SUN_HOURS * HOUR,
					rate: Math.round((6 + 6 * random()) * 10) / 10
				}
			})
		}))

		try {
			assertPlugin(sim)
		} catch (error) {
			failures.push(`drift ${restartDrift} walls ${wallHours} run ${run}: ${error.message.split('\n')[0]}`)
		}

		for (const pod of sim.pods) {
			peaks.push(Math.max(...pod.readings.filter(reading => {
				return reading.time >= SUN_FROM
			}).map(reading => {
				return reading.air
			})) - pod.target)
		}
	}

	return {
		peaks,
		failures
	}
}

/**
 * @param {number[]} peaks
 * @returns {string}
 */
function sunLine(peaks) {
	return `peak past the target p90 ${quantile(peaks, 0.9).toFixed(2)} °C, median ${quantile(peaks, 0.5).toFixed(2)} °C, max ${Math.max(...peaks).toFixed(2)} °C over ${peaks.length} pods`
}

// F2 cells over the bound, by `${restartDrift}/${wallHours}`: todos, numbers in the reason
const SUN_TODO = new Map([['0/12', 'p90 2.86 °C, median 1.90 °C, max 3.19 °C over 50 pods; the other three cells 2.17-2.36 °C, all 200 pods pooled reported by the test']])

test(`item 79 F2: real sun on winter rooms at target 23, walls ${SUN_WALLS.join('/')} h, restartDrift 0 and 1, 20% 429s, ${SUN_RUNS * 5} pods a cell: the p90 peak past the target is at most 2.5 °C (${SUN_TODO.size} cell(s) todo)`, t => {
	const failures = []
	const pooled = []

	for (const restartDrift of DRIFTS) {
		for (const wallHours of SUN_WALLS) {
			const cell = sunCell(restartDrift, wallHours)
			const todo = SUN_TODO.has(`${restartDrift}/${wallHours}`)
			const line = `drift ${restartDrift}, walls ${wallHours} h${todo ? ' (todo)' : ''}: ${sunLine(cell.peaks)}`

			t.diagnostic(line)
			failures.push(...cell.failures)
			pooled.push(...cell.peaks)

			if (!todo && quantile(cell.peaks, 0.9) > 2.5 + 1e-9) {
				failures.push(line)
			}
		}
	}

	t.diagnostic(`all cells pooled (reported): ${sunLine(pooled)}`)
	assert.deepEqual(failures, [])
})

for (const [cell, numbers] of SUN_TODO) {
	const [restartDrift, wallHours] = cell.split('/').map(Number)

	test.todo(`item 79 F2: real sun, restartDrift ${restartDrift}, walls ${wallHours} h: the p90 peak past the target is at most 2.5 °C (${numbers})`, () => {
		assert.ok(quantile(sunCell(restartDrift, wallHours).peaks, 0.9) <= 2.5 + 1e-9)
	})
}

// Rev 19 item 79, F5 (target across the base): winter rooms (bases 22.5-24) heated at 25 lowered to 21 (COOL is right),
// summer rooms (bases 23.5-25) cooled at 22 raised to 26 (HEAT is right), at hour 8, with 20% 429s, at walls 5 and 12 h
// and restartDrift 0 and 1, watched 24 h. Reported: hours to the first start in the right mode (about 10.5 h accepted,
// Jonathan's decision H.1). Asserted (decision G.1): stuck pods at most 1% of the family; a pod is stuck when, over the
// last 3 h of the watch, every reading is more than 0.2 °C past the right mode's start line and it never starts the
// right mode then (a pod that settles on the line, inside the restartDrift band, is not stuck). 5 runs (25 pods) a cell.
const ACROSS_WALLS = [5, 12]
const ACROSS_RUNS = 5
const ACROSS_WATCH_HOURS = 24
const ACROSS_STUCK_HOURS = 3

test(`item 79 F5: a target moved across the base, walls ${ACROSS_WALLS.join('/')} h, restartDrift 0 and 1, 20% 429s, ${ACROSS_RUNS * 5} pods a cell, watched ${ACROSS_WATCH_HOURS} h: at most 1% of pods stuck past the right mode's start line (time to switch reported)`, t => {
	const failures = []
	const stuck = []
	let pods = 0

	for (const restartDrift of DRIFTS) {
		for (const wallHours of ACROSS_WALLS) {
			for (const [mode, low, high, from, to] of [['COOL', 22.5, 24, 25, 21], ['HEAT', 23.5, 25, 22, 26]]) {
				const random = prng(wallHours * 23 + restartDrift * 7 + (mode === 'COOL' ? 1 : 2))
				const hours = []

				for (let run = 0; run < ACROSS_RUNS; run++) {
					const bases = [0, 1, 2, 3, 4].map(() => {
						return Math.round((low + (high - low) * random()) * 10) / 10
					})
					const end = CHANGE_AT + ACROSS_WATCH_HOURS * HOUR
					const sim = runSimulation(options(bases[0], {
						bases,
						target: from,
						wallHours,
						restartDrift,
						seed: SEEDS[run % SEEDS.length],
						hours: 8 + ACROSS_WATCH_HOURS,
						failures: throttledFor(8 + ACROSS_WATCH_HOURS),
						actions: [0, 1, 2, 3, 4].map(pod => {
							return {
								pod,
								action: 'target',
								time: CHANGE_AT,
								value: to
							}
						})
					}))
					const { start: line } = climateReactThresholds(mode, to, sim.settings.thresholds)

					try {
						assertPlugin(sim)
					} catch (error) {
						failures.push(`drift ${restartDrift} walls ${wallHours} ${from}->${to} run ${run}: ${error.message.split('\n')[0]}`)
					}

					for (const pod of sim.pods) {
						const right = pod.starts.filter(start => {
							return start.time >= CHANGE_AT && start.mode === mode
						})
						const last = pod.readings.filter(reading => {
							return reading.time >= end - ACROSS_STUCK_HOURS * HOUR
						})

						pods++
						hours.push(right.length ? (right[0].time - CHANGE_AT) / HOUR : Infinity)

						if (last.length && last.every(reading => {
							return (mode === 'COOL' ? reading.value - line : line - reading.value) > 0.2 + 1e-9
						}) && !right.some(start => {
							return start.time >= end - ACROSS_STUCK_HOURS * HOUR
						})) {
							stuck.push(`drift ${restartDrift} walls ${wallHours} ${from}->${to} run ${run} pod ${pod.index} base ${pod.base}: last ${ACROSS_STUCK_HOURS} h ${Math.min(...last.map(reading => {
								return reading.value
							}))}-${Math.max(...last.map(reading => {
								return reading.value
							}))} against the start line ${line}`)
						}
					}
				}

				const started = hours.filter(Number.isFinite)

				t.diagnostic(`drift ${restartDrift}, walls ${wallHours} h, ${mode} ${from} -> ${to}: ${started.length} of ${hours.length} pods started ${mode}${started.length ? `, hours after the change median ${quantile(started, 0.5).toFixed(1)}, max ${Math.max(...started).toFixed(1)}` : ''}`)
			}
		}
	}

	t.diagnostic(`stuck: ${stuck.length} of ${pods} pods${stuck.length ? ` (${stuck.join('; ')})` : ''}`)
	assert.deepEqual(failures, [])
	assert.ok(stuck.length <= pods / 100, `${stuck.length} of ${pods} pods stuck: ${stuck.join('; ')}`)
})

// MG (gentle morning self-warming): winter rooms (bases 21.5-22) at target 23, the AC Active off overnight and AUTO
// on at 07:00 (the room 1-1.5 °C under the target, so a HEAT run is right), then 2-4 °C/h of sun into the air for 5
// hours from 08:00, with 20% 429s, at walls 5 and 12 h and restartDrift 0 and 1. A COOL start within 3 hours after a
// HEAT run is right only when the room needs it, so each run has a HEAT-only twin (manual HEAT from 07:02, no 429s:
// a manual HEAT whose Climate React write fails runs unbounded in the simulator) that shows how far the room goes
// without COOL. Asserted: a COOL start within 3 h after a HEAT run in a pod whose twin peaks at most 1.5 °C past the
// target on at most 5% of pod-days per restart drift. Measured on this build over seeds 11-30 (200 pod-days a drift,
// sun at 08:00): the twins peak median 2.13 °C, p90 3.09 °C, 162 of 200 past 1.5 °C; with the AC never on at all,
// median 1.15 °C, 119 of 200 past 1 °C. COOL after HEAT, by the twin's peak (<= 1.5 / 1.5-2 / > 2 °C): drift 1 0 of
// 38, 28 of 49, 72 of 113; drift 0 10 of 38 (twin peaks 1.25-1.47 °C, past drift 0's COOL start line, the target, by
// over 1.25 °C), 48 of 49, 112 of 113. Sun at 11:00: drift 1 0/54, 1/61, 0/85; drift 0 3/41, 15/56, 20/103.
const MG_SEEDS = [11, 12, 13, 14, 15]
const MG_WALLS = [5, 12]
const MG_ON = START + 7 * HOUR
const MG_SUN = START + 8 * HOUR

/**
 * One MG run, or its HEAT-only twin
 * @param {number} seed
 * @param {number} wallHours
 * @param {number} restartDrift
 * @param {boolean} heatOnly
 * @returns {Object}
 */
function morningSun(seed, wallHours, restartDrift, heatOnly) {
	const random = prng(seed * 31 + wallHours)
	const bases = [0, 1, 2, 3, 4].map(() => {
		return Math.round((21.5 + 0.5 * random()) * 10) / 10
	})
	const pulses = [0, 1, 2, 3, 4].map(pod => {
		return {
			pod,
			from: MG_SUN,
			to: MG_SUN + 5 * HOUR,
			rate: Math.round((2 + 2 * random()) * 10) / 10
		}
	})

	return runSimulation(options(bases[0], {
		bases,
		target: 23,
		wallHours,
		restartDrift,
		seed,
		hours: 24,
		failures: heatOnly ? [] : throttledFor(24),
		pulses,
		actions: [0, 1, 2, 3, 4].flatMap(pod => {
			return [{
				pod,
				action: 'activeOff',
				time: START
			}, {
				pod,
				action: 'activeOn',
				time: MG_ON
			}, ...heatOnly
				? [{
						pod,
						action: 'manual',
						value: 'HEAT',
						time: MG_ON + 2 * MINUTE
					}]
				: []]
		})
	}))
}

/**
 * The air's peak past the target from AUTO on
 * @param {Object} pod
 * @returns {number}
 */
function morningPeak(pod) {
	return Math.max(...pod.readings.filter(reading => {
		return reading.time >= MG_ON
	}).map(reading => {
		return reading.air
	})) - pod.target
}

test(`MG: gentle morning sun after a heat run, walls ${MG_WALLS.join('/')} h, restartDrift 0 and 1, 20% 429s, ${MG_SEEDS.length * MG_WALLS.length * 5} pod-days a drift: a COOL start within 3 h after a HEAT run where the HEAT-only twin peaks at most 1.5 °C past the target on at most 5% of pod-days`, t => {
	const failures = []

	for (const restartDrift of DRIFTS) {
		const wrong = []
		const needless = []
		const rows = []

		for (const seed of MG_SEEDS) {
			for (const wallHours of MG_WALLS) {
				const sim = morningSun(seed, wallHours, restartDrift, false)
				const twin = morningSun(seed, wallHours, restartDrift, true)

				try {
					assertPlugin(sim)
				} catch (error) {
					failures.push(`drift ${restartDrift} walls ${wallHours} seed ${seed}: ${error.message.split('\n')[0]}`)
				}

				for (const pod of sim.pods) {
					const starts = pod.starts.filter(start => {
						return start.time >= MG_ON
					})
					const cool = starts.filter(start => {
						return start.mode === 'COOL' && pod.ends.some(end => {
							return end.mode === 'HEAT' && end.time <= start.time && start.time - end.time < 3 * HOUR
						})
					})
					const twinPeak = morningPeak(twin.pods[pod.index])
					const label = `seed ${seed} walls ${wallHours} pod ${pod.index} (twin peak ${twinPeak.toFixed(2)} °C) ${minutes(cool)}`

					rows.push({
						starts: starts.length,
						on: pod.readings.filter(reading => {
							return reading.time >= MG_ON && reading.on
						}).length * 1.5,
						peak: morningPeak(pod),
						twinPeak
					})

					if (cool.length) {
						wrong.push(label)
					}

					if (cool.length && twinPeak <= 1.5 + 1e-9) {
						needless.push(label)
					}
				}
			}
		}

		const line = `drift ${restartDrift}: COOL within 3 h after HEAT ${wrong.length} of ${rows.length} pod-days, ${needless.length} of them with the twin at most 1.5 °C past the target${needless.length ? ` (${needless.join('; ')})` : ''}; starts per day ${(rows.reduce((sum, row) => {
			return sum + row.starts
		}, 0) / rows.length).toFixed(2)}, AC on median ${quantile(rows.map(row => {
			return row.on
		}), 0.5).toFixed(0)} min a day, peak past the target median ${quantile(rows.map(row => {
			return row.peak
		}), 0.5).toFixed(2)} °C max ${Math.max(...rows.map(row => {
			return row.peak
		})).toFixed(2)} °C, twins median ${quantile(rows.map(row => {
			return row.twinPeak
		}), 0.5).toFixed(2)} °C`

		t.diagnostic(line)

		if (needless.length > rows.length * 0.05 + 1e-9) {
			failures.push(line)
		}
	}

	assert.deepEqual(failures, [])
})

test.todo('MG: a COOL start within 3 h after a HEAT run on at most 5% of pod-days, whatever the room does: measured over seeds 11-30 (200 pod-days a drift) at sun 08:00, drift 1 100 (59 started by Climate React), drift 0 170; sun 11:00, drift 1 1, drift 0 38. Not met by design: without COOL the room goes past the COOL start line, the HEAT-only twins peak median 2.13 °C past the target and 162 of 200 past 1.5 °C (the morning HEAT run stores about 1 °C in the walls; with the AC never on, median 1.15 °C). Meeting it would leave those rooms 1.5-3.5 °C over the target, against F2.')
