# X GIF Saver 项目约定

Chrome MV3 插件：把 X 上的 GIF（实为 MP4）在本地转成 .gif 下载，普通视频可截取 30 秒以内的片段。先读 `docs/TECH-DESIGN.md` 和 `docs/ROADMAP.md`。

## 命令

- `pnpm check`：类型检查 + Biome + Vitest，**每次改完代码必须通过**
- `pnpm build`：构建到 `.output/chrome-mv3`，在 `chrome://extensions` 加载已解压的扩展
- `pnpm dev`：开发模式（自动开 Chrome + 热更新）
- `pnpm test:e2e`：构建后用 Playwright 跑端到端测试（首次先 `pnpm exec playwright install chromium`）；不访问真实网络，做法与限制见 `e2e/README.md`。改了按钮、菜单、消息或下载流程要跑一遍
- `pnpm bench <样本.mp4 ...>`：在 Playwright 的 Chromium 里跑转换流水线，输出耗时、体积、编码遍数、PSNR；样本不入库，对比方法见 TECH-DESIGN §9。改了 `src/pipeline/` 的性能或画质要跑前后对比，数据写进 CHANGELOG
- CI（`.github/workflows/ci.yml`）在 PR 和 main 上跑 `pnpm install --frozen-lockfile` + `pnpm check` + `pnpm build`，另起 e2e job 跑 `pnpm test:e2e`（失败时上传 `test-results/`）；升级 Action 时 SHA 和版本注释一起改（`release.yml` 同步改）
- 发版：版本号与 CHANGELOG 随 PR 合入 main → 在 main 上打 `vX.Y.Z` 附注标签并推送（需用户同意）→ `release.yml` 校验标签与 `package.json` 一致、跑检查、打包 `x-gif-saver-vX.Y.Z.zip`、以 CHANGELOG 对应段落创建**草稿** Release → 按 `/write` 中文发布说明规范润色正文 → 用户确认后发布
- `.wxt/` 缺失导致类型报错时：`pnpm wxt prepare`（pnpm 12 下 postinstall 不一定执行，`pnpm compile` 已内置 prepare）

## 代码约定

- 不用 class，用普通对象 + 函数；具名导入（`import { x } from 'y'`）
- WXT API 从 `#imports` 导入（`browser`、`defineBackground`、`defineContentScript`、`storage` 等）
- 识别 X 的 DOM 只依赖 `data-testid`、`role`、语义化的 `data-*` 属性和媒体地址，不依赖 `r-xxxx`/`css-xxxx` 等样式类名。X 同时在线新旧两版网页（新版没有 `data-testid` 和 `<time>`，未登录的无痕窗口可看到），改识别逻辑要两版都测
- 消息必须带 `target` 字段并用 `core/messages.ts` 里的类型守卫过滤；content 与 background 之间按 `requestId`（一次点击）+ `mediaId` 路由，不暴露 jobId
- 改 `Settings` 结构：`core/settings.ts` 的 `version` +1 并写 `migrations`
- 写设置一律用设置页的 `mutateSettings`（读最新值 → 套用 `core/presets.ts` 等纯函数 → 写回），不要拿组件 state 整份覆盖；默认数据放 `core/defaults.ts`（不依赖 WXT，单测可直接引用）。唯一例外：设置页关闭时 `options/useSettings.ts` 在 `pagehide` 里同步直接写 `chrome.storage.sync`（页面即将销毁，两跳异步来不及），值与 `settings$` 版本元数据一起写（`options/exitWrite.ts`），版本号用 `core/settings.ts` 的 `SETTINGS_VERSION`
- 新增编码器/站点按 TECH-DESIGN §4.2 的扩展点做，不改流水线主流程
- 下载是否完成以 `downloads.onChanged`（complete / interrupted）为准，`downloads.download()` 返回只代表开始；转换完先报「保存中」，complete 才发 `job:done`
- 下载路径一律由 `core/filename.ts` 的 `renderFilename` 生成，设置页示例也调用它，保证所见即所得；清洗规则只改这一处
- 新增权限、配置项、用户可见功能前先问用户；GIF 浮层按钮已明确不做
- 用户可见文案一律放 `src/locales/en.json` 与 `zh_CN.json`（两份同时加，键名一致由单测检查），代码里用 `import { i18n } from '#i18n'`；Worker 与 offscreen 里没有 `chrome.i18n`，失败原因用 `core/errors.ts` 的错误码传出去；单测里的 `#i18n` 读英文文案（`src/testing/i18n.ts`），断言按英文写

