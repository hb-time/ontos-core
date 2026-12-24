/**
 * Ontos Pack manifest runtime: parsing + V1–V8 semantic validation.
 *
 * The bundle is installed by `link:` and has no `node_modules` of its own, so
 * the YAML parser is resolved from the running host installation
 * at call time (03 §7.2.1). If no parser can be found, JSON is tried, and only
 * then does the parser report `NOT_SUPPORTED` — it never throws.
 *
 * `validateManifest()` implements the load-time rules of PM v2.0 §7.2.1:
 *   V1 traits' required fields/actions exist and are type-compatible
 *   V2 risk >= R3 implies safeState + Stoppable + sim (and should have watchdog)
 *   V3 every quantity field carries a UCUM unit
 *   V4 async writable numeric fields should declare a tolerance (warning)
 *   V5 every side-effecting action declares compensate ("none" or an object)
 *   V6 intent plan steps use standard verbs and reference declared actions/fields
 *   V7 URI template variables are derivable from spec/discovery information
 *   V8 every non-root kind declares belongs_to (or root: true)
 *
 * The validator is deliberately forgiving on static heuristics (V6/V7) where
 * the target object may live in another Pack: it reports what it can prove and
 * stays silent otherwise. `skills/ontos/examples/*.pack.yaml` are the
 * normative samples and must stay warning/error-free.
 */

import { createRequire } from 'node:module'

const SPEC_VERSION_PATTERN = /^2\.[0-9]+$/
const SEMVER_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?$/
const PACK_NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/

const RISK_RANK = Object.freeze({ R0: 0, R1: 1, R2: 2, R3: 3, R4: 4 })
const NUMERIC_FIELD_TYPES = new Set(['quantity', 'int', 'float'])

/** The 13 constant verbs (03 §3.1) plus the lease sub-verbs used in plans. */
const STANDARD_VERBS = new Set([
  'get', 'list', 'query', 'describe', 'relations', 'create', 'update', 'delete',
  'invoke', 'watch', 'subscribe', 'batch',
  'lease.acquire', 'lease.renew', 'lease.release',
])

/** Actions that carry no side effect and therefore need no `compensate`. */
const READ_ONLY_ACTIONS = new Set([
  'get', 'list', 'query', 'describe', 'relations', 'focus', 'highlight',
  'verify', 'inspect', 'read', 'sample',
])

/** Standard v2.0 trait library (02 §2.6.2). */
const STANDARD_TRAITS = new Set([
  'Describable', 'Container', 'Lifecycle', 'Switchable', 'Levelable',
  'Measurable', 'Positionable', 'Movable', 'Runnable', 'Configurable',
  'Verifiable', 'Exportable', 'Importable', 'Focusable', 'Visible',
  'Streamable', 'Calibratable', 'Updatable', 'Stoppable',
])

/**
 * Minimal trait contracts used by V1. Only requirements that the normative
 * examples satisfy are enforced (Focusable/Container/Lifecycle are satisfied by
 * the Hub's generic handling and therefore have no static field/action shape).
 *
 * Shape:
 *   fields:          [[path, [allowed types]]]  — every field must exist with a compatible type
 *   actions:         [name]                     — every action must be declared
 *   anyActions:      [name]                     — at least one of these actions must exist
 *   requireWritableNumeric: true                — at least one writable numeric spec field
 *   requireStatusNumeric:   true                — at least one numeric status field
 *   requireJobAction:       true                — at least one action returning `job`
 */
