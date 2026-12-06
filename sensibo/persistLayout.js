import fsCb from 'fs'
import path from 'path'
import migrateLegacyPersist from './persistMigration.js'

const fs = fsCb.promises
// sensibo-persist holds three kinds of files, each in its own directory: now/ (node-persist: the current state, devices,
// token and AUTO's memory), eve/ (fakegato's history files, Eve's view) and history/ (the plugin's own history). Before
// alpha.23 the first two sat in sensibo-persist itself. They are copied, not moved, so a rollback to an older release
// still finds them where it expects; the copies are skipped once they exist.
const NODE_PERSIST_FILE = /^[a-f0-9]{64}$/
const FAKEGATO_FILE = /^homebridge_.*_persist\.json$/

/**
 * Creates now/, eve/ and history/ under the persist directory and copies the files written before they existed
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

	for (const dir of Object.values(dirs)) {
		await fs.mkdir(dir, { recursive: true })
	}

	for (const file of await fs.readdir(persistDir)) {
		const target = NODE_PERSIST_FILE.test(file) ? dirs.nowDir : FAKEGATO_FILE.test(file) ? dirs.eveDir : null

		if (!target) {
			continue
		}

		try {
			await fs.copyFile(path.join(persistDir, file), path.join(target, file), fsCb.constants.COPYFILE_EXCL)
			log(`persistLayout - copied ${file} into ${path.basename(target)}/`)
		} catch (error) {
			if (error.code !== 'EEXIST') {
				throw error
			}
		}
	}

	return dirs
}

/**
 * Opens the now store: lays out the persist directory, initializes node-persist in now/, then migrates node-persist v3
 * files left in the persist directory itself through it
 * @param   {string}    persistDir
 * @param   {{init: Function, setItem: Function}}  storage  a node-persist instance
 * @param   {Function}  log  debug logger
 * @returns {Promise<{nowDir: string, eveDir: string, historyDir: string}>}
 */
export async function openNowStore(persistDir, storage, log) {
	const dirs = await migratePersistLayout(persistDir, log)

	await storage.init({
		dir: dirs.nowDir,
		forgiveParseErrors: true
	})
	await migrateLegacyPersist(persistDir, storage, log)

	return dirs
}
