/**
 * Ontos control plane for Web UI widgets.
 *
 * A control is a Matter object whose `spec` is the desired UI state and whose
 * `status` is what the browser last reported. The Host owns the desired state
 * and the revision bookkeeping; the client module applies `spec` to the real
 * widget and reports `status`, so convergence is observable through the normal
 * `observedGeneration` contract (spec/status, async reconcile).
 *
 * The registry itself has no knowledge of which widgets exist: descriptors name
 * an `apply` hint the client understands, and the client decides how to drive
 * it. Unsupported controls stay `status.supported: false` instead of failing.
 */

import { fail, hlc, ok, stripUndefined } from './core.js'

const CONTROL_ID = /^[a-z][a-z0-9-]{0,47}$/
const MAX_PENDING = 200

export class ControlRegistry {
  constructor(now = () => Date.now()) {
    this.controls = new Map()
    this.pending = new Map()
    this.pendingActions = new Map()
    this.clients = new Set()
    this.now = now
    this.token = undefined
  }

  /** Register one control descriptor. Returns a disposer. */
  register(descriptor) {
    if (descriptor === null || typeof descriptor !== 'object') throw new TypeError('control descriptor must be an object')
    const { id } = descriptor
    if (typeof id !== 'string' || !CONTROL_ID.test(id)) throw new TypeError(`control id must match ${CONTROL_ID}`)
    if (this.controls.has(id)) throw new Error(`control "${id}" is already registered`)
    const record = {
      id,
      title: typeof descriptor.title === 'string' ? descriptor.title : id,
      description: typeof descriptor.description === 'string' ? descriptor.description : '',
      widget: typeof descriptor.widget === 'string' ? descriptor.widget : id,
      traits: Array.isArray(descriptor.traits) ? descriptor.traits : ['Describable', 'Configurable'],
      fields: descriptor.fields ?? {},
      risk: descriptor.risk ?? 'R1',
      actions: copy(descriptor.actions ?? {}),
      spec: copy(descriptor.initial ?? {}),
      status: copy(descriptor.initial ?? {}),
      revision: 0,
      appliedRevision: 0,
      version: 1,
      updatedAt: hlc(),
    }
    this.controls.set(id, record)
    return () => { if (this.controls.get(id) === record) this.controls.delete(id) }
  }

  /** Remove a control (also drops its pending desired state). */
  unregister(id) {
    this.pending.delete(id)
    return this.controls.delete(id)
  }

  list() {
    return [...this.controls.values()]
  }

  get(id) {
    return this.controls.get(id)
  }

  uriFor(id) {
    return `pm://dsh/ui/${id}`
  }

