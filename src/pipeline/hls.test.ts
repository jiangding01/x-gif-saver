import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseMaster, parseMedia, pickVariant } from '../core/playlist';
import type { VideoSource } from '../core/types';
import { demuxMp4 } from './demux';
import { fetchClip, selectSegments } from './hls';

const BASE = 'https://video.twimg.com/amplify_video/123';
const MASTER_URL = `${BASE}/pl/master.m3u8?tag=14`;
const streamInf = (size: string, codecs = 'mp4a.40.2,avc1.64001E') =>
  `#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=${size},CODECS="${codecs}",AUDIO="a"\n/amplify_video/123/pl/${size}/media.m3u8`;

describe('parseMaster / pickVariant', () => {
  const pick = (...lines: string[]) =>
    pickVariant(parseMaster(['#EXTM3U', ...lines].join('\n'), MASTER_URL));

  it('取最长边不低于 480 的最小一档，与顺序无关', () => {
    const v = pick(streamInf('1080x1350'), streamInf('320x400'), streamInf('480x600'));
    expect(v).toEqual({ url: `${BASE}/pl/480x600/media.m3u8`, width: 480, height: 600 });
  });
  it('都不够 480 时取最大的', () => {
    expect(pick(streamInf('256x144'), streamInf('426x240'))?.width).toBe(426);
  });
  it('只认 H.264：全是别的编码时没有可用的档', () => {
    expect(pick(streamInf('480x270', 'hvc1.1.6'), streamInf('1280x720'))?.width).toBe(1280);
    expect(pick(streamInf('480x270', 'hvc1.1.6'))).toBeNull();
  });
  it('指向其他站点的地址：拒绝', () => {
    const text =
      '#EXT-X-STREAM-INF:RESOLUTION=480x270,CODECS="avc1.1"\nhttps://evil.example/a.m3u8';
    expect(() => parseMaster(text, MASTER_URL)).toThrow(/unexpected host/);
  });
});

describe('parseMedia / selectSegments', () => {
  const media = (body: string) => parseMedia(`#EXTM3U\n${body}`, `${BASE}/pl/480x270/media.m3u8`);
  const { init, segments } = media(
    '#EXT-X-MAP:URI="/i.mp4"\n#EXTINF:3.000,\na.m4s\n#EXTINF:3.0,\nb.m4s\n#EXTINF:1.5,\nc.m4s',
  );

  it('累加出每段的起始时间，相对和绝对路径都解析', () => {
    expect(init).toBe('https://video.twimg.com/i.mp4');
    expect(segments.map((s) => [s.url.split('/').at(-1), s.startMs, s.durationMs])).toEqual([
      ['a.m4s', 0, 3000],
      ['b.m4s', 3000, 3000],
      ['c.m4s', 6000, 1500],
    ]);
  });
  it('只取有重叠的分段；起点刚过分段边界时多取前一段', () => {
    const names = (from: number, to: number) =>
      selectSegments(segments, from, to).map((s) => s.url.split('/').at(-1));
    expect(names(3500, 5000)).toEqual(['b.m4s']);
    expect(names(3050, 5000)).toEqual(['a.m4s', 'b.m4s']);
    expect(names(4000, 7000)).toEqual(['b.m4s', 'c.m4s']);
  });
  it('早年的 TS 分段（没有初始化段）、空列表、加密、分段在别的站点：报错', () => {
    expect(() => media('#EXTINF:3,\na.ts')).toThrow(/oldVideo/);
    expect(() => media('#EXT-X-MAP:URI="i.mp4"')).toThrow(/empty playlist/);
    expect(() => media('#EXT-X-MAP:URI="i.mp4"\n#EXTINF:3,\nhttps://evil.example/a.m4s')).toThrow(
      /unexpected host/,
    );
    expect(() => media('#EXT-X-KEY:METHOD=AES-128,URI="k"\n#EXTINF:3,\na.m4s')).toThrow(
      /unsupported playlist/,
    );
  });
});

describe('fetchClip（12 秒、15fps、每段 3 秒的合成素材）', () => {
  const requested: string[] = [];
  const signals: unknown[] = [];
  const stub = () =>
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      signals.push(init?.signal);
      const name = url.split('/').at(-1) as string;
      requested.push(name);
      if (url === MASTER_URL) return new Response(streamInf('480x270'));
      return new Response(
        new Uint8Array(readFileSync(new URL(`./__fixtures__/clip/${name}`, import.meta.url))),
      );
    });
  afterEach(() => {
    vi.unstubAllGlobals();
    requested.length = 0;
    signals.length = 0;
  });
  const clip = (
    startMs: number,
    lengthMs: number,
    signal = new AbortController().signal,
    onProgress: (ratio: number) => void = () => {},
  ) => {
    stub();
    const source: VideoSource = {
      playlistUrl: MASTER_URL,
      mediaId: '123',
      author: 'a',
      tweetId: '1',
      startMs,
      lengthMs,
    };
    return fetchClip(source, signal, onProgress);
  };

  it('从中间截取：时间轴以起点为 0，起点前的帧为负，首个样本是关键帧', async () => {
    const video = await clip(5000, 3000);
    expect(requested.filter((n) => n.endsWith('.m4s')).sort()).toEqual(['1.m4s', '2.m4s']);
    expect(video.durationUs).toBe(3_000_000);
    expect(video.samples[0]?.isKey).toBe(true);
    const times = video.samples.map((s) => s.timestampUs).sort((a, b) => a - b);
    expect(times).toContain(0);
    expect(times[0]).toBeLessThan(0);
    expect(times.filter((t) => t >= 0 && t < 3_000_000)).toHaveLength(45);
  });
  it('定位按分段自己的时间戳，不按播放列表：起点是该时刻正在显示的那一帧', async () => {
    const video = await clip(5000, 3000);
    const file = (name: string) =>
      readFileSync(new URL(`./__fixtures__/clip/${name}`, import.meta.url));
    const parts = ['init.mp4', '0.m4s', '1.m4s', '2.m4s', '3.m4s'].map(file);
    const whole = await demuxMp4(new Uint8Array(Buffer.concat(parts)).buffer);
    // 素材首帧在 133ms（B 帧偏移），播放列表写的是 0：按列表定位会差两帧
    expect(whole.startUs).toBeGreaterThan(100_000);
    const shown = whole.samples
      .filter((s) => s.timestampUs + whole.startUs <= 5_000_000)
      .reduce((a, b) => (a.timestampUs > b.timestampUs ? a : b));
    expect(video.samples.find((s) => s.timestampUs === 0)?.data).toEqual(shown.data);
  });
  it('上报下载进度，到 1 为止；取消信号传给每个请求', async () => {
    const ratios: number[] = [];
    const { signal } = new AbortController();
    await clip(5000, 3000, signal, (r) => ratios.push(r));
    expect(ratios).toEqual([1 / 3, 2 / 3, 1]);
    expect(signals.length).toBe(5);
    expect(signals.every((s) => s === signal)).toBe(true);
  });
  it('超出结尾：往前挪到够长', async () => {
    const video = await clip(11_000, 5000);
    expect(requested).toContain('3.m4s');
    expect(Math.abs(video.durationUs - 5_000_000)).toBeLessThan(150_000);
  });
  it('比视频还长：从头到尾', async () => {
    stub();
    const video = await clip(0, 10_000);
    expect(video.durationUs).toBe(10_000_000);
  });
});
