// @vitest-environment happy-dom
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VideoSource } from '../core/types';
import { activeVideo, normalizeSource, targetOf, tweetVideoTarget, videoTargetOf } from './x';
import {
  answerMediaAsks,
  askMedia,
  isOldVideo,
  mediaFromReact,
  parsePlaylistUrl,
  pickPreview,
} from './xVideo';

const url = (id: string) => `https://video.twimg.com/amplify_video/${id}/pl/aB-c_1.m3u8?tag=14&v=x`;
const mp4 = (id: string, size: string) =>
  `https://video.twimg.com/amplify_video/${id}/vid/avc1/${size}/u-Of_1.mp4?tag=14`;
type Fiber = { memoizedProps: unknown; return?: Fiber };
const fiber = (props: unknown, depth: number): Fiber =>
  depth === 0 ? { memoizedProps: props } : { memoizedProps: {}, return: fiber(props, depth - 1) };
const attach = (el: Element | null | undefined, f: Fiber) =>
  Object.assign(el as Element, { __reactFiber$abc: f });

const ACTION_BAR = '<div role="group"><button data-testid="reply"></button></div>';
const TIME = '<a href="/alice/status/111"><time></time></a>';
/** 一条推文，里面每个 <video> 外包两层 div */
const tweet = (videos: string, extra = '') => {
  document.body.innerHTML = `<article data-testid="tweet">${TIME}${videos}${extra}${ACTION_BAR}</article>`;
  return document.querySelector('article') as Element;
};
const VIDEO = '<div><div><video src="blob:https://x.com/1"></video></div></div>';
const allVideos = () => [...document.querySelectorAll('video')];

beforeEach(() => {
  document.body.innerHTML = '';
});

describe('parsePlaylistUrl', () => {
  it('两种普通视频的主播放列表 → 媒体 ID', () => {
    expect(parsePlaylistUrl(url('123'))).toBe('123');
    expect(parsePlaylistUrl('https://video.twimg.com/ext_tw_video/9/pu/pl/x.m3u8')).toBe('9');
  });
  it('其他域名、路径跳转、非播放列表、非字符串：拒绝', () => {
    for (const bad of [
      'https://evil.example/amplify_video/1/pl/x.m3u8',
      'https://video.twimg.com.evil.example/amplify_video/1/pl/x.m3u8',
      'https://video.twimg.com/amplify_video/1/pl/../../x.m3u8',
      'https://video.twimg.com/amplify_video/1/vid/avc1/x.mp4',
      'http://video.twimg.com/amplify_video/1/pl/x.m3u8',
      'blob:https://x.com/1',
      undefined,
      { toString: () => url('1') },
    ]) {
      expect(parsePlaylistUrl(bad)).toBeNull();
    }
  });
});

describe('normalizeSource：background 校验视频来源', () => {
  const source: VideoSource = {
    playlistUrl: url('123'),
    mediaId: '123',
    author: 'a',
    tweetId: '1',
    startMs: 0,
    lengthMs: 5000,
  };
  it('合法的原样通过', () => expect(normalizeSource(source)).toEqual(source));
  it('地址不合法、与媒体 ID 不符、时长超限或不是数字：拒绝', () => {
    for (const patch of [
      { playlistUrl: 'https://evil.example/x.m3u8' },
      { mediaId: '456' },
      { lengthMs: 30_001 },
      { lengthMs: 0 },
      { lengthMs: Number.NaN },
      { startMs: -1 },
      { startMs: Number.POSITIVE_INFINITY },
    ]) {
      expect(normalizeSource({ ...source, ...patch })).toBeNull();
    }
  });
});

