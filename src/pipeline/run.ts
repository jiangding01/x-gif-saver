import { type FinalParams, isVideoSource, type Job, type JobStage } from '../core/types';
import { decodeFrames } from './decode';
import { type Attempt, type EncodeParams, MAX_PASSES, pickBest, planShrink } from './degrade';
import { demuxMp4, fetchMp4 } from './demux';
import { ENCODERS, type EncodeInput, type FrameRGBA } from './encoders';
import { fetchClip } from './hls';
import { fitSize, planFrames, selectFrames } from './transform';

export type RunResult = { bytes: Uint8Array; params: FinalParams };
export type OnProgress = (stage: JobStage, ratio: number) => void;

/**
 * 一次转换的完整流水线（在 Worker 中运行）：
 *   M1-2 取源 + 拆封装：fetch(job.source.mp4Url) → mp4box 取轨道信息、avcC 与样本（demux.ts）
 *        视频片段（F-11）只下载用到的分段，并把时间轴平移到片段起点（hls.ts）
 *   M1-3 解码 + 变换：VideoDecoder 逐帧解码（decode.ts）；按 preset.maxSide 缩放、按 preset.fpsCap 抽帧、
 *        timing.ts 计算帧延迟（transform.ts）；OffscreenCanvas 取 RGBA
 *   M1-4 编码：ENCODERS[preset.encoder].encode()
 *   M2-4 / Q3-2 目标体积：超出 preset.targetBytes 时按 degrade.ts 的体积模型估算参数重编码（只拆封装一次），
 *        每遍用实测体积修正，含首遍最多 4 遍；保存不超过上限的最大一次，都超出时保存最小的一次；
 *        结果里带上限、是否达标、是否降级过
 *
 * signal 触发时应尽快抛出 AbortError。
 */
