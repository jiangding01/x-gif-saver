// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';
import {
  findActionBar,
  findOwnGifs,
  gifMediaIdFrom,
  gifPlayerAt,
  gifsAt,
  modalTarget,
  mp4UrlFor,
  normalizeSource,
  parseStatusHref,
  targetOf,
  tweetTarget,
} from './x';

describe('gifMediaIdFrom', () => {
  it('从 GIF 视频地址解析媒体 ID', () => {
    expect(gifMediaIdFrom('https://video.twimg.com/tweet_video/HWz0LgxbUAEtAWN.mp4', null)).toBe(
      'HWz0LgxbUAEtAWN',
    );
  });

  it('src 为空时从 poster 推导', () => {
    expect(
      gifMediaIdFrom(null, 'https://pbs.twimg.com/tweet_video_thumb/HWz0LgxbUAEtAWN.jpg'),
    ).toBe('HWz0LgxbUAEtAWN');
  });

  it('普通视频不命中', () => {
    expect(gifMediaIdFrom('blob:https://x.com/1234', null)).toBeNull();
    expect(
      gifMediaIdFrom(null, 'https://pbs.twimg.com/amplify_video_thumb/1846/img/abc.jpg'),
    ).toBeNull();
    expect(
      gifMediaIdFrom('https://video.twimg.com/ext_tw_video/1/pu/vid/480x480/a.mp4', null),
    ).toBeNull();
  });

  it('拼回 mp4 地址', () => {
    expect(mp4UrlFor('HWz0LgxbUAEtAWN')).toBe(
      'https://video.twimg.com/tweet_video/HWz0LgxbUAEtAWN.mp4',
    );
  });
});

describe('normalizeSource', () => {
  const base = { mediaId: 'HWz0LgxbUAEtAWN', author: 'alice', tweetId: '111' };

  it('丢弃 content 给的地址，按媒体 ID 重新拼', () => {
    expect(normalizeSource({ ...base, mp4Url: 'https://evil.example/x.mp4' })).toEqual({
      ...base,
      mp4Url: 'https://video.twimg.com/tweet_video/HWz0LgxbUAEtAWN.mp4',
    });
  });

  it('媒体 ID 不合法返回 null', () => {
    for (const mediaId of ['', '../a', 'a/b', 'a.mp4?x=', 'a b']) {
      expect(normalizeSource({ ...base, mediaId, mp4Url: '' })).toBeNull();
    }
    expect(normalizeSource({ ...base, mediaId: 1 as unknown as string, mp4Url: '' })).toBeNull();
  });
});

describe('parseStatusHref', () => {
  it('解析作者与推文 ID', () => {
    expect(parseStatusHref('/jiangding01/status/2120459074362114107')).toEqual({
      author: 'jiangding01',
      tweetId: '2120459074362114107',
    });
  });

  it('忽略 analytics 等子路径后缀', () => {
    expect(parseStatusHref('/a_b/status/123/analytics')?.tweetId).toBe('123');
  });

  it('非 status 链接返回 null', () => {
    expect(parseStatusHref('/jiangding01')).toBeNull();
  });
});

// 以下 DOM 片段按 2026-11-11 在 x.com 实测的结构裁剪，只保留识别依赖的属性（TECH-DESIGN 风险 R2）
const gifVideo = (id: string) =>
  `<video poster="https://pbs.twimg.com/tweet_video_thumb/${id}.jpg" src="https://video.twimg.com/tweet_video/${id}.mp4"></video>`;
const actionBar = `<div role="group"><button data-testid="reply"></button><button data-testid="like"></button><div data-testid="harvester-button"></div></div>`;
const statusTime = (path: string) => `<a href="${path}"><time datetime="2026-11-11"></time></a>`;
/** 引用卡片：time 不在 <a> 里；自带的 role="group" 模拟卡片里可能出现的其他 group */
const quote = (inner: string) =>
  `<div role="link" tabindex="0"><time datetime="2026-11-10"></time>${inner}<div role="group"><button data-testid="reply"></button></div></div>`;
