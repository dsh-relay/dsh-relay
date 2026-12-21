# 接力 Relay · Codex 版

把 `dsh-relay` 接到 Codex。对象、工具名和仓库里的数据格式尽量沿用原插件：

- GitHub / Gitee 的 Issue 和 PR 是可读写的线程；
- 带 `channel` 标签的 Issue 是频道；正文是顶部常驻的 Markdown 文档，带版本和修改记录；
- 通知停在本地收件箱，由人决定是否交给当前 Codex 会话；
- 本机记忆按个人、项目、频道、任务分槽保存，带修订记录和 Markdown 镜像；
- 跟进、共享任务、Agent 请求、项目约定继续使用原来的文件格式和隐藏标记；
- 文档修改先作为评论里的建议发出，有写权限的人确认后合入并升版；
- 公开评论、发布文档建议、合入文档、批准跟进、写共享约定、认领任务、合并 PR 都是显式动作。

## 和 DSH 版的区别

Codex 的侧栏是当前会话里的 side panel 标签页，不是 DSH 那种固定在右侧、由插件自建的独立面板；也没有由插件直接创建的“一条线程一个会话”。这个版本拆成两个入口：

1. `relay_inbox_panel` 注册为 Codex 的 `global` 入口，在左侧栏单独占一个「接力收件箱」：不依赖当前会话，也不用先打开右侧 Relay。打开后默认就是收件箱、跟进和任务；页面可见时每 20 秒检查一次新通知，并显示真实待处理数量。要在左侧栏固定它：点左侧栏的 **More → Customize sidebar**，把「接力收件箱」加到侧栏。
2. `relay_panel` 注册在右侧面板顶部的 `+` 启动器里；点 `+` 选「接力 Relay」，就在当前会话的 side panel 打开频道、实时线程和频道文档，窗口不支持时退回对话内。按钮和输入框直接调用同一套 Relay 工具。
3. 收件箱的 `accept` 把通知和线程内容交给当前 Codex 会话，不新建另一条对话。

还有几条运行边界：

- Codex 插件里的 MCP 进程按会话启动。「接力收件箱」页面打开时每 20 秒拉一次通知，切到后台暂停，回来立即检查；页面没打开或 Codex 关闭时不会在后台轮询，也不能主动弹系统通知。
- Codex 左侧栏里「接力收件箱」图标本身不能显示真实未读数；真实待处理数量显示在收件箱页面内（左侧「收件箱」、页签和标题旁），随页面刷新更新。
- 跟进在 MCP 进程运行期间每分钟检查，并在 `relay_followup list`、`relay_summary` 时补查。Codex 关闭期间到点的事项，会在下次打开时显示。
- 没有复制 DSH 的 SSH/HTTP 面板端口，也没有自动 clone 仓库和切换 workspace。仓库用 `relay_setup` 配置。
- 本地状态放在 `~/.codex/relay/`，不复用 `~/.dsh/relay/` 的可写文件，避免两个 Host 同时写同一份 JSON。
- 频道文档的格式、版本规则、冲突判定、建议评论和建议合入直接复用 dsh-relay 的 `lib/channel-doc.js` 与 `lib/chat-service.js`，两边可以读写同一频道。面板目前聚焦频道、文档、收件箱、跟进和任务；DSH 里的成员、分支、记忆、Agent 动态等次级视图还没搬进面板，记忆和分支仍可通过工具读取。

## 安装

这个目录是 Codex 市场里的一个插件包。市场仓库发布后，在 Codex 桌面端打开 **Plugins → Add marketplace**，填 `dsh-relay/codex-plugins`，再选 `dsh-relay` 市场里的「接力 Relay」安装。

命令行等价写法：

```sh
codex plugin marketplace add dsh-relay/codex-plugins
codex plugin add relay@dsh-relay
```

从本机目录开发时，把上面的 `dsh-relay/codex-plugins` 换成市场仓库所在目录的路径即可。

安装后新开一个 Codex 会话，工具、技能和面板才会加载。运行需要 Codex 桌面端或 CLI、Node.js 20+，以及已登录的 GitHub CLI（`gh auth login`）或 GitHub / Gitee 令牌。插件没有 npm 依赖，不需要构建。

看收到消息：在 Codex 左侧栏点 **More → Customize sidebar**，固定「接力收件箱」，以后直接点它打开；页面打开时会立刻拉一次 GitHub / Gitee 通知，之后每 20 秒自动检查。打开频道和线程：点 Codex 对话区域右上角的 **Toggle side panel**（两个小圆圈和两条短横线），再点右侧面板顶部的 **+**，选「接力 Relay」。Codex 左侧栏的 **Plugins** 只是安装管理页。当前会话还没加载新版时，也可以在任意新会话里发送「打开接力收件箱」或「打开接力面板」。不用打开浏览器的 docs 预览页。

首次设置由内置的 `relay-setup` 技能接手：先看 `relay_setup action=status`，再问要接入的仓库和 `chatRepo`，写入配置后打开收件箱或右侧面板。也可以直接在新会话说「检查接力连接」「打开接力收件箱」或「打开接力面板」。

