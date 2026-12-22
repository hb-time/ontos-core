/**
 * Ontos intent layer (08 §8.2): pattern match → plan → exec → trace.
 *
 * Providers declare `intents`; this layer matches natural language, expands a
 * template into atomic constant-verb steps, prechecks risk/policy for every
 * step, and executes with a per-step trace plus optional `verify` assertions.
 */

import { fail, hlc, ok } from './core.js'
import { higherRisk } from './policy.js'

const MAX_PLANS = 200

export class IntentLayer {
  constructor(hub, policy) {
    this.hub = hub
    this.policy = policy
    this.plans = new Map()
    this.traces = new Map()
    this.planCounter = 0
  }

  /** All intents declared by mounted providers. */
  catalog() {
    const out = []
    for (const provider of this.hub.providers.values()) {
      for (const intent of provider.intents ?? []) {
        out.push({ id: intent.id, patterns: intent.patterns, params: intent.params ?? {}, explain: intent.explain, kind: provider.kind })
      }
    }
    return out
  }

  /**
   * Match free text to an intent and build a plan.
   * @returns `{ ok:true, plan }` or `{ ok:false, envelope }`.
   */
  async plan(text, exec = {}) {
    if (typeof text !== 'string' || text.trim().length === 0) {
      return { ok: false, envelope: fail('INVALID_ARGUMENT', 'plan requires intent text') }
    }
    const matches = []
    for (const provider of this.hub.providers.values()) {
      for (const intent of provider.intents ?? []) {
        for (const pattern of intent.patterns ?? []) {
          const captured = matchPattern(pattern, text)
          if (captured !== undefined) {
            matches.push({ provider, intent, pattern, captured })
            break
          }
        }
      }
    }
    if (matches.length === 0) {
      return {
        ok: false,
        envelope: fail('NOT_SUPPORTED', `no intent matches "${text}"`, {
          hint: 'Call list to discover objects, or describe an object to see its actions.',
          details: { available: this.catalog().map(i => i.id) },
        }),
      }
    }
    if (matches.length > 1) {
      return {
        ok: false,
        envelope: fail('INVALID_ARGUMENT', `ambiguous intent "${text}"`, {
          details: { candidates: matches.map(m => m.intent.id) },
        }),
      }
    }
    const match = matches[0]
    const params = coerceParams(match.intent.params, match.captured)
    const expanded = await this.expand(match.intent, params, exec, 0)
    if (!expanded.ok) return expanded
    const steps = expanded.steps
    const maxRisk = steps.reduce((acc, step) => higherRisk(acc, step.risk ?? 'R0'), 'R0')
    this.planCounter += 1
    const plan = {
      planId: `pl-${this.planCounter}`,
      intent: match.intent.id,
      explain: interpolate(match.intent.explain ?? '', params),
      params,
      steps,
      maxRisk,
      touches: [...new Set(steps.map(s => s.uri).filter(Boolean))],
      requiresApproval: steps.some(s => s.precheck === 'APPROVAL_REQUIRED'),
      verify: match.intent.verify ?? [],
      dryRun: exec.dryRun === true,
      createdAt: hlc(),
      actor: exec.actor ?? (exec.agent === undefined ? 'system' : 'ai'),
    }
    this.plans.set(plan.planId, plan)
    if (this.plans.size > MAX_PLANS) this.plans.delete(this.plans.keys().next().value)
    return { ok: true, plan }
  }

  /** Expand one intent template into atomic steps. */
  async expand(intent, params, exec, depth) {
    if (depth > 5) return { ok: false, envelope: fail('INVALID_ARGUMENT', 'intent expansion too deep (recursive intent)') }
    const steps = []
    for (const [index, raw] of (intent.plan ?? []).entries()) {
      if (raw === null || typeof raw !== 'object') {
        return { ok: false, envelope: fail('INVALID_ARGUMENT', `intent ${intent.id} step ${index + 1} is not an object`) }
      }
      if (typeof raw.intent === 'string') {
        const nested = this.findIntent(raw.intent)
        if (nested === undefined) {
          return { ok: false, envelope: fail('NOT_SUPPORTED', `intent ${intent.id} references unknown intent "${raw.intent}"`) }
        }
        const nestedParams = coerceParams(nested.intent.params, interpolateObject(raw.args ?? {}, params))
        const sub = await this.expand(nested.intent, nestedParams, exec, depth + 1)
        if (!sub.ok) return sub
        steps.push(...sub.steps.map(s => ({ ...s, nestedFrom: intent.id })))
        continue
      }
      const step = interpolateObject(raw, params)
      if (typeof step.verb !== 'string') {
        return { ok: false, envelope: fail('INVALID_ARGUMENT', `intent ${intent.id} step ${index + 1} has no verb`) }
      }
      const precheck = await this.precheck(step, exec)
      steps.push({ n: steps.length + 1, ...step, risk: precheck.risk, precheck: precheck.code })
    }
    return { ok: true, steps }
  }

