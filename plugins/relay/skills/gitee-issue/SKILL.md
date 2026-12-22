---
name: gitee-issue
description: "Use when creating, replying to, commenting on, or verifying an issue on Gitee (gitee.com): 「在 Gitee 提 issue」「回复 Gitee issue」「Gitee 评论/附件/查 issue 是否建好」. Use the Gitee OpenAPI v5 (curl or scripts/gitee-issue.mjs) — never computer use / browser clicking on gitee.com."
---

# Gitee issues via OpenAPI v5

Never drive the Gitee website with computer use for issue work: no clicking "新建 Issue", no browser forms.
Create/reply/verify through the API and report the returned issue number + URL as the proof.

## Token

Look in this order (first non-empty wins):

1. `process.env.GITEE_TOKEN`
2. `giteeToken` in `~/.codex/relay/config.json` (or the file named by `CODEX_RELAY_CONFIG`)

Read the token only when calling the API; never print it. `scripts/gitee-issue.mjs` (at the Relay plugin root) applies the same order and does not print the token. When invoking raw `curl`, resolve the token from either source first:

Quick sanity check (prints only the login):

```sh
CFG="${CODEX_RELAY_CONFIG:-$HOME/.codex/relay/config.json}"
TOKEN="${GITEE_TOKEN:-$(node -e "try{console.log(JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).giteeToken||'')}catch{}" "$CFG")}"
curl -s "https://gitee.com/api/v5/user?access_token=$TOKEN" | head -c 200
```

No token → say so and stop. A permission error means the token lacks the `projects` / `issues` scope:
fix the token (https://gitee.com/profile/personal_access_tokens). **Do not fall back to the browser.**

## Create an issue

Helper (in the Relay plugin root, `scripts/gitee-issue.mjs` — also copy it into any project):

```sh
node <relay-plugin-root>/scripts/gitee-issue.mjs create --repo owner/repo --title "标题" --body "正文" [--labels bug]
```

Or raw curl — Gitee takes the repo name in the form field `repo`:

```sh
curl -s -X POST "https://gitee.com/api/v5/repos/$OWNER/issues" \
  -d "access_token=$TOKEN" -d "repo=$NAME" \
  -d "title=$TITLE" --data-urlencode "body=$BODY"
# → { "number": "I9ABCD", "html_url": "https://gitee.com/owner/repo/issues/I9ABCD", ... }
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
Write the actual API error text in your reply.
