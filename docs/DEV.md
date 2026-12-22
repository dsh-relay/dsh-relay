# 开发手册：给第一次打开这个仓库的工程师

读这一页就够了：30 分钟能跑起来，2 小时能改出第一个东西。

## 0. 一分钟认识它

**接力（dsh-relay）** 是 DSH（DeepSeek Harness）的一个插件：

- **Host**：`index.js` + `lib/`，Node ESM，**无构建**。注册 Agent 工具（`relay_*`）、命令（`/relay-*`）、`/api/relay/*` 路由；监听 GitHub / Gitee 的通知与线程事件；跑定时任务（跟进、依赖监控）。
- **Browser**：`client.js`，通过 DSH 的模块加载器加载；用 `h()`（React 风格 `createElement`）写 UI，**无构建**。右侧栏的「接力」面板。
- **数据**：**仓库是唯一事实来源**——issue / PR / 评论存频道、任务、请求；本机 `~/.dsh/relay/*.json` 存记忆、follow-ups、请求簿、线程会话映射等。
- **没有数据库、没有服务器、没有第三方运行时依赖**。测试全部 mock GitHub / Gitee。

## 1. 环境

- 一个正在跑的 **DSH**，用来做两件事：把插件装进去看效果；跑**发版前**的那一遍测试（在它的 shell 里 `DSH_NODE_EXECUTABLE` 指向自带的 Electron，测试用真实的 `@deepseek-ai/*` 包）。没有 DSH 也能跑测试：`bash test/run.sh` 会改用系统 `node`，四个 `@deepseek-ai/*` 包由 `test/dsh-stubs` 顶替，CI 就是这么跑的。
- 在 DSH 里跑测试还要 `DSH_INSTALL_DIR`：`test/dsh-resolve-hook.mjs` 用 `join(process.env.DSH_INSTALL_DIR, '..', '..')` 定位 `@deepseek-ai/*` 包，所以它必须指向该 hook 能解析到这些 peer 依赖的 DSH 安装目录。如果依赖装在 `.../dsh/node_modules/@deepseek-ai/`（例如某些全局安装布局），需要把 `DSH_INSTALL_DIR` 指到嵌套的 `@deepseek-ai/dsh` 包目录，例如：

  ```sh
  ELECTRON_RUN_AS_NODE=1 \
  DSH_NODE_EXECUTABLE=/usr/bin/node \
  DSH_INSTALL_DIR=/usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh \
  bash test/run.sh
  ```

  设了 `DSH_NODE_EXECUTABLE` 却没设 `DSH_INSTALL_DIR`，`test/run.sh` 会直接报错。
- 开发调试：`gh auth login` 过（插件读 `gh auth token`，不写进配置）；Gitee 用 `GITEE_TOKEN`。跑测试不需要 token。

## 2. 跑测试（必会）

```sh
bash test/run.sh
```

- 全是普通 Node 脚本（`test/*.test.mjs` + 几个 `verify-*.mjs`），按顺序跑；先做一遍语法检查。`test/run.sh` 自动发现所有 `test/*.test.mjs` 和 `test/verify-*.mjs`，再追加 `test/docs-check.mjs`（文档 / 打包一致性检查）；别的脚本要登记进 `run.sh` 的 `EXTRA` 或 `HELPERS`，漏了会直接报错。
- 两种跑法由环境决定：设了 `DSH_NODE_EXECUTABLE` 就用 DSH 的 Electron 和真实的包（发版前必须这样跑一遍）；没设就用系统 `node` 加 `test/dsh-stubs`。
- 单跑一个（在 DSH 里）：
  ```sh
  ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --import ./test/register-dsh-hook.mjs test/collaboration.test.mjs
  ```
  没有 DSH 时：
  ```sh
  node --import ./test/register-stub-hook.mjs test/collaboration.test.mjs
  ```
