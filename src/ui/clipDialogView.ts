// 截取弹窗（F-11）的静态部分：结构、样式和文案。状态与交互在 clipDialog.ts。
// 设计稿与取值见 docs/TECH-DESIGN.md「截取弹窗」。

import { i18n } from '#i18n';
import { MAX_CLIP_MS } from '../core/clip';
import { X_FONT } from './font';
import type { ThemeKind } from './popover';

const THEMES: Record<ThemeKind, Record<string, string>> = {
  light: {
    bg: '#fff',
    text: '#0f1419',
    muted: '#536471',
    line: '#eff3f4',
    edge: '#cfd9de',
    thumb: '#aab8c2',
    veil: 'rgba(255, 255, 255, 0.68)',
    accent: '#006fd6',
    soft: '#e8f5fe',
    danger: '#c8102e',
  },
  dark: {
    bg: '#000',
    text: '#e7e9ea',
    muted: '#8b98a5',
    line: '#2f3336',
    edge: '#536471',
    thumb: '#71767b',
    veil: 'rgba(0, 0, 0, 0.66)',
    accent: '#1d9bf0',
    soft: 'rgba(29, 155, 240, 0.14)',
    danger: '#ff6b78',
  },
  dim: {
    bg: '#15202b',
    text: '#f7f9f9',
    muted: '#8b98a5',
    line: '#38444d',
    edge: '#536471',
    thumb: '#8b98a5',
    veil: 'rgba(21, 32, 43, 0.68)',
    accent: '#4db5f9',
    soft: 'rgba(29, 155, 240, 0.16)',
    danger: '#ff7a86',
  },
};

