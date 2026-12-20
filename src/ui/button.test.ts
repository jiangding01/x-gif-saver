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

const { mountSaveButton } = await import('./button');
const { createPresetMenu } = await import('./presetMenu');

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
  const items = [{ id: 'a', name: 'A', detail: '', isDefault: true }];

  it('菜单开着时 dispose：scroll / resize 监听移除，菜单内容（含 onPick 回调）清空', () => {
    const container = document.createElement('div');
    const anchor = document.createElement('button');
    document.body.replaceChildren(container, anchor);
    const added = vi.spyOn(window, 'addEventListener');
    const removed = vi.spyOn(window, 'removeEventListener');
    const menu = createPresetMenu(container);
    const onPick = vi.fn();
    menu.open(anchor, items, { onPick, onManage: vi.fn() }, false);
    expect(menu.isOpen()).toBe(true);
    const listener = added.mock.calls.find(([type]) => type === 'scroll')?.[1];
    expect(listener).toBeTypeOf('function');

    menu.dispose();
    expect(removed).toHaveBeenCalledWith('scroll', listener, true);
    expect(removed).toHaveBeenCalledWith('resize', listener);
    expect(container.querySelector('.menu')?.childElementCount).toBe(0);
    expect(container.querySelector('.item')).toBeNull();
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
