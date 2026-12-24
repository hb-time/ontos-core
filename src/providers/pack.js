/**
 * Pack registry provider (`<namespace>/pack`, default `dsh`).
 *
 * Scans the configured Pack directories for `*.pack.yaml` / `*.pack.yml`
 * manifests, validates each with the V1–V8 rule set (`pm/pack.js`) and exposes
 * one Matter per Pack plus two actions:
 *   - `validate` (R0): validate inline manifest text or a manifest path
 *   - `reload`   (R1): drop the path+mtime cache and rescan the directories
 *
 * The provider is deliberately defensive: a missing directory, an unreadable
 * file or an invalid manifest never throws — it becomes an invalid Pack Matter
 * whose `status` carries the validator report counts.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { fail, makeUri, meta, ok } from '../core.js'
import { parseManifest, validateManifest, validateText } from '../pack.js'

const PACK_FILE_PATTERN = /\.pack\.ya?ml$/

const PACK_TRAITS = ['Describable', 'Configurable']

/** Provider-declared action specs (must mirror `actions` and `kindDescribe`). */
const ACTION_SPECS = Object.freeze({
  validate: { risk: 'R0', idempotent: true, allowedIn: ['ready'], returns: 'result', compensate: 'none' },
  reload: { risk: 'R1', idempotent: true, allowedIn: ['ready'], returns: 'result', compensate: 'none' },
})

const PACK_ACTIONS = Object.freeze({
  validate: {
    risk: 'R0',
    idempotent: true,
    allowedIn: ['ready'],
    args: {
      text: { type: 'string', description: 'inline pm.pack.yaml / JSON manifest text' },
      path: { type: 'string', description: 'filesystem path to a manifest file' },
    },
    returns: 'result',
    compensate: 'none',
  },
  reload: {
    risk: 'R1',
    idempotent: true,
    allowedIn: ['ready'],
    args: {},
    returns: 'result',
    compensate: 'none',
  },
})

const fileStem = path => {
  const name = path.split(/[\\/]/).pop() ?? path
  return name.replace(/\.pack\.ya?ml$/i, '')
}

const reportCounts = report => ({
  valid: report.ok === true,
  errors: Array.isArray(report.errors) ? report.errors.length : 0,
  warnings: Array.isArray(report.warnings) ? report.warnings.length : 0,
})

/**
 * Build the Pack registry provider.
 *
 * @param {object} [ctx] Cordis context (unused beyond optional host services; kept for provider symmetry).
 * @param {{packDirs?: string[]}} [options]
 */
