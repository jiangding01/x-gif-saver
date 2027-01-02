// @vitest-environment happy-dom
// 弹窗里不依赖真实播放的部分：状态、输入、切换视频、关闭。拖动、循环预览与事件隔离由 e2e 覆盖
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type CheckOld, type ClipRequest, type ClipVideo, createClipDialog } from './clipDialog';

const DURATION = 220;
beforeEach(() => {
  document.body.replaceChildren();
  // happy-dom 不会真的加载视频：load() 后直接报告加载完成，地址带 broken 的报告失败
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    const src = this.getAttribute('src');
    if (!src) return;
    Object.defineProperty(this, 'duration', { value: DURATION, configurable: true });
    queueMicrotask(() =>
      this.dispatchEvent(new Event(src.includes('broken') ? 'error' : 'loadeddata')),
    );
  });
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const video = (patch: Partial<ClipVideo> = {}): ClipVideo => ({
  playlistUrl: 'https://video.twimg.com/amplify_video/1/pl/a.m3u8',
  preview: { url: 'https://video.twimg.com/a.mp4', width: 640, height: 360 },
  poster: '',
  currentMs: 111_000,
  durationMs: DURATION * 1000,
  ...patch,
});

const setup = async (patch: Partial<ClipRequest> = {}, checkOld: CheckOld = async () => false) => {
  const onSave = vi.fn();
  const onClose = vi.fn();
  const clip = createClipDialog(checkOld);
  clip.open({ videos: [video()], active: 0, onSave, onClose, ...patch });
  const root = document.querySelector('xgs-clip-dialog')?.shadowRoot as ShadowRoot;
  const settled = () => new Promise((r) => setTimeout(r));
  await settled();
  const ref = <T extends HTMLElement = HTMLElement>(name: string) =>
    root.querySelector(`[data-ref="${name}"]`) as T;
  const type = (name: 'start' | 'end', value: string) => {
    const input = ref<HTMLInputElement>(name);
    input.value = value;
    input.dispatchEvent(new Event('input'));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
  };
  const times = () => [ref<HTMLInputElement>('start').value, ref<HTMLInputElement>('end').value];
  const save = () => ref<HTMLButtonElement>('save');
  const chips = () => [...ref('chips').children] as HTMLButtonElement[];
  return { clip, root, ref, type, times, save, chips, settled, onSave, onClose };
};

