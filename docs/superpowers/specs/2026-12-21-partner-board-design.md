# 找搭子（Find a Partner）重新设计

## 目标

把「找搭子」从**只读的招募贴列表**变成一张双向的板子：上面是我自己的**搭子卡**（标签、形象可编辑），下面是**招募贴**和其他**找搭子的人**。

## 现状

- 找搭子 = `client.js` 里静态的 `RECRUIT_POSTS`（一条招募贴，标题+链接+正文），点行只展开正文，不能编辑，没有「我」。
- 我的标签 = 从 #入门 的评论解析 `relay-profile` JSON 块：`roles / primary / interests / availability / intro`。只读；「一键分析我的风格」只是复制一段 prompt。
- 头像目前是 `InitialAvatar`：login 首字母 + 按 login 生成的底色。

## 数据模型：扩展 relay-profile 块

#入门 评论里的块仍然是唯一数据源，加两个可选字段：

```json
{
  "roles": ["全栈", "前端"], "primary": "全栈",
  "interests": ["DSH 插件"], "availability": "2h/天",
  "avatar": { "tone": 3, "emoji": "🛠" },
  "open": true
}
```

- `avatar.tone`：0..7 的底色序号（缺省回退 `avatarTone(login)`）；`avatar.emoji`：可选，缺省显示首字母
- `open`：是否在「找搭子」板上展示（缺省视为 true，老 profile 也能上墙；用户关掉 = false）
- 旧块（没有 avatar / open）照常解析，`parseProfileBlock` 只认已知字段
- `lib/profiles.js`：`parseProfileBlock` 多解析 `avatar` / `open`；`listProfiles` 把它们带进 profile 对象

## UI（`RecruitPanel` → 搭子板）

```
[←] 找搭子

我的搭子卡
  (形象) whbpt                       [编辑]
  主修：全栈 · 可做：#前端 #插件
  "一句话介绍…"   ·  2h/天
  [✓ 正在找搭子]  （开关）
  还没有搭子卡？ [创建我的搭子卡]

招募贴
  招搭子：一起把「接力」做成 DSH 里的开源协作层
  dsh-relay/dsh-relay · 2026-12-20        （点开 = 原地展开正文，同现在）

搭子们 · 按角色筛 [全部][后端][前端] …
  (形象) whbpt  全栈 · 2h/天 · 一句话…
  (形象) alice   后端 · 4h/天 · …
```

- **我的搭子卡**：从 `/profiles` 里按 `viewerLogin` 找到我的 profile。没有 → 「创建我的搭子卡」。
- **编辑**（内联表单）：形象（8 个 pastel 底色 + 可选 emoji）、角色（逗号分隔 tags）、主修（select）、兴趣、可投入时间、一句话 intro。
  - 保存 = 取我在 #入门 那条评论的原文，去掉旧 `relay-profile` 块，接上新块，`POST /api/relay/comment/update { repo, id: 评论 id, body }` → 重新 `/profiles`
  - 「正在找搭子」开关：同样改块里的 `open` 字段
- **搭子们**：`/profiles` 的所有人（`open !== false`）；顶部按角色筛选（复用 我的标签 的 chips 逻辑）；点卡片展开简介。
- **招募贴**：保留现在的 `RECRUIT_POSTS`（行点开 = 原地展开正文）。
- **形象**：v1 只做 tone + emoji；上传头像图留到以后。
- 不新增 Host API：用现有 `/profiles` 和 `/comment/update`。

## 测试

- `lib/profiles`：新字段（avatar/open）解析；旧块仍可用；非法 avatar 被忽略
- 组件：搭子卡 / 编辑表单渲染；保存时发的 `/comment/update` body 里是替换后的 `relay-profile` 块（旧块被替换而不是叠加）

## 默认决定（可改）

1. 形象 v1 = 8 个底色 + 可选 emoji（不做上传）
2. 保存写回 #入门 的原评论
3. 缺省 `open` 视为 true；关掉后只在「我的标签」出现，不出现在搭子墙
