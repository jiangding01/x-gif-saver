// X（Twitter）站点适配器：在推文卡片里找出「属于这条推文自己的」GIF。
//
// 识别依据是媒体地址而不是样式类名（X 的 r-xxxx 类名会变）：
//   GIF 视频：https://video.twimg.com/tweet_video/<mediaId>.mp4
//   GIF 封面：https://pbs.twimg.com/tweet_video_thumb/<mediaId>.jpg
//   普通视频是 blob: / amplify_video / ext_tw_video，不会命中。
// 懒加载时 <video> 可能还没有 src，此时用 poster 推导 mp4 地址。
//
// X 同时在线两套网页（2027-01-01 实测，TECH-DESIGN 风险 R2），两套都要支持：
//   旧版：元素带 data-testid，时间戳是 <a><time>
//   新版：没有 data-testid 和 <time>，改用 data-engagement-action / data-slot / data-href；封面地址没有扩展名

import { MAX_CLIP_MS } from '../core/clip';
import type { Numbering } from '../core/messages';
import { type GifSource, isVideoSource, type JobSource, type VideoSource } from '../core/types';
import { parsePlaylistUrl, type VideoMedia } from './xVideo';

const GIF_MP4_RE = /^https:\/\/video\.twimg\.com\/tweet_video\/([A-Za-z0-9_-]+)\.mp4(?:[?#]|$)/;
const GIF_POSTER_RE =
  /^https:\/\/pbs\.twimg\.com\/tweet_video_thumb\/([A-Za-z0-9_-]+)(?:\.[a-z]+)?(?:[?#]|$)/;
const STATUS_HREF_RE = /^\/([A-Za-z0-9_]{1,15})\/status\/(\d+)(?:[/?#]|$)/;

/** 旧版推文带 data-testid="tweet"；新版 article 没有 data-testid */
export const TWEET_SELECTOR = 'article[data-testid="tweet"], article:not([data-testid])';
/** 推文底部操作栏（回复/转发/点赞/书签所在的那一排），用「含回复按钮」与其他 group 区分 */
const ACTION_BAR_SELECTOR = '[role="group"]';
const REPLY_SELECTOR = '[data-testid="reply"], [data-engagement-action="reply"]';
/** 被引用推文（quote tweet）的卡片，新旧版都是它；新版卡片里还嵌着一个 article（TECH-DESIGN 风险 R2） */
const QUOTE_SELECTOR = 'div[role="link"]';
/** 大图浏览弹窗 */
const MODAL_SELECTOR = '[role="dialog"][aria-modal="true"]';

/** 一个可挂按钮的位置：container 用于去重，actionBar 是按钮挂载点 */
export type GifTarget = {
  container: Element;
  actionBar: Element;
  sources: GifSource[];
};

/** 推文自己的一个普通视频 */
export type OwnVideo = VideoMedia & { el: HTMLVideoElement };

/** 推文自己的普通视频（F-11）；同时带 GIF 时按钮走 GifTarget，视频从右键菜单截取 */
export type VideoTarget = {
  container: Element;
  actionBar: Element;
  author: string;
  tweetId: string;
  videos: OwnVideo[];
};

export type Target = GifTarget | VideoTarget;

export const isVideoTarget = (target: Target): target is VideoTarget => 'videos' in target;

/** <video> → 真实地址；由内容脚本传入（adapters/xVideo.ts 的 askMedia） */
export type MediaOf = (video: HTMLVideoElement) => VideoMedia | null;

export const mp4UrlFor = (mediaId: string): string =>
  `https://video.twimg.com/tweet_video/${mediaId}.mp4`;

const MEDIA_ID_RE = /^[A-Za-z0-9_-]+$/;

/**
 * background 收到 content 传来的 GIF 后调用（Q2-5）：只认媒体 ID，视频地址由这里按 ID 重新拼，
 * 不使用 content 给的 mp4Url。媒体 ID 不合法（可能被拼进其他地址）返回 null
 */
export const normalizeSource = (source: JobSource): JobSource | null => {
  if (isVideoSource(source)) return normalizeVideo(source);
  return typeof source.mediaId === 'string' && MEDIA_ID_RE.test(source.mediaId)
    ? { ...source, mp4Url: mp4UrlFor(source.mediaId) }
    : null;
};

/** 视频地址带随机串，没法自己拼：只接受 video.twimg.com 的播放列表，且与媒体 ID 一致；时长不超过上限 */
const normalizeVideo = (source: VideoSource): VideoSource | null =>
  parsePlaylistUrl(source.playlistUrl) === source.mediaId &&
  Number.isFinite(source.startMs) &&
  source.startMs >= 0 &&
  source.lengthMs > 0 &&
  source.lengthMs <= MAX_CLIP_MS
    ? source
    : null;

/** 从 <video> 的 src / poster 解析 GIF 媒体 ID；不是 GIF 返回 null */
export const gifMediaIdFrom = (src: string | null, poster: string | null): string | null =>
  (src && GIF_MP4_RE.exec(src)?.[1]) || (poster && GIF_POSTER_RE.exec(poster)?.[1]) || null;

/** 解析 /<author>/status/<tweetId> 形式的链接 */
export const parseStatusHref = (href: string): { author: string; tweetId: string } | null => {
  const m = STATUS_HREF_RE.exec(href);
  return m?.[1] && m[2] ? { author: m[1], tweetId: m[2] } : null;
};

/**
 * 被引用推文（quote tweet）和外层推文在同一个 <article> 里，必须排除，
 * 否则外层推文的按钮会下载到引用推文的 GIF。
 * 注意：外层推文「复用」别人的 GIF（带来源标注）时，video 在引用卡片之外，算外层自己的。
 */
const isInsideQuote = (el: Element, article: Element): boolean => {
  const quote = el.closest(QUOTE_SELECTOR);
  return quote !== null && article.contains(quote);
};

/**
 * 元素所在的推文。新版引用卡片里嵌着一个 article，它不是独立的推文，取外层那条
 */
const tweetAt = (el: Element): Element | null => {
  let article = el.closest(TWEET_SELECTOR);
  for (let outer = article; outer; outer = outer.parentElement?.closest(TWEET_SELECTOR) ?? null) {
    article = outer;
  }
  return article;
};

const isActionBar = (el: Element): boolean => el.querySelector(REPLY_SELECTOR) !== null;

/** GIF 媒体去重后转成 GifSource，按 DOM 顺序 */
const toSources = (
  videos: Iterable<HTMLVideoElement>,
  meta: { author: string; tweetId: string },
): GifSource[] => {
  const seen = new Set<string>();
  const result: GifSource[] = [];
  for (const video of videos) {
    const mediaId = gifMediaIdFrom(video.getAttribute('src'), video.getAttribute('poster'));
    if (!mediaId || seen.has(mediaId)) continue;
    seen.add(mediaId);
    result.push({ mediaId, mp4Url: mp4UrlFor(mediaId), ...meta });
  }
  return result;
};

/** 新版播放器的覆盖层，与 <video> 同级；「来源」标注（别人的 status 链接）也在它里面 */
const OVERLAY_SELECTOR = '[data-slot="xds-context-menu-trigger"]';
/** 新版时间线里包着推文的那一层，data-href 是推文地址；详情页的焦点推文没有 */
const TWEET_FRAME_SELECTOR = '[role="article"][data-href]';
const PROFILE_HREF_RE = /^\/([A-Za-z0-9_]{1,15})$/;

/**
 * 新版推文的作者与 ID。不能直接取第一个 status 链接：GIF 的「来源」标注和正文里的推文链接都排在
 * 时间戳前面。所以只认作者与推文头部一致的（头部的用户主页链接排在最前），且取最后一个：
 * 正文可能链接到同一作者的另一条推文
 */
const newTweetMetaOf = (article: Element): { author: string; tweetId: string } | null => {
  const frame = article.closest(TWEET_FRAME_SELECTOR);
  const framed = parseStatusHref(frame?.getAttribute('data-href') ?? '');
  if (framed) return framed;
  const profile = [...article.querySelectorAll('a[href]')].find(
    (a) => PROFILE_HREF_RE.test(a.getAttribute('href') ?? '') && !isInsideQuote(a, article),
  );
  const author = profile?.getAttribute('href')?.slice(1).toLowerCase();
  if (!author) return null;
  let own: { author: string; tweetId: string } | null = null;
  for (const a of article.querySelectorAll('a[href*="/status/"]')) {
    if (isInsideQuote(a, article) || a.closest(OVERLAY_SELECTOR)) continue;
    const meta = parseStatusHref(a.getAttribute('href') ?? '');
    if (meta?.author.toLowerCase() === author) own = meta;
  }
  return own;
};

/** 取推文自己的作者与 ID：旧版是带 <time> 的那个 status 链接，新版见 newTweetMetaOf */
export const tweetMetaOf = (article: Element): { author: string; tweetId: string } | null => {
  for (const time of article.querySelectorAll('a[href*="/status/"] time')) {
    const a = time.closest('a');
    if (!a || isInsideQuote(a, article)) continue;
    const meta = parseStatusHref(a.getAttribute('href') ?? '');
    if (meta) return meta;
  }
  // 旧版推文没有时间戳链接时（如广告）保持不识别
  return article.hasAttribute('data-testid') ? null : newTweetMetaOf(article);
};

/** 找出这条推文自己的所有 GIF（不含引用推文里的），按 DOM 顺序 */
export const findOwnGifs = (article: Element): GifSource[] => {
  const meta = tweetMetaOf(article);
  if (!meta) return [];
  const videos = [...article.querySelectorAll('video')].filter((v) => !isInsideQuote(v, article));
  return toSources(videos, meta);
};

/** 推文自己的操作栏：不在引用卡片里、含回复按钮的 [role="group"] */
export const findActionBar = (article: Element): Element | null =>
  [...article.querySelectorAll(ACTION_BAR_SELECTOR)].find(
    (g) => !isInsideQuote(g, article) && isActionBar(g),
  ) ?? null;

/** 时间线、详情页里的一条推文 → 挂载目标；不带 GIF 或找不到操作栏返回 null */
export const tweetTarget = (article: Element): GifTarget | null => {
  // 新版引用卡片里的 article 不是独立的推文
  if (tweetAt(article) !== article) return null;
  const sources = findOwnGifs(article);
  if (sources.length === 0) return null;
  const actionBar = findActionBar(article);
  return actionBar ? { container: article, actionBar, sources } : null;
};

/** 弹窗媒体区（不在 article 里）的 GIF，即这条推文自己的全部 GIF */
const modalGifs = (modal: Element, meta: { author: string; tweetId: string }): GifSource[] =>
  toSources(
    [...modal.querySelectorAll('video')].filter((v) => v.closest('article') === null),
    meta,
  );

/** 弹窗自己的操作栏：不在 article 里，也不是包住 article 的最外层 group */
const modalActionBar = (modal: Element): Element | null =>
  [...modal.querySelectorAll(ACTION_BAR_SELECTOR)].find(
    (g) => g.closest('article') === null && g.querySelector('article') === null && isActionBar(g),
  ) ?? null;

/**
 * 大图浏览弹窗（/<author>/status/<id>/video/1）。实测 GIF 不在任何 article 里，
 * 而是在弹窗的媒体区；底部有一排独立的操作栏。作者与推文 ID 只能从地址栏取。
 */
export const modalTarget = (doc: Document, pathname: string): GifTarget | null => {
  const modal = doc.querySelector(MODAL_SELECTOR);
  if (!modal) return null;
  const meta = parseStatusHref(pathname);
  if (!meta) return null;
  const sources = modalGifs(modal, meta);
  if (sources.length === 0) return null;
  const actionBar = modalActionBar(modal);
  return actionBar ? { container: modal, actionBar, sources } : null;
};

/**
 * 已知容器当前的目标（Q3-5）：点击、右键菜单只识别这一个容器，不扫全页。
 * 容器已离开文档（虚拟滚动摘掉）、或弹窗已换成别的（地址栏变了）时返回 null
 */
export const targetOf = (
  container: Element,
  doc: Document,
  pathname: string,
  mediaOf: MediaOf = () => null,
): Target | null => {
  if (!container.isConnected) return null;
  const gifs = container.matches(TWEET_SELECTOR)
    ? tweetTarget(container)
    : modalTarget(doc, pathname);
  return gifs?.container === container ? gifs : videoTargetOf(container, doc, pathname, mediaOf);
};

/** 只找容器里的普通视频，不管有没有 GIF：两种都有的推文从右键菜单截取视频 */
export const videoTargetOf = (
  container: Element,
  doc: Document,
  pathname: string,
  mediaOf: MediaOf,
): VideoTarget | null => {
  if (!container.isConnected) return null;
  if (container.matches(TWEET_SELECTOR)) return tweetVideoTarget(container, mediaOf);
  const modal = modalVideoTarget(doc, pathname, mediaOf);
  return modal?.container === container ? modal : null;
};

const toOwnVideos = (videos: Iterable<HTMLVideoElement>, mediaOf: MediaOf): OwnVideo[] => {
  const result: OwnVideo[] = [];
  for (const el of videos) {
    if (gifMediaIdFrom(el.getAttribute('src'), el.getAttribute('poster'))) continue;
    const media = mediaOf(el);
    if (!media) continue;
    // 同一个视频可能有两个 <video>（切换时的过渡），只留一个，优先留正在播放的
    const same = result.find((v) => v.mediaId === media.mediaId);
    if (!same) result.push({ el, ...media });
    else if (same.el.paused && !el.paused) same.el = el;
  }
  return result;
};

/** 推文 → 普通视频目标；是否同时带 GIF 由调用方判断 */
export const tweetVideoTarget = (article: Element, mediaOf: MediaOf): VideoTarget | null => {
  if (tweetAt(article) !== article) return null;
  const own = [...article.querySelectorAll('video')].filter((v) => !isInsideQuote(v, article));
  if (own.length === 0) return null;
  const meta = tweetMetaOf(article);
  const actionBar = findActionBar(article);
  if (!meta || !actionBar) return null;
  const videos = toOwnVideos(own, mediaOf);
  return videos.length > 0 ? { container: article, actionBar, ...meta, videos } : null;
};

/** 大图浏览弹窗里的普通视频，结构与 GIF 相同（见 modalTarget） */
export const modalVideoTarget = (
  doc: Document,
  pathname: string,
  mediaOf: MediaOf,
): VideoTarget | null => {
  const modal = doc.querySelector(MODAL_SELECTOR);
  const meta = parseStatusHref(pathname);
  if (!modal || !meta) return null;
  const actionBar = modalActionBar(modal);
  if (!actionBar) return null;
  const videos = toOwnVideos(
    [...modal.querySelectorAll('video')].filter((v) => v.closest('article') === null),
    mediaOf,
  );
  return videos.length > 0 ? { container: modal, actionBar, ...meta, videos } : null;
};

/**
 * 推文有多个视频时用户想截的那个：正在播放的 → 最近播放过的（看完暂停在想要的画面再点按钮）→ 第一个
 * @param playedAt 视频最近一次开始播放的时刻，没播放过返回 undefined
 */
export const activeVideo = (
  videos: readonly OwnVideo[],
  playedAt: (video: HTMLVideoElement) => number | undefined,
): OwnVideo | undefined => {
  const playing = videos.find((v) => !v.el.paused && !v.el.ended);
  if (playing) return playing;
  const last = (v: OwnVideo) => playedAt(v.el) ?? -1;
  return videos.reduce<OwnVideo | undefined>(
    (a, b) => (a && last(a) >= last(b) ? a : b),
    undefined,
  );
};

/** 旧版 GIF 播放器容器（2026-11-12 实测：X 在它上面拦截右键，浏览器菜单不出现，见 TECH-DESIGN 风险 R4） */
const PLAYER_SELECTOR = '[data-testid="videoComponent"]';

/** 元素所在 GIF 播放器里的 <video>；不在 GIF 播放器里（普通视频、图片、文字）返回 null */
export const gifPlayerAt = (el: Element): HTMLVideoElement | null => {
  const player = el.closest(PLAYER_SELECTOR) ?? el.closest(OVERLAY_SELECTOR)?.parentElement;
  const video = player?.querySelector('video') ?? (el instanceof HTMLVideoElement ? el : null);
  if (!video) return null;
  return gifMediaIdFrom(video.getAttribute('src'), video.getAttribute('poster')) ? video : null;
};

/** 引用卡片里 GIF 的归属：卡片内 status 链接；拿不到时作者与推文 ID 留空，文件名回退到媒体 ID */
const quoteMetaOf = (quote: Element): { author: string; tweetId: string } => {
  const own = parseStatusHref(quote.getAttribute('data-href') ?? '');
  if (own) return own;
  for (const a of quote.querySelectorAll('a[href*="/status/"]')) {
    const meta = parseStatusHref(a.getAttribute('href') ?? '');
    if (meta) return meta;
  }
  return { author: '', tweetId: '' };
};

/** 右键菜单的结果：要保存的 GIF，以及只存其中一个时它在推文里的序号（文件名 _N 后缀） */
export type GifsAtResult = { sources: GifSource[]; numbering?: Numbering };

/** 单个 GIF 在推文自己的 GIF 列表里的序号；推文只有一个 GIF 或找不到时不带 */
const numberingIn = (own: GifSource[], mediaId: string): Numbering | undefined => {
  const index = own.findIndex((s) => s.mediaId === mediaId) + 1;
  return own.length > 1 && index > 0 ? { total: own.length, indexes: [index] } : undefined;
};

/**
 * 右键菜单「保存为 GIF」（M2-5）：按右键位置找要保存的 GIF，不依赖操作栏（按钮注入失效时的兜底）。
 * - 右键在 GIF 上：只存这一个；归属取所在推文（引用卡片里的算被引用推文，大图弹窗取地址栏）。
 *   GIF 属于推文自己且推文有多个 GIF 时带上它的序号，文件名与操作栏按钮存全部时一致
 * - 右键在推文其他位置：存这条推文自己的全部 GIF（不含引用推文的）
 * 返回 null 表示这里没有 GIF
 */
export const gifsAt = (el: Element, pathname: string): GifsAtResult | null => {
  const video = gifPlayerAt(el);
  const article = tweetAt(el);
  if (video) {
    let meta: { author: string; tweetId: string } | null;
    /** 推文自己的全部 GIF，用于算序号；引用卡片里的 GIF 不带序号 */
    let own: GifSource[] = [];
    if (article && isInsideQuote(video, article)) {
      meta = quoteMetaOf(video.closest(QUOTE_SELECTOR) as Element);
    } else if (article) {
      meta = tweetMetaOf(article);
      own = findOwnGifs(article);
    } else {
      meta = parseStatusHref(pathname);
      const modal = video.closest(MODAL_SELECTOR);
      if (modal) own = modalGifs(modal, meta ?? { author: '', tweetId: '' });
    }
    const sources = toSources([video], meta ?? { author: '', tweetId: '' });
    const [first] = sources;
    if (!first) return null;
    const numbering = numberingIn(own, first.mediaId);
    return numbering ? { sources, numbering } : { sources };
  }
  if (article) {
    const sources = findOwnGifs(article);
    return sources.length > 0 ? { sources } : null;
  }
  const modal = el.closest(MODAL_SELECTOR);
  const meta = parseStatusHref(pathname);
  if (modal && meta) {
    const sources = modalGifs(modal, meta);
    return sources.length > 0 ? { sources } : null;
  }
  return null;
};