const STYLE = `
  :host { all: initial; }
  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  dialog {
    width: min(600px, calc(100vw - 32px)); max-width: none; max-height: calc(100dvh - 32px);
    margin: auto; padding: 0; border: 0; outline: none; overflow: hidden auto; overscroll-behavior: contain;
    border-radius: 16px; background: var(--bg); color: var(--text);
    box-shadow: 0 0 0 1px var(--line), 0 24px 48px -12px rgba(15, 20, 25, 0.28);
    font: 400 14px/20px ${X_FONT}; font-variant-numeric: tabular-nums;
  }
  dialog[open] { display: flex; flex-direction: column; }
  dialog::backdrop { background: rgba(91, 112, 131, 0.4); }
  button, input { margin: 0; font: inherit; color: inherit; }
  button { padding: 0; border: 0; background: transparent; cursor: pointer; }
  button:disabled { cursor: default; }
  button:focus-visible { outline: 2px solid #1d9bf0; outline-offset: 2px; }
  .hover:hover:not(:disabled) { box-shadow: inset 0 0 0 99px color-mix(in srgb, currentColor 7%, transparent); }
  .small { color: var(--muted); font-size: 13px; line-height: 18px; }

  .head { flex: none; display: flex; align-items: center; justify-content: space-between; padding: 8px 8px 8px 20px; }
  h2 { margin: 0; font-size: 20px; line-height: 26px; font-weight: 800; }
  .close { display: grid; place-items: center; width: 40px; height: 40px; border-radius: 50%; }

  .picker { flex: none; display: flex; align-items: center; gap: 10px; padding: 4px 20px 14px; overflow-x: auto; }
  .picker > span { flex: none; }
  .pick { position: relative; flex: none; width: 80px; height: 45px; border-radius: 8px; overflow: hidden; background: #000; }
  .pick video { display: block; width: 100%; height: 100%; object-fit: contain; opacity: 0.72; }
  .pick span {
    position: absolute; right: 4px; bottom: 4px; padding: 0 5px; border-radius: 4px;
    background: rgba(0, 0, 0, 0.75); color: #fff; font-size: 11px; line-height: 16px; font-weight: 600;
  }
  .pick[aria-pressed="true"] { box-shadow: 0 0 0 2px var(--bg), 0 0 0 4px #1d9bf0; }
  .pick[aria-pressed="true"] video { opacity: 1; }

  .stage { position: relative; flex: 0 1 auto; width: 100%; min-height: 96px; aspect-ratio: 16 / 9; background: #000; color: #fff; }
  .stage[data-tall] { aspect-ratio: 3 / 2; }
  .stage > video { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; }
  .stage:not([data-status="ready"]) > video { opacity: 0.35; }
  .controls { position: absolute; left: 12px; bottom: 12px; display: flex; align-items: center; gap: 8px; }
  .play { display: grid; place-items: center; width: 44px; height: 44px; border-radius: 50%; background: rgba(0, 0, 0, 0.7); }
  .pill { padding: 4px 10px; border-radius: 999px; background: rgba(0, 0, 0, 0.7); font-size: 13px; }
  .now { font-weight: 600; }
  .note { position: absolute; right: 12px; bottom: 20px; }
  .over { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px; text-align: center; }
  .over strong { font-size: 17px; line-height: 24px; }
  .over span { color: #cfd9de; }
  .loading { gap: 12px; }
  .loading svg { animation: spin 0.9s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
  .retry { height: 36px; margin-top: 12px; padding: 0 20px; border: 1px solid #8b98a5; border-radius: 999px; font-weight: 700; }

  .tools { flex: none; display: flex; flex-direction: column; gap: 8px; padding: 20px 20px 0; }
  .track { position: relative; height: 52px; background: var(--line); touch-action: none; user-select: none; cursor: pointer; }
  .strip { position: absolute; inset: 0; display: flex; overflow: hidden; }
  .strip canvas { flex: 1 1 0; min-width: 0; height: 52px; display: block; }
  .veil { position: absolute; top: 0; bottom: 0; background: var(--veil); }
  .before { left: 0; width: var(--a); }
  .after { left: var(--b); right: 0; }
  .range { position: absolute; top: -3px; bottom: -3px; left: var(--a); right: calc(100% - var(--b)); border: solid #1d9bf0; border-width: 3px 0; cursor: grab; }
  .head-line {
    position: absolute; top: 0; bottom: 0; left: var(--t); width: 2px; margin-left: -1px;
    background: #fff; box-shadow: 0 0 0 1px rgba(15, 20, 25, 0.55); pointer-events: none;
  }
  /* 加载中或不支持时没有片段，不显示手柄 */
  .track[data-empty] > * { visibility: hidden; }
  .handle { position: absolute; top: -3px; display: grid; place-items: center; width: 14px; height: 58px; background: #1d9bf0; cursor: ew-resize; touch-action: none; }
  .handle::after { content: ""; width: 2px; height: 18px; border-radius: 1px; background: #fff; }
  .handle-a { left: calc(var(--a) - 14px); border-radius: 6px 0 0 6px; }
  .handle-b { left: var(--b); border-radius: 0 6px 6px 0; }
  .bubble {
    position: absolute; top: -36px; transform: translateX(-50%); padding: 3px 8px; border-radius: 6px;
    background: var(--text); color: var(--bg); font-size: 13px; font-weight: 700; white-space: nowrap; pointer-events: none;
  }
  .ticks { display: flex; justify-content: space-between; color: var(--muted); font-size: 12px; line-height: 16px; }
  .whole { display: flex; align-items: center; gap: 10px; color: var(--muted); font-size: 12px; line-height: 16px; }
  .bar { position: relative; flex: 1; height: 24px; touch-action: none; user-select: none; cursor: pointer; }
  .bar-line { position: absolute; left: 0; right: 0; top: 9px; height: 6px; border-radius: 3px; background: var(--line); }
  .bar-window { position: absolute; top: 6px; left: var(--wl); width: var(--ww); min-width: 12px; height: 12px; border-radius: 6px; background: var(--thumb); cursor: grab; }
  .bar-clip { position: absolute; top: 9px; left: var(--cl); width: var(--cw); min-width: 4px; height: 6px; border-radius: 3px; background: #1d9bf0; pointer-events: none; }

  .fields { flex: none; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px 16px; padding: 16px 20px 0; }
  .times { display: flex; align-items: center; gap: 12px; }
  label { display: flex; align-items: center; gap: 8px; color: var(--muted); font-size: 13px; }
  input {
    width: 76px; height: 36px; padding: 0; border: 1px solid var(--edge); border-radius: 10px;
    background: var(--bg); color: var(--text); font-size: 15px; font-weight: 600; text-align: center;
  }
  input:focus { outline: 2px solid #1d9bf0; outline-offset: -1px; }
  input[aria-invalid="true"] { border-color: var(--danger); outline-color: var(--danger); }
  .chips { display: flex; gap: 6px; }
  .chip { height: 36px; padding: 0 10px; border: 1px solid var(--edge); border-radius: 999px; font-size: 13px; font-weight: 700; white-space: nowrap; }
  .chip[aria-pressed="true"] { border-color: #1d9bf0; background: var(--soft); color: var(--accent); }
  .tools[data-locked], .fields[data-locked] { opacity: 0.4; pointer-events: none; }
  .error { flex: none; min-height: 18px; margin: 6px 20px 0; color: var(--danger); font-size: 13px; line-height: 18px; }

  .foot {
    flex: none; position: sticky; bottom: 0; display: flex; align-items: center; justify-content: space-between; gap: 16px;
    margin-top: 6px; padding: 12px 20px; border-top: 1px solid var(--line); background: var(--bg);
  }
  .summary { display: flex; flex-direction: column; min-width: 0; }
  .summary strong { font-size: 15px; }
  .save { flex: none; height: 44px; padding: 0 24px; border-radius: 999px; background: var(--text); color: var(--bg); font-size: 15px; font-weight: 700; }
  .save:hover { opacity: 0.85; }
  .save:disabled, .save[aria-disabled="true"] { opacity: 0.4; cursor: default; }
  @media (prefers-reduced-motion: reduce) { .loading svg { animation: none; } }
`;

