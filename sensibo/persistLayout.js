import fsCb from 'fs'
import os from 'os'
import path from 'path'
import migrateLegacyPersist from './persistMigration.js'

const fs = fsCb.promises
// sensibo-persist holds three kinds of files, each in its own directory: now/ (node-persist: the current state, devices,
// token and AUTO's memory), eve/ (fakegato's history files, Eve's view) and history/ (the plugin's own history). Before
// alpha.23 the first two sat in sensibo-persist itself. They are copied, not moved, so a rollback to an older release
// still finds them where it expects; a copy is skipped once it exists, unless the root file is newer (an older release
// ran after a rollback and kept writing there).
const NODE_PERSIST_FILE = /^[a-f0-9]{64}$/

/**
 * fakegato names its files `<host>_<accessory name>_persist.json`, host being the hostname up to its first dot
 * (fakegato-storage.js)
 * @param   {string}  hostname
 * @returns {RegExp}
 */
export function fakegatoFilePattern(hostname) {
	const host = hostname.split('.')[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

	return new RegExp(`^${host}_.*_persist\\.json$`)
}

const FAKEGATO_FILE = fakegatoFilePattern(os.hostname())

/**
 * @param   {string}  file
 * @returns {Promise<number | null>}  the file's modification time, null when it does not exist
 */
async function modifiedAt(file) {
	try {
		return (await fs.stat(file)).mtimeMs
	} catch (error) {
		if (error?.code === 'ENOENT') {
			return null
		}

		throw error
	}
}

/**
 * Creates now/ and eve/ under the persist directory and copies the files written before they existed
 * @param   {string}    persistDir
 * @param   {Function}  log  debug logger
 * @returns {Promise<{nowDir: string, eveDir: string, historyDir: string}>}
 */
export async function migratePersistLayout(persistDir, log) {
	const dirs = {
		nowDir: path.join(persistDir, 'now'),
		eveDir: path.join(persistDir, 'eve'),
		historyDir: path.join(persistDir, 'history')
	}

	// history/ is created by the history's first write, so it exists only when enableHistoryStorage is on
	for (const dir of [dirs.nowDir, dirs.eveDir]) {
		await fs.mkdir(dir, { recursive: true })
	}

	for (const file of await fs.readdir(persistDir)) {
		const target = NODE_PERSIST_FILE.test(file) ? dirs.nowDir : FAKEGATO_FILE.test(file) ? dirs.eveDir : null

		if (!target) {
			continue
		}

		const source = path.join(persistDir, file)
		const destination = path.join(target, file)
		const copied = await modifiedAt(destination)

		// A root file newer than its copy was written by an older release after a rollback: it holds the latest state
		if (copied !== null && copied >= (await fs.stat(source)).mtimeMs) {
			continue
		}

		// Copied under a temporary name and renamed, so a crash never leaves a half-written file that later starts skip
		const temp = `${destination}.tmp`

		await fs.copyFile(source, temp)
		await fs.rename(temp, destination)
		log(`persistLayout - copied ${file} into ${path.basename(target)}/${copied === null ? '' : ', replacing an older copy'}`)
	}

	return dirs
}

/**
 * Opens the now store: lays out the persist directory, initializes node-persist in now/, then migrates node-persist v3
 * files left in the persist directory itself through it. Returns the directories in use: the flat persist directory for
 * now/ and eve/ when the layout could not be made
 * @param   {string}    persistDir
 * @param   {{init: Function, setItem: Function}}  storage  a node-persist instance
 * @param   {Function}  log  debug logger
 * @returns {Promise<{nowDir: string, eveDir: string, historyDir: string}>}
 */
export async function openNowStore(persistDir, storage, log) {
	let dirs

	// The plugin must start and control the ACs even when the new layout cannot be made (a directory owned by another
	// user, a full disk): it then runs from the flat directory, as before alpha.23
	try {
		dirs = await migratePersistLayout(persistDir, log)
	} catch (error) {
		log(`persistLayout - could not lay out ${persistDir} (${error?.message ?? error}), using it as before`)
		dirs = {
			nowDir: persistDir,
			eveDir: persistDir,
			historyDir: path.join(persistDir, 'history')
		}
	}

	await storage.init({
		dir: dirs.nowDir,
		forgiveParseErrors: true
	})
	await migrateLegacyPersist(persistDir, storage, log)

	return dirs
}