  findIntent(id) {
    for (const provider of this.hub.providers.values()) {
      for (const intent of provider.intents ?? []) {
        if (intent.id === id) return { provider, intent }
      }
    }
    return undefined
  }

  /** Precheck one step against policy without mutating anything. */
  async precheck(step, exec) {
    if (step.verb !== 'invoke' && step.verb !== 'create' && step.verb !== 'update' && step.verb !== 'delete') {
      return { code: 'OK', risk: 'R0' }
    }
    const route = step.uri === undefined ? undefined : this.hub.providerFor(step.uri)
    const provider = route?.provider
    const actionSpec = step.action === undefined ? undefined : provider?.actionSpecs?.[step.action]
    const risk = step.risk ?? actionSpec?.risk ?? (step.verb === 'delete' ? 'R2' : 'R1')
    const verdict = await this.policy.authorize({
      verb: step.verb,
      uri: step.uri,
      matter: undefined,
      action: step.action,
      actionSpec,
      risk,
      exec: { ...exec, dryRun: true },
      write: false,
    })
    return { code: verdict.ok ? 'OK' : verdict.envelope?.code ?? 'INTERNAL', risk }
  }

  /** Execute a stored plan step by step with a trace. */
  async exec(planId, exec = {}) {
    const plan = this.plans.get(planId)
    if (plan === undefined) return fail('NOT_FOUND', `unknown plan "${planId}"`, { hint: 'Call plan first, then exec with its planId.' })
    if (this.policy.isDryRun(exec)) {
      return ok({ planId, dryRun: true, steps: plan.steps, maxRisk: plan.maxRisk, wouldExecute: plan.steps.length }, {
        warnings: ['dryRun: no step was executed'],
      })
    }
    const trace = []
    const started = Date.now()
    let failed
    for (const step of plan.steps) {
      const stepStart = Date.now()
      const result = await this.hub.runStep(step, exec)
      trace.push({
        n: step.n,
        verb: step.verb,
        uri: step.uri,
        ...step.action === undefined ? {} : { action: step.action },
        risk: step.risk,
        code: result.code,
        ok: result.ok,
        durationMs: Date.now() - stepStart,
        ...result.data === undefined ? {} : { data: summarize(result.data) },
      })
      if (!result.ok) { failed = result; break }
    }
    const verifyResults = failed === undefined ? await this.verify(plan.verify, exec) : []
    const traceId = `tr-${planId}`
    const record = {
      traceId,
      planId,
      intent: plan.intent,
      actor: plan.actor,
      startedAt: new Date(started).toISOString(),
      durationMs: Date.now() - started,
      steps: trace,
      verify: verifyResults,
      ok: failed === undefined && verifyResults.every(v => v.ok),
    }
    this.traces.set(traceId, record)
    if (this.traces.size > MAX_PLANS) this.traces.delete(this.traces.keys().next().value)
    if (failed !== undefined) {
      return {
        ...failed,
        message: `plan ${planId} failed at step ${trace.at(-1)?.n}: ${failed.message ?? failed.code}`,
        details: { ...failed.details, planId, trace: record },
      }
    }
    const verifyFailed = verifyResults.filter(v => !v.ok)
    if (verifyFailed.length > 0) {
      return fail('PRECONDITION_FAILED', `plan ${planId} ran but verification failed`, {
        details: { planId, verify: verifyResults, trace: record },
        hint: 'Inspect the verify failures; the world may not have converged yet.',
      })
    }
    return ok({ planId, trace: record, verify: verifyResults }, { uri: plan.touches[0] })
  }

  /** Run `verify` assertions after execution. */
  async verify(assertions, exec) {
    const results = []
    for (const assertion of assertions ?? []) {
      const uri = assertion.uri
      if (typeof uri !== 'string') { results.push({ ok: false, reason: 'verify step has no uri' }); continue }
      if (typeof assertion.action === 'string') {
        const result = await this.hub.invoke(uri, assertion.action, assertion.args ?? {}, exec)
        results.push({ ok: result.ok, code: result.code, uri, action: assertion.action })
        continue
      }
      const read = await this.hub.get(uri, { view: 'full' })
      if (!read.ok) { results.push({ ok: false, uri, reason: read.code }); continue }
      const value = getPath(read.data, assertion.field ?? '')
      const expect = assertion.approx ?? assertion.eq ?? assertion.value
      const numeric = Number(value)
      const expected = Number(expect)
      const okValue = Number.isFinite(numeric) && Number.isFinite(expected)
        ? withinTolerance(numeric, expected, assertion.within)
        : value === expect
      results.push({ ok: okValue, uri, field: assertion.field, value, expect })
    }
    return results
  }

