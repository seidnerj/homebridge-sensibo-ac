/**
 * AUTO's settings in combination (CLAUDE.md's simulation rule), for the range model: every setting that can change what
 * AUTO does, run across the scenario families of the simulator and held to the design's pass/fail
 * (simulationChecks.assertRangeModel). The live config is the house's (range width 2, autoModeSwitchDelay 15, quiet
 * fan, brokenThermostat on, sharedOutdoorUnit off, force-off armed, force-start log-only, commandRepeatCount 3 with
 * repeatClimateReactAction on, Celsius).
 *
 * Full cells: every combination of the three settings the range model itself reads (range width x autoModeSwitchDelay
 * x sharedOutdoorUnit) with the rest live, and every one-setting change of the live config for the rest. Pairwise
 * cells: every pair of values of all ten settings in some cell (a greedy covering array, the full cells counted).
 * Every cell runs every family with SEEDS. Split over autoSettingsMatrix1-4.test.js so they run in parallel; each
 * cell's costs go out as diagnostics.
 *
 * A false missed-start detection (falseStartForces) is not one of the design's pass/fail items; a cell that has some
 * reports them as a todo subtest with the count in its title (a would-be force-start is only logged unless armForces
 * arms it, and then it re-sends the IR command Sensibo already reports).
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
	HOUR, HOUSE_ROOMS, MINUTE, START, simulate
} from './autoSimulator.js'
import {
	addCost, assertRangeModel, costLine, emptyCost, falseStartForces
} from './simulationChecks.js'

/** Each setting's values, the live one first */
export const FACTORS = {
	rangeWidth: [2, 1, 3],
	switchDelay: [15, 0, 30],
	sharedOutdoorUnit: [true, false],
	stopInsideRange: [false, true],
	fan: ['quiet', 'manual low', 'manual high', 'fast'],
	forceOff: [true, false],
	forceStart: [false, true],
	// repeatClimateReactAction's commandRepeatCount; 0: repeatClimateReactAction off
	repeats: [3, 0, 1],
	// true: brokenThermostat on; a number: off, the AC's own thermostat working, its sensor reading that much above the
	// room (autoSimulator.js acThermostat)
	brokenThermostat: [true, 0, 0.5],
	usesFahrenheit: [false, true]
}
// The range model's own settings, run in full combination
const CORE = ['rangeWidth', 'switchDelay', 'sharedOutdoorUnit']
const FANS = {
	'quiet': {
		autoFanSpeed: 'quiet',
		userLevel: 'high'
	},
	'manual low': {
		autoFanSpeed: 'manual',
		userLevel: 'low'
	},
	'manual high': {
		autoFanSpeed: 'manual',
		userLevel: 'high'
	},
	'fast': {
		autoFanSpeed: 'fast',
		userLevel: 'high'
	}
}
const SEEDS = [1, 2, 3]
const TARGET = 24
const ABSTRACT_BASES = [20, 22, 24.5, 27, 29]
const NAMES = Object.keys(FACTORS)

/** @typedef {Record<string, any>} Cell  one value per factor, and `full` */

/**
 * @returns {Cell}
 */
function liveCell() {
	return Object.fromEntries(NAMES.map(name => {
		return [name, FACTORS[name][0]]
	}))
}

export const LIVE = liveCell()

/**
 * @param {Cell} cell
 * @returns {string}
 */
export function cellLabel(cell) {
	return `width ${cell.rangeWidth}, wait ${cell.switchDelay}, shared ${cell.sharedOutdoorUnit ? 'on' : 'off'}, stop inside ${cell.stopInsideRange ? 'on' : 'off'}, fan ${cell.fan}, force-off ${cell.forceOff ? 'armed' : 'log'}, force-start ${cell.forceStart ? 'armed' : 'log'}, repeats ${cell.repeats}, brokenThermostat ${cell.brokenThermostat === true ? 'on' : `off (AC sensor +${cell.brokenThermostat} °C)`}, ${cell.usesFahrenheit ? '°F' : '°C'}`
}

/**
 * @param {Cell} a
 * @param {Cell} b
 * @returns {boolean}
 */
function sameSettings(a, b) {
	return NAMES.every(name => {
		return a[name] === b[name]
	})
}

