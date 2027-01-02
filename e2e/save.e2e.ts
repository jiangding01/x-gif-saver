// 端到端：加载构建好的扩展，在样本推文页上走完「点击 → 转换 → 下载」的完整链路
// （content script → background → offscreen → Worker → chrome.downloads）。
// 不访问真实网络：x.com 页面由 Playwright 的 route 提供，GIF 视频由本地 HTTPS 服务提供。

import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { type BrowserContext, chromium, expect, type Page, test } from '@playwright/test';

const ROOT = path.resolve(import.meta.dirname, '..');
const EXTENSION = path.join(ROOT, '.output/chrome-mv3');
const SAMPLE_MP4 = path.join(ROOT, 'src/pipeline/__fixtures__/testsrc-480-15fps-65f.mp4');
const CLIP_DIR = path.join(ROOT, 'src/pipeline/__fixtures__/clip');
const TWEET_ID = '1866000000000000001';
const TWEET_URL = `https://x.com/e2e_user/status/${TWEET_ID}`;

let context: BrowserContext;
let userDataDir: string;
let downloadDir: string;
let videoServer: Server;
/** 为 true 时视频服务返回 500，模拟下载源视频失败 */
let videoDown = false;
/** 视频服务收到的普通视频请求（文件名），用来确认只下载了片段用到的分段 */
let clipRequests: string[] = [];

