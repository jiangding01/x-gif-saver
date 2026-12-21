// 基准页面：在页面主线程里跑真实的转换流水线（WebCodecs + OffscreenCanvas），由 run.mjs 经 Playwright 调用。
// 不经过扩展的 background / offscreen / Worker，测的是流水线本身的耗时与产物。

import { BUILTIN_PRESETS } from '../../src/core/defaults';
import type { Preset } from '../../src/core/types';
import { runJob } from '../../src/pipeline/run';

export type BenchResult = {
  ms: number;
  /** 完整编码的遍数（每遍解码两次：抽样一次、编码一次），含目标体积降级 */
  passes: number;
  params: Awaited<ReturnType<typeof runJob>>['params'];
  gifBase64: string;
};

declare global {
  interface Window {
    bench: (mp4Url: string, patch: Partial<Preset>) => Promise<BenchResult>;
  }
}

/** 数一数创建了多少个 VideoDecoder：流水线每遍历一次帧序列就新建一个 */
let decoders = 0;
globalThis.VideoDecoder = new Proxy(VideoDecoder, {
  construct: (target, args) => {
    decoders++;
    return Reflect.construct(target, args);
  },
});

const toBase64 = (bytes: Uint8Array): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(new Blob([bytes as Uint8Array<ArrayBuffer>]));
  });

window.bench = async (mp4Url, patch) => {
  const preset: Preset = { ...(BUILTIN_PRESETS[1] as Preset), ...patch };
  decoders = 0;
  const start = performance.now();
  const { bytes, params } = await runJob(
    {
      id: 'bench',
      source: { mp4Url, mediaId: 'bench', author: 'bench', tweetId: '0' },
      preset,
      filename: 'bench',
    },
    new AbortController().signal,
    () => {},
  );
  const ms = performance.now() - start;
  return { ms, passes: decoders / 2, params, gifBase64: await toBase64(bytes) };
};
