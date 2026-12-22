// @vitest-environment happy-dom
// 按钮移除后清空对推文 DOM 与回调的引用（Q1-1）：WXT 的 createShadowRootUi 把内部 remove 留在 ctx 上，
// 那个闭包经 options 能到达 anchor 与 onMount 里的回调。这里用假的 createShadowRootUi 记下 options，
// 检查移除后经 options 再也到不了操作栏和回调。真实的内存回收只能靠 DevTools 堆快照手动验收
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Options = {
  anchor: () => Element | null;
  onMount: (container: HTMLElement) => unknown;
  onRemove?: (mounted: unknown) => void;
};
const captured: { options: Options | null } = { options: null };

vi.mock('#imports', () => ({
  createShadowRootUi: async (_ctx: unknown, options: Options) => {
    captured.options = options;
    const shadowHost = document.createElement('xgs-save-button');
    const uiContainer = document.createElement('div');
    shadowHost.append(uiContainer);
    let mounted: unknown;
    return {
      shadowHost,
      uiContainer,
      mount: () => {
        // 与 WXT 一致：每次 mount 都重新解析 anchor
        const anchor = options.anchor();
        if (!anchor) throw new Error('could not find anchor element');
        anchor.append(shadowHost);
        mounted = options.onMount(uiContainer);
      },
      remove: () => {
        // 与 WXT 一致：先 onRemove，再摘掉宿主
        options.onRemove?.(mounted);
        shadowHost.remove();
        uiContainer.replaceChildren();
        mounted = undefined;
      },
      get mounted() {
        return mounted;
      },
    };
  },
}));

const { mountSaveButton, requestMenuAt } = await import('./button');
const { createPresetMenu } = await import('./presetMenu');

// 与 content script 一致：右键在 window 捕获阶段交给按钮
window.addEventListener('contextmenu', requestMenuAt, true);

// happy-dom 没有 popover API：补一个最小实现，只够菜单打开、关闭与 :popover-open 判断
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

describe('mountSaveButton：移除后不再引用推文 DOM', () => {
  beforeEach(() => {
    document.body.innerHTML = '<article><div role="group"></div></article>';
    captured.options = null;
  });

  it('挂到操作栏末尾；点击、右键经回调处理', async () => {
    const actionBar = document.querySelector('[role="group"]') as Element;
    const onClick = vi.fn();
    const onContextMenu = vi.fn(() => true);
    const ui = await mountSaveButton({} as never, actionBar, onClick, onContextMenu);
    expect(ui.shadowHost.parentElement).toBe(actionBar);
    const button = ui.mounted?.button as HTMLButtonElement;
    button.click();
    expect(onClick).toHaveBeenCalledTimes(1);
    const menuEvent = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    button.dispatchEvent(menuEvent);
    expect(onContextMenu).toHaveBeenCalledTimes(1);
    // 由我们处理（打开预设菜单）：拦下浏览器原生菜单
    expect(menuEvent.defaultPrevented).toBe(true);
  });

  it('remove 之后 anchor 解析为空，按钮上的监听不再调用回调', async () => {
    const actionBar = document.querySelector('[role="group"]') as Element;
    const onClick = vi.fn();
    const onContextMenu = vi.fn(() => true);
    const ui = await mountSaveButton({} as never, actionBar, onClick, onContextMenu);
    const button = ui.mounted?.button as HTMLButtonElement;
    ui.remove();
    expect(ui.shadowHost.isConnected).toBe(false);
    expect(captured.options?.anchor()).toBeNull();
    // 即使有人还拿着按钮元素并触发事件，也到不了回调（回调里捕获着推文容器）
    button.click();
    const menuEvent = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    button.dispatchEvent(menuEvent);
    expect(onClick).not.toHaveBeenCalled();
    expect(onContextMenu).not.toHaveBeenCalled();
    // 已移除时不拦截，浏览器原生菜单照常出现
    expect(menuEvent.defaultPrevented).toBe(false);
  });
});

