---
name: relay-setup
description: First-run setup for Relay in Codex. Check GitHub or Gitee access, choose repositories, verify the connection, and open the Relay panel.
---

# 接力 Relay 首次设置

刚安装、换机器或连接还没配好时，按这个顺序做：

1. 调用 `relay_setup action=status`，看当前 provider、账号、已配置仓库、凭据来源和本地数据目录。不要把 token 写进回复。
2. 如果没有 GitHub 凭据，请用户在本机运行 `gh auth login`，或提供 `GITHUB_TOKEN`（也可以写进 `config.token`）。Gitee 用 `giteeToken`（或 `GITEE_TOKEN`）。
3. 如果 `repos` 为空，问用户要接入哪些仓库（`owner/name`；Gitee 加 `gitee:` 前缀），再选一个频道仓库作为 `chatRepo`，然后调用 `relay_setup action=configure`。
4. 再调用一次 `relay_setup action=status` 确认连接，最后调用 `relay_panel` 在右侧打开面板。告诉用户：以后点 Codex 对话区域右上角的 **Toggle side panel**，再点右侧面板顶部的 **+**，选「接力 Relay」；也可以在任意对话里说「打开接力面板」。面板左上角是「收件箱」和「跟进」。

这一步只配置和读取。不要发评论、建 Issue、认领任务或合并 PR。
