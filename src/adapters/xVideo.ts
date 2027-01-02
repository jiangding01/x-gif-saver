// X 普通视频的真实地址（F-11）：播放列表（转换用）与 MP4（截取弹窗预览用）。<video> 的 src 是 blob:，
// 真实地址带随机串、不能按 ID 拼，只在页面自己的 React 数据里有。内容脚本在隔离环境里看不到 React 数据，所以分两半：
//   - 页面环境（entrypoints/x-video.content.ts，world: MAIN）：answerMediaAsks 监听询问，读 React 数据作答
//   - 隔离环境（x.content.ts）：askMedia 发问并同步拿到回答
// 两边用 <video> 上的自定义事件通信，dispatchEvent 是同步的。页面脚本也能伪造回答，
// 所以地址一律过 parsePlaylistUrl / parseMp4Url，background 还会再校验一次播放列表地址。
//
// 依赖 X 的内部结构（TECH-DESIGN 风险 R11），改版后读不到时只是视频不出现按钮，GIF 不受影响。

import { toJobError } from '../core/errors';
import { parseMaster, parseMedia, pickVariant } from '../core/playlist';

const ASK_EVENT = 'xgs:ask-media';
const ANSWER_EVENT = 'xgs:media';

/** amplify_video/<id>/pl/x.m3u8；ext_tw_video/<id>/pu/pl/x.m3u8 */
const PLAYLIST_RE =
  /^https:\/\/video\.twimg\.com\/(?:amplify_video|ext_tw_video)\/(\d+)\/(?:[a-z]+\/)?pl\/[A-Za-z0-9_-]+\.m3u8(?:\?[A-Za-z0-9_=&.-]*)?$/;
/** amplify_video/<id>/vid/avc1/1280x720/x.mp4；早年的没有 avc1 这一层，ext_tw_video 可能多一层 pu */
const MP4_RE =
  /^https:\/\/video\.twimg\.com\/(?:amplify_video|ext_tw_video)\/(\d+)\/(?:[a-z]+\/)?vid\/(?:[a-z0-9]+\/)?(\d+)x(\d+)\/[A-Za-z0-9_-]+\.mp4(?:\?[A-Za-z0-9_=&.-]*)?$/;
const POSTER_RE = /\/(?:amplify_video|ext_tw_video)_thumb\/(\d+)\//;

/** 合法的 X 视频主播放列表 → 媒体 ID；其他地址返回 null */
export const parsePlaylistUrl = (url: unknown): string | null =>
  typeof url === 'string' ? (PLAYLIST_RE.exec(url)?.[1] ?? null) : null;

/** 弹窗里预览用的 MP4；宽高取自地址，加载前就能定画面区的比例 */
export type Preview = { url: string; width: number; height: number };
export type VideoMedia = { mediaId: string; playlistUrl: string; preview: Preview | null };

/** 弹窗画面区最宽 600px：预览取最长边不低于它的最小一档 */
const MIN_PREVIEW_SIDE = 600;

const parseMp4Url = (url: unknown): (Preview & { mediaId: string }) | null => {
  const m = typeof url === 'string' ? MP4_RE.exec(url) : null;
  const [width, height] = [Number(m?.[2]), Number(m?.[3])];
  return m && width > 0 && height > 0
    ? { url: url as string, mediaId: m[1] as string, width, height }
    : null;
};

/** 从候选 MP4 里挑预览用的那一档；地址不合法、不属于这个视频的都不要 */
export const pickPreview = (urls: readonly unknown[], mediaId: string): Preview | null => {
  const side = (p: Preview) => Math.max(p.width, p.height);
  const sorted = urls
    .map(parseMp4Url)
    .filter((p) => p !== null)
    .filter((p) => p.mediaId === mediaId)
    .sort((a, b) => side(a) - side(b));
  const best = sorted.find((p) => side(p) >= MIN_PREVIEW_SIDE) ?? sorted.at(-1);
  return best ? { url: best.url, width: best.width, height: best.height } : null;
};

// ---------- 页面环境 ----------

type Fiber = {
  memoizedProps?: unknown;
  return?: Fiber | null;
  alternate?: Fiber | null;
  child?: Fiber | null;
  sibling?: Fiber | null;
  stateNode?: unknown;
};

/**
 * 从这个组件到根的当前版本，由近到远。React 每个组件留有新旧两份数据，DOM 上挂的可能是旧的那份
 * （播放器组件换视频时，旧的那份还是上一个视频的地址），所以从根的 current 往下逐层核对哪份在用。
 * 结构对不上时退回 DOM 上挂的这一份
 */
const currentPath = (fiber: Fiber): Fiber[] => {
  const path: Fiber[] = [];
  for (let f: Fiber | null | undefined = fiber; f; f = f.return) path.push(f);
  const root = path.at(-1)?.stateNode as { current?: Fiber } | null | undefined;
  let current = root?.current;
  if (!current) return path;
  const live = [current];
  for (const next of path.slice(0, -1).reverse()) {
    let child: Fiber | null | undefined = current.child;
    while (child && child !== next && child !== next.alternate) child = child.sibling;
    if (!child) return path;
    live.unshift(child);
    current = child;
  }
  return live;
};

