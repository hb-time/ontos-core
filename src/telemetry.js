/**
 * Ontos telemetry for DSH (10 §10.3).
 *
 * Keeps a local, spec-shaped metric set (independent of `hub.metrics`) and,
 * when the optional `otel` service is present, mirrors calls and store events
 * to an OTel ordinary-event reporter. Everything here is best-effort: a
 * missing or broken OTel service degrades to in-memory counting and never
 * throws into the caller.
 */

import { hlc } from './core.js'

/** OTel reporter options: scope only; transports are selected by the host. */
const REPORTER_OPTIONS = Object.freeze({
  scope: { name: 'ontos', version: '2.0.0' },
  resourceAttributes: { 'service.name': 'ontos' },
})

/**
 * Resolve an optional Cordis service without throwing. Missing services are a
 * normal deployment shape (the OTel service is optional in DSH), and a lookup
 * may itself throw on a torn-down context.
 */
function optionalService(ctx, name) {
  try {
    if (ctx === undefined || ctx === null) return undefined
    if (typeof ctx.get === 'function') return ctx.get(name)
    if (ctx[name] !== undefined) return ctx[name]
    return undefined
  } catch {
    return undefined
  }
}

/** Escape one Prometheus label value. */
function labelValue(value) {
  return String(value).replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n')
}

/** Render a duration average without trailing float noise. */
function formatMs(value) {
  const rounded = Math.round(value * 1000) / 1000
  return String(rounded)
}

function emptyCounters() {
  return {
    /** `verb\u0000code` -> count */
    calls: new Map(),
    /** verb -> count */
    callsByVerb: new Map(),
    /** code -> count */
    codes: new Map(),
    /** verb -> { count, totalMs, maxMs } */
    durations: new Map(),
    /** event type -> count */
    events: new Map(),
    since: hlc(),
  }
}

