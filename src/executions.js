/**
 * Durable execution ledger for Ontos calls.
 *
 * Every PM operation — the `pm` tool, the authenticated UI channel, the Console
 * DSL and MCP — records one entry here: what ran, on which target, by whom, how
 * long it took and whether it succeeded. Entries are appended to a JSONL file
 * under the DSH home (rotated by size) and kept in a bounded in-memory ring for
 * fast reads from providers, the panel and `/pm/executions`.
 *
 * The ledger never stores raw prompt/script text: `detail` is optional and
 * redacted when read through the read-only HTTP projection.
 */

import { readFileSync } from 'node:fs'
import { appendFile, rename, stat, writeFile } from 'node:fs/promises'
import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

const DEFAULT_LIMIT = 1000
const DEFAULT_ROTATE_BYTES = 8 * 1024 * 1024
const MAX_DETAIL_CHARS = 200

/** Default ledger file (`<stateDir>/executions.jsonl`; `ONTOS_HOME` when unset). */
export function defaultExecutionsFile(options = {}) {
  const stateDir = options !== null && typeof options.stateDir === 'string' && options.stateDir.length > 0
    ? options.stateDir
    : (typeof process.env.ONTOS_HOME === 'string' && process.env.ONTOS_HOME.length > 0 ? process.env.ONTOS_HOME : '')
  return stateDir.length > 0 ? join(stateDir, 'executions.jsonl') : undefined
}

const trimText = (value) => {
  if (typeof value !== 'string') return undefined
  const text = value.replace(/\s+/g, ' ').trim()
  if (text.length === 0) return undefined
  return text.length > MAX_DETAIL_CHARS ? `${text.slice(0, MAX_DETAIL_CHARS)}…` : text
}

/**
 * Build the execution ledger.
 * @param {{file?: string|null, limit?: number, rotateBytes?: number, now?: () => number}} options
 */
