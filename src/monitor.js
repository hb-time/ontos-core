/**
 * Ontos monitor: the dedicated observability object (spec §10.3).
 *
 * `pm://dsh/monitor/self` aggregates the four observability dimensions the
 * specification asks for:
 *   - health: liveness + readiness with reasons
 *   - metrics: telemetry counters (calls/durations/events/leases) + object stats
 *     + the DSH host event bridge counters
 *   - alerts: derived, current warnings (sync failures, bad-quality objects,
 *     recent failed executions, non-real bindings, ring-buffer churn)
 *   - events: the most recent Matter events (create/update/lifecycle/action)
 *
 * The same snapshot feeds `/pm/healthz`, `/pm/readyz` and `/pm/metrics`, so the
 * object and the scrape endpoints cannot disagree.
 */

const RECENT_EVENTS = 25
const RECENT_EXECUTIONS = 40

/**
 * Error codes that are the expected outcome of a refused or unknown call, not
 * incidents: a negative-path probe (`get pm://dsh/tool/nope` → NOT_FOUND) or a
 * policy refusal (`PERMISSION_DENIED`) is part of normal operation. Only codes
 * outside this set count as execution faults for the monitor alert; the
 * per-code breakdown stays visible in `metrics.executions.byCode`.
 */
export const EXPECTED_REFUSAL_CODES = Object.freeze([
  'NOT_FOUND',
  'NOT_SUPPORTED',
  'NOT_CONFIGURED',
  'INVALID_ARGUMENT',
  'PERMISSION_DENIED',
  'CONFLICT',
  'PRECONDITION_FAILED',
  'ALREADY_EXISTS',
  'APPROVAL_REQUIRED',
])

/** Split recent executions into unexpected faults and expected refusals. */
export function classifyExecutionFailures(entries) {
  const faults = []
  const refusals = []
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (entry?.ok !== false) continue
    const code = String(entry?.code ?? 'ERROR').toUpperCase()
    if (EXPECTED_REFUSAL_CODES.includes(code)) refusals.push(entry)
    else faults.push(entry)
  }
  return { faults, refusals }
}

const eventBrief = (event) => ({
  seq: event.seq,
  type: event.type,
  uri: event.uri,
  kind: event.kind,
  at: event.time,
})

/**
 * Objects that are actively unhealthy. Disabled/not-installed optional plugins
 * report quality=bad by design and must not mark the whole bus unready.
 */
export function activeBadObjects(hub) {
  try {
    const all = hub?.store?.all?.()
    if (Array.isArray(all)) {
      return all.filter(matter => matter?.meta?.quality === 'bad'
        && matter?.meta?.lifecycle === 'ready'
        && matter?.status?.enabled !== false
        && matter?.status?.installed !== false).length
    }
  } catch { /* fall through to the aggregate */ }
  return hub?.store?.stats?.()?.byQuality?.bad ?? 0
}

