// 按钮状态（ROADMAP M1-5）：一次点击 = 一个任务，可能包含同一推文的多个 GIF。
// 纯函数：消息 → 任务状态 → 按钮视图，content script 只负责路由与定时器，便于单测。

import { i18n } from '#i18n';
import { ordinalOf } from '../core/filename';
import type { Numbering, ToContent } from '../core/messages';
import { toMB } from '../core/presets';
import type { FinalParams, JobSource, JobStage } from '../core/types';
import { describeError } from './errorText';

export type JobPhase = 'queued' | 'running' | 'done' | 'error';

export type JobState = {
  phase: JobPhase;
  /** 0–1，queued 为 0，done 为 1 */
  ratio: number;
  /** 最近一次进度所在阶段：降级重编码（shrinking）时提示文案不同 */
  stage?: JobStage;
  /** 失败原因，收到消息时已翻译成当前语言 */
  message?: string;
  params?: FinalParams;
};

/**
 * 右键菜单里选的，只用于这一次：要么是非默认预设（name 是选中时的显示名，内置预设已翻译），
 * 要么是体积上限（字节，其余参数用默认预设，F-3）。未设置表示用默认预设
 */
export type Picked = { id: string; name: string } | { targetBytes: number };

export type Task = {
  requestId: string;
  sources: JobSource[];
  /** 本次在菜单里选的预设或体积上限：选了预设时完成提示带上它的名字，失败重试沿用 */
  picked?: Picked;
  /** mediaId → 状态 */
  jobs: Map<string, JobState>;
  /** 各 GIF 在推文里的序号（文件名 _N 后缀）：失败重试只带失败项时沿用，不重新从 1 编号 */
  numbering: { total: number; indexOf: Record<string, number> };
};

export type ButtonKind = 'idle' | 'queued' | 'progress' | 'done' | 'error';

export type ButtonView = {
  kind: ButtonKind;
  /** progress 时的 0–1 */
  ratio: number;
  /** 按钮的悬停提示：状态 + 可执行的操作（点击取消 / 重试） */
  label: string;
  /** 只有状态、不带操作提示，给没有按钮时的底部提示条用 */
  status: string;
  /** aria-label：转换中不带百分比，免得读屏每 1% 朗读一次 */
  aria: string;
};

const makeView = (
  kind: ButtonKind,
  ratio: number,
  status: string,
  label = status,
  aria = label,
) => ({
  kind,
  ratio,
  status,
  label,
  aria,
});

/** @param isVideo 普通视频的按钮：点击是截取片段，也没有右键预设 */
export const idleView = (isVideo = false): ButtonView =>
  makeView('idle', 0, isVideo ? i18n.t('clip.title') : i18n.t('button.idle'));

/** 下载阶段在总进度里占的比例；解码与编码由编码器统一上报（两遍遍历，0–1 单调） */
const FETCH_SHARE = 0.1;
/** 第一次编码结束时的总进度；超出目标体积时的降级重编码占最后这一段（M2-4） */
const ENCODE_END = 0.9;

/** 各阶段的进度映射到同一条 0–1 总进度上，保证单调不回退（下载报 1 后解码不会从 0 重新开始） */
export const overallRatio = (stage: JobStage, ratio: number): number => {
  const r = Math.min(1, Math.max(0, ratio));
  switch (stage) {
    case 'queued':
      return 0;
    case 'fetching':
      return r * FETCH_SHARE;
    case 'decoding':
      return FETCH_SHARE;
    case 'shrinking':
      return ENCODE_END + r * (1 - ENCODE_END);
    case 'saving':
      return 1;
    default:
      return FETCH_SHARE + r * (ENCODE_END - FETCH_SHARE);
  }
};

/**
 * @param numbering sources 在推文里的序号；不传（或不合法）时按 sources 的顺序编号 1..n
 */
