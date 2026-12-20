import { describe, expect, it, vi } from 'vitest';
import { createButtonRegistry } from './registry';

const fakeButton = (connected = true, removeThrows = false) => {
  const ui = {
    shadowHost: { isConnected: connected },
    remove: vi.fn(() => {
      if (removeThrows) throw new Error('Extension context invalidated');
    }),
  };
  return ui;
};

describe('createButtonRegistry', () => {
  it('登记后按推文取回；不同推文互不影响', () => {
    const reg = createButtonRegistry<ReturnType<typeof fakeButton>>();
    const a1 = fakeButton();
    const a2 = fakeButton();
    const b = fakeButton();
    reg.add('A', a1);
    reg.add('A', a2);
    reg.add('B', b);
    expect(reg.live('A')).toEqual([a1, a2]);
    expect(reg.live('B')).toEqual([b]);
    expect(reg.live('C')).toEqual([]);
    expect(reg.hasLive('C')).toBe(false);
  });

  it('live / hasLive 只算仍在文档里的按钮，失效的被 remove() 并移出', () => {
    const reg = createButtonRegistry<ReturnType<typeof fakeButton>>();
    const alive = fakeButton();
    const gone = fakeButton();
    reg.add('A', alive);
    reg.add('A', gone);
    gone.shadowHost.isConnected = false;
    expect(reg.live('A')).toEqual([alive]);
    expect(gone.remove).toHaveBeenCalledTimes(1);
    expect(alive.remove).not.toHaveBeenCalled();
    // 已移出，不会重复 remove
    reg.live('A');
    expect(gone.remove).toHaveBeenCalledTimes(1);

    alive.shadowHost.isConnected = false;
    expect(reg.hasLive('A')).toBe(false);
    expect(alive.remove).toHaveBeenCalledTimes(1);
  });

  it('prune 清理所有推文的失效按钮，返回数量；空集合的键被删除', () => {
    const reg = createButtonRegistry<ReturnType<typeof fakeButton>>();
    const a = fakeButton(false);
    const b1 = fakeButton(false);
    const b2 = fakeButton();
    reg.add('A', a);
    reg.add('B', b1);
    reg.add('B', b2);
    expect(reg.prune()).toBe(2);
    expect(reg.prune()).toBe(0);
    expect(reg.live('A')).toEqual([]);
    expect(reg.live('B')).toEqual([b2]);
    // A 的键已删除：之后再登记从空集合开始
    const a2 = fakeButton();
    reg.add('A', a2);
    expect(reg.live('A')).toEqual([a2]);
  });

  it('remove() 抛错不中断其余按钮的清理', () => {
    const reg = createButtonRegistry<ReturnType<typeof fakeButton>>();
    const bad = fakeButton(false, true);
    const other = fakeButton(false);
    reg.add('A', bad);
    reg.add('A', other);
    reg.add('B', fakeButton(false, true));
    expect(reg.prune()).toBe(3);
    expect(other.remove).toHaveBeenCalledTimes(1);
    expect(reg.hasLive('A')).toBe(false);
  });

  it('drop 只移出、不调用 remove；空集合的键被删除', () => {
    const reg = createButtonRegistry<ReturnType<typeof fakeButton>>();
    const a = fakeButton();
    const b = fakeButton();
    reg.add('A', a);
    reg.add('A', b);
    reg.drop(a);
    expect(reg.live('A')).toEqual([b]);
    reg.drop(b);
    expect(reg.hasLive('A')).toBe(false);
    expect(a.remove).not.toHaveBeenCalled();
    expect(b.remove).not.toHaveBeenCalled();
    // 不在表里的按钮：忽略
    reg.drop(fakeButton());
    expect(reg.prune()).toBe(0);
  });
});
