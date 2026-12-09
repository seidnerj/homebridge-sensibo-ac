/**
 * Users switching pods into AUTO, in the house's rooms (HOUSE_ROOMS) with the live settings, over two days: Active off
 * then on, manual HEAT or COOL (sometimes the wrong one) then AUTO, and the range moved, at seeded times. Every run is
 * held to the design's pass/fail (simulationChecks.assertRangeModel), and to what a switch itself must do:
 * - after the user's Active off the AC stays off until Active on
 * - a run going when AUTO is picked with the room inside the range is not stopped before the room reaches its far
 *   line (HEAT the top, COOL the bottom)
 * What each switch led to goes out as diagnostics.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
	MINUTE, START
} from './autoSimulator.js'
import {
	addCost, assertRangeModel, costLine, emptyCost, minutes, quantile
} from './simulationChecks.js'
import {
	onWhileActiveOff, SEASONS, SEEDS, switchOutcomes, switchSim, TARGET, WIDTH
} from './userSwitch.js'

for (const season of SEASONS) {
	test(`users switch the house's rooms into AUTO (${season.name}, ${SEEDS.length} seeds)`, t => {
		const failures = []
		const outcomes = []
		const cost = emptyCost()

		for (const seed of SEEDS) {
			const sim = switchSim(season, seed)

			try {
				assertRangeModel(sim, `seed ${seed}`)
			} catch (error) {
				failures.push(error.message.split('\n')[0])
			}

			const onAfterOff = onWhileActiveOff(sim)

			if (onAfterOff.length) {
				failures.push(`seed ${seed}: AC on after the user's Active off ${minutes(onAfterOff)}`)
			}

			const seedOutcomes = switchOutcomes(sim)
			// A run going when AUTO is picked inside the range is not stopped short of its far line
			const cutShort = seedOutcomes.filter(outcome => {
				return outcome.inside && outcome.runningMode && outcome.end && outcome.end.time < outcome.nextAt
					&& (outcome.runningMode === 'HEAT' ? outcome.endRoom < TARGET + WIDTH - 1e-9 : outcome.endRoom > TARGET + 1e-9)
			})

			if (cutShort.length) {
				failures.push(`seed ${seed}: a run stopped short of its far line after AUTO was picked ${JSON.stringify(cutShort.map(outcome => {
					return `pod ${outcome.pod} ${outcome.runningMode} at ${((outcome.end.time - START) / MINUTE).toFixed(1)}m room ${outcome.endRoom}`
				}))}`)
			}

			outcomes.push(...seedOutcomes)
			addCost(cost, sim)
		}

		const idleInside = outcomes.filter(outcome => {
			return outcome.inside && !outcome.runningMode
		})
		const runningInside = outcomes.filter(outcome => {
			return outcome.inside && outcome.runningMode
		})
		const outside = outcomes.filter(outcome => {
			return !outcome.inside && !outcome.runningMode
		})
		const startMinutes = outside.filter(outcome => {
			return outcome.start
		}).map(outcome => {
			return (outcome.start.time - outcome.time) / MINUTE
		})

		t.diagnostic(`${outcomes.length} switches into AUTO: ${idleInside.length} with the room inside the range and the AC off (a start within 2 h ${idleInside.filter(outcome => {
			return outcome.start
		}).length}), ${runningInside.length} inside with a run going (ended within 2 h ${runningInside.filter(outcome => {
			return outcome.end
		}).length}), ${outside.length} with the room outside and the AC off (started ${startMinutes.length}, median ${quantile(startMinutes, 0.5).toFixed(1)} min, max ${quantile(startMinutes, 1).toFixed(1)} min)`)
		t.diagnostic(costLine(cost))
		assert.deepEqual(failures, [])
	})
}