const CLIP_PATH = '/amplify_video/2139000000000000001';
/** 实际只有 480 这一档有文件：选错档会 404，用例失败 */
const MASTER = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=256000,RESOLUTION=320x180,CODECS="mp4a.40.2,avc1.4D401E"
${CLIP_PATH}/pl/avc1/320x180/media.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2176000,RESOLUTION=1280x720,CODECS="mp4a.40.2,avc1.640020"
${CLIP_PATH}/pl/avc1/1280x720/media.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=832000,RESOLUTION=480x270,CODECS="mp4a.40.2,avc1.64001E"
${CLIP_PATH}/pl/avc1/480x270/media.m3u8
`;

/**
 * 本地假冒 video.twimg.com：GIF 视频由 offscreen 里的 Worker 下载，Playwright 的 route 拦不到 Worker 的请求，
 * 所以用 --host-resolver-rules 把域名解析到本机的 HTTPS 服务。证书用 openssl 临时生成，不进仓库
 */
const startVideoServer = async (dir: string): Promise<number> => {
  const key = path.join(dir, 'key.pem');
  const cert = path.join(dir, 'cert.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-keyout',
      key,
      '-out',
      cert,
    ].concat(['-subj', '/CN=video.twimg.com']),
    { stdio: 'ignore' },
  );
  const mp4 = await readFile(SAMPLE_MP4);
  videoServer = createServer(
    { key: await readFile(key), cert: await readFile(cert) },
    (req, res) => {
      const pathname = (req.url ?? '').split('?')[0] as string;
      const clip = pathname.startsWith(CLIP_PATH) ? path.basename(pathname) : null;
      if (clip) {
        if (videoDown) {
          res.writeHead(500, { 'access-control-allow-origin': '*' }).end();
          return;
        }
        clipRequests.push(clip);
        const isMaster = clip === 'master.m3u8';
        const found = isMaster || pathname === `${CLIP_PATH}/pl/avc1/480x270/${clip}`;
        const send = (status: number, body?: string | Buffer) =>
          res.writeHead(status, { 'access-control-allow-origin': '*' }).end(body);
        if (!found) send(404);
        else if (isMaster) send(200, MASTER);
        else
          readFile(path.join(CLIP_DIR, clip)).then(
            (body) => send(200, body),
            () => send(404),
          );
        return;
      }
      if (!/^\/tweet_video\/[\w-]+\.mp4/.test(req.url ?? '')) {
        res.writeHead(404).end();
        return;
      }
      if (videoDown) {
        res.writeHead(500, { 'access-control-allow-origin': '*' }).end();
        return;
      }
      res
        .writeHead(200, { 'content-type': 'video/mp4', 'access-control-allow-origin': '*' })
        .end(mp4);
    },
  );
  await new Promise<void>((resolve) => videoServer.listen(0, '127.0.0.1', resolve));
  return (videoServer.address() as AddressInfo).port;
};

// biome-ignore lint/correctness/noEmptyPattern: Playwright 要求第一个参数写成解构形式，这里不用任何 fixture
test.beforeAll(async ({}, testInfo) => {
  const lang = testInfo.project.name;
  userDataDir = await mkdtemp(path.join(tmpdir(), 'xgs-e2e-'));
  const port = await startVideoServer(userDataDir);
  // 默认下载目录放进临时目录：测试里恢复 Chrome 的默认下载行为，文件名才走扩展的 onDeterminingFilename
  downloadDir = path.join(userDataDir, 'downloads');
  await mkdir(path.join(userDataDir, 'Default'), { recursive: true });
  await writeFile(
    path.join(userDataDir, 'Default/Preferences'),
    JSON.stringify({ download: { default_directory: downloadDir, prompt_for_download: false } }),
  );
  // 扩展只能在完整 Chromium 里加载（headless shell 不支持），channel: 'chromium' 用新版无头模式
  context = await chromium.launchPersistentContext(userDataDir, {
    channel: 'chromium',
    headless: true,
    ignoreHTTPSErrors: true,
    args: [
      `--disable-extensions-except=${EXTENSION}`,
      `--load-extension=${EXTENSION}`,
      `--host-resolver-rules=MAP video.twimg.com 127.0.0.1:${port}`,
      '--ignore-certificate-errors',
      `--lang=${lang}`,
    ],
    env: { ...process.env, LANGUAGE: lang.replace('-', '_') },
  });
  // CI（Linux）上必须真的切到了该语言，否则两个项目测的是同一种语言
  if (process.platform === 'linux') {
    const ui = await (await extensionWorker()).evaluate(() => chrome.i18n.getUILanguage());
    expect(ui).toBe(lang);
  }
  const html = await readFile(path.join(import.meta.dirname, 'fixtures/tweet.html'), 'utf8');
  const newHtml = await readFile(path.join(import.meta.dirname, 'fixtures/tweet-new.html'), 'utf8');
  /** ?video：把样本页的 GIF 换成普通视频，React 数据的位置按两版网页实测 */
  const toVideo = (page: string, isNew: boolean) =>
    page.replace(
      /<video[\s\S]*?<\/video>/,
      `<div><video muted poster="https://pbs.twimg.com/media/E2ECOVER.jpg"></video></div>
      <script>
        (async () => {
          const playlist = 'https://video.twimg.com${CLIP_PATH}/pl/master.m3u8?tag=14&v=abc';
          const video = document.querySelector('video');
          const wrap = (props, depth) => (depth ? { memoizedProps: {}, return: wrap(props, depth - 1) } : { memoizedProps: props });
          if (${isNew}) video.parentElement.__reactFiber$e2e = wrap({ content: { mediaAssetUrl: playlist } }, 3);
          else video.parentElement.parentElement.__reactFiber$e2e = wrap({ variants: [{ src: playlist, type: 'application/x-mpegURL' }] }, 2);
          video.src = URL.createObjectURL(await (await fetch('/full.mp4')).blob());
        })();
      </script>`,
    );
  const clipMp4 = await readFile(path.join(CLIP_DIR, 'full.mp4'));
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.hostname === 'x.com') {
      // ?no-bar：去掉操作栏，模拟 X 改版导致按钮注入失效
      // ?new-web：新版 X 网页的结构；?video：推文带的是普通视频
      if (url.pathname === '/full.mp4') {
        return route.fulfill({ contentType: 'video/mp4', body: clipMp4 });
      }
      const isNew = url.searchParams.has('new-web');
      if (url.searchParams.has('video')) {
        const video = toVideo(isNew ? newHtml : html, isNew);
        return route.fulfill({ contentType: 'text/html; charset=utf-8', body: video });
      }
      const body = url.searchParams.has('new-web')
        ? newHtml
        : url.searchParams.has('no-bar')
          ? html.replace(/<!-- ACTION_BAR[\s\S]*?\/ACTION_BAR -->/, '')
          : html;
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body });
    }
    if (['chrome-extension:', 'blob:', 'data:'].includes(url.protocol)) return route.continue();
    return route.abort();
  });
});

test.afterAll(async () => {
  await context?.close();
  videoServer?.close();
  await rm(userDataDir, { recursive: true, force: true });
});

const openTweet = async (query = ''): Promise<Page> => {
  const page = await context.newPage();
  // Playwright 默认接管下载并改成随机文件名，会绕过扩展的文件名认领；恢复 Chrome 的默认行为
  const cdp = await context.newCDPSession(page);
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'default' });
  await page.goto(`${TWEET_URL}${query}`);
  return page;
};

/** 扩展的 service worker；刚启动时可能还没注册，等它出现（CI 机器较慢时会遇到） */
const extensionWorker = async () =>
  context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));

/** 扩展当前界面语言下的文案（与 chrome.i18n 规则一致：键名里的 . 换成 _） */
const t = async (key: string, substitutions: string[] = []) =>
  (await extensionWorker()).evaluate(([name, subs]) => chrome.i18n.getMessage(name, subs), [
    key.replaceAll('.', '_'),
    substitutions,
  ] as const);

const escapeRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 最近一次完成的下载：路径（相对下载目录）、尺寸与文件头 */
const latestDownload = async () => {
  const [item] = await (await extensionWorker()).evaluate(() =>
    chrome.downloads.search({ state: 'complete', orderBy: ['-startTime'], limit: 1 }),
  );
  if (!item) throw new Error('没有完成的下载');
  const bytes = await readFile(item.filename);
  return {
    relative: path.relative(downloadDir, item.filename),
    size: bytes.length,
    header: bytes.subarray(0, 6).toString('latin1'),
    // GIF 逻辑屏幕宽高：第 6–9 字节，小端
    width: bytes.readUInt16LE(6),
    height: bytes.readUInt16LE(8),
    bytes,
  };
};

/** 在页面里解码 GIF：总时长（毫秒），以及首帧画面对应素材的第几秒（素材亮度随时间线性变亮） */
const inspectClip = (page: Page, gif: Buffer) =>
  page.evaluate(async (base64) => {
    const data = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const decoder = new ImageDecoder({ data, type: 'image/gif' });
    await decoder.tracks.ready;
    await decoder.completed;
    const count = decoder.tracks.selectedTrack?.frameCount ?? 0;
    let durationUs = 0;
    let firstLuma = 0;
    for (let frameIndex = 0; frameIndex < count; frameIndex++) {
      const { image } = await decoder.decode({ frameIndex });
      durationUs += image.duration ?? 0;
      if (frameIndex === 0) {
        const ctx = new OffscreenCanvas(image.displayWidth, image.displayHeight).getContext('2d');
        if (!ctx) throw new Error('no 2d context');
        ctx.drawImage(image, 0, 0);
        const { data: px } = ctx.getImageData(0, 0, image.displayWidth, image.displayHeight);
        let sum = 0;
        for (let i = 0; i < px.length; i += 4) sum += px[i] as number;
        firstLuma = sum / (px.length / 4);
      }
      image.close();
    }
    // 限幅 YUV → RGB：灰度 = (Y - 16) × 255 / 219，Y = 16 + 18 × 秒
    return { count, durationMs: durationUs / 1000, startSec: (firstLuma * 219) / 255 / 18 };
  }, gif.toString('base64'));

test('按钮不撑高操作栏：否则顶对齐的原生图标（Grok）会与同排错开', async () => {
  const page = await openTweet();
  const host = page.locator('xgs-save-button');
  await expect(host.locator('button.save')).toBeVisible();
  // 在同一次同步执行里量「有按钮」和「去掉按钮」两种高度，避免内容脚本中途重新挂载
  const measured = await host.evaluate((el) => {
    const bar = el.parentElement as HTMLElement;
    const center = (r: DOMRect) => r.top + r.height / 2;
    const withButton = bar.getBoundingClientRect();
    const offset = Math.abs(center(el.getBoundingClientRect()) - center(withButton));
    el.remove();
    return { withButton: withButton.height, native: bar.getBoundingClientRect().height, offset };
  });
  expect(measured.native).toBe(20);
  expect(measured.withButton).toBe(measured.native);
  expect(measured.offset).toBeLessThan(0.5);
  await page.close();
});

test('左键点按钮：用默认预设转换，按模板命名下载', async () => {
  const page = await openTweet();
  const button = page.locator('xgs-save-button button.save');
  await expect(button).toHaveAttribute('aria-label', await t('button.idle'));
  await button.click();

  await expect(button).toHaveAttribute('data-kind', 'done', { timeout: 45_000 });
  const saved = escapeRe(await t('button.saved', ['']));
  await expect(button).toHaveAttribute('title', new RegExp(`^${saved}.+ · 480×480 · 15fps$`));
  const file = await latestDownload();
  expect(file.relative).toMatch(new RegExp(`^X-GIF/${TWEET_ID}_e2e_user( \\(\\d+\\))?\\.gif$`));
  expect(file).toMatchObject({ header: 'GIF89a', width: 480, height: 480 });
  await page.close();
});

test('右键按钮选「表情包」：只这一次用该预设，体积在 1MB 以内', async () => {
  const page = await openTweet();
  const button = page.locator('xgs-save-button button.save');
  await button.click({ button: 'right' });
  const stickerName = await t('preset.sticker');
  const sticker = page.locator('xgs-save-button [role="menuitem"]', { hasText: stickerName });
  await expect(sticker).toBeVisible();
  // 菜单字体用固定的 X 字体栈，不随浏览器默认字体变（样本页和 X 一样没在 body 上设字体）
  await expect(sticker.locator('.name')).toHaveCSS('font-family', /^TwitterChirp/);
  await sticker.click();

  await expect(button).toHaveAttribute('data-kind', 'done', { timeout: 45_000 });
  const savedWith = escapeRe(await t('button.savedWithPreset', [stickerName, '']));
  await expect(button).toHaveAttribute('title', new RegExp(`^${savedWith}.+ · 320×320 · `));
  const file = await latestDownload();
  expect(file).toMatchObject({ header: 'GIF89a', width: 320, height: 320 });
  expect(file.size).toBeLessThanOrEqual(1024 * 1024);
  await page.close();
});

test('页面上有「解除右键限制」类扩展时：右键按钮仍弹出预设菜单', async () => {
  const page = await openTweet();
  const button = page.locator('xgs-save-button button.save');
  await expect(button).toBeVisible();
  // 这类扩展在 document 捕获阶段截断右键，事件到不了按钮
  await page.evaluate(() =>
    document.addEventListener('contextmenu', (e) => e.stopImmediatePropagation(), true),
  );
  await button.click({ button: 'right' });
  await expect(page.locator('xgs-save-button .size', { hasText: '1MB' })).toBeVisible();
  await page.close();
});

/** 样本用默认预设转出来约 850KB，选 0.5MB 会真正触发压缩 */
const HALF_MB = 512 * 1024;
const pickHalfMB = async (page: Page) => {
  await page.locator('xgs-save-button button.save').click({ button: 'right' });
  await page.locator('xgs-save-button .size', { hasText: '0.5MB' }).click();
};

test('右键按钮选「0.5MB」：用默认预设起步，压到上限以内', async () => {
  const page = await openTweet();
  const button = page.locator('xgs-save-button button.save');
  await pickHalfMB(page);

  await expect(button).toHaveAttribute('data-kind', 'done', { timeout: 45_000 });
  // 「（已降低画质压到 0.5MB 以内）」：第一个参数留空，只取后半句
  await expect(button).toHaveAttribute(
    'title',
    new RegExp(`${escapeRe(await t('button.degraded', ['', '0.5MB']))}$`),
  );
  const file = await latestDownload();
  expect(file.header).toBe('GIF89a');
  expect(file.size).toBeLessThanOrEqual(HALF_MB);
  // 从「均衡」的 480px 缩下来，不是「表情包」的 320px
  expect(file.width).toBeGreaterThan(320);
  await page.close();
});

test('选了体积上限后失败：左键重试仍按这个上限', async () => {
  const page = await openTweet();
  const button = page.locator('xgs-save-button button.save');
  videoDown = true;
  try {
    await pickHalfMB(page);
    await expect(button).toHaveAttribute('data-kind', 'error', { timeout: 45_000 });
  } finally {
    videoDown = false;
  }
  // 距上次点击不足 500ms 的点击会被当成双击忽略
  await page.waitForTimeout(600);
  await button.click();
  await expect(button).toHaveAttribute('data-kind', 'done', { timeout: 45_000 });
  expect((await latestDownload()).size).toBeLessThanOrEqual(HALF_MB);
  await page.close();
});

/** 由扩展发出浏览器菜单项「保存为 GIF」被点击时的同一条消息 */
const clickContextMenuItem = async () =>
  (await extensionWorker()).evaluate(async () => {
    const [tab] = await chrome.tabs.query({ url: 'https://x.com/*', active: true });
    if (tab?.id === undefined) throw new Error('找不到样本页标签');
    await chrome.tabs.sendMessage(tab.id, { target: 'content', type: 'context:save' });
  });

test('按钮注入失效时：在 GIF 上右键后点「保存为 GIF」仍能保存，并显示提示条', async () => {
  const page = await openTweet('?no-bar');
  await expect(page.locator('xgs-save-button')).toHaveCount(0);
  // 浏览器原生菜单无法自动化点击：先真实右键 GIF 记下位置，再由扩展发出菜单项被点击时的同一条消息
  await page.locator('[data-testid="videoComponent"]').click({ button: 'right' });
  await page.keyboard.press('Escape');
  await clickContextMenuItem();

  const toast = page.locator('xgs-toast .toast');
  const saved = escapeRe(await t('button.saved', ['']));
  await expect(toast).toHaveText(new RegExp(`^${saved}.+ · 480×480 · 15fps$`), {
    timeout: 45_000,
  });
  const file = await latestDownload();
  expect(file.relative).toMatch(new RegExp(`^X-GIF/${TWEET_ID}_e2e_user( \\(\\d+\\))?\\.gif$`));
  expect(file.header).toBe('GIF89a');
  await page.close();
});

test('新版 X 网页：按钮能保存，文件名用推文作者', async () => {
  const page = await openTweet('?new-web');
  const button = page.locator('xgs-save-button button.save');
  await button.click();
  await expect(button).toHaveAttribute('data-kind', 'done', { timeout: 45_000 });
  const file = await latestDownload();
  expect(file.relative).toMatch(new RegExp(`^X-GIF/${TWEET_ID}_e2e_user( \\(\\d+\\))?\\.gif$`));
  expect(file.header).toBe('GIF89a');
  await page.close();
});

test('新版 X 网页：右键 GIF 不弹 X 自己的菜单，点「保存为 GIF」能保存', async () => {
  const page = await openTweet('?new-web');
  const button = page.locator('xgs-save-button button.save');
  await expect(button).toHaveAttribute('data-kind', 'idle');
  await page.locator('[data-slot="xds-context-menu-trigger"]').click({ button: 'right' });
  await page.keyboard.press('Escape');
  await expect(page.locator('body')).not.toHaveAttribute('data-site-menu', 'open');
  await clickContextMenuItem();
  await expect(button).toHaveAttribute('data-kind', 'done', { timeout: 45_000 });
  const file = await latestDownload();
  expect(file.relative).toMatch(new RegExp(`^X-GIF/${TWEET_ID}_e2e_user( \\(\\d+\\))?\\.gif$`));
  await page.close();
});

for (const [name, query] of [
  ['旧版', '?video'],
  ['新版', '?video&new-web'],
] as const) {
  test(`${name}网页的普通视频：在面板里选起点和时长，只转这一段`, async () => {
    const page = await openTweet(query);
    const host = page.locator('xgs-save-button');
    const button = host.locator('button.save');
    await expect(button).toHaveAttribute('aria-label', await t('clip.title'));
    // 播到第 4 秒再点：起点是当前画面，且视频被暂停
    await page.evaluate(async () => {
      const video = document.querySelector('video') as HTMLVideoElement;
      if (video.readyState < 2) await new Promise((r) => video.addEventListener('loadeddata', r));
      video.currentTime = 4;
      await new Promise((r) => video.addEventListener('seeked', r, { once: true }));
      await video.play();
    });
    clipRequests = [];
    await button.click();
    const panel = host.getByRole('dialog');
    await expect(panel).toBeVisible();
    const videoState = () =>
      page.evaluate(() => {
        const video = document.querySelector('video') as HTMLVideoElement;
        return { paused: video.paused, time: video.currentTime };
      });
    const opened = await videoState();
    expect(opened.paused).toBe(true);
    // 起点往后 1 秒，视频跟着跳
    await panel.getByRole('button', { name: await t('clip.forward') }).click();
    const stepped = await videoState();
    expect(stepped.time).toBeCloseTo(opened.time + 1, 1);
    await panel.getByRole('button', { name: await t('clip.seconds', ['3']), exact: true }).click();
    await panel.getByRole('button', { name: new RegExp(`^${await t('clip.save')}`) }).click();
    await expect(panel).toBeHidden();
    // 原来在播放，关掉面板后继续播
    await expect.poll(async () => (await videoState()).paused).toBe(false);

    await expect(button).toHaveAttribute('data-kind', 'done', { timeout: 45_000 });
    const file = await latestDownload();
    expect(file.relative).toMatch(new RegExp(`^X-GIF/${TWEET_ID}_e2e_user( \\(\\d+\\))?\\.gif$`));
    expect(file).toMatchObject({ header: 'GIF89a', width: 480, height: 270 });
    const gif = await inspectClip(page, file.bytes);
    expect(Math.abs(gif.durationMs - 3000)).toBeLessThanOrEqual(20);
    expect(gif.count).toBe(30);
    expect(Math.abs(gif.startSec - stepped.time)).toBeLessThan(0.25);
    // 起点约 5 秒、长 3 秒：只用到第 2、3 段，首尾两段不下载
    expect(clipRequests.filter((f) => f.endsWith('.m4s')).sort()).toEqual(['1.m4s', '2.m4s']);
    await page.close();
  });
}

test('普通视频失败后再点：面板停在上次的片段，可以直接重试', async () => {
  const page = await openTweet('?video');
  const host = page.locator('xgs-save-button');
  const button = host.locator('button.save');
  const panel = host.getByRole('dialog');
  const save = panel.getByRole('button', { name: new RegExp(`^${await t('clip.save')}`) });
  videoDown = true;
  try {
    await button.click();
    await panel.getByRole('button', { name: await t('clip.forward') }).click();
    await panel.getByRole('button', { name: await t('clip.seconds', ['3']), exact: true }).click();
    await expect(save).toContainText('0:01 – 0:04');
    await save.click();
    await expect(button).toHaveAttribute('data-kind', 'error', { timeout: 45_000 });
  } finally {
    videoDown = false;
  }
  await page.waitForTimeout(600);
  await button.click();
  await expect(save).toContainText('0:01 – 0:04');
  await save.click();
  await expect(button).toHaveAttribute('data-kind', 'done', { timeout: 45_000 });
  await page.close();
});

test('普通视频面板：再点按钮或按 Esc 关闭，不开始转换', async () => {
  const page = await openTweet('?video');
  const host = page.locator('xgs-save-button');
  const button = host.locator('button.save');
  const panel = host.getByRole('dialog');
  await button.click();
  await expect(panel).toBeVisible();
  // 距上次点击不足 500ms 会被当成双击忽略，等过去才能测出「关掉又打开」
  await page.waitForTimeout(600);
  await button.click();
  await expect(panel).toBeHidden();
  await page.waitForTimeout(600);
  await button.click();
  await expect(panel).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await expect(button).toHaveAttribute('data-kind', 'idle');
  await page.close();
});

test('offscreen 文档空闲后关闭：关闭后再保存仍正常', async () => {
  const page = await openTweet();
  const button = page.locator('xgs-save-button button.save');
  await button.click();
  await expect(button).toHaveAttribute('data-kind', 'done', { timeout: 45_000 });

  const worker = await extensionWorker();
  const offscreenCount = () =>
    worker.evaluate(
      async () =>
        (await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })).length,
    );
  expect(await offscreenCount()).toBe(1);
  // 不等 60 秒的空闲计时（由 core/idle.test.ts 覆盖）：从扩展页面直接发 offscreen:idle，
  // 走 background 真正的关闭分支（service worker 发给自己收不到，所以借设置页发）
  const options = await context.newPage();
  await options.goto(`chrome-extension://${new URL(worker.url()).host}/options.html`);
  await options.evaluate(() =>
    chrome.runtime.sendMessage({ target: 'background', type: 'offscreen:idle' }).catch(() => {}),
  );
  await expect.poll(offscreenCount, { timeout: 10_000 }).toBe(0);
  await options.close();

  // 再存一次：background 按需重建 offscreen
  await page.reload();
  const again = page.locator('xgs-save-button button.save');
  await again.click();
  await expect(again).toHaveAttribute('data-kind', 'done', { timeout: 45_000 });
  expect((await latestDownload()).header).toBe('GIF89a');
  await page.close();
});