describe('mediaFromReact', () => {
  const only = () => document.querySelector('video') as HTMLVideoElement;

  it('旧版：variants 里的 m3u8', () => {
    tweet(VIDEO);
    const variants = [
      { src: 'https://video.twimg.com/a.mp4' },
      { src: mp4('1', '480x600') },
      { src: url('1') },
    ];
    attach(only().parentElement?.parentElement, fiber({ variants }, 2));
    expect(mediaFromReact(only())).toEqual({
      playlistUrl: url('1'),
      mp4Urls: [mp4('1', '480x600')],
    });
  });
  it('新版：content.mediaAssetUrl，以及与 content 并列的 progressiveSrc', () => {
    tweet(VIDEO);
    const props = { content: { mediaAssetUrl: url('2') }, progressiveSrc: mp4('2', '1920x1080') };
    attach(only().parentElement, fiber(props, 3));
    expect(mediaFromReact(only())).toEqual({
      playlistUrl: url('2'),
      mp4Urls: [mp4('2', '1920x1080')],
    });
  });
  it('封面里的媒体 ID 与数据不符（节点复用的旧数据）：不用', () => {
    tweet(VIDEO);
    only().setAttribute('poster', 'https://pbs.twimg.com/amplify_video_thumb/3/img/x.jpg');
    attach(only().parentElement, fiber({ content: { mediaAssetUrl: url('2') } }, 1));
    expect(mediaFromReact(only())).toBeNull();
  });
  it('没有 React 数据、没有播放列表（直播回放）：null', () => {
    tweet(VIDEO);
    expect(mediaFromReact(only())).toBeNull();
    attach(only().parentElement, fiber({ content: null, variants: [null] }, 1));
    expect(mediaFromReact(only())).toBeNull();
  });
});

const Player = (_: { content: { mediaAssetUrl: string } }) =>
  createElement('div', null, createElement('div', null, createElement('video')));

describe('mediaFromReact：真实的 React 更新', () => {
  it('同一个播放器组件连续换视频：总是拿到当前的地址，不是上一个的', () => {
    document.body.innerHTML = '<div id="root"></div>';
    const root = createRoot(document.getElementById('root') as HTMLElement);
    for (const id of ['1', '2', '3', '4']) {
      flushSync(() =>
        root.render(
          createElement('main', null, [
            createElement('p', { key: 'p' }, id),
            createElement(Player, { key: 'v', content: { mediaAssetUrl: url(id) } }),
          ]),
        ),
      );
      const video = document.querySelector('video') as HTMLVideoElement;
      expect(mediaFromReact(video)?.playlistUrl).toBe(url(id));
    }
    root.unmount();
  });
});

describe('askMedia：隔离环境向页面环境要地址', () => {
  it('没有脚本应答时为 null；应答后拿到地址；页面伪造的非法地址被丢弃', () => {
    tweet(VIDEO);
    const video = document.querySelector('video') as HTMLVideoElement;
    const props = { content: { mediaAssetUrl: url('5') }, progressiveSrc: mp4('5', '720x1280') };
    attach(video.parentElement, fiber(props, 1));
    expect(askMedia(video)).toBeNull();
    const forge = (e: Event) =>
      e.target?.dispatchEvent(
        new CustomEvent('xgs:media', {
          detail: JSON.stringify({ playlistUrl: 'https://evil.example/x.m3u8', mp4Urls: [] }),
        }),
      );
    document.addEventListener('xgs:ask-media', forge, true);
    expect(askMedia(video)).toBeNull();
    document.removeEventListener('xgs:ask-media', forge, true);
    answerMediaAsks(document);
    expect(askMedia(video)).toEqual({
      mediaId: '5',
      playlistUrl: url('5'),
      preview: { url: mp4('5', '720x1280'), width: 720, height: 1280 },
    });
  });
});

