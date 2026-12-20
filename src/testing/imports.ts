// 单测用的 #imports 占位：真正的模块由 wxt prepare 按 WXT 运行时生成，单测里解析不到。
// vitest.config.ts 把 #imports 指到这里，只为让引用它的模块能被导入；用到的测试自己 vi.mock('#imports')。

export const createShadowRootUi = (): never => {
  throw new Error("单测里没有 WXT 运行时：请在测试文件里 vi.mock('#imports')");
};
