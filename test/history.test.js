import {
	afterEach, beforeEach, test
} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'fs/promises'
import { readFileSync } from 'fs'
import os from 'os'
import path from 'path'
import zlib from 'zlib'
import { createHistory } from '../sensibo/history.js'

let dir
let warnings
const log = {
	warn: (...args) => {
		warnings.push(args.join(' '))
	},
	easyDebug: () => {}
}

/**
 * @param   {string}  file
 * @returns {Promise<object[]>}
 */
async function lines(file) {
	const text = await fs.readFile(file, 'utf8')

	return text.trim().split('\n').map(line => {
		return JSON.parse(line)
	})
}

/**
 * @param   {string}  time
 * @param   {number}  n
 * @returns {object}
 */
function record(time, n) {
	return {
		time,
		source: 'plugin',
		type: 'test',
		n
	}
}

beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), 'history-'))
	warnings = []
})

afterEach(async () => {
	await fs.rm(dir, {
		recursive: true,
		force: true
	})
})

test('appends one JSON line per record to <dir>/<podId>/<YYYY-MM>.jsonl', async () => {
	const history = createHistory({
		dir,
		log
	})

	history.append('pod1', record('2026-12-06T10:00:00Z', 1))
	history.append('pod1', record('2026-12-06T10:01:00Z', 2))
	await history.flush()

	assert.deepEqual(await lines(path.join(dir, 'pod1', '2026-12.jsonl')), [record('2026-12-06T10:00:00Z', 1), record('2026-12-06T10:01:00Z', 2)])
})

test('a record is written as it was when appended, not as a later change left it', async () => {
	const history = createHistory({
		dir,
		log
	})
	const live = {
		...record('2026-12-06T10:00:00Z', 1),
		smartMode: { enabled: true }
	}

	history.append('pod1', live)
	live.smartMode.enabled = false
	live.n = 2
	await history.flush()

	assert.deepEqual(await lines(path.join(dir, 'pod1', '2026-12.jsonl')), [{
		...record('2026-12-06T10:00:00Z', 1),
		smartMode: { enabled: true }
	}])
})

test('a record that cannot be serialized warns and never throws', async () => {
	const history = createHistory({
		dir,
		log
	})
	const circular = record('2026-12-06T10:00:00Z', 1)

	circular.self = circular

	assert.doesNotThrow(() => {
		history.append('pod1', circular)
		history.append('pod1', record('not a time', 2))
	})
	history.append('pod1', record('2026-12-06T10:01:00Z', 3))
	await history.flush()

	assert.deepEqual((await lines(path.join(dir, 'pod1', '2026-12.jsonl'))).map(line => {
		return line.n
	}), [3])
	assert.equal(warnings.length, 2)
})

test('the history directory is created by the first write', async () => {
	const missing = path.join(dir, 'history')
	const history = createHistory({
		dir: missing,
		log
	})

	history.append('pod1', record('2026-12-06T10:00:00Z', 1))
	await history.flush()

	assert.deepEqual(await lines(path.join(missing, 'pod1', '2026-12.jsonl')), [record('2026-12-06T10:00:00Z', 1)])
	assert.deepEqual(warnings, [])
})

test('null pod writes to _platform', async () => {
	const history = createHistory({
		dir,
		log
	})

	history.append(null, record('2026-12-06T10:00:00Z', 1))
	await history.flush()

	assert.deepEqual(await lines(path.join(dir, '_platform', '2026-12.jsonl')), [record('2026-12-06T10:00:00Z', 1)])
})

test('rollover gzips the past month once', async () => {
	const history = createHistory({
		dir,
		log
	})

	history.append('pod1', record('2026-11-30T23:59:00Z', 1))
	history.append('pod1', record('2026-12-01T00:01:00Z', 2))
	await history.flush()

	const gz = path.join(dir, 'pod1', '2026-11.jsonl.gz')
	const november = zlib.gunzipSync(await fs.readFile(gz)).toString('utf8').trim()

	assert.deepEqual(JSON.parse(november), record('2026-11-30T23:59:00Z', 1))
	await assert.rejects(fs.stat(path.join(dir, 'pod1', '2026-11.jsonl')))
	assert.deepEqual(await lines(path.join(dir, 'pod1', '2026-12.jsonl')), [record('2026-12-01T00:01:00Z', 2)])

	const before = (await fs.stat(gz)).mtimeMs

	history.append('pod1', record('2026-12-01T00:02:00Z', 3))
	await history.flush()

	assert.equal((await fs.stat(gz)).mtimeMs, before)
})

