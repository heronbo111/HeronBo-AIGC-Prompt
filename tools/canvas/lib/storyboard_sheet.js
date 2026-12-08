'use strict';
// 把各镜头的首帧拼成一张分镜总览图：每格下面写镜头号、时长和旁白摘要。
// 只用 ffmpeg，不依赖图片库（这台机器的 Python 没装 Pillow）。
// 注意：ffmpeg 滤镜里 Windows 盘符冒号很难转义对，所以统一在临时目录里跑，
// 字体和文字文件都用相对文件名，从根上避开这个问题。
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { findTool } = require('./video_preview');

const FONT_SRC = 'C:\\Windows\\Fonts\\msyh.ttc';
const FONT_NAME = 'msyh.ttc';

function run(exe, args, cwd, timeout = 180000) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { windowsHide: true, cwd });
    let err = '';
    child.stderr.on('data', (d) => { err += d.toString(); if (err.length > 6000) err = err.slice(-6000); });
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('拼图超时')); }, timeout);
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg 退出码 ${code}：${err.split('\n').slice(-6).join(' ')}`));
    });
  });
}

/**
 * items: [{ file, label, duration, narration, w, h }]
 * 返回 { buffer, width, height }
 */
async function makeStoryboardSheet(store, items, { title = '分镜总览' } = {}) {
  const ffmpeg = findTool('ffmpeg');
  if (!ffmpeg) throw new Error('没找到 ffmpeg，拼不了总览图');
  if (!items.length) throw new Error('没有可拼的首帧图');

  const n = items.length;
  const cols = n <= 1 ? 1 : n <= 2 ? 2 : n <= 4 ? 2 : 3;
  const rows = Math.ceil(n / cols);
  // 格子比例跟着素材走：竖屏竖格、横屏横格、方图方格，别留大黑边。
  const first = items[0];
  const fw = first.w || 1;
  const fh = first.h || 1;
  let cellW; let cellH;
  if (fh / fw > 1.2) { cellW = 340; cellH = 604; }
  else if (fw / fh > 1.2) { cellW = 480; cellH = 270; }
  else { cellW = 420; cellH = 420; }
  const labelH = 74;
  const gap = 10;
  const tileW = cellW + gap;
  const tileH = cellH + labelH + gap;

  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hb_sheet_'));
  const out = path.join(dir, 'sheet.jpg');
  try {
    await fsp.copyFile(FONT_SRC, path.join(dir, FONT_NAME));
    const args = ['-hide_banner', '-y'];
    const filters = [];
    const layout = [];
    for (let i = 0; i < n; i += 1) {
      const item = items[i];
      args.push('-i', item.file);
      const line1 = `${item.label || `镜头${i + 1}`}${item.duration ? ` · ${item.duration}s` : ''}`;
      const line2 = String(item.narration || '').replace(/\s+/g, ' ').slice(0, 20);
      await fsp.writeFile(path.join(dir, `a${i}.txt`), line1, 'utf8');
      await fsp.writeFile(path.join(dir, `b${i}.txt`), line2, 'utf8');
      let chain = `[${i}:v]scale=${cellW}:${cellH}:force_original_aspect_ratio=decrease,`
        + `pad=${cellW}:${cellH}:(ow-iw)/2:(oh-ih)/2:color=0x141414,`
        + `pad=${tileW}:${tileH}:0:0:color=0x0b0b0b,`
        + `drawbox=x=0:y=${cellH}:w=${cellW}:h=${labelH}:color=0x1d1d1d:t=fill,`
        + `drawtext=fontfile=${FONT_NAME}:textfile=a${i}.txt:fontcolor=white:fontsize=20:x=8:y=${cellH + 8}`;
      if (line2) {
        chain += `,drawtext=fontfile=${FONT_NAME}:textfile=b${i}.txt:fontcolor=0xbdbdbd:fontsize=16:x=8:y=${cellH + 40}`;
      }
      chain += `[v${i}]`;
      filters.push(chain);
      const col = i % cols;
      const row = Math.floor(i / cols);
      layout.push(`${col * tileW}_${row * tileH}`);
    }
    // 不够一行时用纯黑格补齐，xstack 才不会报错。每个空格单独一路输入，省事也稳。
    const total = cols * rows;
    const labels = [];
    for (let i = 0; i < n; i += 1) labels.push(`[v${i}]`);
    for (let i = n; i < total; i += 1) {
      args.push('-f', 'lavfi', '-i', `color=c=0x0b0b0b:s=${tileW}x${tileH}`);
      labels.push(`[${i}:v]`);
      const col = i % cols;
      const row = Math.floor(i / cols);
      layout.push(`${col * tileW}_${row * tileH}`);
    }
    filters.push(`${labels.join('')}xstack=inputs=${total}:layout=${layout.join('|')}:shortest=1[out]`);
    args.push('-filter_complex', filters.join(';'), '-map', '[out]', '-frames:v', '1', '-q:v', '3', 'sheet.jpg');
    await run(ffmpeg, args, dir);
    const buffer = await fsp.readFile(out);
    return { buffer, width: cols * tileW - gap, height: rows * tileH - gap, title };
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = { makeStoryboardSheet };
