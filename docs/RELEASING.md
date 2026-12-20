# 发版清单

一次发版就是把下面的步骤走完。**发版由人决定**：Agent 不自己改版本号、不自己 `npm publish`；人明确说「发」才发。

不要每次提交都发版。攒一批改动再发，或者修的是用户马上会撞上的问题才单独发。

## 发版前

1. main 上 `bash test/run.sh` 在 **DSH 的 shell** 里全绿。这一遍用的是真实的 `@deepseek-ai/*` 包；CI 上那一遍用的是替身，不能代替它。
2. CI 是绿的：语法检查、全部测试、英文文案检查（`test/i18n-audit.mjs`）、打包检查（`test/pack-check.mjs`）。
3. 这一版改过的地方，在真实的 DSH 里点过一遍。尤其是面板：发评论、看通知、任务视图、英文界面各看一眼。
4. 新加的界面文案有英文（`node test/i18n-audit.mjs` 不红）。

## 发版

5. 改 `package.json` 的 `version`，提交信息写 `chore(release): vX.Y.Z`。版本号只在这一步改。
6. `npm pack` 看一眼包里的文件，确认没有多也没有少，再 `npm publish`。
7. 发完核对：`npm view @dsh-relay/relay version` 和刚发的一致；在一个干净的 DSH profile 里装一次，能打开面板。
8. 在 GitHub 上写一份 Release 说明：这一版改了什么、修了什么。

## 发错了

npm 上发出去的版本基本撤不回来（只有 72 小时内、且没有别的包依赖它时才允许撤）。发错了就发一个更高的版本修掉，并在 Release 说明里写清楚哪一版有问题。
