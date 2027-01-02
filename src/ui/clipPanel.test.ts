// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClipRange } from '../core/clip';
import { createClipPanel } from './clipPanel';

// happy-dom 没有 popover API：补一个最小实现（不派发 toggle）
const openPopovers = new WeakSet<Element>();
HTMLElement.prototype.showPopover = function (this: HTMLElement) {
  openPopovers.add(this);
};
HTMLElement.prototype.hidePopover = function (this: HTMLElement) {
  openPopovers.delete(this);
};
const nativeMatches = Element.prototype.matches;
Element.prototype.matches = function (this: Element, selector: string) {
  return selector === ':popover-open' ? openPopovers.has(this) : nativeMatches.call(this, selector);
};

/** 假播放器：只有面板用到的几个成员 */
const fakeVideo = (currentTime: number, duration: number) => {
  const video = {
    currentTime,
    duration,
    paused: false,
    ended: false,
    isConnected: true,
    pause: vi.fn(() => {
      video.paused = true;
    }),
    play: vi.fn(async () => {
      video.paused = false;
    }),
  };
  return video;
};

const setup = (
  currentTime: number,
  duration: number,
  opts: { paused?: boolean; initial?: ClipRange } = {},
) => {
  const container = document.createElement('div');
  const anchor = document.createElement('button');
  document.body.replaceChildren(container, anchor);
  const video = fakeVideo(currentTime, duration);
  video.paused = opts.paused ?? false;
  const onSave = vi.fn();
  const panel = createClipPanel(container);
  panel.open(anchor, video as unknown as HTMLVideoElement, onSave, opts.initial);
  const click = (text: string) =>
    [...container.querySelectorAll('button')].find((b) => b.textContent?.startsWith(text))?.click();
  const pressed = () => container.querySelector('[aria-pressed="true"]')?.textContent;
  const range = () => container.querySelector('.tag')?.textContent;
  const press = (target: Element | null | undefined, key: string) => {
    const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    target?.dispatchEvent(e);
    return e.defaultPrevented;
  };
  return {
    video,
    onSave,
    panel,
    press,
    root: container.querySelector('.menu'),
    click,
    pressed,
    range,
  };
};

beforeEach(() => document.body.replaceChildren());

describe('createClipPanel', () => {
  it('打开：暂停视频，起点是当前画面，默认 5 秒', () => {
    const { video, pressed, range, click, onSave } = setup(12.4, 60);
    expect(video.pause).toHaveBeenCalled();
    expect(video.currentTime).toBe(12.4);
    expect(pressed()).toBe('5 sec');
    expect(range()).toBe('0:12 – 0:17');
    click('Save as GIF');
    expect(onSave).toHaveBeenCalledWith({ startMs: 12_400, lengthMs: 5000 });
  });

  it('调整起点：视频跟着跳，不会小于 0', () => {
    const { video, click, range } = setup(1.5, 60);
    click('−1');
    expect(video.currentTime).toBe(0.5);
    click('−1');
    expect(video.currentTime).toBe(0);
    click('+1');
    expect(range()).toBe('0:01 – 0:06');
  });

  it('太靠近结尾：起点往前挪，画面跟过去；换更长的时长时再挪', () => {
    const { video, click, pressed, range } = setup(58, 60);
    expect(video.currentTime).toBe(55);
    click('10 sec');
    expect(pressed()).toBe('10 sec');
    expect(video.currentTime).toBe(50);
    expect(range()).toBe('0:50 – 1:00');
  });

  it('视频还没加载（时长未知）也能打开', () => {
    const { range } = setup(0, Number.NaN);
    expect(range()).toBe('0:00 – 0:05');
  });

  it('失败后重试：停在上次选的片段和时长', () => {
    const { video, pressed, range } = setup(30, 60, {
      initial: { startMs: 12_000, lengthMs: 3000 },
    });
    expect(pressed()).toBe('3 sec');
    expect(range()).toBe('0:12 – 0:15');
    expect(video.currentTime).toBe(12);
  });

  it('失败后重试：上次选 10 秒、被视频长度截短成 8 秒的，仍是 10 秒这一档', () => {
    const { pressed, range } = setup(2, 8, { initial: { startMs: 0, lengthMs: 8000 } });
    expect(pressed()).toBe('10 sec');
    expect(range()).toBe('0:00 – 0:08');
  });

  it('会滚动页面的按键被拦下（滚动会关掉面板）；按钮上的空格照常是点击', () => {
    const { press, root } = setup(1, 60);
    expect(press(root, 'ArrowDown')).toBe(true);
    expect(press(root, ' ')).toBe(true);
    expect(press(root?.querySelector('button'), 'ArrowDown')).toBe(true);
    expect(press(root?.querySelector('button'), ' ')).toBe(false);
    expect(press(root, 'Tab')).toBe(false);
  });

  it('原来就暂停着的视频：关闭后保持暂停', () => {
    const { video, panel } = setup(1, 60, { paused: true });
    panel.dispose();
    expect(video.play).not.toHaveBeenCalled();
  });

  it('按钮被移除：原来在播放的恢复播放；视频已被摘掉的不恢复，免得在后台出声', () => {
    const kept = setup(1, 60);
    kept.panel.dispose();
    expect(kept.video.play).toHaveBeenCalledTimes(1);
    const gone = setup(1, 60);
    gone.video.isConnected = false;
    gone.panel.dispose();
    expect(gone.video.play).not.toHaveBeenCalled();
  });
});
