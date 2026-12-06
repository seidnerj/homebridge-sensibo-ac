/**
 * Item 90: AUTO's settings in combination (CLAUDE.md's simulation rule). autoFanSpeed (manual at low, manual at high,
 * quiet, fast) x restartDrift (0, 1) x overshoot (1, 2) x sharedOutdoorUnit (off, on) x force-off (armed, log-only),
 * across the main families of autoSimulation.test.js: W (a winter house, item 49), S (steady rooms), MG (morning sun
 * after heat), X (F5, a target moved across the base), F2 (real sun), F4 (item 55, target changes) and LS (a lost IR
 * stop). The live config (manual at high, restartDrift 0, overshoot 1, sharedOutdoorUnit off, force-off armed) and every
 * one-setting-changed neighbor run each family's seeds as autoSimulation.test.js does (F4 sampled, see F4_WALLS); the
 * rest is covered pairwise (every pair of setting values in some cell) with sampled seeds. Every cell checks the
 * family's existing bound; a bound a cell misses is a todo with its numbers (MATRIX_TODO), never a looser bound. The
 * full table goes out as diagnostics, with the cases the parked features target (short-term run, outdoor model).
 * MG, X, F2 and F4 also run the house's own rooms (HOUSE_ROOMS).
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { climateReactThresholds } from '../homekit/climateReactThresholds.js'
import {
	HOUR, HOUSE_ROOMS, prng, simulate, START
} from './autoSimulator.js'
import {
	assertForcedOffBound, assertLoop, assertNoFalseForces, assertPlugin, lostStopCost, quantile, shareWithin, throttledFor
} from './simulationChecks.js'

// A pod reading every 90 s
const READING_MINUTES = 1.5
// Noise per AC-on minute by fan level; each start counts as one more
const FAN_WEIGHT = {
	low: 1,
	medium: 2,
	high: 3
}
const FANS = {
	'manual low': {
		autoFanSpeed: 'manual',
		userLevel: 'low'
	},
	'manual high': {
		autoFanSpeed: 'manual',
		userLevel: 'high'
	},
	'quiet': {
		autoFanSpeed: 'quiet',
		userLevel: 'high'
	},
	'fast': {
		autoFanSpeed: 'fast',
		userLevel: 'high'
	}
}
// The house as configured (5 Dec): the fans where the user left them (high: the power the simulator was calibrated at)
const LIVE = {
	fan: 'manual high',
	restartDrift: 0,
	overshoot: 1,
	sharedOutdoorUnit: false,
	forceOff: true
}
const OTHER_VALUES = {
	restartDrift: 1,
	overshoot: 2,
	sharedOutdoorUnit: true,
	forceOff: false
}
const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]

/**
 * @param {Object} cell
 * @returns {string}
 */
function cellLabel(cell) {
	return `${cell.fan}, drift ${cell.restartDrift}, overshoot ${cell.overshoot}, shared ${cell.sharedOutdoorUnit ? 'on' : 'off'}, force-off ${cell.forceOff ? 'armed' : 'log-only'}`
}

/**
 * @param {Object} a
 * @param {Object} b
 * @returns {boolean}
 */
function sameSettings(a, b) {
	return ['fan', ...Object.keys(OTHER_VALUES)].every(key => {
		return a[key] === b[key]
	})
}

const NEIGHBORS = [
	LIVE,
	...Object.keys(FANS).filter(fan => {
		return fan !== LIVE.fan
	}).map(fan => {
		return {
			...LIVE,
			fan
		}
	}),
	...Object.entries(OTHER_VALUES).map(([key, value]) => {
		return {
			...LIVE,
			[key]: value
		}
	})
].map(cell => {
	return {
		...cell,
		full: true
	}
})
// Pairwise rest: each fan takes one even-weight pattern over the four two-valued settings and its complement (1: the
// other value), so every fan meets both values of each setting and the eight patterns hold every pair of the four
const PATTERNS = ['0000', '0011', '0101', '0110']
const PAIRWISE = Object.keys(FANS).flatMap((fan, index) => {
	const pattern = PATTERNS[index]
	const complement = [...pattern].map(bit => {
		return bit === '1' ? '0' : '1'
	}).join('')

	return [pattern, complement].map(bits => {
		return {
			fan,
			restartDrift: bits[0] === '1' ? OTHER_VALUES.restartDrift : LIVE.restartDrift,
			overshoot: bits[1] === '1' ? OTHER_VALUES.overshoot : LIVE.overshoot,
			sharedOutdoorUnit: bits[2] === '1' ? OTHER_VALUES.sharedOutdoorUnit : LIVE.sharedOutdoorUnit,
			forceOff: bits[3] === '1' ? OTHER_VALUES.forceOff : LIVE.forceOff,
			full: false
		}
	})
}).filter(cell => {
	return !NEIGHBORS.some(neighbor => {
		return sameSettings(neighbor, cell)
	})
})
const CELLS = [...NEIGHBORS, ...PAIRWISE]

/**
 * Simulation options for a cell, around pod 0's base, as autoSimulation.test.js's options() builds them
 * @param {Object} cell
 * @param {number} base
 * @param {Object} overrides
 * @returns {import('./autoSimulator.js').SimOptions}
 */
