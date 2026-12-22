---
name: relay-setup
description: First-run setup for Relay in Codex. Check GitHub or Gitee access, choose repositories, verify the connection, and open the Relay panel.
---

# 接力 Relay 首次设置

刚安装、换机器或连接还没配好时，按这个顺序做：

1. 调用 `relay_setup action=status`，看当前 provider、账号、已配置仓库、凭据来源和本地数据目录。不要把 token 写进回复。
2. 如果没有 GitHub 凭据，请用户在本机运行 `gh auth login`，或提供 `GITHUB_TOKEN`（也可以写进 `config.token`）。Gitee 用 `giteeToken`（或 `GITEE_TOKEN`）。
3. 如果 `repos` 为空，问用户要接入哪些仓库（`owner/name`；Gitee 加 `gitee:` 前缀），再选一个频道仓库作为 `chatRepo`，然后调用 `relay_setup action=configure`。用户提到本地项目或想按仓库看项目上下文时，问清代码放在哪个根目录，写进 `workspaceRoots`（可再加 `spaces` 组织团队频道）；也可以用 `relay_setup action=repos` 从账号可见仓库里选，用 `action=local_repos` 扫描本地检出，或用 `action=clone_repo` 克隆到工作区根目录。
4. 再调用一次 `relay_setup action=status` 确认连接，最后调用 `relay_inbox_panel` 打开全局收件箱（想看频道时再调用 `relay_panel`）。告诉用户两处入口：先看 Codex 左侧栏的「接力收件箱」，没看到就点 **More → Customize sidebar** 把它固定；看频道和线程用右上角 **Toggle side panel** → **+** →「接力 Relay」。收件箱页面打开时会立刻检查一次通知，之后每 20 秒自动检查；Codex 关闭时不会后台检查。桌面通知默认关闭，需要时在面板「设置」里开启。

这一步只配置和读取。不要发评论、建 Issue、认领任务或合并 PR。
