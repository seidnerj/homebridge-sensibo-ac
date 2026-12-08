import fsCb from 'fs'
import os from 'os'
import path from 'path'
import migrateLegacyPersist from './persistMigration.js'

const fs = fsCb.promises
// sensibo-persist holds three kinds of files, each in its own directory: now/ (node-persist: the current state, devices,
// token and AUTO's memory), eve/ (fakegato's history files, Eve's view) and history/ (the plugin's own history). Before
// alpha.23 the first two sat in sensibo-persist itself. Such a root file is copied (unless its copy is already as new),
// and once every copy is in place the root files whose copies are not older are deleted.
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
 * @param   {{nowDir: string, eveDir: string}}  dirs
 * @returns {string | null}  the directory a root file belongs in, null for a file the layout does not handle
 */
function targetDir(file, dirs) {
	return NODE_PERSIST_FILE.test(file) ? dirs.nowDir : FAKEGATO_FILE.test(file) ? dirs.eveDir : null
}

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
		const target = targetDir(file, dirs)

		if (!target) {
			continue
		}

		const source = path.join(persistDir, file)
		const destination = path.join(target, file)
		const copied = await modifiedAt(destination)

		// A root file newer than its copy was written by an older release: it holds the latest state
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
 * Deletes the root files migratePersistLayout copied, each only when its copy exists and is not older. A failed delete
 * is a warning: the file is tried again on the next start
 * @param   {string}  persistDir
 * @param   {{nowDir: string, eveDir: string}}  dirs
 * @param   {{info: Function, warn: Function}}  log
 * @returns {Promise<void>}
 */
export async function removeRootCopies(persistDir, dirs, log) {
	let removed = 0

	try {
		for (const file of await fs.readdir(persistDir)) {
			const target = targetDir(file, dirs)

			if (!target) {
				continue
			}

			const source = path.join(persistDir, file)

			try {
				const copied = await modifiedAt(path.join(target, file))

				if (copied === null || copied < (await fs.stat(source)).mtimeMs) {
					continue
				}

				await fs.unlink(source)
				removed++
			} catch (error) {
				log.warn(`persistLayout - could not delete ${file} from ${persistDir}: ${error?.message ?? error}`)
			}
		}
	} catch (error) {
		log.warn(`persistLayout - could not list ${persistDir} to delete the copied files: ${error?.message ?? error}`)
	}

	if (removed > 0) {
		log.info(`Removed ${removed} file${removed === 1 ? '' : 's'} from ${persistDir} that now live in now/ and eve/`)
	}
}

/**
 * Opens the now store: lays out the persist directory, initializes node-persist in now/, then migrates node-persist v3
 * files left in the persist directory itself through it. Returns the directories in use: the flat persist directory for
 * now/ and eve/ when the layout could not be made (and then nothing is deleted)
 * @param   {string}    persistDir
 * @param   {{init: Function, setItem: Function}}  storage  a node-persist instance
 * @param   {{easyDebug: Function, info: Function, warn: Function}}  log
 * @returns {Promise<{nowDir: string, eveDir: string, historyDir: string}>}
 */
export async function openNowStore(persistDir, storage, log) {
	let dirs

	// The plugin must start and control the ACs even when the new layout cannot be made (a directory owned by another
	// user, a full disk): it then runs from the flat directory, as before alpha.23
	try {
		dirs = await migratePersistLayout(persistDir, log.easyDebug)
		await removeRootCopies(persistDir, dirs, log)
	} catch (error) {
		log.warn(`persistLayout - could not lay out ${persistDir} (${error?.message ?? error}), using it as before`)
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
	await migrateLegacyPersist(persistDir, storage, log.easyDebug)

	return dirs
}