const TRAIT_CONTRACTS = Object.freeze({
  Describable: {},
  Container: {},
  Lifecycle: {},
  Focusable: {},
  Switchable: {
    fields: [['spec.on', ['bool']], ['status.on', ['bool']]],
    actions: ['toggle'],
  },
  Levelable: { actions: ['ramp_to'], requireWritableNumeric: true },
  Measurable: { requireStatusNumeric: true },
  Positionable: {
    fields: [['spec.x', ['quantity']], ['spec.y', ['quantity']]],
  },
  Visible: { fields: [['spec.visible', ['bool']]] },
  Verifiable: { actions: ['verify'] },
  Exportable: { actions: ['export'] },
  Importable: { actions: ['import'] },
  Runnable: { requireJobAction: true },
  Movable: { anyActions: ['move_to', 'home', 'jog'] },
  Stoppable: { actions: ['stop', 'estop'] },
  Configurable: { anyActions: ['apply_config', 'export_config'] },
  Calibratable: { actions: ['calibrate'] },
  Updatable: { actions: ['stage_update', 'apply_update', 'rollback_update'] },
  Streamable: { actions: ['open_stream'] },
})

/**
 * Conventional business-key URI variables (02 §2.1): ids are business keys
 * (Ref / serial / slug / issue number) even when the kind stores them out of
 * band via discovery. V7 accepts these without an explicit spec field.
 */
const CONVENTIONAL_URI_VARIABLES = new Set([
  'id', 'uid', 'uuid', 'name', 'ref', 'key', 'slug', 'serial', 'number',
  'index', 'channel', 'channelid', 'panelid', 'widgetid', 'owner', 'repo',
  'vendor', 'host', 'port', 'path', 'net', 'node', 'device', 'instance',
  'connectionid', 'sessionid', 'mount', 'tab', 'view',
])

let yamlParser
let yamlResolved = false
/** Anchors where a host installation may keep the `yaml` dependency. */
let yamlAnchors = []

// ── YAML parser resolution ──────────────────────────────────────────────────

function parserFrom(module) {
  if (module === undefined || module === null) return undefined
  if (typeof module.parse === 'function') return module
  if (module.default !== undefined && typeof module.default.parse === 'function') return module.default
  return undefined
}

/**
 * Let the host say where the optional `yaml` parser can be resolved. The core
 * package stays dependency-free: a host that ships `yaml` (or a bundler that
 * embeds it) passes either the parser module or `require` anchors to search.
 * Reconfiguring clears the cached resolution.
 */
export function configureYamlParsing(options = {}) {
  const next = options !== null && typeof options === 'object' ? options : {}
  yamlParser = 'parser' in next ? parserFrom(next.parser) : undefined
  if (Array.isArray(next.anchors)) yamlAnchors = next.anchors.filter(anchor => typeof anchor === 'string' && anchor.length > 0)
  else if ('anchors' in next) yamlAnchors = []
  // A host-supplied parser module is authoritative; anchors still search lazily.
  yamlResolved = yamlParser !== undefined
}

/**
 * Resolve the `yaml` package without declaring it as a dependency. Returns
 * `undefined` when no parser is available (never throws).
 */
export function loadYamlParser() {
  if (yamlResolved) return yamlParser
  yamlResolved = true
  yamlParser = resolveYamlParser()
  return yamlParser
}

function resolveYamlParser() {
  // 1. Plain resolution relative to this module (a local node_modules if any).
  try {
    const parser = parserFrom(createRequire(import.meta.url)('yaml'))
    if (parser !== undefined) return parser
  } catch {}

  // 2. Anchors supplied by the host: Node resolves `node_modules/yaml` from
  //    the anchor's real location, which is how host runtimes find their deps.
  for (const anchor of yamlAnchors) {
    try {
      const parser = parserFrom(createRequire(anchor)('yaml'))
      if (parser !== undefined) return parser
    } catch {}
  }
  return undefined
}

// ── parsing ────────────────────────────────────────────────────────────────

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const asObject = value => (isPlainObject(value) ? value : {})
const asArray = value => (Array.isArray(value) ? value : [])
const riskRankOf = risk => (typeof risk === 'string' && RISK_RANK[risk] !== undefined ? RISK_RANK[risk] : undefined)