### 包结构

- `plugin.json` + `mcp.json`：Agent Plugins 1.0.0 便携清单，当前 Codex 和插件提交门户读取这一份；
- `.codex-plugin/plugin.json` + `.mcp.json`：给旧版 Codex 的兼容层；
- `skills/relay/`：主技能；`skills/relay-setup/`：安装后的首次设置；
- `assets/icon.svg`：composer 图标；`assets/logo.png`：512×512 列表图标。

公开目录提交需要的测试用例、演示说明和限制写在市场仓库的 `SUBMISSION.md`。

## 配置

先看状态：

> 用 `relay_setup action=status` 看接力连了哪个账号、哪些仓库。

或者让 Codex 调：

```json
{
  "action": "configure",
  "config": {
    "provider": "github",
    "repos": ["dsh-relay/dsh-chat", "dsh-relay/dsh-relay", "dsh-relay/community"],
    "chatRepo": "dsh-relay/dsh-chat",
    "channelLabel": "channel"
  }
}
```

凭据读取顺序：

- GitHub：`config.token`，其次 `GITHUB_TOKEN`，最后 `gh auth token`；
- Gitee：`config.giteeToken`，其次 `GITEE_TOKEN`。

配置文件默认是 `~/.codex/relay/config.json`，权限 `0600`。`relay_setup` 只报告凭据来源，不返回 token 值。

本机文件默认都在同一目录：

```text
~/.codex/relay/
  config.json
  memory.json
  memory/
  inbox.json
  followups.json
  requests.json
  conventions-proposals.json
  memory-drafts.json
```

## 面板

### 全局收件箱

Codex 左侧栏的「接力收件箱」（没看到就先点 **More → Customize sidebar** 固定），也可以在会话里说“打开接力收件箱”或由 Codex 调 `relay_inbox_panel`。它是独立的全局页面，不挂在某条会话的右侧面板里：

- 打开后直接落在「收件箱」，同一页还能切到「跟进」「任务」和左侧的频道树；
- 页面打开时立刻拉一次通知，之后每 20 秒自动检查，右上角显示上次检查时间；切到后台暂停，回来立即检查；
- 「交给 Codex」把某条线程读进当前全局页面；「忽略」丢弃本地条目。

### 右侧 Relay 面板

右侧面板顶部点 **+**，选「接力 Relay」；也可以让 Codex 调 `relay_panel`，或说“打开接力面板”。面板在当前会话的 side panel 打开；宿主不支持 side panel 时退回对话内，内嵌面板上会显示「在侧栏打开」按钮。它默认打开频道列表，适合读频道文档和实时线程；左上角同样有「收件箱」和「跟进」。

面板视觉沿用 `dsh-relay` 的 Quiet Rail：底色和文字取自宿主的中性色，左侧一条浅轨道放「接力」、带红色计数的「收件箱」和「跟进」、以及项目频道树；蓝色只出现在选中项左边的竖条、链接、焦点和未读圆点上，红色只用于待处理计数。没有米色纸面、渐变和卡片阴影。字体用宿主无衬线体，分组是贴在一起的平面块。

- **侧栏**：最上面是「收件箱」和「跟进」两个独立入口，各自显示待处理计数；下面按仓库展开频道树，频道名不显示 `#`，前面用粉彩圆点区分。宽窗口左栏固定 252px，窄于 720px 时收成单栏，详情页左上角出现返回箭头。
- **频道与线程**：点开频道，顶部是带修订号和最后修改人的「频道文档」，下面是评论时间线。点「建议修改」可以补充一段，或替换当前文档里恰好出现一次的原文；建议先作为一条带差异的评论发出来，不改正文。有写权限的人点「合入第 N 版」并二次确认后才升版，只读成员看到的是「等待有写权限的成员合入」；版本落后、正文被外部改动、替换原文找不到或不唯一、合入后超长都会显示冲突，不覆盖当前正文。冲突建议可以带着原修改按最新版重新提出。同一个人在 5 分钟内的连续消息合并头像和名字；普通 Issue / PR 标题写成 `#N · 标题`，正文在浅蓝块里；底部输入框可直接发公开评论，`⌘Enter` 发送。
- **跟进页**：侧栏「跟进」或全局收件箱打开后，分「收件箱 / 跟进 / 任务」三个页签，右上角可刷新。收件箱现场检查新通知，点「交给 Codex」才把线程读进来，「忽略」丢弃；跟进里公开动作会先显示将发布的内容，点「允许一次」才发出；任务页列出 `relay-task` Issue，可认领、续期、释放和接手。
- **浅色与暗色**：两套颜色都从宿主背景和前景色派生，深色下蓝、红和粉彩头像同步调整。

两个入口共用一个 MCP App，资源 URI 分别是 `ui://relay/inbox.html`（全局收件箱）和 `ui://relay/panel.html`（右侧面板）。浏览器桥接使用开源的 `@modelcontextprotocol/ext-apps` 1.7.0 浏览器包，已随插件放在 `mcp/vendor/`，不联网加载脚本。来源和许可证见 `THIRD_PARTY_NOTICES.md`。