export const createTask = (
  requestId: string,
  sources: JobSource[],
  picked?: Picked,
  numbering?: Numbering,
): Task => {
  const indexOf: Record<string, number> = {};
  let total = sources.length;
  for (const [i, s] of sources.entries()) {
    const ordinal = ordinalOf(numbering, i, sources.length);
    indexOf[s.mediaId] = ordinal.index;
    total = ordinal.total;
  }
  return {
    requestId,
    sources,
    ...(picked ? { picked } : {}),
    jobs: new Map(sources.map((s) => [s.mediaId, { phase: 'queued', ratio: 0 }])),
    numbering: { total, indexOf },
  };
};

/** 按任务记下的序号，给其中一组 GIF（例如失败项）生成 job:start 消息里的 numbering */
export const numberingFor = (task: Task, sources: JobSource[]): Numbering => ({
  total: task.numbering.total,
  // 不属于本任务的 GIF 给 0：background 判为不合法，退回按顺序编号
  indexes: sources.map((s) => task.numbering.indexOf[s.mediaId] ?? 0),
});

/** 应用一条 background 回传的消息；不属于本任务的消息原样返回 */
export const applyMessage = (task: Task, msg: ToContent): Task => {
  if (msg.requestId !== task.requestId) return task;
  const jobs = new Map(task.jobs);
  const set = (mediaId: string, next: (prev: JobState) => JobState) => {
    const prev = jobs.get(mediaId);
    // 已结束的 GIF 不再被后来的消息改写（例如完成后迟到的进度）
    if (!prev || prev.phase === 'done' || prev.phase === 'error') return;
    jobs.set(mediaId, next(prev));
  };
  switch (msg.type) {
    case 'job:queued':
      break;
    case 'job:progress':
      set(msg.mediaId, (prev) => ({
        phase: 'running',
        stage: msg.stage,
        // 只进不退：防止消息乱序或阶段切换时进度环往回跳
        ratio: Math.max(prev.ratio, overallRatio(msg.stage, msg.ratio)),
      }));
      break;
    case 'job:done':
      set(msg.mediaId, () => ({ phase: 'done', ratio: 1, params: msg.params }));
      break;
    case 'job:error': {
      const message = describeError(msg.error);
      if (msg.mediaId !== undefined) {
        set(msg.mediaId, (prev) => ({ ...prev, phase: 'error', message }));
      } else {
        for (const id of jobs.keys()) {
          set(id, (prev) => ({ ...prev, phase: 'error', message }));
        }
      }
      break;
    }
  }
  return { ...task, jobs };
};

/** 所有 GIF 都已结束（完成或失败） */
export const isSettled = (task: Task): boolean =>
  [...task.jobs.values()].every((j) => j.phase === 'done' || j.phase === 'error');

/**
 * 任务已开始且未结束（看门狗只盯这种任务：全部排队中时收不到消息是正常的）。
 * 多 GIF 时一个已完成、另一个还在排队也算——此时按钮显示进度环，丢了消息同样会卡住
 */
export const isRunning = (task: Task): boolean =>
  !isSettled(task) && [...task.jobs.values()].some((j) => j.phase !== 'queued');

/**
 * 未结束的 GIF 都已转换完、在等下载落盘（「另存为」对话框可能开很久）。
 * 看门狗对这种任务放宽超时，见 x.content.ts 的 SAVE_TIMEOUT_MS
 */
export const isAwaitingSave = (task: Task): boolean =>
  !isSettled(task) &&
  [...task.jobs.values()]
    .filter((j) => j.phase !== 'done' && j.phase !== 'error')
    .every((j) => j.phase === 'running' && j.stage === 'saving');

/** 重试时只重跑失败的 GIF */
export const failedSources = (task: Task): JobSource[] =>
  task.sources.filter((s) => task.jobs.get(s.mediaId)?.phase === 'error');

export const formatBytes = (bytes: number): string =>
  bytes < 1024 * 1024
    ? `${Math.max(1, Math.round(bytes / 1024))}KB`
    : `${(bytes / 1024 / 1024).toFixed(1).replace(/\.0$/, '')}MB`;