const tweet = (inner: string) =>
  `<article data-testid="tweet">${statusTime('/alice/status/111')}${inner}${actionBar}</article>`;

const mount = (html: string): Element => {
  document.body.innerHTML = html;
  const first = document.body.firstElementChild;
  if (!first) throw new Error('empty fixture');
  return first;
};

describe('findOwnGifs / tweetTarget', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('推文自带 GIF：返回媒体与作者信息', () => {
    const article = mount(tweet(gifVideo('AAA')));
    expect(findOwnGifs(article)).toEqual([
      {
        mediaId: 'AAA',
        mp4Url: 'https://video.twimg.com/tweet_video/AAA.mp4',
        author: 'alice',
        tweetId: '111',
      },
    ]);
    const target = tweetTarget(article);
    expect(target?.actionBar.querySelector('[data-testid="harvester-button"]')).not.toBeNull();
  });

  it('引用推文里的 GIF 不算，外层无 GIF 时不出按钮', () => {
    const article = mount(tweet(quote(gifVideo('QQQ'))));
    expect(findOwnGifs(article)).toEqual([]);
    expect(tweetTarget(article)).toBeNull();
  });

  it('外层与引用都带 GIF：只取引用卡片外的', () => {
    const article = mount(tweet(gifVideo('OUT') + quote(gifVideo('IN'))));
    expect(findOwnGifs(article).map((g) => g.mediaId)).toEqual(['OUT']);
  });

  it('多个 GIF 按 DOM 顺序去重', () => {
    const article = mount(tweet(gifVideo('A1') + gifVideo('A2') + gifVideo('A1')));
    expect(findOwnGifs(article).map((g) => g.mediaId)).toEqual(['A1', 'A2']);
  });

  it('普通视频、图片推文不出按钮', () => {
    const article = mount(
      tweet(
        '<video poster="https://pbs.twimg.com/amplify_video_thumb/1/img/x.jpg" src="blob:https://x.com/1"></video><img src="https://pbs.twimg.com/media/abc.jpg">',
      ),
    );
    expect(tweetTarget(article)).toBeNull();
  });

  it('操作栏不会选到引用卡片里的 group', () => {
    const article = mount(tweet(quote('') + gifVideo('AAA')));
    const bar = findActionBar(article);
    expect(bar?.closest('div[role="link"]')).toBeNull();
    expect(bar?.querySelector('[data-testid="harvester-button"]')).not.toBeNull();
  });

  it('有 GIF 但操作栏还没渲染：返回 null，等下次扫描', () => {
    const article = mount(
      `<article data-testid="tweet">${statusTime('/alice/status/111')}${gifVideo('AAA')}</article>`,
    );
    expect(tweetTarget(article)).toBeNull();
  });
});

describe('modalTarget', () => {
  // 实测：最外层 group 包着整个弹窗（含右侧 article），媒体区与底部操作栏都不在 article 里
  const modal = (media: string) =>
    `<div role="group"><div role="dialog" aria-modal="true">
      <div data-testid="swipe-to-dismiss">${media}</div>
      ${actionBar}
      <article data-testid="tweet">${statusTime('/bob/status/222')}${actionBar}</article>
    </div></div>`;

  it('从弹窗媒体区取 GIF，作者与推文 ID 来自地址栏', () => {
    mount(modal(gifVideo('MMM')));
    const target = modalTarget(document, '/bob/status/222/video/1');
    expect(target?.sources).toEqual([
      {
        mediaId: 'MMM',
        mp4Url: 'https://video.twimg.com/tweet_video/MMM.mp4',
        author: 'bob',
        tweetId: '222',
      },
    ]);
    expect(target?.actionBar.closest('article')).toBeNull();
    expect(target?.actionBar.querySelector('article')).toBeNull();
    expect(target?.container.getAttribute('role')).toBe('dialog');
  });

  it('弹窗里是图片或普通视频：返回 null', () => {
    mount(modal('<img src="https://pbs.twimg.com/media/abc.jpg">'));
    expect(modalTarget(document, '/bob/status/222/photo/1')).toBeNull();
  });

  it('地址栏不是推文地址：返回 null', () => {
    mount(modal(gifVideo('MMM')));
    expect(modalTarget(document, '/i/chat')).toBeNull();
  });

  it('没有弹窗：返回 null', () => {
    mount(tweet(gifVideo('AAA')));
    expect(modalTarget(document, '/alice/status/111')).toBeNull();
  });
});

