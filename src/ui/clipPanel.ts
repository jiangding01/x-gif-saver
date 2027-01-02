// 普通视频的截取面板（F-11）：选起点和时长，点「保存为 GIF」只转这一段。
// 打开时暂停视频，起点就是当前画面；调整起点时视频跟着跳，所见即所得。
// 外壳和样式与右键预设菜单共用（popover.ts）。

import { i18n } from '#i18n';
import {
  CLIP_LENGTHS_MS,
  CLIP_STEP_MS,
  type ClipRange,
  DEFAULT_CLIP_MS,
  fitClip,
  formatRange,
  formatTime,
} from '../core/clip';
import { createPopover, el } from './popover';

export type ClipPanel = {
  /** @param initial 先选中这一段（失败后重试）；缺省为当前画面起的默认时长 */
  open: (
    anchor: HTMLElement,
    video: HTMLVideoElement,
    onSave: (range: ClipRange) => void,
    initial?: ClipRange,
  ) => void;
  isOpen: () => boolean;
  /** 按钮移除时调用，见 Popover.dispose */
  dispose: () => void;
};

const SCROLL_KEYS = new Set([
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'PageUp',
  'PageDown',
  'Home',
  'End',
]);

const button = (className: string, text: string): HTMLButtonElement => {
  const node = el('button', className, text);
  node.type = 'button';
  return node;
};

export const createClipPanel = (container: HTMLElement): ClipPanel => {
  const popover = createPopover(container, 'dialog', i18n.t('clip.title'));
  // 方向键、翻页键，以及焦点不在按钮上时的空格会滚动页面，页面一滚动面板就关了、选好的片段丢失
  popover.root.addEventListener('keydown', (e) => {
    const onButton = e.target instanceof HTMLButtonElement;
    if (SCROLL_KEYS.has(e.key) || (e.key === ' ' && !onButton)) e.preventDefault();
  });

  const open: ClipPanel['open'] = (anchor, video, onSave, initial) => {
    if (popover.isOpen()) return;
    const wasPlaying = !video.paused && !video.ended;
    video.pause();
    /** 视频还没加载时 duration 是 NaN：当作不限，超出的部分由流水线按播放列表截断 */
    const durationMs = () =>
      video.duration > 0 ? video.duration * 1000 : Number.POSITIVE_INFINITY;

    // 视频不够长时片段已被截短（8 秒的视频选 10 秒，得到 8 秒）：取装得下它的那一档
    const fitting = initial && CLIP_LENGTHS_MS.find((ms) => ms >= initial.lengthMs);
    let length = fitting ?? DEFAULT_CLIP_MS;
    let range = fitClip(initial?.startMs ?? video.currentTime * 1000, length, durationMs());

    const startText = el('span', 'name');
    startText.setAttribute('aria-live', 'polite');
    const text = el('div', 'clip-text');
    text.append(startText, el('span', 'detail', i18n.t('clip.startHint')));
    const back = button('size step', '−1');
    back.setAttribute('aria-label', i18n.t('clip.back'));
    const forward = button('size step', '+1');
    forward.setAttribute('aria-label', i18n.t('clip.forward'));
    const startRow = el('div', 'clip-start');
    startRow.append(text, back, forward);

    const lengths = CLIP_LENGTHS_MS.map((ms) => ({
      ms,
      node: button('size', i18n.t('clip.seconds', [String(ms / 1000)])),
    }));
    const lengthRow = el('div', 'sizes');
    lengthRow.setAttribute('role', 'group');
    lengthRow.setAttribute('aria-label', i18n.t('clip.length'));
    lengthRow.append(...lengths.map((l) => l.node));

    const save = button('item', '');
    const rangeText = el('span', 'tag');
    save.append(el('span', 'name', i18n.t('clip.save')), rangeText);

    // 先取好：面板开着时插件更新的话，之后就不能再调 chrome.i18n
    const startLabel = i18n.t('clip.start');
    /** 起点变了才让视频跳：打开时起点就是当前画面，不必重新定位 */
    const update = (startMs: number) => {
      const before = range.startMs;
      range = fitClip(startMs, length, durationMs());
      if (range.startMs !== before) video.currentTime = range.startMs / 1000;
      startText.textContent = `${startLabel} ${formatTime(range.startMs)}`;
      rangeText.textContent = formatRange(range);
      for (const { ms, node } of lengths) node.setAttribute('aria-pressed', String(ms === length));
    };
    back.addEventListener('click', () => update(range.startMs - CLIP_STEP_MS));
    forward.addEventListener('click', () => update(range.startMs + CLIP_STEP_MS));
    for (const { ms, node } of lengths) {
      node.addEventListener('click', () => {
        length = ms;
        update(range.startMs);
      });
    }
    save.addEventListener('click', () => {
      popover.close();
      onSave(range);
    });
    update(range.startMs);
    // 起点不是当前画面（太靠后被往前挪了，或重试上次那段）：画面也要跟过去
    if (Math.abs(video.currentTime * 1000 - range.startMs) > 1) {
      video.currentTime = range.startMs / 1000;
    }

    const sep = el('div', 'sep');
    const list = el('div', 'menu-list');
    list.append(startRow, el('div', 'size-label', i18n.t('clip.length')), lengthRow);
    const body = el('div', 'menu-body');
    body.append(el('div', 'menu-title', i18n.t('clip.title')), list, sep, save);
    popover.show(anchor, body, () => {
      // 视频已被 X 摘掉时不恢复：脱离文档的视频仍会出声
      if (wasPlaying && video.isConnected) void video.play().catch(() => {});
    });
    popover.root.focus({ preventScroll: true });
  };

  return { open, isOpen: popover.isOpen, dispose: popover.dispose };
};