describe('tweetVideoTarget / targetOf / activeVideo', () => {
  const mediaOf = (v: HTMLVideoElement) => {
    const id = /(\d+)$/.exec(v.getAttribute('src') ?? '')?.[1];
    return id ? { mediaId: id, playlistUrl: url(id), preview: null } : null;
  };

  it('识别推文自己的视频，带作者与推文 ID', () => {
    const target = tweetVideoTarget(tweet(VIDEO), mediaOf);
    expect(target).toMatchObject({ author: 'alice', tweetId: '111', videos: [{ mediaId: '1' }] });
  });
  it('引用推文里的视频不算；拿不到地址不算', () => {
    expect(tweetVideoTarget(tweet('', `<div role="link">${VIDEO}</div>`), mediaOf)).toBeNull();
    expect(tweetVideoTarget(tweet(VIDEO), () => null)).toBeNull();
  });
  it('同时有 GIF 和视频：仍是 GIF 目标；不传 mediaOf 时不识别视频', () => {
    const gif = '<video src="https://video.twimg.com/tweet_video/GGG.mp4"></video>';
    expect(targetOf(tweet(VIDEO + gif), document, '/home', mediaOf)).toMatchObject({
      sources: [{ mediaId: 'GGG' }],
    });
    expect(targetOf(tweet(VIDEO), document, '/home')).toBeNull();
    // 视频另有入口（右键菜单）：只列普通视频，不含 GIF
    expect(
      videoTargetOf(tweet(VIDEO + gif), document, '/home', () =>
        mediaOf(allVideos()[0] as HTMLVideoElement),
      )?.videos,
    ).toHaveLength(1);
    expect(videoTargetOf(tweet(gif), document, '/home', mediaOf)).toBeNull();
  });
  it('同一个视频有两个 <video>（切换时的过渡）：只算一个，留正在播放的', () => {
    const article = tweet(VIDEO + VIDEO);
    expect(tweetVideoTarget(article, mediaOf)?.videos).toHaveLength(1);
    Object.defineProperty(allVideos()[1], 'paused', { value: false });
    expect(tweetVideoTarget(article, mediaOf)?.videos.map((v) => v.el)).toEqual([allVideos()[1]]);
  });
  it('多个视频：取正在播放的 → 最近播放过的 → 第一个', () => {
    const target = tweetVideoTarget(tweet(VIDEO + VIDEO.replace('/1', '/2')), mediaOf);
    const videos = target?.videos ?? [];
    const never = () => undefined;
    expect(activeVideo(videos, never)?.mediaId).toBe('1');
    expect(activeVideo([], never)).toBeUndefined();
    // 看完第二个、暂停了：仍取第二个
    const played = new Map([[allVideos()[1], 100]]);
    expect(activeVideo(videos, (v) => played.get(v))?.mediaId).toBe('2');
    Object.defineProperty(allVideos()[0], 'paused', { value: false });
    expect(activeVideo(videos, (v) => played.get(v))?.mediaId).toBe('1');
  });
});

describe('pickPreview：弹窗预览用哪一档', () => {
  it('取最长边不低于 600 的最小一档；都不够取最大的；竖版按高算', () => {
    const urls = ['1280x720', '480x270', '640x360'].map((s) => mp4('1', s));
    expect(pickPreview(urls, '1')).toEqual({ url: mp4('1', '640x360'), width: 640, height: 360 });
    expect(pickPreview([mp4('1', '320x180'), mp4('1', '480x270')], '1')?.width).toBe(480);
    expect(pickPreview([mp4('1', '320x568'), mp4('1', '480x852')], '1')?.height).toBe(852);
  });
  it('ext_tw_video 与早年没有编码目录的地址也认', () => {
    const old = 'https://video.twimg.com/ext_tw_video/9/pu/vid/640x360/x.mp4';
    expect(pickPreview([old], '9')?.url).toBe(old);
  });
  it('别的视频、别的域名、不是字符串的都不要', () => {
    const bad = [mp4('2', '640x360'), 'https://evil.example/vid/640x360/x.mp4', null, 1];
    expect(pickPreview(bad, '1')).toBeNull();
  });
});

describe('isOldVideo', () => {
  const master = '#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=480x270\n/amplify_video/1/pl/a.m3u8\n';
  const respond = (media: string) =>
    vi.stubGlobal('fetch', async (u: string) => new Response(u === url('1') ? master : media));
  const check = () => isOldVideo(url('1'), new AbortController().signal);
  afterEach(() => vi.unstubAllGlobals());

  it('TS 分段是早年的格式；fMP4 不是；查不到时当作支持', async () => {
    respond('#EXTM3U\n#EXTINF:3.0,\n/a.ts\n');
    expect(await check()).toBe(true);
    respond('#EXTM3U\n#EXT-X-MAP:URI="/i.mp4"\n#EXTINF:3.0,\n/a.m4s\n');
    expect(await check()).toBe(false);
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('offline');
    });
    expect(await check()).toBe(false);
  });
});
