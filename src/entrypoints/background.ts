// background（Service Worker）：任务调度中心。
//   - 接收 content script 的下载请求 → 读设置、生成 Job（文件名序号按 content 给的 numbering）→ 交给 offscreen
//   - 转发 offscreen 的进度/失败给发起请求的标签页（带上 requestId + mediaId，content 据此找到按钮）
//   - 转换完成：先告诉标签页「保存中」，再用 chrome.downloads 落盘；下载真正结束（complete）才发 job:done，
//     中断（含「另存为」对话框里点取消）发 job:error。无论结果如何都通知 offscreen 回收 blob URL
//   - 每次 SW 启动都（幂等地）创建浏览器右键菜单项
//   - offscreen 文档按需创建；它报告空闲（offscreen:idle）且这里也没有要做的事时关闭（Q2-1）
//
// SW 可能在转换或下载途中被回收（风险 R3）：任务表、已取消的请求、未结束的下载存进 storage.session，
// 重启后从中恢复，并查一次下载的当前状态补上期间错过的结束事件。content 另有超时兜底。

import { i18n } from '#i18n';
import { type Browser, browser, defineBackground, storage } from '#imports';
import { normalizeSource } from '../adapters/x';
import { VIDEO_PRESET } from '../core/defaults';
import { createDownloadTracker, type PendingDownload } from '../core/downloadTracker';
import { errorOf } from '../core/errors';
import { ordinalOf, renderFilename } from '../core/filename';
import {
  type ContentCommand,
  isToBackground,
  type ToContent,
  type ToOffscreen,
} from '../core/messages';
import { resolvePreset, settingsItem } from '../core/settings';
import { type FinalParams, isVideoSource, type Job, type JobSource } from '../core/types';

type JobMeta = { tabId: number; filename: string; requestId: string; mediaId: string };
type Persisted = {
  jobs: Record<string, JobMeta>;
  cancelled: string[];
  /** 下载 ID → 未结束的下载；旧版本存的数据没有这个字段 */
  downloads?: Record<string, PendingDownload>;
};

const OFFSCREEN_PATH = '/offscreen.html';
/** 已取消请求最多记多少个（只为挡住取消后迟到的结果，不需要长期保留） */
const MAX_CANCELLED = 50;
/** 启动时读 storage.session 的尝试次数与间隔（Q2-7） */
const RESTORE_ATTEMPTS = 3;
const RESTORE_RETRY_MS = 100;

const persistedItem = storage.defineItem<Persisted>('session:jobs', {
  fallback: { jobs: {}, cancelled: [], downloads: {} },
});