- **行覆盖率不能低于 90%**：`bash test/coverage.sh` 把整套测试在 V8 覆盖率下跑一遍，统计 `lib/`、`index.js`、`client.js` 的行覆盖率，不到 90% 就失败；加 `COVERAGE_MISSED=1` 会列出低于门槛的文件还漏的行号，`COVERAGE_MISSED=95` 列出低于 95% 的文件。新代码要连测试一起加。
- 另外两道检查，CI 每次都跑：`node test/i18n-audit.mjs`（英文界面不能新增没翻译的文案）和 `node test/pack-check.mjs`（npm 包里该有的文件都在）。
- **提交前要求：`bash test/run.sh` 全绿、覆盖率不低于 90%；发版前还要求在 DSH 里那一遍全绿。**

### 测试地图（改哪儿 → 跑哪个）

| 改了什么 | 测试文件 |
|---|---|
| `lib/github.js` / Gitee 适配 / provider 路由 / 读缓存 | `github-client`、`gitee`、`multi-provider`、`read-cache`、`gitee-watcher`、`watcher` |
| `lib/chat-service.js`、`index.js` 的工具/路由接线、整个插件入口 | `chat-service`、`plugin-entry`、`http-api`、`lib-edges` |
| 根目录 `lib/` 里两个宿主共用的模块（`plugins/relay/lib/` 里各有一份） | `shared-modules`（两边必须逐字节相同） |
| 启动时读取令牌（凭据存储就绪时机、启动宽限期） | `credential-store-startup` |
| 任务 / 请求 / 权限 / 摘要 / 依赖监控 | `collaboration`、`readonly-guard`、`task-proposals` |
| 两个 Host 端到端（请求往返、交接、权限隔离） | `two-hosts` |
| 记忆 / 跟进 / 用法 / 项目匹配 | `memory`、`followups`、`usage`、`project`、`workspace-match` |
| `client.js` 里的组件（表单、列表、视图） | `client.test`、`components`、`chat-panel`、`tabs`、`render`、`pr-card` |
| 收件箱、任务与 Agent 请求 | `tabs`、`collaboration`、`plugin-entry`、`coverage-projects-invites` |
| 设置向导 | `wizard` |
| 某块代码还漏着没测到 | 按范围找 `coverage-*`（视图、聊天线程、项目与邀请、独立对话窗、Host 工具 / 运维 / 命令、lib 边界与分支） |

## 3. 把插件跑起来

- **装进你的 DSH**：应用里 **Plugins → Add plugin**，或 `plugin_manager` 的 `install_bundle`（target 传本目录）。包里 `dsh.bundle.patch` 指向 `cordis.patch.yml`。
- **配置**：`~/.dsh/profiles/<profile>/cordis.patch.yml` 的 `relay` 条目；常用字段：
  - `repos: ['owner/repo', 'gitee:owner/repo']`；`chatRepo`（默认频道仓库）、`channelLabel`（默认 `channel`）、`spaces`（Space → orgs）；
  - `pollSeconds`、`watchSeconds`、`cacheSeconds`；`inbound: 'steer' | 'inbox'`；`memoryFile` / `followupFile` 等。
  - 完整字段见 [docs/DETAIL.md](DETAIL.md) 的「配置」。
- **改了代码怎么生效**：DSH 的 HMR 会在 profile 重组时重新加载改动过的 linked 插件；最稳的是用 `plugin_manager` 对 `include:relay` 做一次关→开（`set_plugin`），或 `set_bundle`。纯 `client.js` 的改动刷新页面即可。
- **本机数据归置**（默认都在 `~/.dsh/relay/`，除非配置覆盖；v1 平铺存放，不做云同步）：
  - **个人连续性**：`memory.json`（+ `memory/` Markdown 镜像）、`followups.json`、`inbox.json`；
  - **协作路由/草稿**：`requests.json`、`thread-sessions.json`、`task-proposals.json`；
  - **本机统计**：`usage.json`；
  - **进程内临时态**（不落盘）：`AgentActivity`、权限临时授权、只读窗口；
  - **DSH / 浏览器侧**：插件配置在 `~/.dsh/profiles/<profile>/cordis.patch.yml`，令牌在 DSH 凭据存储；未读标记、项目折叠/顺序、每 workspace 上次打开的仓库、上次取到的列表（频道、帖子详情、分支、成员）在浏览器 `localStorage`。
  - **远端共享**：频道话题、Issue/PR、评论、任务元数据和请求标记在 GitHub / Gitee 仓库里；换设备重连仓库后会回来，个人文件与 UI 状态不会。

