// Rev 20 item 86: each room's time constant, learned from its long AC-off stretches. Kept apart from
// autoSimulation.test.js so the two files run side by side (the suite's time is the longer of the two).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { roomTau } from '../homekit/baseTemperature.js'
import {
	effectiveTau, gapViolations, HOUR, MINUTE, prng, sendsAfterActiveOff, simulate, START
} from './autoSimulator.js'

const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]

/**
 * Simulation options as autoSimulation.test.js builds them, around pod 0's base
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
		armForces: {
			off: true,
			start: false
		},
		pulses: [],
		doors: [],
		missed: [],
		outages: [],
		actions: [],
		repeatClimateReactAction: 0,
		coupling: null,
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

/**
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

/**
 * What the plugin guarantees in every scenario (as autoSimulation.test.js asserts it), as a list of broken ones
 * @param {Object} sim
 * @returns {string[]}
 */
function brokenGuarantees(sim) {
	return sim.pods.flatMap(pod => {
		return [
			gapViolations(pod, ['plugin']).length ? `pod ${pod.index}: plugin started within the gap` : null,
			sendsAfterActiveOff(pod).length ? `pod ${pod.index}: sent after a user Active off` : null,
			pod.lateStarts.length ? `pod ${pod.index}: ARMED did not start within one refresh once past start` : null
		].filter(entry => {
			return entry !== null
		})
	})
}

/**
 * Pods that started the mode other than `mode` from `from`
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
		return `pod ${pod.index} base ${pod.base}`
	})
}

// The learning warm-up: two days with the AC off (HomeKit Active off) 00:00-06:00 and 08:00-17:00, AUTO otherwise
// (asleep with the AC off, away at work). Steady AUTO cycling alone leaves AC-off stretches of 1-1.6 h, under the 2 h a
// fit needs. Then the F5 target change at 00:00 of day 3, watched 24 h.
const WARMUP_HOURS = 48
const OFF_WINDOWS = [[0, 6], [8, 17]]
const LEARN_WALLS = [5, 8, 12, 20]
const LEARN_RUNS = 2
const LEARN_AT = START + WARMUP_HOURS * HOUR
const LEARN_WATCH_HOURS = 24
// F5 learned: time to the right mode's first start, the median of each wall time's pods (both seasons) under 3 h.
// Measured on this build: 0.9, 1.1, 2.5 and 1.3 h at walls 5, 8, 12 and 20 h; the same runs with learning switched off
// 12.8, 13.8, 11.5 and 5.5 h. At walls 20 h few rooms learn before the change; most get their third fit from the
// stretch after it.
const LEARNED_SWITCH_HOURS = 3

/**
 * The warm-up's Active off and on actions for all five pods
 * @returns {Object[]}
 */
function warmup() {
	return [0, 1].flatMap(day => {
		return OFF_WINDOWS.flatMap(([off, on]) => {
			return [0, 1, 2, 3, 4].flatMap(pod => {
				return [{
					pod,
					action: 'activeOff',
					time: START + (day * 24 + off) * HOUR + (off === 0 && day === 0 ? MINUTE : 0)
				}, {
					pod,
					action: 'activeOn',
					time: START + (day * 24 + on) * HOUR
				}]
			})
		})
	})
}

let learnedRuns = null

/**
 * The F5 family after the warm-up, restartDrift 0 (the live setting), 20% 429s: winter rooms (bases 22.5-24) heated
 * at 25 lowered to 21 (COOL is right), summer rooms (bases 23.5-25) cooled at 22 raised to 26 (HEAT is right). Run once.
 * @returns {Map<number, {hours: number[], taus: (null|number)[], broken: string[], wrong: string[]}>}
 */