## 流程

- 每个 ROADMAP 任务：从 main 切 `feat/` 分支 → 先出技术方案并评审 → 开发 → `pnpm check` + `pnpm build`（涉及按钮、菜单、消息、下载时加 `pnpm test:e2e`）+ 按「完成标准」手动验收 → 代码审查修到无阻塞问题 → 勾选 ROADMAP、更新 CHANGELOG、方案变动追加到 TECH-DESIGN「决策记录」→ 提交推送、开 PR → 问用户是否合并（用户手动合并，合并后切回 main 拉取并清理本地分支）
- 每次改代码后核对文档与代码一致：`package.json` 版本（manifest 由它生成）、README（英文 `README.md` 与中文 `README.zh-CN.md` 两份同步改：当前状态、功能表、安装、目录、命令）、CHANGELOG、TECH-DESIGN（目录、关键事实、风险、决策记录）、ROADMAP；版本号：新增功能或修复用户可感知的问题时在该 PR 内升 patch（0.0.x），CHANGELOG 把对应条目从「Unreleased」移到新版本段落；纯文档/CI/重构不升；里程碑结束按 ROADMAP 升 minor（M1 → 0.1.0）
- commit message 用简体中文多行：做了什么 / 如何验证 / 如何回滚
- 仓库公开：推送前确认没有本机路径、内网地址、密钥；README 用的截图和录屏（`docs/media/`）入库前遮住本机用户名、电脑名，裁掉无关的第三方内容，并压缩体积

## 坑与注意事项

