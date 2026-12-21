// 空闲计时（Q2-1）：offscreen 文档用它在空闲一段时间后请 background 关闭自己。
// 计时放在 offscreen 里：Service Worker 的定时器会随它被回收而丢失，alarms 需要新权限。
// 定时器经参数注入，单测用假定时器。

export type IdleTimer = {
  /** 状态变化后调用：取消已有的计时，当前空闲则重新开始计时 */
  touch: () => void;
  stop: () => void;
};

export const createIdleTimer = <H>(options: {
  delayMs: number;
  isIdle: () => boolean;
  onIdle: () => void;
  setTimer: (fn: () => void, ms: number) => H;
  clearTimer: (handle: H) => void;
}): IdleTimer => {
  const { delayMs, isIdle, onIdle, setTimer, clearTimer } = options;
  let handle: { value: H } | null = null;

  const stop = () => {
    if (!handle) return;
    clearTimer(handle.value);
    handle = null;
  };

  const touch = () => {
    stop();
    if (!isIdle()) return;
    handle = {
      value: setTimer(() => {
        handle = null;
        if (!isIdle()) return;
        onIdle();
        // background 可能因为还有事要做而不关闭：继续计时，到点再问一次
        touch();
      }, delayMs),
    };
  };

  return { touch, stop };
};
