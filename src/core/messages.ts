// 三个上下文之间的消息协议。数据流见 docs/TECH-DESIGN.md「架构」。
//
//   content script ──start/cancel──▶ background ──run/cancel/revoke──▶ offscreen
//   content script ◀──progress/done/error── background ◀──progress/done/error── offscreen
//
// runtime.sendMessage 是广播，所以每条消息带 target 字段，接收方用下面的类型守卫过滤。
// 一次点击 = 一个请求（requestId），可能包含多个 GIF（每个 GIF 一个 job）。content 只认 requestId + mediaId，
// 不需要知道 jobId；取消也按 requestId 整体取消。

import type { JobError } from './errors';
import type { FinalParams, GifSource, Job, JobStage } from './types';

/**
 * 一组 GIF 在推文里的序号，用于文件名的 _N 后缀：indexes[i] 是 sources[i] 的序号（从 1 开始），
 * total 是推文自己的 GIF 总数。失败重试只带失败项、右键只存其中一个时，序号仍与整条推文一致
 */
export type Numbering = { total: number; indexes: number[] };

export type ToBackground =
  | {
      target: 'background';
      type: 'job:start';
      requestId: string;
      sources: GifSource[];
      presetId?: string;
      /** 只覆盖这一次的体积上限（字节），其余参数仍用上面的预设（F-3） */
      targetBytes?: number;
      /** 缺省或不合法时按 sources 的顺序编号（见 core/filename.ts 的 ordinalOf） */
      numbering?: Numbering;
    }
  | { target: 'background'; type: 'job:cancel'; requestId: string }
  /** 按钮右键菜单的「管理预设…」：content script 不能直接打开设置页 */
  | { target: 'background'; type: 'options:open' }
  | { target: 'background'; type: 'job:progress'; jobId: string; stage: JobStage; ratio: number }
  | { target: 'background'; type: 'job:done'; jobId: string; blobUrl: string; params: FinalParams }
  | { target: 'background'; type: 'job:error'; jobId: string; error: JobError }
  /** offscreen 空闲（没有排队、运行中的任务，也没有未回收的 blob）一段时间：请 background 判断是否关闭它（Q2-1） */
  | { target: 'background'; type: 'offscreen:idle' };

export type ToOffscreen =
  | { target: 'offscreen'; type: 'job:run'; job: Job }
  | { target: 'offscreen'; type: 'job:cancel'; jobId: string }
  | { target: 'offscreen'; type: 'blob:revoke'; blobUrl: string };

/** background → content script（经 tabs.sendMessage 发给发起请求的标签页） */
export type ToContent =
  | { target: 'content'; type: 'job:queued'; requestId: string; mediaId: string }
  | {
      target: 'content';
      type: 'job:progress';
      requestId: string;
      mediaId: string;
      stage: JobStage;
      ratio: number;
    }
  | { target: 'content'; type: 'job:done'; requestId: string; mediaId: string; params: FinalParams }
  /** mediaId 缺省表示整个请求失败（例如 background 读设置出错），所有未完成的 GIF 都算失败 */
  | { target: 'content'; type: 'job:error'; requestId: string; mediaId?: string; error: JobError };

/** background → content script：浏览器右键菜单点了「保存为 GIF」（M2-5）。srcUrl 是右键在视频上时的地址 */
export type ContentCommand = { target: 'content'; type: 'context:save'; srcUrl?: string };

const targetIs = (msg: unknown, target: string): boolean =>
  typeof msg === 'object' && msg !== null && (msg as { target?: unknown }).target === target;

export const isToBackground = (msg: unknown): msg is ToBackground => targetIs(msg, 'background');
export const isToOffscreen = (msg: unknown): msg is ToOffscreen => targetIs(msg, 'offscreen');
export const isToContent = (msg: unknown): msg is ToContent =>
  targetIs(msg, 'content') && !isContentCommand(msg);
export const isContentCommand = (msg: unknown): msg is ContentCommand =>
  targetIs(msg, 'content') && (msg as { type?: unknown }).type === 'context:save';
