/**
 * `dsh/registry` — the local Ontos Pack distribution registry.
 *
 * One Matter per registered Pack (`pm://<namespace>/registry/<pack>`). The Matter is a
 * read-only projection of the registry document plus a live verification of the
 * manifest on disk: the protected `status` reports the registered sha256, the
 * signature state and why verification did (not) pass.
 *
 * Actions:
 *   - `verify`   (R0): re-verify one registered manifest (by pack name or path)
 *                      and return the full digest/signature report
 *   - `refresh`  (R0): re-read every entry's manifest and mark it
 *                      verified / stale / missing
 *   - `register` (R1): add a manifest file to the registry, optionally signing
 *                      it with an Ed25519 private key)
 */

import { readFileSync } from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'

import { fail, makeUri, meta, ok } from '../core.js'
import { verifyManifest } from '../registry.js'

const REGISTRY_TRAITS = ['Describable', 'Configurable']

/** Full action definitions (exposed by `describe`). */
const REGISTRY_ACTIONS = Object.freeze({
  verify: {
    risk: 'R0',
    idempotent: true,
    allowedIn: ['ready'],
    args: {
      pack: { type: 'string', description: 'registered Pack name to verify' },
      path: { type: 'string', description: 'manifest path to verify instead of the registered entry' },
      publicKeyPem: { type: 'string', description: 'override public key PEM used for signature verification' },
    },
    returns: 'result',
    compensate: 'none',
  },
  refresh: {
    risk: 'R0',
    idempotent: true,
    allowedIn: ['ready'],
    args: {},
    returns: 'result',
    compensate: 'none',
  },
  register: {
    risk: 'R1',
    idempotent: false,
    allowedIn: ['ready'],
    args: {
      path: { type: 'string', description: 'path to the pm.pack.yaml manifest to register' },
      privateKeyPem: { type: 'string', description: 'optional Ed25519 private key PEM used to sign the manifest text' },
      pathBase: { type: 'string', description: 'base directory for a relative manifest path' },
      overwrite: { type: 'boolean', description: 'replace an already-registered Pack (default false)' },
    },
    returns: 'result',
    compensate: 'none',
  },
})

/** Provider-declared action specs (must mirror `actions` and `kindDescribe`). */
const REGISTRY_ACTION_SPECS = Object.freeze({
  verify: { risk: 'R0', idempotent: true, allowedIn: ['ready'], returns: 'result', compensate: 'none' },
  refresh: { risk: 'R0', idempotent: true, allowedIn: ['ready'], returns: 'result', compensate: 'none' },
  register: { risk: 'R1', idempotent: false, allowedIn: ['ready'], returns: 'result', compensate: 'none' },
})

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

const hasSignature = entry => isPlainObject(entry) && typeof entry.signature === 'string' && entry.signature.length > 0

/** Directory relative entry paths resolve against: the registry file's dir, else cwd. */
function registryBase(registry) {
  try {
    const status = typeof registry?.status === 'function' ? registry.status() : undefined
    if (status !== null && typeof status === 'object' && typeof status.file === 'string' && status.file.length > 0) {
      return dirname(resolve(status.file))
    }
  } catch {}
  return process.cwd()
}

/** Resolve one registry entry's manifest path. */
function entryPath(entry, base) {
  if (!isPlainObject(entry) || typeof entry.path !== 'string' || entry.path.trim().length === 0) return undefined
  return isAbsolute(entry.path) ? resolve(entry.path) : resolve(base, entry.path)
}

