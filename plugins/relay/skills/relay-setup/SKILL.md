---
name: relay-setup
description: First-run setup for Relay in Codex. Check GitHub or Gitee access, confirm the current project's automatic repository mapping, choose any extra repositories, verify the connection, and open the Relay panel.
---

# 接力 Relay 首次设置

刚安装、换机器或连接还没配好时，按这个顺序做：

1. 调用 `relay_setup action=status`，看当前 provider、账号、已配置仓库、凭据来源和本地数据目录。不要把 token 写进回复。`repos` 为空不代表还没设置好；项目会话里的 GitHub / Gitee 仓库不需要先写进 `repos`。
2. 调用 `relay_setup action=project_context`，看当前 Codex 线程所在目录和自动识别出的仓库。返回了 `repo`（或 `projectRepo`）时，直接告诉用户：当前项目已自动映射到 `owner/name`（Gitee 说明 Gitee），打开面板会直接显示并跟随这个仓库，不用手动添加。不要再问用户要接入哪些仓库。
3. 如果没有 GitHub 凭据，请用户在本机运行 `gh auth login`，或提供 `GITHUB_TOKEN`（也可以写进 `config.token`）。Gitee 用 `giteeToken`（或 `GITEE_TOKEN`）。
4. 只有这些情况才用 `relay_setup action=configure` 补配置：
   - 当前项目没有 GitHub / Gitee remote，或用户还要接入别的仓库：问清 `owner/name`（Gitee 加 `gitee:` 前缀）写进 `repos`，再选一个 `chatRepo` 作为没有项目上下文时的备用频道仓库；也可以用 `relay_setup action=repos` 从账号可见仓库里选，用 `action=local_repos` 扫描本地检出，或用 `action=clone_repo` 克隆到工作区根目录。用户只想在当前项目里用接力时，不要先要求配置 `repos` 或 `workspaceRoots`。
   - 用户想按仓库看项目上下文、代码放在别的根目录时，再问清根目录写进 `workspaceRoots`（可再加 `spaces` 组织团队频道）。
5. 再调用一次 `relay_setup action=status` 确认连接，最后调用 `relay_inbox_panel` 打开全局收件箱（想看频道时再调用 `relay_panel`）。告诉用户两处入口：先看 Codex 左侧栏的「接力收件箱」，没看到就点 **More → Customize sidebar** 把它固定；看频道和线程用右上角 **Toggle side panel** → **+** →「接力 Relay」。打开项目会话后再打开面板，会自动识别当前项目的 GitHub / Gitee 仓库，不用手动添加。收件箱页面打开时会立刻检查一次通知，之后每 20 秒自动检查；Codex 关闭时不会后台检查。桌面通知默认开启（系统有可用通知工具时），MCP 进程启动后会后台轮询并弹系统通知，可在面板「设置」里关闭。

这一步只配置和读取。不要发评论、建 Issue、认领任务或合并 PR。