const MARKUP = `
  <div class="head">
    <h2 data-ref="title"></h2>
    <button data-ref="close" class="close hover" type="button">
      <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>
    </button>
  </div>
  <div data-ref="picker" class="picker" role="group" hidden><span data-ref="count" class="small"></span></div>
  <div data-ref="stage" class="stage">
    <video data-ref="video" playsinline preload="auto"></video>
    <div data-ref="controls" class="controls">
      <button data-ref="play" class="play hover" type="button">
        <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path data-ref="playIcon"/></svg>
      </button>
      <span data-ref="now" class="pill now"></span>
    </div>
    <span data-ref="note" class="pill note"></span>
    <div data-ref="loading" class="over loading" role="status">
      <svg aria-hidden="true" width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9" opacity=".3"/><path d="M12 3a9 9 0 0 1 9 9"/></svg>
      <span data-ref="loadingText"></span>
    </div>
    <div data-ref="failed" class="over" role="alert">
      <strong data-ref="failedTitle"></strong>
      <span data-ref="failedHint"></span>
      <button data-ref="retry" class="retry hover" type="button"></button>
    </div>
  </div>
  <div data-ref="tools" class="tools">
    <div data-ref="track" class="track">
      <div data-ref="strip" class="strip" aria-hidden="true"></div>
      <div class="veil before"></div>
      <div class="veil after"></div>
      <div class="range"></div>
      <div class="head-line"></div>
      <button data-ref="handleA" data-drag="start" class="handle handle-a" type="button" role="slider"></button>
      <button data-ref="handleB" data-drag="end" class="handle handle-b" type="button" role="slider"></button>
      <span data-ref="bubble" class="bubble" aria-hidden="true"></span>
    </div>
    <div data-ref="ticks" class="ticks" aria-hidden="true"><span></span><span></span><span></span><span></span><span></span></div>
    <div data-ref="whole" class="whole">
      <span data-ref="wholeText"></span>
      <div data-ref="bar" class="bar">
        <div class="bar-line"></div>
        <button data-ref="barWindow" class="bar-window" type="button" role="slider"></button>
        <div class="bar-clip"></div>
      </div>
      <span data-ref="total"></span>
    </div>
  </div>
  <div data-ref="fields" class="fields">
    <div class="times">
      <label><span data-ref="startText"></span><input data-ref="start" type="text" inputmode="decimal" autocomplete="off"></label>
      <label><span data-ref="endText"></span><input data-ref="end" type="text" inputmode="decimal" autocomplete="off"></label>
    </div>
    <div data-ref="chips" class="chips" role="group"></div>
  </div>
  <p data-ref="error" class="error" aria-live="polite"></p>
  <div class="foot">
    <div class="summary"><strong data-ref="lengthText"></strong><span data-ref="hint" class="small"></span></div>
    <button data-ref="save" class="save" type="button"></button>
  </div>
`;

export const PLAY_ICON =
  'M8 5.2v13.6a.7.7 0 0 0 1.07.59l10.7-6.8a.7.7 0 0 0 0-1.18L9.07 4.61A.7.7 0 0 0 8 5.2z';
export const PAUSE_ICON = 'M7 5h3.5v14H7zM13.5 5H17v14h-3.5z';

