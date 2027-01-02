// 运行在 x.com 页面环境（world: MAIN）的小脚本：只读 X 播放器的 React 数据，
// 把视频的播放列表地址答给内容脚本（见 adapters/xVideo.ts）。不改页面的任何数据，也用不了扩展 API。

import { defineContentScript } from '#imports';
import { answerPlaylistAsks } from '../adapters/xVideo';

export default defineContentScript({
  matches: ['https://x.com/*', 'https://twitter.com/*'],
  // 要早于 document_idle 的内容脚本，它一启动就会问
  runAt: 'document_start',
  world: 'MAIN',
  main() {
    answerPlaylistAsks(document);
  },
});