function parseJsonManifest(text) {
  try {
    const manifest = JSON.parse(text)
    if (!isPlainObject(manifest)) return { ok: false, message: 'manifest JSON must be an object' }
    return { ok: true, manifest }
  } catch (error) {
    return { ok: false, message: String(error?.message ?? error) }
  }
}

/**
 * Parse a `pm.pack.yaml` document. YAML is tried first (with JSON as the
 * natural subset), then plain JSON when no YAML parser is installed.
 *
 * @returns {{ok:true, manifest:object, source:'yaml'|'json'}|{ok:false, code:string, message:string, hint?:string, details?:object}}
 */
export function parseManifest(text) {
  if (typeof text !== 'string') {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'manifest text must be a string' }
  }
  if (text.trim().length === 0) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'manifest text is empty' }
  }

  const parser = loadYamlParser()
  if (parser !== undefined) {
    try {
      const manifest = parser.parse(text)
      if (!isPlainObject(manifest)) {
        return { ok: false, code: 'INVALID_ARGUMENT', message: 'manifest must be a mapping (YAML object)', source: 'yaml' }
      }
      return { ok: true, manifest, source: 'yaml' }
    } catch (error) {
      const jsonAttempt = parseJsonManifest(text)
      if (jsonAttempt.ok) return { ok: true, manifest: jsonAttempt.manifest, source: 'json' }
      return {
        ok: false,
        code: 'INVALID_ARGUMENT',
        message: `manifest is not valid YAML or JSON: ${String(error?.message ?? error)}`,
        details: { yaml: String(error?.message ?? error), json: jsonAttempt.message },
      }
    }
  }

  // No YAML parser available: JSON is the only supported syntax.
  const jsonAttempt = parseJsonManifest(text)
  if (jsonAttempt.ok) return { ok: true, manifest: jsonAttempt.manifest, source: 'json' }
  return {
    ok: false,
    code: 'NOT_SUPPORTED',
    message: 'no YAML parser is available (install the "yaml" package or pass JSON); manifest was not parsed',
    hint: 'Provide a JSON manifest, or run inside a DSH installation that ships the yaml package.',
    details: { json: jsonAttempt.message },
  }
}

// ── V1: trait contracts ────────────────────────────────────────────────────

function validateTraitContracts(kinds, errors, warnings) {
  for (const [kindIndex, kind] of kinds.entries()) {
    const fields = asObject(kind.fields)
    const actions = asObject(kind.actions)
    for (const [traitIndex, rawTrait] of asArray(kind.traits).entries()) {
      const trait = String(rawTrait)
      const path = `kinds[${kindIndex}].traits[${traitIndex}]`
      // <pack>.<Trait> is a pack-private trait: its contract lives in that Pack.
      if (trait.includes('.')) continue
      if (!STANDARD_TRAITS.has(trait)) {
        warnings.push({
          rule: 'V1',
          path,
          message: `trait "${trait}" is not part of the standard v2.0 trait library; its contract cannot be verified`,
        })
        continue
      }
      const contract = TRAIT_CONTRACTS[trait]
      if (contract === undefined) continue

      for (const [fieldPath, allowedTypes] of asArray(contract.fields)) {
        const spec = fields[fieldPath]
        if (spec === undefined) {
          errors.push({
            rule: 'V1',
            path,
            message: `trait "${trait}" requires field "${fieldPath}", which the kind does not declare`,
          })
          continue
        }
        const type = asObject(spec).type
        if (Array.isArray(allowedTypes) && allowedTypes.length > 0 && !allowedTypes.includes(type)) {
          errors.push({
            rule: 'V1',
            path: `${path} -> fields["${fieldPath}"]`,
            message: `trait "${trait}" requires "${fieldPath}" of type ${allowedTypes.join('|')}, found "${String(type)}"`,
          })
        }
      }

      for (const action of asArray(contract.actions)) {
        if (!isPlainObject(actions[action])) {
          errors.push({
            rule: 'V1',
            path,
            message: `trait "${trait}" requires action "${action}", which the kind does not declare`,
          })
        }
      }

      if (Array.isArray(contract.anyActions) && contract.anyActions.length > 0
        && !contract.anyActions.some(action => isPlainObject(actions[action]))) {
        errors.push({
          rule: 'V1',
          path,
          message: `trait "${trait}" requires one of the actions ${contract.anyActions.join(', ')}`,
        })
      }

      if (contract.requireWritableNumeric === true) {
        const hasWritableNumeric = Object.entries(fields).some(([fieldPath, spec]) => (
          fieldPath.startsWith('spec.')
          && NUMERIC_FIELD_TYPES.has(asObject(spec).type)
          && ['rw', 'w', undefined].includes(asObject(spec).access)
        ))
        if (!hasWritableNumeric) {
          errors.push({
            rule: 'V1',
            path,
            message: `trait "${trait}" requires at least one writable numeric spec field`,
          })
        }
      }

      if (contract.requireStatusNumeric === true) {
        const hasStatusNumeric = Object.entries(fields).some(([fieldPath, spec]) => (
          fieldPath.startsWith('status.') && NUMERIC_FIELD_TYPES.has(asObject(spec).type)
        ))
        if (!hasStatusNumeric) {
          errors.push({
            rule: 'V1',
            path,
            message: `trait "${trait}" requires at least one numeric status field`,
          })
        }
      }

      if (contract.requireJobAction === true) {
        const hasJobAction = Object.values(actions).some(spec => asObject(spec).returns === 'job')
        if (!hasJobAction) {
          errors.push({
            rule: 'V1',
            path,
            message: `trait "${trait}" requires at least one action returning a job`,
          })
        }
      }
    }
  }
}

