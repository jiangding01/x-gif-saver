# 端到端测试

用 Playwright 加载 `pnpm build` 产出的扩展（`.output/chrome-mv3`），在样本推文页上走完整链路：content script → background → offscreen → Worker → `chrome.downloads`。

```bash
pnpm exec playwright install chromium   # 首次运行前装浏览器
pnpm test:e2e                           # 先构建再跑测试
```

## 不访问真实网络

- **x.com 页面**：Playwright 的 `route` 返回 `fixtures/tweet.html`（按实测 X DOM 裁剪，`?no-bar` 去掉操作栏模拟按钮注入失效；`?new-web` 返回 `fixtures/tweet-new.html`，即新版 X 网页的结构；`?video` 把 GIF 换成普通视频，`?video=two` 为两个视频，`?video=mixed` 为 GIF 加视频，都可与 `?new-web` 合用）；截取弹窗的预览视频和播放列表也由 `route` 应答（新版 Chromium 不允许公网页面访问本机地址，走不了下面的本地服务）；其他页面请求一律拒绝。
- **GIF 视频**：由 offscreen 里的 Worker 下载，`route` 拦不到 Worker 的请求。测试启动时用 `openssl` 临时生成自签证书，起一个本地 HTTPS 服务返回 `src/pipeline/__fixtures__` 的合成样本（普通视频为其中 `clip/` 的 HLS 分段），再用 `--host-resolver-rules` 把 `video.twimg.com` 解析到它。证书只在临时目录里，不进仓库。

## 下载与文件名

Playwright 默认接管下载并改成随机文件名，会绕过扩展的 `onDeterminingFilename`。测试在临时浏览器配置里写好默认下载目录，再把下载行为恢复成 Chrome 默认，然后通过扩展的 service worker 查 `chrome.downloads`，核对文件名与 GIF 文件头、宽高。

## 覆盖与限制

- 覆盖：按钮不撑高操作栏（避免同排原生图标错位）；左键默认预设下载与文件名；右键预设菜单选「表情包」（尺寸与 1MB 体积上限）；右键菜单直接选 0.5MB（样本用默认预设约 850KB，会真正触发压缩）；选了上限后下载源视频失败（视频服务返回 500），左键重试仍按该上限；页面在 document 捕获阶段截断右键（模拟「解除右键限制」类扩展）时，右键按钮仍弹出预设菜单；按钮注入失效时的右键菜单兜底与提示条；offscreen 文档空闲后关闭、关闭后再保存仍正常（从设置页直接发 `offscreen:idle` 触发 background 的关闭分支，不等 60 秒计时，计时本身由 `core/idle.test.ts` 覆盖；用 `runtime.getContexts` 断言文档已关闭）；普通视频截取（新旧两版网页各一遍：弹窗暂停原视频、拖动与输入选片段、循环预览、只下载用到的分段，并解码 GIF 核对时长、帧数和起点画面），下载失败后弹窗停在上次的片段并能重试，预览加载失败后重试，三种关闭方式，弹窗里的操作不传给页面，两个视频切换与文件名序号，GIF 与视频混合时的右键入口，弹窗开着时推文被移除仍能保存；插件重新加载后，没刷新页面里的旧脚本立即停止、不再报错（`chrome.runtime.reload()` 模拟，用 CDP `Runtime.exceptionThrown` 收内容脚本的异常，`pageerror` 收不到 isolated world 的报错）。按 en-US、zh-CN 两种界面语言各跑一遍。
- 浏览器原生右键菜单无法自动化点击：测试先真实右键 GIF，再由 service worker 发出菜单项被点击时的同一条 `context:save` 消息。
- 只验证扩展自身逻辑；X 真实 DOM 的变化仍靠手动验收（见 TECH-DESIGN 风险 R2）。
