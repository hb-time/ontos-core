/**
 * Ontos core primitives for the DSH PM projection.
 *
 * Plain JavaScript only: the bundle is installed by `link:`, so bare imports
 * from the DSH installation cannot be resolved from the workspace copy.
 * Everything here is driven through the `ctx` services passed to `apply()`.
 */

/** RFC 2119-ish result codes from Ontos v2.0 (03 §3.6). */
export const RESULT_CODES = Object.freeze([
  'OK', 'ACCEPTED', 'NOT_FOUND_OK',
  'INVALID_ARGUMENT', 'OUT_OF_RANGE', 'NOT_FOUND', 'NOT_SUPPORTED',
  'CONFLICT', 'PRECONDITION_FAILED', 'LEASE_HELD', 'PREEMPTED',
  'INTERLOCKED', 'SAFETY_TRIPPED', 'APPROVAL_REQUIRED',
  'PERMISSION_DENIED', 'UNAUTHENTICATED', 'BUDGET_EXCEEDED',
  'RATE_LIMITED', 'UNAVAILABLE', 'DEADLINE_EXCEEDED', 'CANCELLED',
  'DEVICE_FAULT', 'PARTIAL', 'RESYNC_REQUIRED', 'INTERNAL',
])

const RETRYABLE = new Set(['CONFLICT', 'LEASE_HELD', 'APPROVAL_REQUIRED', 'RATE_LIMITED', 'UNAVAILABLE', 'DEADLINE_EXCEEDED', 'RESYNC_REQUIRED', 'INTERNAL'])

let hlcLastMs = 0
let hlcCounter = 0

/** Hybrid logical clock stamp: `<epoch_ms>.<counter>@<node>` (04 §4.5). */
export function hlc(node = 'dsh') {
  const now = Date.now()
  if (now === hlcLastMs) hlcCounter += 1
  else { hlcLastMs = now; hlcCounter = 0 }
  return `${now}.${hlcCounter}@${node}`
}

/** Build a Ontos Result envelope without throwing. */
export function result(code, extras = {}) {
  const known = RESULT_CODES.includes(code)
  const ok = ['OK', 'ACCEPTED', 'NOT_FOUND_OK'].includes(code)
  const clean = Object.fromEntries(Object.entries(extras).filter(([, value]) => value !== undefined))
  return {
    ok,
    code: known ? code : 'INTERNAL',
    ...(ok ? {} : { retryable: RETRYABLE.has(code) }),
    ...clean,
  }
}

export function ok(data, extras = {}) {
  return result('OK', { data, ...extras })
}

export function fail(code, message, extras = {}) {
  return result(code, { message, ...extras })
}

/** Parse a canonical PM URI: `pm://<pack>/<kind>/<id>[#subpath][?view=...]`. */
export function parseUri(uri) {
  if (typeof uri !== 'string' || !uri.startsWith('pm://')) return undefined
  const withoutScheme = uri.slice(5)
  const [beforeFragment, fragment] = withoutScheme.split('#', 2)
  const [pathPart, queryPart] = beforeFragment.split('?', 2)
  const segments = pathPart.split('/')
  if (segments.length < 3) return undefined
  const [pack, ...rest] = segments
  const id = rest.pop()
  const kind = rest.join('/')
  if (!pack || !kind || !id) return undefined
  let view
  if (queryPart !== undefined) {
    for (const pair of queryPart.split('&')) {
      const [key, value] = pair.split('=', 2)
      if (key === 'view') view = value
    }
  }
  return {
    pack,
    kind,
    id: decodeURIComponent(id),
    uri: `pm://${pack}/${kind}/${encodeURIComponent(decodeURIComponent(id))}`,
    ...fragment === undefined ? {} : { subpath: fragment },
    ...view === undefined ? {} : { view },
  }
}

/** Encode an arbitrary identifier into the `id` segment of a PM URI. */
export function encodeId(id) {
  return encodeURIComponent(String(id))
}

/** Build a full URI from parts. */
export function makeUri(kind, id, pack = 'dsh') {
  return `pm://${pack}/${kind}/${encodeId(id)}`
}

/** Matter meta assembled from a provider's live observation. */
export function meta(provider, extras = {}) {
  const now = hlc()
  return {
    version: 1,
    generation: 0,
    observedGeneration: 0,
    lifecycle: 'ready',
    quality: 'good',
    createdAt: now,
    updatedAt: now,
    source: provider,
    binding: 'real',
    ...extras,
  }
}

/** Build a Matter object snapshot. */
export function matter({ uri, kind, id, label, traits = [], tags = [], spec = {}, status = {}, meta: m, relations = [] }) {
  return { uri, kind, id, label, tags, traits, spec, status, meta: m, ...relations.length ? { relations } : {} }
}

/** Brief projection of a Matter object (02 §2.2.2). */
export function brief(m) {
  return {
    uri: m.uri,
    kind: m.kind,
    id: m.id,
    label: m.label,
    traits: m.traits,
    lifecycle: m.meta.lifecycle,
    quality: m.meta.quality,
  }
}

/** Read a meaningful text payload out of a DSH tool result. */
export function contentText(content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block && (block.type === 'text' || typeof block.text === 'string'))
    .map(block => typeof block.text === 'string' ? block.text : JSON.stringify(block))
    .join('\n')
}

/** Map a DSH tool failure into a PM result code. */
export function mapToolError(error) {
  const code = error?.code ?? error?.info?.code
  switch (code) {
    case 'UNKNOWN_TOOL': return 'NOT_SUPPORTED'
    case 'PERMISSION_DENIED': return 'PERMISSION_DENIED'
    case 'APPROVAL_REQUIRED': return 'APPROVAL_REQUIRED'
    case 'TOOL_CONTEXT_UNAVAILABLE': return 'PRECONDITION_FAILED'
    case 'ABORTED':
    case 'ABORTED_BEFORE_DISPATCH': return 'CANCELLED'
    case 'DEADLINE_EXCEEDED': return 'DEADLINE_EXCEEDED'
    default: {
      const message = String(error?.message ?? error ?? '')
      if (/not found|unknown|no such/i.test(message)) return 'NOT_FOUND'
      if (/permission|denied|forbidden/i.test(message)) return 'PERMISSION_DENIED'
      if (/argument|invalid/i.test(message)) return 'INVALID_ARGUMENT'
      if (/abort|cancel/i.test(message)) return 'CANCELLED'
      return 'INTERNAL'
    }
  }
}

/** Guard wrapper: convert thrown provider errors into envelope results. */
export async function attempt(fn) {
  try {
    return await fn()
  } catch (error) {
    return fail('INTERNAL', String(error?.message ?? error), { hint: 'Check the object with describe before retrying.' })
  }
}

/**
 * Drop `undefined` fields recursively. Tool outputs must be lossless JSON;
 * live DSH views naturally contain absent optional fields.
 */
export function stripUndefined(value) {
  if (Array.isArray(value)) return value.map(stripUndefined)
  if (value === null || typeof value !== 'object') return value
  if (value instanceof Date) return value.toISOString()
  if (value instanceof Error) return { name: value.name, message: value.message }
  if ('toJSON' in value && typeof value.toJSON === 'function') return stripUndefined(value.toJSON())
  const out = {}
  for (const [key, item] of Object.entries(value)) {
    const clean = stripUndefined(item)
    if (clean !== undefined) out[key] = clean
  }
  return out
}
