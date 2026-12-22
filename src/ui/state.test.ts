import { describe, expect, it } from 'vitest';
import type { JobError } from '../core/errors';
import type { ToContent } from '../core/messages';
import type { FinalParams, GifSource } from '../core/types';
import {
  applyMessage,
  createTask,
  failedSources,
  formatBytes,
  isAwaitingSave,
  isRunning,
  isSettled,
  numberingFor,
  type Task,
  viewOf,
} from './state';

const source = (mediaId: string): GifSource => ({
  mediaId,
  mp4Url: `https://video.twimg.com/tweet_video/${mediaId}.mp4`,
  author: 'alice',
  tweetId: '111',
});
const params = (bytes: number): FinalParams => ({
  width: 480,
  height: 480,
  fps: 20,
  colors: 255,
  frameCount: 179,
  bytes,
});

const R = 'req-1';
const progress = (mediaId: string, ratio: number): ToContent => ({
  target: 'content',
  type: 'job:progress',
  requestId: R,
  mediaId,
  stage: 'encoding',
  ratio,
});
const done = (mediaId: string, bytes = 1_802_000): ToContent => ({
  target: 'content',
  type: 'job:done',
  requestId: R,
  mediaId,
  params: params(bytes),
});
const error = (err: JobError, mediaId?: string): ToContent => ({
  target: 'content',
  type: 'job:error',
  requestId: R,
  error: err,
  ...(mediaId === undefined ? {} : { mediaId }),
});
const apply = (task: Task, ...msgs: ToContent[]) => msgs.reduce(applyMessage, task);

describe('viewOf：单个 GIF', () => {
  const task = createTask(R, [source('A')]);

  it('没有任务 → 空闲；刚点击 → 排队（不等 background 回应）', () => {
    // 单测按英文文案断言（src/testing/i18n.ts）
    expect(viewOf(null)).toMatchObject({
      kind: 'idle',
      label: 'Save as GIF · right-click for presets',
    });
    expect(viewOf(task)).toMatchObject({
      kind: 'queued',
      label: 'Queued · click to cancel',
      status: 'Queued',
    });
  });

  it('进度 → 进度环与百分比；完成 → ✓ 与体积、尺寸、帧率', () => {
    // 编码阶段 42% → 总进度 10% + 42% × 80% ≈ 43.6%（下载占前 10%，降级重编码占最后 10%）
    const view = viewOf(apply(task, progress('A', 0.42)));
    expect(view.kind).toBe('progress');
    expect(view.ratio).toBeCloseTo(0.436);
    expect(view.label).toBe('Converting 43% · click to cancel');
    // 提示条用不带操作提示的 status；aria-label 不带百分比
    expect(view.status).toBe('Converting 43%');
    expect(view.aria).toBe('Converting · click to cancel');
    expect(viewOf(apply(task, progress('A', 0.5), done('A')))).toMatchObject({
      kind: 'done',
      label: 'Saved 1.7MB · 480×480 · 20fps',
    });
  });

  it('失败 → 显示原因并提示重试；完成后迟到的进度不会改回转换中', () => {
    // 错误码在收到时翻译，技术细节原样跟在后面
    expect(
      viewOf(apply(task, error({ code: 'fetchFailed', detail: 'HTTP 404' }, 'A'))),
    ).toMatchObject({
      kind: 'error',
      label: "Failed: Couldn't download the GIF video (HTTP 404) · click to retry",
      status: "Failed: Couldn't download the GIF video (HTTP 404)",
    });
    expect(viewOf(apply(task, done('A'), progress('A', 0.3))).kind).toBe('done');
  });

  it('其他请求的消息不影响本任务', () => {
    const other: ToContent = { ...done('A'), requestId: 'req-2' } as ToContent;
    expect(viewOf(apply(task, other)).kind).toBe('queued');
  });
});