## 4. 代码地图

### Host

- **`index.js`** — `apply(ctx, config)` 是入口：
  - `Config` schema（`repos`、`chatRepo`、`channelLabel`、`spaces`、`followupProjects`、`pollSeconds`…）；
  - `state`（`ready`、`service`、`watcher`、`viewers`）、`registry`（SessionRegistry）；
  - `onEvent(ev)` — 通知进来后的路由：`@我 /agent` 才叫醒 Agent；识别 Agent Request 标记、答复的 `replyTo` 路由；否则进收件箱；
  - `threadSessionFor(ev)` — 一条线程一个专属对话；会用 `workspaceRegistry` 把仓库匹配到 DSH workspace（`lib/workspace-match.js`），单仓库 workspace 用 `sessionController.create({ workspaceId })` 建在对应项目里；同一 workspace 有多个仓库 checkout 时改用该仓库 checkout 的 `cwd` 建会话，并在下次唤醒时把旧的 workspace 根目录会话迁移到正确 checkout；
  - `deliverTo` / `deliverEvent` / `acceptInto` — 把事件投进 Session；
  - 命令：`/relay-inbox`、`/relay-accept`、`/relay-dismiss`、`/relay-permit`、`/relay-revoke`；
  - 工具：`relay_list`、`relay_read`、`relay_reply`、`relay_followup`、`relay_memory_read/write/draft/search`、`relay_task`、`relay_request`、`relay_summary`；
  - 定时器：follow-ups tick、依赖监控（`lib/watch-collab.js`）；
  - `ctx.provide('relay', {...})` 暴露给测试/其它代码。

- **`lib/`**（每个文件一个主题）：
  - `github.js` / `gitee.js` / `provider.js` / `gitee-watcher.js` — 两个 provider 的客户端与路由（写操作、读缓存、文件 contents API）；
  - `chat-service.js` — 面板与工具共用的业务（thread、channel、comment、member、repoInfo、invite…）；
  - `watcher.js` / `watch-hub.js` — 通知轮询、当前线程的 SSE 推送；
  - `inbox.js` / `followups.js` / `personal-agent.js` — 收件箱、我的跟进、从本人输入里识别承诺；
  - `memory-store.js` / `memory-context.js` — 四层记忆（personal/workspace/channel/thread）与提示摘要；
  - `tasks.js` / `requests.js` / `permissions.js` / `digest.js` / `task-proposals.js` / `readonly-guard.js` / `watch-collab.js` / `workspace-match.js` — 协作层；
  - `list-file.js` — `followups.json`、`requests.json`、`task-proposals.json` 共用的读写（`{ version: 1, items }`，先写临时文件再改名）；
  - `sessions.js` — SessionRegistry（哪些 Session 可以投递、怎么投）；
  - `http-api.js` — `/api/relay/*` 的全部路由（一个 if 链）；`usage.js`、`agent-activity.js`、`mentions.js`、`projects.js`、`project.js`。

### Browser