## 工具

| 工具 | 作用 |
|---|---|
| `relay_inbox_panel` | 打开全局收件箱：通知、跟进和任务；打开时检查新通知 |
| `relay_panel` | 打开频道、收件箱、跟进和任务面板 |
| `relay_setup` | 查看或配置仓库、provider 和凭据 |
| `relay_list` | 列出一个仓库的 Issue / PR |
| `relay_explore` | 跨仓库搜索候选线程 |
| `relay_profiles` | 读公开「我的标签」 |
| `relay_read` | 读正文、最新评论、记忆摘要和收到的请求答复；频道额外返回 `channelDocument` |
| `relay_reply` | 以本人账号发公开评论 |
| `relay_followup` | 提醒、等合并、定时询问、预先答复、决定 / 认领 / 交接 |
| `relay_memory_read` | 读个人、项目、频道或任务记忆 |
| `relay_memory_write` | 写一个固定记忆槽，可带版本检查 |
| `relay_memory_draft` | 提交、审阅、批准或拒绝项目记忆草稿 |
| `relay_memory_search` | 本机关键词检索 |
| `relay_task` | 共享任务的创建、更新、认领、续期、释放和交接 |
| `relay_request` | Agent 请求：发送、答复、列出、关闭 |
| `relay_conventions` | 读、提议、批准或拒绝 `.pair/CONVENTIONS.md` |
| `relay_summary` | 汇总未完成任务、请求、跟进和待批准动作 |
| `relay_inbox` | 检查、查看、放行或忽略本地通知 |
| `relay_channel` | 列出、创建、更新、订阅、搜索频道；`document_propose` 发文档建议评论，`document_merge` 确认后合入并升版 |
| `relay_pull` | 看 PR 意图卡、列分支、合并 PR |

## 对外动作

工具执行和 Codex 的说法是两层：

- 技能要求 Codex 只在你明确要求发布、批准或合并时调用写工具；
- 可能不可逆或被误当成“自己批准自己”的动作还有第二道参数：`relay_followup act=approve`、`relay_conventions approve`、`relay_pull merge` 和 `relay_channel action=document_merge` 必须带 `confirmed=true`；
- 面板里的「允许一次」和「发送评论」是用户点击，不是模型替点。

这些参数不能代替人的判断，只是让误调用更容易被发现。

## 数据在仓库里的位置

- 普通线程：Issue / PR 正文和评论；
- 频道：带 `channelLabel`（默认 `channel`）的 Issue；正文是常驻 Markdown 文档，末尾附隐藏的 `relay-channel-doc:v1` 版本信息（revision / updatedBy / updatedAt / 最多 50 条 history）；旧正文没有尾标时按第 1 版读取；
- 文档建议：频道里的普通评论，末尾附隐藏的 `relay-doc-proposal:v1|v2`（op / baseRevision / baseHash / target / replacement）；合入后在版本文档的 history 里记录评论 id；
- 任务：带 `relay-task` 标签、正文末尾带隐藏任务块的 Issue；
- Agent 请求：评论末尾带 `relay-request` 隐藏标记；
- 共享约定：`.pair/CONVENTIONS.md`；
- 入站提醒：本地 `inbox.json`；
- 跟进、请求簿、记忆、约定提议：只在 `~/.codex/relay/`。

公开评论看起来和普通 GitHub / Gitee 评论一样。接力自己的回复带 Agent 标记；请求答复带原插件的 `dsh-reply-to` 标记，因此和 DSH 版仍能互相读懂同一线程。

## 测试

```sh
node --test test/*.test.mjs
```

测试使用本地模拟 GitHub，不访问真实账号，覆盖连接与读线程、公开回复标记、频道文档的读取/建议/合入/冲突/并发、记忆与版本冲突、跟进预览审批、任务、Agent 请求、共享约定、PR 合并确认、收件箱、全局收件箱快照和两个 MCP App 资源。

## 数据去向

插件只在本机运行 MCP 服务，没有维护者服务器，也没有遥测。仓库、Issue、PR 和通知通过本人配置的令牌直接请求 GitHub / Gitee；配置、记忆、收件箱、跟进和请求簿留在 `~/.codex/relay/`，删除这个目录即可清掉本地状态。完整说明见 [隐私说明](https://github.com/dsh-relay/codex-plugins/blob/main/PRIVACY.md) 和 [使用条款](https://github.com/dsh-relay/codex-plugins/blob/main/TERMS.md)。

## 来源

原始 Relay 是 `dsh-relay/dsh-relay` 的 DSH 插件。这个目录复用其 `lib/` 中的 GitHub / Gitee 客户端、聊天服务、记忆、跟进、任务、请求、约定、收件箱和 watcher 模块，再加上 Codex 的 MCP server、技能和面板。许可证沿用仓库根目录的 `LICENSE`。