// 放在最后：重新加载插件会换掉 service worker，之后的用例拿不到原来的 worker
test('插件重新加载后：没刷新页面里的旧脚本立即停止，不再报错', async () => {
  const page = await openTweet();
  const host = page.locator('xgs-save-button');
  await expect(host).toHaveCount(1);
  // 内容脚本在 isolated world 里，pageerror 收不到；用 CDP 收所有执行上下文的未捕获异常
  const errors: string[] = [];
  const cdp = await context.newCDPSession(page);
  cdp.on('Runtime.exceptionThrown', (e) => {
    errors.push(e.exceptionDetails.exception?.description ?? e.exceptionDetails.text);
  });
  await cdp.send('Runtime.enable');
  // 模拟在 chrome://extensions 点刷新或商店自动更新：页面里的旧脚本与插件断开
  await (await extensionWorker()).evaluate(() => chrome.runtime.reload()).catch(() => {});
  await page.waitForTimeout(300);
  // 模拟 X 重新渲染把按钮摘掉：旧脚本若还在运行，会重挂按钮并调用已不存在的 chrome.i18n 报错
  await page.evaluate(() => {
    for (const el of document.querySelectorAll('xgs-save-button')) el.remove();
    document.body.append(document.createElement('div'));
  });
  await page.waitForTimeout(500);
  expect(errors).toEqual([]);
  await expect(host).toHaveCount(0);
  await page.close();
});