  /**
   * Set desired state for one control (the Ontos `spec` write path).
   * The change is queued for the next client poll and exposed as a snapshot.
   */
  update(id, patch, exec = {}) {
    const record = this.controls.get(id)
    if (record === undefined) return fail('NOT_FOUND', `unknown control "${id}"`)
    if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
      return fail('INVALID_ARGUMENT', 'control patch must be an object')
    }
    const unknown = Object.keys(patch).filter(key => !(key in record.fields) && !this.allowAdHoc(record))
    if (unknown.length > 0) {
      return fail('INVALID_ARGUMENT', `unknown control field(s): ${unknown.join(', ')}`, {
        details: { available: Object.keys(record.fields) },
      })
    }
    const before = copy(record.spec)
    const next = { ...record.spec, ...copy(patch) }
    const changed = Object.keys(next).some(key => !sameValue(next[key], record.spec[key]))
    const refresh = exec?.refresh === true
    // A value-identical write must not mark the control stale; only an explicit
    // refresh (re-queue) advances the desired revision.
    if (!changed && !refresh) {
      return ok({ uri: this.uriFor(id), revision: record.revision, spec: copy(record.spec), status: copy(record.status), before, changed: false })
    }
    record.spec = next
    record.revision += 1
    record.version += 1
    record.updatedAt = hlc()
    const entry = {
      id,
      revision: record.revision,
      spec: copy(record.spec),
      risk: record.risk,
      at: this.now(),
    }
    this.pending.set(id, entry)
    if (this.pending.size > MAX_PENDING) this.pending.delete(this.pending.keys().next().value)
    return ok({
      uri: this.uriFor(id),
      revision: record.revision,
      spec: copy(record.spec),
      status: copy(record.status),
      before,
      changed: true,
    }, { uri: this.uriFor(id) })
  }

  allowAdHoc(record) {
    return record.fields === undefined || Object.keys(record.fields).length === 0
  }

  /** Desired state awaiting the browser, consumed by `GET /pm/controls`. */
  pendingForClient(since = 0) {
    const out = []
    for (const entry of this.pending.values()) {
      if (entry.revision > Number(since) || Number(since) === 0) out.push(entry)
    }
    return out
  }

  /** Every action name declared by at least one control (provider surface). */
  actionNames() {
    const names = new Set()
    for (const record of this.controls.values()) {
      for (const name of Object.keys(record.actions)) names.add(name)
    }
    return [...names].sort()
  }

  /**
   * Queue a one-shot action for the browser (an action, not desired state).
   * The client applies it and reports the outcome; nothing about it persists as
   * desired state, so `spec` is unchanged.
   */
  queueAction(id, action, args, exec = {}) {
    const record = this.controls.get(id)
    if (record === undefined) return fail('NOT_FOUND', `unknown control "${id}"`)
    const declared = record.actions[action]
    if (declared === undefined) {
      return fail('NOT_SUPPORTED', `control "${id}" has no action "${action}"`, {
        details: { available: Object.keys(record.actions) },
      })
    }
    const unknown = Object.keys(args ?? {}).filter(key => !(key in record.fields))
    if (unknown.length > 0) {
      return fail('INVALID_ARGUMENT', `unknown action argument(s): ${unknown.join(', ')}`, {
        details: { available: Object.keys(record.fields) },
      })
    }
    const request = {
      id,
      action,
      args: { ...copy(record.spec), ...copy(args ?? {}) },
      revision: record.revision,
      risk: declared.risk ?? 'R1',
      at: this.now(),
      exec: { actor: exec.actor, source: exec.source },
    }
    record.actionQueue = [...(record.actionQueue ?? []), request].slice(-5)
    record.version += 1
    record.updatedAt = hlc()
    const key = `${id}:${action}:${request.at}:${record.actionQueue.length}`
    request.key = key
    this.pendingActions.set(key, request)
    if (this.pendingActions.size > MAX_PENDING) this.pendingActions.delete(this.pendingActions.keys().next().value)
    return ok({ id, action, args: request.args, revision: request.revision }, { uri: this.uriFor(id) })
  }

  /** Actions awaiting the browser (consumed by `control/action` reads). */
  actionsForClient() {
    return [...this.pendingActions.values()]
  }

  /** Mark one queued action as handled (the browser applied it). */
  settleAction(key) {
    return this.pendingActions.delete(key)
  }

  /**
   * The browser reports what it observed (and optionally that it applied a
   * generation). Converges `observedGeneration`; never fails the write path.
   */
  report(id, status = {}, appliedRevision) {
    const record = this.controls.get(id)
    if (record === undefined) return fail('NOT_FOUND', `unknown control "${id}"`)
    if (status !== null && typeof status === 'object' && !Array.isArray(status)) {
      record.status = { ...record.status, ...copy(status) }
    } else if (typeof status === 'boolean') {
      record.status = { ...record.status, supported: status }
    }
    const applied = Number(appliedRevision)
    if (Number.isInteger(applied) && applied >= 0) {
      record.appliedRevision = Math.max(record.appliedRevision, Math.min(applied, record.revision))
      const pending = this.pending.get(id)
      if (pending !== undefined && pending.revision <= record.appliedRevision) this.pending.delete(id)
    }
    record.version += 1
    record.updatedAt = hlc()
    return ok({ id, appliedRevision: record.appliedRevision, revision: record.revision, applied: record.appliedRevision >= record.revision })
  }

  /** Whether the browser has applied the current desired state. */
  isApplied(record) {
    return record.revision === 0 || record.appliedRevision >= record.revision
  }

  /** Whether a browser client polled recently (the panel polls every 5 s). */
  clientConnected(now = Date.now()) {
    return typeof this.lastClientAt === 'number' && now - this.lastClientAt < 20_000
  }

  /** Record one client poll; the panel is "connected" while polls keep arriving. */
  touchClient(now = Date.now()) {
    this.lastClientAt = typeof now === 'number' ? now : Date.now()
    return this.lastClientAt
  }

  /**
   * Render one control as a Matter snapshot.
   *
   * The store owns `generation` (spec-change counter), so the provider reports
   * `observedGeneration` consistent with it: equal once the browser applied the
   * desired revision, otherwise the previous observation plus `uncertain`.
   */
  toMatter(record, meta, hub) {
    const uri = this.uriFor(record.id)
    const prev = hub?.store?.get?.(uri)
    const spec = copy(record.spec)
    const specChanged = prev === undefined || stableJson(prev.spec) !== stableJson(spec)
    const nextGeneration = prev === undefined ? (Object.keys(spec).length > 0 ? 1 : 0) : prev.meta.generation + (specChanged ? 1 : 0)
    const applied = this.isApplied(record)
    const observedGeneration = applied
      ? nextGeneration
      : (prev?.meta?.observedGeneration ?? 0)
    return {
      uri,
      kind: 'dsh/ui',
      id: record.id,
      label: record.title,
      tags: ['dsh', 'ui', record.widget],
      traits: record.traits,
      spec: copy(record.spec),
      status: stripUndefined({
        ...copy(record.status),
        widget: record.widget,
        revision: record.revision,
        appliedRevision: record.appliedRevision,
        applied,
        actions: Object.keys(record.actions),
        observedAt: record.updatedAt,
      }),
      meta: meta({
        observedGeneration,
        lifecycle: 'ready',
        quality: applied ? 'good' : 'uncertain',
        source: 'ui-control',
        binding: 'real',
      }),
      relations: [{ role: 'belongs_to', uri: 'pm://dsh/hub/self' }],
    }
  }
}

function copy(value) {
  if (value === null || typeof value !== 'object') return value
  try { return JSON.parse(JSON.stringify(value)) } catch { return { ...value } }
}

function sameValue(left, right) {
  if (left === right) return true
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false
  try { return JSON.stringify(left) === JSON.stringify(right) } catch { return false }
}

function stableJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`
}
