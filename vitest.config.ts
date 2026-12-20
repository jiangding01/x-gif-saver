import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      // 单测没有 chrome.i18n：#i18n 换成读 en.json 的实现（见 src/testing/i18n.ts）
      '#i18n': fileURLToPath(new URL('./src/testing/i18n.ts', import.meta.url)),
      // 单测没有 WXT 运行时：#imports 只是占位，用到的测试自己 vi.mock（见 src/testing/imports.ts）
      '#imports': fileURLToPath(new URL('./src/testing/imports.ts', import.meta.url)),
    },
  },
  test: {
    include: ['src/**/*.test.ts'],
    environment: 'node',
  },
});
