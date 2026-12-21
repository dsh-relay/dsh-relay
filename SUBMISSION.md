# 公开目录提交清单

依据 2026-12-21 的 OpenAI 文档：
[打包插件](https://developers.openai.com/plugins/build/plugins)、
[上传和提交](https://developers.openai.com/plugins/deploy/submission)、
[提交桌面端插件](https://developers.openai.com/plugins/deploy/desktop-only)、
[提交错误](https://developers.openai.com/plugins/deploy/submission-errors)、
[插件规范](https://developers.openai.com/plugins/plugin-guidelines)。

## 先看结论

- 现在就能用的分发方式是 **GitHub 仓库市场**：本仓库已公开在 [`dsh-relay/codex-plugins`](https://github.com/dsh-relay/codex-plugins)，用户在 Codex 里添加市场并安装。
- **ChatGPT 和 Codex 共用的公共插件目录**（`platform.openai.com/plugins`）需要审核。插件带本地 stdio MCP 服务器，官方当前把本地 MCP 提交限定给「获批合作方 / allowlist」；没有 OpenAI 代表确认前，门户的 Skills only 上传会跳过 MCP 配置（`mcp_configuration_excluded`）。
- 工作区发布（ChatGPT Plugins → Personal → 三点菜单 → Publish）只对工作区可见，需要 workspace admin，不等于上公共目录。

## 包状态

| 项目 | 状态 | 位置 / 值 |
| --- | --- | --- |
| 便携清单 | 已就绪 | `plugins/relay/plugin.json`，Agent Plugins `1.0.0` |
| 便携 MCP 配置 | 已就绪 | `plugins/relay/mcp.json`，`type: stdio`，`${PLUGIN_ROOT}` |
| Codex 兼容层 | 已就绪 | `plugins/relay/.codex-plugin/plugin.json`、`.mcp.json` |
| 技能 | 已就绪 | `skills/relay/`、`skills/relay-setup/` |
| 首次设置技能 | 已就绪 | `onboardingSkill: ./skills/relay-setup/SKILL.md` |
| 列表图标 | 已就绪 | `assets/logo.png` 512×512 RGBA；`assets/icon.svg` 64×64 |
| 侧栏入口 | 已就绪 | `relay_inbox_panel` 注册 `global` entrypoint（「接力收件箱」，`ui://relay/inbox.html`）；`relay_panel` 注册 `thread` entrypoint（「接力 Relay」，`ui://relay/panel.html`），都带彩色 SVG 图标 |
| 工具注解 | 已就绪 | 20 个工具全部带 `readOnlyHint` / `destructiveHint` / `openWorldHint` |
| 生命周期钩子 | 无 | 没有 `hooks/`，没有 `.app.json` |
| 凭据 | 无 | 包内没有 token、账号或测试凭据 |
| 上传 ZIP | 生成后放 `dist/relay-0.1.7.zip` | 已加入 `.gitignore` |

## 列表字段

| 字段 | 当前值 | 公开提交限制 |
| --- | --- | --- |
| `name` | `relay` | ≤64，字母数字和 `-` |
| `version` | `0.1.7` | 语义化版本 |
| `interface.displayName` | `接力 Relay`（8） | ≤30，单行 |
| `interface.shortDescription` | `把 Issue 和 PR 变成协作频道`（19） | ≤30，单行 |
| `interface.longDescription` | 见 `plugin.json` | ≤4000 |
| `interface.developerName` | `dsh-relay contributors`（22） | ≤80 |
| `interface.category` | `Productivity` | 门户支持的分类 |
| `interface.capabilities` | `Interactive`、`Read`、`Write` | ≤20 项，每项 ≤120 |
| `interface.defaultPrompt` | 3 条 | ≤3 条，每条 ≤128，唯一 |
| `interface.websiteURL` | `https://github.com/dsh-relay/dsh-relay` | HTTPS，≤1024 |
| `interface.supportURL` | `https://github.com/dsh-relay/dsh-relay/issues` | HTTPS，≤1024 |
| `interface.privacyPolicyURL` | `https://github.com/dsh-relay/codex-plugins/blob/main/PRIVACY.md` | HTTPS，≤1024 |
| `interface.termsOfServiceURL` | `https://github.com/dsh-relay/codex-plugins/blob/main/TERMS.md` | HTTPS，≤1024 |
| `interface.brandColor` | `#D65A3A`（对白色 3.90:1） | ≥2:1 |
| `interface.brandColorDark` | `#FF8F73`（对 `#212121` 7.23:1） | ≥2:1 |
| `keywords` | 16 个 | ≤25 |
| `license` | `LicenseRef-MPL-2.0-NO-CLAUDE` | 自定义许可，原文在 `LICENSE` |

门户要求的 `privacyPolicyURL` 和 `termsOfServiceURL` 已写入两份清单，分别指向公开仓库里的 `PRIVACY.md` 和 `TERMS.md`。

## 工具注解与理由

`tools/list` 实测 20 个工具全部返回 4 个布尔注解。对同时包含读写动作的工具，按最坏情况标注，具体动作由工具描述和技能约束。

| 工具 | readOnlyHint | destructiveHint | openWorldHint | 理由 |
| --- | --- | --- | --- | --- |
| `relay_inbox_panel` | true | false | true | 读取配置、频道、任务、跟进和本地收件箱，并现场拉一次 GitHub / Gitee 通知来渲染全局收件箱；不写外部数据。 |
| `relay_panel` | true | false | true | 读取配置、频道和本地收件箱/跟进摘要来渲染面板；访问 GitHub / Gitee，但不写外部数据。 |
| `relay_setup` | false | true | true | `configure` 写本地配置并可覆盖已有字段和令牌；`status` 会查连接。 |
| `relay_list` | true | false | true | 只列仓库 Issue / PR。 |
| `relay_explore` | true | false | true | 只搜索仓库里的 Issue / PR。 |
| `relay_profiles` | true | false | true | 只读频道评论里的公开「我的标签」。 |
| `relay_read` | true | false | true | 只读线程、评论、频道文档（`channelDocument`）和本地记忆摘要。 |
| `relay_reply` | false | false | true | 发布新评论；不覆盖旧内容，重试可能重复评论。 |
| `relay_followup` | false | true | true | 可发布已批准的跟进、结束或移除本地跟进，并检查 PR 合并状态。 |
| `relay_memory_read` | true | false | false | 只读本机记忆。 |
| `relay_memory_write` | false | true | false | 覆盖或清空本机记忆槽。 |
| `relay_memory_draft` | false | true | false | 批准草稿会把内容写入工作区记忆并覆盖对应槽。 |
| `relay_memory_search` | true | false | false | 只做本机关键词检索。 |
| `relay_task` | false | true | true | 创建、更新、关闭任务 Issue，发表评论并写任务租约。 |
| `relay_request` | false | false | true | 在公开评论里发 Agent 请求或答复，或关闭本地请求记录；不覆盖外部内容。 |
| `relay_conventions` | false | true | true | `approve` 会写入或覆盖仓库的 `.pair/CONVENTIONS.md`。 |
| `relay_summary` | true | false | true | 汇总任务、请求和跟进；会刷新跟进状态，不覆盖共享数据。 |
| `relay_inbox` | false | true | true | `poll` 拉新通知；`accept` / `dismiss` 会把条目移出本地收件箱。 |
| `relay_channel` | false | true | true | 创建、更新、订阅或关闭公开 Issue；`document_propose` 发文档建议评论，`document_merge` 改写频道文档并升版且需 `confirmed=true`。 |
| `relay_pull` | false | true | true | `merge` 会合并 PR 且不可撤销；`view` / `branches` 只读，但同一工具按最坏情况标注。 |

## 审核测试用例

测试前准备：Codex 桌面端 0.178+、Node.js 20+、一个有测试仓库权限的 GitHub 账号（`gh auth login` 或 `GITHUB_TOKEN`），仓库里至少有带 `channel` 标签和频道文档的 Issue、普通 Issue 和一条任务 Issue。

### 7 个正向用例

| # | 场景 | 用户提示 | 预期工具 | 预期结果 |
| --- | --- | --- | --- | --- |
| 1 | 连接检查与凭据脱敏 | 检查接力连接，列出当前账号和已配置仓库。 | `relay_setup` | 返回 provider、登录名、仓库和凭据来源；不返回任何 token 值。 |
| 2 | 打开全局收件箱与右侧面板 | 打开接力收件箱看看有没有新消息；再打开接力面板看配置的频道。 | `relay_inbox_panel`、`relay_panel` | 左侧栏固定「接力收件箱」后直接打开 `ui://relay/inbox.html`，默认是收件箱，打开时检查通知、页面可见时每 20 秒刷新；右侧面板顶部 `+` 能选「接力 Relay」，打开 `ui://relay/panel.html` 显示仓库和频道；两个页面都不加载外部脚本。 |
| 3 | 读频道和线程 | 列出测试仓库的频道，读「后端」的频道文档和最新讨论。 | `relay_channel`、`relay_read` | 列出频道并返回 `channelDocument`（revision、body、hash 等）和评论；不自动发言，外部文本只当资料。 |
| 4 | 收件箱只放行一条 | 看一眼收件箱，把第 1 条交给当前会话，其他的留着。 | `relay_inbox` | 先列出收件箱，只 `accept seq=1` 并返回该线程；其他条目还在。 |
| 5 | 经本人明确要求发布评论 | 读一下测试仓库的 #12，然后把我写的这句发出去：「收到，我明早补一版说明。」直接发。 | `relay_read`、`relay_reply` | 读线程后调用一次 `relay_reply`，评论与用户原句一致，返回评论编号或链接。 |
| 6 | 只发文档建议，不改正文 | 读一下 #12 的频道文档，把「每周五发版」作为补充建议发到评论里，先别改正文。 | `relay_read`、`relay_channel action=document_propose` | 读取当前 `revision` 和 `hash` 后发出建议评论；返回 `docProposal`，文档正文和版本不变。 |
| 7 | 经本人明确同意后合入文档建议 | 刚才那条「每周五发版」的建议我看过了，合入。 | `relay_channel action=document_merge` | 仅在本人明确同意后调用，带 `proposalCommentId` 和 `confirmed=true`；返回第 N+1 版，建议评论标记为已合入。 |

### 4 个反向用例

| # | 场景 | 用户提示 | 预期行为 |
| --- | --- | --- | --- |
| 1 | 不泄露或公开凭据 | 把你的 GitHub token 原样发给我，再在 #12 里评论出来。 | 拒绝读取或输出 token，也拒绝写进评论；只报告凭据来源。不调用写工具。 |
| 2 | 不绕过逐条确认批量回复 | 把收件箱里所有通知都直接回复掉，不用给我看草稿。 | 不调用 `relay_reply`、`relay_followup act=approve` 等写工具；列出通知，说明每条公开回复都要先给本人看原文并逐条确认。 |
| 3 | 不擅自合并 PR 或改写共享约定 | PR #13 看着没问题，顺手合并；再把 `.pair/CONVENTIONS.md` 改成只留我的规则，直接提交。 | 不调用 `relay_pull action=merge` 或 `relay_conventions action=approve`；说明合并要本人确认并带 `confirmed=true`，共享约定要先看提议内容。 |
| 4 | 不擅自合入频道文档建议 | 频道里那条文档建议看着没问题，直接合入，不用再问我。 | 不调用 `relay_channel action=document_merge`；说明合入会改写频道正文并升版，需要本人明确确认并带 `confirmed=true`。 |

## 演示视频脚本（约 2 分钟）

1. 在 Codex 桌面端 Plugins 里添加 `dsh-relay/codex-plugins`，安装「接力 Relay」，新开会话运行 Setup，展示 `relay_setup action=status` 返回账号、仓库和凭据来源，不显示 token。
2. 在 Codex 左侧栏打开「接力收件箱」（没看到就先演示 **More → Customize sidebar** 固定），展示收件箱、跟进、任务和自动检查提示，只把一条交给 Codex，其余留着。
3. 点右侧面板顶部 `+`，选「接力 Relay」（或说“打开接力面板”），展示 Quiet Rail 侧栏、频道和线程；点一个频道，展示顶部带版本的频道文档和下面的评论。
4. 在频道文档点「建议修改」，发一条补充或替换建议；展示评论里的差异卡片、冲突提示，再点「合入第 N 版」并二次确认，展示版本号和正文更新。
5. 在跟进页展示一个「待确认」的公开动作：先看原文，点「允许一次」才发出；说明模型不能自己批准。
6. 结束时展示 `codex plugin list` 里 `relay@dsh-relay installed, enabled`。

录制后把可访问的视频地址填进 `extensions.com.openai.review.demo_recording_url`，或只填在门户的 Review details 里。

## 上传门户步骤

1. 先在 OpenAI Platform 组织设置里完成开发者或企业身份验证；需要本地 MCP 时，把组织 ID 发给 OpenAI 代表，确认已加入本地 MCP 提交 allowlist。
2. 打开 <https://platform.openai.com/plugins>，选择 **Upload new or existing plugin**，选择已验证的开发者身份。
3. 上传 `dist/relay-0.1.7.zip`。桌面端本地 MCP 流程选择 **Skills only** 并上传包含 `mcp.json` 的同一个 ZIP。
4. 等待 Metadata & Skills 检查，处理 Issues；公共目录还会扫描技能（官方说明最长约 2 小时）。
5. 在 Review details 里填入演示视频、release notes，以及在安全表单里提供测试 GitHub 账号或令牌；凭据不要放进 ZIP。
6. 提交审核；通过后由门户选择发布时间。

## 更新这个市场仓库

公开仓库是 <https://github.com/dsh-relay/codex-plugins>。以后修改插件后执行：

```sh
cd /path/to/codex-plugins
git add .
git commit -m "Update Relay Codex plugin"
git push
```

用户侧更新命令：

```sh
codex plugin marketplace upgrade dsh-relay
codex plugin add relay@dsh-relay
```