describe('createClipDialog', () => {
  it('从当前画面起默认 5 秒；保存时先关闭再回调', async () => {
    const d = await setup();
    expect(d.times()).toEqual(['1:51.0', '1:56.0']);
    expect(d.ref('lengthText').textContent).toBe('5.0 sec');
    expect(d.ref('picker').hidden).toBe(true);
    d.onSave.mockImplementation(() => expect(d.onClose).toHaveBeenCalledTimes(1));
    d.save().click();
    expect(d.onSave).toHaveBeenCalledWith(0, { startMs: 111_000, lengthMs: 5000 });
    expect(document.querySelector('xgs-clip-dialog')).toBeNull();
  });

  it('失败后重试：停在上次的片段', async () => {
    const d = await setup({ initial: { startMs: 12_300, lengthMs: 15_000 } });
    expect(d.times()).toEqual(['0:12.3', '0:27.3']);
    expect(
      d
        .chips()
        .filter((c) => c.ariaPressed === 'true' || c.getAttribute('aria-pressed') === 'true')
        .map((c) => c.textContent),
    ).toEqual(['15s']);
    expect(d.ref('hint').textContent).toBe('Long clip, may be over 10MB');
  });

  it('快捷时长；输入起点保持时长，输入终点改时长', async () => {
    const d = await setup();
    d.chips()[1]?.click();
    d.type('start', '60');
    expect(d.times()).toEqual(['1:00.0', '1:05.0']);
    d.type('end', '1：12.5');
    expect(d.times()).toEqual(['1:00.0', '1:12.5']);
    d.save().click();
    expect(d.onSave).toHaveBeenCalledWith(0, { startMs: 60_000, lengthMs: 12_500 });
  });

  it('输入不合法：说明原因、只标红那一个、不能保存，改对后恢复', async () => {
    const d = await setup();
    d.type('end', '3:00');
    expect(d.ref('error').textContent).toBe('Clip up to 30 seconds');
    expect(d.ref('end').getAttribute('aria-invalid')).toBe('true');
    expect(d.ref('start').getAttribute('aria-invalid')).toBe('false');
    expect(d.save().ariaDisabled ?? d.save().getAttribute('aria-disabled')).toBe('true');
    d.save().click();
    expect(d.onSave).not.toHaveBeenCalled();
    expect(d.root.activeElement).toBe(d.ref('end'));
    d.type('end', '9:00');
    expect(d.ref('error').textContent).toBe('The video is only 3:40.0 long');
    d.type('end', '2:00');
    expect(d.ref('error').textContent).toBe('');
    d.save().click();
    expect(d.onSave).toHaveBeenCalledWith(0, { startMs: 111_000, lengthMs: 9000 });
  });

  it('多个视频：切换后各自保留片段，保存时带上是第几个', async () => {
    const d = await setup({ videos: [video(), video({ currentMs: 0 })] });
    const picks = () => [...d.root.querySelectorAll<HTMLButtonElement>('.pick')];
    expect(picks()).toHaveLength(2);
    d.type('start', '0:30');
    picks()[1]?.click();
    await d.settled();
    expect(d.times()).toEqual(['0:00.0', '0:05.0']);
    expect(d.ref('lengthText').textContent).toBe('Video 2 · 5.0 sec');
    picks()[0]?.click();
    await d.settled();
    expect(d.times()).toEqual(['0:30.0', '0:35.0']);
    picks()[1]?.click();
    await d.settled();
    d.save().click();
    expect(d.onSave).toHaveBeenCalledWith(1, { startMs: 0, lengthMs: 5000 });
  });

  it('有竖版视频时用更高的画面区', async () => {
    const tall = video({
      preview: { url: 'https://video.twimg.com/b.mp4', width: 720, height: 1280 },
    });
    expect((await setup({ videos: [video(), tall] })).ref('stage').hasAttribute('data-tall')).toBe(
      true,
    );
    document.body.replaceChildren();
    expect((await setup()).ref('stage').hasAttribute('data-tall')).toBe(false);
  });

  it('加载失败可以重试；没有预览地址时不给重试；早年的视频直接说明', async () => {
    const preview = { url: 'https://video.twimg.com/broken.mp4', width: 640, height: 360 };
    const failed = await setup({ videos: [video({ preview })] });
    expect(failed.ref('failed').hidden).toBe(false);
    expect(failed.ref('retry').hidden).toBe(false);
    expect(failed.save().disabled).toBe(true);
    failed.clip.remove();
    const none = await setup({ videos: [video({ preview: null })] });
    expect(none.ref('failed').hidden).toBe(false);
    expect(none.ref('retry').hidden).toBe(true);
    none.clip.remove();
    const old = await setup({}, async () => true);
    expect(old.ref('failedTitle').textContent).toBe("This video can't be clipped");
    expect(old.ref('retry').hidden).toBe(true);
    expect(old.save().disabled).toBe(true);
  });

  it('预览中途出错：转为可重试，重试后片段还在', async () => {
    const d = await setup();
    // 输入还没回车就出错：输入框被禁用、失去焦点，填的内容仍要留到重试之后
    d.ref('start').focus();
    (d.ref('start') as HTMLInputElement).value = '0:30';
    d.ref('start').dispatchEvent(new Event('input', { bubbles: true }));
    d.ref('video').dispatchEvent(new Event('error'));
    expect(d.ref('failed').hidden).toBe(false);
    expect(d.ref('play').getAttribute('aria-label')).toBe('Play the clip');
    d.ref('retry').focus();
    d.ref('retry').click();
    // 重试按钮被隐藏，焦点留在弹窗里
    expect(d.root.activeElement).toBe(d.root.querySelector('dialog'));
    await d.settled();
    expect(d.ref('failed').hidden).toBe(true);
    expect(d.times()).toEqual(['0:30.0', '0:35.0']);
  });

  it('开着时再打开会被忽略；移除后可以重新打开', async () => {
    const d = await setup();
    const second = { videos: [video()], active: 0, onSave: vi.fn(), onClose: vi.fn() };
    d.clip.open(second);
    expect(document.querySelectorAll('xgs-clip-dialog')).toHaveLength(1);
    d.clip.remove();
    expect(d.onClose).toHaveBeenCalledTimes(1);
    expect(d.onSave).not.toHaveBeenCalled();
    d.clip.open(second);
    expect(document.querySelectorAll('xgs-clip-dialog')).toHaveLength(1);
  });

  it('点击、按键不冒泡到页面', async () => {
    const d = await setup();
    const seen = vi.fn();
    for (const type of ['click', 'keydown']) document.body.addEventListener(type, seen);
    d.ref('title').dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
    d.ref('start').dispatchEvent(
      new KeyboardEvent('keydown', { key: 'j', bubbles: true, composed: true }),
    );
    expect(seen).not.toHaveBeenCalled();
  });
});
