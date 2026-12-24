/** Matter provider for the execution ledger: one object per recorded call. */

import { fail, makeUri, meta, ok } from '../core.js'

const BRIEF_LIMIT = 100

function matterOf(entry, namespace) {
  return {
    uri: makeUri('execution', entry.id, namespace),
    kind: `${namespace}/execution`,
    id: entry.id,
    label: `${entry.source}:${entry.verb}`,
    tags: [namespace, 'execution', entry.source],
    traits: ['Describable'],
    spec: {},
    status: {
      seq: entry.seq,
      at: entry.at,
      source: entry.source,
      verb: entry.verb,
      uri: entry.uri,
      action: entry.action,
      actor: entry.actor,
      session: entry.session,
      ok: entry.ok,
      code: entry.code ?? (entry.ok ? 'OK' : 'ERROR'),
      durationMs: entry.durationMs,
      detail: entry.detail,
    },
    meta: meta('execution-ledger', { version: 1 }),
    relations: [{ role: 'belongs_to', uri: `pm://${namespace}/hub/self` }],
  }
}

export function executionsProvider(ctx, executions, options = {}) {
  const namespace = typeof options.namespace === 'string' && options.namespace.trim().length > 0 ? options.namespace.trim() : 'dsh'
  // Prefer the ledger of the hub being queried: a stale provider registration
  // from an earlier activation must still answer with the current ledger.
  const ledgerOf = (hub) => hub?.executions ?? executions
  return {
    kind: 'execution',
    title: 'PM execution',
    description: 'One recorded Ontos call: `pm` tool, authenticated UI channel, Console DSL or MCP. Read-only entries kept in memory and appended to the JSONL ledger under the DSH home.',
    traits: ['Describable'],
    actionSpecs: {
      clear: { risk: 'R2', idempotent: false, allowedIn: ['ready'], returns: 'result' },
      summarize: { risk: 'R0', idempotent: true, allowedIn: ['ready'], returns: 'result' },
    },
    list(hub) {
      const ledger = ledgerOf(hub)
      if (ledger === undefined) return []
      return ledger.query({ limit: BRIEF_LIMIT }).map(entry => matterOf(entry, namespace))
    },
    get(hub, id) {
      const ledger = ledgerOf(hub)
      if (ledger === undefined) return undefined
      const entry = ledger.get(String(id))
      return entry === undefined ? undefined : matterOf(entry, namespace)
    },
    async describe(hub, id, matter) {
      return {
        reconcile: 'observe',
        title: 'PM execution entry',
        fields: {
          seq: { type: 'integer', access: 'r' },
          at: { type: 'string', access: 'r' },
          source: { type: 'string', access: 'r' },
          verb: { type: 'string', access: 'r' },
          uri: { type: 'string', access: 'r' },
          action: { type: 'string', access: 'r' },
          actor: { type: 'string', access: 'r' },
          ok: { type: 'boolean', access: 'r' },
          code: { type: 'string', access: 'r' },
          durationMs: { type: 'integer', access: 'r' },
        },
        actions: {
          clear: { risk: 'R2', idempotent: false, returns: 'result', compensate: 'none', args: {} },
          summarize: { risk: 'R0', idempotent: true, returns: 'result', args: {} },
        },
      }
    },
    kindDescribe(hub) {
      return {
        reconcile: 'observe',
        stats: ledgerOf(hub)?.stats?.(),
        actions: {
          clear: { risk: 'R2', idempotent: false, returns: 'result', compensate: 'none' },
          summarize: { risk: 'R0', idempotent: true, returns: 'result', compensate: 'none' },
        },
      }
    },
    actions: {
      async clear(hub) {
        const ledger = ledgerOf(hub)
        if (ledger === undefined) return fail('NOT_SUPPORTED', 'no execution ledger')
        const outcome = ledger.clear()
        return ok({ ...outcome, stats: ledger.stats() })
      },
      async summarize(hub) {
        const ledger = ledgerOf(hub)
        if (ledger === undefined) return fail('NOT_SUPPORTED', 'no execution ledger')
        return ok(ledger.stats())
      },
    },
  }
}