// ── risk helpers ───────────────────────────────────────────────────────────

function maxRiskRankOfField(field) {
  const spec = asObject(field)
  let rank = riskRankOf(spec.risk) ?? -1
  for (const branch of asArray(spec.riskBy)) {
    const branchRank = riskRankOf(asObject(branch).risk)
    if (branchRank !== undefined) rank = Math.max(rank, branchRank)
  }
  return rank
}

function kindMaxRiskRank(kind) {
  let rank = -1
  for (const field of Object.values(asObject(kind.fields))) rank = Math.max(rank, maxRiskRankOfField(field))
  for (const action of Object.values(asObject(kind.actions))) {
    const actionRank = riskRankOf(asObject(action).risk)
    if (actionRank !== undefined) rank = Math.max(rank, actionRank)
  }
  return rank
}

// ── V2: R3/R4 safety envelope ──────────────────────────────────────────────

function validateSafetyEnvelope(kinds, errors, warnings) {
  for (const [kindIndex, kind] of kinds.entries()) {
    if (kindMaxRiskRank(kind) < RISK_RANK.R3) continue
    const path = `kinds[${kindIndex}]`
    const traits = asArray(kind.traits).map(String)
    const safeState = kind.safeState
    if (!isPlainObject(safeState) || Object.keys(safeState).length === 0) {
      errors.push({
        rule: 'V2',
        path,
        message: 'kind declares a risk >= R3 field or action but no non-empty safeState',
      })
    }
    if (!traits.includes('Stoppable')) {
      errors.push({
        rule: 'V2',
        path,
        message: 'kind declares a risk >= R3 field or action but does not implement the Stoppable trait',
      })
    }
    if (!isPlainObject(kind.sim) || typeof kind.sim.provider !== 'string' || kind.sim.provider.length === 0) {
      errors.push({
        rule: 'V2',
        path,
        message: 'kind declares a risk >= R3 field or action but no sim.provider (dryRun needs a twin)',
      })
    }
    if (!isPlainObject(kind.watchdog)) {
      warnings.push({
        rule: 'V2',
        path,
        message: 'risk >= R3 kind should declare a watchdog {period, onTimeout}',
      })
    }
  }
}

// ── V3/V4: field units and async tolerances ───────────────────────────────

