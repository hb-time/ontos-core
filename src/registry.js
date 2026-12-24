/**
 * Ontos Pack distribution registry (07 §7.7).
 *
 * A local registry document records every distributed Pack with the sha256 of
 * its exact manifest text and, when it was signed, an Ed25519 signature over
 * the same bytes plus the signer's SPKI public key. The document is plain JSON:
 *
 *   {
 *     "version": 1,
 *     "updatedAt": "2026-01-01T00:00:00.000Z",
 *     "packs": [{
 *       "pack": "bench",
 *       "version": "1.3.0",
 *       "path": "/abs/or/relative/pm.pack.yaml",
 *       "manifestSha256": "<64 hex chars>",
 *       "publicKey": "-----BEGIN PUBLIC KEY-----...",
 *       "signature": "<base64 Ed25519 signature>",
 *       "algorithm": "ed25519",
 *       "signedAt": "2026-01-01T00:00:00.000Z"
 *     }]
 *   }
 *
 * Everything is offline and dependency-free: `node:crypto`, `node:fs` and
 * `node:path` plus the manifest parser/validator from `./pack.js`.
 */

import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'

import { parseManifest, validateManifest } from './pack.js'

/** Registry document schema version. */
export const REGISTRY_VERSION = 1
/** The only signature algorithm this module produces or accepts. */
export const SIGNATURE_ALGORITHM = 'ed25519'

const REGISTRY_PACK_PATTERN = /^[a-z][a-z0-9-]*$/

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const isNonEmptyString = value => typeof value === 'string' && value.trim().length > 0

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function toIso(value) {
  if (value === undefined || value === null) return new Date().toISOString()
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? new Date().toISOString() : value.toISOString()
  if (typeof value === 'number') {
    const date = new Date(value)
    return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString()
  }
  if (typeof value === 'string') {
    const date = new Date(value)
    return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString()
  }
  return new Date().toISOString()
}

function emptyDocument(stamp) {
  return { version: REGISTRY_VERSION, updatedAt: stamp(), packs: [] }
}

function copyEntry(entry) {
  return entry === undefined ? undefined : { ...entry }
}

function copyDocument(document) {
  return {
    version: document.version,
    updatedAt: document.updatedAt,
    packs: document.packs.map(entry => ({ ...entry })),
  }
}

/**
 * Normalise one persisted entry. Returns `undefined` when the entry is not a
 * usable registry record (missing pack name / path / digest).
 */
function normalizeEntry(raw) {
  if (!isPlainObject(raw) || !isNonEmptyString(raw.pack)) return undefined
  if (!isNonEmptyString(raw.path)) return undefined
  const entry = {
    pack: raw.pack,
    version: typeof raw.version === 'string' ? raw.version : String(raw.version ?? ''),
    path: raw.path,
    manifestSha256: typeof raw.manifestSha256 === 'string' ? raw.manifestSha256.toLowerCase() : '',
  }
  if (isNonEmptyString(raw.publicKey)) entry.publicKey = raw.publicKey.trim()
  if (isNonEmptyString(raw.signature)) entry.signature = raw.signature.trim()
  if (isNonEmptyString(raw.algorithm)) entry.algorithm = raw.algorithm
  if (isNonEmptyString(raw.signedAt)) entry.signedAt = raw.signedAt
  return entry
}

/**
 * Validate and normalise a registry document.
 *
 * @returns {{ok:true, registry:{version:number, updatedAt:string, packs:object[]}}|{ok:false, code:string, message:string, details?:object}}
 */
export function normalizeRegistryDocument(raw, { now } = {}) {
  if (!isPlainObject(raw)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'registry document must be a JSON object' }
  }
  if (raw.version !== undefined && raw.version !== REGISTRY_VERSION) {
    return {
      ok: false,
      code: 'PRECONDITION_FAILED',
      message: `unsupported registry document version "${String(raw.version)}"; expected ${REGISTRY_VERSION}`,
      details: { version: raw.version, expected: REGISTRY_VERSION },
    }
  }
  if (!Array.isArray(raw.packs)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'registry document "packs" must be an array' }
  }
  const packs = []
  const skipped = []
  for (const [index, candidate] of raw.packs.entries()) {
    const entry = normalizeEntry(candidate)
    if (entry === undefined) {
      skipped.push({ index, reason: 'invalid entry', entry: candidate })
      continue
    }
    packs.push(entry)
  }
  return {
    ok: true,
    registry: {
      version: REGISTRY_VERSION,
      updatedAt: isNonEmptyString(raw.updatedAt) ? toIso(raw.updatedAt) : toIso(now?.()),
      packs,
    },
    ...skipped.length === 0 ? {} : { warnings: [`ignored ${skipped.length} invalid registry entr${skipped.length === 1 ? 'y' : 'ies'}`], skipped },
  }
}

