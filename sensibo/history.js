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

/**
 * Gzips every plain month file in a pod's directory other than the current month's
 * @param   {string}  podDir
 * @param   {string}  month  the month being written, left plain
 * @returns {Promise<void>}
 */
async function gzipPastMonths(podDir, month) {
	for (const file of await fs.readdir(podDir)) {
		const match = /^(\d{4}-\d{2})\.jsonl$/.exec(file)

		if (!match || match[1] === month) {
			continue
		}

		const plain = path.join(podDir, file)
		const gz = `${plain}.gz`
		const temp = `${gz}.tmp`

		await pipeline(createReadStream(plain), createGzip(), createWriteStream(temp))
		await fs.rename(temp, gz)
		await fs.unlink(plain)
	}
}

/**
 * An append-only history: one directory per pod, one JSON-lines file per month (UTC), past months gzipped. Writes run
 * in order per pod; a failure is warned once per pod until a write succeeds again, and never reaches the caller.
 * @param   {{dir: string, log: {warn: Function, easyDebug: Function}}}  options
 * @returns {History}
 */
export function createHistory({
	dir, log
}) {
	/** @type {Map<string, Promise<void>>} */
	const queues = new Map()
	/** @type {Map<string, string>} */
	const months = new Map()
	/** @type {Set<string>} */
	const failing = new Set()

	/**
	 * @param   {string}  pod
	 * @param   {{time: string}}  record
	 * @returns {Promise<void>}
	 */
	async function write(pod, record) {
		const podDir = path.join(dir, pod)
		const month = monthOf(record.time)

		await fs.mkdir(podDir, { recursive: true })

		if (months.get(pod) !== month) {
			await gzipPastMonths(podDir, month)
			months.set(pod, month)
		}

		await fs.appendFile(path.join(podDir, `${month}.jsonl`), JSON.stringify(record) + '\n')
	}

	return {
		append(podId, record) {
			const pod = podId ?? PLATFORM
			const run = (queues.get(pod) ?? Promise.resolve())
				.then(() => {
					return write(pod, record)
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
