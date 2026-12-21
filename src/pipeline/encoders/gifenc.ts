// gifenc 编码器（ROADMAP M1-4，TECH-DESIGN §5.2/§5.3）：两遍遍历。
//   第一遍：均匀抽样 ≤ SAMPLE_FRAMES 帧、每帧隔点取像素，拼起来量化，得到全局调色板（减少帧间闪烁，体积更小）
//   第二遍：逐帧有序抖动映射到调色板，再做帧间差分 + writeFrame
// gifenc 自带的 applyPalette 不抖动、每帧重建缓存，所以「不抖动」模式也走同一张查找表（spread = 0）。
//
// 帧间差分：与当前画面相同（或按 8×8 块判定变化在容差内）的像素写成透明色，dispose = 1 叠加在上一帧上。成片透明像素 LZW 后几乎不占空间，
// 实测 179 帧 480×480 从 15.7MB 降到约 1/7（ffmpeg 默认也这样做）。有序抖动让静止区域每帧下标完全相同，
// 差分才有效。gifenc 不支持写局部矩形（帧位置固定为 0,0），所以只做透明不做裁剪。

import { GIFEncoder, quantize } from 'gifenc';
import { createPaletteLookup, ditherSpread, ditherToIndex } from '../dither';
import type { Encoder, FrameRGBA } from './index';

/**
 * 生成全局调色板时最多抽样的帧数。抽样间隔约为「帧数 ÷ SAMPLE_FRAMES」，比它短的镜头可能一帧都抽不到，
 * 颜色整段错乱。帧多了就每帧隔点取，总采样量不变。
 * Q3-3 实测（70 帧里夹 5 帧短镜头）：10 帧时短镜头最差 18.0dB；20 帧 33.7dB、30 帧 33.9dB，
 * 按「能达标的较小值」取 20（每多抽一帧，第一遍就多一次画布读回）
 */
export const SAMPLE_FRAMES = 20;
/** 总采样量约等于这么多帧的整帧像素（Q3-3 之前的做法：抽 10 帧整帧） */
const SAMPLE_BUDGET_FRAMES = 10;
/** 第一遍（只解码 + 抽样）占总进度的比例；第二遍还要抖动和 LZW 压缩，更慢 */
const FIRST_PASS_SHARE = 0.4;

/** 均匀抽样的帧序号；n ≤ k 时全取 */
export const sampleIndices = (frameCount: number, k: number = SAMPLE_FRAMES): Set<number> => {
  if (frameCount <= 0) return new Set();
  const count = Math.min(k, frameCount);
  if (count === 1) return new Set([0]);
  return new Set(
    Array.from({ length: count }, (_, i) => Math.round((i * (frameCount - 1)) / (count - 1))),
  );
};

/** 每帧隔几个像素取一个：抽样帧数不超过预算时整帧取（步长 1），否则按比例加大，最多 3 */
export const sampleStride = (sampledFrames: number): number =>
  Math.min(3, Math.max(1, Math.ceil(sampledFrames / SAMPLE_BUDGET_FRAMES)));

/**
 * 取一帧里满足 (x + y + phase) % stride === 0 的像素（RGBA）。按对角线错开，每行每列都有采样点，
 * 不会出现只取某几列的竖条纹；phase 用帧序号，相邻抽样帧取到的位置也错开
 */
export const samplePixels = (
  data: Uint8ClampedArray,
  width: number,
  height: number,
  phase: number,
  stride: number,
): Uint8ClampedArray => {
  if (stride === 1) return data;
  const out = new Uint8ClampedArray(Math.ceil((width * height) / stride + height) * 4);
  let n = 0;
  for (let y = 0; y < height; y++) {
    // 本行第一个满足 (x + y + phase) % stride === 0 的 x（y、phase 都非负）
    const first = (stride - ((y + phase) % stride)) % stride;
    for (let x = first; x < width; x += stride) {
      const p = (y * width + x) * 4;
      out[n] = data[p] as number;
      out[n + 1] = data[p + 1] as number;
      out[n + 2] = data[p + 2] as number;
      out[n + 3] = data[p + 3] as number;
      n += 4;
    }
  }
  return out.subarray(0, n);
};

