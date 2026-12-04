import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
	climateReactThresholds, targetFromThresholds
} from '../homekit/climateReactThresholds.js'

const celsius = {
	usesFahrenheit: false,
	overshoot: 1,
	restartDrift: 0,
	offset: 0
}

test('heating starts below the target by the restart drift and stops past it by the overshoot', () => {
	assert.deepEqual(climateReactThresholds('HEAT', 24, celsius), {
		low: 24,
		high: 25,
		start: 24,
		stop: 25
	})
})

test('cooling mirrors heating', () => {
	assert.deepEqual(climateReactThresholds('COOL', 24, {
		...celsius,
		restartDrift: 1
	}), {
		low: 23,
		high: 25,
		start: 25,
		stop: 23
	})
})

test('a Fahrenheit degree is 1.8 per configured step, and the offset shifts the band', () => {
	const fahrenheit = climateReactThresholds('HEAT', 24, {
		usesFahrenheit: true,
		overshoot: 1,
		restartDrift: 1,
		offset: 0.5
	})

	assert.ok(Math.abs(fahrenheit.low - 22.7) < 1e-9)
	assert.ok(Math.abs(fahrenheit.high - 26.3) < 1e-9)
})

test('targetFromThresholds inverts climateReactThresholds', () => {
	for (const direction of /** @type {const} */ (['HEAT', 'COOL'])) {
		const settings = {
			usesFahrenheit: true,
			overshoot: 2,
			restartDrift: 1,
			offset: 0.3
		}
		const {
			low, high
		} = climateReactThresholds(direction, 23, settings)

		assert.ok(Math.abs(targetFromThresholds(direction, low, high, settings) - 23) < 1e-9)
	}
})