// ── signing / verification ──────────────────────────────────────────────────

/**
 * Sign the exact manifest text with an Ed25519 private key.
 *
 * @param {string} manifestText
 * @param {string} privateKeyPem PKCS#8 PEM (or any PEM `crypto.createPrivateKey` accepts)
 * @returns {{algorithm:'ed25519', manifestSha256:string, publicKey:string, signature:string, signedAt:string}}
 */
export function signManifest(manifestText, privateKeyPem) {
  if (typeof manifestText !== 'string') throw new TypeError('signManifest requires the manifest text as a string')
  if (!isNonEmptyString(privateKeyPem)) throw new TypeError('signManifest requires an Ed25519 private key PEM')

  let privateKey
  try {
    privateKey = createPrivateKey(privateKeyPem)
  } catch (error) {
    throw new TypeError(`invalid private key PEM: ${String(error?.message ?? error)}`)
  }
  if (privateKey.asymmetricKeyType !== 'ed25519') {
    throw new TypeError(`unsupported private key type "${String(privateKey.asymmetricKeyType)}"; Ed25519 is required`)
  }

  const payload = Buffer.from(manifestText, 'utf8')
  const signature = sign(null, payload, privateKey).toString('base64')
  // Derive the public key from the private key; export it as SPKI PEM.
  const publicKey = String(createPublicKey(privateKey).export({ type: 'spki', format: 'pem' })).trim()

  return {
    algorithm: SIGNATURE_ALGORITHM,
    manifestSha256: sha256Hex(manifestText),
    publicKey,
    signature,
    signedAt: new Date().toISOString(),
  }
}

/**
 * Verify a manifest against one registry entry.
 *
 * Order matters: the digest is checked first (integrity), then the signature.
 * `UNSIGNED` and `NO_KEY` are successful, integrity-only outcomes: the bytes
 * match the registered digest but there is no signature to authenticate.
 *
 * @param {string} manifestText exact manifest file text
 * @param {object} entry registered PackEntry
 * @param {{publicKeyPem?: string}} [options]
 * @returns {{ok:boolean, code:'OK'|'DIGEST_MISMATCH'|'SIGNATURE_INVALID'|'UNSIGNED'|'NO_KEY'|'INVALID_ARGUMENT', verified:boolean, reason?:string, warnings:string[], expected?:string, actual?:string, manifestSha256?:string, algorithm?:string, signedAt?:string}}
 */
export function verifyManifest(manifestText, entry, options = {}) {
  const warnings = []
  if (typeof manifestText !== 'string') {
    return { ok: false, code: 'INVALID_ARGUMENT', verified: false, warnings, reason: 'verifyManifest requires the manifest text as a string' }
  }
  if (!isPlainObject(entry)) {
    return { ok: false, code: 'INVALID_ARGUMENT', verified: false, warnings, reason: 'verifyManifest requires the registered PackEntry object' }
  }

  const actual = sha256Hex(manifestText)
  const expected = typeof entry.manifestSha256 === 'string' ? entry.manifestSha256.toLowerCase() : undefined
  if (!isNonEmptyString(expected)) {
    return {
      ok: false, code: 'DIGEST_MISMATCH', verified: false, warnings,
      reason: 'registry entry has no manifestSha256 digest', actual,
    }
  }
  if (expected !== actual) {
    return {
      ok: false, code: 'DIGEST_MISMATCH', verified: false, warnings,
      reason: `manifest sha256 ${actual} does not match the registered digest ${expected}`,
      expected, actual,
    }
  }

  const signature = isNonEmptyString(entry.signature) ? entry.signature.trim() : undefined
  if (signature === undefined) {
    return {
      ok: true, code: 'UNSIGNED', verified: false, warnings: ['unsigned'],
      reason: 'registry entry is unsigned; only the sha256 digest was checked',
      manifestSha256: actual,
    }
  }

  const algorithm = isNonEmptyString(entry.algorithm) ? entry.algorithm.toLowerCase() : SIGNATURE_ALGORITHM
  if (algorithm !== SIGNATURE_ALGORITHM) {
    return {
      ok: false, code: 'SIGNATURE_INVALID', verified: false, warnings,
      reason: `unsupported signature algorithm "${String(entry.algorithm)}"; only ${SIGNATURE_ALGORITHM} is accepted`,
    }
  }

  const publicKeyPem = isNonEmptyString(options?.publicKeyPem)
    ? options.publicKeyPem
    : isNonEmptyString(entry.publicKey) ? entry.publicKey : undefined
  if (publicKeyPem === undefined) {
    return {
      ok: true, code: 'NO_KEY', verified: false, warnings: ['no_key'],
      reason: 'registry entry is signed but no public key was provided; only the sha256 digest was checked',
      manifestSha256: actual,
    }
  }

  let valid = false
  try {
    const publicKey = createPublicKey(publicKeyPem)
    valid = verify(null, Buffer.from(manifestText, 'utf8'), publicKey, Buffer.from(signature, 'base64')) === true
  } catch (error) {
    return {
      ok: false, code: 'SIGNATURE_INVALID', verified: false, warnings,
      reason: `Ed25519 signature could not be verified: ${String(error?.message ?? error)}`,
    }
  }
  if (!valid) {
    return {
      ok: false, code: 'SIGNATURE_INVALID', verified: false, warnings,
      reason: 'Ed25519 signature does not match the manifest text and public key',
    }
  }

  return {
    ok: true, code: 'OK', verified: true, warnings,
    reason: 'manifest digest matches and the Ed25519 signature is valid',
    manifestSha256: actual,
    algorithm: SIGNATURE_ALGORITHM,
    ...entry.signedAt === undefined ? {} : { signedAt: entry.signedAt },
  }
}

