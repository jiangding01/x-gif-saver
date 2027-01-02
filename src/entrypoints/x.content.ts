// x.com 内容脚本：找出带 GIF 的推文，在其底部操作栏注入「存 GIF」按钮，并驱动按钮状态。
// 只在推文自己带 GIF 时注入；引用推文里的 GIF 不算（见 adapters/x.ts）。
// 覆盖时间线、详情页和大图浏览弹窗；私信（XChat）没有推文操作栏，不注入。
//
// 挂载去重：每个容器（article 或弹窗）记一条 { key, ui }。key = 推文 ID + 媒体 ID 列表；
// key 变了（X 复用节点）或宿主被 X 重渲染摘掉了，就移除重挂。
// createShadowRootUi 是异步的，挂载前先同步占位，避免 await 期间下一轮扫描重复挂载。
//
// 状态（ROADMAP M1-5）：任务按推文 ID 存，同一推文在时间线和弹窗里的两个按钮显示同一状态，
// 按钮被 X 重挂后也能恢复。一次点击 = 一个请求（requestId），background 回传的消息按 requestId 路由。
// 按钮按推文 ID 登记（ui/registry.ts）；X 虚拟滚动摘掉的推文，其按钮在每轮扫描时清理。

import { i18n } from '#i18n';
import { browser, type ContentScriptContext, defineContentScript } from '#imports';
import {
  activeVideo,
  gifMediaIdFrom,
  gifPlayerAt,
  gifsAt,
  isVideoTarget,
  modalTarget,
  modalVideoTarget,
  mp4UrlFor,
  type Target,
  TWEET_SELECTOR,
  targetOf,
  tweetTarget,
  tweetVideoTarget,
  type VideoTarget,
  videoTargetOf,
} from '../adapters/x';
import { askMedia, isOldVideo, type VideoMedia } from '../adapters/xVideo';
import { type ClipRange, fitClip, WHOLE_VIDEO_MS } from '../core/clip';
import type { JobError } from '../core/errors';
import {
  isContentCommand,
  isToContent,
  type Numbering,
  type ToBackground,
  type ToContent,
} from '../core/messages';
import { describePreset, fromMB, presetName, QUICK_TARGET_MB } from '../core/presets';
import { resolvePreset, settingsItem } from '../core/settings';
import { type GifSource, isVideoSource, type JobSource } from '../core/types';
import {
  type ContextMenuHandler,
  mountSaveButton,
  renderButton,
  requestMenuAt,
  type SaveButton,
} from '../ui/button';
import { createClipDialog } from '../ui/clipDialog';
import { createButtonRegistry } from '../ui/registry';
import {
  applyMessage,
  createTask,
  failedSources,
  isAwaitingSave,
  isRunning,
  isSettled,
  numberingFor,
  type Picked,
  type Task,
  viewOf,
} from '../ui/state';
import { createToast } from '../ui/toast';

type Mounted = { key: string; actionBar: Element; ui: Promise<SaveButton | null> };
type TaskEntry = { task: Task; lastEventAt: number; doneTimer?: number };

/** 距上次点击不足这么久的点击一律忽略：防双击变成「开始又取消」 */
const CLICK_DEBOUNCE_MS = 500;
/** 完成后显示 ✓ 的时长 */
const DONE_DISPLAY_MS = 3000;
/** 转换中超过这么久收不到任何消息，判超时（SW 被回收等情况的兜底）；排队中的任务不计时 */
const STALL_TIMEOUT_MS = 120_000;
/** 转换完、等下载落盘时的超时：「另存为」对话框可能开很久，放宽到 10 分钟 */
const SAVE_TIMEOUT_MS = 600_000;
const WATCHDOG_INTERVAL_MS = 5000;

/** 视频只看推文 ID：多个视频可能陆续加载，不必因此重挂按钮，点击时会重新识别 */
const keyOf = (target: Target): string =>
  isVideoTarget(target)
    ? `video:${target.tweetId}`
    : [target.sources[0]?.tweetId, ...target.sources.map((s) => s.mediaId)].join(':');

const isAlive = (ui: SaveButton, actionBar: Element): boolean =>
  ui.shadowHost.isConnected && actionBar.contains(ui.shadowHost);

const tweetIdOf = (target: Target): string =>
  isVideoTarget(target) ? target.tweetId : (target.sources[0]?.tweetId ?? '');

/** 右键位置的有效期：浏览器菜单打开后用户可能停留一会儿再点「保存为 GIF」 */
const CONTEXT_TTL_MS = 60_000;
const TOAST_DONE_MS = 4000;