function validateFieldSpecs(kinds, errors, warnings) {
  for (const [kindIndex, kind] of kinds.entries()) {
    const fields = asObject(kind.fields)
    for (const [fieldPath, rawSpec] of Object.entries(fields)) {
      const spec = asObject(rawSpec)
      const path = `kinds[${kindIndex}].fields["${fieldPath}"]`

      // V3 — every quantity carries a unit (02 §2.4, hard rule §0.3.5).
      if (spec.type === 'quantity' && (typeof spec.unit !== 'string' || spec.unit.trim().length === 0)) {
        errors.push({ rule: 'V3', path, message: `quantity field "${fieldPath}" has no unit` })
      }

      // V4 — async writable numeric fields should declare a tolerance.
      if (kind.reconcile === 'async'
        && fieldPath.startsWith('spec.')
        && NUMERIC_FIELD_TYPES.has(spec.type)
        && ['rw', 'w'].includes(spec.access)
        && typeof spec.tolerance !== 'number') {
        warnings.push({
          rule: 'V4',
          path,
          message: `async writable field "${fieldPath}" should declare a numeric tolerance (or an explicit equality rule)`,
        })
      }
    }
  }
}

// ── V5: compensation declarations ──────────────────────────────────────────

function validateCompensation(kinds, errors) {
  for (const [kindIndex, kind] of kinds.entries()) {
    const actions = asObject(kind.actions)
    for (const [name, rawSpec] of Object.entries(actions)) {
      const spec = asObject(rawSpec)
      const path = `kinds[${kindIndex}].actions.${name}`
      const readOnly = spec.risk === 'R0' && READ_ONLY_ACTIONS.has(name)
      if (readOnly) continue
      if (spec.compensate === undefined) {
        errors.push({
          rule: 'V5',
          path,
          message: `side-effecting action "${name}" does not declare compensate (use "none" when it cannot be compensated)`,
        })
        continue
      }
      const valid = spec.compensate === 'none'
        || (isPlainObject(spec.compensate) && typeof spec.compensate.action === 'string' && spec.compensate.action.length > 0)
      if (!valid) {
        errors.push({
          rule: 'V5',
          path,
          message: `action "${name}" compensate must be "none" or {action, args}`,
        })
      }
    }
  }
}

// ── V6: intent plans ───────────────────────────────────────────────────────

/** Resolve a kind reference (`eda/component`, `component`, `pm://eda/...`) inside one Pack. */
function findKindRef(manifest, kinds, ref) {
  if (typeof ref !== 'string' || ref.trim().length === 0) return undefined
  let cleaned = ref.trim()
  if (cleaned.startsWith('pm://')) {
    const segments = cleaned.slice(5).split('/')
    const [pack, kindName] = segments
    if (pack === undefined || kindName === undefined || pack.length === 0 || kindName.length === 0) return undefined
    if (pack !== manifest.pack) return undefined // cross-Pack: cannot be verified statically
    cleaned = `${pack}/${kindName}`
  }
  const slash = cleaned.lastIndexOf('/')
  if (slash !== -1) {
    const pack = cleaned.slice(0, slash)
    if (pack !== manifest.pack) return undefined
    cleaned = cleaned.slice(slash + 1)
  }
  return kinds.find(kind => kind.kind === cleaned)
}

/**
 * Resolve the candidate kinds a plan step targets. `$param` references are
 * resolved through the intent params (`{type:'uri', kind}` or `{type:'uri', trait}`).
 */
function resolveStepCandidates(step, intent, manifest, kinds) {
  const uri = step.uri
  if (typeof uri !== 'string' || uri.length === 0) return undefined
  const paramMatch = /^\$([A-Za-z0-9_]+)/.exec(uri)
  if (paramMatch !== null) {
    const param = asObject(asObject(intent.params)[paramMatch[1]])
    if (typeof param.kind === 'string') {
      const kind = findKindRef(manifest, kinds, param.kind)
      return kind === undefined ? undefined : [kind]
    }
    if (typeof param.trait === 'string') {
      const matched = kinds.filter(kind => asArray(kind.traits).map(String).includes(param.trait))
      return matched.length === 0 ? undefined : matched
    }
    return undefined
  }
  const kind = findKindRef(manifest, kinds, uri)
  return kind === undefined ? undefined : [kind]
}

