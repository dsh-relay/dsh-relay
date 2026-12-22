---
name: github-issue
description: "Use when creating, replying to, commenting on, or verifying an issue on GitHub (github.com): 「在 GitHub 提 issue」「回复 GitHub issue」「GitHub 评论/查 issue 是否建好」. Use the gh CLI / GitHub REST API — never computer use or browser clicking."
---

# GitHub issues via the API (gh CLI / REST)

Never drive github.com with computer use for issue work: no clicking "New issue", no browser forms.
Create / reply / verify through the API and report the returned issue number + URL as proof.

## Auth

`gh` is already logged in (check with `gh auth status`). The token can also come from `GITHUB_TOKEN` (env or `token` in `~/.codex/relay/config.json`, or `CODEX_RELAY_CONFIG` if set) for raw REST calls. Read the token only when calling the API; never print it.

## Create an issue

```sh
gh issue create -R owner/repo --title "标题" --body "正文" [--label bug]
# → https://github.com/owner/repo/issues/42   (success = this URL / number)
```

Or REST: `POST https://api.github.com/repos/{owner}/{repo}/issues` with `title`, `body`.

## Reply / comment

```sh
gh issue comment 42 -R owner/repo --body "回复"
# REST: POST https://api.github.com/repos/{owner}/{repo}/issues/42/comments
```

## Verify it really exists

```sh
gh issue view 42 -R owner/repo --json number,state,title,url
```

## When it fails

- 401/403 → check the token scope (`repo` / `public_repo` / `issues`) or `gh auth status`; **do not switch to the browser**.
- 404 → wrong repo or number.
- Write the real API error into your reply; never claim success without a returned number/URL.
