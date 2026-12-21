# Q2 修复方案（健壮性，目标版本 0.2.3）

> 状态：已定稿（2026-12-20），经独立审查后修订；2026-12-21 已开发并完成验收。对应 [ROADMAP](./ROADMAP.md)「质量修复 Q2」的 Q2-1 ~ Q2-8。
> 开发完成、PR 合并后本文件可以删除，结论以 TECH-DESIGN 的决策记录为准。

分支：`fix/q2-robustness`（已从 main 切出）。开发前先读 `CLAUDE.md`。

## 目标与不做

- 目标：修 Q2-1 ~ Q2-8 八项健壮性问题，一个 PR。
- 不做：Q3；不新增权限（特别是不加 `alarms`）；不新增设置项；不改 `Settings` 结构（`version` 不变）；不新增用户可见文案。
- 约束同 `CLAUDE.md`：不用 class；具名导入；消息带 `target`；不读 `node_modules`（库的行为查官方文档或 GitHub 源码）。

## Q2-1 offscreen 文档空闲后关闭

现状：background 的 `ensureOffscreen` 按需创建 offscreen 文档，之后从不关闭，文档与 Worker 常驻到浏览器退出。

设计：空闲计时放在 offscreen 文档里（Service Worker 的定时器会随它被回收而丢失，`alarms` 需要新权限）；是否关闭由 background 决定并执行。不让 offscreen 用 `window.close()` 自己关：那会与 background「先确认存在、再发送」产生竞态。

1. 新建 `src/core/idle.ts`（纯逻辑 + `idle.test.ts`，用假定时器）：`createIdleTimer({ delayMs, isIdle, onIdle, setTimer, clearTimer })` 返回 `{ touch(), stop() }`。
   - `touch()`：取消已有定时；`isIdle()` 为真时起一个 `delayMs` 定时。
   - 到点再查一次 `isIdle()`：为真则调 `onIdle()`，然后再 `touch()` 一次（background 拒绝关闭时按周期重试）。
2. `src/entrypoints/offscreen/main.ts`：
   - 维护未回收的 blob URL 集合（`createObjectURL` 时加入，收到 `blob:revoke` 时移除）。
   - `isIdle` = 队列为空 && 没有运行中的任务 && 未回收 blob 集合为空。
   - `OFFSCREEN_IDLE_MS = 60_000`。`onIdle`：向 background 发 `{ target: 'background', type: 'offscreen:idle' }`。
   - 调用 `touch()` 的位置：文档启动时一次；每次队列、运行状态、blob 集合变化之后；**Worker 崩溃重建的分支里也要调**。
3. `src/core/messages.ts`：`ToBackground` 增加 `{ target: 'background'; type: 'offscreen:idle' }`。
4. `src/entrypoints/background.ts`：
   - 对 offscreen 文档的所有操作（创建、关闭、「确保存在 + 发送」）串在同一条 Promise 链上。链的写法照设置页的 `mutateSettings`：`queue = run.catch(() => {})`，一次失败不能让后面的操作全部失败。**链上的任务内部不能再等待链上的其他任务**（会死锁）：需要在链内发送时直接调底层的 `runtime.sendMessage`，不要调会再次入链的函数。原来的 `creating` 去重可以删掉。
   - 收到 `offscreen:idle`：在链内检查「没有进行中的任务（`jobs.size === 0`）&& 没有待完成的下载 && 没有正在处理的 `job:done`」，全部成立才 `browser.offscreen.closeDocument()`（catch 忽略文档不存在的报错）。
   - 「正在处理的 `job:done`」用一个计数器：进入 `job:done` 处理时加一、处理结束（finally）减一。原因：`job:done` 处理中，任务已移出 `jobs`、下载尚未登记，两张表同时为空，此时关闭文档会让 blob 失效。
   - `job:cancel` 与 `blob:revoke` 改用「文档存在才发送」（同样走这条链）：文档不存在时没有可取消的任务，blob 也已随文档销毁，不应为此新建文档。`job:run` 仍用「确保存在」的发送。
5. e2e（`e2e/save.e2e.ts`、`e2e/README.md` 的覆盖一节、`e2e/chrome.d.ts` 补 `runtime.getContexts` 等用到的声明）：新增一条用例，放在「插件重新加载」那条**之前**（那条必须在最后）：
   - 先保存一次并等到完成。
   - 在扩展页面（设置页）里 `chrome.runtime.sendMessage({ target: 'background', type: 'offscreen:idle' })`，走 background 真正的关闭分支。
   - 在 Service Worker 里用 `chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })` 断言数量为 0。
   - 再保存一次，断言成功。
   - 不在 e2e 里等 60 秒，空闲计时由 `idle.test.ts` 覆盖。

