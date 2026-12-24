---
name: gitee-issue
description: "Use when creating, replying to, commenting on, or verifying an issue on Gitee (gitee.com): 「在 Gitee 提 issue」「回复 Gitee issue」「Gitee 评论/附件/查 issue 是否建好」. Use the Gitee OpenAPI v5 (curl or scripts/gitee-issue.mjs) — never computer use / browser clicking on gitee.com."
---

# Gitee issues via OpenAPI v5

Never drive the Gitee website with computer use for issue work: no clicking "新建 Issue", no browser forms.
Create/reply/verify through the API and report the returned issue number + URL as the proof.

## Token

Use `relay_setup action=status` to check the signed-in account. Never print a token or copy it from another host. The helper uses `GITEE_TOKEN` before the current host's Relay config. In a Copilot shell without plugin variables, require `GITEE_TOKEN` instead of falling back to Codex configuration. Before posting, confirm the repository, issue and exact text with the user.

No token → say so and stop. A permission error means the token lacks the `projects` / `issues` scope:
fix the token (https://gitee.com/profile/personal_access_tokens). **Do not fall back to the browser.**

## Create an issue

Helper (run it from the installed plugin, alongside its `src/` directory):

```sh
node <relay-plugin-root>/scripts/gitee-issue.mjs create --repo owner/repo --title "标题" --body "正文" [--labels bug]
```

Success = a returned `number` (e.g. `I9ABCD`); give the `html_url` to the user.

## Reply / comment

```sh
node <relay-plugin-root>/scripts/gitee-issue.mjs comment --repo owner/repo --number I9ABCD --body "回复"
# raw: POST https://gitee.com/api/v5/repos/{owner}/{repo}/issues/{number}/comments
```

## Verify it really exists

```sh
node <relay-plugin-root>/scripts/gitee-issue.mjs check --repo owner/repo --number I9ABCD
# GET https://gitee.com/api/v5/repos/{owner}/{repo}/issues/{number} → number/state/title/html_url
```

Failures to report instead of "done": no token, 401/403 (scope), 404 (wrong repo/number), network error.
Report the API error without credentials or token-bearing URLs.
