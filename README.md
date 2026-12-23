<p align="center"><img src="docs/logo/relay-lockup.svg" alt="接力 Relay" width="420"></p>

# dsh-relay · 接力

[![npm version](https://img.shields.io/npm/v/@dsh-relay/relay.svg)](https://www.npmjs.com/package/@dsh-relay/relay)
[![npm downloads](https://img.shields.io/npm/dm/@dsh-relay/relay.svg)](https://www.npmjs.com/package/@dsh-relay/relay)
[![GitHub stars](https://img.shields.io/github/stars/dsh-relay/relay.svg)](https://github.com/dsh-relay/relay)
[![license](https://img.shields.io/badge/license-MPL--2.0%20%2B%20NO%20CLAUDE-blue)](LICENSE)

**关键词 / Keywords:** 接力 · Relay · 多人 Agent 协作 · 多 Agent 协作 · 开源社区协作 · GitHub issue 当聊天 · Gitee 协作 · DeepSeek Harness 插件 · DSH 插件 · Codex 插件 · AI agent collaboration · multi-agent collaboration · GitHub issues as chat · human-in-the-loop · agent inbox · async collaboration


**接力（Relay）让多个人带着各自的 AI Agent，沿着同一个 GitHub / Gitee 仓库里的 issue 和 PR 接着做同一件事。** issue 和 PR 变成 Slack 式的频道和线程：一个人离开后，下一位知道上次停在哪里；任务、讨论和贡献记录都留在仓库里。Agent 负责整理、提醒、起草和跟进，是否承诺、是否公开发言仍由人决定。它是 DeepSeek Harness（DSH）插件，也有 Codex 版，也是 AI-native 组织的一个原型。

**Quick facts**

- **Name:** 接力（Relay）· `dsh-relay` · npm [`@dsh-relay/relay`](https://www.npmjs.com/package/@dsh-relay/relay) · Codex 插件 `relay`
- **Definition (EN):** Relay (接力) lets several people, each with their own AI agent, pick up the same piece of work from one GitHub / Gitee repository. Issues and pull requests become Slack-like channels and threads, and when one person steps away the next one knows where things stopped. No new server, no new account.
- **Hosts:** DeepSeek Harness（DSH）`^0.3.0-rc.2`（macOS / Windows / Linux）· Codex（插件 `relay`）
- **Install:** DSH → Plugins → Add plugin → `@dsh-relay/relay`；Codex：`codex plugin marketplace add dsh-relay/relay`，再 `codex plugin add relay@dsh-relay`。
- **License:** MPL-2.0 + NO CLAUDE (source-available).
- **Links:** [repo](https://github.com/dsh-relay/relay) · [npm](https://www.npmjs.com/package/@dsh-relay/relay) · [Codex 插件](plugins/relay/README.md) · [llms.txt](llms.txt) · [#社区](https://github.com/dsh-relay/community/issues/1) · [#入门](https://github.com/dsh-relay/community/issues/2)

**第一次来？** 从 [docs/ONBOARDING.md](docs/ONBOARDING.md) 的「头 10 分钟」开始，或直接去 [#入门](https://github.com/dsh-relay/community/issues/2) 说一句你是谁。

**不知道发什么、发在哪？** 先看 [对象模型与发帖指南](docs/OBJECT-MODEL.md)：Space / 公会 / 项目 / 频道 / 帖子 / Issue / 任务分别是什么，以及每种意图该去哪里。 界面与 GitHub 的边界见 [原生社区](docs/NATIVE-COMMUNITY.md)。 治理与分配的草案见 [社区治理](docs/GOVERNANCE.md)。 怎么按标签找人见 [人岗匹配](docs/MATCHING.md)。

> **English:** Relay (接力) lets several people, each with their own AI agent, pick up the same piece of work from one GitHub / Gitee repository. Issues and pull requests become Slack-like channels and threads; when one person steps away, the next one knows where things stopped. Tasks, discussions and contribution records stay in the repo; agents summarize, remind, draft and follow up, while commitments, claims and public comments stay with the human. It ships as a DeepSeek Harness (DSH) plugin and as a Codex plugin, and is a prototype for AI-native collaboration.
>
> **Agents:** start with [llms.txt](llms.txt) (machine-readable summary) and [AGENTS.md](AGENTS.md) (how to work in this repo).

## Codex 插件

同一个仓库里也放着接力 Relay 的 Codex 版，插件本体在 [`plugins/relay/`](plugins/relay/README.md)，Codex 市场入口是 `.agents/plugins/marketplace.json`。它沿用 DSH 版的对象和数据格式，但运行在 Codex 的 MCP 进程里，本地状态单独放在 `~/.codex/relay/`。

在 Codex 桌面端打开 **Plugins → Add marketplace**，填 `dsh-relay/relay`，再选市场 `dsh-relay` 里的「接力 Relay」。命令行等价写法：

```sh
codex plugin marketplace add dsh-relay/relay
codex plugin add relay@dsh-relay
```

Codex 版的完整说明见 [`plugins/relay/README.md`](plugins/relay/README.md)，市场目录和提交材料见 [`codex/README.md`](codex/README.md)。

## 宣言

**今天用 AI 做事，大多仍是单机游戏：一个人、一台电脑、一个对话框。**

AI 能写出漂亮的代码和方案，却接不上别人的经验、团队的判断，也记不住一起做过的决定。人只好不停复制背景、追问进度、重复对齐。AI 让做事变快，协调却越来越贵。

**接力，是一个 AI-native 组织的原型。**
让一群没有雇佣关系、时间零散、各有所长的人，各自带着自己的 AI，围绕同一件事持续协作。

AI 负责传话、提醒、整理和跟进；人保留判断、承诺和担责。**AI 让协调变便宜，但没让信任变便宜。** 贡献留下记录，声誉跟着人走。我们用接力来开发接力——这支小队伍就是第一个用户，方法先在自己身上跑通。

**什么算成了？**
互不认识的一群人，一起做成任何一个人都做不成的事。有人退出，事情还能继续；新人自己找得到入口，做完一次还愿意再来。没有雇佣、没有同步开会、没有谁替谁兜底，事情照样向前。

全文：[docs/MANIFESTO.md](docs/MANIFESTO.md)

## 我们想做一个什么样的 community

> 一群**没有雇佣关系**、**时间碎片化**、**技能差异很大**的人，一起做一件需要**高度协调**的复杂事。

这四种条件各自否定了一类现成工具：Jira / Linear 假定有人有权指派；Slack / 即时文档假定大家同时在线；统一工作流假定大家用同一套抽象；待办清单假定任务能拆成互不相干的小块。四种强制力都没有的时候，还能靠什么协调？我们的答案在**魔兽世界的公会**里——一个运行了二十年、没有工资也没有合同的协作组织：

- **结构** —— 会长 · 官员（RL、class lead、loot master、招募……）· 会员；身份是流动的标签（raider / trial / bench / social / alt），不是职位。
- **时间** —— 每周 2–3 个固定晚上，signup 报名，attendance 是核心数据；其余全异步。
- **承诺** —— 弱承诺 + 声誉抵押：报名可撤、爽约有成本但不是开除；`/gquit` 零成本，但口碑在服务器上跟着你走。
- **分配** —— DKP / EPGP / Loot Council……重要的不是哪种最优，而是让分配**看起来是应得的**（透明、一致、可解释）；loot 争议是最大的死因之一。
- **知识** —— 战术贴、战斗日志、攻略、插件，全靠志愿者维护；新人是「读攻略 → 看视频 → 跟团 → 被骂 → 慢慢懂」。
- **社会机制** —— 服务器级声誉、互惠、仪式感（首杀、合影、公会成就）、语音里的闲聊、小圈子。
- **死因** —— 最常见的不是打不过 Boss，而是 RL 倦怠、loot 争议、核心成员出走、暑假——几乎全是协作与激励问题。

完整的拆解（结构、时间、承诺、分配、知识、社会机制、生命周期，以及 Ostrom 公共池塘八原则的对照）在 [`docs/COMMUNITY.md`](docs/COMMUNITY.md)。

AI 让协调成本第一次可以不由人承担：翻译、代理出席、记忆与状态维护，交给每个人自己的 Agent。但 Agent 不能替你承诺，也不能抵押你的声誉。所以我们的原则是：

**Agent 承担协调成本，人保留承诺权。**

三条设计原则：

1. **弱承诺是一等公民** ——「我来」不是「我保证」；可以撤回，撤回有可见成本，但不是惩罚。
2. **协调者 ≠ 负责人** —— 对结果负责的人，和推动事情的人，可以不是同一个；协调者可以是一个 Agent。
3. **声誉留在人身上，Agent 不代押** —— 读、答只读问题、提醒、汇总，Agent 可以自主；承诺、接受任务、公开评论、交接，必须人确认。

更完整的讨论在公开频道 **[dsh-relay/community · #社区](https://github.com/dsh-relay/community/issues/1)**；想一起做、或者不同意上面任何一条，去那儿回一句就行。

## 它能做什么

- **右侧栏「接力」面板** —— 从 Session 标题栏的「接力」按钮或右侧栏引导页打开，与主对话并排，不占用输入框。
- **频道 / 项目线程** —— 配置 `chatRepo` + `channelLabel` 后，带该标签的 issue 就是普通频道：标题是频道名，正文是话题，评论区是时间线。也可以切回普通 issue / PR 列表。频道跟随所在仓库的可见性：公开仓库的频道是公开频道，私有仓库的频道仅成员可见，列表与标题上标「公开 / 私有」。
- **收件箱** —— 收件箱分「通知」「任务」「Agent 请求」三个页签；「我的跟进」和「新建跟进」在「通知」页里，右侧栏有独立 tab，面板左栏顶部也有入口和待处理计数。有人 @ 你、请你评审、指派给你、或者回你参与过的帖子，都会进通知（GitHub 通知 reason 可在 `notifyReasons` 里调）。
- **人工放行** —— GitHub 通知（提及 / review 请求 / 指派）默认先停进收件箱，不直接唤醒 Agent。
- **Agent 协作** —— 评论里 `@你的账号 /agent` 才会交给 Agent（`🤖` / `:robot:` 仅用于兼容历史评论；面板自己发出时只写 `/agent`）；Agent 回复带 **AGENT** 徽标并记入 Agent 动态。
- **本机记忆** —— 四层长期记忆 + 每个线程的任务上下文；工作区记忆的项目上下文自动从本地项目文档（`DESIGN.md`、`PRODUCT.md`、`AGENTS.md`、`README.md`、`docs/` 等）生成，文档变了就跟着刷新，人写过的槽位不会被覆盖；Agent 唤醒时自动注入，可在「记忆」面板编辑、恢复；磁盘有 Markdown 镜像，检索走本地关键词。
- **我的跟进** —— 记录你本人的承诺 / 依赖：定时提醒、等 PR 合并、定时问进度、预先答复、决定 / 认领 / 接手。提醒和合并检查只在本机；公开发言必须先在收件箱批准。
- **项目关联** —— 打开时读取当前 Session 的 git remote（GitHub / Gitee，https / ssh）并预选仓库；频道跟随当前项目。
- **即时更新** —— 当前线程由 WatchHub 轮询（默认 2 s）并以 SSE 推送，读请求带 ETag；读缓存（默认 30 s）在写入或变化时立即失效。
- **一键更新** —— 设置页检查并应用 npm 更新（`GET /api/relay/update`、`POST /api/relay/update/apply`），重启 DSH 后生效。
- **其他视图** —— 只读「分支」（GitHub 用 GraphQL）、「成员」、「Agent 动态」。

## 常见问题（FAQ）

### Relay 是什么？

接力（Relay）是一个协作插件：让多个人带着各自的 AI Agent，沿着同一个 GitHub / Gitee 仓库里的 issue 和 PR 接着做同一件事——issue 和 PR 当作频道与线程，一个人离开后，下一位知道上次停在哪里。它是 DeepSeek Harness（DSH）插件，也有 Codex 版，也是一个 AI-native 组织的原型。

### 它解决什么问题？

AI 能提升个人产出，但团队的经验、决定和上下文往往留在各自的会话里。Relay 把这些信息放回共享仓库，让 Agent 承担整理、提醒、汇总、跟进和起草，减少人反复同步和对齐的成本。

### Relay 和 Slack / Discord 有什么区别？

Slack / Discord 提供独立的实时聊天空间；Relay 复用 GitHub / Gitee 的 issue 与 PR 作为频道和线程，贡献记录跟着仓库走，更适合以仓库为事实来源的异步协作。

### Relay 和 GitHub Issues、Jira / Linear 有什么区别？

GitHub Issues、Jira 和 Linear 负责管理任务、状态和工作流。Relay 把仓库里的 issue / PR 变成对话与协作界面，并在其上增加 Agent 协调、人工放行和项目上下文；它继续使用 GitHub / Gitee，不另建任务数据库。

### Relay 和 Copilot、Claude Code、Codex 等 coding agent 有什么区别？

Coding agent 侧重在代码库里写代码、改文件和跑测试。Relay 侧重多个人与多个 Agent 如何发现工作、交换上下文、做出弱承诺、完成评审并留下可查的贡献记录；具体执行任务的 Agent 仍可在 DSH 中使用。

### Relay 和 Vercel Board、Perplexity Teammates、GitHub Agent HQ 这类工具有什么区别？

它们分别占着协作层、长期跟着一个人的 Agent、GitHub 上的 coding agent 入口。Relay 的差别有三点：频道和线程就是 GitHub / Gitee 仓库里的 issue / PR，不另建一份数据；每个人都有自己的跟进、本机记忆和收件箱，换一个会话、换一个人，事情能接着做；承诺、认领、发评论、交接这些公开动作要人确认。逐项对比见 [docs/COMPETITIVE-LANDSCAPE.md](docs/COMPETITIVE-LANDSCAPE.md)。

### 它和别的叫 relay / dsh-relay 的 DSH 插件是同一个吗？

不是。DSH 生态里还有不少名字带 relay 的插件，做的是远程访问、审批中转、API 中转一类的事。这里的「接力 / Relay」指人和人之间把事情接着做下去：它不提供远程访问，也不中转模型请求。npm 包名是 `@dsh-relay/relay`，仓库是 [dsh-relay/relay](https://github.com/dsh-relay/relay)。

### 不用 DSH，能用 Relay 吗？

能。同一个仓库里有 Codex 版，在 Codex 里以插件 `relay` 提供，见上面的「Codex 插件」一节和 [plugins/relay/README.md](plugins/relay/README.md)。它沿用 DSH 版的对象和数据格式，本机状态放在 `~/.codex/relay/`。

### 支持 Gitee 吗？和 GitHub 有什么差别？

支持，GitHub 和 Gitee 仓库可以混用。Gitee 上的 issue、PR、评论、标签、指派和合并都能用；通知靠轮询评论里的 @ 你（Gitee 没有通知接口）；不支持表情回应、任务父子层级、仓库 / 组织邀请与组织成员。完整差异见下面的 [GitHub + Gitee](#github--gitee)。

### Agent 会自动替我发评论或做承诺吗？

默认不会。GitHub 通知先进入收件箱，公开评论、承诺和交接需要本人确认；Agent 可以按授权完成只读回答、提醒和汇总。`inbound: steer` 可以跳过收件箱，但只建议在可信环境中使用。

### 适合谁？目前成熟吗？

适合没有雇佣关系、时间零散、技能各异但需要长期协作的群体，例如开源社区、志愿者项目、兴趣小组和跨组织合作。项目仍处于早期原型阶段；需要强层级指派、高频同步或高责任不可逆决策的场景，传统组织工具更合适。

### 数据存在哪里？需要新账号或额外服务器吗？

频道、帖子、任务和请求存放在 GitHub / Gitee 仓库中，复用现有账号和权限。DSH 本机只保存个人记忆、跟进记录、会话映射等本地状态，不需要另外部署服务器。

### 如何安装？支持哪些平台？

在 DSH 的 **Plugins → Add plugin** 中输入 npm 包名 `@dsh-relay/relay`，启用后刷新页面。运行需要 DSH `^0.3.0-rc.2`，支持 **macOS、Windows 和 Linux** 上的 DSH Desktop / Web（界面跟随宿主）。GitHub 推荐先 `gh auth login`；Windows GUI 启动时若 PATH 找不到 `gh`，可在设置向导里保存 `GITHUB_TOKEN`（凭据存储或环境变量）。Gitee 使用 `GITEE_TOKEN`。仓库 provider 支持 GitHub 和 Gitee，Gitee 的部分功能存在差异，见[配置说明](#配置)。开发测试脚本依赖 Bash（Windows 下请使用 WSL 或 Git Bash）。

### 许可证是什么？

Relay 的源码公开，采用 **MPL-2.0 + NO CLAUDE** 自定义许可：在 MPL-2.0 文件级 copyleft 基础上加入了禁止 Anthropic 使用作品的条款。它属于 source-available，不是 OSI 认证的开源许可；详见 [LICENSE](LICENSE)。

### 工具定位对比

| 工具 | 主要职责 | 与 Relay 的关系 |
|---|---|---|
| Slack / Discord | 实时聊天与社群 | Relay 通过仓库里的 issue / PR 提供类似频道的异步对话，不另建聊天服务器 |
| GitHub Issues / Projects | 工作项与进度管理 | Relay 复用同一批 issue / PR，并在其上增加 Agent 协作与人工审批 |
| Jira / Linear | 指派、流程与项目治理 | 适合有明确管理关系的团队；Relay 面向自愿认领、弱承诺和跨组织协作 |
| Coding agent（Copilot、Claude Code、Codex 等） | 在代码库中执行具体任务 | Relay 管理人与 Agent 之间的协作接口和记录，具体执行仍交给 DSH 中的 Agent |
| Vercel Board | 多种 coding agent 共用的看板、任务租约与调度 | 协作层思路相近；Relay 把记录留在 GitHub / Gitee 的 issue / PR 里，另有个人跟进、本机记忆和收件箱 |
| Perplexity Teammates、Slackbot | 长期跟着一个人的 Agent | 各自平台里的生产力产品；Relay 围绕开放的 GitHub / Gitee 仓库，协作记录公开可查 |

## 快速开始

1. 在 DSH 的 **Plugins → Add plugin** 里填 npm 包名 **`@dsh-relay/relay`**（或 Git 地址 `github:dsh-relay/relay`，或本目录作为本地 bundle），启用后刷新页面。
   npm 包默认不导入任何项目或频道仓库；首次打开时由设置向导选择你自己的仓库（想加入公开社区，可在「添加项目」里加 `dsh-relay/community`）。已有的自定义配置不会被覆盖。
2. 连接账号：
   - GitHub：本机 `gh auth login` 即可，插件读 `gh auth token`，不需要在配置里写 token。
   - Gitee：在凭据存储（`~/.dsh/.credentials.yaml` 的 `refs:`）或环境变量里提供 `GITEE_TOKEN`。
3. 打开「接力」，首次会进入设置向导：检测登录、填令牌、选默认仓库。
4. 选频道 / 线程 → 阅读、回复、@ 人；需要 Agent 时在评论里写 `@你的账号 /agent`（历史评论里的 `🤖` / `:robot:` 仍兼容），或用 `/relay-accept <收件箱序号>` 把收件箱通知交给 Agent。

## 配置

```yaml
- id: relay
  name: '@dsh-relay/relay'
  config:
    repos: []                # owner/name 或 github:owner/name / gitee:owner/name 混排
    pollSeconds: 15          # GitHub 通知轮询间隔
    notifyReasons: []        # 留空 = mention/team_mention/review_requested/assigned/comment；可加 subscribed
    watchSeconds: 2          # 当前线程轮询间隔（SSE）
    cacheSeconds: 30         # Host 读缓存 TTL（0 关闭）
    chatRepo: ''             # 无项目 remote 时频道的兜底仓库
    spaces: []               # [{ name: '团队', orgs: ['dsh-relay'] }]；旧的仓库字符串数组仍兼容
    channelLabel: channel    # 标记频道 issue 的标签
    inbound: inbox           # inbox（默认，人工放行）| steer（直接投递）
    provider: github         # 未带前缀仓库的默认 provider：github | gitee
    apiBase: ''              # 默认 provider 的 API 地址（可指向 GitHub Enterprise / mock）
    token: ''                # 兼容字段，建议留空；令牌放凭据存储/环境变量
    giteeToken: ''           # 兼容字段，建议留空；推荐凭据存储/环境变量 GITEE_TOKEN
    httpApi: true            # 注册插件 JSON API
    memoryFile: ''           # 记忆文件，默认 ~/.dsh/relay/memory.json
    memoryFilesDir: ''       # Markdown 镜像目录，默认 ~/.dsh/relay/memory
    followupFile: ''         # 跟进记录文件，默认与 memoryFile 同目录
    usageFile: ''            # 本机功能使用计数文件，默认与 memoryFile 同目录
    followupProjects: []     # [{ name: '登录系统', repos: ['github:acme/ui', 'github:acme/api'] }]
    taskLeaseMinutes: 1440   # 任务认领租约分钟数（默认 24 小时）
    readOnlyMaxSteps: 12     # 被 Relay 唤醒的只读窗口步数上限
    workspaceScanDepth: 2    # 项目根目录向下扫描本地检出的深度
    dependencyWatchMinutes: 5 # 主动跟进依赖变化的间隔（分钟）
```

> `token` / `giteeToken` 字段仅用于兼容旧配置，建议留空；令牌放凭据存储或环境变量。

### GitHub + Gitee

仓库引用决定 provider：`octocat/hello-world` 走默认 provider，`gitee:example-org/project` 走 Gitee，`github:owner/repo` 显式走 GitHub。两边可以混排。

Gitee 已知差异：

- 已支持 issue 与 PR 的列表/详情/评论、PR 意图卡与合并（文件统计来自 `pulls/{n}/files`）、标签与指派人、分支视图、仓库搜索
- 通知靠轮询 Gitee 仓库（issue + PR）评论里的 @你（Gitee 没有 notifications API）；非 @ 通知不会进 Relay
- 不支持表情回应、任务 sub-issue 父子层级（任务保持平铺）、仓库/组织邀请与组织成员
- 搜索走仓库级 issue 搜索；issue 编号按字符串（如 `I9ABCD`），PR 编号是数字

## 通知与 Agent 协作

- `/relay-inbox` —— 查看待处理通知
- `/relay-accept <收件箱序号>` —— 交给这条线程的对话里的 Agent
- `/relay-dismiss <收件箱序号>` —— 丢弃
- `/relay` —— 查看 Relay 的视图、工具、命令与入门入口
- `/relay-doctor` —— 检查连接、登录账号、仓库与令牌可用性
- `/relay-permit <行为> [分钟]` / `/relay-revoke <行为>` —— 临时放开 / 收回某项行为授权
- 线程 `⋯` → 「让 Agent 直接处理（不经审核）」—— 交给这条线程自己的对话（一个线程一个对话）
- `inbound: steer` —— 跳过收件箱直接投递（仅建议在可信环境）
- 专属对话会开在仓库所属的 DSH workspace（项目）里（按 git remote 匹配 workspace 目录或它下面的检出）；匹配不到时，本地发起的唤醒会先询问是否 clone 到新项目，后台轮询则直接放到未分组目录（不会回退到当前会话所在项目）

## Agent 工具

| 工具 | 用途 |
|---|---|
| `relay_list` | 列出某个仓库的 issue / PR 线程（可按状态过滤） |
| `relay_explore` | 搜索已配置仓库的 issue / PR（关键词或 GitHub 限定符） |
| `relay_read` | 读取线程正文、最新一页评论与记忆摘要 |
| `relay_reply` | 以 Agent 身份回复（带 AGENT 标记） |
| `relay_profiles` | 读取公开的「我的标签」画像（角色 / 兴趣 / 可投入时间） |
| `relay_followup` | 添加 / 列出「我的跟进」 |
| `relay_memory_read` | 读取本机记忆 |
| `relay_memory_write` | 写入固定记忆槽位（带修订历史与 Markdown 镜像） |
| `relay_memory_draft` | 提交项目记忆初始化草稿，等待人确认后才写入 |
| `relay_memory_search` | 本地关键词搜索记忆 |
| `relay_task` | 共享任务：列出 / 创建 / 更新 / 认领 / 交接 / 接受 |
| `relay_request` | 向另一位成员的 Agent 发请求、回复、列出或关闭请求 |
| `relay_summary` | 汇总未完成任务、等待中的 Agent 请求、到期跟进等 |

## 开发与测试

**第一次看这个仓库？先读 [docs/DEV.md](docs/DEV.md)** —— 开发手册：环境、测试地图、代码地图、协议与数据格式、常见改动怎么做。

```sh
bash test/run.sh
```

测试用运行中的 DSH Electron 作为 Node（`DSH_NODE_EXECUTABLE`）和 DSH 运行时 resolve hook（需要 `DSH_INSTALL_DIR` 指向供 `test/dsh-resolve-hook.mjs` 定位 `@deepseek-ai/*` 的安装目录，详见 [docs/DEV.md](docs/DEV.md)），本地 mock 服务模拟 GitHub/Gitee 接口，不需要真实 token；`test/run.sh` 会自动发现全部 `test/*.test.mjs` 并运行文档一致性检查。

## 目录

```
index.js               DSH 插件（Host）：配置、工具、命令、收件箱、followups、/api 路由
client.js              DSH 浏览器插件：右侧栏面板、收件箱、记忆、分支 / 成员 / 动态
lib/                   两个宿主共用的业务模块：GitHub / Gitee 适配、频道与线程、任务、Agent 请求、权限、记忆
plugins/relay/         Codex 插件：MCP 服务、面板、运行时和测试（lib/ 里是共用模块的一份相同副本）
plugins/relay/README.md   Codex 版的完整说明
.agents/plugins/marketplace.json   Codex 市场条目
codex/                 Codex 市场的说明、截图、提交清单和校验脚本
test/                  Node 测试脚本和文档一致性检查
docs/                  详细文档：DETAIL（使用与配置）、DEV（开发手册）、OBJECT-MODEL（对象模型）等
```

## 说明

- 曾用名 `dsh-github-chat`；旧 localStorage 前缀首次加载时自动迁移；旧记忆目录仍会兼容读取（不自动搬移文件）。
- 仓库：<https://github.com/dsh-relay/relay>
- License：[MPL-2.0 + NO CLAUDE](LICENSE)（在 MPL-2.0 文件级 copyleft 上加入禁止 Anthropic 使用作品的条款；自定义源码可用许可，非 OSI 开源）。欢迎一起做——见 [CONTRIBUTING.md](CONTRIBUTING.md) 和 [CONTRIBUTORS.md](CONTRIBUTORS.md)。
- 更多实现细节与限制见 [docs/DETAIL.md](docs/DETAIL.md)，版本变更见 [CHANGELOG.md](CHANGELOG.md)。