describe('targetOf（Q3-5 点击时只识别这一个容器）', () => {
  const modal = (media: string) =>
    `<div role="group"><div role="dialog" aria-modal="true">
      <div data-testid="swipe-to-dismiss">${media}</div>
      ${actionBar}
      <article data-testid="tweet">${statusTime('/bob/status/222')}${actionBar}</article>
    </div></div>`;

  it('推文容器：与 tweetTarget 相同', () => {
    const article = mount(tweet(gifVideo('AAA')));
    expect(targetOf(article, document, '/home')).toEqual(tweetTarget(article));
    expect(targetOf(article, document, '/home')).toMatchObject({ sources: [{ mediaId: 'AAA' }] });
  });

  it('推文已被虚拟滚动摘掉：返回 null', () => {
    const article = mount(tweet(gifVideo('AAA')));
    article.remove();
    expect(targetOf(article, document, '/home')).toBeNull();
  });

  it('弹窗容器：当前弹窗就是它时返回弹窗目标', () => {
    mount(modal(gifVideo('MMM')));
    const dialog = document.querySelector('[role="dialog"]');
    if (!dialog) throw new Error('no dialog');
    expect(targetOf(dialog, document, '/bob/status/222/video/1')).toMatchObject({
      sources: [{ mediaId: 'MMM' }],
    });
  });

  it('弹窗已换成别的、或地址栏已不是推文：返回 null', () => {
    mount(modal(gifVideo('MMM')));
    const old = document.querySelector('[role="dialog"]');
    if (!old) throw new Error('no dialog');
    expect(targetOf(old, document, '/i/chat')).toBeNull();
    mount(modal(gifVideo('NNN')));
    expect(targetOf(old, document, '/bob/status/222/video/1')).toBeNull();
  });
});

