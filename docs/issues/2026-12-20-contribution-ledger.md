# [提案] 贡献账本 v0：用 AI 裁决基础投入，用市场发现系数

## 背景

Relay 要让大量互不雇佣的人和他们的 Agent 一起做一个巨大项目。要做这件事，
社区需要一个**可信、透明、可审计的贡献记录**：

- 让每个人的投入被看见、被记住；
- 以后可以真的按贡献谈**所有权 / 收益 / 治理**，而不是靠印象和关系；
- 同时不把社区变成一个“刷分游戏”或者一个由人来回吵架的委员会。

仓库里之前已经有过两版粗糙想法（`docs/PARKING.md` 的“贡献账本（暂停）”、
`docs/COMMUNITY.md` 的 EP/DKP 类比）。这个提案把它们收束成一个可以分阶段
实现的方案。

## 核心决定（已讨论）

1. **未来用途**：账本将来支撑所有权、收益分配、治理权重；但**现在只记原始事实
   与基础投入**，权重/系数以后再说，规则可版本化重算。
2. **归属**：只记到人（GitHub/Gitee 登录账号）。Agent 代做的都算主人；记录里
   可保留 executor / Agent 作为溯源，但不单独计权。
3. **基础单位**：模型 API 成本（tokens × 模型价目） + Agent 活跃时间。
   - 取自 DSH 的 session usage（assistant 消息带 `usage`）与活跃时长；
   - **失败的尝试也算**：先如实记录投入，结果另记；
   - 早期/后期、职责、分工的系数以后再定。
4. **规则先定，AI 全程裁判**：所有计分/核验规则在开始前写死在公开的 policy 里；
   AI 按规则判角色、核验证据、估算历史、算结算并给出理由与版本；人只负责
   改规则、处理系统异常/争议，不做日常个案裁决。
5. **账本载体**：项目仓库里的公开账本（`.relay/ledger/`，随 git 提交）。
6. **试点仓库**：`dsh-relay/relay`；**回填全部可见历史**（PR / review / task）。
   历史缺少真实遥测的 token/时间，由 AI 根据证据估算并标注 `estimated: true`。
7. **第一版（Phase 1）**：最小账本 MVP——自动收录硬证据 + 基础投入，写进仓库，
   可视化个人贡献时间线。DKP、系数、兑换放到后续阶段。

## 分层模型

| 层 | 内容 | 谁产生 | 可变性 |
|---|---|---|---|
| L0 事实 | PR merged、review、task done/abandoned… + 证据链接 | 自动采集 | 不可改；修正用追加事件 |
| L1 投入 | API 成本、tokens、活跃时间（失败也算；历史可估算） | DSH session / AI 估算 | 附录式追加 |
| L2 判断 | 角色归类、有效性、异常、历史估值 | AI（按 policy） | 追加新判断，不覆盖旧判断 |
| L3 结算 | 里程碑/赛季的 DKP、所有权份额、治理权重 | 以后的策略/市场 | 可重算快照，不写回 L0-L2 |

### 关于“系数交给市场”

**不能交给市场的基础规则（宪法层）**：计量单位、证据标准、归属、去重、防刷底线、
账本不可变、治理权不能被 DKP 购买、规则变更的公开程序。

**可以交给市场发现的系数（市场层）**：

- **任务悬赏价**：任何人为一个任务/故障/评审挂出 DKP 悬赏；有人认领并交付，
  AI 核验后结算。没人接单 → 悬赏方可提价；秒被抢 → 说明价格高了。
- **角色溢价**：不设中央“职业系数表”。稀缺角色（如 infra / review / 数据标注）
  自然需要更高悬赏才有人接；这个系数通过供需形成。
- **兑换物价格**：社区成员各自提供的“掉落”（结对、带教、优先 review、
  算力/token 额度、徽章/署名、优先体验等）自由挂价，用 DKP 兑换。
- **项目本身的“价格”**：好项目能让人愿意以更低的 DKP 参与（使命、所有权、
  声誉、学习）；玩具项目发再多 credit 也没人要做。credit 的价值来自项目
  真实产出和稀缺掉落，不靠无限印分。

