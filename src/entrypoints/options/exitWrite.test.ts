import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '../../core/defaults';
import type { Settings } from '../../core/types';
import { computeExitWrite, exitWritePayload } from './exitWrite';

const base: Settings = DEFAULT_SETTINGS;

describe('computeExitWrite', () => {
  it('没有起点时不写', () => {
    expect(computeExitWrite(null, [(s) => ({ ...s, subfolder: 'a' })])).toBeNull();
  });

  it('没有修改或修改返回原对象时不写', () => {
    expect(computeExitWrite(base, [])).toBeNull();
    expect(computeExitWrite(base, [(s) => s])).toBeNull();
  });

  it('依次套用修改，后面的看到前面的结果', () => {
    const next = computeExitWrite(base, [
      (s) => ({ ...s, subfolder: 'a' }),
      (s) => ({ ...s, filenameTemplate: `${s.subfolder}-x` }),
    ]);
    expect(next?.subfolder).toBe('a');
    expect(next?.filenameTemplate).toBe('a-x');
  });

  it('抛错的修改被跳过，其余照常套用', () => {
    const next = computeExitWrite(base, [
      () => {
        throw new Error('boom');
      },
      (s) => ({ ...s, subfolder: 'b' }),
    ]);
    expect(next?.subfolder).toBe('b');
  });

  it('只有抛错的修改时不写', () => {
    expect(
      computeExitWrite(base, [
        () => {
          throw new Error('boom');
        },
      ]),
    ).toBeNull();
  });
});

describe('exitWritePayload', () => {
  it('值与 WXT 版本元数据一起写', () => {
    expect(exitWritePayload('settings', 1, base)).toEqual({
      settings: base,
      settings$: { v: 1 },
    });
  });
});