function sortedEntries(map) {
  return [...map.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
}

function plainObject(map) {
  return Object.fromEntries(sortedEntries(map))
}

/**
 * Create the telemetry facet for one PM hub.
 *
 * @param {object} ctx Cordis-like context; `ctx.get('otel')` is optional.
 * @param {object} hub PM hub; only `hub.leases` is read, and only in snapshot.
 */
export function createTelemetry(ctx, hub) {
  const counters = emptyCounters()
  const state = {
    /** When false, records are still counted locally but not exported. */
    enabled: true,
    reporter: undefined,
    reporterOptions: REPORTER_OPTIONS,
    flushPromise: undefined,
  }

  // Resolve the optional OTel service eagerly; failures degrade to memory.
  const otel = optionalService(ctx, 'otel')
  if (otel !== undefined && typeof otel.createEventReporter === 'function') {
    try {
      const reporter = otel.createEventReporter(state.reporterOptions)
      if (reporter !== undefined && reporter !== null && typeof reporter.emit === 'function') {
        state.reporter = reporter
      }
    } catch {
      state.reporter = undefined
    }
  }

  function reporterStatus() {
    return state.reporter === undefined ? 'memory' : 'otel'
  }

  /** Emit one record without waiting for delivery and without throwing. */
  function emit(record) {
    if (state.reporter === undefined || !state.enabled) return
    try {
      state.reporter.emit(record)
    } catch {
      // Telemetry must never break the bus.
    }
  }

  function record(verb, envelope, durationMs) {
    const verbKey = String(verb ?? 'unknown')
    const code = typeof envelope?.code === 'string' ? envelope.code : 'INTERNAL'
    const duration = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0
    const ok = typeof envelope?.ok === 'boolean' ? envelope.ok : code === 'OK' || code === 'ACCEPTED' || code === 'NOT_FOUND_OK'

    counters.calls.set(`${verbKey}\u0000${code}`, (counters.calls.get(`${verbKey}\u0000${code}`) ?? 0) + 1)
    counters.callsByVerb.set(verbKey, (counters.callsByVerb.get(verbKey) ?? 0) + 1)
    counters.codes.set(code, (counters.codes.get(code) ?? 0) + 1)
    const durationEntry = counters.durations.get(verbKey) ?? { count: 0, totalMs: 0, maxMs: 0 }
    durationEntry.count += 1
    durationEntry.totalMs += duration
    durationEntry.maxMs = Math.max(durationEntry.maxMs, duration)
    counters.durations.set(verbKey, durationEntry)

    emit({
      eventName: 'pm.call',
      body: { verb: verbKey, code, ok, durationMs: duration },
      timestamp: Date.now(),
      attributes: { verb: verbKey, code, ok, durationMs: duration },
    })
  }

  function event(eventRecord) {
    const type = typeof eventRecord?.type === 'string' && eventRecord.type.length > 0 ? eventRecord.type : 'unknown'
    counters.events.set(type, (counters.events.get(type) ?? 0) + 1)

    const uri = typeof eventRecord?.uri === 'string' ? eventRecord.uri : ''
    const kind = typeof eventRecord?.kind === 'string' ? eventRecord.kind : ''
    const seq = Number.isInteger(eventRecord?.seq) ? eventRecord.seq : 0
    emit({
      eventName: `pm.${type}`,
      body: { type, uri, kind, seq },
      timestamp: Date.now(),
      attributes: { uri, kind, seq },
    })
  }

  function leaseCount() {
    try {
      const leases = hub?.leases
      const listed = typeof leases?.list === 'function' ? leases.list() : undefined
      return Array.isArray(listed) ? listed.length : 0
    } catch {
      return 0
    }
  }

  function snapshot() {
    const activeLeases = leaseCount()
    const lines = []

    for (const [key, count] of sortedEntries(counters.calls)) {
      const [verb, code] = key.split('\u0000')
      lines.push(`pm_calls_total{verb="${labelValue(verb)}",code="${labelValue(code)}"} ${count}`)
    }
    for (const [verb, duration] of sortedEntries(counters.durations)) {
      const average = duration.count === 0 ? 0 : duration.totalMs / duration.count
      lines.push(`pm_call_duration_ms{verb="${labelValue(verb)}"} ${formatMs(average)}`)
    }
    for (const [type, count] of sortedEntries(counters.events)) {
      lines.push(`pm_events_total{type="${labelValue(type)}"} ${count}`)
    }
    lines.push(`pm_lease_active ${activeLeases}`)

    const data = {
      calls: sortedEntries(counters.calls).map(([key, count]) => {
        const [verb, code] = key.split('\u0000')
        return { verb, code, count }
      }),
      callsByVerb: plainObject(counters.callsByVerb),
      codes: plainObject(counters.codes),
      durations: Object.fromEntries(sortedEntries(counters.durations).map(([verb, duration]) => [
        verb,
        {
          count: duration.count,
          totalMs: duration.totalMs,
          maxMs: duration.maxMs,
          avgMs: duration.count === 0 ? 0 : duration.totalMs / duration.count,
        },
      ])),
      events: plainObject(counters.events),
      eventsTotal: [...counters.events.values()].reduce((sum, count) => sum + count, 0),
      leases: { active: activeLeases },
      reporter: reporterStatus(),
      since: counters.since,
    }

    return { lines, data }
  }

  function flush() {
    if (state.flushPromise !== undefined) return state.flushPromise
    const reporter = state.reporter
    state.flushPromise = (async () => {
      if (reporter === undefined) return
      try {
        await reporter.shutdown()
      } catch {
        // Shutdown is best-effort; never reject into the caller.
      }
    })()
    return state.flushPromise
  }

  return {
    get enabled() { return state.enabled },
    set enabled(value) { state.enabled = Boolean(value) },
    record,
    event,
    snapshot,
    flush,
    reporterStatus,
  }
}

/**
 * Bridge store events to the Cordis event bus.
 *
 * The runtime calls `hub.emitHook(event)` after every store emit; the hook
 * forwards the event as `ontos/event` and swallows listener errors so
 * a bad subscriber cannot break a write.
 *
 * @returns {{ detach(): void }}
 */
export function createEventBridge(ctx, hub) {
  if (hub === undefined || hub === null) return { detach() {} }
  const previous = hub.emitHook
  const hook = event => {
    try {
      if (typeof ctx?.emit === 'function') ctx.emit('ontos/event', event)
    } catch {
      // A broken listener must not fail the store write.
    }
  }
  hub.emitHook = hook
  return {
    detach() {
      if (hub.emitHook !== hook) return
      if (previous === undefined) delete hub.emitHook
      else hub.emitHook = previous
    },
  }
}
