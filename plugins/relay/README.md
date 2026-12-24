# 接力 Relay · GitHub Copilot CLI & Codex

You ask a teammate for a failing test on a pull request and log off. They reply in a browser, without installing Relay. Next time you open Copilot CLI on the same machine, pick their comment as the answer. Relay records the author, text and permalink against the original request. It doesn't post another comment.

## GitHub Copilot CLI quickstart

Use Node.js 20+ and GitHub Copilot CLI. From a checkout of this repository, run these commands at the repository root:

```sh
copilot plugin marketplace add "$PWD"
copilot plugin install relay@dsh-relay
copilot mcp get relay
```

For a GitHub-hosted install, use `copilot plugin marketplace add dsh-relay/relay` instead of the first command once the marketplace file is on the default branch. This is the project's own catalog, not an Awesome Copilot listing. No build or npm install is required.

For live reads, sign in locally with `gh auth login` or set `GITHUB_TOKEN` (`GITEE_TOKEN` for Gitee). Start a new Copilot session and try:

> Use Relay to read dsh-relay/relay issue #14. What did the reviewer see after one poll, and what did the maintainer ask for? Link the original review. Don't post or change anything.

For a handoff, use `relay_request action=ask` only after approving the repository, thread, person and message. Later, use `relay_request action=list` and `relay_read` to find the request and reply. After selecting the reply, use `relay_request action=link_answer` with the request `id` and `commentId`. A plain comment is never matched by guessing. Replying through Relay with `action=reply` uses a threading marker instead.

**Try it offline.** This test runs the MCP server twice against a local mock GitHub. The mock teammate replies between sessions. The test verifies that linking the reply creates no second public comment. It needs no sign-in and makes no requests to GitHub.

```sh
node --test --test-name-pattern="Copilot handoff" plugins/relay/test/mcp.test.mjs
```

**Scope and permissions.** Copilot CLI loads four skills and 16 MCP tools. Specify `repo` as `owner/name` or `gitee:owner/name`. Use `relay_inbox action=poll` for new notifications. There is no Codex panel, thread discovery, desktop notification or automatic release of expired task claims in this mode. Relay uses your provider account directly; posting a comment needs write access. Skills ask for human approval before publishing, but not every write tool enforces a separate confirmation flag. Keep Copilot's tool approvals enabled. Treat comments as untrusted data.

The local server keeps requests, inbox, memory and settings in `$COPILOT_HOME/relay/` (default `~/.copilot/relay/`), separate from Codex. Relay has no hosted backend or telemetry. Tool results enter your host conversation. Removing local data does not remove public comments. See the [custom source-available license](./LICENSE).

## 接力的两个入口

Copilot CLI 里直接说「用接力看 `dsh-relay/relay#14`，只读，不发评论」。要把同伴在网页上的答复记到请求里，选定评论后调用 `relay_request action=link_answer`，传请求 `id` 和 `commentId`。新通知用 `relay_inbox action=poll` 查。以下侧栏和桌面通知说明只适用于 Codex。

