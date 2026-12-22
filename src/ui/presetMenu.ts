// 「存 GIF」按钮的右键预设菜单（ROADMAP M2-3）：选中的预设只用于这一次下载，不改默认。
// 预设下面是几个体积上限（F-3）：点了就用默认预设转换，超出上限时自动压缩。
// 用原生 Popover（popover="auto"）放在按钮自己的 Shadow DOM 里：进入顶层，不被推文卡片的
// overflow 裁掉，也不用和 X 抢 z-index；点外面、按 Esc 关闭由浏览器负责。
// 视觉模仿 X 的下拉菜单，打开时按页面背景色适配浅色 / 暗蓝 / 纯黑主题。

import { i18n } from '#i18n';
import { toMB } from '../core/presets';
import { X_FONT } from './font';

export type MenuItem = { id: string; name: string; detail: string; isDefault: boolean };
export type MenuContent = {
  items: MenuItem[];
  /** 可直接选的体积上限（字节），以及它们起步用的预设名（默认预设） */
  sizes: { baseName: string; bytes: number[] };
};
export type MenuHandlers = {
  onPick: (id: string) => void;
  onPickSize: (bytes: number) => void;
  onManage: () => void;
};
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

/** 键盘在菜单项之间移动：上下循环，Home / End 到两端；其他键返回 null */
export const moveIndex = (current: number, key: string, count: number): number | null => {
  if (count === 0) return null;
  switch (key) {
    case 'ArrowDown':
      return (current + 1) % count;
    case 'ArrowUp':
      return (current - 1 + count) % count;
    case 'Home':
      return 0;
    case 'End':
      return count - 1;
    default:
      return null;
  }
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
  .sep { height: 1px; margin: 4px 0; background: var(--m-line); }
  .manage { grid-template-columns: 1fr; padding-block: 12px; font: 400 15px/20px var(--m-font); }
  @media (prefers-reduced-motion: reduce) { .menu { transition: none; } }
`;

const el = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  text?: string,
): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

export type PresetMenu = {
  /** viaKeyboard：键盘打开时焦点落在默认预设上；鼠标打开时焦点放在菜单本身，不预先高亮任何一项 */
  open: (
    anchor: HTMLElement,
    content: MenuContent,
    handlers: MenuHandlers,
    viaKeyboard: boolean,
  ) => void;
  isOpen: () => boolean;
  /**
   * 按钮移除时调用：菜单开着时宿主被移出文档，popover 会被隐藏但不触发 toggle 事件，
   * window 上的 scroll / resize 监听就注销不掉，经菜单项的回调一直引用推文。这里无条件清理
   */
  dispose: () => void;
};

/** 在按钮的 shadow 容器里建一个菜单（只建一次，每次打开时重填内容） */
export const createPresetMenu = (container: HTMLElement): PresetMenu => {
  const menu = el('div', 'menu');
  menu.popover = 'auto';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', i18n.t('menu.title'));
  menu.tabIndex = -1;
  container.append(menu);

  let anchorEl: HTMLElement | null = null;
  const items = (): HTMLButtonElement[] => [
    ...menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
  ];
  const close = () => {
    if (menu.matches(':popover-open')) menu.hidePopover();
  };
  const onViewportChange = () => close();

  // 菜单在推文卡片里：点击、右键不能冒泡到 X，否则会跳转到推文详情页或弹出浏览器菜单
  for (const type of ['click', 'contextmenu', 'pointerdown', 'mousedown'] as const) {
    menu.addEventListener(type, (e) => {
      e.stopPropagation();
      if (type === 'contextmenu') e.preventDefault();
    });
  }
  menu.addEventListener('keydown', (e) => {
    if (e.key === 'Tab') {
      e.preventDefault();
      close();
      return;
    }
    const active = (menu.getRootNode() as ShadowRoot).activeElement as HTMLButtonElement;
    // 体积上限横排：←→ 在这几个之间循环；↑↓ 仍按所有菜单项的顺序走
    if (active?.classList.contains('size') && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      const sizes = items().filter((i) => i.classList.contains('size'));
      const to = moveIndex(
        sizes.indexOf(active),
        e.key === 'ArrowRight' ? 'ArrowDown' : 'ArrowUp',
        sizes.length,
      );
      e.preventDefault();
      if (to !== null) sizes[to]?.focus();
      return;
    }
    const list = items();
    const index = list.indexOf(active);
    // 焦点不在任何一项上时：↓ 到第一项，↑ 到最后一项
    const next = moveIndex(index < 0 ? (e.key === 'ArrowUp' ? 0 : -1) : index, e.key, list.length);
    if (next === null) return;
    e.preventDefault();
    list[next]?.focus();
  });
  // 鼠标移到哪一项，键盘就从哪一项继续
  menu.addEventListener('pointermove', (e) => {
    const item = (e.target as Element).closest<HTMLButtonElement>('[role="menuitem"]');
    if (item && item !== (menu.getRootNode() as ShadowRoot).activeElement) {
      item.focus({ preventScroll: true });
    }
  });
  menu.addEventListener('toggle', (e) => {
    if ((e as ToggleEvent).newState === 'open') return;
    window.removeEventListener('scroll', onViewportChange, true);
    window.removeEventListener('resize', onViewportChange);
    // 焦点还在菜单里（Esc、Tab、选中后）才还给按钮；点外面关闭时焦点已经去了别处
    const root = menu.getRootNode() as ShadowRoot;
    if (!root.activeElement || menu.contains(root.activeElement)) anchorEl?.focus();
  });

  const open: PresetMenu['open'] = (anchor, { items: list, sizes }, handlers, viaKeyboard) => {
    if (menu.matches(':popover-open')) return;
    anchorEl = anchor;
    const theme = themeFor(getComputedStyle(document.body).backgroundColor);
    menu.style.setProperty('--m-bg', theme.bg);
    menu.style.setProperty('--m-fg', theme.fg);
    menu.style.setProperty('--m-muted', theme.muted);
    menu.style.setProperty('--m-hover', theme.hover);
    menu.style.setProperty('--m-line', theme.line);
    menu.style.setProperty('--m-outline', theme.outline);
    menu.style.setProperty('--m-shadow', theme.shadow);
    menu.style.setProperty('--m-font', X_FONT);

    const pick = (run: () => void) => () => {
      close();
      run();
    };
    const body = el('div', 'menu-body');
    const scroll = el('div', 'menu-list');
    for (const item of list) {
      const button = el('button', 'item');
      button.type = 'button';
      button.tabIndex = -1;
      button.setAttribute('role', 'menuitem');
      button.append(el('span', 'name', item.name));
      if (item.isDefault) button.append(el('span', 'tag', i18n.t('menu.default')));
      button.append(el('span', 'detail', item.detail));
      button.addEventListener(
        'click',
        pick(() => handlers.onPick(item.id)),
      );
      scroll.append(button);
    }
    // 标签写明起步用的预设，免得以为要先选上限、再选预设；名字太长时只截断名字。
    // 每个按钮的 aria-label 已是完整说法，标签不再读一遍
    const sizeText = i18n.t('form.size');
    const label = el('div', 'size-label');
    label.setAttribute('aria-hidden', 'true');
    label.append(
      el('span', 'size-base', sizes.baseName),
      el('span', 'size-text', ` · ${sizeText}`),
    );
    const row = el('div', 'sizes');
    for (const bytes of sizes.bytes) {
      const text = `${toMB(bytes)}MB`;
      const button = el('button', 'size', text);
      button.type = 'button';
      button.tabIndex = -1;
      button.setAttribute('role', 'menuitem');
      button.setAttribute('aria-label', `${sizes.baseName} · ${sizeText} ${text}`);
      button.addEventListener(
        'click',
        pick(() => handlers.onPickSize(bytes)),
      );
      row.append(button);
    }
    // 放在滚动区里：窗口很矮时固定住它会把预设列表挤没
    scroll.append(label, row);
    const manage = el('button', 'item manage', i18n.t('menu.manage'));
    manage.type = 'button';
    manage.tabIndex = -1;
    manage.setAttribute('role', 'menuitem');
    manage.addEventListener('click', pick(handlers.onManage));
    const sep = el('div', 'sep');
    sep.setAttribute('role', 'separator');
    body.append(el('div', 'menu-title', i18n.t('menu.title')), scroll, sep, manage);
    menu.replaceChildren(body);

    // 先在屏幕外量尺寸，再定位
    menu.style.top = '0px';
    menu.style.left = '-9999px';
    menu.style.maxHeight = '';
    menu.showPopover();
    const size = menu.getBoundingClientRect();
    const place = placeMenu(
      anchor.getBoundingClientRect(),
      { width: size.width, height: size.height },
      { width: window.innerWidth, height: window.innerHeight },
    );
    menu.style.top = `${place.top}px`;
    menu.style.left = `${place.left}px`;
    menu.style.maxHeight = `${place.maxHeight}px`;
    window.addEventListener('scroll', onViewportChange, { capture: true, passive: true });
    window.addEventListener('resize', onViewportChange, { passive: true });

    // 键盘打开：焦点落在默认预设上，可直接 Enter；鼠标打开：焦点放在菜单上，方向键从第一项开始
    const defaultIndex = Math.max(
      0,
      list.findIndex((i) => i.isDefault),
    );
    const initial = items()[defaultIndex];
    if (viaKeyboard) initial?.focus({ preventScroll: true });
    else menu.focus({ preventScroll: true });
    initial?.scrollIntoView({ block: 'nearest' });
  };

  const dispose = () => {
    window.removeEventListener('scroll', onViewportChange, true);
    window.removeEventListener('resize', onViewportChange);
    anchorEl = null;
    // 菜单项的点击回调捕获着 content 的 onPick（其中引用推文容器），一并丢掉
    menu.replaceChildren();
  };

  return { open, isOpen: () => menu.matches(':popover-open'), dispose };
};