describe('viewOf：同一推文多个 GIF', () => {
  const task = createTask(R, [source('A'), source('B')]);

  it('进度取平均（已完成的按 100% 计）', () => {
    // A 完成按 1 计；B 编码 50% → 0.1 + 0.5 × 0.8 = 0.5，平均 0.75
    const view = viewOf(apply(task, done('A', 500_000), progress('B', 0.5)));
    expect(view.kind).toBe('progress');
    expect(view.ratio).toBeCloseTo(0.75);
  });

  it('全部完成才显示 ✓，提示合计体积', () => {
    expect(viewOf(apply(task, done('A', 500_000))).kind).toBe('progress');
    expect(viewOf(apply(task, done('A', 500_000), done('B', 700_000)))).toMatchObject({
      kind: 'done',
      label: 'Saved 2 GIFs · 1.1MB total',
    });
  });

  it('一个失败、其余结束后显示失败；重试只重跑失败项', () => {
    const halfFailed = apply(task, error({ code: 'timeout' }, 'B'));
    // 另一个还在排队：失败的按已结束计入，整体显示 50% 进度，等全部结束再显示失败
    expect(viewOf(halfFailed)).toMatchObject({ kind: 'progress', ratio: 0.5 });
    const settled = apply(halfFailed, done('A'));
    expect(isSettled(settled)).toBe(true);
    expect(viewOf(settled)).toMatchObject({
      kind: 'error',
      label: '1 of 2 GIFs failed: Conversion timed out · click to retry',
    });
    expect(failedSources(settled).map((s) => s.mediaId)).toEqual(['B']);
  });

  it('不带 mediaId 的错误让整个请求失败（例如 background 启动失败）', () => {
    const failed = apply(task, done('A'), error({ code: 'startFailed', detail: 'boom' }));
    expect(failedSources(failed).map((s) => s.mediaId)).toEqual(['B']);
    expect(viewOf(failed).label).toContain("Couldn't start the conversion (boom)");
  });
});

describe('右键菜单选的预设', () => {
  const picked = { id: 'sticker', name: 'Sticker' };

  it('完成提示带上预设名；默认预设不带', () => {
    const task = createTask(R, [source('A')], picked);
    expect(viewOf(apply(task, done('A')))).toMatchObject({
      label: 'Saved (Sticker) 1.7MB · 480×480 · 20fps',
    });
    const two = createTask(R, [source('A'), source('B')], picked);
    expect(viewOf(apply(two, done('A'), done('B'))).label).toBe(
      'Saved (Sticker) 2 GIFs · 3.4MB total',
    );
    expect(createTask(R, [source('A')])).not.toHaveProperty('picked');
  });

  it('任务记住预设，失败重试可以沿用', () => {
    const task = apply(createTask(R, [source('A')], picked), error({ code: 'fetchFailed' }, 'A'));
    expect(task.picked).toEqual(picked);
    expect(failedSources(task).map((s) => s.mediaId)).toEqual(['A']);
  });

  it('选的是体积上限：失败后仍记着，完成提示不带预设名', () => {
    const size = { targetBytes: 512 * 1024 };
    const failed = apply(createTask(R, [source('A')], size), error({ code: 'fetchFailed' }, 'A'));
    expect(failed.picked).toEqual(size);
    expect(viewOf(apply(createTask(R, [source('A')], size), done('A'))).label).toBe(
      'Saved 1.7MB · 480×480 · 20fps',
    );
  });
});

