/**
 * Ontos lease manager (03 §3.4).
 *
 * Leases are TTL-bounded exclusive/shared claims over a URI or URI prefix.
 * Higher-priority holders may preempt lower-priority ones; AI may never
 * preempt a human lease. Expired leases are released lazily on read.
 */

export const ACTOR_PRIORITY = Object.freeze({ safety: 5, 'local-operator': 4, human: 3, ai: 2, automation: 1 })

let leaseCounter = 0

export class LeaseManager {
  constructor(store, node = 'dsh') {
    this.store = store
    this.node = node
    this.leases = new Map()
  }

  /** Drop expired leases; returns the ids that were released. */
  sweep(nowMs = Date.now()) {
    const released = []
    for (const [id, lease] of this.leases) {
      if (lease.expiresAtMs <= nowMs) {
        this.leases.delete(id)
        released.push(id)
        this.store.emit('lease_changed', { uri: lease.scope, kind: 'lease', meta: { version: 1, source: 'lease', lifecycle: 'ready' } }, {
          lease: { id, holder: lease.holder, released: 'expired', scope: lease.scope },
        })
      }
    }
    return released
  }

  /** Find an active lease covering `uri`. */
  holderOf(uri, nowMs = Date.now()) {
    this.sweep(nowMs)
    for (const lease of this.leases.values()) {
      if (lease.scopePrefix ? uri.startsWith(lease.scope) : uri === lease.scope) return lease
    }
    return undefined
  }

  /**
   * Acquire a lease.
   * @returns `{ ok: true, lease }` or `{ ok: false, code, holder }`.
   */
  acquire({ scope, mode = 'exclusive', ttl = '30s', purpose, holder, actor, priority }) {
    const now = Date.now()
    this.sweep(now)
    const ttlMs = parseTtl(ttl)
    const scopePrefix = scope.endsWith('/')
    // Conflict detection: any overlapping active lease blocks an exclusive request,
    // and two exclusive leases over overlapping scopes always conflict.
    for (const lease of this.leases.values()) {
      if (!overlaps(lease, scope, scopePrefix)) continue
      if (mode === 'shared-read' && lease.mode === 'shared-read') continue
      const incoming = ACTOR_PRIORITY[priority ?? actor ?? 'ai'] ?? 2
      const existing = ACTOR_PRIORITY[lease.priority ?? 'ai'] ?? 2
      if (incoming > existing) {
        this.release(lease.id, 'preempted')
        continue
      }
      return { ok: false, code: 'LEASE_HELD', holder: { id: lease.id, holder: lease.holder, expiresAt: lease.expiresAt } }
    }
    leaseCounter += 1
    const id = `lease-${leaseCounter}`
    const lease = {
      id,
      scope,
      scopePrefix,
      mode,
      holder,
      actor: actor ?? 'ai',
      priority: priority ?? actor ?? 'ai',
      purpose,
      ttl,
      expiresAtMs: now + ttlMs,
      expiresAt: new Date(now + ttlMs).toISOString(),
      acquiredAt: new Date(now).toISOString(),
    }
    this.leases.set(id, lease)
    this.store.emit('lease_changed', { uri: scope, kind: 'lease', meta: { version: 1, source: 'lease', lifecycle: 'ready' } }, {
      lease: { id, holder, acquired: true, scope, mode, expiresAt: lease.expiresAt },
    })
    return { ok: true, lease }
  }

  renew(id, ttl, holder) {
    const lease = this.leases.get(id)
    if (lease === undefined) return { ok: false, code: 'NOT_FOUND' }
    if (holder !== undefined && holder !== lease.holder) return { ok: false, code: 'PERMISSION_DENIED' }
    lease.expiresAtMs = Date.now() + parseTtl(ttl ?? lease.ttl)
    lease.expiresAt = new Date(lease.expiresAtMs).toISOString()
    return { ok: true, lease }
  }

  release(id, reason = 'released') {
    const lease = this.leases.get(id)
    if (lease === undefined) return { ok: false, code: 'NOT_FOUND' }
    this.leases.delete(id)
    this.store.emit('lease_changed', { uri: lease.scope, kind: 'lease', meta: { version: 1, source: 'lease', lifecycle: 'ready' } }, {
      lease: { id, holder: lease.holder, released: reason, scope: lease.scope },
    })
    return { ok: true, lease }
  }

  list() {
    this.sweep()
    return [...this.leases.values()]
  }

  /** Whether `holder` may write `uri` (release is not required for read-only verbs). */
  check(uri, holder) {
    const lease = this.holderOf(uri)
    if (lease === undefined) return { ok: true }
    if (holder !== undefined && lease.holder === holder) return { ok: true, lease }
    return { ok: false, code: 'LEASE_HELD', details: { holder: { id: lease.id, holder: lease.holder }, hint: 'Acquire a lease or wait for it to expire.' } }
  }
}

function overlaps(lease, scope, scopePrefix) {
  if (lease.scopePrefix && lease.scope.startsWith(scope)) return true
  if (scopePrefix && scope.startsWith(lease.scope)) return true
  return lease.scope === scope
}

/** Parse `30s`, `5m`, `1h`, or a bare millisecond/ISO duration. */
export function parseTtl(ttl) {
  if (typeof ttl === 'number' && Number.isFinite(ttl) && ttl > 0) return ttl
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?$/.exec(String(ttl ?? '30s').trim())
  if (match === null) return 30_000
  const value = Number(match[1])
  const unit = match[2] ?? 's'
  const factor = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[unit] ?? 1000
  return Math.max(1, Math.round(value * factor))
}