/** GIF dispose 方式 1：保留本帧，下一帧叠加在其上（帧间差分依赖它） */
const DISPOSE_KEEP = 1;

/**
 * 帧间差分的容差（Q3-4）：8×8 块里每个像素的源 RGB 与「最后一次写入时的源 RGB」各通道相差都不超过它，
 * 整块写透明。H.264 的噪点让画面没动的地方每帧也有几级的抖动，下标跟着跳，逐像素比下标省不下来。
 * 实测（s65 均衡）：4 → 体积 −21%、平均 PSNR −0.12dB；8 → −41%、−0.50dB；12 → −51%、−1.06dB。
 * 按「平均降幅 ≤ 0.5dB、最差帧 ≤ 1dB 的最大值」取 4
 */
export const DIFF_TOLERANCE = 4;
/** 判定块与 Bayer 抖动网格对齐：一个块要么整块沿用、要么整块重写，抖动纹理不会被切碎 */
const DIFF_BLOCK = 8;

/** 差分状态：当前画面的调色板下标，与每个像素最后一次写入时的源像素（RGBA，A 不参与比较） */
export type DiffState = { shown: Uint8Array; written: Uint8ClampedArray };

/** 首帧完整写入后的差分状态 */
export const initDiffState = (index: Uint8Array, rgba: Uint8ClampedArray): DiffState => ({
  shown: index.slice(),
  written: rgba.slice(),
});

/** 块内每个像素与最后写入值的 RGB 各通道差都不超过 tolerance */
const blockStill = (
  written: Uint8ClampedArray,
  rgba: Uint8ClampedArray,
  width: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  tolerance: number,
): boolean => {
  for (let y = y0; y < y1; y++) {
    const end = (y * width + x1) * 4;
    for (let i = (y * width + x0) * 4; i < end; i += 4) {
      const dr = (rgba[i] as number) - (written[i] as number);
      const dg = (rgba[i + 1] as number) - (written[i + 1] as number);
      const db = (rgba[i + 2] as number) - (written[i + 2] as number);
      if (
        dr > tolerance ||
        dr < -tolerance ||
        dg > tolerance ||
        dg < -tolerance ||
        db > tolerance ||
        db < -tolerance
      ) {
        return false;
      }
    }
  }
  return true;
};

/**
 * 帧间差分（按 8×8 块，带容差）：
 * - 块内全部在容差内：整块写 transparentIndex，沿用上一帧的画面
 * - 否则整块按本帧重写：下标与当前画面相同的像素仍写透明（省空间），不同的写真实下标；
 *   整块的「最后写入像素」更新为本帧源像素
 * 和「最后写入值」而不是上一帧比：缓慢渐变的偏差始终不超过 tolerance，不会一帧帧累积。
 * tolerance = 0 时与逐像素比下标的旧做法结果相同。state 会被原地修改
 */
export const diffFrame = (
  state: DiffState,
  index: Uint8Array,
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  transparentIndex: number,
  tolerance: number,
): Uint8Array => {
  const { shown, written } = state;
  const out = new Uint8Array(index.length);
  for (let y0 = 0; y0 < height; y0 += DIFF_BLOCK) {
    const y1 = Math.min(y0 + DIFF_BLOCK, height);
    for (let x0 = 0; x0 < width; x0 += DIFF_BLOCK) {
      const x1 = Math.min(x0 + DIFF_BLOCK, width);
      const still = blockStill(written, rgba, width, x0, y0, x1, y1, tolerance);
      for (let y = y0; y < y1; y++) {
        const start = y * width + x0;
        const end = y * width + x1;
        if (still) {
          out.fill(transparentIndex, start, end);
          continue;
        }
        for (let p = start; p < end; p++) {
          const v = index[p] as number;
          if (v === shown[p]) {
            out[p] = transparentIndex;
          } else {
            out[p] = v;
            shown[p] = v;
          }
        }
        written.set(rgba.subarray(start * 4, end * 4), start * 4);
      }
    }
  }
  return out;
};

