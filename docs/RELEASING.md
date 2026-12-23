# 发版清单

一次发版就是把下面的步骤走完。**发版由人决定**：Agent 不自己改版本号、不自己打 tag、不自己 `npm publish`；人明确说「发」才发。

不要每次提交都发版。攒一批改动再发，或者修的是用户马上会撞上的问题才单独发。

## 一次性配置

第一次用 CI 发版之前，三件事：

1. npm 建一个 automation token（Access tokens → Automation），放进仓库 **`npm` 环境的 secret**，名字 `NPM_TOKEN`。放环境里，不放仓库级 secret：只有 publish 那个 job 拿得到。
2. Settings → Environments → `npm` → Required reviewers，加一个人。不加的话，tag 一推就直接发，没有第二次确认。
3. 推 `.github/workflows/` 下的文件需要带 `workflow` scope 的凭据，或者在网页上改。

## 发版前

1. main 上 `bash test/run.sh` 在 **DSH 的 shell** 里全绿。这一遍用的是真实的 `@deepseek-ai/*` 包；CI 上那一遍用的是替身，不能代替它。
2. CI 是绿的：语法检查、全部测试、英文文案检查（`test/i18n-audit.mjs`）、打包检查（`test/pack-check.mjs`）。
3. 这一版改过的地方，在真实的 DSH 里点过一遍。尤其是面板：发评论、看通知、任务视图、英文界面各看一眼。
4. 新加的界面文案有英文（`node test/i18n-audit.mjs` 不红）。

## 发版

5. 改 `package.json` 的 `version`，在 `CHANGELOG.md` 顶部加一行 `## X.Y.Z`（不带 `v`），下面写这一版改了什么。提交信息写 `chore(release): vX.Y.Z`。版本号只在这一步改。
6. `npm pack` 看一眼包里的文件，确认没有多也没有少。
7. 打 tag 并推上去：`git tag vX.Y.Z && git push origin vX.Y.Z`。
8. Actions 里的 `Release` 先跑同一套检查（就是 CI 那个 workflow），再停在 `npm` 环境等审批。人点 approve，发布才继续。
9. 发完核对：`npm view @dsh-relay/relay version` 和刚发的一致；在一个干净的 DSH profile 里装一次，能打开面板。
10. 在 GitHub 上写一份 Release 说明：这一版改了什么、修了什么。

## 为什么只有 publish 挂 environment

GitHub 会给每个带 `environment:` 的 job 记一条 deployment。CI、issue 自动化这类每次事件都跑的 job 都不挂，Deployments 页才只剩真正的发版记录；要看某次发布改了什么，用两个 tag 之间的 compare，别翻那页。

Codex 插件的版本（`plugins/relay/plugin.json` 里的 `0.2.10`）是另一条线，走仓库安装，不进 npm 发版。

## 发错了

npm 上发出去的版本基本撤不回来（只有 72 小时内、且没有别的包依赖它时才允许撤）。发错了就发一个更高的版本修掉，并在 Release 说明里写清楚哪一版有问题。