/**
 * The full cells: every combination of CORE with the rest live, then every one-setting change of the rest
 * @returns {Cell[]}
 */
function fullCells() {
	/** @type {Cell[]} */
	let cells = [LIVE]

	for (const name of CORE) {
		cells = cells.flatMap(cell => {
			return FACTORS[name].map(value => {
				return {
					...cell,
					[name]: value
				}
			})
		})
	}

	for (const name of NAMES.filter(each => {
		return !CORE.includes(each)
	})) {
		for (const value of FACTORS[name].slice(1)) {
			cells.push({
				...LIVE,
				[name]: value
			})
		}
	}

	return cells.map(cell => {
		return {
			...cell,
			full: true
		}
	})
}

/**
 * A pair of factor values, as a key
 * @param {number} i
 * @param {*} a
 * @param {number} j
 * @param {*} b
 * @returns {string}
 */
function pairKey(i, a, j, b) {
	return JSON.stringify([i, a, j, b])
}

/**
 * Pairwise cells (greedy, deterministic): rows are added until every pair of values of two settings appears in some
 * cell, the full cells included
 * @param {Cell[]} covered  cells already run
 * @returns {Cell[]}
 */
function pairwiseCells(covered) {
	const uncovered = new Set()

	for (let i = 0; i < NAMES.length; i++) {
		for (let j = i + 1; j < NAMES.length; j++) {
			for (const a of FACTORS[NAMES[i]]) {
				for (const b of FACTORS[NAMES[j]]) {
					uncovered.add(pairKey(i, a, j, b))
				}
			}
		}
	}

	const cover = cell => {
		for (let i = 0; i < NAMES.length; i++) {
			for (let j = i + 1; j < NAMES.length; j++) {
				uncovered.delete(pairKey(i, cell[NAMES[i]], j, cell[NAMES[j]]))
			}
		}
	}

	covered.forEach(cover)

	/** @type {Cell[]} */
	const cells = []

	while (uncovered.size) {
		const [i, a, j, b] = JSON.parse(uncovered.values().next().value)
		/** @type {Cell} */
		const cell = {
			[NAMES[i]]: a,
			[NAMES[j]]: b,
			full: false
		}

		for (let k = 0; k < NAMES.length; k++) {
			if (k === i || k === j) {
				continue
			}

			let best = FACTORS[NAMES[k]][0]
			let bestGain = -1

			for (const value of FACTORS[NAMES[k]]) {
				const gain = NAMES.filter((name, m) => {
					return m !== k && name in cell && uncovered.has(m < k ? pairKey(m, cell[name], k, value) : pairKey(k, value, m, cell[name]))
				}).length

				if (gain > bestGain) {
					best = value
					bestGain = gain
				}
			}

			cell[NAMES[k]] = best
		}

		cover(cell)
		cells.push(cell)
	}

	return cells
}

const FULL = fullCells()

export const CELLS = [...FULL, ...pairwiseCells(FULL).filter(cell => {
	return !FULL.some(full => {
		return sameSettings(full, cell)
	})
})]

/**
 * Simulation options for a cell: five pods around the range TARGET..TARGET + width, for 24 hours
 * @param {Cell} cell
 * @param {number} seed
 * @param {Object} overrides
 * @returns {import('./autoSimulator.js').SimOptions}
 */
function cellOptions(cell, seed, overrides) {
	return {
		bases: ABSTRACT_BASES,
		target: TARGET,
		targets: null,
		rangeWidth: cell.rangeWidth,
		switchDelay: cell.switchDelay,
		stopInsideRange: cell.stopInsideRange,
		usesFahrenheit: cell.usesFahrenheit,
		sharedOutdoorUnit: cell.sharedOutdoorUnit,
		seed,
		hours: 24,
		wallHours: 3,
		baseDrift: null,
		failures: [],
		armForces: {
			off: cell.forceOff,
			start: cell.forceStart
		},
		pulses: [],
		doors: [],
		missed: [],
		outages: [],
		actions: [],
		repeatClimateReactAction: cell.repeats,
		coupling: null,
		fan: FANS[cell.fan],
		acThermostat: cell.brokenThermostat === true
			? null
			: { bias: cell.brokenThermostat },
		...overrides
	}
}

