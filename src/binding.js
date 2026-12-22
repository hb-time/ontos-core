/**
 * Ontos binding modes: real / replay / shadow (05 §5.4).
 *
 * `real` is the default: the store reflects what the providers observe and
 * writes go through to the world. `replay` swaps the live store for a recorded
 * snapshot so a session can be reproduced offline, and refuses writes.
 * `shadow` keeps reading the real store for observations while predictions are
 * merged into a private in-memory layer; the real store is never touched.
 *
 * The recorder is deliberately plain JSON: `capture()` deep-copies
 * `store.all()` into a snapshot `{ at, mode, objects }`, `save()`/`load()`
 * persist it with `node:fs`, and `applyTo(store)` restores it exactly.
 */

import fs from 'node:fs'
import path from 'node:path'

import { hlc } from './core.js'

/** Modes understood by the binding layer. `sim` is a provider concern, not a binding one. */
export const BINDING_MODES = Object.freeze(['real', 'replay', 'shadow'])

/** Deep JSON copy: snapshots must never alias live store objects. */
function cloneJson(value) {
  if (value === undefined) return undefined
  return JSON.parse(JSON.stringify(value))
}

function cloneSnapshot(snapshot) {
  return {
    at: snapshot.at,
    mode: snapshot.mode,
    objects: snapshot.objects.map(cloneJson),
  }
}

function assertMode(mode) {
  if (!BINDING_MODES.includes(mode)) {
    throw new TypeError(`unsupported binding mode ${JSON.stringify(mode)}; expected one of: ${BINDING_MODES.join(', ')}`)
  }
  return mode
}

function assertStore(store, where = 'Bindings') {
  if (store === null || typeof store !== 'object' || typeof store.all !== 'function' || typeof store.upsert !== 'function' || typeof store.remove !== 'function') {
    throw new TypeError(`${where}: expected a PmStore-like store with all()/upsert()/remove()/uris()`)
  }
  return store
}

/**
 * RFC 7386 JSON merge patch: objects merge recursively, arrays and scalars
 * replace, `null` deletes a key. Returns a fresh value; inputs are not mutated.
 */
function mergePatch(target, patch) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return cloneJson(patch)
  const base = target !== null && typeof target === 'object' && !Array.isArray(target) ? cloneJson(target) : {}
  const out = base === undefined ? {} : base
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      delete out[key]
      continue
    }
    out[key] = mergePatch(out[key], value)
  }
  return out
}

/** Validate the on-disk snapshot shape and return a normalized copy. */
function normalizeSnapshot(raw, source) {
  const failLoad = (detail) => {
    throw new Error(`Bindings.load(): malformed snapshot ${source}: ${detail}`)
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) failLoad('expected a JSON object with an "objects" array')
  if (!Array.isArray(raw.objects)) failLoad('"objects" must be an array')
  if (raw.mode !== undefined) {
    if (!BINDING_MODES.includes(raw.mode)) failLoad(`"mode" must be one of ${BINDING_MODES.join(', ')} (got ${JSON.stringify(raw.mode)})`)
  }
  if (raw.at !== undefined && (typeof raw.at !== 'string' || raw.at.length === 0)) failLoad('"at" must be a non-empty HLC string when present')
  const seen = new Set()
  const objects = raw.objects.map((item, index) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) failLoad(`objects[${index}] must be an object`)
    if (typeof item.uri !== 'string' || item.uri.length === 0) failLoad(`objects[${index}].uri must be a non-empty string`)
    if (typeof item.kind !== 'string' || item.kind.length === 0) failLoad(`objects[${index}].kind must be a non-empty string`)
    if (item.meta !== undefined && (item.meta === null || typeof item.meta !== 'object' || Array.isArray(item.meta))) failLoad(`objects[${index}].meta must be an object when present`)
    if (seen.has(item.uri)) failLoad(`duplicate object uri ${item.uri}`)
    seen.add(item.uri)
    return cloneJson(item)
  })
  return {
    at: raw.at ?? hlc(),
    mode: raw.mode ?? 'real',
    objects,
  }
}