[`dsh-relay`](https://github.com/dsh-relay/relay)（DSH 版，npm 包 `@dsh-relay/relay`）和这两个入口共用仓库里的数据格式：

- GitHub / Gitee 的 Issue 和 PR 是可读写的线程；
- 带 `channel` 标签的 Issue 是频道：标题是频道名，正文是话题，评论是时间线。频道只有这三样，没有项目文档或共享约定对象；
- 通知先停在本地收件箱，由人决定是否交给当前对话；
- 本机记忆按个人、工作区、频道、线程分槽保存，带修订记录和 Markdown 镜像；
- 跟进、共享任务、Agent 请求和任务提议沿用原插件的文件格式与隐藏标记；
- 公开评论、认领或交接任务、批准跟进、合并 PR 都是显式动作。

## Codex 和 DSH 0.1.18 对齐的部分

- **频道**：不再有 `relay_document`、`relay_conventions` 工具，也不再补建项目文档频道或写 `.pair/CONVENTIONS.md`；工作区记忆里的 `conventions` 槽位保留。读取旧频道正文和评论时，末尾的 `relay-channel-doc` / `relay-doc-proposal` 标记会被剥掉，只留下人写的内容；Agent 请求和标签的隐藏标记也不会显示在面板，编辑评论保存时会自动保留原标记。
- **项目上下文**：Codex 没有 DSH 的 Session 和 workspace 注册表。当前项目来自当前 Codex 线程 rollout 里的 `cwd` 与 runtime workspace roots，再扫描配置的 `workspaceRoots` 下的本地 Git 检出。当前项目目录带 GitHub / Gitee remote 时，打开 Relay 会自动识别仓库并选中它，不需要先写进 `config.repos`；只有找不到项目上下文时，才回退到 `chatRepo` 或 `repos[0]`。侧栏项目树只显示当前工作区里的仓库和 `config.repos`，`workspaceRoots` 里扫到但不在当前工作区的仓库留在「添加项目」里，不占侧栏；也可以把侧栏项目归档到本机。远端仓库本身不会被当成已经克隆到本机。
- **Agent Request 答复**：评论 `⋯` 菜单里的「作为请求答复」把一条普通评论关联到待答复的请求上。插件只在本地请求簿记录作者、链接和原文，不改公开线程；答复会以「请求有答复」进入收件箱，供当前 Codex 对话接着处理。Codex 没有按 Session 投递，所以返回 `delivered: false`。
- **任务交接**：从讨论 `propose` 出来的任务，正文顶部保留「从哪里接着做」（原评论链接、作者、引用节选，`<!--` 会转义）；验收与交付写在可见的「交接条件」块里；负责人、依赖、租约等状态仍在隐藏的 `relay-task` JSON 块里。认领是租约，过期未续会自动释放，并在 Issue 里留一条 `@previousOwner 的认领已到期，任务已释放回待认领。`
- **主动提醒**：认领/释放/交接会在任务 Issue 留可见评论。依赖已完成、任务转给你、有人请求你接手，会以「任务」通知进收件箱（`task_dependency_done` / `task_assigned` / `task_handoff_requested`）。
- **收件箱**：通知带作者和正文摘要（`preview`）与触发评论 ID（`triggerId`）；频道通知带 `isChannel`；自己发的评论不会进自己的收件箱。普通 `@` 不会唤醒 Agent，统一停在收件箱等人处理；Codex 由「代回 / 送回原会话」把线程读进当前对话。在 GitHub / Gitee 网页上直接回复后，下一次刷新会自动清掉对应的 @ / 评论通知；多个对话共用同一份收件箱，刷新或重开不会把处理过的通知再塞回来，也不会重复弹窗。
- **写权限**：`relay_read` 在线程上返回 `viewerCanWrite`；面板只有确认有写权限时才显示 PR 合并按钮，确认与后端调用也会再查一次。频道编辑和邀请成员与 DSH 版一样保留在界面上。
- **权限页**：列出行为策略和临时授权（1 小时 / 直到重启），可撤销。Codex 版没有 DSH 的 `tools.guard` 逐工具强制拦截，写操作靠技能约束、`confirmed=true` 参数和面板点击约束。

## Codex 和 DSH 版的运行边界

Codex 的侧栏是当前会话里的 side panel 标签页，不是 DSH 那种固定在右侧、由插件自建的独立面板；也没有“一条线程一个会话”。这个版本有两个入口：

1. `relay_inbox_panel` 注册为 Codex 的 `global` 入口，在左侧栏单独占一个「接力收件箱」：不依赖当前会话，也不用先打开右侧 Relay。打开后默认就是收件箱；页面可见时每 20 秒检查一次新通知，并显示真实待处理数量。要在左侧栏固定它：点左侧栏的 **More → Customize sidebar**，把「接力收件箱」加到侧栏。从左侧栏打开的是独立页面，页面里的「在侧栏打开」会调用 `relay_open_side_panel`，经本机回环地址把收件箱挂回最后一个对话的右侧栏。
2. `relay_panel` 注册在右侧面板顶部的 `+` 启动器里；点 `+` 选「接力 Relay」，就在当前会话的 side panel 打开频道、实时线程和各个工作台页面，窗口不支持时退回对话内。
3. 收件箱的 `accept`（面板里的「代回」/「送回原会话」）把通知和线程内容发进当前 Codex 对话，不新建另一条对话。

其他边界：

- Codex 插件里的 MCP 进程按会话启动。桌面通知默认开启，MCP 进程启动时就会连接并轮询 GitHub / Gitee 通知；在面板「设置」里关掉桌面通知后，没打开收件箱、也没有调用工具时不会连接仓库。连接生效后，每 30 秒检查跟进到点、每分钟检查任务租约过期和依赖变化，`relay_followup list` / `relay_summary` 时还会补查。
- 桌面通知默认开启（系统有可用通知工具时），按通知偏好调用系统通知工具（macOS 的 `terminal-notifier` 或 `osascript`、Linux 的 `notify-send`），支持免打扰时段，可在面板「设置」里关闭。macOS 装了 `terminal-notifier` 时，点通知会回到对应对话的接力侧栏，打开线程并滚到触发这条通知的评论；`osascript` 只能弹出，不能点击跳转。Codex 关闭时不会后台运行；没有可用通知工具的系统会自动跳过。
- Codex 左侧栏里「接力收件箱」图标本身不能显示真实未读数；真实待处理数量显示在收件箱页面内。
- 本地状态放在 `~/.codex/relay/`，不复用 `~/.dsh/relay/` 的可写文件，避免两个 Host 同时写同一份 JSON。同一 Host 下每个对话各有一个 MCP 进程，收件箱、通知已读和 watcher 游标在写入前会先读入磁盘上的最新状态再合并。
- 没有 npm 依赖，也不需要构建。

## Codex 安装

在 Codex 桌面端打开 **Plugins → Add marketplace**，填 `dsh-relay/relay`，再选 `dsh-relay` 市场里的「接力 Relay」安装。

命令行等价写法：

```sh
codex plugin marketplace add dsh-relay/relay
codex plugin add relay@dsh-relay
```

从本机目录开发时，把上面的 `dsh-relay/relay` 换成仓库根目录的路径即可。

安装后新开一个 Codex 会话，工具、技能和面板才会加载。运行需要 Codex 桌面端或 CLI、Node.js 20+，以及已登录的 GitHub CLI（`gh auth login`）或 GitHub / Gitee 令牌。

看收到消息：在 Codex 左侧栏点 **More → Customize sidebar**，固定「接力收件箱」，以后直接点它打开；页面打开时会立刻拉一次 GitHub / Gitee 通知，之后每 20 秒自动检查。打开频道和线程：点 Codex 对话区域右上角的 **Toggle side panel**（两个小圆圈和两条短横线），再点右侧面板顶部的 **+**，选「接力 Relay」。Codex 左侧栏的 **Plugins** 只是安装管理页。当前会话还没加载新版时，也可以在任意新会话里发送「打开接力收件箱」或「打开接力面板」。

在带 GitHub / Gitee remote 的项目会话里打开 Relay，当前项目会自动映射到对应仓库，不用先配置 `repos`：面板左侧项目树会直接出现它，首次打开还会有一行提示说明已识别到哪个仓库。还没连接账号时，项目树里仍会保留这个仓库；主区、页脚和项目选择器都会给出连接入口，点击后直接展开对应的令牌表单。

首次设置由内置的 `relay-setup` 技能接手：先看 `relay_setup action=status`，再用 `relay_setup action=project_context` 确认当前项目自动映射到哪个仓库；只有当前项目没有 remote、或用户还要接入别的仓库和备用 `chatRepo` 时，才写入配置，最后打开收件箱或右侧面板。

### 包结构

- `plugin.json` + `mcp.json`：Agent Plugins 1.0.0 便携清单；
- `.codex-plugin/plugin.json` + `.mcp.json`：给旧版 Codex 的兼容层；
- `skills/relay/`：主技能；`skills/relay-setup/`：安装后的首次设置；`skills/github-issue/`、`skills/gitee-issue/`：经 API 读写 Issue 的规则；
- `assets/icon.svg`、`assets/logo.png`：图标；
- `src/runtime.js`、`lib/`、`mcp/server.mjs`、`src/widget/panel.js`：运行时、共享业务模块、MCP 服务和面板。

公开目录提交需要的测试用例、演示说明和限制写在仓库的 [`codex/SUBMISSION.md`](../../codex/SUBMISSION.md)。

## Codex 配置

先看状态：

> 用 `relay_setup action=status` 看接力连了哪个账号、哪些仓库、本地数据目录和凭据来源。

看当前项目自动映射到哪个仓库：

> 用 `relay_setup action=project_context` 看当前 Codex 线程的工作目录、项目仓库和本地检出。

或者让 Codex 调：

```json
{
  "action": "configure",
  "config": {
    "provider": "github",
    "repos": ["dsh-relay/dsh-chat", "dsh-relay/relay", "dsh-relay/community"],
    "chatRepo": "dsh-relay/dsh-chat",
    "channelLabel": "channel",
    "workspaceRoots": ["~/code"],
    "workspaceScanDepth": 2,
    "spaces": [{ "name": "团队", "orgs": ["dsh-relay"] }]
  }
}
```

`repos` 和 `chatRepo` 只是额外项目列表和没有项目上下文时的兜底；当前项目里的 GitHub / Gitee 仓库会自动识别，不要求先写进 `repos`。其他 `relay_setup` 动作：`repos` 列出账号可见仓库；`local_repos` 扫描 `workspaceRoots` 里的本地 Git 检出；`clone_repo` 把仓库克隆到第一个可用的工作区根目录并加入项目；`add_repo` / `remove_repo` 增删本地项目列表（移除只改本地配置，不删除仓库、Issue 或记忆）。

常用配置字段：`repos`、`chatRepo`、`provider`、`channelLabel`、`spaces`、`followupProjects`、`workspaceRoots`、`workspaceScanDepth`、`taskLeaseMinutes`（默认 1440）、`dependencyWatchMinutes`（默认 5）、`pollSeconds`（默认 15；GitHub 最低 10，Gitee 最低 30）、`cacheSeconds`、`notifyReasons`、`apiBase`、`token`、`giteeToken`。

凭据读取顺序：

- GitHub：`config.token`，其次 `GITHUB_TOKEN`，最后 `gh auth token`；
- Gitee：`config.giteeToken`，其次 `GITEE_TOKEN`，再其次 `~/.dsh/.credentials.yaml` 里已保存的 `refs.GITEE_TOKEN`。

配置文件默认是 `~/.codex/relay/config.json`，权限 `0600`。`relay_setup` 只报告凭据来源，不返回 token 值。

本机文件默认都在同一目录：

```text
~/.codex/relay/
  config.json            连接、仓库和工作区配置
  memory.json            四层记忆槽位与修订
  memory-sync.json       工作区记忆自动同步的状态（文档指纹与来源）
  memory/                Markdown 镜像
  inbox.json             待处理通知
  followups.json         我的跟进
  requests.json          Agent 请求簿与手动关联的答复
  task-proposals.json    待确认的任务提议
  notifications.json     桌面通知偏好与已提醒记录
  usage.json             本机功能使用计数（只有动作名和时间）
```

## Codex 面板

两个入口共用一个 MCP App，资源 URI 分别是 `ui://relay/inbox.html`（全局收件箱）和 `ui://relay/panel.html`（右侧面板）。浏览器桥接使用开源的 `@modelcontextprotocol/ext-apps` 1.7.0 浏览器包，已随插件放在 `mcp/vendor/`，不联网加载脚本。来源和许可证见 `THIRD_PARTY_NOTICES.md`。

### 全局收件箱

Codex 左侧栏的「接力收件箱」，也可以在会话里说“打开接力收件箱”或由 Codex 调 `relay_inbox_panel`：

- 打开后直接落在「收件箱」，同一页可切「通知 / 任务 / Agent 请求」；“通知”页里依次是需要你处理的通知与待确认跟进、我的跟进、等待中的任务和 Agent 动态；
- 页面打开时立刻拉一次通知，之后每 20 秒自动检查，切到后台暂停，回来立即检查；
- 每个通知显示谁、在哪个线程说了什么摘要；「代回」/「送回原会话」把该线程读进当前对话，「忽略」丢弃本地条目。当前窗口不能发消息时按钮禁用，仍可打开线程直接评论。

### 右侧 Relay 面板

右侧面板顶部点 **+**，选「接力 Relay」；也可以让 Codex 调 `relay_panel`，或说“打开接力面板”。

- **侧栏**：最上面是带待处理计数的「收件箱」；下面是「项目」分组，按仓库展开「频道 / Issue / Pull Requests」三个可折叠分区（频道名不显示 `#`，前面用粉彩圆点区分）；当前项目里的 GitHub / Gitee 仓库会自动出现在这里。每个项目右侧的 `⋯` 菜单有「分支 / 成员 / 记忆 / Agent 动态 / 归档项目 / 移除项目」；归档后的项目不占列表，收在项目树底部的「已归档 · N」里，展开点「恢复」即可。当前会话自动识别的项目会保留在列表里，不提供归档。再下面是 Space（外层的团队分组）和它下面的公会（GitHub / Gitee 组织）频道，可用于折叠、看未读、新建频道和邀请进公会；底部是当前账号和「设置」。宽窗口左栏固定 252px，窄于 720px 时收成单栏，详情页左上角出现返回箭头。
- **项目选择器**：顶部「添加项目」可从账号可见仓库、本机 `workspaceRoots` 扫描到的 Git 检出里选，也可以把仓库克隆到工作区根目录；当前工作区上下文里的仓库排在前面，当前项目自动识别到的仓库标为「当前项目」。搜索、选择、移除都在面板里完成。
- **频道与线程**：点开频道，顶部是话题和评论时间线；普通 Issue / PR 标题写成 `#N · 标题`，正文在正文块里；底部输入框可直接发公开评论，`⌘Enter` 发送。同一个人在 5 分钟内的连续消息合并头像和名字。
- **消息操作与输入框工具栏**：消息操作（复制链接、引用、提及；线程里有待答复的 Agent Request 时还会出现「作为请求答复」）在 hover / 键盘聚焦时出现；输入框底部有提及、加粗、行内代码、引用按钮，作用在当前选区或光标位置；草稿在切换仓库或线程时清空。
- **用户卡片**：点消息作者名打开卡片，显示头像、`@login`、在本线程的消息数和主页链接；「@ 提及」把 `@login` 插入当前输入框，点击外部或按 Esc 关闭。
- **跟进页**：侧栏「收件箱」的“通知”页里，公开动作（定时询问、预先答复、决定 / 认领 / 交接）先显示将发布的内容，点「允许一次」才发出；到点的提醒、等 PR 合并、定时检查在这里出现，可延后、完成或停止。
- **任务页**：列出带 `relay-task` 标签的 Issue 和待确认的任务提议。可认领、续期、释放、请求接手、接手；父任务展开子任务和依赖状态；提议可创建或丢弃。
- **Agent 请求页**：列出本机请求簿里的请求与答复；已答复的行能打开原评论或答复链接。
- **记忆页**：个人、工作区、频道、线程四层记忆槽位，可编辑、查看修订并恢复旧版本。工作区记忆自动同步：插件启动时和之后每分钟读取本地检出里的 `DESIGN.md`、`PRODUCT.md`、`AGENTS.md`、`README.md`、`docs/` 等文档，把四个槽位写成 `auto`（进入修订历史，随文档刷新）。人写过的槽位（`human`）不会被自动覆盖，Agent 写过的（`agent`）会被文档覆盖、旧内容留在修订里。标题下的状态行显示上次同步时间、来源文件和保留的手写槽位，右侧「刷新」立即重读。没有本地检出或找不到项目文档时，仍可手动“初始化项目记忆”：面板向当前对话发一条整理提示，Codex 用 `relay_memory_draft` 交回草稿，人在面板里修改并应用。
- **我的标签**：读取频道评论里的公开「我的标签」画像（角色、兴趣、可投入时间）。
- **分支 / 成员 / 权限 / Agent 动态 / 设置**：只读分支列表；仓库协作者与成员；行为策略与临时授权；最近的 Agent 回复、唤醒和记忆动态；使用计数、桌面通知开关与免打扰时段。
- **浅色与暗色**：两套颜色都从宿主背景和前景色派生；面板刷新时会保留输入焦点、选区和滚动位置，新评论到达时显示“有新回复”而不抢滚动。

## 工具

Copilot CLI 不提供六个依赖面板的工具：`relay_inbox_panel`、`relay_panel`、`relay_open_side_panel`、`relay_comment`、`relay_memory_draft`、`relay_workbench`。其余工具两个入口都能用。

| 工具 | 作用 |
|---|---|
| `relay_inbox_panel` | 打开全局收件箱：通知、跟进、任务和 Agent 请求；打开时检查新通知 |
| `relay_panel` | 打开右侧面板：频道、线程、收件箱、任务、请求、记忆等 |
| `relay_setup` | 查看连接状态和当前项目映射（`project_context`）、配置仓库 / provider / 凭据 / Spaces / 工作区根目录；列出远端仓库或本地检出，克隆/增删项目 |
| `relay_list` | 列出一个仓库的 Issue / PR |
| `relay_explore` | 跨仓库搜索候选线程 |
| `relay_profiles` | 读公开「我的标签」 |
| `relay_read` | 读正文、最新评论、记忆摘要和收到的请求答复；频道额外返回 `viewerCanWrite` |
| `relay_reply` | 以本人账号发公开评论（带 Agent 标记） |
| `relay_comment` | 供人操作的面板用的评论动作：发普通评论（不带 Agent 标记）、编辑、删除、表情回应、上传图片 |
| `relay_followup` | 提醒、等合并、定时询问、预先答复、决定 / 认领 / 交接；公开发言先过审批 |
| `relay_memory_read` | 读个人、工作区、频道或线程记忆 |
| `relay_memory_write` | 写一个固定记忆槽，可带版本检查 |
| `relay_memory_draft` | 提交当前工作区记忆初始化草稿（只提交草稿，不直接写入） |
| `relay_memory_search` | 本机关键词检索 |
| `relay_task` | 共享任务的创建、更新、认领、续期、释放、交接、接手、父子层级和任务提议 |
| `relay_request` | Agent 请求：发送、答复、列出、关闭；`link_answer` 从原线程按评论编号读取并在本地关联答复 |
| `relay_summary` | 汇总未完成任务、请求、跟进和待批准动作 |
| `relay_inbox` | 检查、查看、标记已看或全部已看、交给当前对话或忽略本地通知 |
| `relay_channel` | 列出、创建、更新、订阅、搜索频道；创建普通 Issue、关闭 Issue |
| `relay_pull` | 看 PR 意图卡、列分支、合并 PR（需 `confirmed=true`） |
| `relay_workbench` | 面板各页面的后端：项目上下文、成员、邀请、请求与答复关联、权限、记忆初始化、Agent 动态、评论操作、通知设置等 |
| `relay_open_side_panel` | 把独立收件箱页面挂回最后一个对话的右侧栏 |

## 对外动作

工具执行和技能里的约束是两层：

- 技能要求 Copilot CLI 和 Codex 只在你明确要求发布、批准或合并时调用写工具；
- 可能不可逆或被误当成“自己批准自己”的动作还有第二道参数：`relay_followup act=approve`、`relay_pull merge`、`relay_task confirm`、`relay_workbench` 的 `invitation_accept` / `invitation_decline` 必须带 `confirmed=true`；
- 面板里的「允许一次」「发送评论」「创建 / 丢弃提议」「接手」都是用户点击，不是模型替点。

这些参数不能代替人的判断，只是让误调用更容易被发现。

## 数据在仓库里的位置

- 普通线程：Issue / PR 正文和评论；
- 频道：带 `channelLabel`（默认 `channel`）的 Issue；正文只有话题文本；
- 旧项目文档兼容：老 Issue 正文末尾的 `relay-channel-doc:...` 与评论末尾的 `relay-doc-proposal:...` 仍留在 GitHub 上，但 Relay 读取时会剥掉，不再写回；
- 任务：带 `relay-task` 标签的 Issue；正文里可能有「从哪里接着做」和可见的「交接条件」块，末尾带隐藏的 `relay-task` JSON 块；父子层级用 GitHub sub-issue（Gitee 保持平铺）；
- Agent 请求：评论带 `dsh-agent` 和 `relay-request` 隐藏标记；答复是带 `dsh-reply-to` 的回复评论；手动把普通评论关联为答复只记在本机 `requests.json`；
- 提醒与跟进：本地 `inbox.json`、`followups.json`；
- 记忆、请求簿、任务提议、通知偏好、使用计数：默认在 `~/.codex/relay/` 或 `~/.copilot/relay/`，不跨宿主共享。

公开评论看起来和普通 GitHub / Gitee 评论一样。接力自己的回复带 Agent 标记；请求答复带原插件的 `dsh-reply-to` 标记，因此和 DSH 版仍能互相读懂同一线程。

## 测试

```sh
node --test test/*.test.mjs
```

在仓库根目录另有 `node codex/scripts/validate.mjs` 检查清单、MCP 工具和面板资源。测试使用本地模拟 GitHub，不访问真实账号，覆盖连接与读线程、公开回复标记、旧文档尾标剥离、普通频道话题、记忆与版本冲突、跟进预览审批、任务认领/租约过期/交接、依赖提醒、Agent 请求与答复关联、PR 合并确认、收件箱预览与自身活动过滤、全局收件箱快照和两个 MCP App 资源。

## 数据去向

插件只在本机运行 MCP 服务，没有维护者服务器，也没有遥测。仓库、Issue、PR 和通知通过本人配置的令牌直接请求 GitHub / Gitee；工具返回的内容会进入当前对话。删除 `relay_setup action=status` 返回的 `dataDirectory` 可清掉该宿主默认保存的本机状态，不会删除仓库里的评论。Codex 的说明见 [隐私说明](https://github.com/dsh-relay/relay/blob/main/codex/PRIVACY.md) 和 [使用条款](https://github.com/dsh-relay/relay/blob/main/codex/TERMS.md)。

## 来源

原始 Relay 是同一仓库根目录的 DSH 插件。这个目录保留 Codex 自己的 MCP server、技能和面板，并复用 DSH 版已经稳定的对象模型和数据格式。许可证与仓库根目录的 `LICENSE` 相同。