describe('目标体积（M2-4）', () => {
  const withTarget = (bytes: number, colors: number, target: FinalParams['target']): ToContent => ({
    target: 'content',
    type: 'job:done',
    requestId: R,
    mediaId: 'A',
    params: { ...params(bytes), width: 240, height: 240, fps: 10, colors, target },
  });
  const MB = 1024 * 1024;

  it('降级重编码时提示压缩中', () => {
    const task = apply(createTask(R, [source('A')]), {
      target: 'content',
      type: 'job:progress',
      requestId: R,
      mediaId: 'A',
      stage: 'shrinking',
      ratio: 0.5,
    });
    expect(viewOf(task).label).toBe('Over the size limit, compressing 95% · click to cancel');
  });

  it('首次就达标：提示不变', () => {
    const task = apply(
      createTask(R, [source('A')]),
      withTarget(900_000, 127, { limit: MB, met: true, degraded: false }),
    );
    expect(viewOf(task).label).toBe('Saved 879KB · 240×240 · 10fps');
  });

  it('降级后达标：带上最终颜色数并说明降低了画质', () => {
    const task = apply(
      createTask(R, [source('A')], { id: 'sticker', name: 'Sticker' }),
      withTarget(900_000, 63, { limit: MB, met: true, degraded: true }),
    );
    expect(viewOf(task).label).toBe(
      'Saved (Sticker) 879KB · 240×240 · 10fps · 63 colors (quality lowered to stay under 1MB)',
    );
  });

  it('多个 GIF 都压到上限以内：总体积可能大于上限，写明上限是对每个 GIF 的', () => {
    const target = { limit: MB, met: true, degraded: true };
    const one = withTarget(0.9 * MB, 127, target) as Extract<ToContent, { type: 'job:done' }>;
    const task = apply(createTask(R, [source('A'), source('B')]), one, { ...one, mediaId: 'B' });
    expect(viewOf(task).label).toBe(
      'Saved 2 GIFs · 1.8MB total (quality lowered to keep each under 1MB)',
    );
  });

  it('上限按设置页的 MB 显示，不换算成 KB', () => {
    const task = apply(
      createTask(R, [source('A')]),
      withTarget(121 * 1024, 63, { limit: 0.1 * MB, met: false, degraded: true }),
    );
    expect(viewOf(task).label).toBe(
      "Saved 121KB · 240×240 · 10fps · 63 colors (couldn't get under 0.1MB)",
    );
  });

  it('压不下来：明确提示未能压到上限以内', () => {
    const task = apply(
      createTask(R, [source('A')]),
      withTarget(1.4 * MB, 63, { limit: MB, met: false, degraded: true }),
    );
    expect(viewOf(task)).toMatchObject({
      kind: 'done',
      label: "Saved 1.4MB · 240×240 · 10fps · 63 colors (couldn't get under 1MB)",
    });
  });
});

describe('isRunning：看门狗只盯已开始转换的任务', () => {
  it('排队中不算，收到进度后才算，结束后不算', () => {
    const task = createTask(R, [source('A')]);
    expect(isRunning(task)).toBe(false);
    expect(isRunning(apply(task, progress('A', 0)))).toBe(true);
    expect(isRunning(apply(task, progress('A', 0.5), done('A')))).toBe(false);
  });

  it('多 GIF：一个已完成、另一个仍排队也算（按钮显示进度环，丢消息同样会卡住）', () => {
    const task = createTask(R, [source('A'), source('B')]);
    expect(isRunning(apply(task, done('A')))).toBe(true);
  });
});

describe('保存中（Q1-3）：转换完、等下载落盘', () => {
  const saving = (mediaId: string): ToContent => ({
    target: 'content',
    type: 'job:progress',
    requestId: R,
    mediaId,
    stage: 'saving',
    ratio: 1,
  });

  it('单个 GIF：显示「保存中」，不带百分比，aria 同样用它；落盘后才完成', () => {
    const task = apply(createTask(R, [source('A')]), progress('A', 0.9), saving('A'));
    expect(viewOf(task)).toMatchObject({
      kind: 'progress',
      ratio: 1,
      status: 'Saving',
      label: 'Saving · click to cancel',
      aria: 'Saving · click to cancel',
    });
    expect(isSettled(task)).toBe(false);
    expect(viewOf(apply(task, done('A'))).kind).toBe('done');
  });

  it('另存为对话框里点取消 → 失败，原因是已取消', () => {
    const task = apply(
      createTask(R, [source('A')]),
      saving('A'),
      error({ code: 'cancelled' }, 'A'),
    );
    expect(viewOf(task)).toMatchObject({ kind: 'error', status: 'Failed: Cancelled' });
  });

  it('多 GIF：未结束的都在保存才显示「保存中」；还有排队或转换中的仍显示转换百分比', () => {
    const task = createTask(R, [source('A'), source('B')]);
    // B 还在排队：不显示「保存中」，免得 B 开始转换后又跳回「转换中」
    expect(viewOf(apply(task, saving('A'))).status).toBe('Converting 50%');
    expect(viewOf(apply(task, saving('A'), progress('B', 0.5))).status).toBe('Converting 75%');
    expect(viewOf(apply(task, saving('A'), saving('B')))).toMatchObject({
      status: 'Saving',
      label: 'Saving · click to cancel',
      aria: 'Saving · click to cancel',
    });
    expect(viewOf(apply(task, done('A'), saving('B'))).status).toBe('Saving');
    // 一个失败、另一个在保存：仍是保存中（失败的等全部结束后再显示）
    expect(viewOf(apply(task, error({ code: 'timeout' }, 'A'), saving('B'))).status).toBe('Saving');
  });

  it('isAwaitingSave：未结束的 GIF 全在保存中才算；isRunning 仍算运行中', () => {
    const task = createTask(R, [source('A'), source('B')]);
    expect(isAwaitingSave(task)).toBe(false);
    expect(isAwaitingSave(apply(task, saving('A')))).toBe(false);
    expect(isAwaitingSave(apply(task, saving('A'), progress('B', 0.5)))).toBe(false);
    const awaiting = apply(task, done('A'), saving('B'));
    expect(isAwaitingSave(awaiting)).toBe(true);
    expect(isRunning(awaiting)).toBe(true);
    expect(isAwaitingSave(apply(awaiting, done('B')))).toBe(false);
  });
});