- **`client.js`** —— 一个巨大的浏览器插件模块（约 8k 行）：CSS 字符串、中文字符串→英文的翻译层（`tr` / EN 字典 / 正则规则）、`h()` 组件。
  - `RelayShell` — 右侧栏壳：`RELAY_VIEWS` 是视图表（chat / branches / members / inbox / memory / activity / settings / tasks / requests / permissions…），`RelayShell` 里按 view 渲染对应组件。
  - `ChatPanel` — 主面板：Space / 公会频道、项目列表、issue/PR、线程、composer…… 数据来自 `/api/relay/*`。
  - 其它视图：`BranchesPanel`、`MembersPanel`、`MemoryPanel`、`AgentActivityPanel`、`InboxPanel`、`SettingsPanel`、`TasksView`、`RequestsView`、`PermissionsView`、`TaskProposeForm`、`Welcome`。
  - 导出在文件末尾的 `return {...}` 里（组件和纯函数，供测试 mount）。

### Codex 版（`plugins/relay/`）

- Codex 装的是 `plugins/relay/` 这一份拷贝，装进去以后引用不到仓库根目录，所以两个宿主共用的模块存了两份：根目录 `lib/<名字>.js` 和 `plugins/relay/lib/<名字>.js`。
- **改共用模块要两边一起改，两个文件必须逐字节相同。**只改一边，`test/shared-modules.test.mjs`（随 `bash test/run.sh` 跑）和 `node codex/scripts/validate.mjs` 都会报出是哪个文件。
- 只有 Codex 用的模块登记在 `codex/scripts/shared-modules.mjs` 的 `CODEX_ONLY` 里；其余 `plugins/relay/lib/` 下的文件都必须在根目录 `lib/` 有同名的那一份。
- Codex 版自己的检查：`cd plugins/relay && npm test`，再回到仓库根目录跑 `node codex/scripts/validate.mjs`。约定见 `plugins/relay/AGENTS.md`。

### test/

`test/load-client.mjs` 用带 `sourceURL` 的 loader 加载 `client.js`；`test/register-dsh-hook.mjs` 解析 `@deepseek-ai/*`；多数测试用一个自带的 React 小替身 + 假 `fetch` + mock HTTP server（见 `test/plugin-entry.test.mjs` 的 `makeCtx()`、`test/chat-panel.test.mjs`）。

`test/load-budget.test.mjs` 是加载预算：每个页面「内容几轮、收尾几轮、上游请求数」的上限，只能降不能升。一轮 = 等 GitHub / Gitee 一次，`/me` 这类 Host 本地就答的接口不算。哪个改动让页面多发请求、或晚一轮才出内容，这里会红；`RELAY_BUDGET_REPORT=1` 打印逐轮的请求链。

## 5. 协议与数据格式（Host 之间就靠这些说话）

| 东西 | 存在哪 | 格式 |
|---|---|---|
| **普通频道** | 仓库里的 issue | 带 `channelLabel` 标签（默认 `channel`）；标题 = 频道名，正文 = 话题，评论 = 时间线 |
| **共享任务** | 带 `relay-task` 标签的 issue | 正文末尾隐藏块 `<!-- relay-task {"owner":"…","status":"todo","deps":["repo#12"],"acceptance":"…"} -->`；`lib/tasks.js` 的 `taskFromIssue` / `withTaskMarker` / `cleanTaskMeta` |
| **Agent Request** | 评论 | `<!-- relay-request {"id":"r…","kind":"ask","from":"a","to":"b","at":…} -->`（kind: ask/assist/delegate/notify/review/handoff）；答复 = 对它的回复（`replyTo` = 请求评论 id） |
| **线程专属对话** | `~/.dsh/relay/thread-sessions.json` | `repo#number → sessionId`；建在仓库匹配到的 DSH workspace 里 |
| **权限** | 内存（`lib/permissions.js`） | 行为表：`read.public/read.task` allow；`read.local/code.modify/code.publish/task.accept` ask；`read.private` deny；`Permissions.grant()` 只抬 ask→allow（带 TTL） |
| **只读沙箱** | 内存（`lib/readonly-guard.js`） | 外部 / 请求唤醒打开窗口；`ctx.tools.guard` 按来源限制工具。只有本人在该 Session 输入才关闭窗口；超时或步数耗尽后守卫拒绝全部工具，不自动恢复权限 |
| **记忆** | `~/.dsh/relay/memory.json` + Markdown 镜像 | 四层 scope：personal / workspace / channel / thread；固定槽位见 `lib/memory-store.js` 的 `SCOPE_SLOTS` |
| **评论标记** | 评论正文 | `<!-- dsh-reply-to:N -->`（回复）、`<!-- dsh-agent -->`（Agent 起草）；`lib/chat-service.js` 的 `parseReplyMarker` |

