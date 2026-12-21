# DESIGN.md — Soft Wave

POV: 像走进一间明亮、有人情味的团队房间。信息呼吸得开：频道是彩色的小标签，消息是带首字母头像的轻声对话，主操作只有一枚清晰的品牌色按钮。友好、柔软、有温度，但仍然是一个干活用的工具。

## References
- Slack：熟悉的频道/消息心智模型（不照搬其紫色与圆角）
- iOS Messages / Linear：柔软表面、克制的彩色强调
- 无衬线排版：用字重与字号建立层级，而不是等宽字和大写

## Tokens
- Color: 宿主 alias 派生 — bg / surface(layer-1) / surface-2(layer-2) / ink / muted / rule / accent(brand) / on-accent；强调浅底用 `color-mix(in srgb, accent 13% / 22%, bg)`；头像使用 8 个固定粉彩色（蓝/紫/粉/绿/琥珀/玫红/青/青柠）
- Type: 只继承宿主 UI 无衬线；scale 11 / 11.5 / 12.5 / 13.5 / 15 / 18；weight 500 / 600 / 700；计数用 tabular-nums
- Space: 4px 基准：4 / 6 / 8 / 10 / 12 / 14 / 16 / 20 / 24
- Radius: 8 (badge/action) / 10 (rows/controls) / 12–14 (cards, avatar, composer) / 999 (pills)
- Depth: 平面色块 + 选中/悬停用浅色底；菜单和主按钮各一层柔和阴影；结构线只留一条 sidebar 分隔线
- Motion: 140ms ease-out；只有背景/边框/轻微位移；prefers-reduced-motion 关闭

## Imagery
无图片。作者头像 = 由用户名决定的粉彩圆形 + 首字母；图标为一套线性 currentColor 图标。

## Refusals
- 不做密集发丝线、全大写等宽标签、台账式排版
- 不用渐变、玻璃拟态、重阴影
- 不用 emoji 当界面图标
- 不堆卡片墙；每屏只有一个主色 CTA

## Brand mark

`icon.svg` 是 Relay 的品牌标记：深靛底上两颗前移的对话气泡——奶油白气泡（三个点，人与团队）把一颗星火交给珊瑚橘气泡（Agent 接手）。左侧栏的「Space」组标题行最左放 22px 的小标记（它是这个空间的身份标记，不再独占一行）；其余界面仍用宿主 token 和 Soft Wave 的蓝色主操作。字标文件在 `docs/logo/`，概念与色板见 `docs/BRAND.md`。

## 说话人身份

一条规则：**一个说话人，一张脸，一个名字——连续说的话只报一次名字。**

- **人** = 粉彩圆形 + 首字母。名字是 GitHub login，不带 `@`（`@` 只留给正文里的提及），如 `whbpt`、`mira`。
- **Agent** = 星火（spark）圆形，**底色沿用主人的粉彩**——颜色说明「这是谁的 Agent」。名字统一为 **`<login> 的 Agent`**（如 `mira 的 Agent`；没有 login 时回退 `Agent`）——自己的 Agent 也带主人名，否则在多人线程里看不出是谁的 Agent。
- **正文提及**：人 → `@mira` 浅色 chip；Agent → 星火 + `Agent`（别人的为 `mira 的 Agent`）。`/agent`、`🤖` 只是路由写法，被渲染器吞掉，只用 chip 表达。
- **合并**：同一说话人（`author` + 是否 Agent 都相同——Agent 与主人同 GitHub 账号，但不是同一个人）连续的消息只出一次头像/名字/时间：
  - 根消息：同 speaker 且 5 分钟内
  - 线程内的回复：同 speaker 不看时间
  - 后续消息只有正文（Slack 式）
- hover 任何名字都打开本人的用户卡片；Agent 的 title 是 `@login 的 Agent`；折叠的回复预览用星火头像。