function learnedFamily() {
	if (learnedRuns) {
		return learnedRuns
	}

	learnedRuns = new Map()

	for (const wallHours of LEARN_WALLS) {
		const cell = {
			hours: [],
			taus: [],
			broken: [],
			wrong: []
		}

		for (const [mode, low, high, from, to] of [['COOL', 22.5, 24, 25, 21], ['HEAT', 23.5, 25, 22, 26]]) {
			const random = prng(wallHours * 23 + (mode === 'COOL' ? 1 : 2))

			for (let run = 0; run < LEARN_RUNS; run++) {
				const bases = [0, 1, 2, 3, 4].map(() => {
					return Math.round((low + (high - low) * random()) * 10) / 10
				})
				const sim = simulate(options(bases[0], {
					bases,
					target: from,
					wallHours,
					restartDrift: 0,
					seed: SEEDS[run],
					hours: WARMUP_HOURS + LEARN_WATCH_HOURS,
					failures: throttledFor(WARMUP_HOURS + LEARN_WATCH_HOURS),
					actions: [...warmup(), ...[0, 1, 2, 3, 4].map(pod => {
						return {
							pod,
							action: 'target',
							time: LEARN_AT,
							value: to
						}
					})]
				}))

				cell.broken.push(...brokenGuarantees(sim).map(entry => {
					return `${mode} run ${run} ${entry}`
				}))
				cell.wrong.push(...wrongModePods(sim, mode, LEARN_AT).map(entry => {
					return `${mode} run ${run} ${entry}`
				}))

				for (const pod of sim.pods) {
					const right = pod.starts.find(start => {
						return start.time >= LEARN_AT && start.mode === mode
					})
					const tau = roomTau(pod.memory.tauFits.filter(fit => {
						return fit.time <= LEARN_AT
					}))

					cell.hours.push(right ? (right.time - LEARN_AT) / HOUR : Infinity)
					cell.taus.push(tau.learned ? tau.hours : null)
				}
			}
		}

		learnedRuns.set(wallHours, cell)
	}

	return learnedRuns
}

/**
 * @param {number} wallHours
 * @returns {string}
 */
function learnedLine(wallHours) {
	const cell = learnedFamily().get(wallHours)
	const learned = cell.taus.filter(tau => {
		return tau !== null
	})
	const split = cell.hours.filter((_, index) => {
		return cell.taus[index] !== null
	})
	const rest = cell.hours.filter((_, index) => {
		return cell.taus[index] === null
	})

	return `walls ${wallHours} h (true tau ${effectiveTau(wallHours).toFixed(1)} h): learned by the change ${learned.length} of ${cell.taus.length} pods${learned.length ? `, tau median ${quantile(learned, 0.5).toFixed(1)} h (${Math.min(...learned).toFixed(1)}-${Math.max(...learned).toFixed(1)})` : ''}; hours to the right mode median ${quantile(cell.hours, 0.5).toFixed(1)}, p90 ${quantile(cell.hours, 0.9).toFixed(1)}${split.length ? `; learned pods median ${quantile(split, 0.5).toFixed(1)}` : ''}${rest.length ? `, not learned median ${quantile(rest, 0.5).toFixed(1)}` : ''}`
}

// Wall times whose F5 median misses the bound: todos, numbers in the reason
const LEARNED_TODO = new Map([])

test(`item 86: F5 after a 2-day learning warm-up, restartDrift 0, 20% 429s, ${LEARN_RUNS * 10} pods a wall time: the plugin keeps its guarantees and no pod starts the wrong mode`, t => {
	const failures = []

	for (const wallHours of LEARN_WALLS) {
		const cell = learnedFamily().get(wallHours)

		t.diagnostic(learnedLine(wallHours))
		failures.push(...cell.broken, ...cell.wrong.map(entry => {
			return `walls ${wallHours} wrong mode: ${entry}`
		}))
	}

	assert.deepEqual(failures, [])
})

for (const wallHours of LEARN_WALLS.filter(walls => {
	return !LEARNED_TODO.has(walls)
})) {
	test(`item 86: F5 after learning, walls ${wallHours} h: the right mode starts within ${LEARNED_SWITCH_HOURS} h of the target change (median)`, () => {
		assert.ok(quantile(learnedFamily().get(wallHours).hours, 0.5) < LEARNED_SWITCH_HOURS, learnedLine(wallHours))
	})
}

for (const [wallHours, numbers] of LEARNED_TODO) {
	test.todo(`item 86: F5 after learning, walls ${wallHours} h: the right mode starts within ${LEARNED_SWITCH_HOURS} h of the target change (median) (${numbers})`, () => {
		assert.ok(quantile(learnedFamily().get(wallHours).hours, 0.5) < LEARNED_SWITCH_HOURS)
	})
}

test('item 86: the learned time constant matches the simulated room\'s (walls 5-12 h: median within 20%, every pod within 50%)', () => {
	for (const wallHours of LEARN_WALLS.filter(walls => {
		return walls <= 12
	})) {
		const learned = learnedFamily().get(wallHours).taus.filter(tau => {
			return tau !== null
		})
		const truth = effectiveTau(wallHours)

		assert.ok(learned.length >= 10, learnedLine(wallHours))
		assert.ok(Math.abs(Math.log(quantile(learned, 0.5) / truth)) < Math.log(1.2), learnedLine(wallHours))
		assert.ok(learned.every(tau => {
			return Math.abs(Math.log(tau / truth)) < Math.log(1.5)
		}), learnedLine(wallHours))
	}
})