## Q2-2 下载中途断网显示成「内部错误」

`src/pipeline/demux.ts` 的 `fetchMp4`：读响应体也包进 try/catch，规则与 `fetch` 相同（`signal.aborted` 时原样抛出，否则 `wrapError('fetchFailed', err)`）。**必须写 `return await res.arrayBuffer()`**：在 try 里直接 `return` 一个 Promise，catch 接不住它的拒绝。

`demux.test.ts` 补两条：`arrayBuffer()` 被拒绝 → `fetchFailed`；取消时原样抛出。

## Q2-3 源帧率高于 50fps 时整体变慢

现状：`timing.ts` 把每帧延迟钳到 2cs（浏览器把更小的延迟当 10cs 播放），欠的时间从后续帧扣；帧间隔持续小于 2cs 时欠账只增不减，60fps 的源整体慢 20%。

**不能给所有源恒定加 50fps 上限**。审查时用现有算法模拟过：局部有连续短间隔、但平均帧率远低于 50 的可变帧率源（时间戳 `[0, 15, 30, 45, 300, 315, 330, 600]ms`、时长 900ms）现在 8 帧全保留、总时长准确；加恒定上限后会被无谓地丢掉 2 帧。

改动（`src/pipeline/transform.ts` 的 `planFrames`）：按结果触发。

1. 先按现有逻辑规划（用预设的 `fpsCap`，可以为 null）。
2. 仅当 `fpsCap === null`，且延迟总和 > `round(durationUs / 10_000) + 1`（欠账没还清，GIF 真的变慢了）时，用 `MAX_GIF_FPS = 100 / MIN_DELAY_CS`（= 50，从 `timing.ts` 的常量推导并导出）作为上限重新规划一次，返回这次的结果。
3. 预设的帧率上限只能填 1–50，设了上限时不会触发变慢，不需要处理。

`transform.test.ts` 补三条：

- 60fps 匀速（120 帧、2 秒）→ 保留 100 帧左右、每帧延迟 ≥ 2cs、延迟总和与总时长相差 ≤ 1cs。
- 50fps 匀速源一帧不丢。
- 上面的可变帧率反例：8 帧全保留、延迟总和 90cs（现有测试里没有任何可变帧率用例经过 `planFrames`，这条是防止以后改成恒定上限）。

现有用例（15fps、65 帧样本 65 帧、434cs 等）必须全部保持不变。

## Q2-4 设置页输入后立刻关闭标签页，最后一次修改丢失

现状：`PresetEditor.tsx`、`FilenameSection.tsx` 的未保存修改（400ms 防抖）靠 effect 清理函数 `flush` 写入，而关闭标签页不会触发 React 卸载。即使在 `pagehide` 里调 `flush` 也不够：`mutateSettings` 是「读 → 改 → 写」两跳异步，页面销毁时第二跳来不及执行。

设计：`pagehide` 时由 `useSettings.ts` **统一发起一次同步写入**。不让各个编辑区块自己写：两个区块各写一份完整设置，后写的会覆盖先写的。

1. `src/core/settings.ts`：导出存储键常量 `SETTINGS_STORAGE_KEY = 'settings'`（与 `settingsItem` 的 `'sync:settings'` 对应）。
2. `src/entrypoints/options/useSettings.ts`：
   - `latestKnown: Settings | null`：`getValue` 返回、`watch` 回调、每次 `mutateSettings` 写入成功后更新。
   - `unsettled`：已交给 `mutateSettings`、还没写成功的修改函数集合（入队时加入，写成功或失败后移除）。防抖到点或输入框 `blur` 已经把修改交出去、但读取那一跳还没回来时，修改在这里，不在编辑区块的 `pending` 里。
   - `registerExitChange(get: () => ((s: Settings) => Settings) | null): () => void`：编辑区块登记「现在还没交出去的修改」，返回注销函数。
   - 模块级只注册**一个** `pagehide` 监听：以 `latestKnown` 为起点，依次套用 `unsettled` 里的修改，再套用各区块登记的修改，结果与 `latestKnown` 不同就同步发起一次 `browser.storage.sync.set({ [SETTINGS_STORAGE_KEY]: next })`（不 await、不先读），并把 `latestKnown` 改成 `next`。`latestKnown` 为 null（页面还没读到设置）时什么都不做。
   - 每个修改函数单独 try/catch，抛错的跳过。重复套用是安全的：`updatePreset`、`updateFilename`、`setDefault`、`deletePreset`、`restorePreset`、`resetBuiltin` 都是幂等的；`addPreset` 重复套用会因重名校验抛错而被跳过。
   - 把「起点 + 修改列表 → 要写入的值或不写」抽成纯函数并单测；关页行为本身靠手动验收。
