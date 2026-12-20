// 推文 ID → 页面上的「存 GIF」按钮（时间线、弹窗里可能各有一个），用于按推文刷新按钮状态。
// X 虚拟滚动会直接摘掉滚出视野的推文，按钮不会收到任何通知；登记表若一直留着它们，
// 失效按钮会越积越多，「有没有按钮可显示状态」的判断也会算错。
// 所以每次查询都只返回宿主仍在文档里的按钮，失效的顺手 remove() 并移出；content 每轮扫描再整体清理一次。
// 纯逻辑，不依赖 WXT，便于单测。

/** 登记表需要的按钮能力：WXT 的 ShadowRootContentScriptUi 满足 */
export type Tracked = { shadowHost: { isConnected: boolean }; remove: () => void };

export type ButtonRegistry<T extends Tracked> = {
  add: (tweetId: string, ui: T) => void;
  /** 该推文仍在页面上的按钮；顺手丢弃失效的 */
  live: (tweetId: string) => T[];
  hasLive: (tweetId: string) => boolean;
  /** 清理所有失效按钮，返回清理数量 */
  prune: () => number;
  /** 从表里移除指定按钮（不调用 remove，由调用方自己移除） */
  drop: (ui: T) => void;
};

export const createButtonRegistry = <T extends Tracked>(): ButtonRegistry<T> => {
  const byTweet = new Map<string, Set<T>>();

  const discard = (ui: T) => {
    try {
      ui.remove();
    } catch {
      // 扩展失效后 WXT 的 remove 可能抛错：不能因此中断其余按钮的清理
    }
  };

  /** 丢弃该推文的失效按钮，返回清理数量；集合空了就删掉键 */
  const sweep = (tweetId: string, set: Set<T>): number => {
    let removed = 0;
    for (const ui of set) {
      if (ui.shadowHost.isConnected) continue;
      set.delete(ui);
      discard(ui);
      removed++;
    }
    if (set.size === 0) byTweet.delete(tweetId);
    return removed;
  };

  const live = (tweetId: string): T[] => {
    const set = byTweet.get(tweetId);
    if (!set) return [];
    sweep(tweetId, set);
    return [...set];
  };

  return {
    add: (tweetId, ui) => {
      const set = byTweet.get(tweetId) ?? new Set<T>();
      set.add(ui);
      byTweet.set(tweetId, set);
    },
    live,
    hasLive: (tweetId) => live(tweetId).length > 0,
    prune: () => {
      let removed = 0;
      for (const [tweetId, set] of byTweet) removed += sweep(tweetId, set);
      return removed;
    },
    drop: (ui) => {
      for (const [tweetId, set] of byTweet) {
        if (!set.delete(ui)) continue;
        if (set.size === 0) byTweet.delete(tweetId);
        return;
      }
    },
  };
};
