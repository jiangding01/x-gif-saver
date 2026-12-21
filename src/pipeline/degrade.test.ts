import { describe, expect, it } from 'vitest';
import {
  type Attempt,
  type EncodeParams,
  MAX_PASSES,
  MIN_SIDE,
  pickBest,
  planShrink,
} from './degrade';

const KB = 1024;
const start: EncodeParams = { maxSide: 480, fpsCap: null, colors: 256 };
/** 原帧率 60 帧，10fps 时 40 帧 */
const frameCount = (fpsCap: number | null) => (fpsCap === null ? 60 : 40);
const firstPass = (bytes: number, side = 480): Attempt => ({
  params: start,
  side,
  frames: 60,
  bytes,
});
const pass = (p: Partial<EncodeParams>, side: number, bytes: number): Attempt => ({
  params: { maxSide: side, fpsCap: 10, colors: 128, ...p },
  side,
  frames: 40,
  bytes,
});

describe('planShrink', () => {
  it('首遍没超出时不降级', () => {
    expect(planShrink({ start, limit: 300 * KB, history: [firstPass(200 * KB)], frameCount })).toBe(
      null,
    );
  });

  it('只降颜色和帧率就够时保持首遍边长', () => {
    const next = planShrink({
      start,
      limit: 300 * KB,
      history: [firstPass(320 * KB)],
      frameCount,
    });
    expect(next).toEqual({ maxSide: 480, fpsCap: 10, colors: 128 });
  });

  it('超出较多时按模型缩小边长，瞄准上限的 0.9', () => {
    const next = planShrink({
      start,
      limit: 300 * KB,
      history: [firstPass(4000 * KB)],
      frameCount,
    });
    // 4000KB × (40/60)^0.6 × 0.86 ≈ 2689KB；(270 / 2689)^(1/1.7) × 480 ≈ 124
    expect(next?.colors).toBe(128);
    expect(next?.fpsCap).toBe(10);
    expect(next?.maxSide).toBeGreaterThan(115);
    expect(next?.maxSide).toBeLessThan(130);
  });

  it('不会把参数调高：颜色已低于 128、帧率已低于 10 时保持', () => {
    const low: EncodeParams = { maxSide: 320, fpsCap: 8, colors: 64 };
    const next = planShrink({
      start: low,
      limit: 300 * KB,
      history: [{ params: low, side: 320, frames: 40, bytes: 310 * KB }],
      frameCount,
    });
    expect(next?.colors).toBe(64);
    expect(next?.fpsCap).toBe(8);
    // 与首遍颜色、帧率相同且首遍超限：边长至少小 1px
    expect(next?.maxSide).toBeLessThan(320);
  });

  it('算出的边长低于 64px 时先降到 64 色再算，仍不够就取 64px', () => {
    const next = planShrink({
      start,
      limit: 50 * KB,
      history: [firstPass(20000 * KB)],
      frameCount,
    });
    expect(next).toEqual({ maxSide: MIN_SIDE, fpsCap: 10, colors: 64 });
  });

  it('降级后仍超出：按这一遍的实测体积继续缩', () => {
    const next = planShrink({
      start,
      limit: 300 * KB,
      history: [firstPass(4000 * KB), pass({}, 124, 400 * KB)],
      frameCount,
    });
    expect(next?.colors).toBe(128);
    expect(next?.maxSide).toBeLessThan(124);
  });

  it('结果在上限的 0.6~1.0 倍之间时停', () => {
    expect(
      planShrink({
        start,
        limit: 300 * KB,
        history: [firstPass(4000 * KB), pass({}, 124, 250 * KB)],
        frameCount,
      }),
    ).toBe(null);
  });

  it('结果过小时往回放大，只调边长，不超过同参数下已超限的边长', () => {
    const next = planShrink({
      start,
      limit: 300 * KB,
      history: [firstPass(4000 * KB), pass({}, 200, 500 * KB), pass({}, 100, 100 * KB)],
      frameCount,
    });
    expect(next?.colors).toBe(128);
    expect(next?.fpsCap).toBe(10);
    expect(next?.maxSide).toBeGreaterThan(100);
    expect(next?.maxSide).toBeLessThanOrEqual(199);
  });

  it('放大没有空间时停', () => {
    expect(
      planShrink({
        start,
        limit: 300 * KB,
        history: [firstPass(4000 * KB), pass({}, 101, 500 * KB), pass({}, 100, 100 * KB)],
        frameCount,
      }),
    ).toBe(null);
  });

  it('遍数用完时停', () => {
    const history = [
      firstPass(4000 * KB),
      ...Array.from({ length: MAX_PASSES - 1 }, (_, i) => pass({}, 200 - i * 20, 500 * KB)),
    ];
    expect(planShrink({ start, limit: 300 * KB, history, frameCount })).toBe(null);
  });
});

describe('pickBest', () => {
  it('取不超过上限的里面最大的', () => {
    expect(pickBest([500, 280, 150, 290], 300)).toBe(3);
  });

  it('都超出时取最小的', () => {
    expect(pickBest([500, 420, 460], 300)).toBe(1);
  });

  it('恰好等于上限算达标', () => {
    expect(pickBest([500, 300], 300)).toBe(1);
  });
});
