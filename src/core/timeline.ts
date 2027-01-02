// 截取弹窗（F-11）时间轴的状态与操作。纯函数，全部用毫秒。
// 时间轴一次最多显示 60 秒（窗口），更长的视频移动窗口；片段始终完整落在窗口里。

import { CLIP_STEP_MS, type ClipRange, fitClip, MAX_CLIP_MS, MIN_CLIP_MS } from './clip';

/** 时间轴一次最多显示多长：再长的话拖 1 像素就差零点几秒，拖不准 */
export const TIMELINE_MS = 60_000;
/** 松手后片段离窗口边缘不到这个比例就把窗口居中，才能接着往外拖 */
const EDGE = 0.06;

export type Timeline = {
  /** 视频总长，向下取整到 0.1 秒 */
  totalMs: number;
  startMs: number;
  endMs: number;
  /** 窗口起点 */
  windowMs: number;
};

const clamp = (x: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, x));
const round = (ms: number): number => Math.round(ms / CLIP_STEP_MS) * CLIP_STEP_MS;

export const windowLength = (totalMs: number): number => Math.min(TIMELINE_MS, totalMs);

/** 视频比 1 秒还短时，最短就是整段 */
const minLength = (t: Timeline): number => Math.min(MIN_CLIP_MS, t.totalMs);

const centered = (t: Timeline): Timeline => {
  const w = windowLength(t.totalMs);
  return {
    ...t,
    windowMs: round(clamp((t.startMs + t.endMs) / 2 - w / 2, 0, t.totalMs - w)),
  };
};

/** 选中 [startMs, endMs)（已合法）；窗口装不下时居中 */
export const select = (t: Timeline, startMs: number, endMs: number): Timeline => {
  const next = { ...t, startMs, endMs };
  const inside = startMs >= t.windowMs && endMs <= t.windowMs + windowLength(t.totalMs);
  return inside ? next : centered(next);
};

/** @param durationMs 视频实际时长；@param wanted 想要的片段，收进视频范围 */
export const createTimeline = (durationMs: number, wanted: ClipRange): Timeline => {
  const totalMs = Math.max(
    CLIP_STEP_MS,
    // 先加半毫秒再取整：8.2 秒在浮点数里可能是 8199.999
    Math.floor((durationMs + 0.5) / CLIP_STEP_MS) * CLIP_STEP_MS,
  );
  const { startMs, lengthMs } = fitClip(round(wanted.startMs), round(wanted.lengthMs), totalMs);
  return centered({ totalMs, startMs, endMs: startMs + lengthMs, windowMs: 0 });
};

export const moveStart = (t: Timeline, toMs: number): Timeline => ({
  ...t,
  startMs: round(clamp(toMs, Math.max(t.windowMs, t.endMs - MAX_CLIP_MS), t.endMs - minLength(t))),
});

export const moveEnd = (t: Timeline, toMs: number): Timeline => ({
  ...t,
  endMs: round(
    clamp(
      toMs,
      t.startMs + minLength(t),
      Math.min(t.windowMs + windowLength(t.totalMs), t.startMs + MAX_CLIP_MS),
    ),
  ),
});

/** 整体移动片段，时长不变，不出窗口 */
export const moveClip = (t: Timeline, toMs: number): Timeline => {
  const length = t.endMs - t.startMs;
  const startMs = round(clamp(toMs, t.windowMs, t.windowMs + windowLength(t.totalMs) - length));
  return { ...t, startMs, endMs: startMs + length };
};

/** 移动窗口，片段跟着走 */
export const moveWindow = (t: Timeline, toMs: number): Timeline => {
  const windowMs = round(clamp(toMs, 0, t.totalMs - windowLength(t.totalMs)));
  const by = windowMs - t.windowMs;
  return { ...t, windowMs, startMs: t.startMs + by, endMs: t.endMs + by };
};

/** 选快捷时长：起点不动，太靠近结尾时往前挪 */
export const setLength = (t: Timeline, lengthMs: number): Timeline => {
  const endMs = Math.min(t.totalMs, t.startMs + lengthMs);
  return select(t, Math.max(0, endMs - lengthMs), endMs);
};

/** 拖动松手后：片段贴近窗口边缘时把窗口居中 */
export const settleWindow = (t: Timeline): Timeline => {
  const w = windowLength(t.totalMs);
  const near = Math.min(t.startMs - t.windowMs, t.windowMs + w - t.endMs) < w * EDGE;
  return near ? centered(t) : t;
};

export type ClipError = 'format' | 'over' | 'short' | 'long';
export type Typed =
  | { ok: true; startMs: number; endMs: number }
  | { ok: false; error: ClipError; field: 'start' | 'end' };

/**
 * 手动输入的起止点；没改的那个传 null。只改起点时保持时长不变（到视频结尾为止）
 * @param start @param end 解析后的毫秒，看不懂的传 NaN
 */
export const checkTyped = (t: Timeline, start: number | null, end: number | null): Typed => {
  const fail = (error: ClipError, field: 'start' | 'end'): Typed => ({ ok: false, error, field });
  const startMs = start ?? t.startMs;
  if (Number.isNaN(startMs)) return fail('format', 'start');
  if (startMs >= t.totalMs) return fail('over', 'start');
  const endMs =
    end ?? (start === null ? t.endMs : Math.min(t.totalMs, startMs + t.endMs - t.startMs));
  if (Number.isNaN(endMs)) return fail('format', 'end');
  if (endMs > t.totalMs) return fail('over', 'end');
  const field = end === null ? 'start' : 'end';
  if (endMs - startMs < minLength(t)) return fail('short', field);
  if (endMs - startMs > MAX_CLIP_MS) return fail('long', field);
  return { ok: true, startMs, endMs };
};