/**
 * Afternoon sun on pods 1-3, `rate` °C/h of the abstract room, on each day of `days`
 * @param {number} rate
 * @param {number} days
 * @returns {Object[]}
 */
function sun(rate, days) {
	return Array.from({ length: days }, (_, day) => {
		return [1, 2, 3].map(pod => {
			return {
				pod,
				from: START + day * 24 * HOUR + 12 * HOUR,
				to: START + day * 24 * HOUR + 15 * HOUR,
				rate
			}
		})
	}).flat()
}

/**
 * The scenario families: name -> (cell, seed) -> options
 * @type {Record<string, (cell: Cell, seed: number) => import('./autoSimulator.js').SimOptions>}
 */
export const FAMILIES = {
	// Abstract rooms by wall hours, bases on both sides of the range, swinging 3 °C a day
	'abstract': (cell, seed) => {
		return cellOptions(cell, seed, {
			wallHours: [1, 3, 8][seed % 3],
			baseDrift: {
				amplitude: 3,
				periodHours: 24
			}
		})
	},
	'house winter': (cell, seed) => {
		return cellOptions(cell, seed, {
			rooms: HOUSE_ROOMS,
			bases: [18, 19, 20, 19, 18],
			baseDrift: {
				amplitude: 1.5,
				periodHours: 24
			}
		})
	},
	'house summer': (cell, seed) => {
		return cellOptions(cell, seed, {
			rooms: HOUSE_ROOMS,
			bases: [30, 29, 31, 30, 29],
			baseDrift: {
				amplitude: 1.5,
				periodHours: 24
			}
		})
	},
	// Mild days: bases inside and on both sides of the range
	'house mild': (cell, seed) => {
		return cellOptions(cell, seed, {
			rooms: HOUSE_ROOMS,
			bases: [23, 24.5, 25.5, 26.5, 24.2],
			baseDrift: {
				amplitude: 2,
				periodHours: 24
			}
		})
	},
	// Afternoon sun on three rooms of a cool house, and the rooms exchanging air
	'sun and neighbors': (cell, seed) => {
		return cellOptions(cell, seed, {
			rooms: HOUSE_ROOMS,
			bases: [21, 21.5, 22, 23, 22.5],
			baseDrift: {
				amplitude: 1,
				periodHours: 24
			},
			pulses: sun(1 + 0.5 * (seed % 3), 1),
			coupling: {
				min: 0.05,
				max: 0.2
			}
		})
	},
	// A door left open, a dip and a bump near a sensor, a lost IR stop and a lost IR start
	'disturbances': (cell, seed) => {
		return cellOptions(cell, seed, {
			baseDrift: {
				amplitude: 2,
				periodHours: 24
			},
			doors: [{
				pod: 2,
				from: START + 5 * HOUR,
				to: START + 5.5 * HOUR
			}],
			readingOffsets: [{
				pod: 1,
				from: START + 7 * HOUR,
				to: START + 7.5 * HOUR,
				size: -1.5
			}, {
				pod: 3,
				from: START + 9 * HOUR,
				to: START + 9.5 * HOUR,
				size: 1.5
			}],
			missed: [{
				pod: 0,
				kind: 'stop',
				from: START + 4 * HOUR,
				count: 1
			}, {
				pod: 4,
				kind: 'start',
				from: START + 4 * HOUR,
				count: 1
			}]
		})
	},
	// The user: the range moved past the room both ways, Active off and on, manual HEAT and COOL then AUTO again, the
	// Sensibo app and the AC's own remote
	'user': (cell, seed) => {
		const shift = (seed % 3) * HOUR

		return cellOptions(cell, seed, {
			rooms: HOUSE_ROOMS,
			bases: [23, 24.5, 25.5, 26.5, 24.2],
			baseDrift: {
				amplitude: 2,
				periodHours: 24
			},
			actions: [{
				time: START + 3 * HOUR + shift,
				pod: 0,
				action: 'activeOff'
			}, {
				time: START + 5 * HOUR + shift,
				pod: 0,
				action: 'activeOn'
			}, {
				time: START + 4 * HOUR + shift,
				pod: 2,
				action: 'target',
				value: 20
			}, {
				time: START + 7 * HOUR + shift,
				pod: 2,
				action: 'target',
				value: 27
			}, {
				time: START + 9 * HOUR + shift,
				pod: 3,
				action: 'manual',
				value: 'HEAT'
			}, {
				time: START + 10 * HOUR + shift,
				pod: 3,
				action: 'auto'
			}, {
				time: START + 12 * HOUR + shift,
				pod: 1,
				action: 'manual',
				value: 'COOL'
			}, {
				time: START + 13 * HOUR + shift,
				pod: 1,
				action: 'auto'
			}, {
				time: START + 15 * HOUR + shift,
				pod: 4,
				action: 'remote',
				value: {
					on: true,
					mode: 'HEAT',
					via: 'app'
				}
			}, {
				time: START + 18 * HOUR + shift,
				pod: 4,
				action: 'remote',
				value: {
					on: false,
					mode: 'HEAT',
					via: 'ir'
				}
			}]
		})
	},
	// 429 bursts on AC and Climate React writes, the plugin down for an hour, and restarts with and without the save
	'failures': (cell, seed) => {
		return cellOptions(cell, seed, {
			baseDrift: {
				amplitude: 3,
				periodHours: 24
			},
			failures: [{
				from: START + 2 * HOUR,
				to: START + 10 * HOUR,
				rate: 0.6,
				kinds: ['ac', 'climateReact']
			}],
			outages: [{
				from: START + 14 * HOUR,
				to: START + 15 * HOUR
			}],
			actions: [{
				time: START + 7 * HOUR,
				pod: 0,
				action: 'restart'
			}, {
				time: START + 19 * HOUR,
				pod: 0,
				action: 'restart',
				value: { lost: true }
			}]
		})
	},
	// Pods offline for an hour or two, back reading low (December's reconnects, or 8 Dec's slower one on odd seeds),
	// with the 60 minute settle window
	'pod outages': (cell, seed) => {
		return cellOptions(cell, seed, {
			rooms: HOUSE_ROOMS,
			bases: [21, 22, 22.5, 23, 21.5],
			baseDrift: {
				amplitude: 1.5,
				periodHours: 24
			},
			settleWindow: true,
			outageTau: seed % 2 ? 15 * MINUTE : undefined,
			podOutages: [{
				pod: 1,
				from: START + 6 * HOUR,
				to: START + 8 * HOUR
			}, {
				pod: 3,
				from: START + 14 * HOUR,
				to: START + 15 * HOUR
			}]
		})
	}
}

