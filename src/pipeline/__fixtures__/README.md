# 测试素材

均为本地合成，不含 X 上的真实 GIF（版权属于上传者，仓库公开）。

- `testsrc-480-15fps-65f.mp4`：参数对齐真实样本（480×480、15fps、65 帧、4.33s），High profile、带 B 帧（覆盖 cts ≠ dts 与 edit list 偏移）

```bash
ffmpeg -f lavfi -i testsrc=size=480x480:rate=15 -frames:v 65 -c:v libx264 -pix_fmt yuv420p \
  -movflags +faststart -map_metadata -1 -fflags +bitexact -flags:v +bitexact testsrc-480-15fps-65f.mp4
```

- `clip/`：普通视频截取片段用（F-11）。480×270、15fps、12 秒、带 B 帧，画面是纯色，亮度 Y = 16 + 18 × 秒数，看亮度就知道截到了第几秒。`full.mp4` 给端到端样本页播放，其余是同一视频切成每段 3 秒的 HLS 分段（与 X 相同）

```bash
ffmpeg -f lavfi -i "color=c=black:size=480x270:rate=15:duration=12,format=yuv420p,geq=lum='16+T*18':cb=128:cr=128" \
  -c:v libx264 -bf 2 -g 45 -keyint_min 45 -sc_threshold 0 -pix_fmt yuv420p -movflags +faststart \
  -map_metadata -1 -fflags +bitexact -flags:v +bitexact clip/full.mp4
ffmpeg -i clip/full.mp4 -c copy -map_metadata -1 -fflags +bitexact -f hls -hls_time 3 -hls_playlist_type vod \
  -hls_segment_type fmp4 -hls_fmp4_init_filename init.mp4 -hls_segment_filename "clip/%d.m4s" clip/media.m3u8
```

- `testsrc-vfr-160.mp4`：可变帧率 + B 帧（前 5 帧间隔 30ms、之后 250ms，时间单位 1/100 秒），覆盖「总时长取容器 edit list」

```bash
ffmpeg -f lavfi -i testsrc=size=160x160:rate=100 \
  -vf "select='lt(n,5)+not(mod(n-5,25))*gte(n,5)',setpts='if(lt(N,5),N*3,15+(N-5)*25)/100/TB'" \
  -frames:v 20 -fps_mode passthrough -c:v libx264 -pix_fmt yuv420p -video_track_timescale 100 \
  -movflags +faststart -map_metadata -1 -fflags +bitexact -flags:v +bitexact testsrc-vfr-160.mp4
```
