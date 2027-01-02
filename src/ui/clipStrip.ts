// 截取弹窗时间轴上的缩略图（F-11）：用一个不显示的 <video> 依次跳到各个时间点，画到小画布上。
// 不读像素，所以不需要跨域许可。

const CELLS = 8;

export type ClipStrip = {
  setSource: (url: string | null) => void;
  /** 画 [fromMs, fromMs + lengthMs)；上一次没画完的直接作废 */
  draw: (fromMs: number, lengthMs: number) => void;
  dispose: () => void;
};

const once = (video: HTMLVideoElement, type: string): Promise<void> =>
  new Promise((resolve, reject) => {
    video.addEventListener(type, () => resolve(), { once: true });
    video.addEventListener('error', reject, { once: true });
  });

/** 取画面中间、比例与格子相同的一块铺满格子 */
const paint = (canvas: HTMLCanvasElement, video: HTMLVideoElement): void => {
  const { clientWidth, clientHeight } = canvas;
  const { videoWidth, videoHeight } = video;
  if (clientWidth === 0 || videoWidth === 0) return;
  canvas.width = Math.round(clientWidth * devicePixelRatio);
  canvas.height = Math.round(clientHeight * devicePixelRatio);
  const scale = Math.max(clientWidth / videoWidth, clientHeight / videoHeight);
  const [w, h] = [clientWidth / scale, clientHeight / scale];
  canvas
    .getContext('2d')
    ?.drawImage(
      video,
      (videoWidth - w) / 2,
      (videoHeight - h) / 2,
      w,
      h,
      0,
      0,
      canvas.width,
      canvas.height,
    );
};

export const createClipStrip = (box: HTMLElement): ClipStrip => {
  const video = document.createElement('video');
  video.muted = true;
  video.preload = 'auto';
  const cells = Array.from({ length: CELLS }, () => document.createElement('canvas'));
  box.append(...cells);
  /** 每次重画加一：还在等跳转的旧任务据此作废 */
  let current = 0;

  const setSource: ClipStrip['setSource'] = (url) => {
    current++;
    for (const cell of cells) cell.width = 0;
    if (url) video.src = url;
    else video.removeAttribute('src');
    video.load();
  };
  const run = async (fromMs: number, lengthMs: number) => {
    const id = ++current;
    if (video.readyState < HTMLMediaElement.HAVE_METADATA) await once(video, 'loadedmetadata');
    for (const [i, cell] of cells.entries()) {
      if (id !== current) return;
      const seeked = once(video, 'seeked');
      video.currentTime = (fromMs + ((i + 0.5) * lengthMs) / CELLS) / 1000;
      await seeked;
      if (id !== current) return;
      paint(cell, video);
    }
  };
  return {
    setSource,
    // 缩略图只帮着找位置，画不出来就留空
    draw: (fromMs, lengthMs) => void run(fromMs, lengthMs).catch(() => {}),
    dispose: () => setSource(null),
  };
};
