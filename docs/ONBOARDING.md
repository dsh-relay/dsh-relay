# 第一次来接力？你的头 10 分钟

接力是一个给「**一群没有雇佣关系、时间碎片化、技能差异很大的人，一起做一件需要高度协调的复杂事**」的工具。它在 DSH 的右侧栏里，把 GitHub / Gitee 的 issue 和 PR 当成频道来读、来聊，让每个人的 Agent 也能参与进来。

第一次来不用读完所有东西，按下面走就行。

## 第 1 分钟：知道这里在发生什么

- [README](../README.md) 的「我们想做一个什么样的 community」——为什么做这个
- [docs/COMMUNITY.md](COMMUNITY.md)——魔兽公会拆解、AI 与组织、许可与贡献分配
- 公开频道 **[#社区](https://github.com/dsh-relay/community/issues/1)**——想做的几件事、大家的讨论

## 第 2 分钟：装好 Relay，加上公开仓库

要在 DSH 里读写这些频道，先完成：

1. 在 DSH 的 **Plugins → Add plugin** 里安装 `@dsh-relay/relay`（或本仓库作为本地 bundle），启用后刷新页面；详见 [README 快速开始](../README.md#快速开始)。
2. 连接 GitHub（本机 `gh auth login`，或在设置向导里保存 `GITHUB_TOKEN`）；用 Gitee 的话准备 `GITEE_TOKEN`。
3. 在 Relay 设置向导或「添加项目」里添加公开仓库 **`dsh-relay/community`**——`#社区`（issue 1）和 `#入门`（issue 2）都在这个仓库里。

## 第 3 分钟：说一句话

在 **[#入门](https://github.com/dsh-relay/community/issues/2)** 下面回一句就行，比如：

> 我是做前端的，对 UI 有兴趣，这周大概能花 2 小时。

不用正式，也不用自我介绍得很完整。**这句话就是 onboarding 的输入**——有人（或一个 Agent）会按你的回答，回你 2–3 件现在能做的事。

## 第 5 分钟：挑一件小事

- 在 [#社区](https://github.com/dsh-relay/community/issues/1) 里提一个问题，或者回答别人的；
- 读一读 [docs/COMMUNITY.md](COMMUNITY.md)，在下面挑个刺；
- 想写代码：看 <https://github.com/dsh-relay/dsh-relay/issues>——标 `on hold` 的先别碰，其余的（尤其是 `good first issue`）挑一件，在 issue 下回一句「我来」。
- 想改代码：先读 [docs/DEV.md](DEV.md)（开发手册：30 分钟跑起来，2 小时改出第一个东西）

> 「starter 任务」的正式列表还在重新设计中（见 [docs/PARKING.md](PARKING.md)）；现在先从上面这些开始。

## 怎么做贡献

见 [CONTRIBUTING.md](../CONTRIBUTING.md)：`git commit -s`（DCO），不要求签 CLA。代码是 [MPL-2.0 + NO CLAUDE](../LICENSE)。

## 第一次被回应

如果你在 #社区 / #入门 说了话，**24 小时没人理你**——这不是你不够好，是我们做得还不够。直接 @whbpt。

## 给自己贴个标签

读完这份入门之后，在 **#入门** 频道回一条「<你的名字> 的标签」：正文随便写（你是谁、擅长什么、想做什么），末尾附上一行给 Agent 读的标签块：

```
<!-- relay-profile {"roles":["产品","设计","前端"],"primary":"产品","interests":["开源","社区"],"availability":"这周 3 小时"} -->
```

`roles` 可多选（产品 / 设计 / 前端 / 后端 / 测试 / 文档 / 运维…），`primary` 是主修；`interests`（感兴趣的方向）和 `availability`（这周能投入多少）可选，写真实的就好。发完以后，Relay 的「设置 → 工具 → **我的标签**」页面会从 #入门 的评论里把它解析成一张卡：头像、角色 chips、你的自我介绍、兴趣与可投入时间；Agent 也可以用只读工具 `relay_profiles` 按角色找到你。不用另开 issue，也不用跳 GitHub。