export class Bindings {
  /**
   * @param {{ store: import('./store.js').PmStore, providers?: Map<string, unknown> }} hub
   * @param {{ mode?: 'real'|'replay'|'shadow', path?: string, node?: string }} [options]
   */
  constructor(hub, options = {}) {
    if (hub === null || typeof hub !== 'object') throw new TypeError('Bindings: hub must be an object exposing hub.store')
    assertStore(hub.store, 'Bindings')
    this.hub = hub
    this.store = hub.store
    this.providers = hub.providers ?? new Map()
    this.mode = assertMode(options.mode === undefined ? 'real' : options.mode)
    this.recording = false
    /** Last captured/loaded snapshot: `{ at, mode, objects }` or null. */
    this.snapshot = null
    /** Shadow layer: a deep copy of the snapshot that only predictions touch. */
    this.shadow = null
    /** Cumulative number of shadow writes (never committed to the store). */
    this.shadowWrites = 0
  }

  /**
   * Deep-copy the store into a snapshot. While recording, each call refreshes
   * the in-memory snapshot so `recordStop()` can return the latest one.
   */
  capture() {
    const snapshot = {
      at: hlc(),
      mode: this.mode,
      objects: this.store.all().map(cloneJson),
    }
    this.snapshot = cloneSnapshot(snapshot)
    return snapshot
  }

  /** Persist the current snapshot (or `snapshot` override) as pretty JSON, atomically-ish. */
  save(filePath, snapshot = this.snapshot) {
    if (typeof filePath !== 'string' || filePath.length === 0) throw new TypeError('Bindings.save(path): path must be a non-empty string')
    if (snapshot === null || snapshot === undefined) throw new Error('Bindings.save(path): nothing to save; call capture() or load(path) first')
    const target = path.resolve(filePath)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    const temp = `${target}.${process.pid}.${Date.now()}.tmp`
    const body = json => JSON.stringify(json, null, 2) + '\n'
    try {
      fs.writeFileSync(temp, body({ at: snapshot.at, mode: snapshot.mode, objects: snapshot.objects }), 'utf8')
      fs.renameSync(temp, target)
    } catch (error) {
      try { fs.unlinkSync(temp) } catch {}
      throw new Error(`Bindings.save(${filePath}): ${error?.message ?? error}`, { cause: error })
    }
    return target
  }

  /** Load a saved snapshot; malformed content throws a descriptive Error. */
  load(filePath) {
    if (typeof filePath !== 'string' || filePath.length === 0) throw new TypeError('Bindings.load(path): path must be a non-empty string')
    const source = path.resolve(filePath)
    let text
    try {
      text = fs.readFileSync(source, 'utf8')
    } catch (error) {
      throw new Error(`Bindings.load(${filePath}): cannot read snapshot: ${error?.message ?? error}`, { cause: error })
    }
    let raw
    try {
      raw = JSON.parse(text)
    } catch (error) {
      throw new Error(`Bindings.load(${filePath}): malformed JSON: ${error?.message ?? error}`, { cause: error })
    }
    this.snapshot = normalizeSnapshot(raw, filePath)
    this.shadow = null
    return cloneSnapshot(this.snapshot)
  }

  /** Switch binding mode. Only real/replay/shadow are accepted. */
  setMode(mode) {
    this.mode = assertMode(mode)
    // Predictions are mode-local: drop any layer when the mode changes.
    this.shadow = null
    return this.mode
  }

  /** Status projection for the hub/UI. */
  status() {
    return {
      mode: this.mode,
      recordedAt: this.snapshot?.at ?? null,
      objects: this.snapshot?.objects?.length ?? 0,
      shadowWrites: this.shadowWrites,
      hasSnapshot: this.snapshot !== null,
    }
  }

  /** Begin recording: subsequent captures refresh the in-memory snapshot. */
  recordStart(options = {}) {
    this.recording = true
    if (options.reset !== false) {
      this.snapshot = null
      this.shadow = null
    }
    if (options.capture === true) this.capture()
    return this
  }

  /** Stop recording and return the final captured snapshot. */
  recordStop() {
    this.recording = false
    if (this.snapshot === null) this.capture()
    return cloneSnapshot(this.snapshot)
  }

