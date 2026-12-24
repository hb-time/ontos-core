# ontos-core

`@ontos/core` — the host-independent kernel of [ontos](https://github.com/hb-time/dsh-ontos) · [内核仓库](https://github.com/hb-time/ontos-core):
the Matter object bus plus the protocol layers every host shares. No DSH dependency and no
runtime dependencies of its own.

It is a sibling checkout of the ontos repository (`../ontos-core`), linked into
the host with `pnpm add link:../ontos-core`.

## What it owns

```text
src/core.js       result envelopes, URI parsing, HLC clock, meta/brief/view projection
src/store.js      Matter snapshots: version/generation, field diffs, event log, watches
src/runtime.js    PmHub: the 13 constant verbs, sync, query, relations, leases, batch saga
src/policy.js     actor × risk matrix, budgets, interlocks, approvals, dry-run
src/lease.js      TTL leases, priority preemption, holder identity
src/intent.js     plan / exec / verify with parameter interpolation
src/binding.js    real / replay / shadow write gates
src/control.js    desired spec ↔ observed status control registry with one-shot actions

src/pack.js       pm.pack.yaml parsing (JSON fallback) + V1–V8 manifest validation
src/registry.js   signed Pack registry: sha256 digest + Ed25519 signature/refresh
src/executions.js execution ledger: append-only JSONL + bounded memory ring
src/monitor.js    observability snapshot: health, metrics, derived alerts, recent events
src/mcp.js        MCP projection: 12 tools over the constant verbs + minimal stdio server
src/telemetry.js  §10.3 metrics, optional OTel export, host event bridge data plane

src/providers/    standard Matter providers that only touch kernel state:
                  pack, registry, executions, monitor, ui controls
```

A **host** (DeepSeek Harness, a simulator, an adapter for another agent runtime) supplies
the providers that project its own objects, the transport surfaces (HTTP, RPC channel,
console, MCP), and any optional dependency the kernel must stay free of. Two examples:

- YAML is optional: call `configureYamlParsing({ parser })` or
  `configureYamlParsing({ anchors })` before manifests are read. Without a parser the
  kernel still validates JSON manifests.
- State files are host-chosen: pass `{ stateDir }` to `defaultExecutionsFile()`, or pass
  absolute paths to the registry/pipeline/board runtimes.

## Use

```bash
# from the ontos repository (workspace link)
pnpm add link:../ontos-core
```

```js
import { PmHub } from '@ontos/core/runtime.js'
import { ok, fail, makeUri } from '@ontos/core/core.js'
import { parseManifest, configureYamlParsing } from '@ontos/core/pack.js'
```

## Test

The kernel is exercised by the ontos host suites (they import it through the workspace link):

```bash
cd ../ontos
node scripts/run-tests.mjs
```

## License

UNLICENSED (private project); see the ontos repository for terms.
