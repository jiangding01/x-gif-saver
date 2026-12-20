import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from './defaults';
import {
  hasReplacedChars,
  ordinalOf,
  renderFilename,
  sanitizeSegment,
  updateFilename,
  validateFilename,
} from './filename';
import type { GifSource } from './types';

const src: GifSource = {
  mediaId: 'HWz0LgxbUAEtAWN',
  mp4Url: 'https://video.twimg.com/tweet_video/HWz0LgxbUAEtAWN.mp4',
  author: 'jiangding01',
  tweetId: '2120459074362114107',
};
const now = new Date(2026, 10, 11);
const render = (template: string, subfolder = '') =>
  renderFilename(template, subfolder, src, 1, 1, now);

describe('renderFilename', () => {
  it('默认模板 + 子目录', () => {
    const { filenameTemplate, subfolder } = DEFAULT_SETTINGS;
    expect(render(filenameTemplate, subfolder)).toBe('X-GIF/2120459074362114107_jiangding01.gif');
  });

  it('多个 GIF 时追加序号', () => {
    expect(renderFilename('{author}', '', src, 2, 3, now)).toBe('jiangding01_2.gif');
  });

  it('{date} 取下载当天；未知变量原样保留', () => {
    expect(render('{date}-{foo}')).toBe('20261111-{foo}.gif');
  });

  it('文件夹支持变量与多层，\\ 也当分隔符', () => {
    expect(render('{tweetId}', 'X-GIF/{author}')).toBe('X-GIF/jiangding01/2120459074362114107.gif');
    expect(render('a', 'X-GIF\\{date}')).toBe('X-GIF/20261111/a.gif');
  });

  it('清洗非法字符与目录穿越', () => {
    expect(render('a:b*c', '../x/./y')).toBe('x/y/a_b_c.gif');
    expect(render('a/b')).toBe('a_b.gif');
    expect(render('x', '/abs//..\\..')).toBe('abs/x.gif');
  });

  it('作者与推文 ID 都拿不到（引用卡片里的 GIF）时回退到媒体 ID', () => {
    const anon = { ...src, author: '', tweetId: '' };
    expect(renderFilename('{tweetId}_{author}', 'X-GIF', anon, 1, 1, now)).toBe(
      'X-GIF/HWz0LgxbUAEtAWN.gif',
    );
  });

  it('模板渲染为空时回退到媒体 ID', () => {
    expect(render('...')).toBe('HWz0LgxbUAEtAWN.gif');
    expect(render('   ')).toBe('HWz0LgxbUAEtAWN.gif');
  });
});

describe('sanitizeSegment', () => {
  it('去掉开头的点与空白、结尾的点与空白', () => {
    expect(sanitizeSegment('  .hidden. . ')).toBe('hidden');
  });

  it('Windows 保留名加下划线，大小写与扩展名都算', () => {
    expect(sanitizeSegment('CON')).toBe('CON_');
    expect(sanitizeSegment('nul.txt')).toBe('nul.txt_');
    expect(sanitizeSegment('com1')).toBe('com1_');
    expect(sanitizeSegment('console')).toBe('console');
  });

  it('替换控制字符与 Unicode 方向控制符', () => {
    expect(sanitizeSegment('a\u0001b‮c﻿')).toBe('a_b_c_');
  });

  it('按 UTF-8 字节截断，不切坏多字节字符', () => {
    const out = sanitizeSegment('表'.repeat(100));
    expect(new TextEncoder().encode(out).length).toBeLessThanOrEqual(200);
    expect(out).toBe('表'.repeat(66));
  });

  it('截断后结尾的点也会被去掉', () => {
    expect(sanitizeSegment(`${'a'.repeat(199)}.b`)).toBe('a'.repeat(199));
  });
});

describe('validateFilename', () => {
  it('默认值合法', () => {
    expect(validateFilename(DEFAULT_SETTINGS)).toEqual({});
  });

  it('模板不能为空，文件夹可以为空', () => {
    expect(validateFilename({ filenameTemplate: ' ', subfolder: '' })).toEqual({
      filenameTemplate: "File name can't be empty",
    });
  });

  it('未知变量报错，同名只列一次', () => {
    const errors = validateFilename({ filenameTemplate: '{foo}{foo}{bar}', subfolder: '{x}' });
    expect(errors.filenameTemplate).toBe(
      'Unknown {foo} {bar}. Available variables: {tweetId} {author} {date}',
    );
    expect(errors.subfolder).toContain('Unknown {x}');
  });

  it('不把原型上的属性名当成变量', () => {
    expect(validateFilename({ filenameTemplate: '{constructor}', subfolder: '' })).toHaveProperty(
      'filenameTemplate',
    );
  });

  it('超长报错', () => {
    expect(validateFilename({ filenameTemplate: 'a'.repeat(101), subfolder: '' })).toHaveProperty(
      'filenameTemplate',
    );
  });
});

describe('hasReplacedChars', () => {
  it('模板里的 / 会被替换，文件夹里的 / 和 \\ 是分隔符', () => {
    expect(hasReplacedChars('a/b', false)).toBe(true);
    expect(hasReplacedChars('a/b\\c', true)).toBe(false);
    expect(hasReplacedChars('a:b', true)).toBe(true);
    expect(hasReplacedChars('{tweetId}_{author}', false)).toBe(false);
  });
});

describe('updateFilename', () => {
  it('没有变化时返回原对象', () => {
    expect(updateFilename(DEFAULT_SETTINGS, { subfolder: 'X-GIF' })).toBe(DEFAULT_SETTINGS);
  });

  it('只改传入的字段', () => {
    const next = updateFilename(DEFAULT_SETTINGS, { subfolder: 'GIF' });
    expect(next.subfolder).toBe('GIF');
    expect(next.filenameTemplate).toBe(DEFAULT_SETTINGS.filenameTemplate);
    expect(next.presets).toBe(DEFAULT_SETTINGS.presets);
  });
});

describe('ordinalOf', () => {
  it('不带 numbering：按顺序从 1 编号，总数为本次个数', () => {
    expect(ordinalOf(undefined, 0, 2)).toEqual({ index: 1, total: 2 });
    expect(ordinalOf(undefined, 1, 2)).toEqual({ index: 2, total: 2 });
  });

  it('带合法 numbering：用推文里的序号（失败重试只带第 2、3 个）', () => {
    const numbering = { total: 3, indexes: [2, 3] };
    expect(ordinalOf(numbering, 0, 2)).toEqual({ index: 2, total: 3 });
    expect(ordinalOf(numbering, 1, 2)).toEqual({ index: 3, total: 3 });
    // 与 renderFilename 配合：只存一个也带 _N
    const { index, total } = ordinalOf({ total: 3, indexes: [2] }, 0, 1);
    expect(renderFilename('{author}', '', src, index, total, now)).toBe('jiangding01_2.gif');
  });

  it('numbering 不合法：退回按顺序编号', () => {
    const bad = [
      { total: 0, indexes: [1] },
      { total: 1.5, indexes: [1] },
      { total: 3, indexes: [1, 2] },
      { total: 3, indexes: [4] },
      { total: 3, indexes: [0] },
      { total: 3, indexes: [1.5] },
      { total: 3, indexes: 'x' as unknown as number[] },
    ];
    for (const numbering of bad) {
      expect(ordinalOf(numbering, 0, 1), JSON.stringify(numbering)).toEqual({
        index: 1,
        total: 1,
      });
    }
  });
});
