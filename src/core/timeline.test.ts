import { describe, expect, it } from 'vitest';
import {
  checkTyped,
  createTimeline,
  moveClip,
  moveEnd,
  moveStart,
  moveWindow,
  select,
  setLength,
  settleWindow,
  type Timeline,
} from './timeline';

const at = (startSec: number, endSec: number, totalSec = 220): Timeline =>
  createTimeline(totalSec * 1000, {
    startMs: startSec * 1000,
    lengthMs: (endSec - startSec) * 1000,
  });
const clip = (t: Timeline) => [t.startMs / 1000, t.endMs / 1000];

describe('createTimeline', () => {
  it('总长向下取整到 0.1 秒，起点取整，时间轴居中显示 60 秒', () => {
    const t = createTimeline(220_080, { startMs: 111_049, lengthMs: 5000 });
    expect(t).toEqual({ totalMs: 220_000, startMs: 111_000, endMs: 116_000, windowMs: 83_500 });
    expect(createTimeline(8.2 * 1000, { startMs: 0, lengthMs: 5000 }).totalMs).toBe(8200);
  });
  it('起点太靠后往前挪；视频不够长时选整段；时间轴不超出视频', () => {
    expect(clip(at(218, 223))).toEqual([215, 220]);
    expect(at(218, 223).windowMs).toBe(160_000);
    expect(clip(at(1, 6, 4))).toEqual([0, 4]);
  });
});

describe('拖动', () => {
  it('起点：最短 1 秒、最长 30 秒，不出时间轴', () => {
    expect(clip(moveStart(at(100, 110), 109_900))).toEqual([109, 110]);
    expect(clip(moveStart(at(100, 110), 0))).toEqual([80, 110]);
    const t = { ...at(100, 110), windowMs: 95_000 };
    expect(clip(moveStart(t, 0))).toEqual([95, 110]);
  });
  it('终点：同样的限制', () => {
    expect(clip(moveEnd(at(100, 110), 0))).toEqual([100, 101]);
    expect(clip(moveEnd(at(100, 110), 999_000))).toEqual([100, 130]);
  });
  it('整体移动：时长不变，停在时间轴两端', () => {
    const t = at(100, 110);
    expect(clip(moveClip(t, 0))).toEqual([t.windowMs / 1000, t.windowMs / 1000 + 10]);
    expect(clip(moveClip(t, 999_000))).toEqual([125, 135]);
  });
  it('移动时间轴：片段跟着走，两端停住', () => {
    expect(clip(moveWindow(at(100, 110), 0))).toEqual([25, 35]);
    expect(moveWindow(at(100, 110), 999_000).windowMs).toBe(160_000);
  });
  it('不到 1 秒的视频：只能选整段，不会算出负的长度', () => {
    const t = at(0, 5, 0.6);
    expect(clip(moveStart(t, 500))).toEqual([0, 0.6]);
    expect(clip(moveEnd(t, 0))).toEqual([0, 0.6]);
  });
  it('松手时片段贴着边缘才重新居中；已在视频两端时不动', () => {
    const middle = at(100, 110);
    expect(settleWindow(middle)).toBe(middle);
    const edge = moveClip(middle, 999_000);
    expect(settleWindow(edge).windowMs).toBe(100_000);
    expect(settleWindow(at(0, 5)).windowMs).toBe(0);
  });
});

describe('select / setLength', () => {
  it('时间轴装得下就不动，装不下才移动', () => {
    const t = at(100, 110);
    expect(select(t, 90_000, 95_000).windowMs).toBe(t.windowMs);
    expect(select(t, 10_000, 15_000).windowMs).toBe(0);
  });
  it('快捷时长：起点不动，靠近结尾时往前挪', () => {
    expect(clip(setLength(at(100, 105), 30_000))).toEqual([100, 130]);
    expect(clip(setLength(at(214, 219), 15_000))).toEqual([205, 220]);
  });
});

describe('checkTyped：手动输入', () => {
  const t = at(100, 105);
  it('只改起点时保持时长，到结尾为止；只改终点时起点不动', () => {
    expect(checkTyped(t, 50_000, null)).toEqual({ ok: true, startMs: 50_000, endMs: 55_000 });
    expect(checkTyped(t, 217_000, null)).toEqual({ ok: true, startMs: 217_000, endMs: 220_000 });
    expect(checkTyped(t, null, 108_000)).toEqual({ ok: true, startMs: 100_000, endMs: 108_000 });
  });
  it('说明错在哪、是哪一个输入框', () => {
    const error = (start: number | null, end: number | null) => {
      const r = checkTyped(t, start, end);
      return r.ok ? null : [r.error, r.field];
    };
    expect(error(Number.NaN, null)).toEqual(['format', 'start']);
    expect(error(null, Number.NaN)).toEqual(['format', 'end']);
    expect(error(300_000, null)).toEqual(['over', 'start']);
    expect(error(null, 300_000)).toEqual(['over', 'end']);
    expect(error(null, 90_000)).toEqual(['short', 'end']);
    expect(error(219_500, null)).toEqual(['short', 'start']);
    expect(error(null, 140_000)).toEqual(['long', 'end']);
    expect(error(50_000, 90_000)).toEqual(['long', 'end']);
  });
});
