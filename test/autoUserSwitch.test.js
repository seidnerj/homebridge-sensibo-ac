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

// sharedOutdoorUnit on as in the house, and off once
for (const [season, stopInsideRange, sharedOutdoorUnit] of SEASONS.flatMap(each => {
	return [[each, false, true], [each, true, true], [each, false, false]]
})) {
	test(`users switch the house's rooms into AUTO (${season.name}, autoStopInsideRange ${stopInsideRange ? 'on' : 'off'}, sharedOutdoorUnit ${sharedOutdoorUnit ? 'on' : 'off'}, ${SEEDS.length} seeds)`, t => {
		const failures = []
		const outcomes = []
		const cost = emptyCost()

		for (const seed of SEEDS) {
			const sim = switchSim(season, seed, stopInsideRange, sharedOutdoorUnit)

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
			// A run going when AUTO is picked inside the range is not stopped short of its far line; with
			// autoStopInsideRange it is stopped within two refreshes (readings are seen up to 3 minutes late)
			const wrongEnd = seedOutcomes.filter(outcome => {
				if (!outcome.inside || !outcome.runningMode) {
					return false
				}

				if (stopInsideRange) {
					return outcome.stepInside && outcome.nextAt > outcome.time + 5 * MINUTE && (!outcome.end || outcome.end.time > outcome.time + 5 * MINUTE)
				}

				return outcome.end && outcome.end.time < outcome.nextAt
					&& (outcome.runningMode === 'HEAT' ? outcome.endRoom < TARGET + WIDTH - 1e-9 : outcome.endRoom > TARGET + 1e-9)
			})

			if (wrongEnd.length) {
				failures.push(`seed ${seed}: a run going when AUTO was picked inside the range ${stopInsideRange ? 'was not stopped within 5 minutes' : 'stopped short of its far line'} ${JSON.stringify(wrongEnd.map(outcome => {
					return `pod ${outcome.pod} ${outcome.runningMode} switched at ${((outcome.time - START) / MINUTE).toFixed(1)}m, ended ${outcome.end ? `${((outcome.end.time - START) / MINUTE).toFixed(1)}m room ${outcome.endRoom}` : 'no'}`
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