export function registryProvider(ctx, options = {}) {
  const namespace = typeof options.namespace === 'string' && options.namespace.trim().length > 0 ? options.namespace.trim() : 'dsh'
  const registry = options?.registry

  /** Async-safe view of the registered entries. */
  async function entries() {
    if (registry === undefined || registry === null) return []
    try {
      const value = typeof registry.entries === 'function' ? await registry.entries() : []
      return Array.isArray(value) ? value : []
    } catch {
      return []
    }
  }

  async function getEntry(pack) {
    if (registry === undefined || registry === null) return undefined
    if (typeof pack !== 'string' && typeof pack !== 'number') return undefined
    try {
      if (typeof registry.get === 'function') {
        const entry = await registry.get(String(pack))
        if (entry !== undefined && entry !== null) return entry
      }
    } catch {}
    return (await entries()).find(entry => entry?.pack === String(pack))
  }

  /** Live verification report for one entry (never throws). */
  function inspect(entry, base) {
    const signed = hasSignature(entry)
    const manifestPath = entryPath(entry, base)
    if (manifestPath === undefined) {
      return { verified: false, signed, reason: 'MISSING', path: undefined, report: undefined }
    }
    let text
    try {
      text = readFileSync(manifestPath, 'utf8')
    } catch {
      return { verified: false, signed, reason: 'MISSING', path: manifestPath, report: undefined }
    }
    const report = verifyManifest(text, entry)
    return { verified: report.verified === true, signed, reason: report.code, path: manifestPath, report }
  }

  function toMatter(entry, base) {
    const info = inspect(entry, base)
    return {
      uri: makeUri('registry', entry.pack, namespace),
      kind: `${namespace}/registry`,
      id: String(entry.pack),
      label: `${entry.pack}@${entry.version}`,
      tags: [namespace, 'registry', 'pack', info.signed ? 'signed' : 'unsigned', info.verified ? 'verified' : 'unverified'],
      traits: [...REGISTRY_TRAITS],
      spec: {},
      status: {
        pack: String(entry.pack),
        version: entry.version,
        path: entry.path,
        manifestSha256: entry.manifestSha256,
        verified: info.verified,
        signed: info.signed,
        reason: info.reason,
      },
      meta: meta('registry'),
      relations: [{ role: 'belongs_to', uri: `pm://${namespace}/hub/self` }],
    }
  }

  function availabilityFailure() {
    return fail('PRECONDITION_FAILED', 'no Pack registry is configured for this provider', {
      hint: 'Construct the provider as registryProvider(ctx, { registry: createRegistry({ file }) }).',
    })
  }

  return {
    kind: 'registry',
    title: 'Ontos Pack registry entry',
    description: 'A Pack registered in the local distribution registry. verify checks the sha256 digest and Ed25519 signature; refresh re-reads every manifest; register adds a manifest file (R1).',
    traits: [...REGISTRY_TRAITS],
    actionSpecs: REGISTRY_ACTION_SPECS,
    intents: [],
    // `register` may target a Pack that is not registered yet, so the action is
    // allowed to create the transient Matter object in the runtime.
    createOnInvoke: true,

    async list() {
      const base = registryBase(registry)
      return (await entries()).map(entry => toMatter(entry, base))
    },

    async get(hub, id) {
      if (id === undefined || id === null) return undefined
      const entry = await getEntry(String(id))
      if (entry === undefined) return undefined
      return toMatter(entry, registryBase(registry))
    },

    async describe(hub, id, matter) {
      return {
        version: '1.0.0',
        reconcile: 'direct',
        fields: {
          'status.pack': { type: 'string', access: 'r', description: 'Registered Pack namespace' },
          'status.version': { type: 'string', access: 'r', description: 'Registered Pack semver' },
          'status.path': { type: 'string', access: 'r', description: 'Manifest path stored in the registry' },
          'status.manifestSha256': { type: 'string', access: 'r', description: 'sha256 of the exact registered manifest text' },
          'status.verified': { type: 'bool', access: 'r', description: 'Whether the on-disk manifest matches the digest and signature' },
          'status.signed': { type: 'bool', access: 'r', description: 'Whether the entry carries an Ed25519 signature' },
          'status.reason': { type: 'string', access: 'r', description: 'Verification outcome code (OK / UNSIGNED / NO_KEY / DIGEST_MISMATCH / SIGNATURE_INVALID / MISSING)' },
        },
        actions: { ...REGISTRY_ACTIONS },
        lifecycle: { states: ['ready'] },
        examples: [
          { verb: 'invoke', uri: matter?.uri ?? makeUri('registry', id ?? 'bench'), action: 'verify', args: { pack: id ?? 'bench' } },
          { verb: 'invoke', uri: matter?.uri ?? makeUri('registry', 'bench'), action: 'refresh', args: {} },
          { verb: 'invoke', uri: makeUri('registry', id ?? 'new-pack'), action: 'register', args: { path: 'packs/new-pack/pm.pack.yaml' } },
        ],
      }
    },

    kindDescribe() {
      return {
        reconcile: 'direct',
        actions: {
          verify: { ...REGISTRY_ACTION_SPECS.verify },
          refresh: { ...REGISTRY_ACTION_SPECS.refresh },
          register: { ...REGISTRY_ACTION_SPECS.register },
        },
      }
    },

    actions: {
      /** R0 — verify one registered manifest (by pack name or explicit path). */
      async verify(hub, matter, args = {}) {
        if (registry === undefined || registry === null) return availabilityFailure()
        const input = isPlainObject(args) ? args : {}
        const base = registryBase(registry)
        let entry
        let manifestPath

        if (typeof input.path === 'string' && input.path.trim().length > 0) {
          manifestPath = isAbsolute(input.path) ? resolve(input.path) : resolve(base, input.path)
          if (typeof input.pack === 'string' && input.pack.length > 0) {
            entry = await getEntry(input.pack)
          }
          if (entry === undefined) {
            entry = (await entries()).find(candidate => entryPath(candidate, base) === manifestPath)
          }
          if (entry === undefined) {
            return fail('NOT_FOUND', `no registry entry points at "${manifestPath}"`, {
              hint: 'Call refresh or register the manifest first.',
            })
          }
        } else {
          const pack = typeof input.pack === 'string' && input.pack.length > 0
            ? input.pack
            : (matter?.status?.pack ?? matter?.id)
          if (typeof pack !== 'string' || pack.length === 0) {
            return fail('INVALID_ARGUMENT', 'verify requires {pack} or {path}')
          }
          entry = await getEntry(pack)
          if (entry === undefined) {
            return fail('NOT_FOUND', `no Pack "${pack}" in the registry`, { hint: 'Call register first.' })
          }
          manifestPath = entryPath(entry, base)
        }

        let text
        try {
          text = readFileSync(manifestPath, 'utf8')
        } catch (error) {
          return ok({
            pack: entry.pack,
            path: manifestPath,
            ok: false,
            code: 'NOT_FOUND',
            verified: false,
            signed: hasSignature(entry),
            warnings: [],
            reason: `manifest could not be read: ${String(error?.message ?? error)}`,
          })
        }
        const report = verifyManifest(text, entry, typeof input.publicKeyPem === 'string' ? { publicKeyPem: input.publicKeyPem } : {})
        return ok({ ...report, pack: entry.pack, path: manifestPath })
      },

      /** R0 — re-read every manifest and mark entries verified / stale / missing. */
      async refresh() {
        if (registry === undefined || registry === null) return availabilityFailure()
        let report
        try {
          report = await registry.refresh()
        } catch (error) {
          return fail('INTERNAL', `registry refresh failed: ${String(error?.message ?? error)}`)
        }
        if (report !== null && typeof report === 'object' && report.ok === false) {
          return fail(report.code ?? 'INTERNAL', report.message ?? 'registry refresh failed', { details: report.details })
        }
        return ok(report)
      },

      /** R1 — register (and optionally sign) one manifest file. */
      async register(hub, matter, args = {}) {
        if (registry === undefined || registry === null) return availabilityFailure()
        const input = isPlainObject(args) ? args : {}
        const manifestPath = typeof input.path === 'string' && input.path.trim().length > 0
          ? input.path
          : typeof input.manifestPath === 'string' ? input.manifestPath : undefined
        if (manifestPath === undefined) {
          return fail('INVALID_ARGUMENT', 'register requires {path} pointing at a pm.pack.yaml manifest')
        }
        let outcome
        try {
          outcome = await registry.register({
            manifestPath,
            ...typeof input.privateKeyPem === 'string' ? { privateKeyPem: input.privateKeyPem } : {},
            ...typeof input.pathBase === 'string' ? { pathBase: input.pathBase } : {},
            overwrite: input.overwrite === true,
          })
        } catch (error) {
          return fail('INTERNAL', `registry register failed: ${String(error?.message ?? error)}`)
        }
        if (outcome === null || typeof outcome !== 'object' || outcome.ok !== true) {
          return fail(
            outcome?.code ?? 'INVALID_ARGUMENT',
            outcome?.message ?? 'the manifest could not be registered',
            { ...outcome?.details === undefined ? {} : { details: outcome.details } },
          )
        }

        let saved
        if (typeof registry.save === 'function') {
          try {
            saved = await registry.save()
          } catch (error) {
            saved = { ok: false, code: 'INTERNAL', message: String(error?.message ?? error) }
          }
        }
        const warnings = []
        if (outcome.entry !== undefined && hasSignature(outcome.entry) === false) warnings.push('unsigned: registration recorded digest integrity only')
        if (saved !== undefined && saved.ok === false) warnings.push(`registry was not persisted: ${saved.message ?? saved.code}`)
        return ok(
          {
            entry: outcome.entry,
            replaced: outcome.replaced === true,
            saved: saved === undefined ? false : saved.ok === true,
            pack: outcome.entry?.pack,
            version: outcome.entry?.version,
          },
          warnings.length === 0 ? {} : { warnings },
        )
      },
    },
  }
}
