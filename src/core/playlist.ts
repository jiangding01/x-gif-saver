// X 视频的 HLS 播放列表解析（F-11）。流水线用它选分段，截取弹窗用它提前认出不支持的视频。

import { jobError } from './errors';

const VIDEO_ORIGIN = 'https://video.twimg.com';
/** 输出最长边是 480，源取不低于它的最小一档 */
const MIN_SOURCE_SIDE = 480;

export type Variant = { url: string; width: number; height: number };
export type Segment = { url: string; startMs: number; durationMs: number };

const linesOf = (text: string): string[] => text.split(/\r?\n/).map((l) => l.trim());

/** 播放列表里的地址是站内路径；指向别的站点时拒绝 */
const resolveUrl = (path: string, base: string): string => {
  const url = new URL(path, base);
  if (url.origin !== VIDEO_ORIGIN) throw jobError('parseFailed', `unexpected host: ${url.host}`);
  return url.href;
};

/** 主播放列表 → 各档清晰度，只要 H.264 */
export const parseMaster = (text: string, base: string): Variant[] => {
  const lines = linesOf(text);
  const variants: Variant[] = [];
  for (const [i, line] of lines.entries()) {
    if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;
    const size = /RESOLUTION=(\d+)x(\d+)/.exec(line);
    const codecs = /CODECS="([^"]*)"/.exec(line)?.[1];
    const path = lines.slice(i + 1).find((l) => l !== '' && !l.startsWith('#'));
    if (!size || !path || (codecs !== undefined && !codecs.includes('avc1'))) continue;
    variants.push({
      url: resolveUrl(path, base),
      width: Number(size[1]),
      height: Number(size[2]),
    });
  }
  return variants;
};

/** 最长边不低于 480 的最小一档；都不够就取最大的 */
export const pickVariant = (variants: readonly Variant[]): Variant | null => {
  const side = (v: Variant) => Math.max(v.width, v.height);
  const sorted = [...variants].sort((a, b) => side(a) - side(b));
  return sorted.find((v) => side(v) >= MIN_SOURCE_SIDE) ?? sorted.at(-1) ?? null;
};

/** 某一档的播放列表 → 初始化段与各分段 */
export const parseMedia = (text: string, base: string): { init: string; segments: Segment[] } => {
  if (/^#EXT-X-KEY:(?!METHOD=NONE)|^#EXT-X-BYTERANGE|BYTERANGE=/m.test(text)) {
    throw jobError('parseFailed', 'unsupported playlist');
  }
  const init = /^#EXT-X-MAP:.*URI="([^"]+)"/m.exec(text)?.[1];
  const segments: Segment[] = [];
  let startMs = 0;
  let durationMs: number | null = null;
  for (const line of linesOf(text)) {
    const inf = /^#EXTINF:([\d.]+)/.exec(line);
    if (inf) durationMs = Number(inf[1]) * 1000;
    else if (line !== '' && !line.startsWith('#') && durationMs !== null) {
      segments.push({ url: resolveUrl(line, base), startMs, durationMs });
      startMs += durationMs;
      durationMs = null;
    }
  }
  if (segments.length === 0) throw jobError('parseFailed', 'empty playlist');
  // 早年的视频（实测 2016 年）是 MPEG-TS 分段，没有初始化段，不能拼成 MP4
  if (!init) throw jobError('oldVideo');
  return { init: resolveUrl(init, base), segments };
};