function cellOptions(cell, base, overrides) {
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
			off: cell.forceOff,
			start: false
		},
		pulses: [],
		doors: [],
		missed: [],
		outages: [],
		actions: [],
		repeatClimateReactAction: 0,
		coupling: null,
		sharedOutdoorUnit: cell.sharedOutdoorUnit,
		restartDrift: cell.restartDrift,
		overshoot: cell.overshoot,
		fan: FANS[cell.fan],
		...overrides
	}
}

/**
 * Seeds for a cell: all of `full` for a full cell, else `sampled` of them rotating with the cell
 * @param {Object} cell
 * @param {number[]} full
 * @param {number} sampled
 * @returns {number[]}
 */
function seedsFor(cell, full, sampled) {
	if (cell.full) {
		return full
	}

	const offset = CELLS.indexOf(cell) * sampled

	return Array.from({ length: Math.min(sampled, full.length) }, (_, k) => {
		return full[(offset + k) % full.length]
	})
}

/**
 * @typedef {Object} Tally
 * @property {number} podDays
 * @property {number} starts
 * @property {number} onMinutes
 * @property {number} noise
 * @property {number} distance  sum of |air - target| over AUTO readings
 * @property {number} readings  AUTO readings
 * @property {number} offMinutes  AUTO minutes more than 1.5 °C from the target
 * @property {number} wrong     wrong-mode starts, where the family defines them
 */

/**
 * @returns {Tally}
 */
function emptyTally() {
	return {
		podDays: 0,
		starts: 0,
		onMinutes: 0,
		noise: 0,
		distance: 0,
		readings: 0,
		offMinutes: 0,
		wrong: 0
	}
}

/**
 * Adds a simulation's pods to a tally
 * @param {Tally} tally
 * @param {Object} sim
 * @param {number} hours
 * @param {number} wrong
 */
function count(tally, sim, hours, wrong) {
	for (const pod of sim.pods) {
		const on = pod.readings.filter(reading => {
			return reading.on
		})

		tally.podDays += hours / 24
		tally.starts += pod.starts.length
		tally.onMinutes += on.length * READING_MINUTES
		tally.noise += pod.starts.length + on.reduce((sum, reading) => {
			return sum + READING_MINUTES * FAN_WEIGHT[reading.fanLevel]
		}, 0)

		for (const reading of pod.readings) {
			if (!reading.auto) {
				continue
			}

			const distance = Math.abs(reading.air - reading.target)

			tally.readings++
			tally.distance += distance
			tally.offMinutes += distance > 1.5 ? READING_MINUTES : 0
		}
	}

	tally.wrong += wrong
}

/**
 * @param {Tally} tally
 * @param {Tally} more
 */
function merge(tally, more) {
	for (const key of Object.keys(tally)) {
		tally[key] += more[key]
	}
}

/**
 * @param {Tally} tally
 * @param {boolean} hasWrong
 * @returns {string}
 */
function tallyLine(tally, hasWrong) {
	const perDay = value => {
		return (value / tally.podDays).toFixed(1)
	}

	return `starts/d ${perDay(tally.starts)} | on min/d ${perDay(tally.onMinutes)} | noise/d ${perDay(tally.noise)} | mean dist ${(tally.distance / tally.readings).toFixed(2)} °C | >1.5 °C min/d ${perDay(tally.offMinutes)} | wrong ${hasWrong ? tally.wrong : '-'}`
}

/**
 * Starts after `from` in a mode other than `mode`, over all pods
 * @param {Object} sim
 * @param {string} mode
 * @param {number} from
 * @returns {number}
 */
function startsOtherThan(sim, mode, from) {
	return sim.pods.reduce((sum, pod) => {
		return sum + pod.starts.filter(start => {
			return start.time >= from && start.mode !== mode
		}).length
	}, 0)
}

/**
 * Runs `check` and records its first failing line instead of throwing
 * @param {string[]} failures
 * @param {string} where
 * @param {() => void} check
 */
function guard(failures, where, check) {
	try {
		check()
	} catch (error) {
		failures.push(`${where}: ${error.message.split('\n')[0]}`)
	}
}

/**
 * @typedef {Object} FamilyResult
 * @property {Tally} tally
 * @property {string[]} failures  missed bounds
 * @property {string} note        the family's own numbers
 */

// The house's own rooms (autoSimulator.js HOUSE_ROOMS, fitted to its Eve history: time constants 0.6-2.6 h, where the
// abstract rooms' 5-20 h walls settle in 6-25 h). MG, X, F2 and F4 run them beside the abstract rooms
const HOUSE = 'house'
// MG, X and F2's rooms: abstract walls 5 and 12 h, and the house
const ROOM_SETS = [5, 12, HOUSE]

/**
 * Simulation options for a family's rooms: abstract walls of that many hours, or the house
 * @param {number|string} walls
 * @returns {{wallHours: number, rooms: null|import('./autoSimulator.js').Room[]}}
 */
function roomOptions(walls) {
	return walls === HOUSE
		? {
				wallHours: 2,
				rooms: HOUSE_ROOMS
			}
		: {
				wallHours: Number(walls),
				rooms: null
			}
}

/**
 * A number for a family's rooms, for its seeded draws (the abstract rooms keep their wall time)
 * @param {number|string} walls
 * @returns {number}
 */
function roomKey(walls) {
	return walls === HOUSE ? 1 : Number(walls)
}

/**
 * @param {number|string} walls
 * @returns {string}
 */
function roomLabel(walls) {
	return walls === HOUSE ? HOUSE : `walls ${walls}`
}

