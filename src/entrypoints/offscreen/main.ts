// offscreen 文档：扩展自己的 origin，不受 x.com CSP 限制，负责持有 Worker、排队执行任务、生成 blob URL。
// offscreen 只能使用 runtime 消息 API，下载交给 background 的 chrome.downloads。
//
// 生命周期（Q2-1）：background 按需创建；这里空闲（没有排队、运行中的任务，也没有未回收的 blob）满
// OFFSCREEN_IDLE_MS 就发 offscreen:idle，由 background 判断并关闭。不自己 window.close()：
// 会与 background「先确认存在、再发送」产生竞态。

import { browser } from '#imports';
import { createIdleTimer } from '../../core/idle';
import { isToOffscreen, type ToBackground } from '../../core/messages';
import type { Job } from '../../core/types';
import type { WorkerIn, WorkerOut } from '../../pipeline/worker';

const OFFSCREEN_IDLE_MS = 60_000;

const queue: Job[] = [];
let running: string | null = null;
/** 已交给 background 下载、还没收到 blob:revoke 的 blob URL；关闭文档会让它们失效 */
const blobs = new Set<string>();

const toBackground = (msg: ToBackground) => browser.runtime.sendMessage(msg);

const idle = createIdleTimer({
  delayMs: OFFSCREEN_IDLE_MS,
  isIdle: () => queue.length === 0 && running === null && blobs.size === 0,
  onIdle: () => {
    void toBackground({ target: 'background', type: 'offscreen:idle' }).catch(() => {});
  },
  setTimer: (fn, ms) => window.setTimeout(fn, ms),
  clearTimer: (handle) => window.clearTimeout(handle),
});

const pump = () => {
  if (running) return;
  const next = queue.shift();
  if (!next) return;
  running = next.id;
  toWorker({ type: 'run', job: next });
};

const onWorkerMessage = (event: MessageEvent<WorkerOut>) => {
  const msg = event.data;
  if (msg.type === 'progress') {
    void toBackground({
      target: 'background',
      type: 'job:progress',
      jobId: msg.jobId,
      stage: msg.stage,
      ratio: msg.ratio,
    });
    return;
  }
  if (msg.type === 'done') {
    const blobUrl = URL.createObjectURL(new Blob([msg.bytes as BlobPart], { type: 'image/gif' }));
    blobs.add(blobUrl);
    void toBackground({
      target: 'background',
      type: 'job:done',
      jobId: msg.jobId,
      blobUrl,
      params: msg.params,
    });
  } else {
    void toBackground({
      target: 'background',
      type: 'job:error',
      jobId: msg.jobId,
      error: msg.error,
    });
  }
  running = null;
  pump();
  idle.touch();
};

// Worker 崩溃（未捕获异常、内存不足、脚本加载失败）时不会再发消息：
// 把当前任务判失败、换一个新 Worker，否则 running 永远不清空，后续任务全部卡住。
const createWorker = (): Worker => {
  const w = new Worker(new URL('../../pipeline/worker.ts', import.meta.url), { type: 'module' });
  w.addEventListener('message', onWorkerMessage);
  w.addEventListener('error', (event) => {
    event.preventDefault();
    w.terminate();
    worker = createWorker();
    if (running) {
      const jobId = running;
      running = null;
      void toBackground({
        target: 'background',
        type: 'job:error',
        jobId,
        error: { code: 'workerCrashed', ...(event.message ? { detail: event.message } : {}) },
      });
    }
    pump();
    idle.touch();
  });
  return w;
};

let worker = createWorker();
const toWorker = (msg: WorkerIn) => worker.postMessage(msg);

browser.runtime.onMessage.addListener((msg: unknown) => {
  if (!isToOffscreen(msg)) return;
  switch (msg.type) {
    case 'job:run':
      queue.push(msg.job);
      pump();
      break;
    case 'job:cancel': {
      const i = queue.findIndex((j) => j.id === msg.jobId);
      if (i >= 0) {
        queue.splice(i, 1);
        void toBackground({
          target: 'background',
          type: 'job:error',
          jobId: msg.jobId,
          error: { code: 'cancelled' },
        });
      } else if (running === msg.jobId) {
        toWorker({ type: 'cancel', jobId: msg.jobId });
      }
      break;
    }
    case 'blob:revoke':
      URL.revokeObjectURL(msg.blobUrl);
      blobs.delete(msg.blobUrl);
      break;
  }
  idle.touch();
});

// 文档刚建好、还没收到任务时也要计时：创建后若 job:run 丢了，不能一直开着
idle.touch();
