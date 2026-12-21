import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createIdleTimer } from './idle';

describe('createIdleTimer', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const setup = (idle: { value: boolean }) => {
    const onIdle = vi.fn();
    const timer = createIdleTimer({
      delayMs: 1000,
      isIdle: () => idle.value,
      onIdle,
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: (h) => clearTimeout(h),
    });
    return { onIdle, timer };
  };

  it('空闲满 delayMs 才通知', () => {
    const { onIdle, timer } = setup({ value: true });
    timer.touch();
    vi.advanceTimersByTime(999);
    expect(onIdle).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onIdle).toHaveBeenCalledTimes(1);
  });

  it('忙时 touch 不计时', () => {
    const { onIdle, timer } = setup({ value: false });
    timer.touch();
    vi.advanceTimersByTime(5000);
    expect(onIdle).not.toHaveBeenCalled();
  });

  it('再次 touch 重新计时', () => {
    const { onIdle, timer } = setup({ value: true });
    timer.touch();
    vi.advanceTimersByTime(800);
    timer.touch();
    vi.advanceTimersByTime(800);
    expect(onIdle).not.toHaveBeenCalled();
    vi.advanceTimersByTime(200);
    expect(onIdle).toHaveBeenCalledTimes(1);
  });

  it('到点时已不空闲：不通知', () => {
    const idle = { value: true };
    const { onIdle, timer } = setup(idle);
    timer.touch();
    idle.value = false;
    vi.advanceTimersByTime(1000);
    expect(onIdle).not.toHaveBeenCalled();
  });

  it('通知后仍空闲：按周期再次通知（background 拒绝关闭时重试）', () => {
    const { onIdle, timer } = setup({ value: true });
    timer.touch();
    vi.advanceTimersByTime(3000);
    expect(onIdle).toHaveBeenCalledTimes(3);
  });

  it('stop 后不再通知', () => {
    const { onIdle, timer } = setup({ value: true });
    timer.touch();
    timer.stop();
    vi.advanceTimersByTime(5000);
    expect(onIdle).not.toHaveBeenCalled();
  });
});