/** 预估输出体积作为初始缓冲，避免大文件反复扩容（gifenc 默认 4KB，超过 1MB 后每次只扩 12.5%） */
const initialCapacity = (width: number, height: number, frames: number) =>
  Math.min(64 * 1024 * 1024, Math.max(64 * 1024, Math.round((width * height * frames) / 4)));

export const gifencEncoder: Encoder = {
  id: 'gifenc',
  label: 'Standard (gifenc + ordered dithering)',
  mime: 'image/gif',
  ext: 'gif',
  encode: async (input, { colors, dither, signal, onProgress }) => {
    const { width, height, frameCount } = input;
    if (frameCount <= 0) throw new Error('no frames to encode');

    // 第一遍：只要被抽中的帧（Q3-1：产出方据此跳过其余帧的画布读回；不支持时这里按 index 过滤）。
    // getImageData 返回独占 buffer，可直接留给 quantize
    const wanted = sampleIndices(frameCount);
    const stride = sampleStride(wanted.size);
    const sampled: FrameRGBA['data'][] = [];
    for await (const frame of input.frames(wanted)) {
      signal.throwIfAborted();
      if (!wanted.has(frame.index)) continue;
      sampled.push(samplePixels(frame.data, width, height, frame.index, stride));
      // 抽样均匀分布，按序号报进度，进度条不会停住再跳
      onProgress(((frame.index + 1) / frameCount) * FIRST_PASS_SHARE);
    }
    if (sampled.length !== wanted.size) {
      throw new Error(
        `sampled frame count mismatch: expected ${wanted.size}, got ${sampled.length}`,
      );
    }

    const joined = new Uint8ClampedArray(sampled.reduce((sum, d) => sum + d.length, 0));
    let offset = 0;
    for (const data of sampled) {
      joined.set(data, offset);
      offset += data.length;
    }
    // 留一格给透明色：量化到 colors - 1 色，透明色接在末尾（颜色值无所谓，不会被显示）
    const visible = quantize(joined, colors - 1, { format: 'rgb565' });
    const lookup = createPaletteLookup(visible);
    const transparentIndex = visible.length;
    const palette = [...visible, [0, 0, 0]];
    const spread = dither === 'bayer' ? ditherSpread(colors) : 0;

    // 第二遍：逐帧抖动 + 写入
    const gif = GIFEncoder({ initialCapacity: initialCapacity(width, height, frameCount) });
    let written = 0;
    let state: DiffState | null = null;
    for await (const frame of input.frames()) {
      signal.throwIfAborted();
      const index = ditherToIndex(frame.data, width, height, lookup, spread);
      const first: boolean = state === null;
      const pixels: Uint8Array = state
        ? diffFrame(state, index, frame.data, width, height, transparentIndex, DIFF_TOLERANCE)
        : index;
      state ??= initDiffState(index, frame.data);
      gif.writeFrame(pixels, width, height, {
        // 首帧写入全局调色板与无限循环、完整画面；之后的帧沿用全局调色板，只写变化的像素
        ...(first ? { palette, repeat: 0 } : { transparent: true, transparentIndex }),
        dispose: DISPOSE_KEEP,
        // gifenc 的 delay 单位是毫秒，内部 Math.round(delay / 10) 转回厘秒，这里传整十毫秒精确无误差
        delay: frame.delayCs * 10,
      });
      written++;
      onProgress(Math.min(1, FIRST_PASS_SHARE + (written / frameCount) * (1 - FIRST_PASS_SHARE)));
    }
    if (written !== frameCount) {
      throw new Error(`encoded frame count mismatch: expected ${frameCount}, got ${written}`);
    }
    gif.finish();
    // 显式发终值：上面的浮点运算未必恰好等于 1，调用方的节流要靠它收尾
    onProgress(1);
    // bytes() 本身就是拷贝，可直接 transfer 给 offscreen
    return { bytes: gif.bytes(), colors: visible.length };
  },
};
