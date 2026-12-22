/**
 * The JSON list file behind the local stores (follow-ups, requests, task
 * proposals): `{ version: 1, items: [...] }`, written by one Host.
 *
 * A write lands in a temporary file next to the target and is renamed over it,
 * so an interrupted write never leaves a half-written list. The file and the
 * directory it needs stay private to the user.
 */
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { dirname } from 'node:path'

/**
 * Read the list. A missing file is an empty list. Anything else this version
 * cannot read — another version, another shape, a `validate` refusal — is an
 * error: the caller decides whether to stop or to park the file.
 * @param {string} file
 * @param {{ what?: string, validate?: (items: object[]) => void }} [options] `what` names the store in the error
 * @returns {Promise<object[]>}
 */
export async function readList(file, { what = 'list', validate } = {}) {
  try {
    const data = JSON.parse(await fs.readFile(file, 'utf8'))
    if (data.version !== 1 || !Array.isArray(data.items)) throw new Error(`unsupported ${what} file`)
    if (validate) validate(data.items)
    return data.items
  } catch (err) {
    if (err.code === 'ENOENT') return []
    throw err
  }
}

/** Replace the list in `file` with `items`; resolves once the new list is the file. */
export async function writeList(file, items) {
  await fs.mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${randomUUID()}.tmp`
  try {
    await fs.writeFile(tmp, JSON.stringify({ version: 1, items }), { mode: 0o600, flag: 'wx' })
    await fs.rename(tmp, file)
  } catch (err) {
    await fs.unlink(tmp).catch(() => {})
    throw err
  }
}