// F4 is the costliest family (30 changes of 34 h each): the matrix runs the binding wall times and 2 seeds per change
// in full cells (autoSimulation.test.js runs walls 2-20 h at 3 seeds), and the house
const F4_WALLS = [5, 12, 20, HOUSE]
const F4_FULL_SEEDS = 2
/** @type {{name: string, wrong: boolean, run: (cell: Object) => FamilyResult}[]} */
const FAMILIES = [{
	// item 49's winter house with targets up to 2 °C apart and air exchange: with sharedOutdoorUnit, COOL starts at most
	// 10% of the flag-off count; wrong: COOL starts
	name: 'W',
	wrong: true,
	run: cell => {
		const tally = emptyTally()
		const failures = []
		const house = sharedOutdoorUnit => {
			return seedsFor(cell, SEEDS, 3).map(seed => {
				return simulate(cellOptions({
					...cell,
					sharedOutdoorUnit
				}, 17, {
					bases: [17, 19, 18, 20, 17],
					targets: [25, 23, 24, 23, 25],
					wallHours: 5,
					seed,
					coupling: {
						min: 2,
						max: 4
					}
				}))
			})
		}
		const sims = house(cell.sharedOutdoorUnit)
		let cool = 0

		for (const [index, sim] of sims.entries()) {
			const wrong = startsOtherThan(sim, 'HEAT', START)

			cool += wrong
			count(tally, sim, 24, wrong)
			guard(failures, `W run ${index}`, () => {
				assertPlugin(sim)
			})
		}

		let note = `${cool} COOL starts`

		if (cell.sharedOutdoorUnit) {
			const off = house(false).reduce((sum, sim) => {
				return sum + startsOtherThan(sim, 'HEAT', START)
			}, 0)

			note += `, ${off} with the flag off`

			if (cool > off / 10) {
				failures.push(`W: ${cool} COOL starts with sharedOutdoorUnit, over 10% of ${off} without`)
			}
		}

		return {
			tally,
			failures,
			note
		}
	}
}, {
	// The steady rooms (base 18 heating, 27 cooling, at target 25): guarantees, gap and flip bound, 90% of pod 0's
	// readings in its band after hour 4, no flip after hour 4, and with 2 h walls ARMED in its direction at the end;
	// wrong: a start after hour 4 against the side of the target the pod's base is on (bases 1 °C or more from it)
	name: 'S',
	wrong: true,
	run: cell => {
		const tally = emptyTally()
		const failures = []
		let within = 0
		let runs = 0

		for (const [base, direction] of [[18, 'HEAT'], [27, 'COOL']]) {
			for (const wallHours of [2, 5]) {
				for (const seed of seedsFor(cell, SEEDS, 3)) {
					const sim = simulate(cellOptions(cell, base, {
						wallHours,
						seed
					}))
					const pod = sim.pods[0]
					const [low, high] = direction === 'HEAT' ? [24, 26.5] : [23.5, 26]
					const share = shareWithin(pod, START + 4 * HOUR, low, high)
					const wrong = sim.pods.filter(each => {
						return Math.abs(each.base - 25) >= 1
					}).reduce((sum, each) => {
						return sum + each.starts.filter(start => {
							return start.time >= START + 4 * HOUR && start.mode !== (each.base < 25 ? 'HEAT' : 'COOL')
						}).length
					}, 0)

					count(tally, sim, 24, wrong)
					within += share
					runs++
					guard(failures, `S base ${base} walls ${wallHours} seed ${seed}`, () => {
						assertPlugin(sim)
						assertNoFalseForces(sim)
						assertLoop(sim)
						assert.ok(share >= 0.9, `${share.toFixed(2)} of pod 0's readings within ${low}-${high}`)

						for (const each of sim.pods) {
							assert.equal(each.flips.filter(flip => {
								return flip.time >= START + 4 * HOUR
							}).length, 0, `pod ${each.index} flipped after hour 4`)
						}

						if (wallHours < 5) {
							assert.equal(`${pod.memory.phase} ${pod.memory.direction}`, `ARMED ${direction}`)
						}
					})
				}
			}
		}

		return {
			tally,
			failures,
			note: `pod 0 in band ${(within / runs * 100).toFixed(0)}% of readings`
		}
	}
}, {
	// MG: morning sun after a heat run (bases 21.5-22 at target 23, AUTO on at 07:00, 2-4 °C/h of sun from 08:00, 20%
	// 429s), each run with a manual HEAT twin: a COOL start within 3 h after a HEAT run where the twin peaks at most
	// 1.5 °C past the target on at most 5% of pod-days; wrong: those needless COOL starts
	name: 'MG',
	wrong: true,
	run: cell => {
		const tally = emptyTally()
		const failures = []
		const on = START + 7 * HOUR
		const morning = (seed, walls, heatOnly) => {
			const random = prng(seed * 31 + roomKey(walls))
			const bases = [0, 1, 2, 3, 4].map(() => {
				return Math.round((21.5 + 0.5 * random()) * 10) / 10
			})
			const pulses = [0, 1, 2, 3, 4].map(pod => {
				return {
					pod,
					from: START + 8 * HOUR,
					to: START + 13 * HOUR,
					rate: Math.round((2 + 2 * random()) * 10) / 10
				}
			})

			return simulate(cellOptions(cell, bases[0], {
				bases,
				target: 23,
				...roomOptions(walls),
				seed,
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
						time: on
					}, ...heatOnly
						? [{
								pod,
								action: 'manual',
								value: 'HEAT',
								time: on + 2 * 60 * 1000
							}]
						: []]
				})
			}))
		}
		let podDays = 0
		let coolAfterHeat = 0
		let needless = 0

		for (const seed of seedsFor(cell, [11, 12, 13, 14, 15], 2)) {
			for (const walls of ROOM_SETS) {
				const sim = morning(seed, walls, false)
				const twin = morning(seed, walls, true)
				let wrong = 0

				guard(failures, `MG seed ${seed} ${roomLabel(walls)}`, () => {
					assertPlugin(sim)
				})

				for (const pod of sim.pods) {
					const cool = pod.starts.filter(start => {
						return start.time >= on && start.mode === 'COOL' && pod.ends.some(end => {
							return end.mode === 'HEAT' && end.time <= start.time && start.time - end.time < 3 * HOUR
						})
					})
					const twinPeak = Math.max(...twin.pods[pod.index].readings.filter(reading => {
						return reading.time >= on
					}).map(reading => {
						return reading.air
					})) - pod.target

					podDays++
					coolAfterHeat += cool.length ? 1 : 0

					if (cool.length && twinPeak <= 1.5 + 1e-9) {
						needless++
						wrong++
					}
				}

				count(tally, sim, 24, wrong)
			}
		}

		if (needless > podDays * 0.05 + 1e-9) {
			failures.push(`MG: ${needless} of ${podDays} pod-days with a COOL start the HEAT-only twin did not need`)
		}

		return {
			tally,
			failures,
			note: `COOL within 3 h after HEAT on ${coolAfterHeat} of ${podDays} pod-days, ${needless} needless`
		}
	}
}, {
	// X (F5): a target moved across the base at hour 8 (winter rooms 22.5-24 at 25 -> 21, summer rooms 23.5-25 at
	// 22 -> 26), 20% 429s, watched 24 h: at most 1% of pods stuck more than 0.2 °C past the right mode's start line
	// over the last 3 h; wrong: starts in the old mode after the change
	name: 'X',
	wrong: true,
	run: cell => {
		const tally = emptyTally()
		const failures = []
		const change = START + 8 * HOUR
		const end = change + 24 * HOUR
		const hours = []
		let stuck = 0
		let pods = 0

		for (const walls of ROOM_SETS) {
			for (const [mode, low, high, from, to] of [['COOL', 22.5, 24, 25, 21], ['HEAT', 23.5, 25, 22, 26]]) {
				const random = prng(roomKey(walls) * 23 + cell.restartDrift * 7 + (mode === 'COOL' ? 1 : 2))
				const runs = cell.full ? 5 : 2

				for (let run = 0; run < runs; run++) {
					const bases = [0, 1, 2, 3, 4].map(() => {
						return Math.round((low + (high - low) * random()) * 10) / 10
					})
					const sim = simulate(cellOptions(cell, bases[0], {
						bases,
						target: from,
						...roomOptions(walls),
						seed: SEEDS[run % SEEDS.length],
						hours: 32,
						failures: throttledFor(32),
						actions: [0, 1, 2, 3, 4].map(pod => {
							return {
								pod,
								action: 'target',
								time: change,
								value: to
							}
						})
					}))
					const { start: line } = climateReactThresholds(mode, to, sim.settings.thresholds)

					count(tally, sim, 32, startsOtherThan(sim, mode, change))
					guard(failures, `X ${roomLabel(walls)} ${from}->${to} run ${run}`, () => {
						assertPlugin(sim)
					})

					for (const pod of sim.pods) {
						const right = pod.starts.filter(start => {
							return start.time >= change && start.mode === mode
						})
						const last = pod.readings.filter(reading => {
							return reading.time >= end - 3 * HOUR
						})

						pods++
						hours.push(right.length ? (right[0].time - change) / HOUR : Infinity)

						if (last.length && last.every(reading => {
							return (mode === 'COOL' ? reading.value - line : line - reading.value) > 0.2 + 1e-9
						}) && !right.some(start => {
							return start.time >= end - 3 * HOUR
						})) {
							stuck++
						}
					}
				}
			}
		}

		if (stuck > pods / 100) {
			failures.push(`X: ${stuck} of ${pods} pods stuck past the right mode's start line`)
		}

		const started = hours.filter(Number.isFinite)

		return {
			tally,
			failures,
			note: `${stuck} of ${pods} stuck, right mode started on ${started.length}${started.length ? ` after median ${quantile(started, 0.5).toFixed(1)} h` : ''}`
		}
	}
}, {
	// F2: real sun on winter rooms (bases 19-22.5 at target 23, 6-12 °C/h for 5 h from 08:00, 20% 429s): the p90 peak
	// past the target at most 2.5 °C per wall time. COOL is right here, so no wrong mode
	name: 'F2',
	wrong: false,
	run: cell => {
		const tally = emptyTally()
		const failures = []
		const notes = []

		for (const walls of ROOM_SETS) {
			const random = prng(roomKey(walls) * 17 + cell.restartDrift * 5 + 3)
			const peaks = []

			for (let run = 0; run < (cell.full ? 10 : 3); run++) {
				const bases = [0, 1, 2, 3, 4].map(() => {
					return Math.round((19 + 3.5 * random()) * 10) / 10
				})
				const sim = simulate(cellOptions(cell, bases[0], {
					bases,
					target: 23,
					...roomOptions(walls),
					seed: SEEDS[run % SEEDS.length],
					hours: 18,
					failures: throttledFor(18),
					pulses: [0, 1, 2, 3, 4].map(pod => {
						return {
							pod,
							from: START + 8 * HOUR,
							to: START + 13 * HOUR,
							rate: Math.round((6 + 6 * random()) * 10) / 10
						}
					})
				}))

				count(tally, sim, 18, 0)
				guard(failures, `F2 ${roomLabel(walls)} run ${run}`, () => {
					assertPlugin(sim)
				})

				for (const pod of sim.pods) {
					peaks.push(Math.max(...pod.readings.filter(reading => {
						return reading.time >= START + 8 * HOUR
					}).map(reading => {
						return reading.air
					})) - pod.target)
				}
			}

			const p90 = quantile(peaks, 0.9)

			notes.push(`${roomLabel(walls)} p90 ${p90.toFixed(2)} °C`)

			if (p90 > 2.5 + 1e-9) {
				failures.push(`F2 ${roomLabel(walls)}: p90 peak past the target ${p90.toFixed(2)} °C over ${peaks.length} pods`)
			}
		}

		return {
			tally,
			failures,
			note: notes.join(', ')
		}
	}
}, {
	// F4 (item 55): every target changed at hour 8 without crossing any base (winter 25 -> 21/22/23, summer
	// 22 -> 24/25/27), watched 26 h: no wall time and change with more than 1% of pods starting the other mode; wrong:
	// those starts
	name: 'F4',
	wrong: true,
	run: cell => {
		const tally = emptyTally()
		const failures = []
		const change = START + 8 * HOUR
		let wrongPods = 0
		let pods = 0
		let index = 0

		for (const walls of F4_WALLS) {
			for (const [mode, from, to] of [['HEAT', 25, 21], ['HEAT', 25, 22], ['HEAT', 25, 23], ['COOL', 22, 24], ['COOL', 22, 25], ['COOL', 22, 27]]) {
				const count55 = cell.full ? F4_FULL_SEEDS : 1
				const seeds = Array.from({ length: count55 }, (_, k) => {
					return SEEDS[(index * count55 + k + (cell.full ? 0 : CELLS.indexOf(cell))) % SEEDS.length]
				})
				let cellWrong = 0

				index++

				for (const seed of seeds) {
					const sim = simulate(cellOptions(cell, mode === 'HEAT' ? 17 : 30, {
						target: from,
						...roomOptions(walls),
						seed,
						hours: 34,
						actions: [0, 1, 2, 3, 4].map(pod => {
							return {
								pod,
								action: 'target',
								time: change,
								value: to
							}
						})
					}))
					const wrong = sim.pods.filter(pod => {
						return pod.starts.some(start => {
							return start.time >= change && start.mode !== mode
						})
					}).length

					count(tally, sim, 34, startsOtherThan(sim, mode, change))
					guard(failures, `F4 ${roomLabel(walls)} ${from}->${to} seed ${seed}`, () => {
						assertPlugin(sim)
					})
					cellWrong += wrong
					pods += sim.pods.length
				}

				wrongPods += cellWrong

				if (cellWrong > seeds.length * 5 / 100) {
					failures.push(`F4 ${roomLabel(walls)} ${from}->${to}: ${cellWrong} of ${seeds.length * 5} pods started the other mode`)
				}
			}
		}

		return {
			tally,
			failures,
			note: `${wrongPods} of ${pods} pods started the other mode`
		}
	}
}, {
	// LS: a lost IR stop at hour 7 on pod 0 (base 18, heating). With force-off armed, item 34's bound: at most one flip,
	// the room never past target + 3 °C, the AC off within 45 min (log-only is reported, as in autoSimulation.test.js);
	// wrong: COOL starts
	name: 'LS',
	wrong: true,
	run: cell => {
		const tally = emptyTally()
		const failures = []
		const costs = []
		const seeds = seedsFor(cell, SEEDS, 3)
		let unlost = 0

		for (const seed of seeds) {
			const sim = simulate(cellOptions(cell, 18, {
				seed,
				missed: [{
					pod: 0,
					kind: 'stop',
					from: START + 7 * HOUR,
					count: 1
				}]
			}))
			const stop = sim.missed[0]

			count(tally, sim, 24, startsOtherThan(sim, 'HEAT', START))

			// No stop to lose: the AC never reached its stop, and the bound cannot be checked
			if (stop.lostAt === undefined) {
				costs.push('no stop lost')
				unlost++

				continue
			}

			const cost = lostStopCost(sim, stop)

			costs.push(`${cost.flips}/${cost.peak.toFixed(1)}/${Number.isFinite(cost.acOn) ? (cost.acOn / 60000).toFixed(0) : 'never'}`)
			guard(failures, `LS seed ${seed}`, () => {
				if (cell.forceOff) {
					assertForcedOffBound(sim, stop)
				} else {
					assertPlugin(sim)
				}
			})
		}

		if (unlost) {
			failures.push(`LS: no stop was lost in ${unlost} of ${seeds.length} seeds (the AC never reached its stop), AC on ${(tally.onMinutes / tally.podDays).toFixed(0)} min a pod-day`)
		}

		return {
			tally,
			failures,
			note: `flips/peak °C/AC-on min per seed ${costs.join(' ')}`
		}
	}
}]
// Bounds a cell misses, by `${cellLabel(cell)}/${family}`: todos with the measured numbers (first run, 5 Dec, on
// 117d743's simulator). The live cell's F2 walls 12 h is autoSimulation.test.js's SUN_TODO 0/12. S's band (24-26.5
// heating, 23.5-26 cooling) and F2's 2.5 °C were set at overshoot 1; overshoot 2 stops HEAT at target + 2 by design.
// Manual low and quiet give the same numbers (both always run low)
const MATRIX_TODO = new Map([
	['manual low, drift 1, overshoot 2, shared on, force-off log-only/LS', 'no stop was lost in 3 of 3 seeds: at low fan the base 18 room (walls 2 h) levels off under its stop, AC on about 1373 min a pod-day'],
	['quiet, drift 1, overshoot 1, shared on, force-off armed/LS', 'no stop was lost in 3 of 3 seeds: at low fan the base 18 room (walls 2 h) levels off under its stop, AC on about 1303 min a pod-day'],
	['manual low, drift 0, overshoot 1, shared off, force-off armed/LS', 'no stop was lost in 10 of 10 seeds: at low fan the base 18 room (walls 2 h) levels off under its stop, AC on about 1332 min a pod-day'],
	['quiet, drift 0, overshoot 1, shared off, force-off armed/LS', 'no stop was lost in 10 of 10 seeds: at low fan the base 18 room (walls 2 h) levels off under its stop, AC on about 1332 min a pod-day'],
	['quiet, drift 0, overshoot 2, shared off, force-off log-only/LS', 'no stop was lost in 3 of 3 seeds: at low fan the base 18 room (walls 2 h) levels off under its stop, AC on about 1389 min a pod-day'],
	['manual high, drift 0, overshoot 1, shared off, force-off armed/F2', 'walls 12: p90 peak past the target 2.86 °C over 50 pods; house: p90 peak past the target 2.78 °C over 50 pods'],
	['manual high, drift 1, overshoot 1, shared off, force-off armed/S', 'under 90% of pod 0 in band: base 27 walls 5: 1 runs with 0.89-0.89 of pod 0 in band'],
	['manual low, drift 1, overshoot 2, shared on, force-off log-only/W', '4 COOL starts with sharedOutdoorUnit, over 10% of 4 without'],
	['manual low, drift 1, overshoot 2, shared on, force-off log-only/S', 'under 90% of pod 0 in band: base 18 walls 5: 3 runs with 0.88-0.89 of pod 0 in band'],
	['manual low, drift 1, overshoot 2, shared on, force-off log-only/X', '6 of 60 pods (walls 5/12: 4 of 40, house: 2 of 20) stuck past the right mode\'s start line'],
	['manual low, drift 1, overshoot 2, shared on, force-off log-only/F2', 'walls 5: p90 peak past the target 3.59 °C over 15 pods; house: p90 peak past the target 2.56 °C over 15 pods'],
	['quiet, drift 1, overshoot 1, shared on, force-off armed/X', '5 of 60 pods (walls 5/12: 3 of 40, house: 2 of 20) stuck past the right mode\'s start line'],
	['manual low, drift 0, overshoot 1, shared off, force-off armed/S', 'base 18 walls 2 seed 7: would force start with no loss injected: pod 3 base 19: 3.0m ARMED(HEAT) (user, room rule)'],
	['manual low, drift 0, overshoot 1, shared off, force-off armed/MG', '11 of 75 pod-days with a COOL start the HEAT-only twin did not need (walls 5/12: 6 of 50, house: 5 of 25)'],
	['manual low, drift 0, overshoot 1, shared off, force-off armed/F2', 'walls 5: p90 peak past the target 2.53 °C over 50 pods; walls 12: p90 peak past the target 2.70 °C over 50 pods; house: p90 peak past the target 2.71 °C over 50 pods'],
	['manual high, drift 0, overshoot 2, shared off, force-off armed/S', 'under 90% of pod 0 in band: base 18 walls 2: 10 runs with 0.73-0.76 of pod 0 in band, base 18 walls 5: 10 runs with 0.87-0.89 of pod 0 in band, base 27 walls 2: 10 runs with 0.88-0.90 of pod 0 in band'],
	['manual high, drift 0, overshoot 2, shared off, force-off armed/X', '3 of 150 pods (walls 5/12: 3 of 100, house: 0 of 50) stuck past the right mode\'s start line'],
	['manual high, drift 0, overshoot 2, shared off, force-off armed/F2', 'walls 5: p90 peak past the target 2.74 °C over 50 pods; walls 12: p90 peak past the target 3.62 °C over 50 pods; house: p90 peak past the target 3.13 °C over 50 pods'],
	['fast, drift 0, overshoot 2, shared on, force-off armed/W', '5 COOL starts with sharedOutdoorUnit, over 10% of 4 without'],
	['fast, drift 0, overshoot 2, shared on, force-off armed/S', 'under 90% of pod 0 in band: base 18 walls 2: 3 runs with 0.73-0.76 of pod 0 in band, base 18 walls 5: 3 runs with 0.88-0.89 of pod 0 in band, base 27 walls 2: 3 runs with 0.83-0.84 of pod 0 in band, base 27 walls 5: 2 runs with 0.88-0.89 of pod 0 in band'],
	['fast, drift 0, overshoot 2, shared on, force-off armed/X', '10 of 60 pods (walls 5/12: 6 of 40, house: 4 of 20) stuck past the right mode\'s start line'],
	['fast, drift 0, overshoot 2, shared on, force-off armed/F2', 'walls 5: p90 peak past the target 2.76 °C over 15 pods; walls 12: p90 peak past the target 3.27 °C over 15 pods; house: p90 peak past the target 3.23 °C over 15 pods'],
	['quiet, drift 0, overshoot 1, shared off, force-off armed/S', 'base 18 walls 2 seed 7: would force start with no loss injected: pod 3 base 19: 3.0m ARMED(HEAT) (user, room rule)'],
	['quiet, drift 0, overshoot 1, shared off, force-off armed/MG', '11 of 75 pod-days with a COOL start the HEAT-only twin did not need (walls 5/12: 6 of 50, house: 5 of 25)'],
	['quiet, drift 0, overshoot 1, shared off, force-off armed/F2', 'walls 5: p90 peak past the target 2.53 °C over 50 pods; walls 12: p90 peak past the target 2.70 °C over 50 pods; house: p90 peak past the target 2.71 °C over 50 pods'],
	['manual high, drift 0, overshoot 1, shared on, force-off armed/F2', 'walls 12: p90 peak past the target 2.90 °C over 50 pods; house: p90 peak past the target 2.79 °C over 50 pods'],
	['manual high, drift 1, overshoot 2, shared off, force-off armed/S', 'under 90% of pod 0 in band: base 18 walls 2: 3 runs with 0.82-0.84 of pod 0 in band'],
	['fast, drift 1, overshoot 1, shared off, force-off log-only/S', 'under 90% of pod 0 in band: base 27 walls 5: 1 runs with 0.88-0.88 of pod 0 in band'],
	['fast, drift 0, overshoot 1, shared off, force-off armed/MG', '11 of 75 pod-days with a COOL start the HEAT-only twin did not need (walls 5/12: 6 of 50, house: 5 of 25)'],
	['fast, drift 0, overshoot 1, shared off, force-off armed/F2', 'walls 5: p90 peak past the target 2.54 °C over 50 pods; walls 12: p90 peak past the target 2.80 °C over 50 pods; house: p90 peak past the target 2.74 °C over 50 pods'],
	['manual high, drift 0, overshoot 1, shared off, force-off log-only/F2', 'walls 12: p90 peak past the target 2.86 °C over 50 pods; house: p90 peak past the target 2.81 °C over 50 pods'],
	['quiet, drift 0, overshoot 2, shared off, force-off log-only/S', 'under 90% of pod 0 in band: base 18 walls 5: 3 runs with 0.81-0.82 of pod 0 in band, base 27 walls 2: 3 runs with 0.82-0.83 of pod 0 in band'],
	['quiet, drift 0, overshoot 2, shared off, force-off log-only/F2', 'walls 5: p90 peak past the target 2.97 °C over 15 pods; walls 12: p90 peak past the target 3.85 °C over 15 pods; house: p90 peak past the target 3.08 °C over 15 pods'],
	// Since the target became a floor in a HEAT season (2.16 °C before): rooms settling just under 23 now heat to the
	// stop at 24 before the sun comes
	['manual high, drift 0, overshoot 1, shared on, force-off log-only/F2', 'walls 12: p90 peak past the target 2.55 °C over 15 pods; house: p90 peak past the target 2.79 °C over 15 pods']
])

