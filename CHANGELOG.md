# Changelog

## Unreleased
- Docs: update stale local package-name examples to `@dsh-relay/relay`; document all configuration fields, all 14 Agent tools, `/relay` and `/relay-doctor`, update endpoints, comment pagination, platform/Windows notes, and onboarding prerequisites.
- Tests: `test/run.sh` now auto-discovers every `test/*.test.mjs` (including previously skipped `http-api`, `panels`, `provider-branches`, `recruit`, `spaces-normalize`); added `test/docs-check.mjs` for docs/package/script consistency; removed the stale `draft-chat` entry from `test/coverage.sh`.
- Packaging: npm `files` now publishes the public docs linked from the README and excludes internal `docs/superpowers`, `docs/preview` and `docs/issues`.
- Scripts: `scripts/gitee-issue.mjs` sends `access_token` as a query parameter for GET requests, honours `DSH_HOME`, and is importable for tests; the `gitee-issue` skill documents the credential fallback.
- Docs: fix broken relative links in ONBOARDING/CONTRIBUTING, align OBJECT-MODEL Inbox wording and the DEV handbook with the actual test environment and `client.js` size.
- Pop-out thread window: follow DSH's `body[data-ds-dark-theme]` attribute (including live theme changes) instead of the OS `prefers-color-scheme` media query.

## 0.1.17
- Bundled `relay` usage skill (tools, etiquette, commands, views).
- New slash commands: `/relay` (help) and `/relay-doctor` (connection, repos, token availability).
- `github-issue` + `gitee-issue` bundled skills and a permanent rule: create/reply/verify issues via API, never computer use.

## 0.1.16
- `github-issue` skill; the API-only rule now covers GitHub and Gitee.
- All `skills/*/SKILL.md` are registered from the plugin package.

## 0.1.15
- `gitee-issue` skill + `scripts/gitee-issue.mjs` shipped inside the plugin; Gitee API-only rule.

## 0.1.14 and earlier
- GitHub / Gitee channels, threads, inbox (跟进), tasks, Agent requests, permissions, memory, conventions, tags (我的标签), 找搭子 (recruiting posts).
- One-click npm update (`/api/relay/update`), pop-out thread dialog (resizable, auto-collapses when leaving the Relay tab), Gitee image proxy, cascade archive of thread conversations, and many UI refinements.