  get trace() {
    return [...this.traces.values()]
  }
}

function matchPattern(pattern, text) {
  const names = []
  let regex = ''
  let last = 0
  for (const match of pattern.matchAll(/\{([a-zA-Z_][a-zA-Z0-9_]*)\}/g)) {
    regex += escapeRegex(pattern.slice(last, match.index))
    names.push(match[1])
    regex += '(.+?)'
    last = match.index + match[0].length
  }
  if (names.length === 0) return pattern.trim() === text.trim() ? {} : undefined
  regex += escapeRegex(pattern.slice(last))
  const full = new RegExp(`^${regex}$`, 'i').exec(text.trim())
  if (full === null) return undefined
  const captured = {}
  for (const [index, name] of names.entries()) captured[name] = full[index + 1].trim()
  return captured
}

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function coerceParams(spec = {}, captured = {}) {
  const out = {}
  for (const [key, value] of Object.entries(captured)) {
    const type = spec[key]?.type
    out[key] = type === 'quantity' ? parseQuantity(value) ?? value
      : type === 'int' || type === 'integer' ? Number(value)
      : type === 'float' || type === 'number' ? Number(value)
      : type === 'bool' || type === 'boolean' ? /^(true|yes|on|1)$/i.test(String(value))
      : value
  }
  return out
}

export function parseQuantity(text) {
  const match = /^(-?\d+(?:\.\d+)?)\s*([a-zA-Z%/][a-zA-Z0-9%/]*)?$/.exec(String(text).trim())
  if (match === null) return undefined
  return { value: Number(match[1]), ...match[2] === undefined ? {} : { unit: match[2] } }
}

function interpolate(text, params) {
  return String(text).replace(/\{([a-zA-Z_][a-zA-Z0-9_]*)\}/g, (_, key) => {
    const value = params[key]
    if (value === undefined) return `{${key}}`
    return typeof value === 'object' && value !== null && 'value' in value ? `${value.value}${value.unit ?? ''}` : String(value)
  })
}

function lookupParam(params, token) {
  const path = String(token).split('.')
  let current = params[path[0]]
  for (const key of path.slice(1)) {
    if (current === undefined || current === null) break
    current = /^\d+$/.test(key) ? current[Number(key)] : current[key]
  }
  return current
}

function interpolateObject(value, params) {
  if (typeof value === 'string') {
    // A bare `$name` yields the raw value; embedded `$name` tokens substitute text.
    if (/^\$[a-zA-Z_][a-zA-Z0-9_.]*$/.test(value)) {
      const found = lookupParam(params, value.slice(1))
      return found === undefined ? value : found
    }
    if (value.includes('$')) {
      return value.replace(/\$([a-zA-Z_][a-zA-Z0-9_.]*)/g, (match, token) => {
        const found = lookupParam(params, token)
        if (found === undefined) return match
        return typeof found === 'object' && found !== null && 'value' in found
          ? `${found.value}${found.unit ?? ''}`
          : String(found)
      })
    }
    return interpolate(value, params)
  }
  if (Array.isArray(value)) return value.map(item => interpolateObject(item, params))
  if (value === null || typeof value !== 'object') return value
  const out = {}
  for (const [key, item] of Object.entries(value)) out[key] = interpolateObject(item, params)
  return out
}

function getPath(value, path) {
  if (path.length === 0) return value
  return path.split('.').reduce((current, key) => current?.[key], value)
}

function withinTolerance(value, expected, within) {
  if (within === undefined) return Math.abs(value - expected) < 1e-9
  const percent = /^(\d+(?:\.\d+)?)%$/.exec(String(within))
  if (percent !== null) return Math.abs(value - expected) <= Math.abs(expected) * Number(percent[1]) / 100
  const absolute = Number(within)
  return Number.isFinite(absolute) ? Math.abs(value - expected) <= absolute : false
}

function summarize(data) {
  if (data === null || typeof data !== 'object') return data
  const text = JSON.stringify(data)
  return text.length > 400 ? `${text.slice(0, 400)}…` : data
}