/** 在 detail 后面加上目标体积的说明：没压下来要明确告诉用户；降级过要说明画质降低了 */
const withTargetNote = (detail: string, params: FinalParams[]): string => {
  const targets = params.map((p) => p.target).filter((t) => t !== undefined);
  const [first] = targets;
  if (!first) return detail;
  // 按设置页填写的单位显示（0.1MB 不写成 102KB）
  const limit = `${toMB(first.limit)}MB`;
  const missed = targets.filter((t) => !t.met).length;
  if (missed > 0) {
    return params.length > 1
      ? i18n.t('button.missedSome', [detail, String(missed), limit])
      : i18n.t('button.missed', [detail, limit]);
  }
  if (!targets.some((t) => t.degraded)) return detail;
  // 多个 GIF 时 detail 里是总体积，可能大于上限：写明上限是对每个 GIF 的
  return params.length > 1
    ? i18n.t('button.degradedEach', [detail, limit])
    : i18n.t('button.degraded', [detail, limit]);
};

const doneLabel = (jobs: JobState[], picked?: Picked): string => {
  const params = jobs.map((j) => j.params).filter((p): p is FinalParams => p !== undefined);
  const total = formatBytes(params.reduce((sum, p) => sum + p.bytes, 0));
  const [only] = params;
  let detail: string;
  if (params.length === 1 && only) {
    // 降级过或没压下来时带上颜色数：最终参数与预设不同
    const colors =
      only.target && (only.target.degraded || !only.target.met)
        ? ` · ${i18n.t('preset.colors', [String(only.colors)])}`
        : '';
    detail = `${total} · ${only.width}×${only.height} · ${only.fps}fps${colors}`;
  } else {
    detail = i18n.t('button.multiple', [String(jobs.length), total]);
  }
  detail = withTargetNote(detail, params);
  return picked && 'name' in picked
    ? i18n.t('button.savedWithPreset', [picked.name, detail])
    : i18n.t('button.saved', [detail]);
};

export const viewOf = (task: Task | null, isVideo = false): ButtonView => {
  if (!task) return idleView(isVideo);
  const jobs = [...task.jobs.values()];
  if (jobs.every((j) => j.phase === 'done'))
    return makeView('done', 1, doneLabel(jobs, task.picked));
  if (isSettled(task)) {
    const failed = jobs.filter((j) => j.phase === 'error');
    const reason = failed[0]?.message ?? i18n.t('error.unknown');
    const status =
      jobs.length > 1
        ? i18n.t('button.failedSome', [String(failed.length), String(jobs.length), reason])
        : i18n.t('button.failed', [reason]);
    return makeView('error', 0, status, i18n.t('button.clickToRetry', [status]));
  }
  if (jobs.every((j) => j.phase === 'queued')) {
    const status = i18n.t('button.queued');
    return makeView('queued', 0, status, i18n.t('button.clickToCancel', [status]));
  }
  // 已结束的（完成或失败）都按 1 计入平均进度
  const ratio =
    jobs.reduce((sum, j) => sum + (j.phase === 'done' || j.phase === 'error' ? 1 : j.ratio), 0) /
    jobs.length;
  // 未结束的 GIF 都转换完、在等下载落盘（可能开着「另存为」对话框）：不显示百分比，此时点击会取消下载。
  // 多 GIF 时只要还有一个在排队或转换，就仍显示转换进度，免得在「保存中」和「转换中」之间来回跳
  if (isAwaitingSave(task)) {
    const status = i18n.t('button.saving');
    const label = i18n.t('button.clickToCancel', [status]);
    return makeView('progress', ratio, status, label, label);
  }
  const shrinking = jobs.some((j) => j.phase === 'running' && j.stage === 'shrinking');
  const percent = String(Math.floor(ratio * 100));
  const status = shrinking
    ? i18n.t('button.shrinking', [percent])
    : i18n.t('button.converting', [percent]);
  return makeView(
    'progress',
    ratio,
    status,
    i18n.t('button.clickToCancel', [status]),
    i18n.t('button.clickToCancel', [i18n.t('button.busy')]),
  );
};
