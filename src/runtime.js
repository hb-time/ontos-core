/**
 * Ontos Hub Core for DSH (04 §4.2).
 *
 * Owns the object store, constant verbs, policy gate, leases, intent layer and
 * event subscriptions. Providers stay stateless observers/writers; every write
 * goes through `invoke`/`update`/`create`/`delete` and therefore through L3.
 */

import { brief, fail, hlc, makeUri, ok, parseUri, result } from './core.js'
import { IntentLayer } from './intent.js'
import { LeaseManager } from './lease.js'
import { PolicyLayer, actorOf, defaultRiskFor } from './policy.js'
import { PmStore } from './store.js'

const STANDARD_ROLES = new Set([
  'contains', 'belongs_to', 'connected_to', 'depends_on', 'renders', 'rendered_by',
  'bound_to', 'produced_by', 'controls', 'controlled_by', 'twin_of', 'interlocks',
])
const SYNC_INTERVAL_MS = 250
const DEFAULT_SUBSCRIBE_WAIT_MS = 0
const MAX_SUBSCRIBE_WAIT_MS = 25_000

function matchesWhere(m, where) {
  if (where === undefined || where === null) return true
  if (Array.isArray(where)) return where.every(part => matchesWhere(m, part))
  if (typeof where !== 'object') return false
  if ('all' in where) return Array.isArray(where.all) && where.all.every(p => matchesWhere(m, p))
  if ('any' in where) return Array.isArray(where.any) && where.any.some(p => matchesWhere(m, p))
  if ('not' in where) return !matchesWhere(m, where.not)
  if ('trait' in where) return m.traits.includes(where.trait)
  if ('kind' in where) return m.kind === where.kind || `dsh/${m.kind}` === where.kind
  if ('rel' in where) {
    const rel = where.rel
    if (typeof rel !== 'object' || rel === null) return false
    return (m.relations ?? []).some(r => r.role === rel.role && (rel.uri === undefined || r.uri === rel.uri))
  }
  if (typeof where.field !== 'string') return false
  const value = getField(m, where.field)
  for (const [op, operand] of Object.entries(where)) {
    if (op === 'field') continue
    const target = operand?.value ?? operand
    switch (op) {
      case 'eq': if (value !== target) return false; break
      case 'ne': if (value === target) return false; break
      case 'lt': if (!(value < target)) return false; break
      case 'lte': if (!(value <= target)) return false; break
      case 'gt': if (!(value > target)) return false; break
      case 'gte': if (!(value >= target)) return false; break
      case 'in': if (!Array.isArray(operand) || !operand.includes(value)) return false; break
      case 'nin': if (!Array.isArray(operand) || operand.includes(value)) return false; break
      case 'exists': if (Boolean(operand) !== (value !== undefined)) return false; break
      case 'match': {
        try { if (!new RegExp(String(operand)).test(String(value))) return false } catch { return false }
        break
      }
      case 'contains': {
        if (Array.isArray(value) ? !value.includes(target) : !String(value ?? '').includes(String(target))) return false
        break
      }
      default: return false
    }
  }
  return true
}

function getField(m, path) {
  return path.split('.').reduce((cur, key) => cur?.[key], m)
}