describe('文件名序号（Q1-2）', () => {
  it('不传 numbering：按 sources 顺序 1..n', () => {
    const task = createTask(R, [source('A'), source('B'), source('C')]);
    expect(task.numbering).toEqual({ total: 3, indexOf: { A: 1, B: 2, C: 3 } });
    expect(numberingFor(task, task.sources)).toEqual({ total: 3, indexes: [1, 2, 3] });
  });

  it('失败重试只带失败项：序号沿用原来的，连续重试也不变', () => {
    const task = createTask(R, [source('A'), source('B'), source('C')]);
    const settled = apply(task, done('A'), error({ code: 'timeout' }, 'B'), done('C'));
    const failed = failedSources(settled);
    const numbering = numberingFor(settled, failed);
    expect(numbering).toEqual({ total: 3, indexes: [2] });
    const retry = createTask('req-2', failed, undefined, numbering);
    expect(numberingFor(retry, retry.sources)).toEqual({ total: 3, indexes: [2] });
  });

  it('右键只存其中一个：用传入的序号；不合法时退回按顺序', () => {
    const one = createTask(R, [source('B')], undefined, { total: 3, indexes: [2] });
    expect(numberingFor(one, one.sources)).toEqual({ total: 3, indexes: [2] });
    const bad = createTask(R, [source('B')], undefined, { total: 3, indexes: [7] });
    expect(numberingFor(bad, bad.sources)).toEqual({ total: 1, indexes: [1] });
  });

  it('不属于本任务的 GIF 给 0（background 判为不合法，退回按顺序）', () => {
    const task = createTask(R, [source('A')]);
    expect(numberingFor(task, [source('Z')])).toEqual({ total: 1, indexes: [0] });
  });
});

describe('进度跨阶段单调', () => {
  const stage = (
    s: 'fetching' | 'decoding' | 'encoding' | 'shrinking',
    ratio: number,
  ): ToContent => ({
    target: 'content',
    type: 'job:progress',
    requestId: R,
    mediaId: 'A',
    stage: s,
    ratio,
  });

  it('下载 100% 之后进入解码、编码、降级重编码，总进度不回退', () => {
    const task = createTask(R, [source('A')]);
    const ratios = [
      stage('fetching', 0),
      stage('fetching', 1),
      stage('decoding', 0),
      stage('encoding', 0),
      stage('encoding', 0.5),
      stage('encoding', 1),
      stage('shrinking', 0),
      stage('shrinking', 0.5),
      stage('shrinking', 1),
    ].reduce<number[]>((acc, _msg, i, all) => {
      const t = apply(task, ...all.slice(0, i + 1));
      acc.push(viewOf(t).ratio);
      return acc;
    }, []);
    expect(ratios.every((r, i) => i === 0 || r >= (ratios[i - 1] as number))).toBe(true);
    expect(ratios.at(-1)).toBe(1);
  });

  it('请求级错误之后迟到的进度不会把失败改回转换中', () => {
    const task = createTask(R, [source('A')]);
    expect(viewOf(apply(task, error({ code: 'startFailed' }), progress('A', 0.5))).kind).toBe(
      'error',
    );
  });
});

describe('formatBytes', () => {
  it('小于 1MB 用 KB，否则 MB 保留一位小数', () => {
    expect(formatBytes(118_394)).toBe('116KB');
    expect(formatBytes(1_719_233)).toBe('1.6MB');
    expect(formatBytes(15_672_643)).toBe('14.9MB');
    expect(formatBytes(10)).toBe('1KB');
  });
});
