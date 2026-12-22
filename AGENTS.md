# AGENTS.md

Instructions for coding agents working in this repository.

## What this repository is

**dsh-relay · 接力** — a shared repository for two hosts. The DSH plugin lives at the root: `index.js` + `lib/` (Node ESM, no build), with the browser UI in `client.js`. The Codex plugin lives in `plugins/relay/` and is exposed through `.agents/plugins/marketplace.json`. Both turn GitHub / Gitee issues and pull requests into Slack-like channels and add shared Tasks, Agent Requests, memory, follow-ups and behaviour-based permissions.

## Read first

- [docs/MANIFESTO.md](docs/MANIFESTO.md) — why this exists, and what "done" means
- [docs/DEV.md](docs/DEV.md) — developer handbook: environment, test map, code map, protocols, common changes
- [docs/COMMUNITY.md](docs/COMMUNITY.md) — the problem, the WoW-guild breakdown, AI & organisational structure, licence
- [docs/DETAIL.md](docs/DETAIL.md) — behaviour, configuration, limits
- [docs/PARKING.md](docs/PARKING.md) — parked ideas; issues labelled `on hold` are **not** to be started
- [plugins/relay/README.md](plugins/relay/README.md) and [plugins/relay/AGENTS.md](plugins/relay/AGENTS.md) — Codex host notes and conventions
- [codex/README.md](codex/README.md) — Codex marketplace layout, checks and submission notes

## Run the tests

```sh
bash test/run.sh
```

How it runs is picked by the environment:

- **Inside DSH** (`DSH_NODE_EXECUTABLE` set): DSH's Electron is Node and the real `@deepseek-ai/*` packages resolve as they do in the Host. **A release must pass this run.**
- **Anywhere else** (CI, a plain checkout): plain `node`, with the four `@deepseek-ai/*` packages the Host imports stood in by `test/dsh-stubs`.

The tests use local mock GitHub / Gitee servers; no real token. Tests are plain Node scripts: every `test/*.test.mjs` and `test/verify-*.mjs` runs, and `test/run.sh` fails when a script under `test/` is neither run nor listed there as a helper. CI (`.github/workflows/ci.yml`) runs the same script under V8 coverage (`bash test/coverage.sh`: **line coverage of `lib/` + `index.js` + `client.js` must stay at or above 90%**) plus two ratchets: `node test/i18n-audit.mjs` (no new UI string without an English translation) and `node test/pack-check.mjs` (the npm tarball carries what the plugin needs). When you add code, add the test that covers it; `COVERAGE_MISSED=95 bash test/coverage.sh` lists the lines each file under 95% still misses.

For Codex changes, also run the plugin tests and marketplace validator:

```sh
cd plugins/relay && npm test
cd ../.. && node codex/scripts/validate.mjs
```

The root package's `files` allowlist must continue to exclude `plugins/`, `codex/` and `.agents/`.

## Conventions

- **DCO**: every commit must be signed off — `git commit -s`.
- **Releases are a human decision**: do not bump the version or publish to npm on your own; see [docs/RELEASING.md](docs/RELEASING.md).
- No new dependencies, no build step, plain ESM JavaScript.
- UI source strings are Chinese; the client's runtime translation layer maps them to English (add both).
- Test behaviour, not implementation. Run `bash test/run.sh` before claiming success.
- **Shared modules are stored twice**: `lib/<name>.js` (DSH) and `plugins/relay/lib/<name>.js` (Codex, which is installed as a copy of that directory). Change both files and keep them identical — `test/shared-modules.test.mjs` and `codex/scripts/validate.mjs` fail on any difference. A module only the Codex host needs is listed in `CODEX_ONLY` in `codex/scripts/shared-modules.mjs`.
- Issue labels that matter: `relay-task` (shared task; hidden JSON block at the end of the body), `on hold` (do not start), `good first issue` (welcome).

## Gitee issues — API only

Creating or replying to an issue on Gitee **must use the Gitee OpenAPI v5** (or `scripts/gitee-issue.mjs`),
never computer use / browser clicking. Token = `GITEE_TOKEN` (env or `refs:` in `~/.dsh/.credentials.yaml`).
Report success only with the returned issue number/URL; on a permission error fix the token scope, don't switch to the browser.
See the `gitee-issue` skill.

## Where things live

- `index.js` — Host plugin entry: config, tools, commands, inbox, follow-ups, `/api` wiring
- `client.js` — browser plugin: right-sidebar panel, views, forms
- `lib/` — provider clients, chat service, tasks, requests, permissions, watchers, memory…
- `test/` — Node test scripts
- `docs/` — documentation
- `.agents/plugins/marketplace.json` — Codex marketplace entry
- `plugins/relay/` — Codex plugin: MCP server, skills, panel, runtime and tests
- `codex/` — Codex marketplace docs, screenshots, submission checklist and validator

## Find work / contribute

See [docs/ONBOARDING.md](docs/ONBOARDING.md). Issues: <https://github.com/dsh-relay/relay/issues> (skip `on hold`; `good first issue` ones are a good start).