function projectView(m, view) {
  if (view === 'spec') return { uri: m.uri, kind: m.kind, id: m.id, label: m.label, spec: m.spec, meta: m.meta }
  if (view === 'status') return { uri: m.uri, kind: m.kind, id: m.id, label: m.label, status: m.status, meta: m.meta }
  return m
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

export class PmHub {
  constructor(ctx) {
    this.ctx = ctx
    this.providers = new Map()
    this.store = new PmStore()
    this.leases = new LeaseManager(this.store)
    this.policy = new PolicyLayer(ctx, this.store)
    this.intents = new IntentLayer(this, this.policy)
    this.revision = 0
    this.lastSync = 0
    // Per-provider durations of the last full reconcile (observability).
    this.syncTimings = {}
    this.syncLastMs = 0
    this.syncErrors = {}
    this._freshness = {}
    this.idempotency = new Map()
    this.idempotencyTtlMs = 24 * 60 * 60 * 1000
    this.metrics = { calls: {}, codes: {}, durations: {}, since: hlc() }
    this.telemetry = undefined
    this.bindings = undefined
    this.emitHook = undefined
    this.store.onEmit = (event) => {
      try { this.emitHook?.(event) } catch { /* a failing bridge must not break writes */ }
      try { this.telemetry?.event?.(event) } catch { /* ditto */ }
    }
  }

  /** Attach the telemetry facade (record/flush/snapshot); returned for chaining. */
  setTelemetry(telemetry) {
    this.telemetry = telemetry
    return this
  }

  /** Attach the binding controller (real/replay/shadow). */
  setBindings(bindings) {
    this.bindings = bindings
    return this
  }

  /** Current binding mode, surfaced on hub status. */
  get bindingMode() {
    try { return this.bindings?.mode ?? this.bindings?.status?.().mode ?? 'real' } catch { return 'real' }
  }

  /**
   * Gate one write through the binding mode. Replay refuses writes; shadow
   * reports a preview and the caller must not apply it.
   */
  bindingGate(uri, payload) {
    const guard = this.bindings?.guardWrite?.(uri)
    if (guard === undefined) return { ok: true }
    if (guard.ok === false) return guard
    if (guard.shadow === true) {
      const preview = this.bindings.shadowApply(uri, payload ?? {})
      return {
        ok: false,
        shadow: true,
        envelope: ok({ shadow: true, uri, preview }, {
          uri,
          warnings: ['shadow mode: the write was applied to the shadow copy only'],
        }),
      }
    }
    return { ok: true }
  }

  /** Record one tool-level call for the hub status metrics. */
  recordCall(verb, envelope, durationMs, detail = {}) {
    try { this.telemetry?.record?.(verb, envelope, durationMs) } catch { /* never break a call */ }
    try {
      this.executions?.record?.({
        source: detail.source ?? 'hub',
        verb,
        ...detail.uri === undefined ? {} : { uri: detail.uri },
        ...detail.action === undefined ? {} : { action: detail.action },
        ...detail.actor === undefined ? {} : { actor: detail.actor },
        ...detail.session === undefined ? {} : { session: detail.session },
        ...detail.risk === undefined ? {} : { risk: detail.risk },
        ...detail.callId === undefined ? {} : { callId: detail.callId },
        ...detail.traceId === undefined ? {} : { traceId: detail.traceId },
        ...detail.requestId === undefined ? {} : { requestId: detail.requestId },
        ok: envelope?.ok !== false,
        ...envelope?.code === undefined ? {} : { code: envelope.code },
        durationMs,
      })
    } catch { /* the execution ledger must never break a call */ }
    const calls = this.metrics.calls
    const codes = this.metrics.codes
    calls[verb] = (calls[verb] ?? 0) + 1
    codes[envelope.code] = (codes[envelope.code] ?? 0) + 1
    const current = this.metrics.durations[verb] ?? { count: 0, totalMs: 0, maxMs: 0 }
    current.count += 1
    current.totalMs += durationMs
    current.maxMs = Math.max(current.maxMs, durationMs)
    this.metrics.durations[verb] = current
  }

  /**
   * Replay one write result for a repeated idempotency key (C08). The key is
   * bound to the operation payload, so a different request never reuses it.
   */
  async withIdempotency(exec, payload, run) {
    const key = exec.idempotencyKey
    if (typeof key !== 'string' || key.length === 0) return run()
    const cacheKey = `${key}:${JSON.stringify(payload)}`
    const hit = this.idempotency.get(cacheKey)
    if (hit !== undefined && Date.now() - hit.at < this.idempotencyTtlMs) {
      return {
        ...hit.envelope,
        warnings: [...(hit.envelope.warnings ?? []), 'replayed from the idempotency cache; the operation ran once'],
        details: { ...hit.envelope.details, idempotentReplay: true },
      }
    }
    const envelope = await run()
    if (envelope.ok) {
      this.idempotency.set(cacheKey, { at: Date.now(), envelope })
      if (this.idempotency.size > 2000) this.idempotency.delete(this.idempotency.keys().next().value)
    }
    return envelope
  }

  registerProvider(provider) {
    if (!provider || typeof provider.kind !== 'string') throw new TypeError('provider.kind must be a string')
    if (this.providers.has(provider.kind)) throw new Error(`PM provider "${provider.kind}" already registered`)
    this.providers.set(provider.kind, provider)
    if (typeof provider.freshnessMs === 'number') this.freshness[provider.kind] = provider.freshnessMs
    this.revision += 1
    return () => {
      if (this.providers.get(provider.kind) === provider) {
        this.providers.delete(provider.kind)
        this.revision += 1
      }
    }
  }

  get freshness() {
    this._freshness ??= {}
    return this._freshness
  }

  providerFor(uri) {
    const parsed = parseUri(uri)
    if (parsed === undefined) return undefined
    const provider = this.providers.get(parsed.kind) ?? this.providers.get(parsed.kind.replace(/^dsh\//, ''))
    return provider === undefined ? undefined : { parsed, provider }
  }

  /** Refresh every provider into the store. Throttled unless forced. */
  async sync(exec = {}, { force = false } = {}) {
    const now = Date.now()
    if (!force && now - this.lastSync < SYNC_INTERVAL_MS) {
      this.store.enforceFreshness(this.freshness, now)
      return
    }
    this.lastSync = now
    if (this.bindingMode === 'replay') {
      this.store.enforceFreshness(this.freshness, now)
      return
    }
    // Providers list concurrently against the store as it stands before apply.
    // A pass id lets them share one observation for this reconcile only.
    this.syncPass = (this.syncPass ?? 0) + 1
    this.syncing = true
    try {
      const scopeOptions = {
        ...exec.agent === undefined ? {} : { agent: exec.agent, scope: exec.agent },
        ...exec.signal === undefined ? {} : { signal: exec.signal },
        ...exec.cwd === undefined ? {} : { cwd: exec.cwd },
      }
      // Fetch every provider concurrently, then apply the snapshots in provider
      // order: reads dominate a reconcile and are independent, so total sync time
      // is the slowest provider instead of the sum of all of them.
      const entries = [...this.providers.values()]
      const gathered = await Promise.all(entries.map(async provider => {
        const startedAt = Date.now()
        try {
          return { provider, objects: await provider.list(this, scopeOptions), ms: Date.now() - startedAt }
        } catch (error) {
          return { provider, error, ms: Date.now() - startedAt }
        }
      }))
      const timings = {}
      for (const { provider, objects, error, ms } of gathered) {
        timings[provider.kind] = ms
        if (error !== undefined) {
          this.syncErrors[provider.kind] = String(error?.message ?? error)
          continue
        }
        const seen = new Set()
        for (const raw of objects ?? []) {
          seen.add(raw.uri)
          this.store.upsert(raw)
        }
        if (provider.exact === true) {
          const kind = `dsh/${provider.kind}`
          for (const existing of this.store.all()) {
            if (existing.kind !== kind) continue
            if (!seen.has(existing.uri)) this.store.remove(existing.uri, 'provider-no-longer-reports')
          }
        }
        delete this.syncErrors[provider.kind]
      }
      this.syncTimings = timings
      this.syncLastMs = Date.now() - now
      this.store.enforceFreshness(this.freshness, now)
    } finally {
      this.syncing = false
    }
  }

  /** Force one reconcile and report per-provider durations (observability). */
  async profileSync(exec = {}) {
    await this.sync(exec, { force: true })
    const providers = Object.entries(this.syncTimings)
      .map(([kind, ms]) => ({ kind, ms }))
      .sort((left, right) => right.ms - left.ms)
    return { totalMs: this.syncLastMs, providers }
  }

  kinds() {
    return [...this.providers.values()].map(p => ({
      kind: `dsh/${p.kind}`,
      title: p.title,
      traits: p.traits ?? [],
      writable: typeof p.create === 'function' || typeof p.update === 'function' || typeof p.delete === 'function',
      actions: Object.keys(p.actions ?? {}),
      syncError: this.syncErrors[p.kind],
    }))
  }

  // ── read verbs ──────────────────────────────────────────────────────────

  async list(opts = {}) {
    const { kind, trait, uriPrefix, view = 'brief', limit, cursor, includeUnknown = false } = opts
    if (!['brief', 'spec', 'status', 'full'].includes(view)) return fail('INVALID_ARGUMENT', `unknown view "${view}"`)
    await this.sync(opts)
    let items = this.store.all()
    if (kind !== undefined) items = items.filter(m => m.kind === kind || `dsh/${m.kind}` === kind)
    if (trait !== undefined) items = items.filter(m => m.traits.includes(trait))
    if (uriPrefix !== undefined) items = items.filter(m => m.uri.startsWith(uriPrefix))
    if (!includeUnknown) items = items.filter(m => m.meta.quality !== 'unknown')
    items.sort((a, b) => a.uri.localeCompare(b.uri))
    const start = cursor === undefined ? 0 : Number(cursor)
    if (!Number.isInteger(start) || start < 0) return fail('INVALID_ARGUMENT', 'invalid cursor')
    const page = limit === undefined ? items : items.slice(start, start + limit)
    return ok({
      items: view === 'brief' ? page.map(brief) : page.map(m => projectView(m, view)),
      ...limit !== undefined && start + limit < items.length ? { nextCursor: String(start + limit) } : {},
      total: items.length,
      revision: this.revision,
      stats: this.store.stats(),
    })
  }

  async query(opts = {}) {
    const listed = await this.list({ ...opts, view: 'full' })
    if (!listed.ok) return listed
    const items = listed.data.items
      .filter(m => matchesWhere(m, opts.where))
      .filter(m => opts.search === undefined || String(m.label ?? '').toLowerCase().includes(String(opts.search).toLowerCase()))
      .filter(m => opts.kind === undefined || m.kind === opts.kind || `dsh/${m.kind}` === opts.kind)
    const view = opts.view ?? 'brief'
    return ok({ items: view === 'brief' ? items.map(brief) : items, total: items.length })
  }

  async get(uri, opts = {}) {
    const route = this.providerFor(uri)
    if (route === undefined) {
      return fail('NOT_FOUND', `no PM object at "${uri}"`, { hint: 'Call list to discover available URIs.' })
    }
    await this.sync(opts)
    let matter = this.store.get(uri) ?? this.store.get(route.parsed.uri)
    if (matter === undefined) {
      const direct = await route.provider.get(this, route.parsed.id, opts)
      if (direct !== undefined) matter = this.store.upsert(direct).matter
    }
    if (matter === undefined) return fail('NOT_FOUND', `no PM object at "${uri}"`, { hint: 'Call list to discover available URIs.' })
    const view = opts.view ?? route.parsed.view ?? 'full'
    if (view === 'brief') return ok(brief(matter))
    return ok(projectView(matter, view))
  }

  async describe(target, opts = {}) {
    if (typeof target !== 'string') return fail('INVALID_ARGUMENT', 'describe requires a uri or kind')
    const parsed = parseUri(target)
    if (parsed !== undefined) {
      await this.sync(opts)
      const route = this.providerFor(target)
      if (route === undefined) return fail('NOT_FOUND', `no PM object at "${target}"`)
      const matter = this.store.get(route.parsed.uri) ?? this.store.get(target) ?? await route.provider.get(this, route.parsed.id, opts)
      if (matter === undefined) return fail('NOT_FOUND', `no PM object at "${target}"`)
      const detail = await route.provider.describe?.(this, route.parsed.id, matter) ?? {}
      const st = this.store.get(matter.uri) ?? matter
      return ok({
        uri: st.uri,
        kind: st.kind,
        label: st.label,
        traits: st.traits,
        status: st.status,
        lifecycle: st.meta.lifecycle,
        quality: st.meta.quality,
        version: st.meta.version,
        generation: st.meta.generation,
        observedGeneration: st.meta.observedGeneration,
        ...detail,
      })
    }
    const provider = this.providers.get(target) ?? this.providers.get(target.replace(/^dsh\//, ''))
    if (provider === undefined) return fail('NOT_FOUND', `unknown kind "${target}"`, { hint: 'Call list to discover kinds.' })
    const intents = (provider.intents ?? []).map(i => ({ id: i.id, patterns: i.patterns }))
    return ok({
      kind: `dsh/${provider.kind}`,
      title: provider.title,
      description: provider.description,
      traits: provider.traits ?? [],
      writable: typeof provider.create === 'function' || typeof provider.update === 'function' || typeof provider.delete === 'function',
      policyMode: provider.policyMode ?? 'local',
      intents,
      ...provider.kindDescribe?.(this) ?? {},
    })
  }

  async relations(uri, opts = {}) {
    const read = await this.get(uri, { view: 'full' })
    if (!read.ok) return read
    const matter = read.data
    const roles = Array.isArray(opts.roles) ? new Set(opts.roles) : undefined
    const direct = (matter.relations ?? []).filter(r => roles === undefined || roles.has(r.role))
    const depth = Math.max(1, Math.min(Number(opts.depth) || 1, 3))
    const out = [...direct]
    const seen = new Set(out.map(r => r.uri))
    let frontier = direct
    for (let d = 1; d < depth; d += 1) {
      const next = []
      for (const rel of frontier) {
        const child = await this.get(rel.uri, { view: 'full' })
        if (!child.ok) continue
        for (const r of child.data.relations ?? []) {
          if (roles !== undefined && !roles.has(r.role)) continue
          if (seen.has(r.uri)) continue
          seen.add(r.uri)
          next.push(r)
        }
      }
      out.push(...next)
      frontier = next
      if (frontier.length === 0) break
    }
    return ok({ relations: out.filter(r => STANDARD_ROLES.has(r.role) || opts.allRoles === true) })
  }

  // ── write verbs ─────────────────────────────────────────────────────────

  async create(kind, spec, exec = {}) {
    if (typeof kind !== 'string' || kind.length === 0) return fail('INVALID_ARGUMENT', 'create requires a kind')
    const provider = this.providers.get(kind) ?? this.providers.get(kind.replace(/^dsh\//, ''))
    if (provider === undefined) return fail('NOT_FOUND', `unknown kind "${kind}"`)
    if (typeof provider.create !== 'function') {
      return fail('NOT_SUPPORTED', `${provider.kind} does not support create`, { details: { available: ['list', 'get', 'describe'] } })
    }
    const risk = provider.opRisk?.('create', spec) ?? provider.createRisk ?? 'R1'
    const auth = await this.authorizeWrite('create', undefined, undefined, { risk, exec })
    if (!auth.ok) return auth.envelope
    if (this.policy.isDryRun(exec)) return ok({ dryRun: true, wouldCreate: { kind: provider.kind, spec } }, { warnings: ['dryRun: nothing created'] })
    const createGate = this.bindings?.guardWrite?.(`pm://dsh/${provider.kind}/`)
    if (createGate?.ok === false) return fail(createGate.code ?? 'PRECONDITION_FAILED', createGate.hint ?? 'write refused in the current binding mode')
    const created = await this.withIdempotency(exec, { op: 'create', kind: provider.kind, spec }, () => provider.create(this, spec ?? {}, exec))
    if (created === undefined) return fail('INTERNAL', `${provider.kind}.create returned nothing`)
    if (created.ok === false) return created
    await this.sync(exec, { force: true })
    const uri = created.uri ?? created.data?.uri
    const matter = uri === undefined ? undefined : this.store.get(uri)
    return ok(matter ?? created, { uri, version: matter?.meta.version })
  }

  async update(uri, patch, exec = {}) {
    if (typeof uri !== 'string') return fail('INVALID_ARGUMENT', 'update requires a uri')
    if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return fail('INVALID_ARGUMENT', 'update requires a spec patch object')
    const route = this.providerFor(uri)
    if (route === undefined) return fail('NOT_FOUND', `no PM object at "${uri}"`)
    const provider = route.provider
    if (typeof provider.update !== 'function') {
      return fail('NOT_SUPPORTED', `${provider.kind} does not support update`, { details: { available: Object.keys(provider.actions ?? {}) } })
    }
    await this.sync(exec)
    const matter = this.store.get(route.parsed.uri) ?? this.store.get(uri) ?? await provider.get(this, route.parsed.id, exec)
    if (matter === undefined) return fail('NOT_FOUND', `no PM object at "${uri}"`)
    const risk = provider.opRisk?.('update', matter, patch) ?? provider.updateRisk ?? 'R1'
    const auth = await this.authorizeWrite('update', uri, matter, { risk, exec })
    if (!auth.ok) return auth.envelope
    const interlock = await this.policy.checkInterlocks(provider, matter, { specFields: Object.keys(patch) })
    if (!interlock.ok) return interlock.envelope
    const gate = this.bindingGate(matter.uri, patch)
    if (!gate.ok) return gate.envelope ?? fail(gate.code ?? 'PRECONDITION_FAILED', gate.hint ?? 'write refused in the current binding mode')
    if (this.policy.isDryRun(exec)) {
      return ok({ dryRun: true, wouldUpdate: { uri: matter.uri, patch }, current: matter.spec }, { warnings: ['dryRun: nothing changed'] })
    }
    const outcome = await this.withIdempotency(exec, { op: 'update', uri: matter.uri, patch }, () => provider.update(this, matter, patch, exec))
    if (outcome === undefined) return fail('INTERNAL', `${provider.kind}.update returned nothing`)
    if (outcome.ok === false) return outcome
    await this.sync(exec, { force: true })
    const next = this.store.get(matter.uri)
    return ok(
      {
        uri: matter.uri,
        before: matter.spec,
        after: next?.spec ?? outcome.data,
        ...outcome.data?.changed === undefined ? {} : { changed: outcome.data.changed },
        ...outcome.data?.revision === undefined ? {} : { revision: outcome.data.revision },
      },
      { uri: matter.uri, version: next?.meta?.version },
    )
  }

  async delete(uri, exec = {}) {
    const route = this.providerFor(uri)
    if (route === undefined) return fail('NOT_FOUND_OK', `no PM object at "${uri}"`)
    const provider = route.provider
    if (typeof provider.delete !== 'function') return fail('NOT_SUPPORTED', `${provider.kind} does not support delete`)
    await this.sync(exec)
    const matter = this.store.get(route.parsed.uri) ?? this.store.get(uri)
    if (matter === undefined) return ok({ deleted: false, reason: 'already absent' }, { code: 'NOT_FOUND_OK' })
    const risk = provider.opRisk?.('delete', matter) ?? provider.deleteRisk ?? 'R2'
    const auth = await this.authorizeWrite('delete', uri, matter, { risk, exec })
    if (!auth.ok) return auth.envelope
    if (this.policy.isDryRun(exec)) return ok({ dryRun: true, wouldDelete: matter.uri }, { warnings: ['dryRun: nothing deleted'] })
    const deleteGate = this.bindingGate(matter.uri, { delete: true })
    if (!deleteGate.ok) return deleteGate.envelope ?? fail(deleteGate.code ?? 'PRECONDITION_FAILED', deleteGate.hint ?? 'write refused in the current binding mode')
    const outcome = await this.withIdempotency(exec, { op: 'delete', uri: matter.uri }, () => provider.delete(this, matter, exec))
    if (outcome === undefined) return fail('INTERNAL', `${provider.kind}.delete returned nothing`)
    if (outcome.ok === false) return outcome
    this.store.remove(matter.uri, 'deleted')
    return ok({ deleted: true, uri: matter.uri }, { uri: matter.uri })
  }

  async invoke(uri, action, args = {}, exec = {}) {
    if (typeof action !== 'string' || action.length === 0) return fail('INVALID_ARGUMENT', 'invoke requires an action')
    const route = this.providerFor(uri)
    if (route === undefined) return fail('NOT_FOUND', `no PM object at "${uri}"`)
    const provider = route.provider
    await this.sync(exec)
    let matter = this.store.get(route.parsed.uri) ?? this.store.get(uri) ?? await provider.get(this, route.parsed.id, exec)
    if (matter === undefined) {
      // Some kinds are created by their own first action (a takeover session, a job).
      // Such a provider opts in with `createOnInvoke`; the placeholder is never stored.
      if (provider.createOnInvoke === true && typeof provider.actions?.[action] === 'function') {
        matter = {
          uri: route.parsed.uri,
          kind: `dsh/${provider.kind}`,
          id: route.parsed.id,
          label: `${provider.kind} ${route.parsed.id}`,
          tags: [provider.kind],
          traits: provider.traits ?? [],
          spec: {},
          status: {},
          meta: { version: 1, generation: 0, observedGeneration: 0, lifecycle: 'ready', quality: 'good', source: provider.kind, binding: 'real' },
          relations: [{ role: 'belongs_to', uri: 'pm://dsh/hub/self' }],
        }
      } else {
        return fail('NOT_FOUND', `no PM object at "${uri}"`, { hint: 'Call list to discover available URIs.' })
      }
    }
    const handler = provider.actions?.[action]
    if (typeof handler !== 'function') {
      return fail('NOT_SUPPORTED', `action "${action}" is not supported by ${matter.kind}`, {
        hint: 'Call describe to list available actions.',
        details: { available: Object.keys(provider.actions ?? {}) },
      })
    }
    const actionSpec = provider.actionSpecs?.[action]
    const lifecycle = matter.meta.lifecycle
    if (actionSpec?.allowedIn !== undefined && !actionSpec.allowedIn.includes('*') && !actionSpec.allowedIn.includes(lifecycle)) {
      return fail('PRECONDITION_FAILED', `action "${action}" is not allowed in lifecycle "${lifecycle}"`, { details: { lifecycle, allowedIn: actionSpec.allowedIn } })
    }
    const declaredRisk = provider.actionRisk?.(action, matter, args) ?? actionSpec?.risk ?? defaultRiskFor('invoke')
    const risk = declaredRisk === 'inherit' ? (actionSpec?.inheritedRisk ?? 'R1') : declaredRisk
    if (provider.policyMode !== 'delegated') {
      const auth = await this.authorizeWrite('invoke', uri, matter, { risk, exec, action, actionSpec })
      if (!auth.ok) return auth.envelope
      const interlock = await this.policy.checkInterlocks(provider, matter, { action })
      if (!interlock.ok) return interlock.envelope
    } else {
      this.policy.recordOp(exec, risk)
    }
    if (exec.signal?.aborted === true) {
      return fail('DEADLINE_EXCEEDED', `deadline reached before ${action}`, { retryable: true, details: { uri: matter.uri, action } })
    }
    const startedAt = Date.now()
    this.store.emit('action_started', matter, { action, actor: actorOf(exec), risk })
    if (this.policy.isDryRun(exec)) {
      const prediction = provider.predict?.(this, matter, action, args, exec)
      this.store.emit('action_finished', matter, { action, dryRun: true, code: 'OK' })
      return ok(
        { dryRun: true, uri: matter.uri, action, risk, prediction: prediction ?? null, wouldInvoke: { uri: matter.uri, action, args } },
        { uri: matter.uri, warnings: ['dryRun: no side effect was produced'] },
      )
    }
    // Mode-control actions must stay callable in every mode, otherwise switching
    // back from shadow/replay would itself be gated.
    if (actionSpec?.bindingExempt !== true) {
      const invokeGate = this.bindingGate(matter.uri, { action, args })
      if (!invokeGate.ok) return invokeGate.envelope ?? fail(invokeGate.code ?? 'PRECONDITION_FAILED', invokeGate.hint ?? 'write refused in the current binding mode')
    }
    let outcome
    try {
      outcome = await this.withIdempotency(exec, { op: 'invoke', uri: matter.uri, action, args }, () => handler(this, matter, args, exec))
    } catch (error) {
      const aborted = exec.signal?.aborted === true
      this.store.emit('action_finished', matter, { action, code: aborted ? 'DEADLINE_EXCEEDED' : 'INTERNAL', risk })
      return aborted
        ? fail('DEADLINE_EXCEEDED', `deadline reached during ${action}; the side effect may have started`, {
            retryable: true,
            hint: 'Re-run with the same idempotencyKey to avoid repeating the effect.',
            details: { uri: matter.uri, action },
          })
        : fail('INTERNAL', String(error?.message ?? error), { details: { uri: matter.uri, action } })
    }
    if (exec.signal?.aborted === true && outcome === undefined) {
      return fail('DEADLINE_EXCEEDED', `deadline reached during ${action}`, { retryable: true })
    }
    const envelope = outcome ?? fail('INTERNAL', `action "${action}" returned nothing`)
    this.store.emit('action_finished', matter, { action, code: envelope.code, risk, durationMs: Date.now() - startedAt })
    // A successful mutation invalidates the snapshot; refresh once.
    if (envelope.ok) await this.sync(exec, { force: true }).catch(() => {})
    return {
      ...envelope,
      uri: envelope.uri ?? matter.uri,
      version: this.store.get(matter.uri)?.meta?.version ?? envelope.version,
      trace: envelope.trace ?? { traceId: exec.traceId ?? `pm-${Date.now()}`, spanId: `${matter.kind}.${action}`, durationMs: Date.now() - startedAt },
    }
  }

  /** Actor-qualified lease holder: `ai:<session>` and `human:<session>` never collide. */
  holderOf(exec = {}) {
    if (typeof exec.leaseHolder === 'string') return exec.leaseHolder
    return `${actorOf(exec)}:${exec.agent?.session?.id ?? exec.session ?? 'anonymous'}`
  }

  /** Shared authorization for create/update/delete/invoke. */
  async authorizeWrite(verb, uri, matter, { risk, exec, action, actionSpec }) {
    const holder = this.holderOf(exec)
    const lease = uri === undefined ? { ok: true } : this.leases.check(uri, holder)
    if (!lease.ok) return { ok: false, envelope: fail(lease.code, `lease held by ${lease.details?.holder?.holder ?? 'another holder'}`, { details: lease.details }) }
    return this.policy.authorize({ verb, uri, matter, action, actionSpec, risk, exec: { ...exec, leaseHolder: holder }, write: true })
  }

  // ── watch / subscribe ───────────────────────────────────────────────────

  async watch(uri, on = true, exec = {}) {
    if (on === false) {
      const watched = this.store.setWatched(uri, false)
      return ok({ uri, watched })
    }
    const read = await this.get(uri, { view: 'brief' })
    if (!read.ok) return read
    const watched = this.store.setWatched(uri, true)
    const nextSeq = this.store.seq
    return ok({ uri, watched, fromSeq: nextSeq }, { hint: `Call subscribe with since:${nextSeq} for fine-grained diffs.` })
  }

  /** Event stream, cursor based; optional long-poll waitMs. */
  async subscribe(selector = {}, opts = {}) {
    const since = Number(opts.since ?? 0)
    const limit = Math.max(1, Math.min(Number(opts.limit ?? 200), 1000))
    const waitMs = Math.max(0, Math.min(Number(opts.waitMs ?? DEFAULT_SUBSCRIBE_WAIT_MS), MAX_SUBSCRIBE_WAIT_MS))
    const deadline = Date.now() + waitMs
    const hydrated = typeof selector.kind === 'string'
      ? { ...selector, trait: undefined }
      : selector
    // A trait selector needs the object's traits, resolved from the store.
    const filter = (event) => {
      if (!matchesEvent(event, hydrated)) return false
      if (typeof selector.trait !== 'string') return true
      const matter = this.store.get(event.uri)
      return matter?.traits.includes(selector.trait) === true
    }
    await this.sync(opts)
    let slice = this.store.eventsSince(since, hydrated, limit)
    if (slice.resync) {
      return fail('RESYNC_REQUIRED', 'subscription cursor is older than the retained event log', {
        retryable: true,
        hint: 'Call list/get to rebuild the snapshot, then subscribe from the returned seq.',
        details: { oldestSeq: this.store.oldestSeq, seq: this.store.seq },
      })
    }
    let events = slice.events.filter(filter)
    while (events.length === 0 && Date.now() < deadline) {
      await sleep(Math.min(250, Math.max(25, deadline - Date.now())))
      await this.sync(opts)
      slice = this.store.eventsSince(since, hydrated, limit)
      if (slice.resync) return fail('RESYNC_REQUIRED', 'subscription cursor expired during the wait', { retryable: true, details: { oldestSeq: this.store.oldestSeq } })
      events = slice.events.filter(filter)
    }
    return ok({ events, nextSeq: slice.nextSeq, seq: this.store.seq, waitedMs: waitMs })
  }

  // ── lease verb ──────────────────────────────────────────────────────────

  async lease(op, { scope, id, ttl, mode, purpose, holder } = {}, exec = {}) {
    const holderId = holder ?? this.holderOf(exec)
    switch (op) {
      case 'acquire': {
        if (typeof scope !== 'string' || scope.length === 0) return fail('INVALID_ARGUMENT', 'lease acquire requires scope')
        const acquired = this.leases.acquire({ scope, ttl, mode, purpose, holder: holderId, actor: actorOf(exec), priority: actorOf(exec) })
        if (!acquired.ok) return fail(acquired.code, `lease conflict on ${scope}`, { retryable: true, details: acquired.holder, hint: 'Wait for expiry or let the holder release it.' })
        return ok(acquired.lease)
      }
      case 'renew': {
        const leaseId = id ?? scope
        if (typeof leaseId !== 'string') return fail('INVALID_ARGUMENT', 'lease renew requires the lease id (`id` or `scope`)')
        const renewed = this.leases.renew(leaseId, ttl, holderId)
        return renewed.ok ? ok(renewed.lease) : fail(renewed.code, 'lease not found or not yours')
      }
      case 'release': {
        const leaseId = id ?? scope
        if (typeof leaseId !== 'string') return fail('INVALID_ARGUMENT', 'lease release requires the lease id (`id` or `scope`)')
        const released = this.leases.release(leaseId, 'released')
        return released.ok ? ok(released.lease) : fail(released.code, 'lease not found')
      }
      case 'list': return ok({ leases: this.leases.list() })
      default: return fail('INVALID_ARGUMENT', `unknown lease op "${op}"`, { details: { available: ['acquire', 'renew', 'release', 'list'] } })
    }
  }

  // ── batch ───────────────────────────────────────────────────────────────

  async batch(ops, exec = {}, mode = 'stop-on-error') {
    if (!Array.isArray(ops)) return fail('INVALID_ARGUMENT', 'batch requires ops[]')
    if (!['stop-on-error', 'best-effort', 'saga'].includes(mode)) {
      return fail('NOT_SUPPORTED', `unsupported batch mode "${mode}"`, { details: { available: ['stop-on-error', 'best-effort', 'saga'] } })
    }
    const results = []
    const applied = []
    let failure
    for (const [index, op] of ops.entries()) {
      if (op === null || typeof op !== 'object') {
        results.push({ index, result: fail('INVALID_ARGUMENT', 'batch op must be an object') })
        failure = results.at(-1)
        break
      }
      const result = await this.runStep({ ...op, verb: op.verb }, exec)
      results.push({ index, verb: op.verb, uri: op.uri, result })
      if (result.ok && ['create', 'update', 'delete', 'invoke'].includes(op.verb)) applied.push({ index, op, result })
      if (!result.ok) { failure = results.at(-1); break }
    }
    if (failure === undefined) return ok({ results, count: results.length, mode })
    const failed = results.filter(item => !item.result.ok)
    if (mode === 'saga') {
      const compensations = []
      for (const step of [...applied].reverse()) {
        const descriptor = this.compensationFor(step)
        if (descriptor === undefined) { compensations.push({ index: step.index, skipped: 'no compensate declared' }); continue }
        const args = resolveCompensationArgs(descriptor.args, step.result.data, step.op)
        const outcome = await this.runStep({ verb: 'invoke', uri: descriptor.uri, action: descriptor.action, args }, { ...exec, leaseHolder: this.holderOf(exec) })
        compensations.push({ index: step.index, uri: descriptor.uri, action: descriptor.action, code: outcome.code })
      }
      return result('PARTIAL', {
        results,
        details: { mode, failed: failed.length, compensations },
        hint: 'saga rolled back every step that declared a compensate; physical compensations are best-effort, not an undo.',
      })
    }
    return result(failed.length === results.length ? 'INTERNAL' : 'PARTIAL', {
      results,
      details: { mode, failed: failed.length, completed: results.length - failed.length },
      hint: 'Independent steps already applied are not rolled back; use batch mode "saga" when every step declares a compensate.',
    })
  }

  /** Resolve the declared compensation for one applied step. */
  compensationFor(step) {
    const op = step.op
    if (step.result.ok !== true) return undefined
    if (op.verb === 'delete') return undefined
    const uri = op.uri ?? step.result.data?.uri
    if (typeof uri !== 'string') return undefined
    const route = this.providerFor(uri)
    const spec = op.action === undefined ? undefined : route?.provider?.actionSpecs?.[op.action]
    const compensate = spec?.compensate
    if (compensate === undefined || compensate === 'none') return undefined
    if (typeof compensate === 'object' && typeof compensate.action === 'string') {
      return { uri, action: compensate.action, args: compensate.args ?? {} }
    }
    return undefined
  }

  /** Dispatch one atomic step; shared by batch and the intent executor. */
  async runStep(step, exec = {}) {
    switch (step.verb) {
      case 'get': return this.get(step.uri, { view: step.view, ...exec })
      case 'list': return this.list({ ...step, ...exec })
      case 'query': return this.query({ ...step, ...exec })
      case 'describe': return this.describe(step.uri ?? step.kind, exec)
      case 'relations': return this.relations(step.uri, { ...step, ...exec })
      case 'create': return this.create(step.kind, step.spec, exec)
      case 'update': return this.update(step.uri, step.spec ?? step.patch, exec)
      case 'delete': return this.delete(step.uri, exec)
      case 'invoke': return this.invoke(step.uri, step.action, step.args ?? {}, exec)
      case 'watch': return this.watch(step.uri, step.on !== false, exec)
      case 'subscribe': return this.subscribe(step, exec)
      case 'lease': return this.lease(step.op, step, exec)
      default: return fail('NOT_SUPPORTED', `verb "${step.verb}" is not available in a step`)
    }
  }

  /** Catalog of active leases and trace history, for the hub object. */
  status() {
    return {
      revision: this.revision,
      stats: this.store.stats(),
      leases: this.leases.list(),
      kinds: this.kinds(),
      syncErrors: { ...this.syncErrors },
      metrics: this.metrics,
      binding: this.bindings?.status?.() ?? { mode: 'real' },
      telemetry: (() => { try { return this.telemetry?.snapshot?.() ?? null } catch { return null } })(),
    }
  }
}

function matchesEvent(event, selector = {}) {
  if (selector.uri !== undefined && event.uri !== selector.uri) return false
  if (selector.uriPrefix !== undefined && !event.uri.startsWith(selector.uriPrefix)) return false
  if (selector.kind !== undefined && event.kind !== selector.kind && `dsh/${event.kind}` !== selector.kind) return false
  if (Array.isArray(selector.types) && selector.types.length > 0 && !selector.types.includes(event.type)) return false
  return true
}

/** Substitute `$result.<path>` and `$before.<path>` placeholders in a compensate args object. */
function resolveCompensationArgs(args, resultData, op) {
  if (args === null || typeof args !== 'object') return {}
  const lookup = (root, path) => path.split('.').reduce((current, key) => {
    if (current === undefined || current === null) return undefined
    return /^\d+$/.test(key) ? current[Number(key)] : current[key]
  }, root)
  const walk = value => {
    if (typeof value === 'string') {
      if (value.startsWith('$result.')) return lookup(resultData, value.slice(8)) ?? null
      if (value.startsWith('$before.')) return lookup(op?.before, value.slice(8)) ?? null
      return value
    }
    if (Array.isArray(value)) return value.map(walk)
    if (value === null || typeof value !== 'object') return value
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walk(item)]))
  }
  return walk(args)
}

export { makeUri, parseUri, brief, hlc }
