// @vitest-environment happy-dom
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { beforeEach, describe, expect, it } from 'vitest';
import type { VideoSource } from '../core/types';
import { activeVideo, normalizeSource, targetOf, tweetVideoTarget } from './x';
import { answerPlaylistAsks, askPlaylist, parsePlaylistUrl, playlistFromReact } from './xVideo';

const url = (id: string) => `https://video.twimg.com/amplify_video/${id}/pl/aB-c_1.m3u8?tag=14&v=x`;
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
      { lengthMs: 10_001 },
      { lengthMs: 0 },
      { lengthMs: Number.NaN },
      { startMs: -1 },
      { startMs: Number.POSITIVE_INFINITY },
    ]) {
      expect(normalizeSource({ ...source, ...patch })).toBeNull();
    }
  });
});

describe('playlistFromReact', () => {
  const only = () => document.querySelector('video') as HTMLVideoElement;

  it('旧版：variants 里的 m3u8', () => {
    tweet(VIDEO);
    const variants = [{ src: 'https://video.twimg.com/a.mp4' }, { src: url('1') }];
    attach(only().parentElement?.parentElement, fiber({ variants }, 2));
    expect(playlistFromReact(only())).toBe(url('1'));
  });
  it('新版：content.mediaAssetUrl', () => {
    tweet(VIDEO);
    attach(only().parentElement, fiber({ content: { mediaAssetUrl: url('2') } }, 3));
    expect(playlistFromReact(only())).toBe(url('2'));
  });
  it('封面里的媒体 ID 与数据不符（节点复用的旧数据）：不用', () => {
    tweet(VIDEO);
    only().setAttribute('poster', 'https://pbs.twimg.com/amplify_video_thumb/3/img/x.jpg');
    attach(only().parentElement, fiber({ content: { mediaAssetUrl: url('2') } }, 1));
    expect(playlistFromReact(only())).toBeNull();
  });
  it('没有 React 数据、没有播放列表（直播回放）：null', () => {
    tweet(VIDEO);
    expect(playlistFromReact(only())).toBeNull();
    attach(only().parentElement, fiber({ content: null, variants: [null] }, 1));
    expect(playlistFromReact(only())).toBeNull();
  });
});

const Player = (_: { content: { mediaAssetUrl: string } }) =>
  createElement('div', null, createElement('div', null, createElement('video')));

describe('playlistFromReact：真实的 React 更新', () => {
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
      expect(playlistFromReact(document.querySelector('video') as HTMLVideoElement)).toBe(url(id));
    }
    root.unmount();
  });
});

describe('askPlaylist：隔离环境向页面环境要地址', () => {
  it('没有脚本应答时为 null；应答后拿到地址；页面伪造的非法地址被丢弃', () => {
    tweet(VIDEO);
    const video = document.querySelector('video') as HTMLVideoElement;
    attach(video.parentElement, fiber({ content: { mediaAssetUrl: url('5') } }, 1));
    expect(askPlaylist(video)).toBeNull();
    const forge = (e: Event) =>
      e.target?.dispatchEvent(
        new CustomEvent('xgs:playlist', { detail: 'https://evil.example/x.m3u8' }),
      );
    document.addEventListener('xgs:ask-playlist', forge, true);
    expect(askPlaylist(video)).toBeNull();
    document.removeEventListener('xgs:ask-playlist', forge, true);
    answerPlaylistAsks(document);
    expect(askPlaylist(video)).toBe(url('5'));
  });
});

describe('tweetVideoTarget / targetOf / activeVideo', () => {
  const playlistOf = (v: HTMLVideoElement) => {
    const id = /(\d+)$/.exec(v.getAttribute('src') ?? '')?.[1];
    return id ? url(id) : null;
  };

  it('识别推文自己的视频，带作者与推文 ID', () => {
    const target = tweetVideoTarget(tweet(VIDEO), playlistOf);
    expect(target).toMatchObject({ author: 'alice', tweetId: '111', videos: [{ mediaId: '1' }] });
  });
  it('引用推文里的视频不算；拿不到地址不算', () => {
    expect(tweetVideoTarget(tweet('', `<div role="link">${VIDEO}</div>`), playlistOf)).toBeNull();
    expect(tweetVideoTarget(tweet(VIDEO), () => null)).toBeNull();
  });
  it('同时有 GIF 和视频：仍是 GIF 目标；不传 playlistOf 时不识别视频', () => {
    const gif = '<video src="https://video.twimg.com/tweet_video/GGG.mp4"></video>';
    expect(targetOf(tweet(VIDEO + gif), document, '/home', playlistOf)).toMatchObject({
      sources: [{ mediaId: 'GGG' }],
    });
    expect(targetOf(tweet(VIDEO), document, '/home')).toBeNull();
  });
  it('多个视频：取正在播放的 → 最近播放过的 → 第一个', () => {
    const target = tweetVideoTarget(tweet(VIDEO + VIDEO.replace('/1', '/2')), playlistOf);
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