describe('gifPlayerAt / gifsAt（右键菜单兜底）', () => {
  /** GIF 播放器：X 在播放器上盖了一层 div，右键落在覆盖层上 */
  const player = (id: string) =>
    `<div data-testid="videoComponent">${gifVideo(id)}<div class="overlay"><span>GIF</span></div></div>`;
  const at = (selector: string) => {
    const el = document.querySelector(selector);
    if (!el) throw new Error(`no ${selector}`);
    return el;
  };

  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('右键落在 GIF 覆盖层上：识别为 GIF 播放器，只存这一个', () => {
    mount(tweet(player('A1') + player('A2')));
    const overlay = document.querySelectorAll('.overlay')[1] as Element;
    expect(gifPlayerAt(overlay)?.getAttribute('src')).toContain('A2');
    // 推文有两个 GIF：带上它的序号，文件名与按钮存全部时的 _2 一致
    expect(gifsAt(overlay, '/home')).toEqual({
      sources: [{ mediaId: 'A2', mp4Url: mp4UrlFor('A2'), author: 'alice', tweetId: '111' }],
      numbering: { total: 2, indexes: [2] },
    });
  });

  it('推文只有一个 GIF：不带序号', () => {
    mount(tweet(player('A1') + quote(player('IN'))));
    expect(gifsAt(at('.overlay'), '/home')).toEqual({
      sources: [{ mediaId: 'A1', mp4Url: mp4UrlFor('A1'), author: 'alice', tweetId: '111' }],
    });
  });

  it('普通视频播放器不算 GIF', () => {
    mount(
      tweet(
        '<div data-testid="videoComponent"><video src="blob:https://x.com/1"></video><div class="overlay"></div></div>',
      ),
    );
    expect(gifPlayerAt(at('.overlay'))).toBeNull();
    expect(gifsAt(at('.overlay'), '/home')).toBeNull();
  });

  it('右键在推文正文：存这条推文自己的全部 GIF，不含引用推文的', () => {
    mount(tweet(`<p class="text">hi</p>${player('OUT')}${quote(player('IN'))}`));
    expect(gifsAt(at('.text'), '/home')).toEqual({
      sources: [{ mediaId: 'OUT', mp4Url: mp4UrlFor('OUT'), author: 'alice', tweetId: '111' }],
    });
  });

  it('右键在引用卡片里的 GIF：归属取引用卡片里的 status 链接，拿不到时留空', () => {
    // 外层推文另有两个 GIF：引用卡片里的 GIF 不属于外层，不带序号
    mount(
      tweet(
        player('O1') + player('O2') + quote(`<a href="/carol/status/333">x</a>${player('IN')}`),
      ),
    );
    expect(gifsAt(at('div[role="link"] .overlay'), '/home')).toEqual({
      sources: [{ mediaId: 'IN', mp4Url: mp4UrlFor('IN'), author: 'carol', tweetId: '333' }],
    });
    mount(tweet(quote(player('IN2'))));
    expect(gifsAt(at('div[role="link"] .overlay'), '/home')?.sources[0]).toMatchObject({
      mediaId: 'IN2',
      author: '',
      tweetId: '',
    });
  });

  it('大图弹窗里的 GIF：作者与推文 ID 来自地址栏', () => {
    mount(`<div role="dialog" aria-modal="true">${player('MMM')}</div>`);
    expect(gifsAt(at('.overlay'), '/bob/status/222/video/1')).toEqual({
      sources: [{ mediaId: 'MMM', mp4Url: mp4UrlFor('MMM'), author: 'bob', tweetId: '222' }],
    });
  });

  it('大图弹窗里有多个 GIF：带上序号；右侧 article 里的 GIF 不计入', () => {
    mount(
      `<div role="dialog" aria-modal="true">${player('M1')}${player('M2')}<article data-testid="tweet">${statusTime('/bob/status/222')}${player('R1')}</article></div>`,
    );
    const second = document.querySelectorAll('.overlay')[1] as Element;
    expect(gifsAt(second, '/bob/status/222/video/2')).toEqual({
      sources: [{ mediaId: 'M2', mp4Url: mp4UrlFor('M2'), author: 'bob', tweetId: '222' }],
      numbering: { total: 2, indexes: [2] },
    });
    // 右键在弹窗其他位置：存全部，不带序号
    expect(
      gifsAt(at('[role="dialog"]'), '/bob/status/222/video/1')?.sources.map((g) => g.mediaId),
    ).toEqual(['M1', 'M2']);
  });

  it('没有 GIF 的推文、推文外：返回 null', () => {
    mount(tweet('<p class="text">hi</p>'));
    expect(gifsAt(at('.text'), '/home')).toBeNull();
    mount('<nav class="side">menu</nav>');
    expect(gifsAt(at('.side'), '/home')).toBeNull();
  });
});

