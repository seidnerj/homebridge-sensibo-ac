import fs from 'fs/promises'
import {
	appendFileSync, createReadStream, createWriteStream, mkdirSync, readdirSync
} from 'fs'
import path from 'path'
import { pipeline } from 'stream/promises'
import { createGzip } from 'zlib'

/**
 * @typedef {object} History
 * @property {(podId: string | null, record: {time: string, [key: string]: any}) => void} append  queues one JSON line for the pod (null: the
 *   platform), in the month file the record's time falls in; never throws
 * @property {() => Promise<void>} flush  resolves when every queued write is done
 * @property {() => boolean} flushSync  writes every queued line not yet taken by the async writer, synchronously (for
 *   shutdown, which is not awaited); true when every appended line is on disk, false when one is still being written
 *   asynchronously or a write failed; never throws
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
 * @param   {string[]}  files  the pod directory's file names
 * @returns {string | null}
 */
function newestMonthOf(files) {
	let newest = null

	for (const file of files) {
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
	/** @type {Map<string, Array<{recordMonth: string, line: string}>>} lines appended and not yet taken by a writer, per
	 *  pod: the async writer and flushSync both take from here, so each line is written exactly once */
	const pending = new Map()
	/** @type {Set<string>} pods whose async writer has taken a line that may not be on disk yet */
	const inFlight = new Set()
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
	 * The month file a record goes to: its own month, or the newest month written when that is later
	 * @param   {string}  pod
	 * @param   {string}  recordMonth  the month the record's time falls in
	 * @returns {string}
	 */
	function monthFor(pod, recordMonth) {
		const known = newestMonths.get(pod)
		const month = known !== undefined && known > recordMonth ? known : recordMonth

		newestMonths.set(pod, month)

		return month
	}

	/**
	 * Writes the pod's oldest pending line, if flushSync has not taken it
	 * @param   {string}  pod
	 * @returns {Promise<void>}
	 */
	async function writeNext(pod) {
		const item = pending.get(pod)?.shift()

		if (!item) {
			return
		}

		const podDir = path.join(dir, pod)
		let month

		inFlight.add(pod)

		try {
			await fs.mkdir(podDir, { recursive: true })

			if (!newestMonths.has(pod)) {
				const onDisk = newestMonthOf(await fs.readdir(podDir))

				if (onDisk) {
					newestMonths.set(pod, onDisk)
				}
			}

			month = monthFor(pod, item.recordMonth)
			await fs.appendFile(path.join(podDir, `${month}.jsonl`), item.line)
		} finally {
			inFlight.delete(pod)
		}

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

			if (!pending.has(pod)) {
				pending.set(pod, [])
			}

			pending.get(pod).push({
				recordMonth,
				line
			})

			const run = (queues.get(pod) ?? Promise.resolve())
				.then(() => {
					return writeNext(pod)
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
		},

		flushSync() {
			let complete = inFlight.size === 0

			for (const [pod, items] of pending) {
				const taken = items.splice(0)

				if (taken.length === 0) {
					continue
				}

				try {
					const podDir = path.join(dir, pod)

					mkdirSync(podDir, { recursive: true })

					if (!newestMonths.has(pod)) {
						const onDisk = newestMonthOf(readdirSync(podDir))

						if (onDisk) {
							newestMonths.set(pod, onDisk)
						}
					}

					// monthFor never goes back a month, so consecutive lines of one month go in one write
					/** @type {Array<[string, string]>} */
					const byMonth = []

					for (const {
						recordMonth, line
					} of taken) {
						const month = monthFor(pod, recordMonth)
						const lastGroup = byMonth[byMonth.length - 1]

						if (lastGroup?.[0] === month) {
							lastGroup[1] += line
						} else {
							byMonth.push([month, line])
						}
					}

					for (const [month, text] of byMonth) {
						appendFileSync(path.join(podDir, `${month}.jsonl`), text)
					}
				} catch (error) {
					complete = false
					log.easyDebug(`History - writing ${pod}'s queued history at shutdown failed: ${error?.message ?? error}`)
				}
			}

			return complete
		}
	}
}
