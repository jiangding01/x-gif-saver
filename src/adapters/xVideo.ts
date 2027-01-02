// X 普通视频的播放列表地址（F-11）。<video> 的 src 是 blob:，真实地址带随机串、不能按 ID 拼，
// 只在页面自己的 React 数据里有。内容脚本在隔离环境里看不到 React 数据，所以分两半：
//   - 页面环境（entrypoints/x-video.content.ts，world: MAIN）：answerPlaylistAsks 监听询问，读 React 数据作答
//   - 隔离环境（x.content.ts）：askPlaylist 发问并同步拿到回答
// 两边用 <video> 上的自定义事件通信，dispatchEvent 是同步的。页面脚本也能伪造回答，
// 所以地址一律过 parsePlaylistUrl，background 还会再校验一次。
//
// 依赖 X 的内部结构（TECH-DESIGN 风险 R11），改版后读不到时只是视频不出现按钮，GIF 不受影响。

const ASK_EVENT = 'xgs:ask-playlist';
const ANSWER_EVENT = 'xgs:playlist';

/** amplify_video/<id>/pl/x.m3u8；ext_tw_video/<id>/pu/pl/x.m3u8 */
const PLAYLIST_RE =
  /^https:\/\/video\.twimg\.com\/(?:amplify_video|ext_tw_video)\/(\d+)\/(?:[a-z]+\/)?pl\/[A-Za-z0-9_-]+\.m3u8(?:\?[A-Za-z0-9_=&.-]*)?$/;
const POSTER_RE = /\/(?:amplify_video|ext_tw_video)_thumb\/(\d+)\//;

/** 合法的 X 视频主播放列表 → 媒体 ID；其他地址返回 null */
export const parsePlaylistUrl = (url: unknown): string | null =>
  typeof url === 'string' ? (PLAYLIST_RE.exec(url)?.[1] ?? null) : null;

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

/** 播放器组件的 props → 播放列表地址。新版在 content.mediaAssetUrl，旧版在 variants[].src */
const playlistInProps = (props: unknown): string | null => {
  if (typeof props !== 'object' || props === null) return null;
  const { content, variants } = props as { content?: unknown; variants?: unknown };
  const urls: unknown[] = [(content as { mediaAssetUrl?: unknown } | null)?.mediaAssetUrl];
  if (Array.isArray(variants)) urls.push(...variants.map((v) => v?.src));
  return (urls.find((u) => parsePlaylistUrl(u) !== null) as string | undefined) ?? null;
};

/** 在 React 数据里找这个 <video> 的播放列表；直播回放等没有播放列表的返回 null */
export const playlistFromReact = (video: HTMLVideoElement): string | null => {
  // 封面是自动生成的时带媒体 ID，再核对一次；自定义封面没有
  const posterId = POSTER_RE.exec(video.getAttribute('poster') ?? '')?.[1];
  let el: Element | null = video;
  for (let up = 0; el && up <= MAX_DOM_UP; up++, el = el.parentElement) {
    const key = Object.keys(el).find((k) => k.startsWith('__reactFiber$'));
    const fiber = key ? (el as unknown as Record<string, Fiber | null>)[key] : null;
    for (const { memoizedProps } of fiber ? currentPath(fiber).slice(0, MAX_FIBER_UP) : []) {
      const url = playlistInProps(memoizedProps);
      if (url && (!posterId || parsePlaylistUrl(url) === posterId)) return url;
    }
  }
  return null;
};

export const answerPlaylistAsks = (doc: Document): void => {
  // 捕获阶段：询问事件不冒泡，X 自己的监听器收不到
  doc.addEventListener(
    ASK_EVENT,
    (e) => {
      const video = e.target;
      if (!(video instanceof HTMLVideoElement)) return;
      let url: string | null = null;
      try {
        url = playlistFromReact(video);
      } catch {
        // X 的内部结构变了：当作没有播放列表
      }
      if (url) video.dispatchEvent(new CustomEvent(ANSWER_EVENT, { detail: url }));
    },
    true,
  );
};

// ---------- 隔离环境 ----------

/** 问页面环境要播放列表地址；没人回答、地址不合法都返回 null */
export const askPlaylist = (video: HTMLVideoElement): string | null => {
  let url: string | null = null;
  const onAnswer = (e: Event) => {
    const { detail } = e as CustomEvent<unknown>;
    if (parsePlaylistUrl(detail) !== null) url = detail as string;
  };
  video.addEventListener(ANSWER_EVENT, onAnswer);
  video.dispatchEvent(new CustomEvent(ASK_EVENT));
  video.removeEventListener(ANSWER_EVENT, onAnswer);
  return url;
};
