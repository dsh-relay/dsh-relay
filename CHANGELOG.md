# Changelog

## Unreleased
- Handoff: a task created from a discussion now keeps the original comment link, its excerpt and the acceptance condition visibly in the issue body; Relay state stays in the hidden marker. A requester can attach an ordinary GitHub / Gitee web comment to an open Agent Request, record its author and link locally, and return the answer to the original Session without editing the public thread.
- Cleanup: removed the static 找搭子 recruiting view (我的标签 stays), the shared `.pair/CONVENTIONS.md` project-conventions object (`relay_conventions`, `/api/relay/conventions*` and the Welcome conventions block; workspace memory slot `conventions` stays), and the `chatRepo` removal guard. Removed project documents, document drafting and the `relay_document` tool along with their UI, routes, storage and bundled `relay-project-document` skill; channels keep only a title, topic and comments, and adding a project no longer creates a document issue. The top-level 跟进 container is now called 收件箱 with 通知 / 任务 / Agent 请求 tabs and 我的跟进 inside 通知; Space is the outer grouping and 公会 is the GitHub/Gitee organization inside it.
- PR intent card: the Merge button, confirmation and POST are now gated on write permission for the repository (`viewerCanWrite`, or a collaborator `write` / `admin` role when repo facts are unavailable). Unknown permission fails closed, so an open PR in someone else's repository no longer offers an action GitHub will reject with 404.
- CI: a GitHub Actions workflow on every push and pull request — the whole test suite under V8 coverage with a 90% line-coverage floor, an English-copy ratchet (no new UI string without a translation) and an npm pack check; nothing to install.
- Tests: every test file runs on plain Node (the four `@deepseek-ai/*` packages stood in by `test/dsh-stubs`) as well as inside DSH; `test/coverage.sh` runs in both modes and `COVERAGE_MISSED=<percent>` lists what a file still misses; nine `coverage-*` files take line coverage from 78% to 92%; time fixtures no longer assume one time zone.
- Fixes: archive a channel under its `repo#number` key; accept `@login` in the invitation form; await permission grants in the API route; translate "等 @x 回复" whole; the pop-out dialog's labels go through the translation.
- Docs: `docs/RELEASING.md` — releases are a human decision; `AGENTS.md` and the DEV handbook describe both ways to run the tests and the coverage rule.
- Docs: update stale local package-name examples to `@dsh-relay/relay`; document all configuration fields, the Agent tools, `/relay` and `/relay-doctor`, update endpoints, comment pagination, platform/Windows notes, and onboarding prerequisites.
- Tests: `test/run.sh` now auto-discovers every `test/*.test.mjs` (including previously skipped `http-api`, `panels`, `provider-branches`, `spaces-normalize`); added `test/docs-check.mjs` for docs/package/script consistency; removed the stale `draft-chat` entry from `test/coverage.sh`.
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
- GitHub / Gitee channels, threads, inbox (通知 / 任务 / Agent 请求), tasks, Agent requests, permissions, memory, tags (我的标签).
- One-click npm update (`/api/relay/update`), pop-out thread dialog (resizable, auto-collapses when leaving the Relay tab), Gitee image proxy, cascade archive of thread conversations, and many UI refinements.