test('startup gzips a past month left plain', async () => {
	await fs.mkdir(path.join(dir, 'pod1'))
	await fs.writeFile(path.join(dir, 'pod1', '2026-10.jsonl'), JSON.stringify(record('2026-10-05T00:00:00Z', 0)) + '\n')

	const history = createHistory({
		dir,
		log
	})

	history.append('pod1', record('2026-12-06T10:00:00Z', 1))
	await history.flush()

	await fs.stat(path.join(dir, 'pod1', '2026-10.jsonl.gz'))
	await assert.rejects(fs.stat(path.join(dir, 'pod1', '2026-10.jsonl')))
})

test('a failing write warns once and never throws', async () => {
	const file = path.join(dir, 'not-a-dir')

	await fs.writeFile(file, '')

	const history = createHistory({
		dir: file,
		log
	})

	history.append('pod1', record('2026-12-06T10:00:00Z', 1))
	history.append('pod1', record('2026-12-06T10:01:00Z', 2))
	history.append('pod1', record('2026-12-06T10:02:00Z', 3))
	await history.flush()

	assert.equal(warnings.length, 1)
})

test('writes keep order per pod under concurrency', async () => {
	const history = createHistory({
		dir,
		log
	})

	for (let n = 0; n < 200; n++) {
		history.append(n % 2 ? 'pod1' : 'pod2', record('2026-12-06T10:00:00Z', n))
	}

	await history.flush()

	const order = (await lines(path.join(dir, 'pod1', '2026-12.jsonl'))).map(line => {
		return line.n
	})

	assert.deepEqual(order, Array.from({ length: 100 }, (_, i) => {
		return 2 * i + 1
	}))
})

/**
 * Every line written for a pod, across plain and gzipped month files
 * @param   {string}  pod
 * @returns {Promise<number[]>}
 */
async function allNumbers(pod) {
	const podDir = path.join(dir, pod)
	const numbers = []

	for (const file of await fs.readdir(podDir)) {
		const raw = await fs.readFile(path.join(podDir, file))
		const text = file.endsWith('.gz') ? zlib.gunzipSync(raw).toString('utf8') : raw.toString('utf8')

		for (const line of text.trim().split('\n').filter(Boolean)) {
			numbers.push(JSON.parse(line).n)
		}
	}

	return numbers.sort((x, y) => {
		return x - y
	})
}

test('records out of time order around a month end lose nothing and never gzip the newest month', async () => {
	const history = createHistory({
		dir,
		log
	})

	history.append('pod1', record('2026-11-30T23:58:00Z', 1))
	history.append('pod1', record('2026-12-01T00:00:10Z', 2))
	history.append('pod1', record('2026-11-30T23:59:55Z', 3))
	history.append('pod1', record('2026-12-01T00:01:00Z', 4))
	history.append('pod1', record('2026-11-30T23:59:58Z', 5))
	await history.flush()

	assert.deepEqual(await allNumbers('pod1'), [1, 2, 3, 4, 5])
	await assert.rejects(fs.stat(path.join(dir, 'pod1', '2026-12.jsonl.gz')))
})

test('a past month left both plain and gzipped is merged, not overwritten', async () => {
	const podDir = path.join(dir, 'pod1')

	await fs.mkdir(podDir)
	await fs.writeFile(path.join(podDir, '2026-10.jsonl.gz'), zlib.gzipSync(JSON.stringify(record('2026-10-01T00:00:00Z', 1)) + '\n'))
	await fs.writeFile(path.join(podDir, '2026-10.jsonl'), JSON.stringify(record('2026-10-31T00:00:00Z', 2)) + '\n')

	const history = createHistory({
		dir,
		log
	})

	history.append('pod1', record('2026-12-06T10:00:00Z', 3))
	await history.flush()

	assert.deepEqual(await allNumbers('pod1'), [1, 2, 3])
	await assert.rejects(fs.stat(path.join(podDir, '2026-10.jsonl')))
})

