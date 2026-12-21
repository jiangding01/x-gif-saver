// 转换流水线基准（ROADMAP Q3）：在真实 Chromium 里跑 src/pipeline，记录耗时、体积与 PSNR。
//
// 用法：pnpm bench <样本.mp4 ...> [--runs 3] [--out 目录] [--case 名字]
//   - 样本不入库（X 上的 GIF 版权属于上传者），放在本地任意目录
//   - 每个用例先预热一次不计，再跑 --runs 次取耗时中位数；体积等参数每次相同，取最后一次
//   - PSNR：输出 GIF 与「按输出尺寸 bicubic 缩放的源视频」逐帧对比（ffmpeg psnr，RGB），
//     给出平均与最差一帧；只在没有抽帧（帧数与源相同）时计算。两路先统一时间基再按帧序号对齐
//     （settb=AVTB,setpts=N），否则 GIF（1/100）与 MP4 的时间基不同会让 psnr 对错帧
//   - 产物 GIF 写到 --out（默认系统临时目录），便于人工查看
//
// 依赖：pnpm exec vite（WXT 自带）、@playwright/test 的 Chromium、本机 ffmpeg。

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { chromium } from '@playwright/test';

/** 基准用例：在「均衡」预设上叠加的参数 */
const CASES = {
  balanced: {},
  sticker: { maxSide: 320, fpsCap: 12, colors: 128, targetBytes: 1024 * 1024 },
  'target-300KB': { targetBytes: 300 * 1024 },
};

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    runs: { type: 'string', default: '3' },
    out: { type: 'string' },
    case: { type: 'string', multiple: true },
  },
});
if (positionals.length === 0) {
  console.error('用法：pnpm bench <样本.mp4 ...> [--runs 3] [--out 目录] [--case 名字]');
  process.exit(1);
}
const runs = Math.max(1, Number(values.runs));
const caseNames = values.case ?? Object.keys(CASES);
for (const name of caseNames) {
  if (!(name in CASES)) throw new Error(`未知用例 ${name}，可选：${Object.keys(CASES).join('、')}`);
}
const outDir = resolve(values.out ?? mkdtempSync(join(tmpdir(), 'xgs-bench-')));
mkdirSync(outDir, { recursive: true });
const samples = positionals.map((p) => resolve(p));

// 1. 打包基准页面
const here = import.meta.dirname;
const buildDir = mkdtempSync(join(tmpdir(), 'xgs-bench-page-'));
execFileSync(
  'pnpm',
  ['exec', 'vite', 'build', '--config', join(here, 'vite.config.mjs'), '--outDir', buildDir],
  { stdio: 'inherit' },
);

// 2. 页面与样本都经 Playwright route 提供，不起本地服务
const ORIGIN = 'https://bench.test';
const browser = await chromium.launch({ channel: 'chromium', headless: true });
const page = await browser.newPage();
await page.route(`${ORIGIN}/**`, async (route) => {
  const path = decodeURIComponent(new URL(route.request().url()).pathname);
  const file = path.startsWith('/samples/')
    ? (samples.find((s) => basename(s) === path.slice('/samples/'.length)) ?? '')
    : join(buildDir, path === '/' ? 'index.html' : path);
  try {
    const type = { '.html': 'text/html', '.js': 'text/javascript', '.mp4': 'video/mp4' }[
      extname(file)
    ];
    await route.fulfill({ body: readFileSync(file), contentType: type });
  } catch {
    await route.fulfill({ status: 404 });
  }
});
await page.goto(`${ORIGIN}/`);
await page.waitForFunction(() => typeof window.bench === 'function');

const psnrOf = (gif, sample, width, height) => {
  const filter =
    `[1:v]scale=${width}:${height}:flags=bicubic,format=rgb24,settb=AVTB,setpts=N[ref];` +
    '[0:v]format=rgb24,settb=AVTB,setpts=N[out];[out][ref]psnr';
  const r = spawnSync(
    'ffmpeg',
    ['-hide_banner', '-i', gif, '-i', sample, '-lavfi', filter, '-f', 'null', '-'],
    {
      encoding: 'utf8',
    },
  );
  const m = /average:([\d.]+|inf) min:([\d.]+|inf)/.exec(r.stderr);
  return m
    ? { avg: Number(m[1]).toFixed(2), min: Number(m[2]).toFixed(2) }
    : { avg: '?', min: '?' };
};

const sourceFrames = (sample) =>
  Number(
    execFileSync('ffprobe', [
      '-v',
      'error',
      '-count_frames',
      '-select_streams',
      'v',
      '-show_entries',
      'stream=nb_read_frames',
      '-of',
      'csv=p=0',
      sample,
    ])
      .toString()
      .trim(),
  );

// 3. 逐个样本、逐个用例跑
const rows = [];
for (const sample of samples) {
  const url = `${ORIGIN}/samples/${encodeURIComponent(basename(sample))}`;
  const frames = sourceFrames(sample);
  for (const name of caseNames) {
    const patch = CASES[name];
    await page.evaluate(([u, p]) => window.bench(u, p), [url, patch]); // 预热
    const times = [];
    let last;
    for (let i = 0; i < runs; i++) {
      last = await page.evaluate(([u, p]) => window.bench(u, p), [url, patch]);
      times.push(last.ms);
    }
    times.sort((a, b) => a - b);
    const { params, passes } = last;
    const gif = join(outDir, `${basename(sample, extname(sample))}.${name}.gif`);
    writeFileSync(gif, Buffer.from(last.gifBase64, 'base64'));
    rows.push({
      sample: basename(sample),
      case: name,
      ms: Math.round(times[Math.floor(times.length / 2)]),
      range: `${Math.round(times[0])}–${Math.round(times[times.length - 1])}`,
      kb: Math.round(params.bytes / 1024),
      size: `${params.width}×${params.height}`,
      frames: params.frameCount,
      fps: params.fps,
      colors: params.colors,
      passes,
      // 达标情况 + 体积 ÷ 上限
      target: params.target
        ? `${params.target.met ? '达标' : '未达标'} ${(params.bytes / params.target.limit).toFixed(2)}`
        : '-',
      ...(params.frameCount === frames
        ? psnrOf(gif, sample, params.width, params.height)
        : { avg: '-', min: '-' }),
    });
    console.error(`完成 ${basename(sample)} · ${name}`);
  }
}
await browser.close();
rmSync(buildDir, { recursive: true, force: true });

// 4. Markdown 表格，可直接贴进 CHANGELOG / 方案
const head = [
  '样本',
  '用例',
  '耗时 ms（中位）',
  '范围',
  'KB',
  '尺寸',
  '帧数',
  'fps',
  '颜色',
  '编码遍数',
  '目标体积（÷ 上限）',
  'PSNR 平均',
  '最差帧',
];
const keys = [
  'sample',
  'case',
  'ms',
  'range',
  'kb',
  'size',
  'frames',
  'fps',
  'colors',
  'passes',
  'target',
  'avg',
  'min',
];
console.log(`| ${head.join(' | ')} |`);
console.log(`| ${head.map(() => '---').join(' | ')} |`);
for (const row of rows) console.log(`| ${keys.map((k) => row[k]).join(' | ')} |`);
console.log(`\n产物：${outDir}`);