/** Derive current alerts from hub state. Alerts are facts, never persisted. */
export function deriveAlerts(hub) {
  const alerts = []
  const now = Date.now()
  const bad = activeBadObjects(hub)

  const syncErrors = hub?.syncErrors ?? {}
  for (const [kind, error] of Object.entries(syncErrors)) {
    alerts.push({
      id: `sync:${kind}`,
      severity: 'warning',
      code: 'PM_SYNC_ERROR',
      message: `provider sync failed for ${kind}: ${String(error?.message ?? error)}`,
      at: now,
    })
  }

  if (bad > 0) {
    alerts.push({
      id: 'quality:bad',
      severity: 'warning',
      code: 'PM_QUALITY_BAD',
      message: `${bad} object(s) report quality=bad`,
      at: now,
    })
  }

  const recent = hub?.executions?.query?.({ limit: RECENT_EXECUTIONS }) ?? []
  const { faults, refusals } = classifyExecutionFailures(recent)
  if (faults.length > 0) {
    const countBy = entries => {
      const byCode = {}
      for (const entry of entries) {
        const code = String(entry.code ?? 'ERROR').toUpperCase()
        byCode[code] = (byCode[code] ?? 0) + 1
      }
      return Object.entries(byCode).map(([code, count]) => `${code}×${count}`).join(', ')
    }
    alerts.push({
      id: 'executions:failed',
      severity: 'warning',
      code: 'PM_EXECUTION_FAILED',
      message: `${faults.length} unexpected failed execution(s) in the last ${recent.length}: ${countBy(faults)}`
        + (refusals.length > 0 ? ` (expected refusals ignored: ${countBy(refusals)})` : ''),
      at: now,
    })
  }

  const mode = typeof hub?.bindingMode === 'string' ? hub.bindingMode : hub?.bindings?.mode
  if (mode !== undefined && mode !== 'real') {
    alerts.push({
      id: 'binding:mode',
      severity: 'info',
      code: 'PM_BINDING_MODE',
      message: `writes are running in "${mode}" binding mode`,
      at: now,
    })
  }

  const dshEvents = (() => { try { return hub?.dshEvents?.stats?.() ?? null } catch { return null } })()
  if (dshEvents !== null && dshEvents.dropped > 0) {
    alerts.push({
      id: 'dsh-events:dropped',
      severity: 'info',
      code: 'PM_HOST_EVENTS_DROPPED',
      message: `${dshEvents.dropped} bridged DSH host event(s) left the ${dshEvents.capacity}-event ring`,
      at: now,
    })
  }

  const pending = (() => { try { return hub?.approvals?.stats?.()?.pending ?? 0 } catch { return 0 } })()
  if (pending > 0) {
    alerts.push({
      id: 'approvals:pending',
      severity: 'info',
      code: 'PM_APPROVAL_PENDING',
      message: `${pending} human decision(s) pending`,
      at: now,
    })
  }

  return alerts
}

/**
 * Build one monitor snapshot. Every field is read defensively: the monitor must
 * answer even on a partially composed hub.
 */
export function monitorSnapshot(hub) {
  const stats = hub?.store?.stats?.() ?? { objects: 0 }
  const telemetry = (() => { try { return hub?.telemetry?.snapshot?.() ?? null } catch { return null } })()
  const leases = (() => { try { return hub?.leases?.list?.() ?? [] } catch { return [] } })()
  const executions = (() => { try { return hub?.executions?.stats?.() ?? null } catch { return null } })()
  const approvals = (() => { try { return hub?.approvals?.stats?.() ?? null } catch { return null } })()
  const dshEvents = (() => { try { return hub?.dshEvents?.stats?.() ?? null } catch { return null } })()
  const events = (() => {
    try {
      const seq = hub?.store?.seq ?? 0
      const since = Math.max(0, seq - RECENT_EVENTS)
      const result = hub.store.eventsSince(since, {}, RECENT_EVENTS)
      return (result?.events ?? []).map(eventBrief)
    } catch { return [] }
  })()
  const alerts = deriveAlerts(hub)
  const syncErrors = Object.keys(hub?.syncErrors ?? {})
  const mode = typeof hub?.bindingMode === 'string' ? hub.bindingMode : 'real'

  const badActive = activeBadObjects(hub)
  const reasons = []
  if (syncErrors.length > 0) reasons.push(`${syncErrors.length} provider sync error(s)`)
  if (badActive > 0) reasons.push(`${badActive} bad-quality object(s)`)
  if ((hub?.providers?.size ?? 0) === 0) reasons.push('no providers registered')
  const ready = reasons.length === 0

  return {
    health: {
      live: true,
      ready,
      reasons,
      checkedAt: new Date().toISOString(),
    },
    metrics: {
      telemetry: telemetry?.data ?? null,
      prometheus: telemetry?.lines ?? [],
      objects: stats,
      executions,
      approvals,
      dshEvents,
      leases: { active: leases.length, items: leases.map(lease => ({ id: lease.id, scope: lease.scope, expiresAt: lease.expiresAt })) },
      revision: hub?.revision ?? 0,
      binding: mode,
      providers: hub?.providers?.size ?? 0,
    },
    alerts,
    events,
  }
}