> 市场只决定“价格/溢价”，不决定“什么是贡献、证据是否成立、治理权归谁”。

## 数据与目录

```text
.relay/ledger/
  README.md                  # 规则、字段、如何审计
  policy/v0.md               # 版本化的规则手册（可加 policy/v0.json 机器可读）
  events/YYYY-MM.jsonl       # effort + outcome 原始事实，append-only
  judgements/YYYY-MM.jsonl   # AI 的判断、理由、版本
  settlements/YYYY-MM.json   # 以后的赛季/里程碑结算快照
```

事件 id 确定性生成；重复扫描不会重复入账。修正/撤销只追加新事件，不改历史。
每月/每批由 Host 生成一个 `ledger: YYYY-MM` PR；维护者合并 = 入账确认。

### 事件示例

```json
{"schema":1,"kind":"effort","id":"effort:github:dsh-relay/relay:alice:2026-12-20T10:00:00Z",
 "occurredAt":"2026-12-20T10:00:00Z","person":"alice","repo":"dsh-relay/relay",
 "thread":"github:dsh-relay/relay#42",
 "effort":{"costUsd":1.83,"tokens":{"input":90000,"output":12000,"cache":30000},
           "activeSeconds":1830,"source":"dsh-session","estimated":false}}
{"schema":1,"kind":"outcome","id":"outcome:github:dsh-relay/relay:pr:42:merged:abc123",
 "occurredAt":"2026-12-20T10:05:00Z","type":"pr.merged","person":"alice",
 "subject":{"kind":"pr","number":42,"url":"https://github.com/..."},
 "evidence":{"mergeCommit":"abc123","mergedBy":"maintainer"}}
{"schema":1,"kind":"judgement","id":"judgement:...","eventId":"outcome:...",
 "verdict":"accepted","role":"quality","reason":"...","policyVersion":"v0",
 "model":"...","confidence":0.91,"judgedAt":"..."}
```

## 可视化

- Relay 里的 **「我的贡献」**：按月份、角色/类型分组的个人时间线；
  展示 API 成本、活跃时间、关联 PR/review/task，点进证据。
- **不做公开总分排行 / 不做 DKP 竞赛榜**；后续结算的 DKP 也先个人可见。
- 公开个人页（我的标签）以后可以引用自己的时间线。

## 分期

- **Phase 1（本 issue 的范围）**：账本 MVP
  - 自动采集硬证据（先 GitHub）：`pr.merged`、`pr.review`、`task.done` 等
  - 自动汇总 DSH session 的 API 成本/活跃时间；历史由 AI 估算
  - AI 按 policy 产出 judgement（角色、有效性、异常）
  - 回填 `dsh-relay/relay` 全部可见历史
  - 「我的贡献」时间线可视化
  - 不做：DKP 结算、权重/系数、所有权/收益/治理分配、人工提名、
    逐条审批 UI、团队/公会主体、私有仓库、Gitee
- **Phase 2**：Boss/里程碑与赛季、角色与市场悬赏、DKP 结算
- **Phase 3**：掉落/悬赏市场、算力额度、所有权/收益/治理各自策略

## 待确认 / 实现前要验证

1. 插件能否读到所有 Session 的 token usage / 活跃时间（DSH session 存了
   assistant 消息的 `usage`；要确认读取范围与隐私边界）。
2. 价格的“市场”具体从哪一层开始：先做悬赏挂单，还是先有里程碑结算？
3. 历史估算的输入与口径（PR 规模、review 次数/长度、评论等）以及 `estimated`
   怎么在 UI 上区分。
4. 防刷底线：每人每日/每任务上限、作者自审、重复 PR、空转循环、异常检测；
   这些要在 policy v0 写清楚。
5. 规则版本变更的公开程序；AI 判断出错/争议时的处理入口（Phase 1 可先只提供
   维护者手工修正 vs 追加 judgement）。
6. 账本 PR 由谁合并（首版建议：维护者）。
