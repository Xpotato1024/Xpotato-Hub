# @xpotato/xdg-core

[English](README.md) | [日本語](README.ja.md)

This Node.js library evaluates execution records, review evidence and proposed
assignments supplied by your application. Use it when you already have a tool
that stores those records and want to check them without starting an XDG host.
Ordinary Python CLI users do not need this package.

The library has no runtime dependencies, performs no network requests and does
not store or execute tasks. It requires Node.js 24 or later. For the complete
product, start with the [XDG README](../../README.md).

## Build and use the package

From a reviewed repository checkout:

```sh
cd packages/xdg-core
npm pack
```

Install the resulting tarball in your application's directory with
`npm install /absolute/path/to/xpotato-xdg-core-0.1.0.tgz`.
The package is not published to the npm registry; `private: true` prevents an
accidental registry publication.

For example, an incomplete execution plan is rejected rather than treated as a
successful run:

```js
import { classifyDelegatedExecutionEvidence } from '@xpotato/xdg-core'

const result = classifyDelegatedExecutionEvidence(null, [], Date.now())
console.log(result)
// { status: 'blocked', code: 'INVALID_PLAN' }
```

## Choose an evaluator

| Function | What you supply | What the result means |
| --- | --- | --- |
| `classifyDelegatedExecutionEvidence(plan, receipts, now)` | An approved execution plan, observed commands/file hashes/timestamps and the caller's current time | Whether the records match the plan and are ready for review |
| `evaluateReviewEvidence(snapshot, expected, ownerId)` | CI, review and dependency observations plus the exact expected revision and owner | Whether that snapshot is eligible for review; `permissionGranted` stays false |
| `adviseAssignments(snapshot)` | Planned tasks, dependencies, agents, permissions, capacity and time | Suggested assignments; it neither reserves capacity nor starts work |

Complete input fixtures are in the
[public API tests](https://github.com/Xpotato1024/xpotato-dev-governance/blob/main/packages/xdg-core/test/public-api.test.mjs)
and [assignment tests](https://github.com/Xpotato1024/xpotato-dev-governance/blob/main/packages/xdg-core/test/assignment-advisor.test.mjs).
These are compatibility APIs with fixed input shapes, not a generic model-selection
or approval service.

## Check compatibility before integration

`adviseAssignments` preserves the following input contract:

- `requestedBy.kind` is `dot` or `orchestrator`. These are protocol labels, not a
  requirement to install a named agent product.
- Assignment roles are `implement`, `review`, `research` and `test`.
- An agent heartbeat older than 60 seconds is stale.
- Capacity must be an integer from 0 through 32.

The caller must adapt its records to these contracts. The limits describe this
compatibility package; they are not defaults for every XDG project. Historical
origins and the frozen revision are documented separately in
[code origins](../../docs/maintainers/code-origins.md).

The caller remains responsible for authenticating observations, identifying
independent reviewers, keeping time, authorizing actions and persisting or
executing work. A function's eligibility result does not grant release or merge
permission. The internal transaction adapter is excluded from the package.

## Verify a package change

From the repository root, run:

```sh
npm --prefix packages/xdg-core test
npm --prefix packages/xdg-core run test:pack
```

The second command installs a real packed artifact into a separate consumer and
checks its public exports.

## License and attribution

[Apache License 2.0](LICENSE) applies. [NOTICE](NOTICE),
[PROVENANCE.json](PROVENANCE.json), and the original
[license](licenses/hub/LICENSE) and [notice](licenses/hub/NOTICE) preserve the
upstream attribution and modification history. The English license text governs.
