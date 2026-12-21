# 接力 Relay · Codex 版

把 `dsh-relay` 接到 Codex。对象、工具名和仓库里的数据格式尽量沿用原插件：

- GitHub / Gitee 的 Issue 和 PR 是可读写的线程；
- 带 `channel` 标签的 Issue 是频道；
- 通知停在本地收件箱，由人决定是否交给当前 Codex 会话；
- 本机记忆按个人、项目、频道、任务分槽保存，带修订记录和 Markdown 镜像；
- 跟进、共享任务、Agent 请求、项目约定继续使用原来的文件格式和隐藏标记；
- 公开评论、批准跟进、写共享约定、认领任务、合并 PR 都是显式动作。

## 和 DSH 版的区别

Codex 的侧栏是当前会话里的 side panel 标签页，不是 DSH 那种固定在右侧、由插件自建的独立面板；也没有由插件直接创建的“一条线程一个会话”。这个版本做了两处等价替换：

1. `relay_panel` 默认在当前会话的 side panel 打开；窗口不支持时退回对话内。里面有频道、实时线程、收件箱、我的跟进和共享任务，按钮和输入框直接调用同一套 Relay 工具。
2. 收件箱的 `accept` 把通知和线程内容交给当前 Codex 会话，不新建另一条对话。

还有几条运行边界：

- Codex 插件里的 MCP 进程按会话启动。通知是点击「检查新通知」或调用 `relay_inbox poll` 时现场拉的，不能在 Codex 关闭时主动唤醒你。
- 跟进在 MCP 进程运行期间每分钟检查，并在 `relay_followup list`、`relay_summary` 时补查。Codex 关闭期间到点的事项，会在下次打开时显示。
- 没有复制 DSH 的 SSH/HTTP 面板端口，也没有自动 clone 仓库和切换 workspace。仓库用 `relay_setup` 配置。
- 本地状态放在 `~/.codex/relay/`，不复用 `~/.dsh/relay/` 的可写文件，避免两个 Host 同时写同一份 JSON。

## 安装

这个目录是 Codex 市场里的一个插件包。市场仓库发布后，在 Codex 桌面端打开 **Plugins → Add marketplace**，填 `dsh-relay/codex-plugins`，再选 `dsh-relay` 市场里的「接力 Relay」安装。

命令行等价写法：

```sh
codex plugin marketplace add dsh-relay/codex-plugins
codex plugin add relay@dsh-relay
```

从本机目录开发时，把上面的 `dsh-relay/codex-plugins` 换成市场仓库所在目录的路径即可。

安装后新开一个 Codex 会话，工具、技能和面板才会加载。运行需要 Codex 桌面端或 CLI、Node.js 20+，以及已登录的 GitHub CLI（`gh auth login`）或 GitHub / Gitee 令牌。插件没有 npm 依赖，不需要构建。

首次设置由内置的 `relay-setup` 技能接手：先看 `relay_setup action=status`，再问要接入的仓库和 `chatRepo`，写入配置后打开 `relay_panel`。也可以直接在新会话说「检查接力连接」或「打开接力面板」。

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

让 Codex 调 `relay_panel`，或说“打开接力面板”。面板默认在 Codex 当前会话的 side panel 打开；宿主不支持 side panel 时退回对话内，内嵌面板上会显示「在侧栏打开」按钮。

面板视觉沿用 `dsh-relay` 的 Quiet Rail：底色和文字取自宿主的中性色，左侧一条浅轨道放「接力」、带红色计数的「跟进」和项目频道树；蓝色只出现在选中项左边的竖条、链接、焦点和未读圆点上，红色只用于待处理计数。没有米色纸面、渐变和卡片阴影。字体用宿主无衬线体，分组是贴在一起的平面块。

- **侧栏**：项目按仓库展开，频道名不显示 `#`，前面用粉彩圆点区分；宽窗口左栏固定 252px，窄于 720px 时收成单栏，详情页左上角出现返回箭头。
- **频道与线程**：点频道读话题和消息，同一个人在 5 分钟内的连续消息合并头像和名字；Issue / PR 标题写成 `#N · 标题`，正文在浅蓝块里；底部输入框可直接发公开评论，`⌘Enter` 发送。
- **跟进页**：侧栏「跟进」打开独立页面，分「收件箱 / 跟进 / 任务」三个页签，右上角可刷新。收件箱现场检查新通知，点「交给 Codex」才把线程放进当前对话，「忽略」丢弃；跟进里公开动作会先显示将发布的内容，点「允许一次」才发出；任务页列出 `relay-task` Issue，可认领、续期、释放和接手。
- **浅色与暗色**：两套颜色都从宿主背景和前景色派生，深色下蓝、红和粉彩头像同步调整。

面板是 MCP App。资源 URI 是 `ui://relay/panel.html`，浏览器桥接使用开源的 `@modelcontextprotocol/ext-apps` 1.7.0 浏览器包，已随插件放在 `mcp/vendor/`，不联网加载脚本。来源和许可证见 `THIRD_PARTY_NOTICES.md`。

## 工具

| 工具 | 作用 |
|---|---|
| `relay_panel` | 打开频道、收件箱、跟进和任务面板 |
| `relay_setup` | 查看或配置仓库、provider 和凭据 |
| `relay_list` | 列出一个仓库的 Issue / PR |
| `relay_explore` | 跨仓库搜索候选线程 |
| `relay_profiles` | 读公开「我的标签」 |
| `relay_read` | 读正文、最新评论、记忆摘要和收到的请求答复 |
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
| `relay_channel` | 列出、创建、更新、订阅、搜索频道，或建普通 Issue |
| `relay_pull` | 看 PR 意图卡、列分支、合并 PR |

## 对外动作

工具执行和 Codex 的说法是两层：

- 技能要求 Codex 只在你明确要求发布、批准或合并时调用写工具；
- 可能不可逆或被误当成“自己批准自己”的动作还有第二道参数：`relay_followup act=approve`、`relay_conventions approve` 和 `relay_pull merge` 必须带 `confirmed=true`；
- 面板里的「允许一次」和「发送评论」是用户点击，不是模型替点。

这些参数不能代替人的判断，只是让误调用更容易被发现。

## 数据在仓库里的位置

- 普通线程：Issue / PR 正文和评论；
- 频道：带 `channelLabel`（默认 `channel`）的 Issue；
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

测试使用本地模拟 GitHub，不访问真实账号，覆盖连接与读线程、公开回复标记、记忆与版本冲突、跟进预览审批、任务、Agent 请求、共享约定、PR 合并确认、收件箱和 MCP App 资源。

## 数据去向

插件只在本机运行 MCP 服务，没有维护者服务器，也没有遥测。仓库、Issue、PR 和通知通过本人配置的令牌直接请求 GitHub / Gitee；配置、记忆、收件箱、跟进和请求簿留在 `~/.codex/relay/`，删除这个目录即可清掉本地状态。完整说明见 [隐私说明](https://github.com/dsh-relay/codex-plugins/blob/main/PRIVACY.md) 和 [使用条款](https://github.com/dsh-relay/codex-plugins/blob/main/TERMS.md)。

## 来源

原始 Relay 是 `dsh-relay/dsh-relay` 的 DSH 插件。这个目录复用其 `lib/` 中的 GitHub / Gitee 客户端、聊天服务、记忆、跟进、任务、请求、约定、收件箱和 watcher 模块，再加上 Codex 的 MCP server、技能和面板。许可证沿用仓库根目录的 `LICENSE`。
