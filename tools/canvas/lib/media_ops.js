/**
 * 画布里的素材处理：用本机 ffmpeg 对已经入库的图片 / 视频 / 音频做常用加工。
 * 每次处理都另存一份新素材，并在画布上生成一个右侧新节点，原素材不动。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { execFile } = require('node:child_process');
const { findTool } = require('./video_preview');

const RATIOS = {
  '1:1': [1, 1],
  '4:3': [4, 3],
  '3:4': [3, 4],
  '16:9': [16, 9],
  '9:16': [9, 16],
  '21:9': [21, 9],
  '3:2': [3, 2],
  '2:3': [2, 3],
};

const OP_LABELS = {
  extract_audio: '分离音频',
  mute_video: '视频静音',
  trim_video: '裁剪时长',
  trim_audio: '裁剪音频',
  crop_ratio: '按比例裁画面',
  extract_frame: '截取画面',
};

class MediaOpError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function execTool(exe, args, timeout = 300000) {
  return new Promise((resolve, reject) => {
    execFile(exe, args, { timeout, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (!err) return resolve(String(stdout || ''));
      const raw = String(stderr || err.message || '').trim();
      if (err.code === 'ENOENT') return reject(new MediaOpError('这台电脑上没找到音视频处理工具，先确认画布自带的处理组件还在不在', 500));
      if (/Output file .* does not contain any stream|does not contain any stream/i.test(raw)) {
        return reject(new MediaOpError('这段素材里没有能提取的音轨', 400));
      }
      reject(new MediaOpError('处理失败：' + raw.split(/\r?\n/).slice(-2).join(' ').slice(0, 200), 500));
    });
  });
}

/** 读出视频流、音频流和总时长；纯音频也能拿到时长。 */
async function probeMedia(file) {
  const out = await execTool(findTool('ffprobe'), [
    '-v', 'error', '-show_streams', '-show_format', '-of', 'json', file,
  ], 30000);
  let parsed = {};
  try { parsed = JSON.parse(out); } catch { parsed = {}; }
  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const video = streams.find((stream) => stream.codec_type === 'video' && stream.disposition?.attached_pic !== 1) || streams.find((stream) => stream.codec_type === 'video');
  const audio = streams.find((stream) => stream.codec_type === 'audio');
  const duration = Number(parsed.format?.duration) || Number(video?.duration) || Number(audio?.duration) || 0;
  return {
    duration: Number.isFinite(duration) && duration > 0 ? duration : 0,
    video: video ? { codec: String(video.codec_name || ''), w: Number(video.width) || 0, h: Number(video.height) || 0 } : null,
    audio: audio ? { codec: String(audio.codec_name || '') } : null,
  };
}

function cleanBase(name, fallback = '素材') {
  const raw = String(name || fallback).replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|]/g, ' ').trim();
  return (raw || fallback).slice(0, 36);
}

function roundTime(value) {
  return Math.round(value * 1000) / 1000;
}

function formatSeconds(value) {
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : String(rounded);
}

function parseTimeRange(raw, duration, label) {
  const start = Number(raw.start);
  const end = Number(raw.end);
  if (!Number.isFinite(start) || !Number.isFinite(end)) throw new MediaOpError('裁剪的起止时间要填数字');
  if (start < 0) throw new MediaOpError('开始时间不能小于 0 秒');
  if (end <= start) throw new MediaOpError('结束时间要大于开始时间');
  if (duration > 0 && start >= duration - 0.05) throw new MediaOpError(`${label}总长只有 ${formatSeconds(duration)} 秒，开始时间不能超过总时长`);
  let finish = end;
  if (duration > 0 && end > duration) {
    if (end - duration > 0.6) throw new MediaOpError(`${label}总长只有 ${formatSeconds(duration)} 秒，结束时间不能超过总时长`);
    finish = duration;
  }
  const span = finish - start;
  if (span < 0.2) throw new MediaOpError('裁剪完不到 0.2 秒，至少留 0.2 秒');
  return { start: roundTime(start), end: roundTime(finish), span: roundTime(span) };
}

