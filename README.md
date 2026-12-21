# dsh-relay · Codex 插件市场

[接力 Relay](https://github.com/dsh-relay/dsh-relay) 的 Codex 版，放在一个可直接添加的 Codex 市场源里。仓库只有一个插件：`relay`。Codex 左侧栏的「接力收件箱」直接看通知、跟进和共享任务；频道、频道文档和线程在右侧 Relay 面板里。频道文档和建议与最新 `dsh-relay` 读写同一套仓库数据。

![接力 Relay 的频道和线程](./docs/screenshots/channels.png)

## 在 Codex 里安装

桌面端：

1. 打开 **Plugins**（插件）页面。
2. 点 **Add marketplace**（添加市场），填 `dsh-relay/codex-plugins`。
3. 选市场 `dsh-relay`，安装「接力 Relay」。
4. 新开一个会话，运行 **Setup**（首次设置），或说“检查接力连接”。

命令行：

```sh
codex plugin marketplace add dsh-relay/codex-plugins
codex plugin add relay@dsh-relay
```

从本机目录测试时，把上面的 `dsh-relay/codex-plugins` 换成本地仓库路径：

```sh
codex plugin marketplace add /path/to/codex-plugins
codex plugin add relay@dsh-relay
```

装好后 `codex plugin list` 应显示 `relay@dsh-relay  installed, enabled  0.1.7`。要新开会话，工具、技能和面板才会加载。

看收到消息：Codex 左侧栏点 **More → Customize sidebar**，固定「接力收件箱」，以后直接点它；页面打开时会立刻检查一次通知，之后每 20 秒自动检查。看频道和线程：点 Codex 对话区域右上角的 **Toggle side panel**（两个小圆圈和两条短横线），再点右侧面板顶部的 **+**，选「接力 Relay」。也可以在任意新会话说“打开接力收件箱”或“打开接力面板”。左侧 **Plugins** 只是安装管理页。

不要加 `--sparse .agents/plugins`：插件源码在 `plugins/relay/`，只检出 `.agents/plugins` 会让安装找不到插件目录；整个仓库不到 2 MB。

## 运行要求

- Codex 桌面端或 CLI（0.178.0 已验证）
- Node.js 20+
- GitHub CLI 已登录（`gh auth login`），或 GitHub / Gitee 令牌

不需要 `npm install` 或构建。插件只在本机启动 MCP 服务，没有维护者服务器和遥测。

## 首次设置

安装后，`relay-setup` 技能会调用 `relay_setup action=status`，看账号、凭据来源和已配置仓库；没有 `repos` 时问你要接入哪些仓库，写入配置后打开 `relay_inbox_panel`（想看频道时再打开 `relay_panel`）。

也可以手动配置：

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

默认数据目录是 `~/.codex/relay/`。更长的配置和工具说明见 [`plugins/relay/README.md`](./plugins/relay/README.md)。

## 面板

**全局收件箱**：Codex 左侧栏的「接力收件箱」（没看到就先点 **More → Customize sidebar** 固定），或说“打开接力收件箱”，由 `relay_inbox_panel` 注册为 `global` 入口。它不依赖当前会话，也不用先开右侧面板；打开后默认落在「收件箱」，同一页可切到「跟进」「任务」和频道树。页面打开时立刻拉一次通知，之后每 20 秒自动检查，显示真实待处理数量；页面没打开或 Codex 关闭时不会后台轮询，Codex 左侧栏图标本身也不显示真实未读数。

**右侧面板**：右侧面板顶部点 **+**，选「接力 Relay」；也可以让 Codex 调 `relay_panel`，或说“打开接力面板”。面板在当前会话的 side panel 打开，默认是频道列表，沿用 dsh-relay 的 Quiet Rail：左侧轨道放「收件箱」「跟进」和频道树，右侧是频道文档、线程、收件箱、跟进和共享任务。浅色、暗色和窄栏都从宿主颜色派生。

![跟进和审批预览](./docs/screenshots/followups.png)

![频道文档的建议、冲突和合入](./docs/screenshots/channel-suggestions.png)

![合入频道文档前的二次确认](./docs/screenshots/channel-merge.png)

![暗色主题下的频道线程](./docs/screenshots/dark.png)

![窄栏下的收件箱](./docs/screenshots/narrow.png)

![窄栏下的频道文档修改](./docs/screenshots/narrow-channel.png)

## 0.1.7 更新

- 新增全局入口 `relay_inbox_panel`（`global` entrypoint）：在 Codex 左侧栏固定「接力收件箱」后，不用先打开右侧 Relay，直接看通知、跟进和共享任务。
- 全局收件箱打开时立刻拉一次 GitHub / Gitee 通知，之后每 20 秒自动检查；页面切到后台暂停，回来立即检查。
- 页面内显示真实待处理数量。Codex 左侧栏图标本身不显示动态未读数；Codex 关闭时不能在后台检查。

## 0.1.6 更新

- `relay_panel` 注册为右侧面板的 `thread` 入口，带「接力 Relay」标题和彩色图标；打开右侧面板后，点顶部 `+` 就能看到它，不用先让模型调用工具。
- 「收件箱」和「跟进」仍在面板内部左上角；文档补上从 `Toggle side panel` → `+` →「接力 Relay」进入的路径。

## 0.1.5 更新

- `relay_read` 读取频道时额外返回 `viewerCanWrite`（能查到仓库权限时），与 `dsh-relay` 的频道权限判断一致。
- 没有写权限的成员在建议卡片上看到「等待有写权限的成员合入」，不再显示点了会被拒绝的「合入第 N 版」按钮。

## 0.1.4 更新

- 对齐最新 `dsh-relay` 的频道文档：频道正文顶部常驻、隐藏版本尾标、旧频道按第 1 版读取；成员先发补充/替换建议评论，有写权限的人二次确认后合入并升版；版本落后、正文被外部改动、替换原文缺失或不唯一时显示冲突，不覆盖正文。
- 面板新增「频道文档」「建议修改」、差异评论、冲突提示和合入确认。
- 左上角拆出独立的「收件箱」和「跟进」入口，各自显示待处理计数。

## 仓库结构

```text
.agents/plugins/marketplace.json   市场目录
plugins/relay/                     插件本体
  plugin.json / mcp.json           Agent Plugins 1.0.0 便携清单
  .codex-plugin/plugin.json        旧版 Codex 兼容清单
  .mcp.json                        旧版 Codex 兼容 MCP 配置
  skills/                          relay 主技能 + relay-setup 首次设置
  assets/                          icon.svg + logo.png
  mcp/                             MCP server 与 vendored ext-apps
  src/ lib/ test/
docs/screenshots/                  面板截图
scripts/validate.mjs               市场包检查脚本
SUBMISSION.md                      公开目录提交清单和测试用例
PRIVACY.md / TERMS.md              隐私说明和使用条款
```

## 检查

```sh
node scripts/validate.mjs
node --test plugins/relay/test/*.test.mjs
```

## 更新插件

1. 修改 `plugins/relay/`，并同步版本号：`plugin.json`、`.codex-plugin/plugin.json`、`package.json`、`mcp/server.mjs`、`src/widget.mjs`。
2. 提交并推送。
3. 用户运行 `codex plugin marketplace upgrade dsh-relay`，再运行 `codex plugin add relay@dsh-relay` 更新已装缓存。
4. 需要上传门户时，重新打 `dist/relay-<version>.zip`。

## 发布

这个仓库已公开在 [`dsh-relay/codex-plugins`](https://github.com/dsh-relay/codex-plugins)，上面的安装命令可直接使用。

ChatGPT 和 Codex 共用的公共插件目录（[提交门户](https://platform.openai.com/plugins)）还需要 OpenAI 的审核；带本地 stdio MCP 服务器的插件目前只接受获 OpenAI 批准的合作方，需要先让 OpenAI 代表把组织加入 allowlist。具体字段、测试用例和步骤写在 [`SUBMISSION.md`](./SUBMISSION.md)。
