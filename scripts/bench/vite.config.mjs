// 基准页面的构建配置：只打包 src/pipeline 与 core 里的纯数据，不经过 WXT。见 run.mjs
export default {
  root: import.meta.dirname,
  base: './',
  logLevel: 'warn',
  build: { target: 'esnext', minify: false },
};
