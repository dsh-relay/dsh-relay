# DESIGN.md — Quiet Rail

POV: 像 DSH 左侧导航在右侧面板里的延续：一条偏冷的工作轨，把当前 DSH 项目、需要本人行动的事、项目线程和社区频道按先后摆好。行距紧，层级靠位置、字重和一条蓝色边标出来；红色只落在要人处理的数量上。界面不需要每时每刻都提醒用户这是另一个产品。

## References
- DSH 宿主侧栏：同一组中性表面、紧凑行、线性图标和克制的选中底色。
- GitHub 仓库导航：仓库是当前落点，频道 / Issue / PR 是可以直接扫读的分组。
- Linear Inbox：数量用来提示下一步，不做装饰；未读与待处理分开。

## Tokens
- Color: 宿主 alias 派生 — bg / surface(layer-1) / surface-2(layer-2) / ink / muted / rule / accent(brand) / on-accent。侧栏使用 `rail = color-mix(in srgb, ink 4%, bg)`，悬停使用 `rail-control = color-mix(in srgb, ink 7%, bg)`，选中使用 `accent 12%` 混入 rail。品牌蓝 `#3f66f0` 只给选中边线、链接、频道圆点和分组未读计数；珊瑚红只给“需要我处理”的计数。
- Type: 只继承宿主 UI 无衬线；scale 11 / 11.5 / 12.5 / 13.5 / 15 / 18。侧栏分组 11.5 / 600，行 12.5 / 500，选中或未读 600–700，计数 11 / 600，全部用 tabular-nums；字距为 0。
- Space: 4px 基准：4 / 6 / 8 / 10 / 12 / 16 / 20 / 24。侧栏水平边距 8，分组间距 12，单个项目只缩进一级。
- Radius: 8 (badge/action/row) / 10 (controls) / 12 (cards/context menu) / 14 (composer) / 999 (pills)。侧栏行统一 8。
- Depth: 平涂色块；侧栏无阴影、无浮层堆叠。结构线只留 sidebar 右边界、分组间一条细线和菜单阴影。
- Motion: 140ms ease-out；只动背景、边框、颜色和折叠箭头。`prefers-reduced-motion` 下全部关闭。

## Imagery
无图片。人 = 由用户名决定的粉彩圆形 + 首字母；Agent = 星火圆形；频道 = 频道名决定的 6px 粉彩圆点。图标统一用同一套 1.8 线性 currentColor 图标。

## Brand mark

`icon.svg` 是 Relay 的品牌标记：深靛底上两颗前移的对话气泡，奶油白气泡把一颗星火交给珊瑚橘气泡。侧栏顶部把它和「接力」及低频的「找搭子」放在同一行；它不独占一条品牌横幅。其余界面仍用宿主 token 和品牌蓝作为主要操作色。字标文件在 `docs/logo/`，概念与色板见 `docs/BRAND.md`。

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

## Refusals
- 不做卡片式侧栏、渐变、玻璃拟态、重阴影
- 不把蓝色铺满每个图标和每一行
- 不用 emoji 当界面图标
- 不把项目树做成三级以上缩进
- 不把「找搭子」做成和「跟进」同等重要的主入口
