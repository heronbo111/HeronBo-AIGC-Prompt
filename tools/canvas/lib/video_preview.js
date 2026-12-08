'use strict';
// 视频入库后的两件小事：给卡片一张封面，再备一份浏览器能播的版本。
// 现在不少视频是 H.265（AI 平台给的、剪映导出的都有），画布里内嵌的播放器解不了，
// 不解码就只是一块灰板。这里用 ffmpeg 抽首帧当封面，非 H.264 的再转一份 720p 预览。
// 原始文件一概不动，下载、导出走的还是原件。

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

function run(exe, args, timeout = 120000) {
  return new Promise((resolve, reject) => {
    execFile(exe, args, { timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(String(stderr || err.message).trim().slice(0, 240)));
      else resolve(String(stdout || ''));
    });
  });
}

// 装机目录里画布在 tools/canvas，ffmpeg 在 tools/_vendor/ffmpeg，所以往上找两级。
// 开发目录没有这套 vendor，就交给系统 PATH。
function findTool(name) {
  const candidates = [
    process.env['HERONBO_' + name.toUpperCase()],
    path.join(__dirname, '..', '..', '_vendor', 'ffmpeg', 'bin', name + '.exe'),
    path.join(__dirname, '..', '_vendor', 'ffmpeg', 'bin', name + '.exe'),
  ].filter(Boolean);
  for (const p of candidates) {
    try { if (fs.existsSync(p)) return p; } catch { /* 找下一个 */ }
  }
  return name;
}

async function probe(file) {
  try {
    const out = await run(findTool('ffprobe'), [
      '-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'stream=codec_name,width,height:format=duration',
      '-of', 'json', file,
    ], 30000);
    const j = JSON.parse(out);
    const s = (j.streams && j.streams[0]) || {};
    return {
      codec: String(s.codec_name || ''),
      w: Number(s.width) || 0,
      h: Number(s.height) || 0,
      duration: Number(j.format && j.format.duration) || 0,
    };
  } catch {
    return null;
  }
}

/** 给视频素材补封面、补预览、补宽高时长。失败只影响显示，不影响素材本身。 */
async function deriveVideo(store, asset) {
  if (!asset || asset.kind !== 'video') return asset;
  const src = store.assetPath(asset);
  if (!fs.existsSync(src)) return asset;

  const info = await probe(src);
  if (info) {
    if (!asset.w && info.w) asset.w = info.w;
    if (!asset.h && info.h) asset.h = info.h;
    if (!asset.duration && info.duration) asset.duration = info.duration;
  }
  if (asset.coverId && (asset.previewId || !info || !info.codec || info.codec === 'h264')) {
    await store.persistMediaIndex();
    return asset;
  }

  const tmp = path.join(os.tmpdir(), 'hbv-' + asset.id.slice(0, 12) + '-' + Date.now());
  await fsp.mkdir(tmp, { recursive: true });
  try {
    if (!asset.coverId) {
      const jpg = path.join(tmp, 'cover.jpg');
      await run(findTool('ffmpeg'), ['-hide_banner', '-loglevel', 'error', '-y',
        '-i', src, '-frames:v', '1', '-vf', 'scale=640:-2', jpg], 60000);
      const cover = await store.saveMedia(await fsp.readFile(jpg), {
        mime: 'image/jpeg', kind: 'image', name: (asset.name || '视频') + '·封面',
        source: 'cover', derive: false,
      });
      asset.coverId = cover.id;
    }
    // 只有浏览器播不了的编码才转，H.264 直接用原件，不白占一份空间。
    if (info && info.codec && info.codec !== 'h264' && !asset.previewId) {
      const mp4 = path.join(tmp, 'preview.mp4');
      await run(findTool('ffmpeg'), ['-hide_banner', '-loglevel', 'error', '-y',
        '-i', src, '-vf', 'scale=-2:720', '-c:v', 'libx264', '-preset', 'veryfast',
        '-crf', '26', '-c:a', 'aac', '-movflags', '+faststart', mp4], 300000);
      const preview = await store.saveMedia(await fsp.readFile(mp4), {
        mime: 'video/mp4', kind: 'video', name: (asset.name || '视频') + '·预览',
        source: 'preview', derive: false, w: info.w, h: info.h, duration: info.duration,
      });
      asset.previewId = preview.id;
    }
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
  await store.persistMediaIndex();
  return asset;
}

module.exports = { deriveVideo, probe, findTool };