export default defineBackground(() => {
  const jobs = new Map<string, JobMeta>();
  const cancelled = new Set<string>();
  /** 待下载的 blob URL → 文件名，供 onDeterminingFilename 认领自己的下载 */
  const filenameByBlobUrl = new Map<string, string>();
  /**
   * 正在处理的 offscreen job:done 个数：处理期间任务已移出 jobs、下载还没登记，两张表同时为空，
   * 此时关闭 offscreen 会让 blob 失效，所以空闲判断也要看它
   */
  let doneInFlight = 0;

  // ---------- offscreen 文档 ----------
  // 创建、关闭、「确认存在再发送」都串在同一条 Promise 链上，关闭不会插进「确认存在」与「发送」之间。
  // 链上的任务内部不能再等待链上的其他任务（会死锁）：任务里直接调 runtime.sendMessage
  const offscreenUrl = browser.runtime.getURL(OFFSCREEN_PATH);
  let offscreenQueue: Promise<unknown> = Promise.resolve();
  const inOffscreenQueue = <T>(task: () => Promise<T>): Promise<T> => {
    const run = offscreenQueue.then(task);
    // 一次失败不能让后面的操作全部失败
    offscreenQueue = run.catch(() => {});
    return run;
  };
  const offscreenExists = async () =>
    (
      await browser.runtime.getContexts({
        contextTypes: ['OFFSCREEN_DOCUMENT'],
        documentUrls: [offscreenUrl],
      })
    ).length > 0;

  /** 发给 offscreen，文档不存在就先创建（job:run） */
  const toOffscreen = (msg: ToOffscreen) =>
    inOffscreenQueue(async () => {
      if (!(await offscreenExists())) {
        await browser.offscreen.createDocument({
          url: offscreenUrl,
          reasons: ['WORKERS', 'BLOBS'],
          justification: 'Convert MP4 to GIF in a Worker and create blob URLs for downloading',
        });
      }
      await browser.runtime.sendMessage(msg);
    });

  /**
   * 文档存在才发送（job:cancel、blob:revoke）：文档不存在时没有可取消的任务，blob 也已随文档销毁，
   * 不应为此新建文档
   */
  const toOffscreenIfOpen = (msg: ToOffscreen) =>
    inOffscreenQueue(async () => {
      if (await offscreenExists()) await browser.runtime.sendMessage(msg);
    });

  const closeOffscreenIfIdle = () =>
    inOffscreenQueue(async () => {
      if (jobs.size > 0 || downloads.size() > 0 || doneInFlight > 0) return;
      if (!(await offscreenExists())) return;
      await browser.offscreen.closeDocument().catch(() => {});
    });

  const toTabId = (tabId: number, msg: ToContent) => {
    void browser.tabs.sendMessage(tabId, msg).catch(() => {});
  };

  const downloads = createDownloadTracker({
    search: (id) => browser.downloads.search({ id }),
    cancel: (id) => browser.downloads.cancel(id),
    sendToTab: toTabId,
    revokeBlob: (blobUrl) => {
      void toOffscreenIfOpen({ target: 'offscreen', type: 'blob:revoke', blobUrl }).catch(() => {});
    },
    forgetFilename: (blobUrl) => {
      filenameByBlobUrl.delete(blobUrl);
    },
    isCancelled: (requestId) => cancelled.has(requestId),
    persist: () => persist(),
  });

  // 启动时恢复；所有消息处理都先等它完成。读失败重试几次（Q2-7）：直接当成空状态的话，
  // 下一次写入会覆盖上一轮未结束的任务与下载记录。几次都失败才按空状态继续，
  // 不能让之后的所有消息都卡在 await 上
  const readPersisted = async (): Promise<Persisted | null> => {
    for (let attempt = 1; attempt <= RESTORE_ATTEMPTS; attempt++) {
      try {
        return await persistedItem.getValue();
      } catch (err) {
        if (attempt === RESTORE_ATTEMPTS) {
          console.warn('[x-gif-saver] 读取 storage.session 失败，按空状态继续', err);
          return null;
        }
        await new Promise((resolve) => setTimeout(resolve, RESTORE_RETRY_MS));
      }
    }
    return null;
  };
  const restored = readPersisted().then((saved) => {
    if (!saved) return;
    for (const [id, meta] of Object.entries(saved.jobs)) jobs.set(id, meta);
    for (const id of saved.cancelled) cancelled.add(id);
    // 只载入；补查（会写存储、读已取消集合）等全部状态载入后再做，见文件末尾
    downloads.load(saved.downloads ?? {});
  });
  const persist = () =>
    void persistedItem
      .setValue({
        jobs: Object.fromEntries(jobs),
        cancelled: [...cancelled],
        downloads: downloads.snapshot(),
      })
      .catch(() => {});
  const forgetJob = (jobId: string) => {
    jobs.delete(jobId);
    persist();
  };

  const cancelRequest = async (requestId: string) => {
    cancelled.add(requestId);
    while (cancelled.size > MAX_CANCELLED) {
      const oldest = cancelled.values().next().value;
      if (oldest === undefined) break;
      cancelled.delete(oldest);
    }
    for (const [jobId, meta] of jobs) {
      if (meta.requestId !== requestId) continue;
      jobs.delete(jobId);
      await toOffscreenIfOpen({ target: 'offscreen', type: 'job:cancel', jobId }).catch(() => {});
    }
    // 已在下载（或开着「另存为」对话框）的也取消：随后的 interrupted 事件走 settle，已取消 → 只回收 blob
    await downloads.cancelFor(requestId);
    persist();
  };

  /** offscreen 转换完成：先告诉标签页「保存中」，再落盘并登记待完成的下载 */
  const handleDone = async (jobId: string, blobUrl: string, params: FinalParams) => {
    const meta = jobs.get(jobId);
    // 找不到：已取消（取消时已移出任务表），或任务表丢失。都不下载，只回收 blob
    if (!meta || cancelled.has(meta.requestId)) {
      if (meta) forgetJob(jobId);
      await toOffscreenIfOpen({ target: 'offscreen', type: 'blob:revoke', blobUrl }).catch(
        () => {},
      );
      return;
    }
    forgetJob(jobId);
    // 先告诉标签页「保存中」，真正落盘（onChanged 的 complete）才发 job:done。
    // Chrome 在下载项创建后 download() 就返回，开了「下载前询问保存位置」时对话框在那之后才弹出，
    // 在对话框里点取消经 onChanged 的 interrupted + USER_CANCELED 到达。先发 saving 再调用 download()
    // 是为了不依赖这个时序：即使某个版本要等对话框关闭才返回，按钮也已显示「保存中」
    toTabId(meta.tabId, {
      target: 'content',
      type: 'job:progress',
      requestId: meta.requestId,
      mediaId: meta.mediaId,
      stage: 'saving',
      ratio: 1,
    });
    // 先登记再下载：onDeterminingFilename 可能早于 download() 返回 downloadId 触发
    filenameByBlobUrl.set(blobUrl, meta.filename);
    let downloadId: number;
    try {
      downloadId = await browser.downloads.download({
        url: blobUrl,
        filename: meta.filename,
        conflictAction: 'uniquify',
      });
    } catch (err) {
      filenameByBlobUrl.delete(blobUrl);
      // 先通知再回收：回收失败也不能让按钮停在「保存中」
      toTabId(meta.tabId, {
        target: 'content',
        type: 'job:error',
        requestId: meta.requestId,
        mediaId: meta.mediaId,
        // 兜底：用户取消通常经 onChanged 到达（见上），万一 download() 因取消被拒绝，也按取消显示
        error: /cancel/i.test(String(err)) ? { code: 'cancelled' } : errorOf('saveFailed', err),
      });
      void toOffscreenIfOpen({ target: 'offscreen', type: 'blob:revoke', blobUrl }).catch(() => {});
      return;
    }
    downloads.register(downloadId, {
      blobUrl,
      tabId: meta.tabId,
      requestId: meta.requestId,
      mediaId: meta.mediaId,
      params,
    });
    // 调用 download() 期间用户取消了：取消这次下载，随后的 interrupted 事件走 settle 回收 blob
    if (cancelled.has(meta.requestId)) {
      await browser.downloads.cancel(downloadId).catch(() => {});
    }
    // 结束事件可能早于上面的登记到达，查一次补上
    await downloads.reconcile(downloadId);
  };

  browser.runtime.onMessage.addListener((msg: unknown, sender) => {
    if (!isToBackground(msg)) return;
    void (async () => {
      await restored;
      switch (msg.type) {
        case 'job:start': {
          const tabId = sender.tab?.id;
          if (tabId === undefined) return;
          const { requestId } = msg;
          // GIF 只认媒体 ID、地址自己拼（Q2-5）；视频只认 video.twimg.com 的播放列表（F-11）。有一个不合法就整个请求判失败，一个都不派发
          const sources = msg.sources.map(normalizeSource);
          if (sources.some((s) => s === null)) {
            toTabId(tabId, {
              target: 'content',
              type: 'job:error',
              requestId,
              error: { code: 'startFailed', detail: 'invalid media id' },
            });
            return;
          }
          try {
            const settings = await settingsItem.getValue();
            const base = resolvePreset(settings, msg.presetId);
            const preset =
              msg.targetBytes === undefined ? base : { ...base, targetBytes: msg.targetBytes };
            for (const [i, source] of (sources as JobSource[]).entries()) {
              // 用户在 background 处理期间已取消：剩下的 GIF 不再开始
              if (cancelled.has(requestId)) return;
              // 序号按推文里的位置（重试只带失败项、右键只存其中一个时不从 1 重新编号）
              const { index, total } = ordinalOf(msg.numbering, i, msg.sources.length);
              const job: Job = {
                id: crypto.randomUUID(),
                source,
                preset: isVideoSource(source) ? VIDEO_PRESET : preset,
                filename: renderFilename(
                  settings.filenameTemplate,
                  settings.subfolder,
                  source,
                  index,
                  total,
                ),
              };
              jobs.set(job.id, {
                tabId,
                filename: job.filename,
                requestId,
                mediaId: source.mediaId,
              });
              persist();
              toTabId(tabId, {
                target: 'content',
                type: 'job:queued',
                requestId,
                mediaId: source.mediaId,
              });
              await toOffscreen({ target: 'offscreen', type: 'job:run', job });
              // 派发期间（例如等 offscreen 创建）用户取消了：取消时 offscreen 还不认识这个 job，这里补发
              if (cancelled.has(requestId)) {
                await toOffscreenIfOpen({ target: 'offscreen', type: 'job:cancel', jobId: job.id });
                return;
              }
            }
          } catch (err) {
            // 读设置失败、offscreen 创建失败等：整个请求判失败（已派发的也取消），不能让按钮停在「排队」
            await cancelRequest(requestId);
            toTabId(tabId, {
              target: 'content',
              type: 'job:error',
              requestId,
              error: errorOf('startFailed', err),
            });
          }
          return;
        }
        case 'job:cancel':
          await cancelRequest(msg.requestId);
          return;
        case 'offscreen:idle':
          await closeOffscreenIfIdle();
          return;
        case 'options:open':
          await browser.runtime.openOptionsPage();
          return;
        case 'job:progress': {
          const meta = jobs.get(msg.jobId);
          if (!meta) return;
          toTabId(meta.tabId, {
            target: 'content',
            type: 'job:progress',
            requestId: meta.requestId,
            mediaId: meta.mediaId,
            stage: msg.stage,
            ratio: msg.ratio,
          });
          return;
        }
        case 'job:error': {
          const meta = jobs.get(msg.jobId);
          if (!meta) return;
          forgetJob(msg.jobId);
          toTabId(meta.tabId, {
            target: 'content',
            type: 'job:error',
            requestId: meta.requestId,
            mediaId: meta.mediaId,
            error: msg.error,
          });
          return;
        }
        case 'job:done':
          doneInFlight++;
          try {
            await handleDone(msg.jobId, msg.blobUrl, msg.params);
          } finally {
            doneInFlight--;
          }
          return;
      }
    })();
  });

  // 其他扩展（如下载管理类扩展）监听了 onDeterminingFilename 时，Chrome 会忽略 download() 传入的
  // filename，退回 blob URL 的默认名（UUID，实测存到了下载根目录）。所以自己也监听：只给自己发起的下载
  // 指定文件名，别人的下载调用空 suggest() 不表态；多个扩展都指定时以最后安装的为准
  browser.downloads.onDeterminingFilename.addListener((item, suggest) => {
    const filename = filenameByBlobUrl.get(item.url);
    if (!filename) {
      suggest();
      return;
    }
    filenameByBlobUrl.delete(item.url);
    suggest({ filename, conflictAction: 'uniquify' });
  });

  // 浏览器右键菜单「保存为 GIF」（M2-5）：操作栏按钮失效时兜底。只在 x.com / twitter.com 上出现；
  // 具体存哪个 GIF 由 content script 按右键位置判断。X 在 GIF 播放器上拦截了右键（风险 R4），
  // content script 只对 GIF 播放器放行浏览器菜单
  //
  // 每次 SW 启动都创建一次（幂等）：只在 onInstalled 里创建时，停用再启用扩展后菜单项可能丢失而
  // onInstalled 不触发。已存在时 create 报「重复 id」，在回调里读掉 lastError（否则控制台报未检查的错误），
  // 改为按当前设置更新：浏览器换了界面语言后标题随之刷新
  const CONTEXT_MENU_ID = 'save-gif';
  const menuProps = {
    title: i18n.t('contextMenu.save'),
    contexts: ['page', 'link', 'image', 'video', 'selection'],
    documentUrlPatterns: ['https://x.com/*', 'https://twitter.com/*'],
  } satisfies Omit<Browser.contextMenus.CreateProperties, 'id'>;
  browser.contextMenus.create({ id: CONTEXT_MENU_ID, ...menuProps }, () => {
    if (!browser.runtime.lastError) return;
    void browser.contextMenus.update(CONTEXT_MENU_ID, menuProps).catch(() => {});
  });
  browser.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId !== CONTEXT_MENU_ID || tab?.id === undefined) return;
    const msg: ContentCommand = {
      target: 'content',
      type: 'context:save',
      ...(info.srcUrl ? { srcUrl: info.srcUrl } : {}),
    };
    // 扩展安装前就打开的页面没有 content script，发送会失败：忽略，刷新页面后即可用
    browser.tabs.sendMessage(tab.id, msg, { frameId: info.frameId }).catch(() => {});
  });

  // 工具栏按钮：打开设置页；已打开时 Chrome 会切到那个标签页，不会重复开
  browser.action.onClicked.addListener(() => {
    void browser.runtime.openOptionsPage();
  });

  browser.downloads.onChanged.addListener((delta) => {
    const state = delta.state?.current;
    if (state !== 'complete' && state !== 'interrupted') return;
    void (async () => {
      // SW 刚被事件唤醒时，未结束的下载还在从 storage.session 恢复
      await restored;
      await downloads.onEnded(delta.id, state, delta.error?.current);
    })();
  });

  // SW 被回收期间结束的下载收不到事件：全部状态恢复后逐个查一次当前状态
  void restored.then(() => downloads.reconcileAll());
});
