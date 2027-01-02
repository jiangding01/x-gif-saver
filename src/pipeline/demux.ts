// 取源 + 拆封装（ROADMAP M1-2）：下载 X 的 GIF 视频（MP4），用 mp4box 取出视频轨信息、
// 解码器配置（avcC）和全部样本，交给 M1-3 的 VideoDecoder。纯函数，不依赖 DOM，可在 Worker 和 Node 里跑。

import { createFile, DataStream, Endianness, MP4BoxBuffer, type Sample } from 'mp4box';
import { type JobErrorCode, jobError, wrapError } from '../core/errors';

export type DemuxedSample = {
  data: Uint8Array;
  /** 显示时间（微秒），已减去首帧偏移，首帧为 0 */
  timestampUs: number;
  durationUs: number;
  isKey: boolean;
};

export type Demuxed = {
  /** WebCodecs codec 字符串，如 avc1.64001e */
  codec: string;
  width: number;
  height: number;
  /** VideoDecoder 的 description：avcC 盒去掉 8 字节盒头后的内容 */
  description: Uint8Array;
  /** 首帧在容器时间轴上的时刻（微秒）：视频分段里是整条视频的绝对时间 */
  startUs: number;
  /** 总时长（微秒），= 最后一帧显示结束时刻 */
  durationUs: number;
  /** 解码顺序（dts），喂 VideoDecoder 必须按这个顺序 */
  samples: DemuxedSample[];
};

/** 下载 MP4。offscreen/Worker 有 host_permissions，不受 video.twimg.com 的 CORS 限制 */
export const fetchMp4 = async (url: string, signal: AbortSignal): Promise<ArrayBuffer> => {
  let res: Response;
  try {
    res = await fetch(url, { signal });
  } catch (err) {
    // 取消要原样抛出，Worker 据此判「已取消」
    if (signal.aborted) throw err;
    throw wrapError('fetchFailed', err);
  }
  if (!res.ok) throw jobError('fetchFailed', `HTTP ${res.status}`);
  try {
    // 必须 return await：try 里直接 return Promise，catch 接不住读取响应体中途断网的拒绝
    return await res.arrayBuffer();
  } catch (err) {
    if (signal.aborted) throw err;
    throw wrapError('fetchFailed', err);
  }
};

type AvcCBox = { size: number; write: (stream: DataStream) => void };

/** avcC 盒序列化后去掉 8 字节盒头（size + type），即 AVCDecoderConfigurationRecord */
const avcDescription = (avcC: AvcCBox): Uint8Array => {
  const stream = new DataStream(undefined, 0, Endianness.BIG_ENDIAN);
  avcC.write(stream);
  return new Uint8Array(stream.buffer, 8, stream.byteLength - 8).slice();
};

/** 解析整个 MP4（moov 在头在尾都行），只取第一条视频轨 */
export const demuxMp4 = (buffer: ArrayBuffer): Promise<Demuxed> =>
  new Promise((resolve, reject) => {
    const file = createFile();
    const collected: Sample[] = [];
    let expected = 0;
    /** 容器定义的播放时长（微秒）：单段 edit list 优先，其次 mdhd；0 表示没有 */
    let containerUs = 0;
    // 用类型断言初始化：header 只在回调里赋值，避免 TS 把它收窄成 null
    let header = null as Omit<Demuxed, 'samples' | 'durationUs' | 'startUs'> | null;
    let failed = false;
    const fail = (code: JobErrorCode, detail?: string) => {
      failed = true;
      reject(jobError(code, detail));
    };

    file.onError = (_module: string, message: string) => fail('parseFailed', message);
    file.onReady = (info) => {
      const track = info.videoTracks[0];
      if (!track) return fail('invalidVideo');
      const entry = file.getTrackById(track.id)?.mdia?.minf?.stbl?.stsd?.entries?.[0] as
        | { avcC?: AvcCBox }
        | undefined;
      if (!entry?.avcC) return fail('unsupportedCodec', track.codec);
      header = {
        codec: track.codec,
        width: track.video?.width ?? 0,
        height: track.video?.height ?? 0,
        description: avcDescription(entry.avcC),
      };
      expected = track.nb_samples;
      const edits = (track.edits ?? []).filter((e) => e.media_time >= 0);
      const edit = edits.length === 1 ? edits[0] : undefined;
      // segment_duration 为 0（分片 MP4 的常见写法）时没有意义，退回 mdhd
      if (edit && edit.segment_duration > 0 && info.timescale > 0) {
        containerUs = Math.round((edit.segment_duration * 1_000_000) / info.timescale);
      } else if (track.timescale > 0) {
        containerUs = Math.round((track.duration * 1_000_000) / track.timescale);
      }
      // 必须在 onReady 里设置并 start，appendBuffer 随后的 processSamples 才会回调 onSamples
      file.setExtractionOptions(track.id, null, { nbSamples: expected });
      file.start();
    };
    file.onSamples = (_id, _user, samples) => {
      collected.push(...samples);
    };

    try {
      file.appendBuffer(MP4BoxBuffer.fromArrayBuffer(buffer, 0), true);
      file.flush();
    } catch (err) {
      if (!failed) fail('invalidVideo', err instanceof Error ? err.message : String(err));
      return;
    }
    if (failed) return;
    if (!header) return fail('invalidVideo');
    if (expected === 0 || collected.length !== expected) {
      return fail('parseFailed', `${collected.length}/${expected}`);
    }

    // mp4box 的 cts 未应用 edit list：带 B 帧时首帧 cts 常偏移约 2 帧，统一减去最小值让首帧从 0 开始
    const minCts = Math.min(...collected.map((s) => s.cts));
    const toUs = (t: number, timescale: number) => Math.round((t * 1_000_000) / timescale);
    let endUs = 0;
    let lastUs = 0;
    const samples: DemuxedSample[] = collected.map((s) => {
      const timestampUs = toUs(s.cts - minCts, s.timescale);
      const durationUs = toUs(s.duration, s.timescale);
      endUs = Math.max(endUs, timestampUs + durationUs);
      lastUs = Math.max(lastUs, timestampUs);
      if (!s.data) throw new Error('sample has no data');
      return { data: s.data, timestampUs, durationUs, isKey: s.is_sync };
    });
    // 总时长以容器为准。不能用「最后显示帧的开始 + 样本时长」：样本时长按解码顺序记录，
    // 可变帧率且带 B 帧时，最后显示的帧拿到的是别的帧的时长（实测 X 的 GIF 多算 0.2s）。
    // 容器时长不晚于最后一帧开始（文件异常）时才退回该估算。ffprobe 的时长不可靠，不作为基准
    const durationUs = containerUs > lastUs ? containerUs : endUs;
    const startUs = toUs(minCts, collected[0]?.timescale ?? 1);
    resolve({ ...header, startUs, durationUs, samples });
  });
