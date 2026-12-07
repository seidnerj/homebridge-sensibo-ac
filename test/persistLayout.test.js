import {
	afterEach, beforeEach, test
} from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'crypto'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import storage from 'node-persist'
import {
	fakegatoFilePattern, migratePersistLayout, openNowStore
} from '../sensibo/persistLayout.js'

let dir
const log = () => {}
const SHA = 'a'.repeat(64)
const MD5 = 'b'.repeat(32)
// fakegato names its files after the host's short name
const HOST = os.hostname().split('.')[0]
const EVE = `${HOST}_Study AC_persist.json`
const EVE_HUMIDITY = `${HOST}_Hall Humidity_persist.json`

test('the Eve file pattern uses the host\'s short name, as fakegato does', () => {
	const onPi = fakegatoFilePattern('homebridge')
	const dotted = fakegatoFilePattern('my-pi.local')

	assert.ok(onPi.test('homebridge_Study AC_persist.json'))
	assert.ok(!onPi.test('other_Study AC_persist.json'))
	assert.ok(dotted.test('my-pi_Study AC_persist.json'))
	assert.ok(!dotted.test('my-pi.local_Study AC_persist.json'))
	assert.ok(fakegatoFilePattern('a+b').test('a+b_X_persist.json'))
	assert.ok(!fakegatoFilePattern('a+b').test('aab_X_persist.json'))
})

beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sensibo-layout-'))
})

afterEach(async () => {
	await fs.rm(dir, {
		recursive: true,
		force: true
	})
})

/**
 * @param   {string}  name
 * @param   {string}  content
 * @returns {Promise<void>}
 */
async function put(name, content) {
	await fs.writeFile(path.join(dir, name), content)
}

test('copies node-persist files into now/ but not legacy MD5 ones', async () => {
	await put(SHA, '{"key":"state","value":1}')
	await put(MD5, '{"key":"old","value":2}')

	const { nowDir } = await migratePersistLayout(dir, log)

	assert.equal(nowDir, path.join(dir, 'now'))
	assert.equal(await fs.readFile(path.join(nowDir, SHA), 'utf8'), '{"key":"state","value":1}')
	await assert.rejects(fs.stat(path.join(nowDir, MD5)))
})

test('copies every fakegato file into eve/', async () => {
	await put(EVE, 'eve-ac')
	await put(EVE_HUMIDITY, 'eve-humidity')

	const { eveDir } = await migratePersistLayout(dir, log)

	assert.equal(await fs.readFile(path.join(eveDir, EVE), 'utf8'), 'eve-ac')
	assert.equal(await fs.readFile(path.join(eveDir, EVE_HUMIDITY), 'utf8'), 'eve-humidity')
})

test('originals are left in place', async () => {
	await put(SHA, 'state')
	await put(EVE, 'eve')

	await migratePersistLayout(dir, log)

	assert.equal(await fs.readFile(path.join(dir, SHA), 'utf8'), 'state')
	assert.equal(await fs.readFile(path.join(dir, EVE), 'utf8'), 'eve')
})

test('second run is a no-op', async () => {
	await put(SHA, 'old')

	const { nowDir } = await migratePersistLayout(dir, log)

	await fs.writeFile(path.join(nowDir, SHA), 'new')
	await migratePersistLayout(dir, log)

	assert.equal(await fs.readFile(path.join(nowDir, SHA), 'utf8'), 'new')
})

test('a root file newer than its copy (written by an older release after a rollback) is copied again', async () => {
	await put(SHA, 'before rollback')
	await put(EVE, 'eve before rollback')

	const {
		nowDir, eveDir
	} = await migratePersistLayout(dir, log)
	const later = new Date(Date.now() + 60 * 1000)

	await put(SHA, 'written by the older release')
	await put(EVE, 'eve written by the older release')
	await fs.utimes(path.join(dir, SHA), later, later)
	await fs.utimes(path.join(dir, EVE), later, later)
	await migratePersistLayout(dir, log)

	assert.equal(await fs.readFile(path.join(nowDir, SHA), 'utf8'), 'written by the older release')
	assert.equal(await fs.readFile(path.join(eveDir, EVE), 'utf8'), 'eve written by the older release')
	await assert.rejects(fs.stat(path.join(nowDir, `${SHA}.tmp`)))

	const evenLater = new Date(later.getTime() + 60 * 1000)

	await fs.writeFile(path.join(nowDir, SHA), 'newer in now/')
	await fs.utimes(path.join(nowDir, SHA), evenLater, evenLater)
	await migratePersistLayout(dir, log)

	assert.equal(await fs.readFile(path.join(nowDir, SHA), 'utf8'), 'newer in now/')
})

test('missing persist dir creates now/ and eve/; history/ is left to the first history write', async () => {
	const missing = path.join(dir, 'sensibo-persist')
	const dirs = await migratePersistLayout(missing, log)

	for (const sub of [dirs.nowDir, dirs.eveDir]) {
		assert.ok((await fs.stat(sub)).isDirectory())
	}

	assert.equal(dirs.historyDir, path.join(missing, 'history'))
	await assert.rejects(fs.stat(dirs.historyDir))
})

test('storage lives in now/ and legacy MD5 keys still migrate', async () => {
	const md5 = crypto.createHash('md5').update('state').digest('hex')

	await put(md5, JSON.stringify({
		key: 'state',
		value: { devices: { x: 1 } }
	}))

	const store = storage.create()

	await openNowStore(dir, store, log)

	assert.deepEqual(await store.getItem('state'), { devices: { x: 1 } })

	const sha = crypto.createHash('sha256').update('state').digest('hex')

	await fs.stat(path.join(dir, 'now', sha))
})

test('a layout that cannot be created falls back to the old flat directory, and the plugin still starts', async () => {
	await fs.writeFile(path.join(dir, 'now'), 'not a directory')

	const store = storage.create()
	const dirs = await openNowStore(dir, store, log)

	assert.equal(dirs.nowDir, dir)
	assert.equal(dirs.eveDir, dir)
	await store.setItem('state', { ok: true })
	assert.deepEqual(await store.getItem('state'), { ok: true })
})

test('a copy cut short by a crash is redone, never kept half-written', async () => {
	await put(SHA, 'full state')
	await fs.mkdir(path.join(dir, 'now'))
	await fs.writeFile(path.join(dir, 'now', `${SHA}.tmp`), 'full st')

	const { nowDir } = await migratePersistLayout(dir, log)

	assert.equal(await fs.readFile(path.join(nowDir, SHA), 'utf8'), 'full state')
	await assert.rejects(fs.stat(path.join(nowDir, `${SHA}.tmp`)))
})
