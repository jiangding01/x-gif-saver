// X 普通视频的取源（F-11）：读 HLS 播放列表，只下载片段用到的几段（每段约 3 秒的 fMP4），
// 拼起来交给 demuxMp4，再把时间轴平移到片段起点。整条视频多长都只下载这几段。

import { fitClip } from '../core/clip';
import { jobError } from '../core/errors';
import type { VideoSource } from '../core/types';
import { type Demuxed, demuxMp4, fetchMp4 } from './demux';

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

/** 与 [startMs, endMs) 有重叠的分段。多取前一段：分段的实际画面时间比列表上晚几十毫秒 */
export const selectSegments = (
  segments: readonly Segment[],
  startMs: number,
  endMs: number,
): Segment[] =>
  segments.filter(
    (s) => s.startMs < endMs && s.startMs + s.durationMs + SEGMENT_SLACK_MS > startMs,
  );
/** 实测 X 的分段画面时间比播放列表晚约 40ms（B 帧偏移） */
const SEGMENT_SLACK_MS = 100;

/**
 * 把拆封装结果裁成片段：时间轴平移到起点那一刻正在显示的帧，总时长等于片段长度。
 * 起点之前的帧时间戳为负，仍要喂给解码器（后面的帧引用它们），由抽帧计划排除；
 * 最后一个要用的样本之后的都不再需要，去掉
 *
 * @param startUs 片段起点，与 samples 的时间戳同一时间轴
 */
export const trimClip = (video: Demuxed, startUs: number, lengthUs: number): Demuxed => {
  const times = video.samples.map((s) => s.timestampUs);
  const shown = times.filter((t) => t <= startUs);
  const base = shown.length > 0 ? Math.max(...shown) : Math.min(...times);
  const durationUs = Math.min(lengthUs, video.durationUs - base);
  const last = times.findLastIndex((t) => t < base + durationUs);
  if (durationUs <= 0 || last < 0) throw jobError('invalidVideo', 'clip out of range');
  return {
    ...video,
    durationUs,
    samples: video.samples
      .slice(0, last + 1)
      .map((s) => ({ ...s, timestampUs: s.timestampUs - base })),
  };
};

const fetchText = async (url: string, signal: AbortSignal): Promise<string> =>
  new TextDecoder().decode(await fetchMp4(url, signal));

const concat = (parts: readonly ArrayBuffer[]): ArrayBuffer => {
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.byteLength, 0));
  let at = 0;
  for (const p of parts) {
    out.set(new Uint8Array(p), at);
    at += p.byteLength;
  }
  return out.buffer;
};

/** 下载并拆封装片段 */
export const fetchClip = async (
  source: VideoSource,
  signal: AbortSignal,
  onProgress: (ratio: number) => void,
): Promise<Demuxed> => {
  const variant = pickVariant(
    parseMaster(await fetchText(source.playlistUrl, signal), source.playlistUrl),
  );
  if (!variant) throw jobError('unsupportedCodec');
  const { init, segments } = parseMedia(await fetchText(variant.url, signal), variant.url);
  const last = segments.at(-1) as Segment;
  const totalMs = last.startMs + last.durationMs;
  const { startMs, lengthMs } = fitClip(source.startMs, source.lengthMs, totalMs);
  const wanted = selectSegments(segments, startMs, startMs + lengthMs);

  const urls = [init, ...wanted.map((s) => s.url)];
  let done = 0;
  const parts = await Promise.all(
    urls.map(async (url) => {
      const part = await fetchMp4(url, signal);
      onProgress(++done / urls.length);
      return part;
    }),
  );
  const video = await demuxMp4(concat(parts));
  // 分段里的时间戳是整条视频的绝对时间，与 <video>.currentTime 一致，优先用它定位；
  // 与播放列表差得离谱（时间戳不从 0 开始）时退回播放列表的时间
  const listUs = (wanted[0] as Segment).startMs * 1000;
  const firstUs = Math.abs(video.startUs - listUs) < 1_000_000 ? video.startUs : listUs;
  const { samples } = video;
  const endUs = Math.max(...samples.map((s) => s.timestampUs + s.durationUs));
  return trimClip({ ...video, durationUs: endUs }, startMs * 1000 - firstUs, lengthMs * 1000);
};