describe('PresetMenu.dispose：按钮移除时注销菜单的 window 监听', () => {
  const content = {
    items: [{ id: 'a', name: 'A', detail: '', isDefault: true }],
    sizes: { baseName: 'A', bytes: [1024 * 1024] },
  };

  it('菜单开着时 dispose：scroll / resize 监听移除，菜单内容（含 onPick 回调）清空', () => {
    const container = document.createElement('div');
    const anchor = document.createElement('button');
    document.body.replaceChildren(container, anchor);
    const added = vi.spyOn(window, 'addEventListener');
    const removed = vi.spyOn(window, 'removeEventListener');
    const menu = createPresetMenu(container);
    const onPick = vi.fn();
    menu.open(anchor, content, { onPick, onPickSize: vi.fn(), onManage: vi.fn() }, false);
    expect(menu.isOpen()).toBe(true);
    const listener = added.mock.calls.find(([type]) => type === 'scroll')?.[1];
    expect(listener).toBeTypeOf('function');

    menu.dispose();
    expect(removed).toHaveBeenCalledWith('scroll', listener, true);
    expect(removed).toHaveBeenCalledWith('resize', listener);
    expect(container.querySelector('.menu')?.childElementCount).toBe(0);
    expect(container.querySelector('[role="menuitem"]')).toBeNull();
    added.mockRestore();
    removed.mockRestore();
  });

  it('按钮 remove 时调用菜单的 dispose', async () => {
    const actionBar = document.createElement('div');
    document.body.replaceChildren(actionBar);
    const ui = await mountSaveButton(
      {} as never,
      actionBar,
      vi.fn(),
      vi.fn(() => true),
    );
    const parts = ui.mounted;
    if (!parts) throw new Error('not mounted');
    const dispose = vi.spyOn(parts.menu, 'dispose');
    ui.remove();
    expect(dispose).toHaveBeenCalledTimes(1);
  });
});

describe('PresetMenu：直接选体积上限（F-3）', () => {
  const MB = 1024 * 1024;
  const openMenu = (viaKeyboard = true) => {
    const container = document.createElement('div');
    const anchor = document.createElement('button');
    document.body.replaceChildren(container, anchor);
    const handlers = { onPick: vi.fn(), onPickSize: vi.fn(), onManage: vi.fn() };
    const menu = createPresetMenu(container);
    menu.open(
      anchor,
      {
        items: [
          { id: 'a', name: 'Original', detail: '', isDefault: false },
          { id: 'b', name: 'Balanced', detail: '', isDefault: true },
        ],
        sizes: { baseName: 'Balanced', bytes: [0.5 * MB, MB, 2 * MB] },
      },
      handlers,
      viaKeyboard,
    );
    const press = (key: string) => {
      const target = document.activeElement ?? container;
      target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
      return document.activeElement?.textContent;
    };
    const sizes = [...container.querySelectorAll<HTMLButtonElement>('.size')];
    return { container, menu, handlers, press, sizes };
  };

  it('标签写明起步用的预设，点击回传字节数并关闭菜单', () => {
    const { container, menu, handlers, sizes } = openMenu();
    expect(container.querySelector('.size-label')?.textContent).toBe('Balanced · File size up to');
    expect(sizes.map((b) => b.textContent)).toEqual(['0.5MB', '1MB', '2MB']);
    expect(sizes[0]?.getAttribute('aria-label')).toBe('Balanced · File size up to 0.5MB');
    sizes[0]?.click();
    expect(handlers.onPickSize).toHaveBeenCalledExactlyOnceWith(0.5 * MB);
    expect(handlers.onPick).not.toHaveBeenCalled();
    expect(menu.isOpen()).toBe(false);
  });

  it('↑↓ 按预设、上限、管理预设的顺序走；←→ 只在上限之间循环', () => {
    const { press } = openMenu();
    expect(document.activeElement?.textContent).toContain('Balanced');
    // 焦点在预设上时 ←→ 不处理
    expect(press('ArrowRight')).toContain('Balanced');
    expect(press('ArrowDown')).toBe('0.5MB');
    expect(press('ArrowLeft')).toBe('2MB');
    expect(press('ArrowRight')).toBe('0.5MB');
    expect(press('ArrowRight')).toBe('1MB');
    expect(press('ArrowDown')).toBe('2MB');
    expect(press('ArrowDown')).toBe('Manage presets…');
    expect(press('ArrowUp')).toBe('2MB');
  });
});
