// 按钮旁的浮层外壳：右键预设菜单（presetMenu.ts）与视频截取面板（clipPanel.ts）共用，保证两者外观一致。
// 用原生 Popover（popover="auto"）放在按钮自己的 Shadow DOM 里：进入顶层，不被推文卡片的
// overflow 裁掉，也不用和 X 抢 z-index；点外面、按 Esc 关闭由浏览器负责。
// 视觉模仿 X 的下拉菜单，打开时按页面背景色适配浅色 / 暗蓝 / 纯黑主题。

import { X_FONT } from './font';

export type Rect = { top: number; bottom: number; left: number; right: number };
export type Placement = { top: number; left: number; maxHeight: number };

const GAP = 4;
const MARGIN = 8;

/**
 * 菜单位置：默认在按钮下方、右边缘对齐；下方放不下就翻到上方，都放不下取空间大的一侧并限制高度；
 * 左右夹在视口内
 */
export const placeMenu = (
  anchor: Rect,
  size: { width: number; height: number },
  viewport: { width: number; height: number },
): Placement => {
  const below = viewport.height - anchor.bottom - GAP - MARGIN;
  const above = anchor.top - GAP - MARGIN;
  const useBelow = size.height <= below || (size.height > above && below >= above);
  const maxHeight = Math.max(0, useBelow ? below : above);
  const height = Math.min(size.height, maxHeight);
  const left = Math.min(
    Math.max(MARGIN, anchor.right - size.width),
    Math.max(MARGIN, viewport.width - MARGIN - size.width),
  );
  return {
    top: useBelow ? anchor.bottom + GAP : anchor.top - GAP - height,
    left,
    maxHeight,
  };
};

type Theme = {
  bg: string;
  fg: string;
  muted: string;
  hover: string;
  line: string;
  /** 描边按钮的边框，比分隔线深，免得看不出是按钮 */
  outline: string;
  shadow: string;
};

const parseRgb = (color: string): [number, number, number] | null => {
  const m = color.match(/rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)(?:[,\s/]+([\d.]+))?/);
  if (!m || (m[4] !== undefined && Number(m[4]) === 0)) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
};

/** 按 X 的页面背景选主题：白（默认）、暗蓝 rgb(21,32,43)、纯黑。颜色取自 X 自己的菜单（2026-11 实测） */
export const themeFor = (pageBg: string): Theme => {
  const rgb = parseRgb(pageBg);
  const lightness = rgb ? (rgb[0] * 299 + rgb[1] * 587 + rgb[2] * 114) / 1000 : 255;
  if (!rgb || lightness > 128) {
    return {
      bg: '#ffffff',
      fg: 'rgb(15, 20, 25)',
      muted: 'rgb(83, 100, 113)',
      hover: 'rgba(15, 20, 25, 0.04)',
      line: 'rgb(239, 243, 244)',
      outline: 'rgb(207, 217, 222)',
      shadow: 'rgba(101, 119, 134, 0.2) 0 0 15px, rgba(101, 119, 134, 0.15) 0 0 3px 1px',
    };
  }
  const black = rgb[0] + rgb[1] + rgb[2] < 30;
  return {
    bg: black ? '#000000' : 'rgb(21, 32, 43)',
    fg: black ? 'rgb(231, 233, 234)' : 'rgb(247, 249, 249)',
    muted: black ? 'rgb(113, 118, 123)' : 'rgb(139, 152, 165)',
    hover: 'rgba(255, 255, 255, 0.03)',
    line: black ? 'rgb(47, 51, 54)' : 'rgb(56, 68, 77)',
    outline: 'rgb(83, 100, 113)',
    shadow: 'rgba(255, 255, 255, 0.2) 0 0 15px, rgba(255, 255, 255, 0.15) 0 0 3px 1px',
  };
};