function cropBox(w, h, ratio) {
  const pair = RATIOS[ratio];
  if (!pair) throw new MediaOpError('不支持这个画面比例');
  if (!w || !h) throw new MediaOpError('读不到素材的宽高，没法按比例裁画面');
  const target = pair[0] / pair[1];
  const current = w / h;
  let cw = w;
  let ch = h;
  if (Math.abs(current - target) > 0.01) {
    if (current > target) {
      cw = h * target;
      ch = h;
    } else {
      cw = w;
      ch = w / target;
    }
  }
  cw = Math.max(2, Math.floor(cw / 2) * 2);
  ch = Math.max(2, Math.floor(ch / 2) * 2);
  const x = Math.max(0, Math.floor((w - cw) / 2 / 2) * 2);
  const y = Math.max(0, Math.floor((h - ch) / 2 / 2) * 2);
  return { w: cw, h: ch, x, y, unchanged: Math.abs(current - target) <= 0.01 };
}

function x264Args() {
  return ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p'];
}

async function runFfmpeg(args, timeout = 300000) {
  await execTool(findTool('ffmpeg'), ['-hide_banner', '-loglevel', 'error', '-y', ...args], timeout);
}

async function makeTempDir(store) {
  const root = path.join(store.dataDir, 'tmp');
  await fsp.mkdir(root, { recursive: true });
  return fsp.mkdtemp(path.join(root, 'mediaop-'));
}

