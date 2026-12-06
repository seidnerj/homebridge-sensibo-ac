import {
	afterEach, beforeEach, test
} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'fs/promises'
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
