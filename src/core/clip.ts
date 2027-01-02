// 视频截取片段（F-11）的时间计算。纯函数，弹窗、内容脚本、background、流水线共用。

/** 弹窗里的快捷时长（毫秒） */
export const CLIP_LENGTHS_MS = [3000, 5000, 10_000, 15_000, 30_000] as const;
export const DEFAULT_CLIP_MS = 5000;
/** 只有一个视频、且不超过这么长时不弹窗，直接整段转 */
export const WHOLE_VIDEO_MS = 3000;
export const MIN_CLIP_MS = 1000;
/** 一次最多截多长：GIF 体积随时长增长很快（实测 480px、10fps 下 30 秒 4–23MB） */
export const MAX_CLIP_MS = 30_000;
/** 超过这么长就提示文件可能很大 */
export const LARGE_CLIP_MS = 10_000;
/** 弹窗里起止点的精度 */
export const CLIP_STEP_MS = 100;

export type ClipRange = { startMs: number; lengthMs: number };

/**
 * 把想要的起点和时长收进视频范围：太靠后时往前挪，视频不够长就截到结尾。
 * durationMs 未知（视频还没加载）时传 Infinity，只保证起点不为负，结尾由流水线按播放列表截断
 */
export const fitClip = (startMs: number, lengthMs: number, durationMs: number): ClipRange => {
  const length = Math.min(lengthMs, durationMs);
  return {
    startMs: Math.max(0, Math.round(Math.min(startMs, durationMs - length))),
    lengthMs: Math.round(length),
  };
};

const two = (n: number): string => String(n).padStart(2, '0');

const split = (units: number, perSecond: number) => {
  const seconds = Math.floor(units / perSecond);
  const h = Math.floor(seconds / 3600);
  const m = Math.floor(seconds / 60) % 60;
  return { head: h > 0 ? `${h}:${two(m)}` : `${m}`, s: two(seconds % 60), rest: units % perSecond };
};

/** 毫秒 → 「0:12」，一小时以上「1:02:03」。四舍五入，与 X 播放器上显示的时间一致（实测） */
export const formatTime = (ms: number): string => {
  const { head, s } = split(Math.round(ms / 1000), 1);
  return `${head}:${s}`;
};

/** 毫秒 → 「1:51.0」，精确到 0.1 秒 */
export const formatExact = (ms: number): string => {
  const { head, s, rest } = split(Math.round(ms / CLIP_STEP_MS), 1000 / CLIP_STEP_MS);
  return `${head}:${s}.${rest}`;
};

/** 用户输入的时间 → 毫秒（0.1 秒精度）：「1:51.5」「1:02:03」「111.5」，全角冒号也行；看不懂返回 null */
export const parseTime = (text: string): number | null => {
  const m = /^(?:(?:(\d+):)?(\d+):)?(\d+(?:\.\d*)?)$/.exec(text.trim().replaceAll('：', ':'));
  if (!m) return null;
  const seconds = Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3]);
  return Math.round(seconds * (1000 / CLIP_STEP_MS)) * CLIP_STEP_MS;
};
