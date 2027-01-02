// 普通视频的截取弹窗（F-11）：拖时间轴或输入起止点选片段，原视频静音循环预览，点「保存为 GIF」只转这一段。
// 推文有多个视频时在顶部切换，各自保留选好的片段。结构与样式在 clipDialogView.ts，时间计算在 core/timeline.ts。
//
// 挂在 document.body 下而不是推文的按钮里：X 刷新列表摘掉推文时弹窗不会跟着消失。
// 弹窗里的事件全部不冒泡到 X，否则点击会跳到推文详情页、按键会触发 X 的快捷键（2027-01-02 实测）。
// 每次打开都新建、关闭就整个移除，不留对推文的引用。

import type { Preview } from '../adapters/xVideo';
import {
  CLIP_LENGTHS_MS,
  CLIP_STEP_MS,
  type ClipRange,
  DEFAULT_CLIP_MS,
  formatExact,
  formatTime,
  LARGE_CLIP_MS,
  parseTime,
} from '../core/clip';
import {
  type ClipError,
  checkTyped,
  createTimeline,
  moveClip,
  moveEnd,
  moveStart,
  moveWindow,
  select,
  setLength,
  settleWindow,
  type Timeline,
  windowLength,
} from '../core/timeline';
import { buildClipDialog, clipTexts, PAUSE_ICON, PLAY_ICON } from './clipDialogView';
import { createClipStrip } from './clipStrip';
import { el, themeKindOf } from './popover';

export type ClipVideo = {
  playlistUrl: string;
  /** 没有 MP4 时无法预览，显示加载失败 */
  preview: Preview | null;
  poster: string;
  /** 推文里的播放器停在哪，默认从这里开始截 */
  currentMs: number;
  /** 推文里的播放器还没加载时不知道 */
  durationMs: number | null;
};

export type ClipRequest = {
  videos: ClipVideo[];
  /** 先打开哪一个 */
  active: number;
  /** 先选中这一段（失败后重试），只用于 active 那个视频 */
  initial?: ClipRange;
  onSave: (index: number, range: ClipRange) => void;
  /** 关闭时调用一次，先于 onSave */
  onClose: () => void;
};

export type ClipDialog = {
  /** 已经开着时忽略 */
  open: (request: ClipRequest) => void;
  /** 关闭并移除（插件失效时） */
  remove: () => void;
};

/** 查视频是不是早年的格式；adapters/xVideo.ts 的 isOldVideo */
export type CheckOld = (playlistUrl: string, signal: AbortSignal) => Promise<boolean>;

const BLOCKED_EVENTS = [
  'click',
  'dblclick',
  'auxclick',
  'contextmenu',
  'pointerdown',
  'pointerup',
  'mousedown',
  'mouseup',
  'keydown',
  'keyup',
  'keypress',
  'wheel',
  'copy',
  'cut',
  'paste',
] as const;
/** 查格式最多等这么久，查不出来就当作支持 */
const CHECK_TIMEOUT_MS = 5000;
/** 「全片」条用方向键每次移动多少 */
const WINDOW_STEP_MS = 5000;
/** 竖版和方形视频用更高的画面区；有一个就全用，切换时按钮位置不跳 */
const TALL_RATIO = 1.2;
const KEY_DIRECTION: Record<string, number> = {
  ArrowLeft: -1,
  ArrowDown: -1,
  ArrowRight: 1,
  ArrowUp: 1,
};

type DragKind = 'start' | 'end' | 'clip' | 'window';
type Drag = { kind: DragKind; x: number; msPerPx: number; from: Timeline };

