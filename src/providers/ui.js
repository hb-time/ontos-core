/** Matter provider for Web UI controls (`pm://<namespace>/ui/<id>`). */

import { fail, ok } from '../core.js'

/** Static provider actions: the control-plane refresh plus the union of control actions. */
const BASE_ACTIONS = {
  refresh: { risk: 'R0', returns: 'result', compensate: 'none' },
}
const ACTION_RISK = { refresh: 'R0' }

export function uiProvider(ctx, controls, options = {}) {
  const namespace = typeof options.namespace === 'string' && options.namespace.trim().length > 0 ? options.namespace.trim() : 'dsh'
  const meta = extras => extras
  const toMatter = (record, hub) => controls.toMatter(record, meta, hub)
  const actionNames = controls.actionNames()
  const actionSpecs = { refresh: { risk: 'R0', idempotent: true, allowedIn: ['ready'], returns: 'result', compensate: 'none' } }
  const actionHandlers = {
    refresh: async (hub, matter) => {
      const current = controls.get(matter.id)
      if (current === undefined) return fail('NOT_FOUND', `unknown control "${matter.id}"`)
      const outcome = controls.update(matter.id, {}, { actor: 'system', reason: 'refresh', refresh: true })
      if (!outcome.ok) return outcome
      const next = controls.get(matter.id)
      return ok({ id: matter.id, revision: next.revision, appliedRevision: next.appliedRevision }, { uri: matter.uri })
    },
  }
  // A declared control action (cancel/send/open/kill/...) queues a one-shot
  // request for the browser; the control's spec carries its arguments.
  for (const name of actionNames) {
    let risk = 'R1'
    for (const record of controls.list()) {
      const declared = record.actions[name]
      if (declared !== undefined) { risk = declared.risk ?? risk; break }
    }
    ACTION_RISK[name] = risk
    actionSpecs[name] = { risk, idempotent: false, allowedIn: ['ready'], returns: 'result', compensate: 'none' }
    actionHandlers[name] = async (hub, matter, args, exec) => {
      const record = controls.get(matter.id)
      if (record === undefined) return fail('NOT_FOUND', `unknown control "${matter.id}"`)
      const outcome = controls.queueAction(matter.id, name, args, exec)
      if (outcome.ok) {
        hub.emitUiPending?.(matter.id)
        hub.emit?.('ui_action_queued', { id: matter.id, action: name })
      }
      return outcome
    }
  }

  return {
    kind: 'ui',
    title: 'Web UI control',
    description: 'A host Web control projected as Matter: spec is the desired UI state, status is what the browser reported. Writes queue for the client module, which applies them to the real widget and reports back.',
    traits: ['Describable', 'Configurable'],
    actionSpecs,
    list(hub) {
      return controls.list().map(record => toMatter(record, hub))
    },
    get(hub, id) {
      const record = controls.get(id)
      return record === undefined ? undefined : toMatter(record, hub)
    },
    async describe(hub, id, record) {
      const live = controls.get(id) ?? record
      // Only this control's declared actions (plus the shared refresh) belong here.
      const describeActions = {}
      if (actionSpecs.refresh !== undefined) describeActions.refresh = actionSpecs.refresh
      for (const name of Object.keys(live?.actions ?? {})) {
        if (actionSpecs[name] !== undefined) describeActions[name] = actionSpecs[name]
      }
      const fields = {}
      for (const [name, spec] of Object.entries(live?.fields ?? {})) {
        fields[`spec.${name}`] = {
          type: spec?.type ?? 'string',
          access: 'rw',
          risk: live?.risk ?? 'R1',
          ...spec?.enum === undefined ? {} : { enum: spec.enum },
          ...spec?.description === undefined ? {} : { description: spec.description },
        }
      }
      return {
        version: '1.0.0',
        reconcile: 'async',
        fields,
        actions: describeActions,
        lifecycle: { states: ['ready'] },
        widget: live?.widget,
        revisions: { revision: live?.revision ?? 0, appliedRevision: live?.appliedRevision ?? 0 },
        examples: [{ verb: 'update', uri: `pm://${namespace}/ui/${id}`, spec: Object.fromEntries(Object.keys(fields).map(key => [key.replace('spec.', ''), '<value>'])) }],
      }
    },
    predict(hub, matter, action, args, exec) {
      if (action === 'refresh') return { effects: ['re-queue desired state'], risk: 'R0' }
      const record = controls.get(matter?.id)
      if (record === undefined) return { effects: [], risk: 'R1' }
      const declared = record.actions?.[action]
      if (declared === undefined) return { effects: [], risk: 'R1', note: 'action not declared on this control' }
      if (this.actions?.[action] !== undefined) {
        return { effects: [`queue one-shot action "${action}" for the browser`], args: { ...record.spec, ...(args ?? {}) }, risk: declared.risk ?? 'R1' }
      }
      return { effects: [], risk: declared.risk ?? 'R1' }
    },
    kindDescribe() {
      return { reconcile: 'async', actions: { ...actionSpecs } }
    },
    async update(hub, record, patch, exec) {
      const outcome = controls.update(record.id, patch, exec)
      if (!outcome.ok) return outcome
      // Re-queue so a client that was offline still converges.
      hub.emitUiPending?.(record.id)
      return outcome
    },
    actions: actionHandlers,
    opRisk(verb, matter) {
      const record = controls.get(matter?.id)
      return record?.risk ?? 'R1'
    },
    actionRisk(action) {
      return ACTION_RISK[action] ?? 'R1'
    },
  }
}
