# ontos-core

`@ontos/core` — the host-independent runtime kernel of [ontos](https://github.com/hb-time/dsh-ontos).

It implements the Matter object runtime: addressable snapshots with versions and event
history, the constant-verb hub, the actor × risk policy layer, TTL leases, intent plans,
real/replay/shadow bindings and the Web UI control registry. It has no DSH dependency and
no runtime dependencies of its own.

```text
src/core.js      result envelopes, URI parsing, HLC clock, meta/brief/view projection
src/store.js     Matter snapshots: version/generation, field diffs, event log, watches
src/runtime.js   PmHub: the 13 constant verbs, sync, query, relations, leases, batch saga
src/policy.js    actor × risk matrix, budgets, interlocks, approvals, dry-run
src/lease.js     TTL leases, priority preemption, holder identity
src/intent.js    plan / exec / verify with parameter interpolation
src/binding.js   real / replay / shadow write gates
src/control.js   desired spec ↔ observed status control registry with one-shot actions
```

## Use

```bash
# from the ontos monorepo (workspace link)
pnpm add link:/opt/dsh/Basic/ontos-core

# in code
import { PmHub } from '@ontos/core/runtime.js'
import { ok, fail, makeUri } from '@ontos/core/core.js'
```

## Test

The kernel is exercised by the ontos host suites:

```bash
cd /opt/dsh/Basic/ontos
node scripts/run-tests.mjs
```

## License

UNLICENSED (private project); see the ontos repository for terms.