function validateIntentPlans(manifest, kinds, errors) {
  for (const [intentIndex, rawIntent] of asArray(manifest.intents).entries()) {
    if (!isPlainObject(rawIntent)) continue
    const intent = rawIntent
    const plan = asArray(intent.plan)
    if (plan.length === 0) {
      errors.push({ rule: 'V6', path: `intents[${intentIndex}].plan`, message: 'intent plan must contain at least one step' })
      continue
    }
    for (const [stepIndex, rawStep] of plan.entries()) {
      const path = `intents[${intentIndex}].plan[${stepIndex}]`
      if (!isPlainObject(rawStep)) {
        errors.push({ rule: 'V6', path, message: 'plan step must be an object' })
        continue
      }
      const step = rawStep

      // Composite step: delegate to another intent (local or cross-Pack).
      if (step.intent !== undefined) {
        if (typeof step.intent !== 'string' || step.intent.trim().length === 0) {
          errors.push({ rule: 'V6', path, message: 'intent step requires a non-empty intent id' })
        }
        continue
      }

      if (typeof step.verb !== 'string' || step.verb.length === 0) {
        errors.push({ rule: 'V6', path, message: 'plan step must declare a standard verb or reference an intent' })
        continue
      }
      if (!STANDARD_VERBS.has(step.verb)) {
        errors.push({ rule: 'V6', path, message: `"${step.verb}" is not a standard PM verb` })
        continue
      }

      const candidates = resolveStepCandidates(step, intent, manifest, kinds)

      if (step.verb === 'invoke') {
        if (typeof step.action !== 'string' || step.action.length === 0) {
          errors.push({ rule: 'V6', path, message: 'invoke step requires an action name' })
        } else if (candidates !== undefined && !candidates.some(kind => isPlainObject(asObject(kind.actions)[step.action]))) {
          errors.push({
            rule: 'V6',
            path,
            message: `action "${step.action}" is not declared on ${candidates.map(kind => kind.kind).join('/')}`,
          })
        }
      }

      if (step.verb === 'update') {
        const patch = asObject(step.spec)
        if (candidates !== undefined) {
          for (const key of Object.keys(patch)) {
            const fieldPath = key.includes('.') ? key : `spec.${key}`
            const declared = candidates.some(kind => asObject(kind.fields)[fieldPath] !== undefined)
            if (!declared) {
              errors.push({
                rule: 'V6',
                path,
                message: `update step references undeclared field "${fieldPath}" on ${candidates.map(kind => kind.kind).join('/')}`,
              })
            }
          }
        }
      }

      if (step.verb === 'create') {
        if (findKindRef(manifest, kinds, step.kind) === undefined) {
          errors.push({
            rule: 'V6',
            path,
            message: `create step references unknown kind "${String(step.kind)}"`,
          })
        }
      }
    }
  }
}

// ── V7: URI template variables ─────────────────────────────────────────────

function uriTemplateVariables(uri) {
  if (typeof uri !== 'string') return []
  return [...uri.matchAll(/\{([^{}]+)\}/g)].map(match => match[1].trim()).filter(variable => variable.length > 0)
}

/** True when `variable` is derivable from spec fields, config or discovery info. */
function isDerivableUriVariable(variable, kind, manifest) {
  if (CONVENTIONAL_URI_VARIABLES.has(variable.toLowerCase())) return true
  const fields = asObject(kind.fields)
  if (Object.keys(fields).some(fieldPath => fieldPath.split('.').pop() === variable)) return true
  const config = asObject(manifest.config)
  if (Object.keys(config).some(key => key === variable)) return true
  const discovery = asObject(kind.discovery)
  if (typeof discovery.fingerprint === 'string'
    && uriTemplateVariables(discovery.fingerprint).includes(variable)) return true
  return false
}

