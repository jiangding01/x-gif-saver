// background（Service Worker）：任务调度中心。
//   - 接收 content script 的下载请求 → 读设置、生成 Job（文件名序号按 content 给的 numbering）→ 交给 offscreen
//   - 转发 offscreen 的进度/失败给发起请求的标签页（带上 requestId + mediaId，content 据此找到按钮）
//   - 转换完成：先告诉标签页「保存中」，再用 chrome.downloads 落盘；下载真正结束（complete）才发 job:done，
//     中断（含「另存为」对话框里点取消）发 job:error。无论结果如何都通知 offscreen 回收 blob URL
//   - 每次 SW 启动都（幂等地）创建浏览器右键菜单项
//
// SW 可能在转换或下载途中被回收（风险 R3）：任务表、已取消的请求、未结束的下载存进 storage.session，
// 重启后从中恢复，并查一次下载的当前状态补上期间错过的结束事件。content 另有超时兜底。

import { i18n } from '#i18n';
import { type Browser, browser, defineBackground, storage } from '#imports';
import { errorOf, saveErrorOf } from '../core/errors';
import { ordinalOf, renderFilename } from '../core/filename';
import {
  type ContentCommand,
  isToBackground,
  type ToContent,
  type ToOffscreen,
} from '../core/messages';
import { resolvePreset, settingsItem } from '../core/settings';
import type { FinalParams, Job } from '../core/types';

type JobMeta = { tabId: number; filename: string; requestId: string; mediaId: string };
/** 已开始、还没结束的下载：结束时回收 blob，并把结果（完成或中断）告诉发起请求的标签页 */
type PendingDownload = {
  blobUrl: string;
  tabId: number;
  requestId: string;
  mediaId: string;
  params: FinalParams;
};
type Persisted = {
  jobs: Record<string, JobMeta>;
  cancelled: string[];
  /** 下载 ID → 未结束的下载；旧版本存的数据没有这个字段 */
  downloads?: Record<string, PendingDownload>;
};

const OFFSCREEN_PATH = '/offscreen.html';
/** 已取消请求最多记多少个（只为挡住取消后迟到的结果，不需要长期保留） */
const MAX_CANCELLED = 50;

const persistedItem = storage.defineItem<Persisted>('session:jobs', {
  fallback: { jobs: {}, cancelled: [], downloads: {} },
});