/**
 * Convenience: verify `<dir>/pm.pack.yaml` against a registry entry.
 *
 * @param {string} dir Pack directory containing the manifest
 * @param {object} entry registered PackEntry
 * @param {{publicKeyPem?: string}} [options]
 */
export function verifyPackDir(dir, entry, options = {}) {
  const warnings = []
  if (!isNonEmptyString(dir)) {
    return { ok: false, code: 'INVALID_ARGUMENT', verified: false, warnings, reason: 'verifyPackDir requires a Pack directory path' }
  }
  const manifestPath = resolve(String(dir), 'pm.pack.yaml')
  let text
  try {
    text = readFileSync(manifestPath, 'utf8')
  } catch (error) {
    return {
      ok: false, code: 'NOT_FOUND', verified: false, warnings,
      reason: `manifest "${manifestPath}" could not be read: ${String(error?.message ?? error)}`,
      path: manifestPath,
    }
  }
  return { ...verifyManifest(text, entry, options), path: manifestPath }
}

// ── registry controller ─────────────────────────────────────────────────────

/**
 * Create a registry controller bound to one registry document file.
 *
 * @param {{file?:string, now?:()=>Date|string|number}} [options] `now` is injectable for deterministic `updatedAt`/`signedAt` timestamps.
 */
export function createRegistry({ file, now } = {}) {
  const registryFile = isNonEmptyString(file) ? resolve(file) : undefined
  const clock = () => toIso(typeof now === 'function' ? now() : now)

  let document = emptyDocument(clock)
  let loaded = false
  let dirty = false
  let lastRefresh

  const baseDir = () => registryFile === undefined ? process.cwd() : dirname(registryFile)

  const resolveEntryPath = pathOrEntry => {
    const raw = isPlainObject(pathOrEntry) ? pathOrEntry.path : pathOrEntry
    if (typeof raw !== 'string' || raw.trim().length === 0) return undefined
    return isAbsolute(raw) ? resolve(raw) : resolve(baseDir(), raw)
  }

  const ensureLoaded = () => {
    if (!loaded) load()
  }

  const touch = () => {
    document.updatedAt = clock()
    dirty = true
  }

  function load() {
    loaded = true
    if (registryFile === undefined) {
      document = emptyDocument(clock)
      dirty = false
      return { ok: true, file: undefined, exists: false, registry: copyDocument(document), packs: 0, warnings: ['registry has no file path; changes are memory-only'] }
    }
    let text
    try {
      text = readFileSync(registryFile, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') {
        document = emptyDocument(clock)
        dirty = false
        return { ok: true, file: registryFile, exists: false, registry: copyDocument(document), packs: 0 }
      }
      return { ok: false, code: 'NOT_FOUND', message: `registry "${registryFile}" could not be read: ${String(error?.message ?? error)}`, file: registryFile, registry: copyDocument(document) }
    }
    let raw
    try {
      raw = JSON.parse(text)
    } catch (error) {
      return {
        ok: false, code: 'INVALID_ARGUMENT',
        message: `registry "${registryFile}" is not valid JSON: ${String(error?.message ?? error)}`,
        file: registryFile, registry: copyDocument(document),
      }
    }
    const normalized = normalizeRegistryDocument(raw, { now: clock })
    if (normalized.ok !== true) {
      return { ...normalized, file: registryFile, registry: copyDocument(document) }
    }
    document = normalized.registry
    dirty = false
    return {
      ok: true, file: registryFile, exists: true,
      registry: copyDocument(document), packs: document.packs.length,
      ...normalized.warnings === undefined ? {} : { warnings: normalized.warnings },
    }
  }

  function save() {
    ensureLoaded()
    if (registryFile === undefined) {
      return { ok: false, code: 'PRECONDITION_FAILED', message: 'registry has no file path; pass {file} to createRegistry' }
    }
    try {
      mkdirSync(dirname(registryFile), { recursive: true })
      writeFileSync(registryFile, `${JSON.stringify(document, null, 2)}\n`, 'utf8')
    } catch (error) {
      return { ok: false, code: 'INTERNAL', message: `registry "${registryFile}" could not be written: ${String(error?.message ?? error)}` }
    }
    dirty = false
    return { ok: true, file: registryFile, packs: document.packs.length, registry: copyDocument(document) }
  }

  function entries() {
    ensureLoaded()
    return document.packs.map(entry => ({ ...entry }))
  }

  function get(pack) {
    ensureLoaded()
    if (typeof pack !== 'string' && typeof pack !== 'number') return undefined
    const wanted = String(pack)
    return copyEntry(document.packs.find(entry => entry.pack === wanted))
  }

  /**
   * Register (or overwrite) one Pack manifest.
   *
   * @param {{manifestPath:string, privateKeyPem?:string, pathBase?:string, overwrite?:boolean}} input
   */
  function register(input = {}) {
    ensureLoaded()
    if (!isPlainObject(input)) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'register requires an options object with {manifestPath}' }
    }
    const { manifestPath, privateKeyPem, pathBase, overwrite } = input
    if (!isNonEmptyString(manifestPath)) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'register requires {manifestPath} (string) pointing at a pm.pack.yaml manifest' }
    }
    if (privateKeyPem !== undefined && privateKeyPem !== null && typeof privateKeyPem !== 'string') {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'register {privateKeyPem} must be a PEM string when provided' }
    }

    const base = isNonEmptyString(pathBase) ? resolve(String(pathBase)) : baseDir()
    const absolutePath = isAbsolute(manifestPath) ? resolve(manifestPath) : resolve(base, manifestPath)

    let text
    try {
      text = readFileSync(absolutePath, 'utf8')
    } catch (error) {
      return {
        ok: false, code: 'NOT_FOUND',
        message: `manifest "${absolutePath}" could not be read: ${String(error?.message ?? error)}`,
        details: { path: absolutePath },
      }
    }

    const parsed = parseManifest(text)
    if (parsed.ok !== true) {
      return {
        ok: false, code: 'INVALID_ARGUMENT',
        message: `manifest "${absolutePath}" could not be parsed: ${String(parsed.message ?? 'unknown parse error')}`,
        details: { path: absolutePath, parse: { code: parsed.code, message: parsed.message } },
      }
    }
    const report = validateManifest(parsed.manifest)
    if (report.ok !== true) {
      return {
        ok: false, code: 'INVALID_ARGUMENT',
        message: `manifest "${absolutePath}" failed V1–V8 validation (${report.errors.length} error${report.errors.length === 1 ? '' : 's'})`,
        details: { path: absolutePath, summary: report.summary, errors: report.errors, warnings: report.warnings },
      }
    }

    const manifest = parsed.manifest
    const pack = isNonEmptyString(manifest.pack) ? manifest.pack : undefined
    const version = typeof manifest.version === 'string' ? manifest.version : undefined
    if (pack === undefined || version === undefined) {
      return {
        ok: false, code: 'INVALID_ARGUMENT',
        message: `manifest "${absolutePath}" does not declare a pack name and version`,
        details: { path: absolutePath, summary: report.summary },
      }
    }
    if (!REGISTRY_PACK_PATTERN.test(pack)) {
      return {
        ok: false, code: 'INVALID_ARGUMENT',
        message: `pack name "${pack}" is not a lowercase registry namespace`,
        details: { path: absolutePath, pack },
      }
    }

    const existingIndex = document.packs.findIndex(entry => entry.pack === pack)
    if (existingIndex >= 0 && overwrite !== true) {
      return {
        ok: false, code: 'PRECONDITION_FAILED',
        message: `pack "${pack}" is already registered at version "${document.packs[existingIndex].version}"; pass {overwrite:true} to replace it`,
        details: { existing: copyEntry(document.packs[existingIndex]), incoming: { pack, version, path: absolutePath } },
      }
    }

    let signed
    if (isNonEmptyString(privateKeyPem)) {
      try {
        signed = signManifest(text, privateKeyPem)
      } catch (error) {
        return {
          ok: false, code: 'INVALID_ARGUMENT',
          message: `manifest "${absolutePath}" could not be signed: ${String(error?.message ?? error)}`,
          details: { path: absolutePath, pack },
        }
      }
    }

    const entry = {
      pack,
      version,
      path: absolutePath,
      manifestSha256: signed?.manifestSha256 ?? sha256Hex(text),
    }
    if (signed !== undefined) {
      entry.publicKey = signed.publicKey
      entry.signature = signed.signature
      entry.algorithm = signed.algorithm
      entry.signedAt = signed.signedAt
    }

    const replaced = existingIndex >= 0
    const previous = replaced ? copyEntry(document.packs[existingIndex]) : undefined
    if (replaced) document.packs[existingIndex] = entry
    else document.packs.push(entry)
    touch()

    let saved
    if (registryFile !== undefined) saved = save()
    return {
      ok: true,
      entry: copyEntry(entry),
      registry: copyDocument(document),
      replaced,
      ...previous === undefined ? {} : { previous },
      saved: saved === undefined ? false : saved.ok === true,
      ...signed === undefined ? { warnings: ['unsigned'] } : {},
    }
  }

  /**
   * Re-read every entry's manifest and classify it as verified / stale / missing.
   *
   * `state`:
   *   - `verified` — digest matches (and any signature validates)
   *   - `stale`    — the file changed (digest mismatch) or the signature fails
   *   - `missing`  — the file cannot be read any more
   */
  function refresh() {
    ensureLoaded()
    const summary = { total: document.packs.length, verified: 0, stale: 0, missing: 0, signed: 0, unsigned: 0 }
    const entries = []
    for (const entry of document.packs) {
      const signed = isNonEmptyString(entry.signature)
      if (signed) summary.signed += 1
      else summary.unsigned += 1

      const absolutePath = resolveEntryPath(entry)
      let text
      try {
        text = readFileSync(absolutePath, 'utf8')
      } catch (error) {
        summary.missing += 1
        entries.push({
          ...entry,
          absolutePath,
          state: 'missing',
          status: 'missing',
          verified: false,
          signed,
          reason: 'MISSING',
          detail: String(error?.message ?? error),
        })
        continue
      }
      const report = verifyManifest(text, entry)
      if (report.ok === true) {
        summary.verified += 1
        entries.push({
          ...entry,
          absolutePath,
          state: 'verified',
          status: 'verified',
          verified: report.verified === true,
          signed,
          reason: report.code,
        })
      } else {
        summary.stale += 1
        entries.push({
          ...entry,
          absolutePath,
          state: 'stale',
          status: 'stale',
          verified: false,
          signed,
          reason: report.code,
          detail: report.reason,
          verify: report,
        })
      }
    }
    lastRefresh = { at: clock(), summary: { ...summary } }
    return {
      ok: true,
      file: registryFile,
      at: lastRefresh.at,
      healthy: summary.stale === 0 && summary.missing === 0,
      summary: { ...summary },
      entries,
      registry: copyDocument(document),
    }
  }

  function status() {
    ensureLoaded()
    const signed = document.packs.filter(entry => isNonEmptyString(entry.signature)).length
    return {
      file: registryFile,
      version: document.version,
      updatedAt: document.updatedAt,
      packs: document.packs.length,
      signed,
      unsigned: document.packs.length - signed,
      loaded,
      dirty,
      ...lastRefresh === undefined
        ? {}
        : { lastRefresh: { at: lastRefresh.at, summary: { ...lastRefresh.summary } } },
    }
  }

  return {
    file: registryFile,
    load,
    save,
    entries,
    get,
    register,
    refresh,
    status,
    /** Resolve an entry's manifest path against the registry file directory. */
    resolvePath: resolveEntryPath,
  }
}
