/**
 * Ontos policy layer (06).
 *
 * Risk matrix by actor, per-session budgets, provider-declared interlocks,
 * `dryRun` interception, and the approval bridge to DSH's own approval seam.
 * Providers never decide authorization; this layer does (A10).
 */

import { fail, ok } from './core.js'

/** Actor → risk ceiling. `ask` means request approval; `deny` is final. */
const MATRIX = Object.freeze({
  human: { R0: 'allow', R1: 'allow', R2: 'allow', R3: 'allow', R4: 'ask' },
  ai: { R0: 'allow', R1: 'allow', R2: 'ask', R3: 'ask', R4: 'deny' },
  automation: { R0: 'allow', R1: 'allow', R2: 'deny', R3: 'deny', R4: 'deny' },
  system: { R0: 'allow', R1: 'allow', R2: 'ask', R3: 'deny', R4: 'deny' },
  device: { R0: 'allow', R1: 'allow', R2: 'allow', R3: 'allow', R4: 'ask' },
  'local-operator': { R0: 'allow', R1: 'allow', R2: 'allow', R3: 'allow', R4: 'allow' },
})

const DEFAULT_BUDGET = Object.freeze({ maxOps: 500, maxRisk: 'R3' })
const RISK_ORDER = ['R0', 'R1', 'R2', 'R3', 'R4']
/** Actors that stand for a person at the keyboard; only they may grant authority. */
const HUMAN_ACTORS = new Set(['human', 'local-operator'])

export function riskAtMost(risk, ceiling) {
  return RISK_ORDER.indexOf(risk) <= RISK_ORDER.indexOf(ceiling)
}

export function higherRisk(a, b) {
  return RISK_ORDER.indexOf(a) >= RISK_ORDER.indexOf(b) ? a : b
}

/** Derive the acting role from an execution context. */
export function actorOf(exec = {}) {
  if (typeof exec.actor === 'string' && MATRIX[exec.actor] !== undefined) return exec.actor
  return exec.agent === undefined ? 'system' : 'ai'
}

/** Default risk per verb when a provider does not declare one. */
export function defaultRiskFor(verb) {
  switch (verb) {
    case 'get': case 'list': case 'query': case 'describe': case 'relations':
    case 'watch': case 'subscribe': return 'R0'
    case 'create': case 'update': return 'R1'
    case 'delete': return 'R2'
    case 'lease': return 'R0'
    default: return 'R1'
  }
}

export class PolicyLayer {
  constructor(ctx, store) {
    this.ctx = ctx
    this.store = store
    this.budgets = new Map()
  }

  budgetFor(exec = {}) {
    const key = exec.agent?.session?.id ?? exec.session ?? 'anonymous'
    let state = this.budgets.get(key)
    if (state === undefined) {
      state = { ops: 0, riskMax: 'R0', budget: { ...DEFAULT_BUDGET, ...exec.budget ?? {} } }
      this.budgets.set(key, state)
    }
    return state
  }

  /** Read the current budget state for one session. */
  budgetState(exec = {}) {
    return { ...this.budgetFor(exec) }
  }

  /**
   * Authorize one operation.
   * @returns `{ ok: true, risk, actor }` or `{ ok: false, envelope }`.
   */
  async authorize({ verb, uri, matter, action, actionSpec, risk, exec = {}, write = false }) {
    const actor = actorOf(exec)
    const level = risk ?? actionSpec?.risk ?? defaultRiskFor(verb)
    const resolved = level === 'inherit' ? (actionSpec?.inheritedRisk ?? 'R1') : level
    const decision = MATRIX[actor]?.[resolved] ?? 'deny'

    // Granting authority (approving a tool call, answering on the user's behalf)
    // is user-only: no risk level, dry run or approval ticket opens it to AI,
    // automation or system actors. `humanVerified` records that the call came
    // from a human surface (an authenticated owner browser or the local
    // operator's console), so a caller-supplied `actor` string cannot claim it.
    if (actionSpec?.humanOnly === true && (!HUMAN_ACTORS.has(actor) || exec.humanVerified !== true)) {
      return {
        ok: false,
        envelope: fail('PERMISSION_DENIED', `${actor} may not perform the user-only action "${action ?? verb}"`, {
          retryable: false,
          hint: 'Only a person can grant this. Open the Ontos panel (Tools tab) or the conversation card and decide there.',
          details: { actor, action, uri, humanOnly: true },
        }),
      }
    }

    if (write && decision !== 'deny') {
      const state = this.budgetFor(exec)
      if (!riskAtMost(resolved, state.budget.maxRisk)) {
        return {
          ok: false,
          envelope: fail('BUDGET_EXCEEDED', `${actor} budget forbids ${resolved} (maxRisk ${state.budget.maxRisk})`, {
            retryable: false,
            details: { risk: resolved, maxRisk: state.budget.maxRisk, budget: state.budget },
          }),
        }
      }
      if (state.ops >= state.budget.maxOps) {
        return {
          ok: false,
          envelope: fail('BUDGET_EXCEEDED', `operation budget exhausted (${state.budget.maxOps})`, {
            details: { ops: state.ops, budget: state.budget },
          }),
        }
      }
    }

    if (decision === 'allow') {
      if (write) this.recordOp(exec, resolved)
      return { ok: true, risk: resolved, actor }
    }

    if (decision === 'deny') {
      return {
        ok: false,
        envelope: fail('PERMISSION_DENIED', `${actor} may not perform ${resolved} operations`, {
          retryable: false,
          hint: resolved === 'R4'
            ? 'R4 is human-only: produce a plan and hand it to a human.'
            : 'Lower the action scope, or ask a human to perform it.',
          details: { actor, risk: resolved, action, uri },
        }),
      }
    }

    // A dry run validates and predicts but cannot change the world, so it never
    // needs approval; it is itself the prerequisite for approval (P10).
    if (exec.dryRun === true) {
      return { ok: true, risk: resolved, actor, dryRun: true }
    }

    // `ask`: dryRun is mandatory for AI before approval (P10).
    if (actor === 'ai' && RISK_ORDER.indexOf(resolved) >= 2 && exec.dryRun !== true && exec.approval === undefined) {
      return {
        ok: false,
        envelope: fail('APPROVAL_REQUIRED', `${resolved} requires a dryRun first, then approval`, {
          retryable: true,
          hint: 'Re-send the same call with dryRun:true, review the prediction, then send it with approval.',
          details: { actor, risk: resolved, requires: ['dryRun', 'approval'] },
        }),
      }
    }

    const approved = await this.requestApproval({ exec, risk: resolved, uri, action, verb })
    if (approved.ok) {
      if (write) this.recordOp(exec, resolved)
      return { ok: true, risk: resolved, actor, approval: approved.approval }
    }
    return { ok: false, envelope: approved.envelope }
  }

