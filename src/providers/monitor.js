/**
 * Matter provider for the observability object: `pm://<namespace>/monitor/self`.
 * Read-only aggregation (health/metrics/alerts/events) plus a `refresh` action
 * that forces one hub sync before the next read.
 */

import { makeUri, meta, ok } from '../core.js'

import { monitorSnapshot } from '../monitor.js'

export function monitorProvider(ctx, options = {}) {
  const namespace = typeof options.namespace === 'string' && options.namespace.trim().length > 0 ? options.namespace.trim() : 'dsh'
  const self = (hub) => ({
    uri: makeUri('monitor', 'self', namespace),
    kind: `${namespace}/monitor`,
    id: 'self',
    label: 'Ontos monitor',
    tags: [namespace, 'monitor', 'observability'],
    traits: ['Describable'],
    spec: {},
    status: monitorSnapshot(hub),
    meta: meta('ontos', { version: 1, root: false }),
    relations: [{ role: 'belongs_to', uri: `pm://${namespace}/hub/self` }],
  })

  return {
    kind: 'monitor',
    title: 'PM monitor',
    description: 'Observability object for the PM bus (spec §10.3): liveness/readiness with reasons, telemetry metrics, derived alerts and the most recent Matter events. The same snapshot serves `/pm/healthz`, `/pm/readyz` and `/pm/metrics`.',
    traits: ['Describable'],
    actionSpecs: {
      refresh: { risk: 'R1', idempotent: false, allowedIn: ['ready'], returns: 'result' },
    },
    list(hub) { return [self(hub)] },
    get(hub, id) {
      if (String(id) !== 'self') return undefined
      return self(hub)
    },
    async describe(hub, id, matter) {
      return {
        reconcile: 'observe',
        title: 'PM monitor snapshot',
        fields: {
          'status.health': { type: 'object', access: 'r' },
          'status.metrics': { type: 'object', access: 'r' },
          'status.alerts': { type: 'array', access: 'r' },
          'status.events': { type: 'array', access: 'r' },
        },
        actions: {
          refresh: { risk: 'R1', idempotent: false, returns: 'result', compensate: 'none', args: {} },
        },
      }
    },
    kindDescribe() {
      return {
        reconcile: 'observe',
        actions: { refresh: { risk: 'R1', idempotent: false, returns: 'result', compensate: 'none' } },
      }
    },
    actions: {
      async refresh(hub) {
        await hub.sync?.({}, { force: true })
        return ok(monitorSnapshot(hub))
      },
    },
  }
}