type Button = HTMLButtonElement;
export type ClipDialogParts = {
  host: HTMLElement;
  dialog: HTMLDialogElement;
  close: Button;
  picker: HTMLElement;
  count: HTMLElement;
  stage: HTMLElement;
  video: HTMLVideoElement;
  controls: HTMLElement;
  play: Button;
  playIcon: SVGPathElement;
  now: HTMLElement;
  note: HTMLElement;
  loading: HTMLElement;
  failed: HTMLElement;
  failedTitle: HTMLElement;
  failedHint: HTMLElement;
  retry: Button;
  tools: HTMLElement;
  track: HTMLElement;
  strip: HTMLElement;
  handleA: Button;
  handleB: Button;
  bubble: HTMLElement;
  ticks: HTMLElement;
  whole: HTMLElement;
  bar: HTMLElement;
  barWindow: Button;
  total: HTMLElement;
  fields: HTMLElement;
  start: HTMLInputElement;
  end: HTMLInputElement;
  chips: HTMLElement;
  error: HTMLElement;
  lengthText: HTMLElement;
  hint: HTMLElement;
  save: Button;
};

/** 带一个参数的文案先取好模板：弹窗开着时插件更新的话，之后就不能再调 chrome.i18n */
const HOLE = '\u0001';
const fill = (template: string) => (value: string | number) =>
  template.replace(HOLE, () => String(value));

/** 打开弹窗时取一次全部文案 */
export const clipTexts = () => ({
  play: i18n.t('clip.play'),
  pause: i18n.t('clip.pause'),
  looping: i18n.t('clip.looping'),
  muted: i18n.t('clip.muted'),
  failed: i18n.t('clip.failed'),
  failedHint: i18n.t('clip.failedHint'),
  old: i18n.t('clip.old'),
  oldHint: i18n.t('clip.oldHint'),
  nth: fill(i18n.t('clip.nth', [HOLE])),
  seconds: fill(i18n.t('clip.seconds', [HOLE])),
  secondsShort: fill(i18n.t('clip.secondsShort', [HOLE])),
  large: i18n.t('clip.large'),
  spec: i18n.t('clip.spec'),
  wait: i18n.t('clip.wait'),
  format: i18n.t('clip.format'),
  over: fill(i18n.t('clip.over', [HOLE])),
  short: i18n.t('clip.short'),
  long: i18n.t('clip.long', [String(MAX_CLIP_MS / 1000)]),
});

/** 建好弹窗的 DOM（还没放进页面），填上不变的文案 */
export const buildClipDialog = (theme: ThemeKind, videoCount: number): ClipDialogParts => {
  const host = document.createElement('xgs-clip-dialog');
  const root = host.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = STYLE;
  const dialog = document.createElement('dialog');
  // 打开时焦点落在弹窗本身，不预先高亮关闭按钮
  dialog.tabIndex = -1;
  dialog.innerHTML = MARKUP;
  for (const [name, value] of Object.entries(THEMES[theme])) {
    dialog.style.setProperty(`--${name}`, value);
  }
  root.append(style, dialog);

  const refs = Object.fromEntries(
    [...dialog.querySelectorAll('[data-ref]')].map((node) => [node.getAttribute('data-ref'), node]),
  ) as Record<string, HTMLElement>;
  const text = (ref: string, value: string) => {
    (refs[ref] as HTMLElement).textContent = value;
  };
  const label = (ref: string, value: string) => refs[ref]?.setAttribute('aria-label', value);
  const title = i18n.t('clip.title');
  dialog.setAttribute('aria-label', title);
  text('title', title);
  label('close', i18n.t('clip.close'));
  label('picker', i18n.t('clip.pickVideo'));
  text('count', i18n.t('clip.count', [String(videoCount)]));
  text('loadingText', i18n.t('clip.loading'));
  text('retry', i18n.t('clip.retry'));
  text('startText', i18n.t('clip.start'));
  text('endText', i18n.t('clip.end'));
  label('handleA', i18n.t('clip.start'));
  label('handleB', i18n.t('clip.end'));
  label('barWindow', i18n.t('clip.window'));
  text('wholeText', i18n.t('clip.whole'));
  label('chips', i18n.t('clip.length'));
  text('save', i18n.t('clip.save'));
  return { ...refs, host, dialog } as unknown as ClipDialogParts;
};
