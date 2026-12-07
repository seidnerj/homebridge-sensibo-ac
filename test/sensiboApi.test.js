import {
	afterEach, beforeEach, test
} from 'node:test'
import assert from 'node:assert/strict'
import axios from 'axios'
import SensiboApi, { isRefusal } from '../sensibo/SensiboAPI.js'
import { fakePlatform } from './helpers.js'

let requests
let response
const originalAdapter = axios.defaults.adapter

beforeEach(() => {
	requests = []
	response = {
		status: 'success',
		result: []
	}
	axios.defaults.adapter = async config => {
		requests.push(config)

		return {
			data: response,
			status: 200,
			statusText: 'OK',
			headers: {},
			config
		}
	}
})

afterEach(() => {
	axios.defaults.adapter = originalAdapter
})

function apiPlatform(config) {
	return fakePlatform({
		apiKey: 'key123',
		PLUGIN_VERSION: '3.0.2',
		locationsToInclude: [],
		devicesToExclude: [],
		...config
	})
}

function device(id, roomName, locationName) {
	return {
		id,
		serial: id + '-serial',
		room: { name: roomName },
		location: {
			id: locationName + '-id',
			name: locationName,
			address: ['1 Main St'],
			occupancy: 'home'
		},
		smartMode: null
	}
}

test('requests carry the API key and integration name as query params', async () => {
	const api = await SensiboApi(apiPlatform({}))

	await api.getAllDevices()

	assert.equal(requests[0].baseURL, 'https://home.sensibo.com/api/v2')
	assert.equal(requests[0].params.apiKey, 'key123')
	assert.equal(requests[0].params.integration, 'homebridge-sensibo-ac@3.0.2')
	assert.match(requests[0].url, /^\/users\/me\/pods\?fields=/)
})

test('getAllDevices strips the address and fills in a missing smartMode', async () => {
	const api = await SensiboApi(apiPlatform({}))

	response.result = [device('pod1', 'Study', 'Home')]

	const [result] = await api.getAllDevices()

	assert.deepEqual(result.location, {
		occupancy: 'home',
		name: 'Home',
		id: 'Home-id'
	})
	assert.deepEqual(result.smartMode, { enabled: false })
})

test('getAllDevices applies devicesToExclude (id, serial, room) and locationsToInclude', async () => {
	response.result = [device('a', 'Study', 'Home'), device('b', 'Kitchen', 'Home'), device('c', 'Office', 'Work'), device('d', 'Den', 'Home')]

	const excluded = await (await SensiboApi(apiPlatform({ devicesToExclude: ['a', 'b-serial', 'Den'] }))).getAllDevices()
	const located = await (await SensiboApi(apiPlatform({ locationsToInclude: ['Work'] }))).getAllDevices()

	assert.deepEqual(excluded.map(d => {
		return d.id
	}), ['c'])
	assert.deepEqual(located.map(d => {
		return d.id
	}), ['c'])
})

test('setDeviceACState POSTs the state to the pod', async () => {
	const api = await SensiboApi(apiPlatform({}))

	await api.setDeviceACState('pod1', {
		on: true,
		mode: 'cool'
	})

	assert.equal(requests[0].method, 'post')
	assert.equal(requests[0].url, '/pods/pod1/acStates')
	assert.deepEqual(JSON.parse(requests[0].data), {
		acState: {
			on: true,
			mode: 'cool'
		}
	})
})

test('setDeviceClimateReactState POSTs to smartmode', async () => {
	const api = await SensiboApi(apiPlatform({}))

	await api.setDeviceClimateReactState('pod1', { enabled: true })

	assert.equal(requests[0].method, 'post')
	assert.equal(requests[0].url, '/pods/pod1/smartmode')
	assert.deepEqual(JSON.parse(requests[0].data), { enabled: true })
})

test('syncDeviceState PATCHes on with a state-correction reason', async () => {
	const api = await SensiboApi(apiPlatform({}))

	await api.syncDeviceState('pod1', false)

	assert.equal(requests[0].method, 'patch')
	assert.equal(requests[0].url, '/pods/pod1/acStates/on')
	assert.deepEqual(JSON.parse(requests[0].data), {
		newValue: false,
		reason: 'StateCorrectionByUser'
	})
})

test('a non-success response rejects with the response body', async () => {
	const api = await SensiboApi(apiPlatform({}))

	response = {
		status: 'failure',
		reason: 'bad',
		message: 'nope'
	}

	await assert.rejects(api.setDeviceACState('pod1', {}), {
		reason: 'bad',
		message: 'nope'
	})
})

test('a non-transient HTTP error is not retried and rejects with the URL and message', async () => {
	const api = await SensiboApi(apiPlatform({}))

	axios.defaults.adapter = async config => {
		requests.push(config)
		const error = new Error('Request failed with status code 400')

		error.config = config
		error.response = {
			data: { reason: 'bad request' },
			status: 400
		}
		throw error
	}

	await assert.rejects(api.setDeviceACState('pod1', {}), {
		errorURL: 'https://home.sensibo.com/api/v2/pods/pod1/acStates',
		message: 'Request failed with status code 400',
		response: { reason: 'bad request' },
		status: 400
	})
	assert.equal(requests.length, 1)
})

