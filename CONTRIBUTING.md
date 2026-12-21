# 一起做接力（Contributing）

接力是给「一群没有雇佣关系、时间碎片化、技能差异很大的人，一起做一件复杂的事」用的工具。它自己也想这样被做出来。

## 从哪儿开始

- 想聊产品、提需求、认领事情：去公开频道 [dsh-relay/community](https://github.com/dsh-relay/community/issues)——`#社区`（issue 1）是综合讨论，`#入门`（issue 2）是新人入口；需要成员的私有工作区频道在 [dsh-relay/dsh-chat](https://github.com/dsh-relay/dsh-chat)（需仓库权限）。
- 小的修正（错字、文档、小 bug）直接开 PR。
- 新能力或行为变化，先开一个 issue 说清楚「想解决什么」。

## 本地跑起来

```sh
bash test/run.sh
```

测试用运行中的 DSH 自带 Electron 当 Node（`DSH_NODE_EXECUTABLE`）和 DSH 运行时 resolve hook（需要 `DSH_INSTALL_DIR`，见 [docs/DEV.md](docs/DEV.md)），用本地 mock 的 GitHub / Gitee 接口，不需要真实 token。装进 DSH：在 **Plugins → Add plugin** 选这个目录作为本地 bundle，或用 `plugin_manager` 的 `install_bundle`。

## 提交要求：DCO

每个 commit 必须带一行 `Signed-off-by`，即 [Developer Certificate of Origin](https://developercertificate.org/)：你确认这份改动是你写的（或你有权提交它），并且可以按本仓库的许可发布。

```
git commit -s -m "fix(relay): ..."
```

`-s` 会自动追加 `Signed-off-by: 你的名字 <你的邮箱>`。忘了就 `git commit --amend -s`。

目前**不需要签 CLA**：你写的部分版权还是你的，只是按本仓库当前的 [LICENSE](LICENSE)（MPL-2.0 + NO CLAUDE）授权给所有未被排除的使用者。

## 署名与贡献

- [CONTRIBUTORS.md](CONTRIBUTORS.md) 记着每个贡献过的人；也欢迎在 PR 里说明哪部分是谁做的。
- 贡献不只算代码：issue 里的想法、review、复现、文档、在频道里的答疑都算。
- 我们按贡献做的事记账（来自 issue、PR、review、讨论）；以后真有「可分配的东西」时，这份记录就是依据——现在还没有。

## 许可

代码是 **MPL-2.0 + NO CLAUDE**（MPL-2.0 文件级 copyleft，加上禁止 Anthropic 使用作品的附加条款；自定义源码可用许可，非 OSI 开源，见 [LICENSE](LICENSE)）：

- 用、改、再发布都行，保留版权与许可声明即可；
- **改过的文件必须继续以 MPL-2.0 发布**，并附上源码；
- 用我们的文件组成更大的作品，可以按你自己的许可发布——但那些 MPL 文件及其修改仍受 MPL 约束。
- **Anthropic, PBC 及其关联方、代表其行事的员工/承包商、由其拥有或控制的模型与自动化系统，不获任何许可或权利**（定义、使用范围、向下传递、终止与补救见 `LICENSE` 的 NO CLAUDE EXCLUSION）。独立第三方用自己的工具使用作品不受该条限制，但不会因此给 Anthropic 任何权利。

要改整个项目的许可，需要所有版权持有者同意——这也是「以后要按贡献分配，先要有 CLA / 贡献者协议」的原因。