/** 从 <video> 往上找几层 DOM、每层往上找几层组件：实测新版 1/3、旧版 2/2，留余量 */
const MAX_DOM_UP = 4;
const MAX_FIBER_UP = 8;

/** 页面环境的回答：播放列表，以及同一份数据里的 MP4（各档清晰度） */
export type MediaUrls = { playlistUrl: string; mp4Urls: string[] };

/**
 * 播放器组件的 props → 地址。旧版都在 variants[].src；
 * 新版播放列表在 content.mediaAssetUrl，MP4 在与 content 并列的 progressiveSrc（只有一档）
 */
const urlsInProps = (props: unknown): MediaUrls | null => {
  if (typeof props !== 'object' || props === null) return null;
  const { content, progressiveSrc, variants } = props as Record<string, unknown>;
  const { mediaAssetUrl } = (content ?? {}) as { mediaAssetUrl?: unknown };
  const urls: unknown[] = [mediaAssetUrl, progressiveSrc];
  if (Array.isArray(variants)) urls.push(...variants.map((v) => v?.src));
  const playlistUrl = urls.find((u) => parsePlaylistUrl(u) !== null) as string | undefined;
  if (!playlistUrl) return null;
  return { playlistUrl, mp4Urls: urls.filter((u) => parseMp4Url(u) !== null) as string[] };
};

/** 在 React 数据里找这个 <video> 的地址；直播回放等没有播放列表的返回 null */
export const mediaFromReact = (video: HTMLVideoElement): MediaUrls | null => {
  // 封面是自动生成的时带媒体 ID，再核对一次；自定义封面没有
  const posterId = POSTER_RE.exec(video.getAttribute('poster') ?? '')?.[1];
  let el: Element | null = video;
  for (let up = 0; el && up <= MAX_DOM_UP; up++, el = el.parentElement) {
    const key = Object.keys(el).find((k) => k.startsWith('__reactFiber$'));
    const fiber = key ? (el as unknown as Record<string, Fiber | null>)[key] : null;
    for (const { memoizedProps } of fiber ? currentPath(fiber).slice(0, MAX_FIBER_UP) : []) {
      const urls = urlsInProps(memoizedProps);
      if (urls && (!posterId || parsePlaylistUrl(urls.playlistUrl) === posterId)) return urls;
    }
  }
  return null;
};

export const answerMediaAsks = (doc: Document): void => {
  // 捕获阶段：询问事件不冒泡，X 自己的监听器收不到
  doc.addEventListener(
    ASK_EVENT,
    (e) => {
      const video = e.target;
      if (!(video instanceof HTMLVideoElement)) return;
      let urls: MediaUrls | null = null;
      try {
        urls = mediaFromReact(video);
      } catch {
        // X 的内部结构变了：当作没有播放列表
      }
      // 两个环境之间只传字符串，不依赖浏览器怎么转换对象
      if (urls) {
        video.dispatchEvent(new CustomEvent(ANSWER_EVENT, { detail: JSON.stringify(urls) }));
      }
    },
    true,
  );
};

// ---------- 隔离环境 ----------

const readAnswer = (detail: unknown): VideoMedia | null => {
  let answer: Partial<Record<keyof MediaUrls, unknown>> | null = null;
  try {
    answer = typeof detail === 'string' ? JSON.parse(detail) : null;
  } catch {
    // 页面脚本伪造的回答
  }
  const mediaId = parsePlaylistUrl(answer?.playlistUrl);
  if (!answer || !mediaId) return null;
  const mp4Urls = Array.isArray(answer.mp4Urls) ? answer.mp4Urls : [];
  return {
    mediaId,
    playlistUrl: answer.playlistUrl as string,
    preview: pickPreview(mp4Urls, mediaId),
  };
};

/** 问页面环境要视频的真实地址；没人回答、地址不合法都返回 null */
export const askMedia = (video: HTMLVideoElement): VideoMedia | null => {
  let media: VideoMedia | null = null;
  const onAnswer = (e: Event) => {
    media = readAnswer((e as CustomEvent<unknown>).detail) ?? media;
  };
  video.addEventListener(ANSWER_EVENT, onAnswer);
  video.dispatchEvent(new CustomEvent(ASK_EVENT));
  video.removeEventListener(ANSWER_EVENT, onAnswer);
  return media;
};

/**
 * 是不是早年的 TS 分段视频：能播放但转不了，弹窗一打开就要说明，不能等用户选好片段保存时才失败。
 * 查不出来（网络问题等）时当作支持，真有问题保存时会报错
 */
export const isOldVideo = async (playlistUrl: string, signal: AbortSignal): Promise<boolean> => {
  const read = async (url: string) => (await fetch(url, { signal })).text();
  try {
    const variant = pickVariant(parseMaster(await read(playlistUrl), playlistUrl));
    if (variant) parseMedia(await read(variant.url), variant.url);
    return false;
  } catch (err) {
    return toJobError(err).code === 'oldVideo';
  }
};