  /**
   * Apply a JSON merge patch to the shadow copy of the snapshot only.
   * In shadow mode the real store is never touched. Outside shadow mode the
   * call is refused with `PRECONDITION_FAILED`.
   */
  shadowApply(uri, patch = {}) {
    if (typeof uri !== 'string' || uri.length === 0) {
      return { ok: false, code: 'INVALID_ARGUMENT', hint: 'shadowApply(uri, patch): uri must be a non-empty string' }
    }
    if (this.mode !== 'shadow') {
      return { ok: false, code: 'PRECONDITION_FAILED', hint: `shadowApply() requires shadow mode (current mode: ${this.mode}); call setMode('shadow') first` }
    }
    if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
      return { ok: false, code: 'INVALID_ARGUMENT', hint: 'shadowApply(uri, patch): patch must be a JSON merge-patch object' }
    }
    if (this.snapshot === null) this.capture()
    if (this.shadow === null) this.shadow = cloneSnapshot(this.snapshot)
    const index = this.shadow.objects.findIndex(object => object?.uri === uri)
    if (index === -1) {
      return { ok: false, code: 'NOT_FOUND', hint: `shadowApply(): snapshot has no object ${uri}; capture() the live store before shadowing writes` }
    }
    const previous = this.shadow.objects[index]
    const merged = mergePatch(previous, patch)
    const patched = {
      ...merged,
      uri,
      kind: merged.kind ?? previous.kind,
      id: merged.id ?? previous.id,
      label: merged.label ?? previous.label,
      tags: merged.tags ?? previous.tags ?? [],
      traits: merged.traits ?? previous.traits ?? [],
      spec: merged.spec ?? previous.spec ?? {},
      status: merged.status ?? previous.status ?? {},
      meta: {
        ...(previous.meta ?? {}),
        ...(merged.meta ?? {}),
        version: Number(previous?.meta?.version ?? 0) + 1,
        binding: 'shadow',
        updatedAt: hlc(),
      },
    }
    this.shadow.objects[index] = patched
    this.shadow.at = hlc()
    this.shadowWrites += 1
    return cloneSnapshot(this.shadow)
  }

  /**
   * Replay: make `store` match the recorded snapshot exactly. Every snapshot
   * object is upserted (so events/version arithmetic run), URIs absent from the
   * snapshot are removed, and then the recorded identity (version/meta/order)
   * is restored byte-for-byte.
   */
  applyTo(store = this.store) {
    if (this.snapshot === null) throw new Error('Bindings.applyTo(store): no snapshot loaded; call capture() or load(path) first')
    assertStore(store, 'Bindings.applyTo(store)')
    const desired = this.snapshot.objects
    const desiredUris = new Set(desired.map(object => object.uri))
    let applied = 0
    for (const object of desired) {
      store.upsert(cloneJson(object))
      applied += 1
    }
    let removed = 0
    for (const uri of store.uris()) {
      if (desiredUris.has(uri)) continue
      if (store.remove(uri, 'replay_resync')) removed += 1
    }
    // Restore the recorded snapshot exactly: version/meta identity and object
    // order must survive replay, so rebuild the map in snapshot order.
    if (store.objects instanceof Map) {
      for (const object of desired) {
        store.objects.delete(object.uri)
        store.objects.set(object.uri, cloneJson(object))
      }
    }
    return { applied, removed }
  }

  /**
   * Switch to replay mode and return the recorded snapshot, optionally
   * filtered by exact URI or URI prefix.
   */
  replaySnapshots(uri) {
    if (this.snapshot === null) throw new Error('Bindings.replaySnapshots(): no recorded snapshot; call capture() or load(path) first')
    if (uri !== undefined && (typeof uri !== 'string' || uri.length === 0)) throw new TypeError('Bindings.replaySnapshots(uri): uri must be a non-empty string when provided')
    this.setMode('replay')
    const objects = uri === undefined
      ? this.snapshot.objects.map(cloneJson)
      : this.snapshot.objects.filter(object => object.uri === uri || object.uri.startsWith(uri)).map(cloneJson)
    return { at: this.snapshot.at, mode: 'replay', objects }
  }

  /**
   * Write guard for the runtime: replay forbids writes, shadow redirects them
   * to the shadow layer, real writes go through.
   */
  guardWrite(uri) {
    if (this.mode === 'replay') {
      return {
        ok: false,
        code: 'PRECONDITION_FAILED',
        hint: `writes are disabled in replay mode${uri ? ` (${uri})` : ''}; apply the recorded snapshot with applyTo(store) instead`,
      }
    }
    if (this.mode === 'shadow') return { ok: true, shadow: true }
    return { ok: true }
  }
}

export { mergePatch, normalizeSnapshot }
