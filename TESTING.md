# Testing and CI

## Local checks (macOS/Linux)

Use Node.js LTS. Unit tests use only Node's test runner and native TypeScript stripping.

```sh
npm test
npm install --no-save --package-lock=false --ignore-scripts @earendil-works/pi-coding-agent@^1.10.0
npm run typecheck
npm run test:integration
sh ci/nx/install.sh
npm run test:ci
```

`test:ci` checks Nx task selection, not the Python dispatcher. Run `python -m unittest discover -s ci -p 'test_*.py'` in a Python environment with `ci/requirements.txt` installed for the dispatcher tests. They mock remote calls and do not submit jobs.

Integration checks load the package manifest and its skill. A scripted offline Pi provider verifies the `persistent_start` approval and refusal paths and counts actual mission, rule and checkpoint occurrences in model requests. It does not test live-model language interpretation. Use `waitForEvent(label, predicate)` or `notice(text)` from `startPi` for ordered RPC assertions rather than polling.

## Release and startup checks

Use Node 22.18+ or a newer LTS with native TypeScript stripping. The install command above includes the pinned development tools; do not omit dev dependencies when building. No extra install is needed for unit tests.

- `npm run build` uses esbuild to compile the shell and split out a single controller bundle. Generated files are ignored by Git. Pi resolves the source index first in a checkout. The package allowlist includes only the generated JS, skill, manifest and documentation. Do not disable lifecycle scripts on `npm pack` or `npm publish`: they run the build via `prepack`.
- `npm run test:package` packs, installs in an isolated temporary prefix offline without peers or scripts, confirms lazy evaluation with a Node loader hook, and runs the RPC integration suite against the installed files using the checkout's Pi host. It also runs six paired samples per cache mode, excluding warmups.
- `npm run bench:startup` runs 24 samples per condition. Optionally set `PI_BENCH_REFERENCE` to an **absolute path to a trusted unpacked previous release** (including its skill). The runner rotates execution order, validates command discovery, and reports median and p90 milliseconds from process spawn to the first successful RPC get_state response, not TUI render time. It does not call a model.
- Each sample starts a fresh process with isolated settings. Warm mode shares a temporary cache; cold mode isolates both the JIT temporary directory and Node compile cache for every sample. Neither flushes OS caches. The regression gate compares the median of paired packed-minus-baseline times to the larger of 35 ms or 25% of the baseline median. The deterministic bundle and import checks also apply regardless of timing noise.

## Adding tests

- Add `*.test.mjs` anywhere under `test/unit/` or `test/integration/`. No test list needs editing. Keep unit tests dependency-free so a unit-only worker needs no Pi install.
- For RPC tests, import `startPi` from `test/integration/pi.mjs`. `await startPi(t, ["--no-session"])` returns `{ client, cwd, events, initial }`. Omit the flags for persistent sessions. Each test gets an isolated agent directory and session store. The helper captures startup events, checks extension errors, stops Pi and removes temporary files. No model requests or API keys are required.
- Keep suite-specific helpers alongside the tests. Use `test/shared/` for dependency-free fixtures that affect both suites.
- For a new suite, add a target and its inputs to `project.json`, update `NX_TARGETS` and the image upload list in `ci/modal_ci.py` as needed, and add selection cases in `ci/nx/affected.test.mjs`.

The v0.1.0 recovery fixture contains custom journal entries written by the v0.1.0 controller with a mocked Pi host. The unit test selects the last full snapshot and the later delta leaf from the same fixture. Regeneration is manual and uses a detached worktree at the release tag:

```sh
git worktree add --detach ../pi-persistent-v0.1.0 v0.1.0
mkdir -p ../pi-persistent-v0.1.0/test/unit/fixtures
cp test/unit/extension-harness.mjs ../pi-persistent-v0.1.0/test/unit/
cp test/unit/fixtures/generate-v0.1.0.mjs ../pi-persistent-v0.1.0/test/unit/fixtures/
node ../pi-persistent-v0.1.0/test/unit/fixtures/generate-v0.1.0.mjs test/unit/fixtures/v0.1.0.jsonl
```

## GitHub Actions → Modal

Configure `MODAL_TOKEN_ID` and `MODAL_TOKEN_SECRET` as Actions secrets. **Nx CI on Modal** skips jobs in forks themselves. PRs from forks into upstream run the same Nx targets on a GitHub-hosted runner without Modal secrets or remote dispatch. Keep GitHub’s default restrictions on fork PR secrets and write permissions enabled. Only trusted contributors should have branch write access: same-repository PRs run the dispatcher with Modal credentials.

- Push to `main` (including merges): compare with the last successful push run on `main`, so failed pushes stay in scope.
- Any PR targeting `main` (opened, reopened or updated): compare the PR merge commit with the PR base SHA.
- Manual dispatch on `main`: choose `incremental` with an optional ancestor SHA (`base`), or `total` to run all targets. Without an override, incremental uses the same baseline as pushes.

An unusable or missing baseline runs all targets. An empty diff skips Modal dispatch.

| Change | Targets |
| --- | --- |
| Documentation only | None |
| `test/unit/**` | Unit |
| `test/integration/**`, `skills/**` | Integration and package |
| `scripts/**` | Package |
| `extensions/**`, `test/shared/**` | Unit, integration and package |
| Dispatcher tests, SDK pin | Dispatcher |
| `package.json`, Nx config/installer, dispatcher code, incremental workflow | All four |

The worker installs `nx` (24.x) under `.nx/installation` separately from the package. Nx Cloud and task caching are disabled. `check-integration` and `check-package` share a single uncached Nx prerequisite, `prepare-dependencies`, which installs Pi 1.x (`@^1.10.0`) and the development tools. Neither unit-only nor dispatcher-only runs require this install.