3. `PresetEditor.tsx`、`FilenameSection.tsx`：在 effect 里用 `registerExitChange` 登记，回调返回「把当前 `pending` 套用到设置上」的修改函数（与 `flush` 用同一个纯函数：`updatePreset` / `updateFilename`），没有 `pending` 时返回 null；清理时注销。`flush`（正常路径）不变。
4. 这是「写设置一律用 `mutateSettings`」的唯一例外，在代码注释与 `CLAUDE.md` 里写明原因与限制：页面即将销毁，只有同步发起的单次写入能送达；多个标签页同时在改时，可能覆盖另一页最近 400ms 内的写入。

已查证（`@wxt-dev/storage` 的 GitHub 源码）：`'sync:settings'` 的值就存在 `chrome.storage.sync` 的 `settings` 键下；版本元数据在另一个键 `settings$`，只在首次写入且没有元数据时才写；`watch` 基于 `storage.onChanged`。所以直接写 `settings` 键不会破坏版本元数据，`watch` 照常触发。实现时按项目实际安装的版本再核对一次键格式，不一致就停下来。

放弃的做法：`pagehide` 时用 `runtime.sendMessage` 把补丁交给 background 去「读 → 改 → 写」。它不用绕过 `mutateSettings`，但同样要处理还在途中的修改，还要新增消息类型和后台处理，改动面更大。

## Q2-5 background 不再使用 content 传来的视频地址

1. `src/adapters/x.ts`：新增 `normalizeSource(source): GifSource | null`。`mediaId` 必须匹配 `^[A-Za-z0-9_-]+$`，返回 `{ ...source, mp4Url: mp4UrlFor(mediaId) }`；不合法返回 null。`x.test.ts` 补用例。
2. background 的 `job:start`：先对全部 sources 做 `normalizeSource`；有任何一个为 null，整个请求判失败（`job:error`，`startFailed`，detail 为 `invalid media id`），不派发任何任务。`ordinalOf` 仍用原始 sources 的下标与长度。
3. `GifSource` 类型与消息结构不变。

## Q2-6 扫描调度不再累积失效监听

背景（已查 WXT 0.21.5 源码）：`ctx.requestAnimationFrame`、`ctx.setTimeout`、`ctx.setInterval` 每调用一次都执行一次 `ctx.onInvalidated(...)`，往失效信号上挂一个从不注销的监听。

范围只有 `src/entrypoints/x.content.ts` 里会**反复调用**的两处：

- `scheduleScan`：改用原生 `requestAnimationFrame`，回调开头 `if (ctx.isInvalid) return;`；调度前的 `ctx.isInvalid` 检查保留。
- 完成态 3 秒后回到空闲的定时器：改用原生 `window.setTimeout`，回调开头查 `ctx.isInvalid`。`clearTask` 已会清掉它，`onInvalidated` 里已对所有任务调用 `clearTask`。

不在范围：只调用一次的 `ctx.setInterval`（看门狗）；`ui/button.ts` 里 `createShadowRootUi` 每个按钮登记一次失效回调（已知，Q1 已缓解，换不成原生 API）。

验证：改完后 `x.content.ts` 里不再有会随扫描或任务次数重复调用的 `ctx.requestAnimationFrame` / `ctx.setTimeout`（代码审查时用搜索确认）；e2e 的「插件重新加载后旧脚本立即停止」用例仍通过。

## Q2-7 启动读取 storage.session 失败不再直接当成空状态

background 启动恢复时，`persistedItem.getValue()` 失败后重试，共 3 次、间隔 100ms，直接在原地写循环，不单独抽模块。三次都失败才按空状态继续（保持「不能让之后的消息都卡在 await 上」），并 `console.warn`。

与 ROADMAP 原写法的偏离：ROADMAP 写的是「读取失败时不覆盖」，本方案三次失败后仍会按空状态覆盖。不做「读取失败期间禁止写入、之后再合并」：那需要一套合并逻辑，去防一个几乎不会发生的故障。文档步骤里把 ROADMAP 的修复方向改成与实际一致，并写进决策记录。

## Q2-8 background 下载状态机可单测