function validateUriTemplates(manifest, kinds, errors) {
  for (const [kindIndex, kind] of kinds.entries()) {
    for (const variable of uriTemplateVariables(kind.uri)) {
      if (isDerivableUriVariable(variable, kind, manifest)) continue
      errors.push({
        rule: 'V7',
        path: `kinds[${kindIndex}].uri`,
        message: `URI template variable "{${variable}}" is not derivable from spec fields or discovery information`,
      })
    }
  }
}

// ── V8: ownership ──────────────────────────────────────────────────────────

function validateBelongsTo(kinds, errors) {
  for (const [kindIndex, kind] of kinds.entries()) {
    if (kind.root === true) continue
    const relations = asArray(kind.relations)
    const hasBelongsTo = relations.some(relation => (
      isPlainObject(relation)
      && relation.role === 'belongs_to'
      && typeof relation.to === 'string'
      && relation.to.trim().length > 0
    ))
    if (!hasBelongsTo) {
      errors.push({
        rule: 'V8',
        path: `kinds[${kindIndex}]`,
        message: 'non-root kind must declare a belongs_to relation (or set root: true)',
      })
    }
  }
}

// ── report assembly ────────────────────────────────────────────────────────

function emptySummary() {
  return { pack: null, version: null, kinds: 0, actions: 0, intents: 0, maxRisk: 'R0', kindNames: [] }
}

function summarize(manifest) {
  if (!isPlainObject(manifest)) return emptySummary()
  const kinds = asArray(manifest.kinds).filter(isPlainObject)
  const intents = asArray(manifest.intents).filter(isPlainObject)
  let actionCount = 0
  let maxRank = -1
  for (const kind of kinds) {
    actionCount += Object.keys(asObject(kind.actions)).length
    maxRank = Math.max(maxRank, kindMaxRiskRank(kind))
  }
  return {
    pack: typeof manifest.pack === 'string' ? manifest.pack : null,
    version: typeof manifest.version === 'string' ? manifest.version : null,
    kinds: kinds.length,
    actions: actionCount,
    intents: intents.length,
    maxRisk: maxRank >= 0 ? `R${maxRank}` : 'R0',
    kindNames: kinds.map(kind => kind.kind).filter(name => typeof name === 'string'),
  }
}

function buildReport(manifest, errors, warnings) {
  return { ok: errors.length === 0, errors, warnings, summary: summarize(manifest) }
}

// ── structural preconditions (schema level, not part of V1–V8) ─────────────

