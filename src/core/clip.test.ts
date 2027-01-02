import { describe, expect, it } from 'vitest';
import { fitClip, formatRange, formatTime } from './clip';

describe('fitClip', () => {
  it('范围内原样返回', () => {
    expect(fitClip(12_000, 5000, 60_000)).toEqual({ startMs: 12_000, lengthMs: 5000 });
  });
  it('起点太靠后：往前挪，保证够长', () => {
    expect(fitClip(58_000, 5000, 60_000)).toEqual({ startMs: 55_000, lengthMs: 5000 });
  });
  it('视频不够长：从头截到结尾', () => {
    expect(fitClip(2000, 10_000, 4200)).toEqual({ startMs: 0, lengthMs: 4200 });
  });
  it('起点不为负；时长未知时不限制', () => {
    expect(fitClip(-500, 3000, 60_000).startMs).toBe(0);
    expect(fitClip(90_000, 3000, Number.POSITIVE_INFINITY)).toEqual({
      startMs: 90_000,
      lengthMs: 3000,
    });
  });
});

describe('formatTime / formatRange', () => {
  it('分秒补零，一小时以上带小时', () => {
    // 与 X 播放器一致：13.4 秒显示 0:13，13.6 秒显示 0:14
    expect(formatTime(13_400)).toBe('0:13');
    expect(formatTime(13_600)).toBe('0:14');
    expect(formatTime(59_600)).toBe('1:00');
    expect(formatTime(725_000)).toBe('12:05');
    expect(formatTime(3_723_000)).toBe('1:02:03');
    expect(formatRange({ startMs: 12_000, lengthMs: 5000 })).toBe('0:12 – 0:17');
  });
});