/**
 * Registers one test per cell whose index modulo `of` is `part`
 * @param {number} part
 * @param {number} of
 */
export function registerMatrix(part, of) {
	CELLS.forEach((cell, index) => {
		if (index % of !== part) {
			return
		}

		test(`settings matrix cell ${index + 1}/${CELLS.length} (${cell.full ? 'full' : 'pairwise'}): ${cellLabel(cell)}`, async t => {
			const failures = []
			const falseForces = []
			const total = emptyCost()
			const isLive = sameSettings(cell, LIVE)

			for (const [family, build] of Object.entries(FAMILIES)) {
				const cost = emptyCost()

				for (const seed of SEEDS) {
					const sim = simulate(build(cell, seed))

					try {
						assertRangeModel(sim, `${family} seed ${seed}`)
					} catch (error) {
						failures.push(error.message.split('\n')[0])
					}

					falseForces.push(...falseStartForces(sim).map(force => {
						return `${family} seed ${seed} pod ${force.pod} at ${((force.time - START) / MINUTE).toFixed(1)} min`
					}))
					addCost(cost, sim)
					addCost(total, sim)
				}

				if (isLive) {
					t.diagnostic(`${family}: ${costLine(cost)}`)
				}
			}

			t.diagnostic(`all families: ${costLine(total)}`)
			assert.deepEqual(failures, [])

			const sims = Object.keys(FAMILIES).length * SEEDS.length

			await t.test(`no false missed-start detection (${falseForces.length} in ${sims} simulations)`, { todo: falseForces.length > 0 && `${falseForces.length} would-be force-starts with no start lost: ${falseForces.slice(0, 5).join('; ')}` }, () => {
				assert.deepEqual(falseForces, [])
			})
		})
	})
}
