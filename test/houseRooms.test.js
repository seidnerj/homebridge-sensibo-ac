/**
 * The simulator's house rooms (autoSimulator.js HOUSE_ROOMS) against the house's Eve history (28 winter days, 10-minute
 * averages, HEAT, Climate React 24-25, quiet fan): each room cycles Climate React for 8 hours at base 22.7 on its low
 * fan, then stops at a peak and drifts free for 5 hours, measured as the Eve data was (10-minute averages, the drop
 * from the peak bin, an exponential fit with a free base from 20 minutes after the stop).
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
	FAN_POWER, HOUSE_ROOMS, stepRoom
} from './autoSimulator.js'

const TICK_HOURS = 15 / 3600
const BIN_TICKS = 40
const BASE = 22.7

/**
 * @param {import('./autoSimulator.js').Room} room
 * @returns {{drops: Object<number, number>, tau: number, runMinutes: number, offMinutes: number}}
 */
function measure(room) {
	const state = {
		air: BASE,
		wall: BASE
	}
	const airs = []
	const runs = []
	const offs = []
	let on = false
	let changed = 0
	let stop = null

	for (let tick = 0; tick < 14 / TICK_HOURS; tick++) {
		const hours = tick * TICK_HOURS

		// Climate React on a pod reading every 90 s
		if (stop === null && tick % 6 === 0) {
			if (!on && state.air <= 24) {
				offs.push(hours - changed)
				on = true
				changed = hours
			} else if (on && state.air >= 25) {
				runs.push(hours - changed)
				on = false
				changed = hours
				stop = hours >= 8 ? tick : null
			}
		}

		stepRoom(room, state, BASE, [on ? room.power * FAN_POWER.low : 0], TICK_HOURS)
		airs.push(state.air)
	}

	assert.ok(stop !== null, `${room.name} never reached 25 °C after hour 8`)

	const bin = k => {
		const from = stop + Math.round((k - 0.5) * BIN_TICKS)

		return airs.slice(from, from + BIN_TICKS).reduce((sum, air) => {
			return sum + air
		}, 0) / BIN_TICKS
	}
	const peak = Math.max(bin(-1), bin(0), bin(1))
	const points = Array.from({ length: 28 }, (_, index) => {
		return [(index + 2) / 6, bin(index + 2)]
	})
	let best = {
		error: Infinity,
		tau: NaN
	}

	for (let tau = 0.1; tau <= 30; tau *= 1.02) {
		const xs = points.map(([hours]) => {
			return Math.exp(-hours / tau)
		})
		const meanX = xs.reduce((sum, x) => {
			return sum + x
		}, 0) / xs.length
		const meanY = points.reduce((sum, [, y]) => {
			return sum + y
		}, 0) / points.length
		const slope = xs.reduce((sum, x, index) => {
			return sum + (x - meanX) * (points[index][1] - meanY)
		}, 0) / xs.reduce((sum, x) => {
			return sum + (x - meanX) ** 2
		}, 0)
		const error = xs.reduce((sum, x, index) => {
			return sum + (meanY + slope * (x - meanX) - points[index][1]) ** 2
		}, 0)

		if (error < best.error) {
			best = {
				error,
				tau
			}
		}
	}

	const recent = values => {
		return values.slice(-4).reduce((sum, value) => {
			return sum + value
		}, 0) / 4 * 60
	}

	return {
		drops: Object.fromEntries([10, 20, 30, 60, 120].map(minutes => {
			return [minutes, peak - bin(minutes / 10)]
		})),
		tau: best.tau,
		runMinutes: recent(runs),
		offMinutes: recent(offs)
	}
}

// Free-drift time constants per room from the Eve fits, hours, with the fit's spread
const TAU = {
	'Living Room': [1.5, 3],
	'Master Bedroom': [0.5, 1],
	'Kids Bedroom': [1, 1.8],
	'Study': [1, 1.8],
	'Game Room': [1.5, 3]
}

for (const room of HOUSE_ROOMS) {
	test(`${room.name}: the post-run drop, free-drift time constant and low-fan run match the house`, t => {
		const result = measure(room)

		t.diagnostic(`drops ${Object.entries(result.drops).map(([minutes, drop]) => {
			return `${minutes} min ${drop.toFixed(2)}`
		}).join(', ')} °C | tau ${result.tau.toFixed(2)} h | run ${result.runMinutes.toFixed(1)} min, off ${result.offMinutes.toFixed(1)} min`)
		// The house: 0.25-0.4 °C at 10 minutes (single rooms 0.14-0.42 by median), about 0.7 at 20, about 1 at 30,
		// 1-1.4 at 60, 1.3-1.9 at 120
		assert.ok(result.drops[10] >= 0.1 && result.drops[10] <= 0.5, `drop at 10 min ${result.drops[10].toFixed(2)}`)
		assert.ok(result.drops[30] >= 0.5 && result.drops[30] <= 1.1, `drop at 30 min ${result.drops[30].toFixed(2)}`)
		assert.ok(result.drops[120] >= 1 && result.drops[120] <= 2.1, `drop at 120 min ${result.drops[120].toFixed(2)}`)
		// Never the old abstract room's 2-minute fall: the 10-minute drop is under half the 30-minute one
		assert.ok(result.drops[10] < result.drops[30] / 2, 'the air falls toward the walls over tens of minutes')
		assert.ok(result.tau >= TAU[room.name][0] && result.tau <= TAU[room.name][1], `tau ${result.tau.toFixed(2)} h`)
		// A low-fan run lifts the room 1 °C in 8-15 minutes (4-6 °C/h, Master Bedroom about 10 minutes)
		assert.ok(result.runMinutes >= 8 && result.runMinutes <= 15, `run ${result.runMinutes.toFixed(1)} min`)

		if (room.name === 'Master Bedroom') {
			// Overnight in Climate React 24-25: 30-40 minutes off between runs
			assert.ok(result.offMinutes >= 25 && result.offMinutes <= 45, `off ${result.offMinutes.toFixed(1)} min`)
		}
	})
}