1. 新建 `src/core/downloadTracker.ts`（不依赖 WXT）与 `downloadTracker.test.ts`：`createDownloadTracker(deps)`，把 background 里「待完成的下载」这部分逻辑原样搬过来。**这是搬移，不是重写**：除依赖注入外不改逻辑。
   - deps（全部注入，测试用假实现）：`search(id)`、`cancel(id)`、`sendToTab(tabId, msg)`、`revokeBlob(blobUrl)`、`forgetFilename(blobUrl)`、`isCancelled(requestId)`、`persist()`。
   - 方法：`register(id, entry)`、`has(id)`、`settle(id, state, reason?)`、`reconcile(id)`、`reconcileAll()`、`cancelFor(requestId)`、`load(entries)`、`snapshot()`（给 persist 用）、`size()`（给 Q2-1 的空闲判断用）。
   - `PendingDownload` 类型移到该模块。
2. 搬移时必须保留的顺序：
   - **`load` 只载入，不结算**。`reconcileAll()` 由 background 在 `restored`（任务表、已取消请求、下载记录全部载入）完成之后再调。原因：结算会调用 `persist()` 写整份状态、调用 `isCancelled` 读已取消集合，如果在其余状态载入前执行，会把存储覆盖成残缺的数据。
   - `settle` 内部的先后：从表里删条目（幂等的依据）→ 删文件名登记 → persist → 回收 blob → 判断请求是否已取消 → 通知标签页。
   - `downloads.onChanged` 里「不是自己登记的下载就忽略」用 `has(id)`；中断事件没带原因时再查一次的逻辑一并搬入 `settle` 的调用方或 `reconcile`，行为不变。
   - `revokeBlob` 接到 Q2-1 的「文档存在才发送」上。
3. 单测覆盖：`settle` 幂等（第二次不发消息、不重复回收）；`complete` → `job:done`；`interrupted` → `job:error`（`USER_CANCELED` → cancelled，其他 → saveFailed）；请求已取消 → 不发消息但回收 blob；`reconcile` 查到 complete / interrupted / 查不到；`cancelFor` 只取消该请求的下载；`load` 之后不产生任何副作用，`reconcileAll` 才逐项结算。

## 执行分工

三组文件互不重叠，也没有跨组的类型或导出依赖：

| 组  | 范围                         | 文件                                                                                                                                                                                                      |
| --- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A   | Q2-2、Q2-3                   | `src/pipeline/**`                                                                                                                                                                                         |
| B   | Q2-4                         | `src/entrypoints/options/**`、`src/core/settings.ts`                                                                                                                                                      |
| C   | Q2-1、Q2-5、Q2-6、Q2-7、Q2-8 | `src/entrypoints/background.ts`、`src/entrypoints/offscreen/**`、`src/entrypoints/x.content.ts`、`src/core/messages.ts`、`src/core/idle.ts`、`src/core/downloadTracker.ts`、`src/adapters/x.ts`、`e2e/**` |

并行时注意：`pnpm compile` 检查整个项目并会写 `.wxt/`，`pnpm lint:fix` 会格式化全部文件。在同一个工作区并行，各组会看到彼此写了一半的文件。要么每组用独立 worktree；要么约定 A、B 只跑自己范围的 `vitest`，最后统一跑一次 `pnpm check`、`pnpm build`、`pnpm test:e2e`。C 组内部建议先做 Q2-8（搬移），再做 Q2-1（依赖 `size()` 与「文档存在才发送」）。

## 验证

- `pnpm check`、`pnpm build`、`pnpm test:e2e` 全过。
- 手动验收（无法自动化）：
  - 设置页改文件名模板或预设参数后立刻关闭标签页，重新打开，值已保存。
  - 保存一次后等约 1 分钟，`chrome://extensions` 扩展详情里的 offscreen 文档消失；再保存仍正常。

## 最脆弱的假设

1. Q2-1：所有发往 offscreen 的发送都经过同一条链。若有一条路径绕过，任务可能发给正在关闭的文档而丢失，按钮停在「排队中」（排队中不计超时）。
2. Q2-4：关闭标签页时同步发起的 `chrome.storage.sync.set` 能送达（未查证，靠手动验收）。不成立则这项修复无效，但不会比现在更差。
3. Q2-1：隐藏的 offscreen 文档里单次 60 秒的定时器不会被明显节流（未查证）。被节流只会让关闭变晚。

## 文档（开发与代码审查通过后做）

`package.json` 版本 0.2.3；CHANGELOG；ROADMAP 勾选 Q2 并把 Q2-7 的修复方向改成与实际一致；TECH-DESIGN（架构里 offscreen 的生命周期、目录、风险、测试清单、决策记录）；README 两份的版本；`CLAUDE.md`（`mutateSettings` 的例外；反复调度用原生定时器加 `ctx.isInvalid`，不用 `ctx.*` 包装）；`e2e/README.md`。

## 回滚

`git revert` 该 PR；不涉及存储结构迁移。