/** 执行单个素材处理，返回 { asset, summary }，不碰画布。 */
async function runMediaOp({ store, op, asset, params = {} }) {
  if (!asset) throw new MediaOpError('素材不存在', 404);
  const src = store.assetPath(asset);
  if (!fs.existsSync(src)) throw new MediaOpError('这个素材的本地文件不见了', 404);
  const base = cleanBase(asset.name);
  const tmp = await makeTempDir(store);
  try {
    if (op === 'extract_audio') {
      if (asset.kind !== 'video') throw new MediaOpError('只有视频能分离音频');
      const info = await probeMedia(src);
      if (!info.audio) throw new MediaOpError('这段视频本来就没有声音，分离不出音频');
      const out = path.join(tmp, 'audio.m4a');
      await runFfmpeg(['-i', src, '-vn', '-map', '0:a:0', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', out]);
      const saved = await store.saveMedia(await fsp.readFile(out), {
        mime: 'audio/mp4', kind: 'audio', name: `${base}·音频.m4a`, source: 'derived', derive: false,
        duration: info.duration,
      });
      return { asset: saved, summary: { kind: 'audio', label: '音频', duration: info.duration } };
    }

    if (op === 'mute_video') {
      if (asset.kind !== 'video') throw new MediaOpError('只有视频能静音');
      const info = await probeMedia(src);
      if (!info.video) throw new MediaOpError('这个文件里没有画面');
      if (!info.audio) throw new MediaOpError('这段视频本来就没有声音，不用再静音');
      const out = path.join(tmp, 'muted.mp4');
      await runFfmpeg(['-i', src, '-map', '0:v:0', '-an', ...x264Args(), '-movflags', '+faststart', out]);
      const saved = await store.saveMedia(await fsp.readFile(out), {
        mime: 'video/mp4', kind: 'video', name: `${base}·静音.mp4`, source: 'derived',
        w: info.video.w, h: info.video.h, duration: info.duration,
      });
      return { asset: saved, summary: { kind: 'video', label: '静音', duration: info.duration } };
    }

    if (op === 'trim_video') {
      if (asset.kind !== 'video') throw new MediaOpError('只有视频能裁剪时长');
      const info = await probeMedia(src);
      if (!info.video) throw new MediaOpError('这个文件里没有画面');
      const range = parseTimeRange(params, info.duration, '视频');
      const out = path.join(tmp, 'trim.mp4');
      await runFfmpeg([
        '-ss', String(range.start), '-i', src, '-t', String(range.span),
        '-map', '0:v:0', '-map', '0:a:0?', ...x264Args(), '-c:a', 'aac', '-b:a', '160k',
        '-movflags', '+faststart', out,
      ]);
      const label = `${formatSeconds(range.start)}-${formatSeconds(range.end)}秒`;
      const saved = await store.saveMedia(await fsp.readFile(out), {
        mime: 'video/mp4', kind: 'video', name: `${base}·裁剪${label}.mp4`, source: 'derived',
        w: info.video.w, h: info.video.h, duration: range.span,
      });
      return { asset: saved, summary: { kind: 'video', label: `裁剪 ${label}`, duration: range.span } };
    }

    if (op === 'trim_audio') {
      if (asset.kind !== 'audio' && asset.kind !== 'video') throw new MediaOpError('只有音频或视频能裁剪时长');
      const info = await probeMedia(src);
      if (!info.audio) throw new MediaOpError('这段素材里没有声音');
      const range = parseTimeRange(params, info.duration, asset.kind === 'audio' ? '音频' : '视频');
      const out = path.join(tmp, 'trim.m4a');
      await runFfmpeg([
        '-ss', String(range.start), '-i', src, '-t', String(range.span),
        '-vn', '-map', '0:a:0', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', out,
      ]);
      const label = `${formatSeconds(range.start)}-${formatSeconds(range.end)}秒`;
      const saved = await store.saveMedia(await fsp.readFile(out), {
        mime: 'audio/mp4', kind: 'audio', name: `${base}·裁剪${label}.m4a`, source: 'derived', derive: false,
        duration: range.span,
      });
      return { asset: saved, summary: { kind: 'audio', label: `裁剪 ${label}`, duration: range.span } };
    }

    if (op === 'extract_frame') {
      if (asset.kind !== 'video') throw new MediaOpError('只有视频能截取画面');
      const info = await probeMedia(src);
      if (!info.video) throw new MediaOpError('这个文件里没有画面');
      let time = Number(params.time);
      if (!Number.isFinite(time)) time = 0;
      if (time < 0) time = 0;
      if (info.duration > 0 && time > info.duration - 0.05) time = Math.max(0, info.duration - 0.1);
      const out = path.join(tmp, 'frame.jpg');
      await runFfmpeg(['-ss', String(roundTime(time)), '-i', src, '-frames:v', '1', '-q:v', '2', out]);
      const saved = await store.saveMedia(await fsp.readFile(out), {
        mime: 'image/jpeg', kind: 'image', name: `${base}·第${formatSeconds(time)}秒.jpg`, source: 'derived',
        w: info.video.w, h: info.video.h, derive: false,
      });
      return { asset: saved, summary: { kind: 'image', label: `第 ${formatSeconds(time)} 秒画面` } };
    }

    if (op === 'crop_ratio') {
      if (asset.kind !== 'video' && asset.kind !== 'image') throw new MediaOpError('只有视频或图片能按比例裁画面');
      const ratio = String(params.ratio || '').trim();
      if (!RATIOS[ratio]) throw new MediaOpError('不支持这个画面比例');
      const info = await probeMedia(src);
      if (!info.video) throw new MediaOpError('这个文件里没有画面');
      const box = cropBox(info.video.w, info.video.h, ratio);
      if (box.unchanged) throw new MediaOpError(`这张画面本来就是 ${ratio}，不用再裁`);
      const filter = `crop=${box.w}:${box.h}:${box.x}:${box.y}`;
      if (asset.kind === 'image') {
        const out = path.join(tmp, 'crop.png');
        await runFfmpeg(['-i', src, '-vf', filter, '-frames:v', '1', out]);
        const saved = await store.saveMedia(await fsp.readFile(out), {
          mime: 'image/png', kind: 'image', name: `${base}·${ratio}.png`, source: 'derived',
          w: box.w, h: box.h, derive: false,
        });
        return { asset: saved, summary: { kind: 'image', label: ratio, w: box.w, h: box.h } };
      }
      const out = path.join(tmp, 'crop.mp4');
      await runFfmpeg([
        '-i', src, '-vf', filter, '-map', '0:v:0', '-map', '0:a:0?', ...x264Args(),
        '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', out,
      ]);
      const saved = await store.saveMedia(await fsp.readFile(out), {
        mime: 'video/mp4', kind: 'video', name: `${base}·${ratio}.mp4`, source: 'derived',
        w: box.w, h: box.h, duration: info.duration,
      });
      return { asset: saved, summary: { kind: 'video', label: ratio, w: box.w, h: box.h, duration: info.duration } };
    }

    throw new MediaOpError('不认识这个素材操作');
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

function addNodeBeside(doc, source, patch) {
  if (!Array.isArray(doc.nodes)) doc.nodes = [];
  if (!Array.isArray(doc.edges)) doc.edges = [];
  const isAudio = Boolean(patch.asset && patch.asset.kind === 'audio');
  const width = isAudio ? 340 : 300;
  const x = Math.round((Number(source.x) || 0) + (Number(source.w) || width) + 70);
  let y = Math.round(Number(source.y) || 0);
  const taken = (ty) => doc.nodes.some((item) => item.id !== source.id && Math.abs((Number(item.x) || 0) - x) < 360 && Math.abs((Number(item.y) || 0) - ty) < 260);
  for (let i = 0; i < 40 && taken(y); i += 1) y += 280;
  const now = Date.now();
  const node = {
    id: 'n' + crypto.randomBytes(5).toString('hex'),
    kind: isAudio ? 'audio' : 'upload',
    title: String(patch.title || (isAudio ? '音频素材' : '处理结果')).slice(0, 60),
    x,
    y,
    w: width,
    ...(isAudio ? { h: 216 } : {}),
    prompt: '',
    text: '',
    ratio: isAudio ? 'auto' : '1:1',
    status: isAudio ? 'done' : 'idle',
    statusText: '',
    assets: [patch.asset],
    createdAt: now,
    updatedAt: now,
  };
  doc.nodes.push(node);
  // 音频卡是音色来源，结果落画布时不自动往音频卡里塞入向连线，用户要当参考自己连给视频即可
  if (!isAudio) doc.edges.push({ id: 'e' + crypto.randomBytes(5).toString('hex'), from: source.id, to: node.id });
  return node;
}

/** 在节点上找到要处理的素材并跑完处理。 */
async function runMediaOpForNode({ store, node, assetId, op, params = {} }) {
  const list = Array.isArray(node.assets) ? node.assets : [];
  const wanted = String(assetId || node.activeAssetId || (list[0] && list[0].id) || '').trim();
  const ref = list.find((item) => item && item.id && (item.id === wanted || String(item.id).startsWith(wanted)));
  if (!ref) throw new MediaOpError('这个节点上没有找到要处理的素材', 404);
  const asset = store.getAsset(ref.id);
  if (!asset) throw new MediaOpError('素材不存在', 404);
  if (!OP_LABELS[op]) throw new MediaOpError('不认识这个素材操作');
  const { asset: nextAsset, summary } = await runMediaOp({ store, op, asset, params });
  return { asset: nextAsset, summary };
}

/** 把处理好的素材挂成源节点右侧的新节点，返回新节点。 */
function attachDerivedAsset(doc, source, nextAsset, summary) {
  const ref = {
    id: nextAsset.id,
    kind: nextAsset.kind,
    w: nextAsset.w || 0,
    h: nextAsset.h || 0,
    duration: nextAsset.duration || 0,
    coverId: nextAsset.coverId || '',
  };
  return addNodeBeside(doc, source, { title: `${source.title || '素材'} · ${summary.label}`, asset: ref });
}

/** 处理素材并把结果作为右侧新节点写回画布。 */
async function applyMediaOpToCanvas({ store, canvasId, nodeId, assetId, op, params = {} }) {
  const canvasKey = String(canvasId || '');
  const doc = await store.readCanvas(canvasKey);
  if (!doc) throw new MediaOpError('画布不存在', 404);
  const source = (doc.nodes || []).find((node) => node.id === String(nodeId || ''));
  if (!source) throw new MediaOpError('选中的节点已经不在画布上了，刷新后再试', 404);

  const { asset: nextAsset, summary } = await runMediaOpForNode({ store, node: source, assetId, op, params });

  // ffmpeg 跑的时候用户可能又动了画布，所以处理完重新读一遍再加节点。
  const latest = await store.readCanvas(canvasKey);
  if (!latest) throw new MediaOpError('画布不存在', 404);
  const current = (latest.nodes || []).find((node) => node.id === source.id);
  if (!current) throw new MediaOpError('原来的节点被删掉了，素材已经处理好但没地方放', 404);
  const node = attachDerivedAsset(latest, current, nextAsset, summary);
  const saved = await store.saveCanvas(latest.id, latest);
  if (!saved) throw new MediaOpError('画布保存失败', 500);
  return {
    asset: nextAsset,
    node,
    summary,
    message: `${OP_LABELS[op]}好了，已经放到右边的新节点`,
  };
}

module.exports = {
  RATIOS,
  OP_LABELS,
  MediaOpError,
  probeMedia,
  runMediaOp,
  runMediaOpForNode,
  attachDerivedAsset,
  applyMediaOpToCanvas,
};