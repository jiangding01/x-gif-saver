// 「存 GIF」按钮的右键预设菜单（ROADMAP M2-3）：选中的预设只用于这一次下载，不改默认。
// 预设下面是几个体积上限（F-3）：点了就用默认预设转换，超出上限时自动压缩。
// 推文里还有普通视频时，多一项「截取视频片段…」（F-11）。
// 外壳（定位、主题、关闭）在 popover.ts。

import { i18n } from '#i18n';
import { toMB } from '../core/presets';
import { createPopover, el } from './popover';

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
  /** 推文里同时有普通视频时才有：打开截取弹窗 */
  onClip?: () => void;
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

export type PresetMenu = {
  /** viaKeyboard：键盘打开时焦点落在默认预设上；鼠标打开时焦点放在菜单本身，不预先高亮任何一项 */
  open: (
    anchor: HTMLElement,
    content: MenuContent,
    handlers: MenuHandlers,
    viaKeyboard: boolean,
  ) => void;
  isOpen: () => boolean;
  /** 按钮移除时调用，见 Popover.dispose */
  dispose: () => void;
};

/** 在按钮的 shadow 容器里建一个菜单（只建一次，每次打开时重填内容） */
export const createPresetMenu = (container: HTMLElement): PresetMenu => {
  const popover = createPopover(container, i18n.t('menu.title'));
  const { root: menu, close, isOpen } = popover;
  const items = (): HTMLButtonElement[] => [
    ...menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
  ];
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

  const open: PresetMenu['open'] = (anchor, { items: list, sizes }, handlers, viaKeyboard) => {
    if (isOpen()) return;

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
    body.append(el('div', 'menu-title', i18n.t('menu.title')), scroll);
    /** 分隔线 + 一项打开别的界面的命令 */
    const addCommand = (text: string, run: () => void) => {
      const sep = el('div', 'sep');
      sep.setAttribute('role', 'separator');
      const button = el('button', 'item command', text);
      button.type = 'button';
      button.tabIndex = -1;
      button.setAttribute('role', 'menuitem');
      button.addEventListener('click', pick(run));
      body.append(sep, button);
    };
    if (handlers.onClip) addCommand(i18n.t('menu.clip'), handlers.onClip);
    addCommand(i18n.t('menu.manage'), handlers.onManage);
    popover.show(anchor, body);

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

  return { open, isOpen, dispose: popover.dispose };
};
