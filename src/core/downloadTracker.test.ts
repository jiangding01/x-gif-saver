import { describe, expect, it, vi } from 'vitest';
import { createDownloadTracker, type PendingDownload } from './downloadTracker';

const params = { width: 320, height: 240, fps: 15, colors: 256, frameCount: 30, bytes: 1000 };

const entry = (requestId = 'r1', blobUrl = 'blob:a'): PendingDownload => ({
  blobUrl,
  tabId: 7,
  requestId,
  mediaId: 'm1',
  params,
});

type SearchResult = { state?: string; error?: string }[];

const setup = (opts: { search?: SearchResult | Error; cancelled?: string[] } = {}) => {
  const deps = {
    search: vi.fn(async (_id: number): Promise<SearchResult> => {
      if (opts.search instanceof Error) throw opts.search;
      return opts.search ?? [];
    }),
    cancel: vi.fn(async (_id: number) => {}),
    sendToTab: vi.fn(),
    revokeBlob: vi.fn(),
    forgetFilename: vi.fn(),
    isCancelled: vi.fn((requestId: string) => (opts.cancelled ?? []).includes(requestId)),
    persist: vi.fn(),
  };
  return { deps, tracker: createDownloadTracker(deps) };
};

describe('createDownloadTracker', () => {
  it('complete → job:done，回收 blob、清文件名登记、持久化', () => {
    const { deps, tracker } = setup();
    tracker.register(1, entry());
    expect(deps.persist).toHaveBeenCalledTimes(1);
    tracker.settle(1, 'complete');
    expect(tracker.has(1)).toBe(false);
    expect(deps.forgetFilename).toHaveBeenCalledWith('blob:a');
    expect(deps.revokeBlob).toHaveBeenCalledWith('blob:a');
    expect(deps.persist).toHaveBeenCalledTimes(2);
    expect(deps.sendToTab).toHaveBeenCalledWith(7, {
      target: 'content',
      type: 'job:done',
      requestId: 'r1',
      mediaId: 'm1',
      params,
    });
  });

  it('settle 幂等：第二次不再发消息、不重复回收', () => {
    const { deps, tracker } = setup();
    tracker.register(1, entry());
    tracker.settle(1, 'complete');
    tracker.settle(1, 'interrupted', 'FILE_FAILED');
    expect(deps.sendToTab).toHaveBeenCalledTimes(1);
    expect(deps.revokeBlob).toHaveBeenCalledTimes(1);
  });

  it('interrupted：USER_CANCELED 判取消，其他判保存失败并带原因', () => {
    const { deps, tracker } = setup();
    tracker.register(1, entry());
    tracker.register(2, entry('r2', 'blob:b'));
    tracker.settle(1, 'interrupted', 'USER_CANCELED');
    tracker.settle(2, 'interrupted', 'FILE_FAILED');
    expect(deps.sendToTab).toHaveBeenNthCalledWith(1, 7, {
      target: 'content',
      type: 'job:error',
      requestId: 'r1',
      mediaId: 'm1',
      error: { code: 'cancelled' },
    });
    expect(deps.sendToTab).toHaveBeenNthCalledWith(2, 7, {
      target: 'content',
      type: 'job:error',
      requestId: 'r2',
      mediaId: 'm1',
      error: { code: 'saveFailed', detail: 'FILE_FAILED' },
    });
  });

  it('请求已取消：只回收 blob，不通知标签页', () => {
    const { deps, tracker } = setup({ cancelled: ['r1'] });
    tracker.register(1, entry());
    tracker.settle(1, 'interrupted', 'USER_CANCELED');
    expect(deps.revokeBlob).toHaveBeenCalledWith('blob:a');
    expect(deps.sendToTab).not.toHaveBeenCalled();
  });

  it('reconcile：查到 complete 结算为完成', async () => {
    const { deps, tracker } = setup({ search: [{ state: 'complete' }] });
    tracker.register(1, entry());
    await tracker.reconcile(1);
    expect(deps.sendToTab.mock.calls[0]?.[1]).toMatchObject({ type: 'job:done' });
  });

  it('reconcile：查到 interrupted 带上原因', async () => {
    const { deps, tracker } = setup({
      search: [{ state: 'interrupted', error: 'NETWORK_FAILED' }],
    });
    tracker.register(1, entry());
    await tracker.reconcile(1);
    expect(deps.sendToTab.mock.calls[0]?.[1]).toMatchObject({
      type: 'job:error',
      error: { code: 'saveFailed', detail: 'NETWORK_FAILED' },
    });
  });

  it('reconcile：查不到按中断处理；仍在进行中不动；查询失败等事件', async () => {
    const gone = setup({ search: [] });
    gone.tracker.register(1, entry());
    await gone.tracker.reconcile(1);
    expect(gone.deps.sendToTab.mock.calls[0]?.[1]).toMatchObject({
      type: 'job:error',
      error: { code: 'saveFailed' },
    });

    const running = setup({ search: [{ state: 'in_progress' }] });
    running.tracker.register(1, entry());
    await running.tracker.reconcile(1);
    expect(running.tracker.has(1)).toBe(true);

    const failing = setup({ search: new Error('boom') });
    failing.tracker.register(1, entry());
    await failing.tracker.reconcile(1);
    expect(failing.tracker.has(1)).toBe(true);
    expect(failing.deps.sendToTab).not.toHaveBeenCalled();
  });

  it('onEnded：不是自己登记的下载忽略；中断没带原因时再查一次', async () => {
    const { deps, tracker } = setup({ search: [{ state: 'interrupted', error: 'USER_CANCELED' }] });
    await tracker.onEnded(99, 'complete');
    expect(deps.sendToTab).not.toHaveBeenCalled();

    tracker.register(1, entry());
    await tracker.onEnded(1, 'interrupted');
    expect(deps.search).toHaveBeenCalledWith(1);
    expect(deps.sendToTab.mock.calls[0]?.[1]).toMatchObject({ error: { code: 'cancelled' } });
  });

  it('cancelFor 只取消该请求的下载', async () => {
    const { deps, tracker } = setup();
    tracker.register(1, entry('r1'));
    tracker.register(2, entry('r2', 'blob:b'));
    tracker.register(3, entry('r1', 'blob:c'));
    await tracker.cancelFor('r1');
    expect(deps.cancel.mock.calls.map(([id]) => id)).toEqual([1, 3]);
  });

  it('load 只载入不产生副作用，reconcileAll 才逐项结算', async () => {
    const { deps, tracker } = setup({ search: [{ state: 'complete' }] });
    tracker.load({ '5': entry('r1'), '6': entry('r2', 'blob:b') });
    expect(tracker.size()).toBe(2);
    expect(deps.persist).not.toHaveBeenCalled();
    expect(deps.search).not.toHaveBeenCalled();
    expect(deps.isCancelled).not.toHaveBeenCalled();
    expect(Object.keys(tracker.snapshot())).toEqual(['5', '6']);

    tracker.reconcileAll();
    await vi.waitFor(() => expect(deps.sendToTab).toHaveBeenCalledTimes(2));
    expect(tracker.size()).toBe(0);
  });
});