export function createExecutionLog(options = {}) {
  const file = options.file === null ? undefined : options.file ?? defaultExecutionsFile()
  const limit = Number.isFinite(options.limit) ? Math.max(16, Math.min(options.limit, 20_000)) : DEFAULT_LIMIT
  const rotateBytes = Number.isFinite(options.rotateBytes) ? options.rotateBytes : DEFAULT_ROTATE_BYTES
  const now = options.now ?? (() => Date.now())

  const ring = []
  const byId = new Map()
  let seq = 0
  let writeChain = Promise.resolve()
  let disposed = false

  const push = (entry) => {
    ring.push(entry)
    byId.set(entry.id, entry)
    while (ring.length > limit) {
      const dropped = ring.shift()
      if (dropped !== undefined) byId.delete(dropped.id)
    }
  }

  const append = (entry) => {
    if (file === undefined || disposed) return
    writeChain = writeChain.then(async () => {
      try {
        await mkdir(dirname(file), { recursive: true, mode: 0o700 })
        try {
          const info = await stat(file)
          if (info.size >= rotateBytes) await rename(file, `${file}.1`).catch(() => {})
        } catch { /* first write */ }
        await appendFile(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 })
      } catch { /* the ledger must never break a call */ }
    })
  }

  /**
   * Record one execution.
   * @param {{source?: string, verb?: string, uri?: string, action?: string, actor?: string,
   *   session?: string, ok?: boolean, code?: string, durationMs?: number, risk?: string,
   *   detail?: string, args?: object}} input
   */
  const record = (input = {}) => {
    seq += 1
    const at = new Date(now()).toISOString()
    const entry = {
      seq,
      id: `exe-${String(seq).padStart(6, '0')}`,
      at,
      ms: now(),
      source: trimText(input.source) ?? 'unknown',
      verb: trimText(input.verb) ?? 'call',
      ...input.uri === undefined ? {} : { uri: String(input.uri) },
      ...input.action === undefined ? {} : { action: String(input.action) },
      ...input.actor === undefined ? {} : { actor: String(input.actor) },
      ...input.session === undefined ? {} : { session: String(input.session) },
      ...input.callId === undefined ? {} : { callId: String(input.callId) },
      ...input.traceId === undefined ? {} : { traceId: String(input.traceId) },
      ...input.requestId === undefined ? {} : { requestId: String(input.requestId) },
      ok: input.ok !== false,
      ...input.code === undefined ? {} : { code: String(input.code) },
      ...Number.isFinite(input.durationMs) ? { durationMs: Math.max(0, Math.round(input.durationMs)) } : {},
      ...input.risk === undefined ? {} : { risk: String(input.risk) },
      ...trimText(input.detail) === undefined ? {} : { detail: trimText(input.detail) },
    }
    push(entry)
    append(entry)
    return { ...entry }
  }

  const matches = (entry, filter = {}) => {
    if (filter.since !== undefined && entry.seq <= Number(filter.since)) return false
    if (filter.source !== undefined && entry.source !== String(filter.source)) return false
    if (filter.verb !== undefined && entry.verb !== String(filter.verb)) return false
    if (filter.actor !== undefined && entry.actor !== String(filter.actor)) return false
    if (filter.uriPrefix !== undefined && (entry.uri === undefined || !entry.uri.startsWith(String(filter.uriPrefix)))) return false
    if (filter.uri !== undefined && entry.uri !== String(filter.uri)) return false
    if (filter.action !== undefined && entry.action !== String(filter.action)) return false
    if (filter.ok !== undefined && entry.ok !== (filter.ok === true || filter.ok === 'true')) return false
    if (filter.code !== undefined && entry.code !== String(filter.code)) return false
    return true
  }

  /** Newest-first slice of the ring, filtered by the given predicate. */
  const query = (filter = {}) => {
    const max = Number.isFinite(filter.limit) ? Math.max(1, Math.min(Number(filter.limit), limit)) : 50
    const newestFirst = [...ring].reverse()
    const items = []
    for (const entry of newestFirst) {
      if (!matches(entry, filter)) continue
      items.push({ ...entry })
      if (items.length >= max) break
    }
    return items
  }

  const stats = () => {
    const bySource = {}
    const byCode = {}
    for (const entry of ring) {
      bySource[entry.source] = (bySource[entry.source] ?? 0) + 1
      const code = entry.code ?? (entry.ok ? 'OK' : 'ERROR')
      byCode[code] = (byCode[code] ?? 0) + 1
    }
    return {
      count: ring.length,
      seq,
      lastSeq: seq,
      lastAt: ring.length === 0 ? undefined : ring[ring.length - 1].at,
      bySource,
      byCode,
    }
  }

  /** Replace the ledger: clears the ring and truncates the file. */
  const clear = () => {
    const previous = ring.length
    ring.length = 0
    byId.clear()
    if (file !== undefined) {
      writeChain = writeChain.then(() => writeFile(file, '', { mode: 0o600 })).catch(() => {})
    }
    return { cleared: previous }
  }

  /**
   * Load the tail of an existing file so the panel survives a restart. This is
   * synchronous on purpose: activation hydrates before later writes/clears, so
   * there is no race where a late hydrate resurrects truncated entries.
   */
  const hydrate = () => {
    if (file === undefined) return 0
    let text
    try { text = readFileSync(file, 'utf8') } catch { return 0 }
    const lines = text.split('\n').filter(Boolean).slice(-limit)
    for (const line of lines) {
      try {
        const entry = JSON.parse(line)
        if (typeof entry?.seq === 'number' && entry.seq > seq) seq = entry.seq
        if (typeof entry?.id === 'string' && typeof entry?.at === 'string') push(entry)
      } catch { /* skip corrupt lines */ }
    }
    return ring.length
  }

  const settled = async () => { await writeChain; return ring.length }

  return {
    file,
    limit,
    record,
    query,
    get: (id) => {
      if (typeof id !== 'string') return undefined
      return byId.get(id) ?? ring.find(entry => entry.id === id)
    },
    stats,
    clear,
    hydrate,
    settled,
    dispose() { disposed = true },
  }
}
