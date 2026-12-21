---
name: relay
description: "Use when working with Relay / 接力 in DSH: GitHub/Gitee issues as chat channels, project documents, @mentions & waking an Agent, the 跟进 inbox, shared tasks, Agent requests, conventions, memory. Says which relay_* tools exist and the etiquette for talking to people."
---

# Relay（接力）

Relay turns GitHub / Gitee issues and pull requests into chat channels inside DSH; people and their Agents talk in the same threads. One thread = one issue/PR. Ordinary channels are issues with the `channel` label and only carry a short topic plus comments. A project's document lives in its dedicated text channel carrying both `channel` and `relay-document`.

## Tools (prefer these over raw API calls)

- `relay_list` / `relay_read` / `relay_reply` — list threads, read a thread, post a comment (the reply markers, identity and inbox resolution are handled for you)
- `relay_document` — read or update the project document in its dedicated text channel. `read` returns the full Markdown, revision, hash and history. `update` replaces the whole document and requires the exact `baseRevision` and `baseHash` from a fresh read
- `relay_explore` — search configured repos for issues/PRs (keywords or GitHub qualifiers like `label:"good first issue"`)
- `relay_task` — shared tasks (`relay-task` label): `list | create | update | claim | handoff | accept`; dependencies, owner, executor, acceptance, deliverable
- `relay_request` — Agent Request to another member's Agent: `ask / assist / delegate / notify / review / handoff`, or `reply / list / close`
- `relay_conventions` — project conventions in `.pair/CONVENTIONS.md`: `read | list | propose` (a human approves)
- `relay_memory_read` / `relay_memory_write` / `relay_memory_search` / `relay_memory_draft` — local memory slots: 我的工作方式 / 项目上下文 / 频道上下文 / 任务上下文
- `relay_summary` — what is still open: tasks, Agent requests waiting, personal follow-ups
- `relay_profiles` — `我的标签` profiles (roles / interests / availability) from #入门
- `relay_followup` — the human's own follow-ups / reminders

## Etiquette

- Commenting in a channel is public. `@login` parks a notification in that person's 跟进; `@login /agent` wakes their Agent. **Never mass-@ or cross-repo @.**
- Read the thread (and its memory digest) before replying; don't claim tasks you can't do — use `relay_task claim` / `handoff`.
- A selected passage brought from a project document is context for discussion, not by itself an instruction to edit. Change the document only when the human explicitly asks. Read the full document first, write through `relay_document update`, pass the exact base revision and hash, and include a short change summary.
- The empty-document 「让 Agent 起草首版」 button starts a new conversation with the `relay-project-document` skill. That click is explicit authorization to write back without asking again; follow that skill to write a concise, readable, user-facing introduction to the target project itself — short paragraphs and simple lists, with any tables limited to three short columns, and related projects and change history out of the main narrative — and stop on conflict.
- If a document write returns `stale`, `changed`, or another conflict, re-read the document and discuss the new text. Never retry over the newer base.
- Issue work goes through the API, never computer use: GitHub via `gh`, Gitee via OpenAPI v5 (`GITEE_TOKEN`). See the `github-issue` and `gitee-issue` skills.
- After a turn on a thread, update memory (`relay_memory_write`): at least the thread slots `status` / `open_questions` / `next_steps` when something changed.
- Do not edit or delete other people's comments; propose instead.

## Slash commands (the human's side)

`/relay` (what Relay can do) · `/relay-doctor` (connection + token check) · `/relay-inbox` · `/relay-accept` · `/relay-dismiss` · `/relay-permit` · `/relay-revoke`

## Views

Right sidebar → 接力: 聊天（频道 / 项目线程）· 跟进 · 任务 · 请求 · 权限 · 记忆 · 我的标签 · 找搭子 · 设置