// Item 55 with the time constant learned: the target change families of autoSimulation.test.js (no room's base crosses
// its new target, so any start in the other mode is wrong), every room starting with its time constant learned at the
// truth, or 30% under it (the warm-up's fits read 5-10% low). 1 seed a cell.
const TARGET_CHANGES = [['HEAT', 25, 21], ['HEAT', 25, 22], ['HEAT', 25, 23], ['COOL', 22, 24], ['COOL', 22, 25], ['COOL', 22, 27]]
const CHANGE_WALLS = [5, 12, 20]
const CHANGE_AT = START + 8 * HOUR
const CHANGE_WATCH_HOURS = 26
const TAU_READINGS = [1, 0.7]

test(`item 86: item 55 with the time constant learned (at the truth and 30% under), walls ${CHANGE_WALLS.join('/')} h: no pod starts the other mode after a target change`, t => {
	const failures = []

	for (const [index, [wallHours, [mode, from, to], reading]] of CHANGE_WALLS.flatMap(walls => {
		return TARGET_CHANGES.flatMap(change => {
			return TAU_READINGS.map(factor => {
				return [walls, change, factor]
			})
		})
	}).entries()) {
		const seed = SEEDS[index % SEEDS.length]
		const sim = simulate(options(mode === 'HEAT' ? 17 : 30, {
			target: from,
			wallHours,
			seed,
			hours: 8 + CHANGE_WATCH_HOURS,
			learnedTau: effectiveTau(wallHours) * reading,
			actions: [0, 1, 2, 3, 4].map(pod => {
				return {
					pod,
					action: 'target',
					time: CHANGE_AT,
					value: to
				}
			})
		}))
		const wrong = wrongModePods(sim, mode, CHANGE_AT)
		const label = `walls ${wallHours} h, tau x${reading}, ${mode} ${from} -> ${to} (seed ${seed})`

		if (wrong.length) {
			t.diagnostic(`${label}: ${wrong.join('; ')}`)
		}

		failures.push(...brokenGuarantees(sim).map(entry => {
			return `${label}: ${entry}`
		}), ...wrong.map(entry => {
			return `${label}: wrong mode ${entry}`
		}))
	}

	assert.deepEqual(failures, [])
})

// F2 (real sun) with the time constant learned at the truth: as autoSimulation.test.js's item 79 F2, restartDrift 0 and
// 1, walls 5 and 12 h, 10 runs a cell; the p90 peak past the target at most 2.5 °C, or no worse than the same cell
// unlearned (the unlearned 0/12 cell is a todo at p90 2.86 °C there)
const SUN_WALLS = [5, 12]
const SUN_RUNS = 10
const SUN_FROM = START + 8 * HOUR
const SUN_HOURS = 5
const SUN_BOUND = 2.5

/**
 * One F2 cell's peaks past the target, with the time constant learned at `learnedTau` (null: not learned)
 * @param {number} restartDrift
 * @param {number} wallHours
 * @param {null|number} learnedTau
 * @returns {{peaks: number[], broken: string[]}}
 */
function sunCell(restartDrift, wallHours, learnedTau) {
	const random = prng(wallHours * 17 + restartDrift * 5 + 3)
	const peaks = []
	const broken = []

	for (let run = 0; run < SUN_RUNS; run++) {
		const bases = [0, 1, 2, 3, 4].map(() => {
			return Math.round((19 + 3.5 * random()) * 10) / 10
		})
		const sim = simulate(options(bases[0], {
			bases,
			target: 23,
			wallHours,
			restartDrift,
			seed: SEEDS[run % SEEDS.length],
			hours: 8 + SUN_HOURS + 5,
			failures: throttledFor(8 + SUN_HOURS + 5),
			learnedTau,
			pulses: [0, 1, 2, 3, 4].map(pod => {
				return {
					pod,
					from: SUN_FROM,
					to: SUN_FROM + SUN_HOURS * HOUR,
					rate: Math.round((6 + 6 * random()) * 10) / 10
				}
			})
		}))

		broken.push(...brokenGuarantees(sim).map(entry => {
			return `drift ${restartDrift} walls ${wallHours} run ${run}: ${entry}`
		}))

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
		broken
	}
}

