import fs from 'fs/promises'
import {
	createReadStream, createWriteStream
} from 'fs'
import path from 'path'
import { pipeline } from 'stream/promises'
import { createGzip } from 'zlib'

/**
 * @typedef {object} History
 * @property {(podId: string | null, record: {time: string, [key: string]: any}) => void} append  queues one JSON line for the pod (null: the
 *   platform), in the month file the record's time falls in; never throws
 * @property {() => Promise<void>} flush  resolves when every queued write is done
 */

const PLATFORM = '_platform'

/**
 * The month a record belongs to, from its UTC ISO time
 * @param   {string}  time
 * @returns {string}  YYYY-MM
 */
function monthOf(time) {
	return new Date(time).toISOString().slice(0, 7)
}

// A failed gzip of past months is tried again at most this often, and never holds up an append
const GZIP_RETRY_MILLISECONDS = 60 * 60 * 1000

/**
 * The newest month a pod's directory has a file for, or null
 * @param   {string}  podDir
 * @returns {Promise<string | null>}
 */
async function newestMonthOnDisk(podDir) {
	let newest = null

	for (const file of await fs.readdir(podDir)) {
		const month = /^(\d{4}-\d{2})\.jsonl(\.gz)?$/.exec(file)?.[1]

		if (month && (newest === null || month > newest)) {
			newest = month
		}
	}

	return newest
}

/**
 * Gzips every plain month file older than the newest month. A month that already has a .gz (written by an earlier run)
 * gets the new lines as another gzip member, which gunzip reads as one stream, so nothing is overwritten.
 * @param   {string}  podDir
 * @param   {string}  newest  the newest month, left plain
 * @returns {Promise<void>}
 */
async function gzipPastMonths(podDir, newest) {
	for (const file of await fs.readdir(podDir)) {
		const match = /^(\d{4}-\d{2})\.jsonl$/.exec(file)

		if (!match || match[1] >= newest) {
			continue
		}

		const plain = path.join(podDir, file)
		const gz = `${plain}.gz`
		const temp = `${gz}.tmp`

		await pipeline(createReadStream(plain), createGzip(), createWriteStream(temp))

		try {
			await fs.access(gz)
			await fs.appendFile(gz, await fs.readFile(temp))
			await fs.unlink(temp)
		} catch (error) {
			if (error?.code !== 'ENOENT') {
				throw error
			}

			await fs.rename(temp, gz)
		}

		await fs.unlink(plain)
	}
}

/**
 * An append-only history: one directory per pod, one JSON-lines file per month (UTC), past months gzipped. A record goes
 * to its own month's file, or to the newest month's when that is later (records arrive slightly out of time order around
 * a month end: a reading or a Sensibo event is stamped with its own time, the rest with now), so a gzipped month is never
 * reopened. Writes run in order per pod; a failure is warned once per pod until a write succeeds again, and never reaches
 * the caller.
 * @param   {{dir: string, log: {warn: Function, easyDebug: Function}}}  options
 * @returns {History}
 */
export function createHistory({
	dir, log
}) {
	/** @type {Map<string, Promise<void>>} */
	const queues = new Map()
	/** @type {Map<string, string>} the newest month written per pod */
	const newestMonths = new Map()
	/** @type {Map<string, string>} the newest month whose past months were gzipped, per pod */
	const gzippedFor = new Map()
	/** @type {Map<string, number>} when a failed gzip was last tried, per pod */
	const gzipFailedAt = new Map()
	/** @type {Set<string>} */
	const failing = new Set()

	/**
	 * @param   {string}  pod
	 * @param   {string}  podDir
	 * @param   {string}  newest
	 * @returns {Promise<void>}
	 */
	async function gzipIfDue(pod, podDir, newest) {
		const failedAt = gzipFailedAt.get(pod)

		if (gzippedFor.get(pod) === newest && failedAt === undefined) {
			return
		}

		if (failedAt !== undefined && Date.now() - failedAt < GZIP_RETRY_MILLISECONDS) {
			return
		}

		try {
			await gzipPastMonths(podDir, newest)
			gzippedFor.set(pod, newest)
			gzipFailedAt.delete(pod)
		} catch (error) {
			if (failedAt === undefined) {
				log.warn(`History - gzipping ${pod}'s past months failed, will try again within the hour: ${error?.message ?? error}`)
			}

			gzipFailedAt.set(pod, Date.now())
		}
	}

	/**
	 * @param   {string}  pod
	 * @param   {string}  recordMonth  the month the record's time falls in
	 * @param   {string}  line         the record as one JSON line
	 * @returns {Promise<void>}
	 */
	async function write(pod, recordMonth, line) {
		const podDir = path.join(dir, pod)

		await fs.mkdir(podDir, { recursive: true })

		if (!newestMonths.has(pod)) {
			const onDisk = await newestMonthOnDisk(podDir)

			if (onDisk) {
				newestMonths.set(pod, onDisk)
			}
		}

		const known = newestMonths.get(pod)
		const month = known !== undefined && known > recordMonth ? known : recordMonth

		newestMonths.set(pod, month)
		await fs.appendFile(path.join(podDir, `${month}.jsonl`), line)
		await gzipIfDue(pod, podDir, month)
	}

	return {
		append(podId, record) {
			const pod = podId ?? PLATFORM
			let line
			let recordMonth

			// Serialized now, so the line is the record as it was when appended, whatever later changes the objects it holds
			try {
				line = JSON.stringify(record) + '\n'
				recordMonth = monthOf(record.time)
			} catch (error) {
				log.warn(`History - a record for ${pod} could not be serialized and was dropped: ${error?.message ?? error}`)

				return
			}

			const run = (queues.get(pod) ?? Promise.resolve())
				.then(() => {
					return write(pod, recordMonth, line)
				})
				.then(() => {
					failing.delete(pod)
				}, error => {
					if (!failing.has(pod)) {
						failing.add(pod)
						log.warn(`History - writing ${pod}'s history failed, retrying with the next record: ${error?.message ?? error}`)
					} else {
						log.easyDebug(`History - writing ${pod}'s history failed again: ${error?.message ?? error}`)
					}
				})

			queues.set(pod, run)
		},

		async flush() {
			await Promise.all(queues.values())
		}
	}
}
