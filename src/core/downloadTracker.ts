// 待完成的下载（Q1-3 引入，Q2-8 从 background 搬出以便单测）：
// background 调 downloads.download() 拿到 ID 后在这里登记，下载真正结束（complete / interrupted）时
// 回收 blob、把结果告诉发起请求的标签页。chrome API 与持久化全部经 deps 注入，本模块不依赖 WXT。
//
// 结束可能经三条路到达：downloads.onChanged 事件、登记后立即补查一次、SW 重启恢复后逐个补查。
// settle 幂等，只有第一次生效。

import { saveErrorOf } from './errors';
import type { ToContent } from './messages';
import type { FinalParams } from './types';

/** 已开始、还没结束的下载：结束时回收 blob，并把结果（完成或中断）告诉发起请求的标签页 */
export type PendingDownload = {
  blobUrl: string;
  tabId: number;
  requestId: string;
  mediaId: string;
  params: FinalParams;
};

export type DownloadEndState = 'complete' | 'interrupted';

export type DownloadTrackerDeps = {
  /** downloads.search({ id })；查询失败时 reject */
  search: (id: number) => Promise<{ state?: string; error?: string }[]>;
  cancel: (id: number) => Promise<void>;
  sendToTab: (tabId: number, msg: ToContent) => void;
  revokeBlob: (blobUrl: string) => void;
  /** 下载在 onDeterminingFilename 之前就中断时，登记的文件名不会被认领，结束时一并清掉 */
  forgetFilename: (blobUrl: string) => void;
  isCancelled: (requestId: string) => boolean;
  persist: () => void;
};

export type DownloadTracker = {
  register: (id: number, entry: PendingDownload) => void;
  has: (id: number) => boolean;
  settle: (id: number, state: DownloadEndState, reason?: string) => void;
  /** downloads.onChanged 收到结束状态：中断原因（USER_CANCELED 等）没随事件来时再查一次 */
  onEnded: (id: number, state: DownloadEndState, reason?: string) => Promise<void>;
  reconcile: (id: number) => Promise<void>;
  reconcileAll: () => void;
  /** 取消该请求已开始的下载（含开着「另存为」对话框的）；随后的 interrupted 走 settle */
  cancelFor: (requestId: string) => Promise<void>;
  /** 载入 SW 重启前存下的记录。只载入，不结算：结算要等其余状态也载入后由 reconcileAll 触发 */
  load: (entries: Record<string, PendingDownload>) => void;
  snapshot: () => Record<string, PendingDownload>;
  size: () => number;
};

export const createDownloadTracker = (deps: DownloadTrackerDeps): DownloadTracker => {
  const pending = new Map<number, PendingDownload>();

  /**
   * 下载结束（complete / interrupted）：回收 blob，把结果告诉标签页。
   * 幂等：onChanged 事件、登记后的状态查询、SW 重启后的补查可能都会走到这里，只有第一次生效
   */
  const settle = (id: number, state: DownloadEndState, reason?: string) => {
    const download = pending.get(id);
    if (!download) return;
    pending.delete(id);
    deps.forgetFilename(download.blobUrl);
    deps.persist();
    deps.revokeBlob(download.blobUrl);
    // 用户已取消（按钮已回到空闲）：不再通知
    if (deps.isCancelled(download.requestId)) return;
    const { tabId, requestId, mediaId } = download;
    if (state === 'complete') {
      deps.sendToTab(tabId, {
        target: 'content',
        type: 'job:done',
        requestId,
        mediaId,
        params: download.params,
      });
    } else {
      deps.sendToTab(tabId, {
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
  const reconcile = async (id: number) => {
    let items: { state?: string; error?: string }[];
    try {
      items = await deps.search(id);
    } catch {
      return;
    }
    const [item] = items;
    if (!item) settle(id, 'interrupted');
    else if (item.state === 'complete') settle(id, 'complete');
    else if (item.state === 'interrupted') settle(id, 'interrupted', item.error);
  };

  const onEnded = async (id: number, state: DownloadEndState, reason?: string) => {
    if (!pending.has(id)) return;
    if (state === 'complete') {
      settle(id, 'complete');
      return;
    }
    let why = reason;
    if (!why) {
      const [item] = await deps.search(id).catch(() => []);
      why = item?.error;
    }
    settle(id, 'interrupted', why);
  };

  return {
    register: (id, entry) => {
      pending.set(id, entry);
      deps.persist();
    },
    has: (id) => pending.has(id),
    settle,
    onEnded,
    reconcile,
    reconcileAll: () => {
      for (const id of [...pending.keys()]) void reconcile(id);
    },
    cancelFor: async (requestId) => {
      for (const [id, download] of pending) {
        if (download.requestId !== requestId) continue;
        await deps.cancel(id).catch(() => {});
      }
    },
    load: (entries) => {
      for (const [id, download] of Object.entries(entries)) pending.set(Number(id), download);
    },
    snapshot: () => Object.fromEntries(pending),
    size: () => pending.size,
  };
};