  /** Ask DSH's approval seam, or report that approval is required. */
  async requestApproval({ exec, risk, uri, action, verb }) {
    if (typeof exec.approval === 'string' && exec.approval.length > 0) {
      return { ok: true, approval: exec.approval }
    }
    const approval = this.ctx.get?.('approval')
    const agent = exec.agent
    if (approval === undefined || agent === undefined) {
      return {
        ok: false,
        envelope: fail('APPROVAL_REQUIRED', `${risk} ${verb} on ${uri} requires human approval`, {
          retryable: true,
          hint: 'Approval is unavailable in this context; ask a human to run it or lower the risk.',
          details: { risk, action, uri, agentRequired: true },
        }),
      }
    }
    try {
      const outcome = await approval.request({
        agent,
        toolName: 'pm',
        reason: `${risk} ${verb}${action === undefined ? '' : ` ${action}`} on ${uri}`,
        ...exec.callId === undefined ? {} : { callId: exec.callId },
        ...exec.signal === undefined ? {} : { signal: exec.signal },
      })
      if (outcome === 'allowed-once') return { ok: true, approval: 'allowed-once' }
      const code = outcome === 'cancelled' ? 'CANCELLED' : outcome === 'rejected' ? 'PERMISSION_DENIED' : 'APPROVAL_REQUIRED'
      return {
        ok: false,
        envelope: fail(code, `approval ${outcome}`, { retryable: code === 'APPROVAL_REQUIRED', details: { risk, uri } }),
      }
    } catch (error) {
      return {
        ok: false,
        envelope: fail('APPROVAL_REQUIRED', String(error?.message ?? error), {
          retryable: true,
          hint: 'Approval could not be requested here (it needs an open turn).',
          details: { risk, uri },
        }),
      }
    }
  }

  recordOp(exec, risk) {
    const state = this.budgetFor(exec)
    state.ops += 1
    state.riskMax = higherRisk(state.riskMax, risk)
  }

  /** Evaluate a provider's declared interlocks for one action or field write. */
  async checkInterlocks(provider, matter, { action, specFields } = {}) {
    const interlocks = provider.interlocks
    if (!Array.isArray(interlocks) || interlocks.length === 0) return { ok: true }
    for (const rule of interlocks) {
      const denied = (rule.deny?.actions ?? []).includes(action)
        || (Array.isArray(specFields) && (rule.deny?.specFields ?? []).some(field => specFields.includes(field)))
      if (!denied) continue
      let verdict
      try {
        verdict = await rule.evaluate?.(matter) ?? await rule.when?.(matter)
      } catch (error) {
        verdict = { violated: rule.staleAs !== 'pass', stale: true, error: String(error?.message ?? error) }
      }
      if (verdict === undefined || verdict === false) continue
      const violated = typeof verdict === 'object' ? verdict.violated !== false : Boolean(verdict)
      const stale = typeof verdict === 'object' ? verdict.stale === true : false
      if (!violated && !(stale && rule.staleAs !== 'pass')) continue
      return {
        ok: false,
        envelope: fail('INTERLOCKED', `interlock "${rule.id}" blocks ${action ?? specFields?.join(',')}`, {
          retryable: false,
          hint: 'Resolve the interlock condition, then retry. Partial changes were not applied.',
          details: { rule: rule.id, description: rule.description, stale, ...(typeof verdict === 'object' && verdict.value !== undefined ? { value: verdict.value } : {}) },
        }),
      }
    }
    return { ok: true }
  }

  /** Whether a write is a dry run that must not touch the world. */
  isDryRun(exec = {}) {
    return exec.dryRun === true
  }
}

export { MATRIX, DEFAULT_BUDGET }