export default defineContentScript({
  matches: ['https://x.com/*', 'https://twitter.com/*'],
  runAt: 'document_idle',
  main(ctx: ContentScriptContext) {
    const mounted = new WeakMap<Element, Mounted>();
    const buttons = createButtonRegistry<SaveButton>();
    /** 普通视频推文上的按钮：空闲时的提示不同 */
    const clipButtons = new WeakSet<SaveButton>();
    const tasks = new Map<string, TaskEntry>();
    const tweetByRequest = new Map<string, string>();
    const lastClickAt = new Map<string, number>();
    /** 右键菜单兜底：最近一次右键的位置，以及没有按钮可显示状态时用 toast 提示的那个任务 */
    let lastContext: { el: Element; at: number } | null = null;
    let toastKey: string | null = null;
    /** 没有按钮的任务改由提示条显示进度；有按钮时不动别的任务正在用的提示条 */
    const claimToast = (key: string) => {
      if (!buttons.hasLive(key)) toastKey = key;
      else if (toastKey === key) toastKey = null;
    };
    const toast = createToast();
    const clipDialog = createClipDialog(isOldVideo);

    /** 扫描时问到的视频地址：扫描随 DOM 变动反复执行，同一个视频（src、poster 没变）不重复问 */
    const known = new WeakMap<HTMLVideoElement, { key: string; media: VideoMedia }>();
    const mediaOf = (video: HTMLVideoElement): VideoMedia | null => {
      const key = `${video.getAttribute('src')} ${video.getAttribute('poster')}`;
      const before = known.get(video);
      if (before?.key === key) return before.media;
      const media = askMedia(video);
      if (media) known.set(video, { key, media });
      return media;
    };

    /** 各视频最近一次开始播放的时刻：推文有多个视频时判断用户在看哪个 */
    const playedAt = new WeakMap<Element, number>();
    const onPlay = (e: Event) => {
      if (e.target instanceof Element) playedAt.set(e.target, e.timeStamp);
    };
    // play 事件不冒泡，只能在捕获阶段统一收
    document.addEventListener('play', onPlay, true);

    const findTargets = (): Target[] => {
      const targets: Target[] = [];
      for (const article of document.querySelectorAll(TWEET_SELECTOR)) {
        // 同时有 GIF 和普通视频的推文：点按钮存 GIF，视频从右键菜单截取
        const target = tweetTarget(article) ?? tweetVideoTarget(article, mediaOf);
        if (target) targets.push(target);
      }
      const modal =
        modalTarget(document, location.pathname) ??
        modalVideoTarget(document, location.pathname, mediaOf);
      if (modal) targets.push(modal);
      return targets;
    };

    // ---------- 状态 ----------

    const currentView = (tweetId: string, isVideo = false) =>
      viewOf(tasks.get(tweetId)?.task ?? null, isVideo);

    /** 右键菜单发起、页面上没有对应按钮的任务：进度与结果用 toast 显示 */
    const refreshToast = (tweetId: string) => {
      if (toastKey !== tweetId) return;
      const view = currentView(tweetId);
      switch (view.kind) {
        case 'queued':
          toast.show(i18n.t('toast.queued'));
          return;
        case 'progress':
          toast.show(view.status);
          return;
        case 'done':
          toast.show(view.status, 'info', TOAST_DONE_MS);
          toastKey = null;
          return;
        case 'error':
          toast.show(view.status, 'error', TOAST_DONE_MS);
          toastKey = null;
          return;
        case 'idle':
          toast.hide();
          toastKey = null;
      }
    };

    /** 刷新该推文的所有按钮（时间线、弹窗可能各有一个），顺手清掉已被 X 移除的 */
    const refresh = (tweetId: string) => {
      refreshToast(tweetId);
      for (const ui of buttons.live(tweetId)) {
        renderButton(ui, currentView(tweetId, clipButtons.has(ui)));
      }
    };

    const clearTask = (tweetId: string) => {
      const entry = tasks.get(tweetId);
      if (!entry) return;
      if (entry.doneTimer !== undefined) clearTimeout(entry.doneTimer);
      tweetByRequest.delete(entry.task.requestId);
      tasks.delete(tweetId);
    };

    const send = async (msg: ToBackground): Promise<boolean> => {
      try {
        await browser.runtime.sendMessage(msg);
        return true;
      } catch (err) {
        // background 不回复时 Chrome 可能报「message port closed」，不算失败；
        // 扩展被重载后会报「Extension context invalidated」，必须让用户刷新页面
        return /message port closed/i.test(String(err));
      }
    };

    /** 本地判一个请求失败（发送失败、超时），之后到达的该请求消息一律丢弃 */
    const failLocally = (tweetId: string, error: JobError) => {
      const entry = tasks.get(tweetId);
      if (!entry) return;
      tweetByRequest.delete(entry.task.requestId);
      entry.task = applyMessage(entry.task, {
        target: 'content',
        type: 'job:error',
        requestId: entry.task.requestId,
        error,
      });
      refresh(tweetId);
    };

    /**
     * @param picked 右键菜单选的非默认预设或体积上限；不传则由 background 用默认预设
     * @param numbering sources 在推文里的序号（失败重试、右键只存其中一个时）；不传则按顺序 1..n
     */
    const start = async (
      tweetId: string,
      sources: JobSource[],
      picked?: Picked,
      numbering?: Numbering,
    ) => {
      clearTask(tweetId);
      const requestId = crypto.randomUUID();
      const task = createTask(requestId, sources, picked, numbering);
      tasks.set(tweetId, { task, lastEventAt: Date.now() });
      tweetByRequest.set(requestId, tweetId);
      // 点击后立即显示排队转圈，不等 background 回应
      refresh(tweetId);
      const ok = await send({
        target: 'background',
        type: 'job:start',
        requestId,
        sources,
        ...(picked && ('id' in picked ? { presetId: picked.id } : picked)),
        numbering: numberingFor(task, sources),
      });
      if (!ok) failLocally(tweetId, { code: 'extensionUpdated' });
    };

    const cancel = (tweetId: string) => {
      const entry = tasks.get(tweetId);
      if (!entry) return;
      const { requestId } = entry.task;
      // 立即回到空闲，不等 background 确认；background 会丢弃该请求后续的结果、不再下载
      clearTask(tweetId);
      refresh(tweetId);
      void send({ target: 'background', type: 'job:cancel', requestId });
    };

    /**
     * 普通视频（F-11）：只有一个且很短的整段转，其余打开弹窗选片段。
     * 上次失败时（failed）停在上次那个视频的那一段，可以原样重试，也可以改
     */
    const clipVideo = (target: VideoTarget, failed?: JobSource) => {
      // 弹窗开着期间推文可能被 X 摘掉：要用的都先取出来
      const { author, tweetId } = target;
      const videos = target.videos.map(({ el, mediaId, playlistUrl, preview }) => ({
        mediaId,
        playlistUrl,
        preview,
        poster: el.poster,
        currentMs: el.currentTime * 1000,
        durationMs: el.duration > 0 ? el.duration * 1000 : null,
      }));
      const run = (index: number, range: ClipRange) => {
        if (ctx.isInvalid) return;
        const video = videos[index];
        const kind = viewOf(tasks.get(tweetId)?.task ?? null).kind;
        if (!video || kind === 'queued' || kind === 'progress') return;
        const { mediaId, playlistUrl } = video;
        lastClickAt.set(tweetId, Date.now());
        // 弹窗开着期间推文可能被 X 摘掉：没有按钮可显示进度，改用提示条
        claimToast(tweetId);
        // 多个视频时文件名按视频在推文里的顺序加 _1、_2
        void start(tweetId, [{ playlistUrl, mediaId, author, tweetId, ...range }], undefined, {
          total: videos.length,
          indexes: [index + 1],
        });
      };
      const only = videos.length === 1 ? videos[0]?.durationMs : null;
      if (only && only <= WHOLE_VIDEO_MS) {
        run(0, fitClip(0, WHOLE_VIDEO_MS, only));
        return;
      }
      const retry = failed && isVideoSource(failed) ? failed : undefined;
      const retryIndex = videos.findIndex((v) => v.mediaId === retry?.mediaId);
      const watching = activeVideo(target.videos, (el) => playedAt.get(el));
      const active = retryIndex >= 0 ? retryIndex : watching ? target.videos.indexOf(watching) : 0;
      const playing = target.videos.map((v) => v.el).filter((el) => !el.paused && !el.ended);
      for (const el of playing) el.pause();
      clipDialog.open({
        videos,
        active,
        ...(retry && retryIndex >= 0 ? { initial: retry } : {}),
        onSave: run,
        onClose: () => {
          // 视频已被 X 摘掉时不恢复：脱离文档的视频仍会出声
          for (const el of playing) if (el.isConnected) void el.play().catch(() => {});
        },
      });
    };

    const onClick = (container: Element) => {
      // 插件已重新加载或更新、页面没刷新：本脚本已与插件断开（chrome.i18n 等都没了）。
      // 读 ctx.isInvalid 会让 WXT 触发下面 onInvalidated 的清理，旧按钮随之移除
      if (ctx.isInvalid) return;
      // 点击时重新识别一次，拿到最新的 GIF 列表（懒加载可能刚补上 src）
      // 视频地址也重新问，不用扫描时的缓存
      const target = targetOf(container, document, location.pathname, askMedia);
      if (!target) return;
      const tweetId = tweetIdOf(target);
      const now = Date.now();
      if (now - (lastClickAt.get(tweetId) ?? 0) < CLICK_DEBOUNCE_MS) return;
      lastClickAt.set(tweetId, now);

      const entry = tasks.get(tweetId);
      switch (viewOf(entry?.task ?? null).kind) {
        case 'idle':
        case 'done':
          if (isVideoTarget(target)) clipVideo(target);
          else void start(tweetId, target.sources);
          return;
        case 'queued':
        case 'progress':
          cancel(tweetId);
          return;
        case 'error': {
          // 失败态一定有任务（没有任务时是空闲），这里只为收窄类型
          if (!entry) return;
          // 重试只重跑失败项，沿用上次的预设或体积上限，以及序号（文件名的 _N 不变）
          const failed = failedSources(entry.task);
          if (isVideoTarget(target)) clipVideo(target, failed[0]);
          else void start(tweetId, failed, entry.task.picked, numberingFor(entry.task, failed));
          return;
        }
      }
    };

    /**
     * 右键（或 ContextMenu 键）：空闲、完成、失败时弹出预设菜单，选中的预设或体积上限只用于这一次。
     * 转换中不拦截，浏览器原生菜单照常出现
     */
    const onContextMenu =
      (container: Element): ContextMenuHandler =>
      (button, menu, viaKeyboard) => {
        // 已失效时不拦截，浏览器原生菜单照常出现
        if (ctx.isInvalid) return false;
        const target = targetOf(container, document, location.pathname);
        // 普通视频固定参数、没有预设可选：targetOf 不传 mediaOf 时不识别视频
        if (!target) return false;
        const tweetId = tweetIdOf(target);
        const kind = viewOf(tasks.get(tweetId)?.task ?? null).kind;
        if (kind === 'queued' || kind === 'progress') return false;
        void settingsItem.getValue().then(
          (settings) => {
            const fallback = resolvePreset(settings);
            const run = (picked?: Picked) => {
              if (ctx.isInvalid) return;
              // 选完再识别一次：菜单打开期间状态或 GIF 列表可能已变化
              const now = targetOf(container, document, location.pathname);
              if (!now || isVideoTarget(now)) return;
              const entry = tasks.get(tweetId);
              const state = viewOf(entry?.task ?? null).kind;
              if (state === 'queued' || state === 'progress') return;
              lastClickAt.set(tweetId, Date.now());
              // 重试只重跑失败项，序号沿用上次的。上次失败的是视频片段时，选预设是要存 GIF，不是重试
              const failed =
                state === 'error' && entry
                  ? failedSources(entry.task).filter((s) => !isVideoSource(s))
                  : [];
              if (entry && failed.length > 0) {
                void start(tweetId, failed, picked, numberingFor(entry.task, failed));
              } else {
                void start(tweetId, now.sources, picked);
              }
            };
            /** 推文里同时有普通视频时，菜单多一项截取入口 */
            const videosNow = () => videoTargetOf(container, document, location.pathname, askMedia);
            const clip = () => {
              if (ctx.isInvalid) return;
              const now = videosNow();
              if (!now) return;
              // 上次截取失败时停在那一段，与纯视频推文的左键重试一致
              const entry = tasks.get(tweetId);
              clipVideo(now, entry && failedSources(entry.task).find(isVideoSource));
            };
            menu.open(
              button,
              {
                items: settings.presets.map((p) => ({
                  id: p.id,
                  name: presetName(p),
                  detail: describePreset(p),
                  isDefault: p.id === fallback.id,
                })),
                sizes: { baseName: presetName(fallback), bytes: QUICK_TARGET_MB.map(fromMB) },
              },
              {
                onPick: (id) => {
                  const preset = settings.presets.find((p) => p.id === id);
                  run(
                    preset && preset.id !== fallback.id
                      ? { id: preset.id, name: presetName(preset) }
                      : undefined,
                  );
                },
                onPickSize: (targetBytes) => run({ targetBytes }),
                onManage: () => void send({ target: 'background', type: 'options:open' }),
                ...(videosNow() ? { onClip: clip } : {}),
              },
              viaKeyboard,
            );
          },
          (err) => console.warn('[x-gif-saver] 读取预设失败', err),
        );
        return true;
      };

    /**
     * 浏览器右键菜单「保存为 GIF」（M2-5）：按最近一次右键的位置找 GIF，不依赖操作栏。
     * 位置过期或丢失时，右键落在视频或 GIF 封面上的 srcUrl 也能直接定位 GIF（作者与推文 ID 未知，文件名用媒体 ID）
     */
    const saveFromContextMenu = (srcUrl?: string) => {
      const fresh =
        lastContext && Date.now() - lastContext.at < CONTEXT_TTL_MS ? lastContext : null;
      const found = fresh?.el.isConnected ? gifsAt(fresh.el, location.pathname) : null;
      let sources = found?.sources ?? null;
      // 只存推文多个 GIF 中的一个时，文件名序号与按钮存全部时一致；srcUrl 回退时不知道序号
      const numbering = found?.numbering;
      if (!sources && srcUrl) {
        // 新版 X 的 GIF 上盖着封面图，右键拿到的是封面地址
        const mediaId = gifMediaIdFrom(srcUrl, srcUrl);
        if (mediaId) sources = [{ mediaId, mp4Url: mp4UrlFor(mediaId), author: '', tweetId: '' }];
      }
      if (!sources || sources.length === 0) {
        toast.show(i18n.t('toast.noGif'), 'error', TOAST_DONE_MS);
        return;
      }
      const first = sources[0] as GifSource;
      // 状态按推文 ID 存；归属未知（引用卡片里拿不到链接）时用媒体 ID
      const key = first.tweetId || first.mediaId;
      const kind = viewOf(tasks.get(key)?.task ?? null).kind;
      if (kind === 'queued' || kind === 'progress') {
        if (!buttons.hasLive(key)) toast.show(i18n.t('toast.busy'), 'info', TOAST_DONE_MS);
        return;
      }
      lastClickAt.set(key, Date.now());
      claimToast(key);
      void start(key, sources, undefined, numbering);
    };

    const onJobMessage = (msg: unknown) => {
      if (isContentCommand(msg)) {
        saveFromContextMenu(msg.srcUrl);
        return;
      }
      if (!isToContent(msg)) return;
      const tweetId = tweetByRequest.get(msg.requestId);
      const entry = tweetId ? tasks.get(tweetId) : undefined;
      if (!tweetId || !entry) return;
      entry.task = applyMessage(entry.task, msg as ToContent);
      entry.lastEventAt = Date.now();
      if (isSettled(entry.task)) {
        // 结束后不再接收该请求的消息；失败保持显示直到用户点击重试，完成 3 秒后回到空闲
        tweetByRequest.delete(entry.task.requestId);
        if (viewOf(entry.task).kind === 'done') {
          // 原生定时器：ctx.setTimeout 每调用一次都往失效信号上挂一个不注销的监听（Q2-6）。
          // clearTask 会清掉它，失效时 onInvalidated 里对所有任务调了 clearTask
          entry.doneTimer = window.setTimeout(() => {
            if (ctx.isInvalid || tasks.get(tweetId) !== entry) return;
            clearTask(tweetId);
            refresh(tweetId);
          }, DONE_DISPLAY_MS);
        }
      }
      refresh(tweetId);
    };
    browser.runtime.onMessage.addListener(onJobMessage);

    ctx.setInterval(() => {
      const now = Date.now();
      for (const [tweetId, entry] of tasks) {
        if (!isRunning(entry.task)) continue;
        // 等下载落盘（可能开着「另存为」对话框）时放宽超时，但不无限等
        const limit = isAwaitingSave(entry.task) ? SAVE_TIMEOUT_MS : STALL_TIMEOUT_MS;
        if (now - entry.lastEventAt < limit) continue;
        void send({ target: 'background', type: 'job:cancel', requestId: entry.task.requestId });
        failLocally(tweetId, { code: 'timeout' });
      }
      // 防双击的时间戳过了防抖窗口就没用了，及时清掉，免得滚过的推文越积越多
      for (const [tweetId, at] of lastClickAt) {
        if (now - at >= CLICK_DEBOUNCE_MS) lastClickAt.delete(tweetId);
      }
      // 过期的右键位置不再用到；它强引用页面元素，留着会让被 X 摘掉的那条推文回收不了
      if (lastContext && now - lastContext.at >= CONTEXT_TTL_MS) lastContext = null;
    }, WATCHDOG_INTERVAL_MS);

    // ---------- 挂载 ----------

    const mount = (target: Target) => {
      const { container, actionBar } = target;
      const tweetId = tweetIdOf(target);
      const isVideo = isVideoTarget(target);
      const ui = mountSaveButton(
        ctx,
        actionBar,
        () => onClick(container),
        onContextMenu(container),
        currentView(tweetId, isVideo),
      )
        .then((button) => {
          if (isVideo) clipButtons.add(button);
          buttons.add(tweetId, button);
          // 挂载是异步的，期间状态可能已变化
          renderButton(button, currentView(tweetId, isVideo));
          return button;
        })
        .catch((err) => {
          console.warn('[x-gif-saver] 按钮挂载失败', err);
          return null;
        });
      mounted.set(container, { key: keyOf(target), actionBar, ui });
    };

    const sync = (target: Target) => {
      const prev = mounted.get(target.container);
      if (!prev) {
        mount(target);
        return;
      }
      if (prev.key === keyOf(target) && prev.actionBar === target.actionBar) {
        // 还在挂载中，或挂载成功且宿主仍在原操作栏里：保持不动
        void prev.ui.then((ui) => {
          if (mounted.get(target.container) !== prev) return;
          if (ui && isAlive(ui, target.actionBar)) return;
          mounted.delete(target.container);
          if (ui) {
            buttons.drop(ui);
            ui.remove();
          }
          scheduleScan();
        });
        return;
      }
      // 推文换了（节点复用）或操作栏换了：先占位新挂载，再回收旧的
      void prev.ui.then((ui) => {
        if (!ui) return;
        buttons.drop(ui);
        ui.remove();
      });
      mount(target);
    };

    const scan = () => {
      for (const target of findTargets()) sync(target);
      // 被 X 虚拟滚动摘掉的推文不会再出现在 findTargets 里，它们的按钮在这里清理
      buttons.prune();
    };

    let scheduled = false;
    const scheduleScan = () => {
      if (scheduled) return;
      // X 的 DOM 几乎一直在变，这里是失效后最先被触发的地方：检查一次让 WXT 执行清理、停止观察，
      // 否则断开的旧脚本会不停重扫、挂按钮并在调用 chrome.i18n 时报错
      if (ctx.isInvalid) return;
      scheduled = true;
      // 原生 rAF：ctx.requestAnimationFrame 每调用一次都往失效信号上挂一个不注销的监听，
      // 扫描随 DOM 变动反复调度，长时间滚动后会累积（Q2-6）
      requestAnimationFrame(() => {
        scheduled = false;
        if (ctx.isInvalid) return;
        scan();
      });
    };

    // 记下右键位置（捕获阶段，先于 X 的处理器）。X 在 GIF 播放器上拦截右键、浏览器菜单不出现（风险 R4），
    // 只对 GIF 播放器截住事件不让 X 收到，浏览器菜单（含「保存为 GIF」）就能弹出；其他位置不干预
    const onAnyContextMenu = (e: MouseEvent) => {
      const el = e.composedPath()[0];
      if (!(el instanceof Element)) return;
      lastContext = { el, at: Date.now() };
      // 右键「存 GIF」按钮：在这里就处理，不等事件到按钮，见 requestMenuAt
      if (requestMenuAt(e)) return;
      if (gifPlayerAt(el)) e.stopImmediatePropagation();
    };
    window.addEventListener('contextmenu', onAnyContextMenu, true);

    const observer = new MutationObserver(scheduleScan);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['src', 'poster'],
    });
    scan();

    // 按钮 UI 与 ctx.setInterval 随 ctx 失效由 WXT 自动清理；这里停掉观察和监听
    ctx.onInvalidated(() => {
      observer.disconnect();
      window.removeEventListener('contextmenu', onAnyContextMenu, true);
      document.removeEventListener('play', onPlay, true);
      toast.remove();
      clipDialog.remove();
      for (const tweetId of [...tasks.keys()]) clearTask(tweetId);
      // 与插件断开后 chrome.runtime 可能已不存在，放最后，出错也不影响上面的清理
      browser.runtime?.onMessage.removeListener(onJobMessage);
    });
  },
});
