// 视频截取片段（F-11）的时间计算。纯函数，面板、内容脚本、background、流水线共用。

/** 面板上可选的时长（毫秒） */
export const CLIP_LENGTHS_MS = [3000, 5000, 10_000] as const;
export const DEFAULT_CLIP_MS = 5000;
/** 不超过这么长的视频不弹面板，直接整段转 */
export const WHOLE_VIDEO_MS = 3000;
/** 一次最多截多长：GIF 体积随时长增长很快（实测 480px、10fps 下 10 秒 0.5–10MB） */
export const MAX_CLIP_MS = 10_000;
/** 起点每次调整的步长 */
export const CLIP_STEP_MS = 1000;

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

/** 毫秒 → 「0:12」，一小时以上「1:02:03」。四舍五入，与 X 播放器上显示的时间一致（实测） */
export const formatTime = (ms: number): string => {
  const total = Math.round(ms / 1000);
  const two = (n: number) => String(n).padStart(2, '0');
  const h = Math.floor(total / 3600);
  const m = Math.floor(total / 60) % 60;
  return h > 0 ? `${h}:${two(m)}:${two(total % 60)}` : `${m}:${two(total % 60)}`;
};

export const formatRange = ({ startMs, lengthMs }: ClipRange): string =>
  `${formatTime(startMs)} – ${formatTime(startMs + lengthMs)}`;