export function packsProvider(ctx, options = {}) {
  const namespace = typeof options.namespace === 'string' && options.namespace.trim().length > 0 ? options.namespace.trim() : 'dsh'
  const configuredDirs = Array.isArray(options.packDirs) ? options.packDirs.filter(dir => typeof dir === 'string' && dir.length > 0) : []
  const packDirs = configuredDirs.map(dir => resolve(dir))
  /** @type {Map<string, {mtimeMs:number, size:number, entry:object}>} */
  const cache = new Map()

  /** @returns {{path:string, dir:string, mtimeMs:number, size:number}[]} */
  function scanFiles() {
    const files = []
    for (const dir of packDirs) {
      let names
      try {
        names = readdirSync(dir)
      } catch {
        continue
      }
      for (const name of names.sort()) {
        if (!PACK_FILE_PATTERN.test(name)) continue
        const path = join(dir, name)
        try {
          const stat = statSync(path)
          if (!stat.isFile()) continue
          files.push({ path, dir, mtimeMs: stat.mtimeMs, size: stat.size })
        } catch {}
      }
    }
    return files
  }

  /** Read + validate one manifest file, reusing the cache when path+mtime match. */
  function loadEntry(file) {
    const cached = cache.get(file.path)
    if (cached !== undefined && cached.mtimeMs === file.mtimeMs && cached.size === file.size) return cached.entry

    const entry = {
      path: file.path,
      dir: file.dir,
      fileStem: fileStem(file.path),
      manifest: undefined,
      report: undefined,
      readError: undefined,
    }
    try {
      const text = readFileSync(file.path, 'utf8')
      const parsed = parseManifest(text)
      if (parsed.ok) {
        entry.manifest = parsed.manifest
        entry.report = validateManifest(parsed.manifest)
      } else {
        entry.report = validateText(text)
      }
    } catch (error) {
      entry.readError = String(error?.message ?? error)
      entry.report = {
        ok: false,
        errors: [{ rule: 'IO', path: file.path, message: `manifest could not be read: ${entry.readError}` }],
        warnings: [],
        summary: { pack: null, version: null, kinds: 0, actions: 0, intents: 0, maxRisk: 'R0', kindNames: [] },
      }
    }
    entry.id = typeof entry.manifest?.pack === 'string' && entry.manifest.pack.length > 0
      ? entry.manifest.pack
      : entry.fileStem

    cache.set(file.path, { mtimeMs: file.mtimeMs, size: file.size, entry })
    return entry
  }

  /** Scan every configured directory into a Pack-name keyed Map (first writer wins). */
  function scanEntries() {
    const byId = new Map()
    for (const file of scanFiles()) {
      const entry = loadEntry(file)
      if (!byId.has(entry.id)) byId.set(entry.id, entry)
    }
    return byId
  }

  function statusOf(entry) {
    const manifest = entry.manifest ?? {}
    const counts = reportCounts(entry.report ?? {})
    return {
      pack: typeof manifest.pack === 'string' ? manifest.pack : entry.id,
      version: typeof manifest.version === 'string' ? manifest.version : undefined,
      title: typeof manifest.title === 'string' ? manifest.title : undefined,
      maturity: typeof manifest.maturity === 'string' ? manifest.maturity : undefined,
      kinds: entry.report?.summary?.kindNames ?? [],
      valid: counts.valid,
      errors: counts.errors,
      warnings: counts.warnings,
      path: entry.path,
    }
  }

  function toMatter(entry) {
    return {
      uri: makeUri('pack', entry.id, namespace),
      kind: `${namespace}/pack`,
      id: entry.id,
      label: typeof entry.manifest?.title === 'string' && entry.manifest.title.length > 0
        ? entry.manifest.title
        : `pack ${entry.id}`,
      tags: [namespace, 'pack'],
      traits: [...PACK_TRAITS],
      spec: {},
      status: statusOf(entry),
      meta: meta('pack', { version: 1 }),
      relations: [{ role: 'belongs_to', uri: `pm://${namespace}/hub/self` }],
    }
  }

  /** Validate an inline manifest or a manifest file; returns the full V1–V8 report. */
  function validateInput(input = {}) {
    const text = typeof input.text === 'string' ? input.text : undefined
    const path = typeof input.path === 'string' ? input.path : undefined
    if (text !== undefined) return { kind: 'text', report: validateText(text) }
    if (path !== undefined) {
      let fileText
      try {
        fileText = readFileSync(resolve(path), 'utf8')
      } catch (error) {
        return { kind: 'error', code: 'NOT_FOUND', message: `manifest "${path}" could not be read: ${String(error?.message ?? error)}` }
      }
      return { kind: 'path', path: resolve(path), report: validateText(fileText) }
    }
    return { kind: 'error', code: 'INVALID_ARGUMENT', message: 'validate requires {text} (inline manifest) or {path} (manifest file)' }
  }

  return {
    kind: 'pack',
    title: 'Ontos Pack',
    description: 'A Ontos Pack Manifest (pm.pack.yaml). The registry scans the configured Pack directories, validates every manifest with the V1–V8 load-time rules and exposes the resulting report.',
    traits: [...PACK_TRAITS],
    actionSpecs: ACTION_SPECS,
    intents: [],

    async list() {
      return [...scanEntries().values()].map(toMatter)
    },

    async get(hub, id) {
      if (id === undefined || id === null) return undefined
      const wanted = String(id)
      const entry = scanEntries().get(wanted) ?? [...scanEntries().values()].find(item => item.fileStem === wanted)
      return entry === undefined ? undefined : toMatter(entry)
    },

    async describe(hub, id, matter) {
      const fields = {
        'status.pack': { type: 'string', access: 'r', description: 'Pack namespace' },
        'status.version': { type: 'string', access: 'r', description: 'Pack semver' },
        'status.title': { type: 'string', access: 'r', description: 'Pack title' },
        'status.maturity': { type: 'string', access: 'r', description: 'Declared maturity level (L0–L5)' },
        'status.kinds': { type: 'array', access: 'r', description: 'Declared kind names' },
        'status.valid': { type: 'bool', access: 'r', description: 'Whether V1–V8 validation passed' },
        'status.errors': { type: 'int', access: 'r', description: 'Validation error count' },
        'status.warnings': { type: 'int', access: 'r', description: 'Validation warning count' },
        'status.path': { type: 'string', access: 'r', description: 'Manifest path on disk' },
      }
      return {
        version: '1.0.0',
        reconcile: 'direct',
        fields,
        actions: { ...PACK_ACTIONS },
        lifecycle: { states: ['ready'] },
        examples: [
          { verb: 'invoke', uri: matter?.uri ?? makeUri('pack', id ?? 'bench'), action: 'validate', args: { path: 'packs/bench/pm.pack.yaml' } },
          { verb: 'invoke', uri: matter?.uri ?? makeUri('pack', id ?? 'bench'), action: 'reload', args: {} },
        ],
      }
    },

    kindDescribe() {
      return {
        reconcile: 'direct',
        actions: {
          validate: { ...ACTION_SPECS.validate },
          reload: { ...ACTION_SPECS.reload },
        },
      }
    },

    actions: {
      /** R0 — validate inline manifest text or a manifest path. */
      async validate(hub, matter, args = {}) {
        const input = { ...(args ?? {}) }
        // No explicit payload: validate the manifest this Pack Matter came from.
        if (typeof input.text !== 'string' && typeof input.path !== 'string'
          && typeof matter?.status?.path === 'string' && matter.status.path.length > 0) {
          input.path = matter.status.path
        }
        const outcome = validateInput(input)
        if (outcome.kind === 'error') {
          return fail(outcome.code, outcome.message, {
            hint: 'Pass {text} with the manifest YAML/JSON, or {path} pointing at a pm.pack.yaml file.',
          })
        }
        const report = outcome.report
        if (report.code === 'NOT_SUPPORTED') {
          return fail('NOT_SUPPORTED', report.errors[0]?.message ?? 'no YAML parser is available', {
            details: { report },
            hint: 'Provide a JSON manifest, or run inside a DSH installation that ships the yaml package.',
          })
        }
        return ok(report)
      },

      /** R1 — clear the path+mtime cache and rescan the configured directories. */
      async reload() {
        cache.clear()
        const entries = scanEntries()
        return ok({
          dirs: [...packDirs],
          packs: entries.size,
          names: [...entries.keys()],
        })
      },
    },
  }
}