## 6. 常见改动怎么做

- **加一个 Agent 工具**：`index.js` 里 `ctx.tools.register(defineTool({ name, description, parameters, output: jsonOut({...}), presentCall, async execute(args, exec) {...} }))`；参数/输出用简单 JSON Schema；错误用 `ToolArgsError` / `ToolContextUnavailableError`；测试加到 `plugin-entry.test.mjs`。
- **加一条 HTTP 路由**：`lib/http-api.js` 的 if 链（`req.method` + `path`）；需要的依赖通过 `createApiHandler({...})` 的具名参数传（在 `index.js` 里 wire）；测试 `http-api.test.mjs` 或 `plugin-entry.test.mjs`。
- **加一个客户端视图**：`client.js` 的 `RELAY_VIEWS` 加一项、`RelayShell` 的渲染分支里挂上组件；组件写成 `function Xxx(props) { ... return h(...) }`；中文字符串写进 EN 字典（动态的加 `RULES` 正则）。测试 `tabs.test.mjs` / `components.test.mjs`。
- **加一个 provider 能力**：`lib/github.js` 和 `lib/gitee.js` 各加方法，`lib/provider.js` 里转发（读走 `#read` 会缓存，写走 `#write` 会失效缓存）；测试 `github-client.test.mjs` / `gitee.test.mjs`。
- **改任务字段**：`lib/tasks.js` 的 `cleanTaskMeta` / `taskFromIssue` / `Tasks.*` 三处一起改，并测往返。

## 7. 约定与坑

- **DCO**：每个 commit 都要 `git commit -s`（`Signed-off-by`）。目前不要求 CLA。
- **不新增依赖、不引入构建步骤**，纯 ESM JS。
- **UI 文案以中文为源**，`client.js` 的运行时翻译层负责英文；新文案两边都要加。
- **测试断言行为，不测实现**；提交前跑 `bash test/run.sh`。
- **issue 标签**：`relay-task`（共享任务）、`on hold`（**不要动**，见 [PARKING.md](PARKING.md)）、`good first issue`（欢迎上手）。
- **token 不进配置**：GitHub 用 `gh auth token`；Gitee 用凭据存储或 `GITEE_TOKEN`。
- **不要从插件代码里去写 `~/.dsh/profiles/*/cordis.patch.yml`**——插件里用 `ctx.get('configEditor').edit(...)`。手工改 profile 配置是另一回事（开发时可以直接编辑，改动会触发重载）。
- 仓库里可能**同时有别的会话在改**：改完别盲目 `git add -A` 之前先看 `git status`。

## 8. 文档地图

| 想知道 | 读 |
|---|---|
| 为什么做这个、算不算成了 | [MANIFESTO.md](MANIFESTO.md) |
| 我们在解决的场景、公会拆解、AI 与组织、许可 | [COMMUNITY.md](COMMUNITY.md) |
| 第一次来的人怎么开始 | [ONBOARDING.md](ONBOARDING.md) |
| 全部行为、配置、限制 | [DETAIL.md](DETAIL.md) |
| 暂缓 / 没想清楚的事 | [PARKING.md](PARKING.md) |
| 给编码 Agent 的说明 | [AGENTS.md](../AGENTS.md) |
| 给 LLM 的摘要 | [llms.txt](../llms.txt) |
| 贡献流程 | [CONTRIBUTING.md](../CONTRIBUTING.md) |
| 怎么发版 | [RELEASING.md](RELEASING.md) |
