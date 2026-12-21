// 关闭设置页时「要写入什么」的纯函数，不依赖 WXT，便于单测。

import type { Settings } from '../../core/types';

export type SettingsChange = (latest: Settings) => Settings;

/**
 * 以 base 为起点依次套用修改，返回要写入的新设置；没有变化（或没有起点）返回 null。
 * 每个修改单独 try/catch，抛错的跳过（例如重复套用 addPreset 会因重名校验抛错）。
 */
export const computeExitWrite = (
  base: Settings | null,
  changes: readonly SettingsChange[],
): Settings | null => {
  if (base === null) return null;
  let next = base;
  for (const change of changes) {
    try {
      next = change(next);
    } catch {
      // 跳过这一个修改
    }
  }
  return next === base ? null : next;
};

/**
 * 关页时交给 chrome.storage.sync.set 的内容：值与版本元数据（@wxt-dev/storage 的 `<键>$`，形如 { v }）一起写。
 * 只写值的话，从没经 settingsItem 写过的用户没有元数据，WXT 读取时按第 1 版处理，
 * 以后版本升级会把已是新结构的数据再迁移一遍
 */
export const exitWritePayload = (
  key: string,
  version: number,
  next: Settings,
): Record<string, unknown> => ({ [key]: next, [`${key}$`]: { v: version } });