export default defineBackground(() => {
  const jobs = new Map<string, JobMeta>();
  const cancelled = new Set<string>();
  const pending = new Map<number, PendingDownload>();
  /** 待下载的 blob URL → 文件名，供 onDeterminingFilename 认领自己的下载 */
  const filenameByBlobUrl = new Map<string, string>();
  let creating: Promise<void> | null = null;

  // 启动时恢复；所有消息处理都先等它完成
  const restored = persistedItem
    .getValue()
    .then((saved) => {
      for (const [id, meta] of Object.entries(saved.jobs)) jobs.set(id, meta);
      for (const id of saved.cancelled) cancelled.add(id);
      for (const [id, download] of Object.entries(saved.downloads ?? {})) {
        pending.set(Number(id), download);
      }
    })
    // 读不到就当没有旧任务，不能让之后的所有消息都卡在 await 上
    .catch(() => {});
  const persist = () =>
    void persistedItem
      .setValue({
        jobs: Object.fromEntries(jobs),
        cancelled: [...cancelled],
        downloads: Object.fromEntries(pending),
      })
      .catch(() => {});
  const forgetJob = (jobId: string) => {
    jobs.delete(jobId);
    persist();
  };

  const ensureOffscreen = async () => {
    const url = browser.runtime.getURL(OFFSCREEN_PATH);
    const existing = await browser.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [url],
    });
    if (existing.length > 0) return;
    creating ??= browser.offscreen
      .createDocument({
        url,
        reasons: ['WORKERS', 'BLOBS'],
        justification: 'Convert MP4 to GIF in a Worker and create blob URLs for downloading',
      })
      .finally(() => {
        creating = null;
      });
    await creating;
  };

  const toOffscreen = async (msg: ToOffscreen) => {
    await ensureOffscreen();
    await browser.runtime.sendMessage(msg);
  };

  const toTabId = (tabId: number, msg: ToContent) => {
    void browser.tabs.sendMessage(tabId, msg).catch(() => {});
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
      await toOffscreen({ target: 'offscreen', type: 'job:cancel', jobId }).catch(() => {});
    }
    // 已在下载（或开着「另存为」对话框）的也取消：随后的 interrupted 事件走 settle，已取消 → 只回收 blob
    for (const [downloadId, download] of pending) {
      if (download.requestId !== requestId) continue;
      await browser.downloads.cancel(downloadId).catch(() => {});
    }
    persist();
  };

  /**
   * 下载结束（complete / interrupted）：回收 blob，把结果告诉标签页。
   * 幂等：onChanged 事件、登记后的状态查询、SW 重启后的补查可能都会走到这里，只有第一次生效
   */
  const settle = (downloadId: number, state: 'complete' | 'interrupted', reason?: string) => {
    const download = pending.get(downloadId);
    if (!download) return;
    pending.delete(downloadId);
    // 下载在 onDeterminingFilename 之前就中断时，登记的文件名不会被认领，这里一并清掉
    filenameByBlobUrl.delete(download.blobUrl);
    persist();
    void toOffscreen({ target: 'offscreen', type: 'blob:revoke', blobUrl: download.blobUrl }).catch(
      () => {},
    );
    // 用户已取消（按钮已回到空闲）：不再通知
    if (cancelled.has(download.requestId)) return;
    const { tabId, requestId, mediaId } = download;
    if (state === 'complete') {
      toTabId(tabId, {
        target: 'content',
        type: 'job:done',
        requestId,
        mediaId,
        params: download.params,
      });
    } else {
      toTabId(tabId, {
        target: 'content',
        type: 'job:error',
        requestId,
        mediaId,
        error: saveErrorOf(reason),
      });
    }
  };

  /**
   * 查一次下载的当前状态，已结束就 settle：结束事件可能早于登记到达（竞态），
   * 或发生在 SW 被回收期间。查不到该下载（已被用户从下载列表删除等）按中断处理；查询本身失败则等事件
   */
  const reconcile = async (downloadId: number) => {
    let items: { state?: string; error?: string }[];
    try {
      items = await browser.downloads.search({ id: downloadId });
    } catch {
      return;
    }
    const [item] = items;
    if (!item) settle(downloadId, 'interrupted');
    else if (item.state === 'complete') settle(downloadId, 'complete');
    else if (item.state === 'interrupted') settle(downloadId, 'interrupted', item.error);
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
          try {
            const settings = await settingsItem.getValue();
            const preset = resolvePreset(settings, msg.presetId);
            for (const [i, source] of msg.sources.entries()) {
              // 用户在 background 处理期间已取消：剩下的 GIF 不再开始
              if (cancelled.has(requestId)) return;
              // 序号按推文里的位置（重试只带失败项、右键只存其中一个时不从 1 重新编号）
              const { index, total } = ordinalOf(msg.numbering, i, msg.sources.length);
              const job: Job = {
                id: crypto.randomUUID(),
                source,
                preset,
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
                await toOffscreen({ target: 'offscreen', type: 'job:cancel', jobId: job.id });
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
        case 'job:done': {
          const meta = jobs.get(msg.jobId);
          // 找不到：已取消（取消时已移出任务表），或任务表丢失。都不下载，只回收 blob
          if (!meta || cancelled.has(meta.requestId)) {
            if (meta) forgetJob(msg.jobId);
            await toOffscreen({
              target: 'offscreen',
              type: 'blob:revoke',
              blobUrl: msg.blobUrl,
            }).catch(() => {});
            return;
          }
          forgetJob(msg.jobId);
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
          filenameByBlobUrl.set(msg.blobUrl, meta.filename);
          let downloadId: number;
          try {
            downloadId = await browser.downloads.download({
              url: msg.blobUrl,
              filename: meta.filename,
              conflictAction: 'uniquify',
            });
          } catch (err) {
            filenameByBlobUrl.delete(msg.blobUrl);
            // 先通知再回收：回收失败也不能让按钮停在「保存中」
            toTabId(meta.tabId, {
              target: 'content',
              type: 'job:error',
              requestId: meta.requestId,
              mediaId: meta.mediaId,
              // 兜底：用户取消通常经 onChanged 到达（见上），万一 download() 因取消被拒绝，也按取消显示
              error: /cancel/i.test(String(err))
                ? { code: 'cancelled' }
                : errorOf('saveFailed', err),
            });
            void toOffscreen({
              target: 'offscreen',
              type: 'blob:revoke',
              blobUrl: msg.blobUrl,
            }).catch(() => {});
            return;
          }
          pending.set(downloadId, {
            blobUrl: msg.blobUrl,
            tabId: meta.tabId,
            requestId: meta.requestId,
            mediaId: meta.mediaId,
            params: msg.params,
          });
          persist();
          // 调用 download() 期间用户取消了：取消这次下载，随后的 interrupted 事件走 settle 回收 blob
          if (cancelled.has(meta.requestId)) {
            await browser.downloads.cancel(downloadId).catch(() => {});
          }
          // 结束事件可能早于上面的登记到达，查一次补上
          await reconcile(downloadId);
          return;
        }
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
      if (!pending.has(delta.id)) return;
      if (state === 'complete') {
        settle(delta.id, 'complete');
        return;
      }
      // 中断原因（USER_CANCELED 等）通常随事件一起来，没有时再查一次
      let reason = delta.error?.current;
      if (!reason) {
        const [item] = await browser.downloads.search({ id: delta.id }).catch(() => []);
        reason = item?.error;
      }
      settle(delta.id, 'interrupted', reason);
    })();
  });

  // SW 被回收期间结束的下载收不到事件：恢复后逐个查一次当前状态
  void restored.then(() => {
    for (const downloadId of [...pending.keys()]) void reconcile(downloadId);
  });
});
