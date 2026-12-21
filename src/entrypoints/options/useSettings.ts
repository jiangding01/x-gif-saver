// 设置页的数据层：订阅存储变化，所有写入都「读最新值 → 套用纯函数 → 写回」。
// 不拿组件 state 里的旧值去写：多个标签页同时打开设置页，或将来 M2-2 的文件名区块写同一个存储项时，
// 用旧值整份覆盖会把别处的修改冲掉。

import { useEffect, useState } from 'react';
import { browser } from '#imports';
import { SETTINGS_STORAGE_KEY, SETTINGS_VERSION, settingsItem } from '../../core/settings';
import type { Settings } from '../../core/types';
import { computeExitWrite, exitWritePayload, type SettingsChange } from './exitWrite';

/** 本页已知的最新设置：读到、watch 到、本页写成功时更新；页面还没读到设置时为 null */
let latestKnown: Settings | null = null;
/** 已交给 mutateSettings、还没写成功的修改函数（防抖或 blur 已交出、读取那一跳还没回来的修改在这里） */
const unsettled = new Set<SettingsChange>();
/** 各编辑区块登记的「还没交出去的修改」 */
const exitGetters = new Set<() => SettingsChange | null>();

/** 编辑区块登记「现在还没交出去的修改」（没有就返回 null），返回注销函数 */
export const registerExitChange = (get: () => SettingsChange | null): (() => void) => {
  exitGetters.add(get);
  return () => {
    exitGetters.delete(get);
  };
};

// 这是「写设置一律用 mutateSettings」的唯一例外。
// 原因：关闭标签页时页面即将销毁，mutateSettings「读 → 改 → 写」的两跳异步来不及执行，
//   只有 pagehide 里同步发起的单次写入能送达（不 await、不先读）。
// 限制：直接以本页已知的最新值为起点整份写入，多个标签页同时在改时，
//   可能覆盖另一页最近 400ms 内的写入。
// 值与版本元数据（`settings$`）一起写，见 exitWritePayload；watch 基于 onChanged，照常触发。
const writeOnExit = () => {
  const changes: SettingsChange[] = [...unsettled];
  for (const get of exitGetters) {
    try {
      const change = get();
      if (change) changes.push(change);
    } catch {
      // 登记方出错不影响其他区块
    }
  }
  const next = computeExitWrite(latestKnown, changes);
  if (next === null) return;
  latestKnown = next;
  void browser.storage.sync.set(exitWritePayload(SETTINGS_STORAGE_KEY, SETTINGS_VERSION, next));
};
if (typeof window !== 'undefined') window.addEventListener('pagehide', writeOnExit);

export const useSettings = (): Settings | null => {
  const [settings, setSettings] = useState<Settings | null>(null);
  useEffect(() => {
    let alive = true;
    void settingsItem.getValue().then((value) => {
      latestKnown = value;
      if (alive) setSettings(value);
    });
    const unwatch = settingsItem.watch((value) => {
      latestKnown = value;
      setSettings(value);
    });
    return () => {
      alive = false;
      unwatch();
    };
  }, []);
  return settings;
};

/** 本页的写入排成队串行执行：连点两个选项时，第二次一定读到第一次写入后的值 */
let queue: Promise<void> = Promise.resolve();

/** 读最新设置、套用修改、写回；修改函数返回原对象时不写 */
export const mutateSettings = (change: (latest: Settings) => Settings): Promise<void> => {
  unsettled.add(change);
  const run = queue.then(async () => {
    const latest = await settingsItem.getValue();
    const next = change(latest);
    if (next !== latest) await settingsItem.setValue(next);
    latestKnown = next;
  });
  const settle = () => {
    unsettled.delete(change);
  };
  run.then(settle, settle);
  queue = run.catch(() => {});
  return run;
};
