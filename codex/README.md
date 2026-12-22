# dsh-relay · Codex 插件市场

[接力 Relay](https://github.com/dsh-relay/relay) 的 Codex 版。Codex 市场入口在仓库根的 `.agents/plugins/marketplace.json`，插件本体在 [`plugins/relay/`](../plugins/relay/README.md)（当前版本 `0.2.10`）；本目录保留市场说明、截图和校验脚本。

Codex 左侧栏的「接力收件箱」直接看通知、跟进、任务和 Agent 请求；右侧 Relay 面板里是项目频道、Issue / PR 线程、Space（公会）、记忆、权限、分支、成员、Agent 动态和设置。当前模型与 `dsh-relay` 0.1.18 对齐：

- 普通频道只有标题、话题和评论；不再有项目文档、文档建议或共享约定对象。旧文档、Agent 请求和标签的隐藏标记不会显示在面板里，编辑评论后仍保留在 GitHub 上；
- 项目上下文来自当前 Codex 线程的 rollout（`cwd`、runtime workspace roots）和配置的 `workspaceRoots` 里的本地 Git 检出；当前项目目录带 GitHub / Gitee remote 时，打开 Relay 会自动识别并跟随这个仓库，不用先写进 `repos`。项目树默认只显示当前工作区里的仓库和 `repos` 里配置的仓库，其余可以在项目菜单里归档，不会从磁盘或 GitHub 上删掉。Codex 没有 DSH 的 Session 或 workspace 注册表；
- Agent Request 可以把一条普通评论关联为答复，只在本机记录作者、链接和原文，不改公开线程；
- 任务交接在 Issue 正文里保留原评论链接、节选和验收条件；认领是租约，过期自动释放，依赖完成、任务转给你、请求接手会进收件箱；
- 送进收件箱的通知带作者和摘要，频道通知带频道标记，自己发的评论不会提醒自己。

![接力 Relay 的频道话题和消息](./docs/screenshots/channels.png)

## 在 Codex 里安装

桌面端：

1. 打开 **Plugins**（插件）页面。
2. 点 **Add marketplace**（添加市场），填 `dsh-relay/relay`。
3. 选市场 `dsh-relay`，安装「接力 Relay」。
4. 新开一个会话，运行 **Setup**（首次设置），或说“检查接力连接”。

命令行：

```sh
codex plugin marketplace add dsh-relay/relay
codex plugin add relay@dsh-relay
```

从本机目录测试时，把上面的 `dsh-relay/relay` 换成本地仓库根目录：

```sh
codex plugin marketplace add /path/to/dsh-relay
codex plugin add relay@dsh-relay
```

装好后 `codex plugin list` 应显示 `relay@dsh-relay  installed, enabled  0.2.10`。要新开会话，工具、技能和面板才会加载。

在带 GitHub / Gitee remote 的项目会话里打开 Relay，面板会直接读取当前 Codex 线程的工作目录和这个项目的 git remote，把仓库列在左侧项目树里并自动选中。不需要先运行设置，也不用把仓库写进 `repos`。还没连接账号时，这个项目仍会留在项目树里，主区直接给出连接入口，点一下就会打开对应的令牌表单。

看收到消息：Codex 左侧栏点 **More → Customize sidebar**，固定「接力收件箱」，以后直接点它；页面打开时会立刻检查一次通知，之后每 20 秒自动检查，切到后台暂停，回来立即检查。桌面通知默认开启，不开页面时 MCP 进程也会在后台检查并弹系统通知。看频道和线程：点 Codex 对话区域右上角的 **Toggle side panel**（两个小圆圈和两条短横线），再点右侧面板顶部的 **+**，选「接力 Relay」。也可以在任意新会话说“打开接力收件箱”或“打开接力面板”。左侧 **Plugins** 只是安装管理页。

不要加 `--sparse .agents/plugins`：插件源码在 `plugins/relay/`，只检出 `.agents/plugins` 会让安装找不到插件目录；整个仓库不到 2 MB。

## 运行要求

- Codex 桌面端或 CLI（0.178.0 已验证）
- Node.js 20+
- GitHub CLI 已登录（`gh auth login`），或 GitHub / Gitee 令牌

不需要 `npm install` 或构建。插件只在本机启动 MCP 服务，没有维护者服务器和遥测。

## 首次设置

安装后，`relay-setup` 技能先用 `relay_setup action=status` 看账号、凭据来源、已配置仓库和本地数据目录，再用 `relay_setup action=project_context` 看当前 Codex 项目映射到哪个仓库。识别到 GitHub / Gitee remote 时，它会直接告诉你当前项目已自动映射，不用先配置 `repos`。当前项目没有 remote、或者你还要接入别的仓库时，才会问你要 `owner/name` 和备用频道仓库 `chatRepo`，写入配置后打开 `relay_inbox_panel`（想看频道时再打开 `relay_panel`）。

`repos` 和 `chatRepo` 可以只放额外要接入的仓库；当前项目有 remote 时不填也能用。也可以手动配置：

```json
{
  "action": "configure",
  "config": {
    "provider": "github",
    "repos": ["dsh-relay/dsh-chat", "dsh-relay/relay", "dsh-relay/community"],
    "chatRepo": "dsh-relay/dsh-chat",
    "channelLabel": "channel",
    "workspaceRoots": ["~/code"],
    "spaces": [{ "name": "团队", "orgs": ["dsh-relay"] }]
  }
}
```

`workspaceRoots` 用来扫描本地 Git 检出（`relay_setup action=local_repos`）。当前项目没有 remote、或者要加别的仓库时，可以在面板「添加项目」里从账号仓库或本地检出中选，也可以把仓库克隆进工作区根目录。不想在项目树里长期看到的仓库，点项目右侧 `⋯` 里的「归档项目」；侧栏底部的「已归档 · N」可以展开后点「恢复」。归档状态只存在本机，不会删除仓库、Issue 或记忆。默认数据目录是 `~/.codex/relay/`。更长的配置和工具说明见 [`plugins/relay/README.md`](../plugins/relay/README.md)。

## 面板

**全局收件箱**：Codex 左侧栏的「接力收件箱」（没看到就先点 **More → Customize sidebar** 固定），或说“打开接力收件箱”，由 `relay_inbox_panel` 注册为 `global` 入口。它不依赖当前会话，也不用先开右侧面板；打开后默认落在「收件箱」，同一页可切到「任务」「Agent 请求」，并显示我的跟进、等待中的任务和 Agent 动态。页面打开时立刻拉一次通知，之后每 20 秒自动检查；桌面通知默认开启，MCP 进程启动后会在后台轮询并发系统通知。Codex 左侧栏图标本身不显示真实未读数。

**右侧面板**：右侧面板顶部点 **+**，选「接力 Relay」；也可以让 Codex 调 `relay_panel`，或说“打开接力面板”。面板在当前会话的 side panel 打开，默认是频道列表：左侧轨道放「收件箱」、项目树（频道 / Issue / Pull Requests，可折叠）、Space 与公会频道和设置齿轮；右侧是频道、线程、任务、Agent 请求、权限、记忆、我的标签、分支、成员、Agent 动态和设置。当前项目里识别到 GitHub / Gitee 仓库时，首次打开会显示自动识别的仓库，「添加项目」里这个仓库会标成「当前项目」。每个项目的 `⋯` 菜单里有分支、成员、记忆、Agent 动态、归档项目和移除项目；归档后的项目收在项目树底部的「已归档 · N」里，点「恢复」回到列表。当前会话自动识别的项目会一直保留，换到别的项目后可以归档。消息菜单里的「作为请求答复」可以把普通评论关联到待答复的 Agent Request。浅色、暗色和窄栏都从宿主颜色派生。

**桌面通知**：默认开启（系统有可用通知工具时）。MCP 进程启动时会连接并轮询通知，按系统通知工具提醒，可设免打扰时段；可在面板「设置」里关闭。

![收件箱里的通知、跟进和审批预览](./docs/screenshots/followups.png)

![暗色主题下的频道线程](./docs/screenshots/dark.png)

![窄栏下的收件箱](./docs/screenshots/narrow.png)

## 仓库结构

```text
仓库根目录：
.agents/plugins/marketplace.json    Codex 市场目录
plugins/relay/                      Codex 插件本体
codex/                              市场说明、截图、提交清单和校验脚本

plugins/relay/：
  plugin.json / mcp.json           Agent Plugins 1.0.0 便携清单
  .codex-plugin/plugin.json        旧版 Codex 兼容清单
  .mcp.json                        旧版 Codex 兼容 MCP 配置
  skills/                          relay 主技能、relay-setup、github-issue、gitee-issue
  assets/                          icon.svg、logo.png、mark
  mcp/                             MCP server 与 vendored ext-apps
  src/ lib/ test/                  运行时、共享业务模块、面板和测试

codex/：
  docs/screenshots/                面板截图
  scripts/validate.mjs             市场包检查脚本
  scripts/shared-modules.mjs       共用模块一致性检查（plugins/relay/lib 与根目录 lib）
  SUBMISSION.md                    公开目录提交清单和测试用例
  PRIVACY.md / TERMS.md            隐私说明和使用条款
```

## 检查

```sh
node codex/scripts/validate.mjs
node --test plugins/relay/test/*.test.mjs
```

校验脚本同时检查 `plugins/relay/lib/` 里的共用模块和根目录 `lib/` 逐字节相同，不一致时会报出是哪个文件；只改了一边的，把另一个文件改成一样再提交。

## 更新插件

1. 修改 `plugins/relay/`，并按需同步版本号：`plugin.json`、`.codex-plugin/plugin.json`、`package.json`、`mcp/server.mjs`、`src/widget.mjs`。
2. 提交并推送。
3. 新用户添加 `dsh-relay/relay`；从旧 `codex-plugins` 市场迁过来的用户先移除旧市场，再添加新地址并安装。
4. 需要上传门户时，在 `codex/` 下重新打 `dist/relay-<version>.zip`。

## 发布

Codex 市场位于 [`dsh-relay/relay`](https://github.com/dsh-relay/relay)，上面的安装命令可直接使用。旧的 `dsh-relay/codex-plugins` 只保留作迁移入口，不再作为主开发仓库。

ChatGPT 和 Codex 共用的公共插件目录（[提交门户](https://platform.openai.com/plugins)）还需要 OpenAI 的审核；带本地 stdio MCP 服务器的插件目前只接受获 OpenAI 批准的合作方，需要先让 OpenAI 代表把组织加入 allowlist。具体字段、测试用例和步骤写在 [`SUBMISSION.md`](./SUBMISSION.md)。