export const runJob = async (
  job: Job,
  signal: AbortSignal,
  onProgress: OnProgress,
): Promise<RunResult> => {
  onProgress('fetching', 0);
  const { source } = job;
  const video = isVideoSource(source)
    ? await fetchClip(source, signal, (ratio) => onProgress('fetching', ratio))
    : await demuxMp4(await fetchMp4(source.mp4Url, signal));
  onProgress('fetching', 1);
  signal.throwIfAborted();
  onProgress('decoding', 0);

  const encoder = ENCODERS[job.preset.encoder];
  // 片段起点之前的帧（时间戳为负）和终点之后的帧只供解码引用，不进抽帧计划
  const timestamps = video.samples
    .map((s) => s.timestampUs)
    .filter((t) => !isVideoSource(source) || (t >= 0 && t < video.durationUs));

  /** 按一组参数算出输出尺寸与抽帧计划；key 相同的两组参数编码结果相同 */
  const prepare = (p: EncodeParams) => {
    const size = fitSize(video.width, video.height, p.maxSide);
    const plan = planFrames(timestamps, video.durationUs, p.fpsCap);
    return {
      ...size,
      plan,
      params: p,
      colors: p.colors,
      key: `${size.width}x${size.height}:${plan.size}:${p.colors}`,
    };
  };

  /** 解码 + 编码一遍。每次从头解码，内存里同时只有一帧 RGBA */
  const encodeOnce = async (
    { width, height, plan, colors: wantColors }: ReturnType<typeof prepare>,
    report: (ratio: number) => void,
  ): Promise<RunResult> => {
    const canvas = new OffscreenCanvas(width, height);
    const maybeCtx = canvas.getContext('2d', { willReadFrequently: true });
    if (!maybeCtx) throw new Error('cannot create a 2D canvas');
    // 另存为非空常量：生成器函数里拿不到外层的空值收窄
    const ctx: OffscreenCanvasRenderingContext2D = maybeCtx;
    ctx.imageSmoothingQuality = 'high';

    /** 每次调用从头解码一遍（编码器可两遍遍历）。共用一块画布，迭代器不可并发 */
    async function* frames(only?: ReadonlySet<number>): AsyncGenerator<FrameRGBA> {
      // 只要部分帧时，其余帧在解码器输出回调里直接 close，不上画布（Q3-1）
      const { keep, indexOf } = selectFrames(plan, only);
      for await (const frame of decodeFrames(video, signal, keep)) {
        const timestampUs = frame.timestamp;
        let data: Uint8ClampedArray;
        try {
          ctx.drawImage(frame, 0, 0, width, height);
          data = ctx.getImageData(0, 0, width, height).data;
        } finally {
          frame.close();
        }
        const delayCs = plan.get(timestampUs);
        const index = indexOf.get(timestampUs);
        if (delayCs === undefined || index === undefined) {
          throw new Error(`unplanned frame decoded: ${timestampUs}µs`);
        }
        yield { data, width, height, delayCs, index };
      }
    }

    const input: EncodeInput = { width, height, frameCount: plan.size, frames };
    const { bytes, colors } = await encoder.encode(input, {
      colors: wantColors,
      dither: job.preset.dither,
      signal,
      onProgress: report,
    });

    // 帧率按 GIF 实际播放时长（各帧延迟之和）算，抽帧后与原视频帧率不同
    let totalCs = 0;
    for (const cs of plan.values()) totalCs += cs;
    const fps = totalCs > 0 ? Math.round((plan.size * 1000) / totalCs) / 10 : 0;
    return {
      bytes,
      params: { width, height, fps, colors, frameCount: plan.size, bytes: bytes.length },
    };
  };

  // 进度节流：每帧都发会让消息穿过 Worker → offscreen → background → 标签页，前进 1% 以上或完成时才发
  const reporter = (stage: JobStage, map: (ratio: number) => number = (r) => r) => {
    let reported = -1;
    return (ratio: number) => {
      const r = map(ratio);
      if (r < 1 && r - reported < 0.01) return;
      reported = r;
      onProgress(stage, r);
    };
  };

  const start: EncodeParams = {
    maxSide: job.preset.maxSide,
    fpsCap: job.preset.fpsCap,
    colors: job.preset.colors,
  };
  const first = prepare(start);
  const firstResult = await encodeOnce(first, reporter('encoding'));
  const limit = job.preset.targetBytes;
  if (limit === null) return firstResult;
  if (firstResult.bytes.length <= limit) {
    return withTarget(firstResult, { limit, met: true, degraded: false });
  }

  // 超出目标体积：按模型估算参数重编码，每遍用实测体积修正。估出的参数与试过的效果相同就停，不白跑一遍
  const attemptOf = (step: ReturnType<typeof prepare>, result: RunResult): Attempt => ({
    params: step.params,
    side: Math.max(step.width, step.height),
    frames: step.plan.size,
    bytes: result.bytes.length,
  });
  const frameCount = (fpsCap: number | null) =>
    planFrames(timestamps, video.durationUs, fpsCap).size;
  const history: Attempt[] = [attemptOf(first, firstResult)];
  const results: RunResult[] = [firstResult];
  const tried = new Set([first.key]);
  for (let pass = 0; ; pass++) {
    signal.throwIfAborted();
    const params = planShrink({ start, limit, history, frameCount });
    if (!params) break;
    const step = prepare(params);
    if (tried.has(step.key)) break;
    tried.add(step.key);
    // 进度按最多还能编几遍算；提前达标时进度条直接进入保存
    const result = await encodeOnce(
      step,
      reporter('shrinking', (r) => (pass + r) / (MAX_PASSES - 1)),
    );
    history.push(attemptOf(step, result));
    results.push(result);
  }
  const best =
    results[
      pickBest(
        history.map((a) => a.bytes),
        limit,
      )
    ] ?? firstResult;
  return withTarget(best, {
    limit,
    met: best.bytes.length <= limit,
    degraded: best !== firstResult,
  });
};

const withTarget = (result: RunResult, target: NonNullable<FinalParams['target']>): RunResult => ({
  ...result,
  params: { ...result.params, target },
});