test(`item 86: F2 real sun with the time constant learned, walls ${SUN_WALLS.join('/')} h, restartDrift 0 and 1, 20% 429s, ${SUN_RUNS * 5} pods a cell: the p90 peak past the target at most ${SUN_BOUND} °C (or no worse than unlearned)`, t => {
	const failures = []

	for (const restartDrift of [0, 1]) {
		for (const wallHours of SUN_WALLS) {
			const learned = sunCell(restartDrift, wallHours, effectiveTau(wallHours))
			const unlearned = sunCell(restartDrift, wallHours, null)
			const p90 = quantile(learned.peaks, 0.9)
			const before = quantile(unlearned.peaks, 0.9)
			const line = `drift ${restartDrift}, walls ${wallHours} h: peak past the target p90 ${p90.toFixed(2)} °C (unlearned ${before.toFixed(2)}), median ${quantile(learned.peaks, 0.5).toFixed(2)} °C (${quantile(unlearned.peaks, 0.5).toFixed(2)}), max ${Math.max(...learned.peaks).toFixed(2)} °C over ${learned.peaks.length} pods`

			t.diagnostic(line)
			failures.push(...learned.broken)

			if (p90 > Math.max(SUN_BOUND, before) + 1e-9) {
				failures.push(line)
			}
		}
	}

	assert.deepEqual(failures, [])
})

// MG (gentle morning sun after a heat run) with the time constant learned at the truth: as autoSimulation.test.js's MG,
// seeds 11-15, walls 5 and 12 h, restartDrift 0 and 1: a COOL start within 3 h after a HEAT run in a pod whose HEAT-only
// twin peaks at most 1.5 °C past the target on at most 5% of pod-days
const MG_SEEDS = [11, 12, 13, 14, 15]
const MG_WALLS = [5, 12]
const MG_ON = START + 7 * HOUR
const MG_SUN = START + 8 * HOUR

/**
 * One MG run, or its HEAT-only twin, with the time constant learned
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

	return simulate(options(bases[0], {
		bases,
		target: 23,
		wallHours,
		restartDrift,
		seed,
		hours: 24,
		failures: heatOnly ? [] : throttledFor(24),
		learnedTau: effectiveTau(wallHours),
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

test(`item 86: MG with the time constant learned, walls ${MG_WALLS.join('/')} h, restartDrift 0 and 1, 20% 429s, ${MG_SEEDS.length * MG_WALLS.length * 5} pod-days a drift: a needless COOL within 3 h after a HEAT run on at most 5% of pod-days`, t => {
	const failures = []

	for (const restartDrift of [0, 1]) {
		const wrong = []
		const needless = []
		let podDays = 0

		for (const seed of MG_SEEDS) {
			for (const wallHours of MG_WALLS) {
				const sim = morningSun(seed, wallHours, restartDrift, false)
				const twin = morningSun(seed, wallHours, restartDrift, true)

				failures.push(...brokenGuarantees(sim).map(entry => {
					return `drift ${restartDrift} walls ${wallHours} seed ${seed}: ${entry}`
				}))

				for (const pod of sim.pods) {
					const cool = pod.starts.filter(start => {
						return start.time >= MG_ON && start.mode === 'COOL' && pod.ends.some(end => {
							return end.mode === 'HEAT' && end.time <= start.time && start.time - end.time < 3 * HOUR
						})
					})
					const twinPeak = Math.max(...twin.pods[pod.index].readings.filter(reading => {
						return reading.time >= MG_ON
					}).map(reading => {
						return reading.air
					})) - pod.target
					const label = `seed ${seed} walls ${wallHours} pod ${pod.index} (twin peak ${twinPeak.toFixed(2)} °C)`

					podDays++

					if (cool.length) {
						wrong.push(label)
					}

					if (cool.length && twinPeak <= 1.5 + 1e-9) {
						needless.push(label)
					}
				}
			}
		}

		const line = `drift ${restartDrift}: COOL within 3 h after HEAT ${wrong.length} of ${podDays} pod-days, ${needless.length} of them with the twin at most 1.5 °C past the target${needless.length ? ` (${needless.join('; ')})` : ''}`

		t.diagnostic(line)

		if (needless.length > podDays * 0.05 + 1e-9) {
			failures.push(line)
		}
	}

	assert.deepEqual(failures, [])
})