- `.npmrc` 固定 npm 官方源，不要改成其他源；锁文件按官方源生成
- 文案格式：不能出现 `$1$2` 这类写法（Chrome 读成具名占位符 `$1$`，整个扩展加载失败，只在浏览器日志里报 `Variable $1$ used but not defined`）；`{名字}` 会被 `@wxt-dev/i18n` 当具名参数，字面量 `{author}` 要用 `$1` 传入
- content script 里由页面事件、观察器、定时器触发的代码，要用 WXT 包装或先查 `ctx.isInvalid`；会反复调用的（扫描调度、每个任务的定时器）用原生 `requestAnimationFrame` / `window.setTimeout` 并在回调开头查 `ctx.isInvalid`，因为 `ctx.*` 包装每调用一次都往失效信号上挂一个不注销的监听，只调用一次的才用 `ctx.*`：插件重新加载或更新后，没刷新页面里的旧脚本会继续运行，但 `chrome.i18n`、`chrome.runtime` 已不可用；查 `ctx.isInvalid` 会触发 `onInvalidated` 清理
- 本机 macOS 上 e2e 的 `--lang` 不生效（跟随系统语言），中英两遍要到 CI（Linux）才真正分开；断言文案要用 `chrome.i18n.getMessage` 取，不要写死
- Biome 也会格式化 Markdown（含表格），改文档后跑 `pnpm lint:fix`
- `mp4box`、`gifenc` 已声明但 M1-2 ~ M1-4 才用，不是冗余依赖
- WXT 的 shadow 宿主带 `all: initial !important`：宿主自身的布局样式必须写在 shadow 样式表的 `:host { … !important }` 里，写在宿主内联样式上无效
- 下载文件名由 background 的 `downloads.onDeterminingFilename` 认领：其他扩展监听该事件时 Chrome 会忽略 `download({ filename })`；监听器对别人的下载必须调用空 `suggest()`，否则会卡住所有下载
- WXT 的静态文件目录是项目根的 `public/`（不是 `src/public`），插件图标在 `public/icons`
- 旧 `.wxt/` 不会自愈：pull 后代码用到新的路径别名（如 v0.2.1 引入的 `#i18n`），而本地 `.wxt/tsconfig.json` 是旧版本生成的，`wxt prepare`（含 postinstall）和 `wxt build` 都会先按旧映射读入口配置，报 `Cannot find module '#i18n'` 并且每次都失败；`rm -rf .wxt` 后重新构建即可，与 import 写法无关，不要为此改代码
- x.com 未启用 Trusted Types，content script 可用 `innerHTML` 写静态 SVG
- 普通视频（F-11）的 `<video>` 是 `blob:`，真实地址只能由 MAIN world 脚本（`x-video.content.ts`）读页面 React 数据拿到；不要改用资源加载记录（旧版会清空，且对不上是哪个视频）。DOM 上挂的 React 数据可能是旧的一份，一律经 `adapters/xVideo.ts` 的 `currentPath` 取当前那份，否则会截到上一个视频。预览用的 MP4 地址：旧版在 `variants[].src`，新版在与 `content` 并列的 `progressiveSrc`（不在 `content` 里）
- 截取弹窗（`ui/clipDialog.ts`）挂在 `<body>` 下并截住所有点击、按键和滚轮，否则 X 会打开推文详情页或触发快捷键。Chromium 在元素被隐藏的当下就清掉焦点，隐藏或禁用可能持有焦点的按钮后要把焦点收回弹窗（`keepFocus`）；它只在加载状态变化时调用，不要放进 `render()`，会在输入框失焦时抢走焦点
- 视频片段按分段自己的时间戳定位，不按播放列表的时间（B 帧会让首帧偏移）；早年的视频是 TS 分段，报 `oldVideo`
- 新版 X 的 DOM（2027-01-01 未登录实测，TECH-DESIGN 风险 R2、R6）：推文是没有 `data-testid` 的 `article`，时间线外层 `[role="article"][data-href]` 带推文地址，详情页没有；操作栏是含 `[data-engagement-action="reply"]` 的 `[role="group"]`；引用卡片内还嵌一层 `article`；GIF 播放器是 `<video>` 加同级覆盖层 `[data-slot="xds-context-menu-trigger"]`，覆盖层里有封面图和「来源」推文链接。大图页未验证；登录用户也会拿到新版（issue 34）
- 旧版 X 的 DOM（2026-11-11 实测，详见 TECH-DESIGN 风险 R2 与决策记录）：引用卡片是 article 内 `div[role="link"]`；操作栏是含 `[data-testid="reply"]` 的 `[role="group"]`；大图弹窗 `[role="dialog"][aria-modal="true"]` 的 GIF 不在任何 article 里，且弹窗最外层还有一个包住一切的 group，找操作栏时要排除含 article 的 group；外层推文「复用」别人的 GIF 时它在引用卡片外，算外层自己的
- 浏览器右键菜单兜底（M2-5）：content script 在 window 捕获阶段记右键位置，并对 GIF 播放器（旧版 `[data-testid="videoComponent"]`、新版覆盖层里的 GIF）上的右键 `stopImmediatePropagation`，否则 X 可能拦截、浏览器菜单不出现；不要扩大到其他元素
- 右键「存 GIF」按钮也在 window 捕获阶段处理（`ui/button.ts` 的 `requestMenuAt`），不要改回在按钮上监听 `contextmenu`：「解除右键限制」类扩展在 document 捕获阶段截断事件，按钮收不到
- 手动验收需要已登录 X 的 Chrome：加载 `.output/chrome-mv3`，每次重新构建后在 `chrome://extensions` 点重新加载并刷新 x.com。找样例：搜索 `gif filter:media` / `gif filter:quote`（Latest），推文地址后加 `/video/1` 打开大图弹窗
- WXT 的 `createShadowRootUi` 把每个 ui 的 remove 闭包挂在失效信号上且不注销，按钮移除后仍被 ctx 持有：传给它的 anchor 与回调不要直接引用页面 DOM，经可清空的持有对象传入，remove 时清空（`ui/button.ts` 的 `held`）
- popover 元素被移出文档时只会自动隐藏、不派发 `toggle` 事件：依赖 toggle 清理的监听要另外提供 `dispose()`，由按钮移除时调用（`ui/presetMenu.ts`）
