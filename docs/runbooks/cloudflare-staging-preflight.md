# Cloudflare staging preflight

This preflight builds the Worker fixture from #39. OpenTofu staging from #40 owns the infrastructure workflow. The preflight always invokes Wrangler with `--dry-run`. It does not authenticate, apply infrastructure, or publish the Worker.

## Offline candidate

Use the committed fixture files from the revision under review, Node.js supported by the installed Wrangler release, and an already installed stable Wrangler 4 or newer. Use the package's `bin/wrangler.js` JavaScript entry. The command accepts local paths relative to your current directory, or absolute paths. From the repository root in PowerShell, set `$FixtureConfig` to the fixture's `wrangler.toml`, `$WranglerEntry` to the installed package's `bin/wrangler.js`, and `$CandidateDir` to a new directory under an existing disposable parent.

```powershell
node --test ./scripts/cloudflare/staging-preflight.test.mjs
node ./scripts/cloudflare/staging-preflight.mjs "$FixtureConfig" "$WranglerEntry" "$CandidateDir"
```

The committed config is limited to the five fixture settings, including both public endpoint flags set to `false` and the sibling `worker.mjs` entry. All other keys and sections are rejected, including routes, credentials, bindings, build hooks, and named environments. The build copies only those two files into its disposable working directory and gives Wrangler a fresh home and a restricted environment. Keep network access disabled for an offline verification run.

On success, inspect `bundle/worker.js` under `$CandidateDir` and retain the Wrangler version and fixture revision with the review evidence. Keep the candidate disposable. A failed run exits nonzero and removes the candidate directory it created. A pre-existing output directory is rejected and preserved.

## Local review Worker runtime smoke

Run this optional check from the repository root with network access disabled. Point `$WranglerEntry` to the `bin/wrangler.js` from the existing locked Wrangler installation. The script resolves Miniflare from that installation.

```powershell
node --experimental-import-meta-resolve ./scripts/cloudflare/review-worker-runtime.smoke.mjs "$WranglerEntry"
```

The smoke uses a disposable loopback emulator with inert settings and no credentials. It checks denial on both fixture routes, empty HEAD responses, `Cache-Control: no-store`, and the Worker’s 404 and 405 responses. Actual Cloudflare Access behavior requires separate staging verification.

## Staging gate

1. From `infra/cloudflare/staging`, use OpenTofu 1.10.7 and run `tofu fmt -check`. Follow the mock-provider and plan-only guards in the [Cloudflare staging workflow](../../.github/workflows/cloudflare-staging.yml) before running `tofu init -backend=false -lockfile=readonly -input=false` and `tofu validate`. Use a prepared locked provider mirror when running without network access. Confirm `staging.tftest.hcl` is the only discovered test fixture before running `tofu test -no-color`. Stop on any guard or command failure, or unless there is exactly one summary line reading `Success! 11 passed, 0 failed.` The tests check the planned configuration for the existing staging Worker ID, not live DNS, Access, or D1.
2. Remain gated until the Cloudflare account and staging zone are identified, the Access owner confirms the required permissions and approves the staging hostname, application, and identity policy, and an authorized operator has independently verified account access. `wrangler whoami` on LLM-01 reported no authenticated identity. Stop at the offline candidate while that prerequisite is missing.
3. After a separately authorized staging release, verify that a request with no Access JWT cannot reach protected content. Access may challenge the request before it reaches the Worker. Also verify that an authenticated identity excluded by the policy is denied and that an approved identity can reach the fixture. Stop the release if either negative check can access protected content or if the positive control fails. Offline bundle inspection and mock tests leave these live checks pending.
