// 目标体积降级（ROADMAP M2-4 / Q3-2，TECH-DESIGN §5.1）：转出来的 GIF 超过预设的 targetBytes 时，
// 按体积模型估算下一遍的参数重新编码，每遍用实测体积修正，含首遍最多 MAX_PASSES 遍。
// 这里只算参数、挑结果，纯函数，便于单测；「与已试过的参数效果相同就停」由 run.ts 按实际尺寸与帧数判断。

import type { Preset } from '../core/types';

export type EncodeParams = Pick<Preset, 'maxSide' | 'fpsCap' | 'colors'>;

/** 编码过的一遍：所用参数、实际最长边、帧数与体积 */
export type Attempt = { params: EncodeParams; side: number; frames: number; bytes: number };

/** 降级后最长边不低于这个值（与设置页最长边下限一致） */
export const MIN_SIDE = 64;
/** 含首遍最多编码几遍 */
export const MAX_PASSES = 4;

/**
 * 体积模型：体积 ≈ k × 最长边^SIDE_EXPONENT × 帧数^FRAME_EXPONENT × COLOR_FACTOR[颜色数]，k 由最近一遍实测反推。
 * 标定（Q3-2，Q3-4 之后的编码器，3 个样本 s65 / s179 / cut2）：
 *   颜色：300px、10fps 下 128 色 ÷ 256 色 = 0.93 / 0.83 / 0.81，64 色 ÷ 256 色 = 0.82 / 0.65 / 0.69
 *   边长：128 色、10fps 下 200px ÷ 300px = 0.50 / 0.52 / 0.53，120px ÷ 300px = 0.21 / 0.22 / 0.24，指数约 1.56~1.70
 *   帧数：300px、256 色下 10fps ÷ 原帧率（帧数 0.66 / 0.50 / 0.67）= 0.79 / 0.65 / 0.79，指数约 0.6：
 *   帧间隔变大后每帧与上一帧差别更大，体积不随帧数等比下降
 */
const SIDE_EXPONENT = 1.7;
const FRAME_EXPONENT = 0.6;
const COLOR_FACTOR: Record<Preset['colors'], number> = { 256: 1, 128: 0.86, 64: 0.72 };

/** 估算时瞄准上限的这个比例，留出模型误差 */
const AIM = 0.9;
/** 达标但小于上限的这个比例时，还有遍数就往回放大，避免白白损失画质 */
const TOO_SMALL = 0.6;

const weight = (side: number, frames: number, colors: Preset['colors']): number =>
  side ** SIDE_EXPONENT * frames ** FRAME_EXPONENT * COLOR_FACTOR[colors];

/** 按模型算体积为 target 时的最长边（向下取整） */
const sideFor = (k: number, target: number, frames: number, colors: Preset['colors']): number =>
  Math.floor(
    (target / (k * frames ** FRAME_EXPONENT * COLOR_FACTOR[colors])) ** (1 / SIDE_EXPONENT),
  );

export type ShrinkInput = {
  /** 首遍参数（来自预设） */
  start: EncodeParams;
  limit: number;
  /** 已编码的各遍，按顺序，至少有首遍 */
  history: readonly Attempt[];
  /** 某个帧率上限下的帧数（planFrames 精确算出） */
  frameCount: (fpsCap: number | null) => number;
};

/**
 * 下一遍的参数；不需要或不能再编码时返回 null。
 * - 降级时颜色降到 min(当前, 128)、帧率上限降到 min(当前, 10)，再按模型算出体积为「上限 × 0.9」的最长边；
 *   低于 64px 时颜色降到 64 再算，仍不够就取 64px
 * - 结果仍超出：用这一遍的实测体积重新估算，继续缩
 * - 结果小于上限的 0.6 倍：往回放大，只调边长；上界为首遍边长，以及同颜色同帧率下已超限的最小边长 − 1
 * - 结果在 0.6~1.0 倍之间、遍数用完、或放大没有空间时停
 */
export const planShrink = ({
  start,
  limit,
  history,
  frameCount,
}: ShrinkInput): EncodeParams | null => {
  const [first] = history;
  const last = history.at(-1);
  if (!first || !last || history.length >= MAX_PASSES) return null;
  const over = last.bytes > limit;
  if (!over && (history.length === 1 || last.bytes >= limit * TOO_SMALL)) return null;

  const fpsCap = start.fpsCap === null ? 10 : Math.min(start.fpsCap, 10);
  // 首次降级定下颜色数；之后沿用上一遍（碰到边长下限时可能已降到 64 色）
  const baseColors: Preset['colors'] =
    history.length > 1 ? last.params.colors : start.colors === 256 ? 128 : start.colors;
  const frames = frameCount(fpsCap);
  const k = last.bytes / weight(last.side, last.frames, last.params.colors);

  const upperFor = (colors: Preset['colors']) =>
    Math.min(
      first.side,
      ...history
        .filter((a) => a.bytes > limit && a.params.colors === colors && a.params.fpsCap === fpsCap)
        .map((a) => a.side - 1),
    );

  if (!over) {
    // 往回放大：只调边长，颜色与帧率沿用上一遍
    const side = Math.min(sideFor(k, limit * AIM, frames, baseColors), upperFor(baseColors));
    return side > last.side ? { maxSide: side, fpsCap, colors: baseColors } : null;
  }

  let colors = baseColors;
  let side = Math.min(sideFor(k, limit * AIM, frames, colors), upperFor(colors));
  if (side < MIN_SIDE && colors !== 64) {
    colors = 64;
    side = Math.min(sideFor(k, limit * AIM, frames, colors), upperFor(colors));
  }
  return { maxSide: Math.max(MIN_SIDE, side), fpsCap, colors };
};

/** 挑要保存的一遍：不超过上限的里面最大的（画质最好）；都超出时取最小的 */
export const pickBest = (sizes: readonly number[], limit: number): number => {
  let best = -1;
  for (const [i, size] of sizes.entries()) {
    const cur = sizes[best];
    if (cur === undefined) {
      best = i;
    } else if (size <= limit ? cur > limit || size > cur : cur > limit && size < cur) {
      best = i;
    }
  }
  return best;
};