test('a gzip that fails does not stop appends, and warns once', async () => {
	const podDir = path.join(dir, 'pod1')
	const stuck = path.join(podDir, '2026-10.jsonl')

	await fs.mkdir(podDir)
	await fs.writeFile(stuck, JSON.stringify(record('2026-10-01T00:00:00Z', 0)) + '\n')
	await fs.chmod(stuck, 0)

	const history = createHistory({
		dir,
		log
	})

	history.append('pod1', record('2026-12-06T10:00:00Z', 1))
	history.append('pod1', record('2026-12-06T10:01:00Z', 2))
	await history.flush()
	await fs.chmod(stuck, 0o644)

	assert.deepEqual((await lines(path.join(podDir, '2026-12.jsonl'))).map(line => {
		return line.n
	}), [1, 2])
	assert.equal(warnings.length, 1)
})

/**
 * The numbers in a pod's plain month file, read synchronously
 * @param   {string}  pod
 * @param   {string}  month
 * @returns {number[]}
 */
function readNumbersSync(pod, month) {
	return readFileSync(path.join(dir, pod, `${month}.jsonl`), 'utf8').trim().split('\n').filter(Boolean).map(line => {
		return JSON.parse(line).n
	})
}

test('flushSync writes every queued line at once, in order, and the async writer does not write them again', async () => {
	const history = createHistory({
		dir,
		log
	})

	history.append('pod1', record('2026-12-06T10:00:00Z', 1))
	history.append('pod1', record('2026-12-06T10:01:00Z', 2))
	history.append(null, record('2026-12-06T10:02:00Z', 3))

	assert.equal(history.flushSync(), true)
	assert.deepEqual(readNumbersSync('pod1', '2026-12'), [1, 2])
	assert.deepEqual(readNumbersSync('_platform', '2026-12'), [3])

	await history.flush()

	assert.deepEqual(readNumbersSync('pod1', '2026-12'), [1, 2])
	assert.deepEqual(readNumbersSync('_platform', '2026-12'), [3])
})

test('flushSync with an async write in flight writes each line exactly once, and says whether all are on disk', async () => {
	for (let yields = 0; yields < 12; yields++) {
		const pod = `pod${yields}`
		const history = createHistory({
			dir,
			log
		})

		for (let n = 0; n < 20; n++) {
			history.append(pod, record('2026-12-06T10:00:00Z', n))
		}

		for (let i = 0; i < yields; i++) {
			await new Promise(resolve => {
				setImmediate(resolve)
			})
		}

		const complete = history.flushSync()

		// true promises every line is on disk now, before anything else runs
		if (complete) {
			assert.equal(readNumbersSync(pod, '2026-12').length, 20, `after ${yields} yields`)
		}

		await history.flush()

		assert.deepEqual(await allNumbers(pod), Array.from({ length: 20 }, (_, i) => {
			return i
		}), `after ${yields} yields`)
	}
})

test('flushSync keeps the month rules: a late record goes to the newest month, also one found on disk', async () => {
	await fs.mkdir(path.join(dir, 'pod2'))
	await fs.writeFile(path.join(dir, 'pod2', '2026-12.jsonl'), JSON.stringify(record('2026-12-01T00:00:00Z', 0)) + '\n')

	const history = createHistory({
		dir,
		log
	})

	history.append('pod1', record('2026-11-30T23:58:00Z', 1))
	history.append('pod1', record('2026-12-01T00:00:10Z', 2))
	history.append('pod1', record('2026-11-30T23:59:55Z', 3))
	history.append('pod2', record('2026-11-30T23:59:00Z', 4))

	assert.equal(history.flushSync(), true)
	assert.deepEqual(readNumbersSync('pod1', '2026-11'), [1])
	assert.deepEqual(readNumbersSync('pod1', '2026-12'), [2, 3])
	assert.deepEqual(readNumbersSync('pod2', '2026-12'), [0, 4])
	await history.flush()
})

test('flushSync never throws: a failed write is logged at debug and reported as incomplete', async () => {
	const file = path.join(dir, 'not-a-dir')
	const debug = []

	await fs.writeFile(file, '')

	const history = createHistory({
		dir: file,
		log: {
			warn: log.warn,
			easyDebug: (...args) => {
				debug.push(args.join(' '))
			}
		}
	})

	history.append('pod1', record('2026-12-06T10:00:00Z', 1))

	assert.equal(history.flushSync(), false)
	assert.equal(debug.length, 1)
	assert.equal(history.flushSync(), true)
	await history.flush()
})