// 新版 X 网页：按 2027-01-01 实测的未登录页面裁剪（TECH-DESIGN 风险 R2）
describe('新版 X 网页（没有 data-testid 和 <time>）', () => {
  const newPlayer = (id: string, label = '') =>
    `<div><video src="https://video.twimg.com/tweet_video/${id}.mp4" poster="https://pbs.twimg.com/tweet_video_thumb/${id}?format=webp&name=large"></video><div data-press-control="" data-slot="xds-context-menu-trigger"><button type="button"></button><div class="overlay">GIF${label}</div></div></div>`;
  const newBar =
    '<div role="group"><div data-engagement-action="reply"><button></button></div><div data-engagement-action="like"><button></button></div><div><button data-engagement-action="share"></button></div></div>';
  const avatar = (author: string) =>
    `<div data-post-avatar="true"></div><a href="/${author}">name</a>`;
  const sourceLabel = '<a href="/origin/status/999">Origin</a>';
  /** 详情页的焦点推文：外面没有 data-href */
  const focal = (inner: string) =>
    `<article>${avatar('Alice')}${inner}<a href="/Alice/status/111">21:51</a>${newBar}</article>`;
  const timeline = (inner: string) =>
    `<div role="article" data-href="/Alice/status/111"><article role="none">${avatar('Alice')}<a href="/Alice/status/111">1h</a>${inner}${newBar}</article></div>`;
  const newQuote = (inner: string) =>
    `<div data-slot="embedded-tweet-frame" role="link" data-href="/carol/status/333"><article>${avatar('carol')}${inner}</article></div>`;
  const alice = (id: string) => ({
    mediaId: id,
    mp4Url: mp4UrlFor(id),
    author: 'Alice',
    tweetId: '111',
  });
  const at = (selector: string): Element => {
    const el = document.querySelector(selector);
    if (!el) throw new Error(`no ${selector}`);
    return el;
  };

  it('封面地址没有扩展名也能解析', () => {
    expect(
      gifMediaIdFrom(null, 'https://pbs.twimg.com/tweet_video_thumb/Ab_-1?format=webp&name=large'),
    ).toBe('Ab_-1');
  });

  it('详情页：作者取推文自己的，不取 GIF 来源标注和正文里的推文链接', () => {
    mount(focal(`<a href="/other/status/888">link</a>${newPlayer('AAA', sourceLabel)}`));
    const target = tweetTarget(at('article'));
    expect(target?.sources).toEqual([alice('AAA')]);
    expect(target?.actionBar.querySelector('[data-engagement-action="share"]')).not.toBeNull();
  });

  it('详情页：正文链接到同一作者的另一条推文时，仍取自己的 ID', () => {
    mount(focal(`<a href="/Alice/status/100">earlier</a>${newPlayer('AAA')}`));
    expect(tweetTarget(at('article'))?.sources).toEqual([alice('AAA')]);
  });

  it('旧版推文没有时间戳链接（如广告）：不走新版识别，不出按钮', () => {
    mount(
      `<article data-testid="tweet"><a href="/ad">ad</a><a href="/ad/status/5/analytics"></a>${gifVideo('AD')}${actionBar}</article>`,
    );
    expect(tweetTarget(at('article'))).toBeNull();
  });

  it('时间线：作者与推文 ID 取外层的 data-href', () => {
    mount(timeline(newPlayer('AAA', sourceLabel)));
    expect(tweetTarget(at('article'))?.sources).toEqual([alice('AAA')]);
  });

  it('引用卡片里嵌套的 article 不算独立推文，GIF 不算外层的', () => {
    mount(timeline(newQuote(newPlayer('IN'))));
    const articles = [...document.querySelectorAll('article')];
    expect(articles).toHaveLength(2);
    expect(articles.map(tweetTarget)).toEqual([null, null]);
  });

  it('右键 GIF：存这一个；右键操作栏：存推文自己的全部', () => {
    mount(timeline(newPlayer('A1') + newPlayer('A2') + newQuote(newPlayer('IN'))));
    const second = document.querySelectorAll('.overlay')[1] as Element;
    expect(gifsAt(second, '/home')).toEqual({
      sources: [alice('A2')],
      numbering: { total: 2, indexes: [2] },
    });
    expect(gifsAt(at('[data-engagement-action="share"]'), '/home')).toEqual({
      sources: [alice('A1'), alice('A2')],
    });
  });

  it('右键引用卡片：在 GIF 上归属被引用推文，在文字上存外层的', () => {
    mount(timeline(newPlayer('OUT') + newQuote(`<p class="text">hi</p>${newPlayer('IN')}`)));
    expect(gifsAt(at('[role="link"] .overlay'), '/home')).toEqual({
      sources: [{ mediaId: 'IN', mp4Url: mp4UrlFor('IN'), author: 'carol', tweetId: '333' }],
    });
    expect(gifsAt(at('[role="link"] .text'), '/home')).toEqual({ sources: [alice('OUT')] });
  });

  it('普通视频的覆盖层不算 GIF，不拦截右键', () => {
    mount(
      timeline(
        '<div><video src="blob:https://x.com/1"></video><div data-slot="xds-context-menu-trigger" class="overlay"></div></div>',
      ),
    );
    expect(gifPlayerAt(at('.overlay'))).toBeNull();
  });
});
