// X 普通视频的取源（F-11）：读 HLS 播放列表，只下载片段用到的几段（每段约 3 秒的 fMP4），
// 拼起来交给 demuxMp4，再把时间轴平移到片段起点。整条视频多长都只下载这几段。

import { fitClip } from '../core/clip';
import { jobError } from '../core/errors';
import { parseMaster, parseMedia, pickVariant, type Segment } from '../core/playlist';
import type { VideoSource } from '../core/types';
import { type Demuxed, demuxMp4, fetchMp4 } from './demux';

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
