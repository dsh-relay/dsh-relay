# AGENTS.md

Instructions for coding agents working on the Codex plugin.

## Scope

This directory is the Codex host plugin. The DSH plugin stays at the repository root. Both hosts share Relay's object model, GitHub / Gitee behaviour and local data formats, but their host adapters are separate.

Read [README.md](README.md) for the Codex surface and [codex/README.md](../../codex/README.md) for marketplace layout and submission checks. The root [AGENTS.md](../../AGENTS.md) still applies unless a rule here is more specific.

## Run the checks

```sh
npm test
cd ../.. && node codex/scripts/validate.mjs
```

The plugin uses plain Node ESM, has no build step and adds no dependencies. Keep the portable manifests (`plugin.json`, `mcp.json`) and legacy Codex compatibility files (`.codex-plugin/plugin.json`, `.mcp.json`) aligned when a manifest field changes.

## Conventions

- UI source strings are Chinese; add their English translations in the panel's runtime translation table.
- Add behaviour tests under `test/`. MCP calls, panel state and local persistence should be tested through their public behaviour.
- The model-facing tool descriptions and `skills/relay/` are part of the product surface. Change them together when a tool or workflow changes.
- Version bumps and releases are human decisions. Do not publish or bump a version unless the user asks.
- Commit sign-off follows the root DCO rule (`git commit -s`).
- A file in `lib/` that also exists at the repository root is a copy of the root file. Change both and keep them identical; the validator fails on any difference. A module only this host needs is listed in `CODEX_ONLY` in `codex/scripts/shared-modules.mjs`.