/** 弹窗的一次打开；返回关闭函数 */
const openClipDialog = (request: ClipRequest, checkOld: CheckOld, onClosed: () => void) => {
  const { videos } = request;
  const many = videos.length > 1;
  const texts = clipTexts();
  const ui = buildClipDialog(
    themeKindOf(getComputedStyle(document.body).backgroundColor),
    videos.length,
  );
  const { dialog, video } = ui;
  // 写在 HTML 里的 muted 属性对已创建的元素不起作用
  video.muted = true;
  const strip = createClipStrip(ui.strip);
  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;

  let index = request.active;
  let status: 'loading' | 'ready' | 'failed' | 'old' = 'loading';
  let timeline: Timeline | null = null;
  /** 切走的视频选好的片段 */
  const kept = new Map<number, Timeline>();
  let loading = new AbortController();
  let playing = false;
  let frame = 0;
  /** 播放头位置：拖动时是目标位置，不等视频跳到 */
  let headMs = 0;
  let pendingSeek: number | null = null;
  let drag: Drag | null = null;
  /** 输入框里还没生效的内容；null 表示没改 */
  let typedStart: string | null = null;
  let typedEnd: string | null = null;
  let error: { code: ClipError; field: 'start' | 'end' } | null = null;
  let drawn = '';

  const active = () => videos[index] as ClipVideo;

  // ---------- 显示 ----------

  const errorText = (code: ClipError): string =>
    code === 'over' ? texts.over(formatExact(timeline?.totalMs ?? 0)) : texts[code];

  const renderHead = () => {
    ui.now.textContent = formatExact(headMs);
    if (!timeline) return;
    const { windowMs, startMs, endMs, totalMs } = timeline;
    const at = Math.min(endMs, Math.max(startMs, headMs));
    ui.track.style.setProperty('--t', `${((at - windowMs) / windowLength(totalMs)) * 100}%`);
  };

  const renderTimeline = (t: Timeline) => {
    const shown = windowLength(t.totalMs);
    const percent = (ms: number, of: number) => `${(ms / of) * 100}%`;
    const a = percent(t.startMs - t.windowMs, shown);
    const b = percent(t.endMs - t.windowMs, shown);
    ui.track.style.setProperty('--a', a);
    ui.track.style.setProperty('--b', b);
    for (const [handle, ms] of [
      [ui.handleA, t.startMs],
      [ui.handleB, t.endMs],
    ] as const) {
      handle.setAttribute('aria-valuemin', '0');
      handle.setAttribute('aria-valuemax', String(t.totalMs / 1000));
      handle.setAttribute('aria-valuenow', String(ms / 1000));
      handle.setAttribute('aria-valuetext', formatExact(ms));
    }
    for (const [i, tick] of [...ui.ticks.children].entries()) {
      const ms = t.windowMs + (i * shown) / 4;
      // 只有几秒的视频按整秒显示会重复
      tick.textContent = shown < 4000 ? formatExact(ms) : formatTime(ms);
    }
    const kind = drag?.kind;
    ui.bubble.hidden = !kind || kind === 'window';
    const bubbleAt =
      kind === 'end'
        ? b
        : kind === 'clip'
          ? percent((t.startMs + t.endMs) / 2 - t.windowMs, shown)
          : a;
    ui.bubble.textContent =
      kind === 'end'
        ? formatExact(t.endMs)
        : kind === 'clip'
          ? `${formatExact(t.startMs)} – ${formatExact(t.endMs)}`
          : formatExact(t.startMs);
    // 弹窗会裁掉超出的部分：气泡最多伸到时间轴外 16px（两侧留白 20px）
    const edge = `${ui.bubble.offsetWidth / 2 - 16}px`;
    ui.bubble.style.left = `clamp(${edge}, ${bubbleAt}, calc(100% - ${edge}))`;
    ui.whole.hidden = t.totalMs <= shown;
    ui.total.textContent = formatTime(t.totalMs);
    ui.bar.style.setProperty('--wl', percent(t.windowMs, t.totalMs));
    ui.bar.style.setProperty('--ww', percent(shown, t.totalMs));
    ui.bar.style.setProperty('--cl', percent(t.startMs, t.totalMs));
    ui.bar.style.setProperty('--cw', percent(t.endMs - t.startMs, t.totalMs));
    ui.barWindow.setAttribute('aria-valuemin', '0');
    ui.barWindow.setAttribute('aria-valuemax', String((t.totalMs - shown) / 1000));
    ui.barWindow.setAttribute('aria-valuenow', String(t.windowMs / 1000));
    ui.barWindow.setAttribute(
      'aria-valuetext',
      `${formatTime(t.windowMs)} – ${formatTime(t.windowMs + shown)}`,
    );
  };

  const render = () => {
    const ready = status === 'ready' && timeline !== null;
    const length = timeline ? timeline.endMs - timeline.startMs : 0;
    ui.stage.dataset.status = status;
    ui.controls.hidden = !ready;
    ui.note.hidden = !ready;
    ui.note.textContent = playing ? texts.looping : texts.muted;
    ui.play.setAttribute('aria-label', playing ? texts.pause : texts.play);
    ui.playIcon.setAttribute('d', playing ? PAUSE_ICON : PLAY_ICON);
    ui.loading.hidden = status !== 'loading';
    ui.failed.hidden = status !== 'failed' && status !== 'old';
    // 没有预览地址时重试也没用
    const canRetry = status === 'failed' && active().preview !== null;
    ui.failedTitle.textContent = status === 'old' ? texts.old : texts.failed;
    ui.failedHint.textContent = status === 'old' ? texts.oldHint : canRetry ? texts.failedHint : '';
    ui.retry.hidden = !canRetry;

    for (const box of [ui.tools, ui.fields]) box.toggleAttribute('data-locked', !ready);
    for (const node of [ui.handleA, ui.handleB, ui.barWindow, ui.start, ui.end]) {
      node.disabled = !ready;
    }
    ui.track.toggleAttribute('data-empty', !timeline);
    if (timeline) renderTimeline(timeline);
    else {
      ui.whole.hidden = true;
      ui.bubble.hidden = true;
      for (const tick of ui.ticks.children) tick.textContent = '';
    }
    ui.start.value = typedStart ?? (timeline ? formatExact(timeline.startMs) : '');
    ui.end.value = typedEnd ?? (timeline ? formatExact(timeline.endMs) : '');
    ui.start.setAttribute('aria-invalid', String(error?.field === 'start'));
    ui.end.setAttribute('aria-invalid', String(error?.field === 'end'));
    for (const [i, chip] of ([...ui.chips.children] as HTMLButtonElement[]).entries()) {
      const ms = CLIP_LENGTHS_MS[i] as number;
      chip.hidden = timeline !== null && ms > timeline.totalMs;
      chip.disabled = !ready;
      chip.setAttribute('aria-pressed', String(ready && ms === length));
    }
    const message = error ? errorText(error.code) : '';
    if (ui.error.textContent !== message) ui.error.textContent = message;

    const ok = ready && !error;
    const name = many ? `${texts.nth(index + 1)} · ` : '';
    ui.lengthText.textContent = name + (ok ? texts.seconds((length / 1000).toFixed(1)) : '–');
    ui.hint.textContent =
      status === 'old'
        ? ''
        : !ready
          ? texts.wait
          : length > LARGE_CLIP_MS
            ? texts.large
            : texts.spec;
    // 输入有误时只标成不可用、不真的禁用：正要点它的时候被禁用，焦点会掉到页面上
    ui.save.disabled = !ready;
    ui.save.setAttribute('aria-disabled', String(!ok));
    for (const [i, pick] of [...ui.picker.querySelectorAll('.pick')].entries()) {
      pick.setAttribute('aria-pressed', String(i === index));
    }
    renderHead();

    // 拖动过程中不重画缩略图，松手后再画
    if (!ready || !timeline || drag) return;
    const key = `${index}:${timeline.windowMs}`;
    if (key === drawn) return;
    drawn = key;
    strip.draw(timeline.windowMs, windowLength(timeline.totalMs));
  };

  // ---------- 预览播放 ----------

  /** 上一次跳转还没完成时只记下最新位置，拖动时不会排队跳很多次 */
  const seek = (ms: number) => {
    headMs = ms;
    if (video.seeking) pendingSeek = ms;
    else {
      pendingSeek = null;
      video.currentTime = ms / 1000;
    }
  };
  video.addEventListener('seeked', () => {
    const next = pendingSeek;
    pendingSeek = null;
    if (next !== null) video.currentTime = next / 1000;
  });

  const stop = () => {
    playing = false;
    cancelAnimationFrame(frame);
    video.pause();
  };
  const resume = () =>
    void video.play().catch((err: unknown) => {
      // 随后又调了 pause() 或换了视频，不是播放失败
      if (err instanceof Error && err.name === 'AbortError') return;
      stop();
      render();
    });
  const tick = () => {
    if (!playing || !timeline) return;
    if (!video.seeking && pendingSeek === null) {
      const now = video.currentTime * 1000;
      if (now >= timeline.endMs || video.ended) {
        seek(timeline.startMs);
        // 播到视频结尾会自动暂停
        if (video.paused) resume();
      } else headMs = now;
    }
    renderHead();
    frame = requestAnimationFrame(tick);
  };
  /** @param fromHere 暂停后继续：停在片段里时从原处接着放，否则从头 */
  const play = (fromHere = false) => {
    if (!timeline || status !== 'ready') return;
    const { startMs, endMs } = timeline;
    if (!fromHere || headMs < startMs || headMs >= endMs - CLIP_STEP_MS) seek(startMs);
    playing = true;
    resume();
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(tick);
    render();
  };

  /** 换了片段：清掉没生效的输入 */
  const apply = (next: Timeline, showMs = next.startMs) => {
    timeline = next;
    typedStart = null;
    typedEnd = null;
    error = null;
    seek(showMs);
    render();
  };
  /** 片段选定后自动循环预览；用户要求减少动态效果时停在起点 */
  const settle = () => {
    if (calm) {
      stop();
      if (timeline) seek(timeline.startMs);
      render();
    } else play();
  };

  // ---------- 加载 ----------

  /**
   * 焦点所在的按钮被隐藏或禁用时，焦点会掉到页面上，之后的按键全部传给 X，要收回弹窗。
   * 只在加载状态变化后调用：放进 render() 会在输入框失去焦点时抢走正要移动的焦点
   */
  const keepFocus = () => {
    if (!dialog.open) return;
    const focused = ui.host.shadowRoot?.activeElement;
    if (!focused || focused.matches(':disabled') || focused.closest('[hidden]')) {
      dialog.focus({ preventScroll: true });
    }
  };

  const load = () => {
    loading.abort();
    loading = new AbortController();
    const { signal } = loading;
    stop();
    const which = index;
    const { preview, playlistUrl, currentMs } = active();
    timeline = kept.get(which) ?? null;
    status = 'loading';
    typedStart = null;
    typedEnd = null;
    error = null;
    pendingSeek = null;
    drawn = '';
    headMs = 0;
    const finish = (next: typeof status) => {
      if (signal.aborted || status === 'old') return;
      status = next;
      render();
      keepFocus();
    };
    const old = checkOld(
      playlistUrl,
      AbortSignal.any([signal, AbortSignal.timeout(CHECK_TIMEOUT_MS)]),
    );
    void old.then((yes) => yes && finish('old'));
    strip.setSource(preview?.url ?? null);
    if (!preview) {
      video.removeAttribute('src');
      video.load();
      finish('failed');
      return;
    }
    render();
    keepFocus();
    const loaded = new Promise<void>((resolve, reject) => {
      video.addEventListener('loadeddata', () => resolve(), { once: true, signal });
      video.addEventListener(
        'error',
        () => {
          reject(new Error('load failed'));
          // 预览中途断网：不处理的话画面会一直卡住。正在拖的也就此结束
          if (status !== 'ready') return;
          drag = null;
          stop();
          finish('failed');
        },
        { once: true, signal },
      );
    });
    video.src = preview.url;
    video.load();
    Promise.all([loaded, old]).then(
      ([, isOld]) => {
        if (signal.aborted || isOld) return;
        // 等播放列表检查期间视频又出错了
        if (video.error) return finish('failed');
        const wanted =
          which === request.active && request.initial
            ? request.initial
            : { startMs: currentMs, lengthMs: DEFAULT_CLIP_MS };
        timeline ??= createTimeline(video.duration * 1000, wanted);
        seek(timeline.startMs);
        finish('ready');
      },
      () => finish('failed'),
    );
  };

  // ---------- 关闭 ----------

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    loading.abort();
    stop();
    // 先关闭再移除：浏览器在 close() 里把焦点还给原来的按钮
    if (dialog.open) dialog.close();
    ui.host.remove();
    strip.dispose();
    // 去掉地址才会停止下载
    for (const v of dialog.querySelectorAll('video')) {
      v.removeAttribute('src');
      v.load();
    }
    onClosed();
    request.onClose();
  };

  // ---------- 交互 ----------

  for (const type of BLOCKED_EVENTS) dialog.addEventListener(type, (e) => e.stopPropagation());
  dialog.addEventListener('close', close);
  ui.close.addEventListener('click', close);

  /** 点在弹窗外的遮罩上：遮罩的事件目标也是 dialog，只能按位置区分 */
  const onBackdrop = (e: MouseEvent): boolean => {
    if (e.target !== dialog) return false;
    const box = dialog.getBoundingClientRect();
    return (
      e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom
    );
  };
  // 按下和松开都在遮罩上才关：从弹窗里拖到外面松手不算
  let pressedOutside = false;
  dialog.addEventListener('pointerdown', (e) => {
    pressedOutside = onBackdrop(e);
  });
  dialog.addEventListener('click', (e) => {
    if (pressedOutside && onBackdrop(e)) close();
  });
  // 右键菜单里的「保存为 GIF」找的是 GIF，对预览视频没用；输入框保留粘贴
  dialog.addEventListener('contextmenu', (e) => {
    if (!(e.target instanceof HTMLInputElement)) e.preventDefault();
  });
  // 滚轮和空格不带动后面的页面
  dialog.addEventListener(
    'wheel',
    (e) => {
      const scrollable = dialog.scrollHeight > dialog.clientHeight && !onBackdrop(e);
      if (!scrollable && !ui.picker.contains(e.target as Node)) e.preventDefault();
    },
    { passive: false },
  );
  dialog.addEventListener('keydown', (e) => {
    if (e.key === ' ' && e.target === dialog) e.preventDefault();
  });

  ui.play.addEventListener('click', () => {
    if (!playing) play(true);
    else {
      stop();
      render();
    }
  });
  ui.retry.addEventListener('click', () => {
    // 片段留着；出错时还没生效的输入，合法就先生效
    commit(false);
    if (timeline) kept.set(index, timeline);
    load();
  });

  const grab = (kind: DragKind, e: PointerEvent, box: HTMLElement, from: Timeline) => {
    stop();
    box.setPointerCapture(e.pointerId);
    const shown = kind === 'window' ? from.totalMs : windowLength(from.totalMs);
    drag = { kind, x: e.clientX, msPerPx: shown / box.getBoundingClientRect().width, from };
    apply(from, kind === 'end' ? from.endMs : from.startMs);
  };
  const msAt = (e: PointerEvent, box: HTMLElement, lengthMs: number): number => {
    const { left, width } = box.getBoundingClientRect();
    return ((e.clientX - left) / width) * lengthMs;
  };
  ui.track.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !timeline) return;
    // 不让浏览器选中文字或拖图；焦点要自己给，方便接着用方向键微调
    e.preventDefault();
    const handle = (e.target as Element).closest<HTMLButtonElement>('[data-drag]');
    handle?.focus({ preventScroll: true });
    if (handle) {
      grab(handle.dataset.drag as DragKind, e, ui.track, timeline);
      return;
    }
    // 点在片段外：片段先移到这里，再接着拖
    const at = timeline.windowMs + msAt(e, ui.track, windowLength(timeline.totalMs));
    const inside = at >= timeline.startMs && at <= timeline.endMs;
    grab('clip', e, ui.track, inside ? timeline : moveClip(timeline, at));
  });
  ui.bar.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !timeline) return;
    e.preventDefault();
    ui.barWindow.focus({ preventScroll: true });
    const shown = windowLength(timeline.totalMs);
    const at = msAt(e, ui.bar, timeline.totalMs);
    const inside = at >= timeline.windowMs && at <= timeline.windowMs + shown;
    grab('window', e, ui.bar, inside ? timeline : moveWindow(timeline, at - shown / 2));
  });
  const onDrag = (e: PointerEvent) => {
    if (!drag) return;
    const { kind, from } = drag;
    const by = (e.clientX - drag.x) * drag.msPerPx;
    switch (kind) {
      case 'start':
        apply(moveStart(from, from.startMs + by));
        return;
      case 'end': {
        const next = moveEnd(from, from.endMs + by);
        apply(next, next.endMs);
        return;
      }
      case 'clip':
        apply(moveClip(from, from.startMs + by));
        return;
      case 'window':
        apply(moveWindow(from, from.windowMs + by));
    }
  };
  const onDrop = () => {
    if (!drag || !timeline) return;
    const { kind } = drag;
    drag = null;
    if (kind !== 'window') timeline = settleWindow(timeline);
    settle();
  };
  for (const box of [ui.track, ui.bar]) {
    box.addEventListener('pointermove', onDrag);
    box.addEventListener('pointerup', onDrop);
    box.addEventListener('pointercancel', onDrop);
  }

  /** 方向键微调；已经顶到时间轴边缘时先把时间轴居中再移 */
  const nudge = (move: (t: Timeline, by: number) => Timeline, step: number, atEnd = false) => {
    return (e: KeyboardEvent) => {
      const direction = KEY_DIRECTION[e.key];
      if (!direction || !timeline) return;
      e.preventDefault();
      stop();
      const by = direction * (e.shiftKey ? 1000 : step);
      let next = move(timeline, by);
      if (next.startMs === timeline.startMs && next.endMs === timeline.endMs) {
        next = move(settleWindow(timeline), by);
      }
      apply(next, atEnd ? next.endMs : next.startMs);
    };
  };
  ui.handleA.addEventListener(
    'keydown',
    nudge((t, by) => moveStart(t, t.startMs + by), CLIP_STEP_MS),
  );
  ui.handleB.addEventListener(
    'keydown',
    nudge((t, by) => moveEnd(t, t.endMs + by), CLIP_STEP_MS, true),
  );
  ui.barWindow.addEventListener('keydown', (e) => {
    const direction = KEY_DIRECTION[e.key];
    if (!direction || !timeline) return;
    e.preventDefault();
    stop();
    apply(moveWindow(timeline, timeline.windowMs + direction * WINDOW_STEP_MS));
  });

  /** 输入的起止点生效：不合法时停下并说明，合法就选中并预览。返回现在能不能保存 */
  const commit = (preview = true): boolean => {
    if (!timeline) return false;
    if (typedStart === null && typedEnd === null) return !error;
    const ms = (text: string | null) => (text === null ? null : (parseTime(text) ?? Number.NaN));
    const typed = checkTyped(timeline, ms(typedStart), ms(typedEnd));
    if (!typed.ok) {
      stop();
      error = { code: typed.error, field: typed.field };
      render();
      return false;
    }
    apply(select(timeline, typed.startMs, typed.endMs));
    if (preview) settle();
    return true;
  };
  const onType = () => {
    // 与显示的一样就当没改：失去焦点时不会重新播放
    const read = (input: HTMLInputElement, ms: number) =>
      input.value === formatExact(ms) ? null : input.value;
    if (!timeline) return;
    typedStart = read(ui.start, timeline.startMs);
    typedEnd = read(ui.end, timeline.endMs);
    error = null;
    render();
  };
  for (const input of [ui.start, ui.end]) {
    input.addEventListener('input', onType);
    input.addEventListener('blur', (e) => {
      // 接着要点播放按钮时不自动播放，否则那次点击会变成暂停
      if (!closed) commit(e.relatedTarget !== ui.play);
    });
    input.addEventListener('keydown', (e) => {
      // 输入法选词时的回车不算
      if (e.key === 'Enter' && !e.isComposing) commit();
    });
  }

  for (const ms of CLIP_LENGTHS_MS) {
    const chip = el('button', 'chip hover', texts.secondsShort(ms / 1000));
    chip.type = 'button';
    chip.setAttribute('aria-label', texts.seconds(ms / 1000));
    chip.addEventListener('click', () => {
      if (!timeline) return;
      apply(setLength(timeline, ms));
      settle();
    });
    ui.chips.append(chip);
  }

  ui.save.addEventListener('click', () => {
    if (!commit(false) || !timeline) {
      // 焦点回到填错的那个输入框
      (error?.field === 'start' ? ui.start : ui.end).focus();
      return;
    }
    const range = { startMs: timeline.startMs, lengthMs: timeline.endMs - timeline.startMs };
    const which = index;
    close();
    request.onSave(which, range);
  });

  // ---------- 多个视频 ----------

  if (many) {
    ui.picker.hidden = false;
    for (const [i, item] of videos.entries()) {
      const pick = el('button', 'pick');
      pick.type = 'button';
      const thumb = document.createElement('video');
      thumb.muted = true;
      thumb.preload = 'metadata';
      if (item.poster) thumb.poster = item.poster;
      const length = el('span', '');
      const showLength = (ms: number | null) => {
        length.hidden = ms === null;
        length.textContent = ms === null ? '' : formatTime(ms);
        pick.setAttribute('aria-label', `${texts.nth(i + 1)} ${length.textContent}`.trim());
      };
      showLength(item.durationMs);
      if (item.durationMs === null) {
        thumb.addEventListener('loadedmetadata', () => showLength(thumb.duration * 1000));
      }
      if (item.preview) thumb.src = item.preview.url;
      pick.append(thumb, length);
      pick.addEventListener('click', () => {
        if (i === index) return;
        if (timeline) kept.set(index, timeline);
        index = i;
        load();
      });
      ui.picker.append(pick);
    }
  }
  const isTall = ({ preview }: ClipVideo) =>
    preview !== null && preview.width / preview.height < TALL_RATIO;
  ui.stage.toggleAttribute('data-tall', videos.some(isTall));

  document.body.append(ui.host);
  dialog.showModal();
  dialog.focus({ preventScroll: true });
  load();
  return close;
};

export const createClipDialog = (checkOld: CheckOld): ClipDialog => {
  let close: (() => void) | null = null;
  return {
    open: (request) => {
      close ??= openClipDialog(request, checkOld, () => {
        close = null;
      });
    },
    remove: () => close?.(),
  };
};