/**
 * Registers one part of the matrix: every `parts`-th cell from `part`, then that part's table. The cells are split over
 * autoSettingsMatrix1-4.test.js so the runner runs them in parallel (a full cell takes about 45 s)
 * @param {number} part
 * @param {number} parts
 */
export function registerMatrix(part, parts) {
	const cells = CELLS.filter((_, index) => {
		return index % parts === part
	})
	/** @type {{cell: Object, total: Tally}[]} */
	const results = []

	for (const cell of cells) {
		const label = cellLabel(cell)
		const todo = FAMILIES.filter(family => {
			return MATRIX_TODO.has(`${label}/${family.name}`)
		})

		test(`settings matrix, ${label}${cell.full ? '' : ' (pairwise, sampled seeds)'}: every family keeps its bound${todo.length
			? ` (todo: ${todo.map(family => {
				return family.name
			}).join(', ')})`
			: ''}`, t => {
			const total = emptyTally()
			const rows = []
			const failures = []

			for (const family of FAMILIES) {
				const result = family.run(cell)

				merge(total, family.wrong
					? result.tally
					: {
							...result.tally,
							wrong: 0
						})
				rows.push({
					family: family.name,
					tally: result.tally,
					note: result.note
				})
				t.diagnostic(`${family.name}: ${tallyLine(result.tally, family.wrong)}; ${result.note}${result.failures.length ? `; MISSED: ${result.failures.join('; ')}` : ''}`)

				if (!todo.includes(family)) {
					failures.push(...result.failures)
				}
			}

			t.diagnostic(`all: ${tallyLine(total, true)}`)
			results.push({
				cell,
				total
			})
			assert.deepEqual(failures, [])
		})

		for (const family of todo) {
			test.todo(`settings matrix, ${label}: ${family.name} keeps its bound (${MATRIX_TODO.get(`${label}/${family.name}`)})`)
		}
	}

	test(`settings matrix, part ${part + 1} of ${parts}: the table (reported)`, t => {
		t.diagnostic('cell | starts/d | on min/d | noise/d | mean dist °C | >1.5 °C min/d | wrong-mode starts')

		for (const {
			cell, total
		} of results) {
			t.diagnostic(`${cellLabel(cell)}${cell.full ? '' : ' (sampled)'} | ${tallyLine(total, true)}`)
		}

		assert.equal(results.length, cells.length)
	})
}