export const MENU_STYLE = `
  .menu {
    position: fixed; inset: auto; margin: 0; padding: 0; border: 0; outline: none;
    min-width: 240px; max-width: 320px; overflow: hidden;
    border-radius: 12px; background: var(--m-bg); color: var(--m-fg);
    box-shadow: var(--m-shadow); font-family: var(--m-font);
    opacity: 1; transform: none;
    transition: opacity 0.12s ease-out, transform 0.12s ease-out, display 0.12s allow-discrete, overlay 0.12s allow-discrete;
  }
  @starting-style { .menu:popover-open { opacity: 0; transform: translateY(-4px); } }
  .menu-body { display: flex; flex-direction: column; max-height: inherit; }
  .menu-title { padding: 12px 16px 4px; color: var(--m-muted); font: 700 13px/16px var(--m-font); }
  .menu-list { overflow-y: auto; overscroll-behavior: contain; }
  .item {
    display: grid; grid-template-columns: 1fr auto; gap: 2px 8px; align-items: baseline;
    width: 100%; margin: 0; padding: 10px 16px; border: 0; background: transparent;
    color: inherit; font: inherit; text-align: left; cursor: pointer;
  }
  .item:hover, .item:focus-visible { background: var(--m-hover); outline: none; }
  .item:focus-visible { box-shadow: inset 0 0 0 2px rgb(29, 155, 240); }
  .name { font: 700 15px/20px var(--m-font); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .tag { color: rgb(29, 155, 240); font: 700 12px/20px var(--m-font); }
  .detail { grid-column: 1 / -1; color: var(--m-muted); font: 400 13px/16px var(--m-font); }
  .size-label { display: flex; padding: 8px 16px 0; color: var(--m-muted); font: 700 13px/16px var(--m-font); }
  .size-base { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .size-text { flex: none; white-space: pre; }
  .sizes { display: flex; gap: 8px; padding: 8px 16px 12px; }
  .size {
    flex: 1; margin: 0; padding: 6px 0; border: 1px solid var(--m-outline); border-radius: 999px;
    background: transparent; color: inherit; font: 700 14px/18px var(--m-font); text-align: center;
    white-space: nowrap; cursor: pointer;
  }
  .size:hover, .size:focus-visible { background: var(--m-hover); outline: none; }
  .size:focus-visible { box-shadow: 0 0 0 2px rgb(29, 155, 240); }
  .size[aria-pressed="true"] {
    border-color: rgb(29, 155, 240); background: rgba(29, 155, 240, 0.1); color: rgb(29, 155, 240);
  }
  .step { flex: none; padding-inline: 12px; }
  .clip-start { display: flex; align-items: center; gap: 8px; padding: 6px 16px 8px; }
  .clip-text { flex: 1; min-width: 0; }
  .clip-text .detail { display: block; }
  .sep { height: 1px; margin: 4px 0; background: var(--m-line); }
  .manage { grid-template-columns: 1fr; padding-block: 12px; font: 400 15px/20px var(--m-font); }
  @media (prefers-reduced-motion: reduce) { .menu { transition: none; } }
`;

export const el = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  text?: string,
): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

export type Popover = {
  root: HTMLDivElement;
  /** 填入内容并显示在 anchor 旁；onClose 在关闭或按钮被移除时调用一次 */
  show: (anchor: HTMLElement, body: HTMLElement, onClose?: () => void) => void;
  close: () => void;
  isOpen: () => boolean;
  /**
   * 按钮移除时调用：浮层开着时宿主被移出文档，popover 会被隐藏但不触发 toggle 事件，
   * window 上的 scroll / resize 监听就注销不掉，经内容里的回调一直引用推文。这里无条件清理
   */
  dispose: () => void;
};

/** 在按钮的 shadow 容器里建一个浮层（只建一次，每次打开时重填内容） */
export const createPopover = (
  container: HTMLElement,
  role: 'menu' | 'dialog',
  label: string,
): Popover => {
  const root = el('div', 'menu');
  root.popover = 'auto';
  root.setAttribute('role', role);
  root.setAttribute('aria-label', label);
  root.tabIndex = -1;
  container.append(root);

  let anchorEl: HTMLElement | null = null;
  let closed: (() => void) | undefined;
  const isOpen = () => root.matches(':popover-open');
  const close = () => {
    if (isOpen()) root.hidePopover();
  };
  const onViewportChange = () => close();
  const cleanUp = () => {
    window.removeEventListener('scroll', onViewportChange, true);
    window.removeEventListener('resize', onViewportChange);
    const run = closed;
    closed = undefined;
    run?.();
  };

  // 浮层在推文卡片里：点击、右键不能冒泡到 X，否则会跳转到推文详情页或弹出浏览器菜单
  for (const type of ['click', 'contextmenu', 'pointerdown', 'mousedown'] as const) {
    root.addEventListener(type, (e) => {
      e.stopPropagation();
      if (type === 'contextmenu') e.preventDefault();
    });
  }
  root.addEventListener('toggle', (e) => {
    if ((e as ToggleEvent).newState === 'open') return;
    cleanUp();
    // 焦点还在浮层里（Esc、Tab、选中后）才还给按钮；点外面关闭时焦点已经去了别处
    const shadow = root.getRootNode() as ShadowRoot;
    if (!shadow.activeElement || root.contains(shadow.activeElement)) anchorEl?.focus();
  });

  const show: Popover['show'] = (anchor, body, onClose) => {
    anchorEl = anchor;
    closed = onClose;
    const { bg, fg, muted, hover, line, outline, shadow } = themeFor(
      getComputedStyle(document.body).backgroundColor,
    );
    const vars = { bg, fg, muted, hover, line, outline, shadow, font: X_FONT };
    for (const [name, value] of Object.entries(vars)) root.style.setProperty(`--m-${name}`, value);
    root.replaceChildren(body);

    // 先在屏幕外量尺寸，再定位
    root.style.top = '0px';
    root.style.left = '-9999px';
    root.style.maxHeight = '';
    root.showPopover();
    const size = root.getBoundingClientRect();
    const place = placeMenu(
      anchor.getBoundingClientRect(),
      { width: size.width, height: size.height },
      { width: window.innerWidth, height: window.innerHeight },
    );
    root.style.top = `${place.top}px`;
    root.style.left = `${place.left}px`;
    root.style.maxHeight = `${place.maxHeight}px`;
    window.addEventListener('scroll', onViewportChange, { capture: true, passive: true });
    window.addEventListener('resize', onViewportChange, { passive: true });
  };

  const dispose = () => {
    cleanUp();
    anchorEl = null;
    // 内容里的点击回调引用着推文容器，一并丢掉
    root.replaceChildren();
  };

  return { root, show, close, isOpen, dispose };
};
