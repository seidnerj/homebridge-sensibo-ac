// Users switching pods into AUTO (userSwitch.js): the plugin keeps its guarantees, and what a switch leads to is
// reported per cell: how soon the AC starts, how often AUTO rests or does nothing, and what the run costs.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
	assertLoop, assertPlugin, quantile
} from './simulationChecks.js'
import {
	podCost, SWITCH_DRIFTS, SWITCH_SEASONS, SWITCH_SEEDS, switchOutcomes, switchSim
} from './userSwitch.js'

/**
 * @param {number[]} values
 * @returns {string}
 */
function median(values) {
	return values.length ? quantile(values, 0.5).toFixed(1) : '-'
}

for (const season of SWITCH_SEASONS) {
	for (const restartDrift of SWITCH_DRIFTS) {
		test(`users switch the house's rooms into AUTO (${season.name}, restartDrift ${restartDrift}, ${SWITCH_SEEDS.length} seeds): the plugin keeps its guarantees`, t => {
			const failures = []
			const outcomes = []
			const costs = []

			for (const seed of SWITCH_SEEDS) {
				const sim = switchSim(season, restartDrift, seed)

				try {
					assertPlugin(sim)
					assertLoop(sim)
				} catch (error) {
					failures.push(`seed ${seed}: ${error.message.split('\n')[0]}`)
				}

				outcomes.push(...switchOutcomes(sim, season, restartDrift))
				costs.push(...sim.pods.map(pod => {
					return podCost(pod, season)
				}))
			}

			const idle = outcomes.filter(outcome => {
				return !outcome.wasOn
			})
			const started = idle.filter(outcome => {
				return outcome.startMinutes !== null
			}).map(outcome => {
				return outcome.startMinutes
			})
			const inBand = idle.filter(outcome => {
				return outcome.inBand
			})
			const sum = key => {
				return costs.reduce((total, cost) => {
					return total + cost[key]
				}, 0)
			}

			t.diagnostic(`${idle.length} switches with the AC off (${outcomes.length - idle.length} with it on): started ${started.length} (within 10 min ${started.filter(minutes => {
				return minutes <= 10
			}).length}, median ${median(started)} min, p90 ${started.length ? quantile(started, 0.9).toFixed(1) : '-'} min), REST first ${idle.filter(outcome => {
				return outcome.startMinutes === null && outcome.restMinutes !== null
			}).length}, nothing within 2 h ${idle.filter(outcome => {
				return outcome.startMinutes === null && outcome.restMinutes === null
			}).length}; in the band ${inBand.length}, of them started within 10 min ${inBand.filter(outcome => {
				return outcome.startMinutes !== null && outcome.startMinutes <= 10
			}).length}; starts in the other mode ${idle.filter(outcome => {
				return outcome.startMode !== null && outcome.startMode !== season.mode
			}).length}`)
			t.diagnostic(`per pod-day: starts ${(sum('starts') / costs.length).toFixed(2)}, AC on ${(sum('onMinutes') / costs.length).toFixed(0)} min, more than 1 °C uncomfortable ${(sum('offMinutes') / costs.length).toFixed(0)} min; starts within 3 h of the other mode ${sum('opposite3h')}, starts in the other mode ${sum('wrong')}; p90 past the target on the uncomfortable side ${quantile(costs.flatMap(cost => {
				return cost.past
			}), 0.9).toFixed(2)} °C`)
			assert.deepEqual(failures, [])
		})
	}
}