function validateStructure(manifest, errors) {
  if (typeof manifest.pm !== 'string' || !SPEC_VERSION_PATTERN.test(manifest.pm)) {
    errors.push({ rule: 'STRUCT', path: 'pm', message: 'pm must declare a v2.x specification version (e.g. "2.0")' })
  }
  if (typeof manifest.pack !== 'string' || !PACK_NAME_PATTERN.test(manifest.pack)) {
    errors.push({ rule: 'STRUCT', path: 'pack', message: 'pack must be a lowercase pack namespace' })
  }
  if (typeof manifest.version !== 'string' || !SEMVER_PATTERN.test(manifest.version)) {
    errors.push({ rule: 'STRUCT', path: 'version', message: 'version must be semver (e.g. "1.0.0")' })
  }
  if (typeof manifest.title !== 'string' || manifest.title.trim().length === 0) {
    errors.push({ rule: 'STRUCT', path: 'title', message: 'title is required' })
  }
  if (typeof manifest.owner !== 'string' || manifest.owner.trim().length === 0) {
    errors.push({ rule: 'STRUCT', path: 'owner', message: 'owner is required' })
  }
  if (manifest.kinds !== undefined && !Array.isArray(manifest.kinds)) {
    errors.push({ rule: 'STRUCT', path: 'kinds', message: 'kinds must be an array' })
  }
  if (manifest.intents !== undefined && !Array.isArray(manifest.intents)) {
    errors.push({ rule: 'STRUCT', path: 'intents', message: 'intents must be an array' })
  }
  for (const [kindIndex, kind] of asArray(manifest.kinds).entries()) {
    if (!isPlainObject(kind)) {
      errors.push({ rule: 'STRUCT', path: `kinds[${kindIndex}]`, message: 'kind entry must be an object' })
      continue
    }
    if (typeof kind.kind !== 'string' || kind.kind.length === 0) {
      errors.push({ rule: 'STRUCT', path: `kinds[${kindIndex}].kind`, message: 'kind name is required' })
    }
    if (typeof kind.uri !== 'string' || !kind.uri.startsWith('pm://')) {
      errors.push({ rule: 'STRUCT', path: `kinds[${kindIndex}].uri`, message: 'kind uri must start with "pm://"' })
    }
    if (!['direct', 'async', 'observe'].includes(kind.reconcile)) {
      errors.push({ rule: 'STRUCT', path: `kinds[${kindIndex}].reconcile`, message: 'reconcile must be direct, async or observe' })
    }
    if (kind.fields !== undefined && !isPlainObject(kind.fields)) {
      errors.push({ rule: 'STRUCT', path: `kinds[${kindIndex}].fields`, message: 'fields must be a mapping' })
    }
  }
}

// ── public validation ──────────────────────────────────────────────────────

/**
 * Validate one parsed manifest object against V1–V8 plus schema-level
 * preconditions. Never throws: validator failures are reported as errors.
 *
 * @returns {{ok:boolean, errors:{rule:string,path:string,message:string}[], warnings:{rule:string,path:string,message:string}[], summary:{pack:string|null,version:string|null,kinds:number,actions:number,intents:number,maxRisk:string,kindNames:string[]}}}
 */
export function validateManifest(manifest) {
  const errors = []
  const warnings = []
  try {
    if (!isPlainObject(manifest)) {
      errors.push({ rule: 'STRUCT', path: '', message: 'manifest must be a mapping (YAML/JSON object)' })
      return buildReport(undefined, errors, warnings)
    }
    validateStructure(manifest, errors)
    const kinds = asArray(manifest.kinds).filter(isPlainObject)
    validateTraitContracts(kinds, errors, warnings)
    validateSafetyEnvelope(kinds, errors, warnings)
    validateFieldSpecs(kinds, errors, warnings)
    validateCompensation(kinds, errors)
    validateIntentPlans(manifest, kinds, errors)
    validateUriTemplates(manifest, kinds, errors)
    validateBelongsTo(kinds, errors)
    return buildReport(manifest, errors, warnings)
  } catch (error) {
    errors.push({ rule: 'INTERNAL', path: '', message: `manifest validator failed: ${String(error?.message ?? error)}` })
    return buildReport(manifest, errors, warnings)
  }
}

/**
 * Parse and validate manifest text in one call. Parse failures are reported as
 * a `PARSE` error (with the parser's code, e.g. `NOT_SUPPORTED`), so this
 * convenience never throws either.
 */
export function validateText(text) {
  const parsed = parseManifest(text)
  if (parsed.ok) {
    const report = validateManifest(parsed.manifest)
    return { ...report, source: parsed.source }
  }
  const report = {
    ok: false,
    errors: [{ rule: 'PARSE', path: '', message: parsed.message ?? 'manifest could not be parsed' }],
    warnings: [],
    summary: emptySummary(),
    source: parsed.source,
  }
  if (typeof parsed.code === 'string') report.code = parsed.code
  if (typeof parsed.hint === 'string') report.hint = parsed.hint
  if (parsed.details !== undefined) report.details = parsed.details
  return report
}