test('isRefusal: a 4xx other than 429 and an answer that is not a success are refusals, the rest are not', async () => {
	const api = await SensiboApi(apiPlatform({}))
	/**
	 * @param   {null|number}  status  the HTTP status to fail with, null for a connection failure
	 * @returns {Promise<any>}         what setDeviceClimateReactState rejects with
	 */
	const rejection = async status => {
		axios.defaults.adapter = async config => {
			const error = new Error(status === null ? 'socket hang up' : `Request failed with status code ${status}`)

			error.config = config

			if (status !== null) {
				error.response = {
					data: { reason: 'x' },
					status
				}
			}

			throw error
		}

		return api.setDeviceClimateReactState('pod1', {}).then(() => {
			return null
		}, error => {
			return error
		})
	}

	for (const status of [400, 403, 404, 422]) {
		assert.equal(isRefusal(await rejection(status)), true, `status ${status}`)
	}

	for (const status of [429, 500, null]) {
		assert.equal(isRefusal(await rejection(status)), false, `status ${status}`)
	}

	axios.defaults.adapter = async config => {
		return {
			data: {
				status: 'failure',
				reason: 'bad',
				message: 'nope'
			},
			status: 200,
			statusText: 'OK',
			headers: {},
			config
		}
	}

	assert.equal(isRefusal(await api.setDeviceClimateReactState('pod1', {}).catch(error => {
		return error
	})), true)
	assert.equal(isRefusal(undefined), false)
})

test('getDeviceHistoricalMeasurements GETs the given number of days and returns the result', async () => {
	const api = await SensiboApi(apiPlatform({}))
	const result = {
		temperature: [{
			time: '2026-01-01T00:00:00Z',
			value: 21.5
		}],
		humidity: [{
			time: '2026-01-01T00:00:00Z',
			value: 40
		}]
	}

	response.result = result

	assert.deepEqual(await api.getDeviceHistoricalMeasurements('pod1', 1), result)
	assert.equal(requests[0].method, 'get')
	assert.equal(requests[0].url, '/pods/pod1/historicalMeasurements?days=1')
	assert.equal(requests[0].params.apiKey, 'key123')
})

test('getDeviceEvents GETs the pod events and strips addresses from them', async () => {
	const api = await SensiboApi(apiPlatform({}))

	response.result = [{
		id: 'e1',
		smartMode: null,
		location: {
			id: 'l',
			name: 'Home',
			occupancy: 'n/a',
			address: ['secret street']
		}
	}]

	assert.deepEqual(await api.getDeviceEvents('pod1'), [{
		id: 'e1',
		smartMode: { enabled: false },
		location: {
			occupancy: 'n/a',
			name: 'Home',
			id: 'l'
		}
	}])
	assert.equal(requests[0].method, 'get')
	assert.equal(requests[0].url, '/pods/pod1/events')
})

test('getDeviceEvents rejects with the response body when the status is not success', async () => {
	const api = await SensiboApi(apiPlatform({}))

	response = {
		status: 'failure',
		reason: 'bad',
		message: 'nope'
	}

	await assert.rejects(api.getDeviceEvents('pod1'), {
		status: 'failure',
		reason: 'bad',
		message: 'nope'
	})
})

test('a failed request is recorded in the history with its path and status', async () => {
	const platform = apiPlatform({})
	const recorded = []

	platform.historyRecorder = {
		recordApiError: (path, status, message) => {
			recorded.push([path, status, message])
		}
	}

	const api = await SensiboApi(platform)

	axios.defaults.adapter = async config => {
		const error = new Error('Request failed with status code 400')

		error.config = config
		error.response = {
			data: { reason: 'bad request' },
			status: 400
		}
		throw error
	}

	await assert.rejects(api.setDeviceACState('pod1', {}))
	assert.deepEqual(recorded, [['/pods/pod1/acStates', 400, 'Request failed with status code 400']])
})

test('a non-success answer is recorded in the history like a failed request', async () => {
	const platform = apiPlatform({})
	const recorded = []

	platform.historyRecorder = {
		recordApiError: (path, status, message) => {
			recorded.push([path, status, message])
		}
	}

	const api = await SensiboApi(platform)

	response = {
		status: 'failure',
		reason: 'bad',
		message: 'nope'
	}

	await assert.rejects(api.setDeviceACState('pod1', {}))
	response = 'not json'
	await assert.rejects(api.getDeviceEvents('pod1'))
	assert.deepEqual(recorded, [['/pods/pod1/acStates', 200, 'bad: nope'], ['/pods/pod1/events', 200, 'not json']])
})