/**
 * The longest stretch of consecutive readings from `from` that pass `test`, hours
 * @param {Object} pod
 * @param {number} from
 * @param {(reading: Object) => boolean} passes
 * @returns {number}
 */
function longest(pod, from, passes) {
	let run = 0
	let best = 0

	for (const reading of pod.readings) {
		if (reading.time < from) {
			continue
		}

		run = passes(reading) ? run + 1 : 0
		best = Math.max(best, run)
	}

	return best * READING_MINUTES / 60
}

// Item 3 of the matrix brief, measured only: the cases the parked features target, under each fan setting (the rest
// live). Short-term run (rule 7): winter rooms whose base sits 0.1-1.2 °C under the target, so AUTO heats only when
// the room reaches the start line; measured: minutes a day with the AC off and the room 0.3-1.5 °C under the target
// after hour 4, and the longest such stretch. Outdoor model (item 87): winter rooms heated at 23 whose bases rise 3 °C
// over 5 h from 08:00 (the day warming) and fall back from 15:00; measured: the peak past the target, minutes a day
// more than 1 °C over it, HEAT minutes while the day warms (08:00-13:00) and COOL starts.
/**
 * Registers the parked features' measurements (reported only)
 */
export function registerParkedFeatures() {
	test('parked features, reported: a room slightly under target for hours (short-term run) and a morning that warms later (outdoor model), per fan setting', t => {
		const nearBases = [21.8, 22.2, 22.5, 22.7, 22.9]
		const warmBases = [20.6, 21, 21.4, 20.8, 21.2]

		for (const [fan, restartDrift] of [...Object.keys(FANS).map(name => {
			return [name, LIVE.restartDrift]
		}), [LIVE.fan, OTHER_VALUES.restartDrift]]) {
			const cell = {
				...LIVE,
				fan,
				restartDrift
			}
			const near = {
				under: 0,
				longest: [],
				allDay: new Map(),
				podDays: 0
			}
			const warm = {
				peaks: [],
				over: 0,
				heat: 0,
				cool: 0,
				podDays: 0
			}

			for (const wallHours of [5, 12]) {
				for (const seed of [1, 2, 3]) {
					const nearSim = simulate(cellOptions(cell, nearBases[0], {
						bases: nearBases,
						target: 23,
						wallHours,
						seed
					}))

					for (const pod of nearSim.pods) {
						const under = reading => {
							return !reading.on && reading.target - reading.air >= 0.3 && reading.target - reading.air <= 1.5
						}

						near.podDays += 20 / 24
						near.under += pod.readings.filter(reading => {
							return reading.time >= START + 4 * HOUR && under(reading)
						}).length * READING_MINUTES
						const hours = longest(pod, START + 4 * HOUR, under)

						near.longest.push(hours)

						if (hours >= 12) {
							near.allDay.set(pod.base, (near.allDay.get(pod.base) ?? 0) + 1)
						}
					}

					const warmSim = simulate(cellOptions(cell, warmBases[0], {
						bases: warmBases,
						target: 23,
						wallHours,
						seed,
						baseRamps: [{
							from: START + 8 * HOUR,
							hours: 5,
							delta: 3
						}, {
							from: START + 15 * HOUR,
							hours: 6,
							delta: -3
						}]
					}))

					for (const pod of warmSim.pods) {
						const day = pod.readings.filter(reading => {
							return reading.time >= START + 8 * HOUR
						})

						warm.podDays++
						warm.peaks.push(Math.max(...day.map(reading => {
							return reading.air
						})) - pod.target)
						warm.over += day.filter(reading => {
							return reading.air - reading.target > 1
						}).length * READING_MINUTES
						warm.heat += day.filter(reading => {
							return reading.on && reading.time < START + 13 * HOUR && pod.starts.filter(start => {
								return start.time <= reading.time
							}).pop()?.mode === 'HEAT'
						}).length * READING_MINUTES
						warm.cool += pod.starts.filter(start => {
							return start.mode === 'COOL'
						}).length
					}
				}
			}

			t.diagnostic(`${fan}, drift ${restartDrift}: slightly under target ${(near.under / near.podDays).toFixed(0)} min/d with the AC off, longest median ${quantile(near.longest, 0.5).toFixed(1)} h max ${Math.max(...near.longest).toFixed(1)} h, 12 h or more by base ${[...near.allDay].map(([base, runs]) => {
				return `${base}: ${runs} of 6`
			}).join(', ') || 'none'}; warming day peak past the target median ${quantile(warm.peaks, 0.5).toFixed(2)} °C max ${Math.max(...warm.peaks).toFixed(2)} °C, ${(warm.over / warm.podDays).toFixed(0)} min/d over target + 1 °C, HEAT ${(warm.heat / warm.podDays).toFixed(0)} min/d while warming, ${warm.cool} COOL starts over ${warm.podDays} pod-days`)
		}
	})
}
