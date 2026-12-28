/* 隔离自测：起一份临时画布，上传合成的小视频/图片，走 /api/media/ops 把素材处理逐项跑一遍。 */
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { findTool } = require('../lib/video_preview');

const ROOT = path.resolve(__dirname, '..');
const TMP = path.join('D:/AI开发/提示词与工作台/_test_env', 'media-ops-selftest-' + process.pid);
const PORT = Number(process.env.HERONBO_TEST_PORT || 19193);

const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: Boolean(cond) });
  console.log((cond ? 'PASS ' : 'FAIL ') + name + (cond ? '' : '  ' + detail));
}

function ffmpeg(args) {
  const bin = findTool('ffmpeg');
  const out = spawnSync(bin, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { windowsHide: true, encoding: 'utf8' });
  if (out.status !== 0) throw new Error('ffmpeg 合成测试素材失败：' + (out.stderr || out.error));
}

function ffprobe(file) {
  const bin = findTool('ffprobe');
  const out = spawnSync(bin, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file], { windowsHide: true, encoding: 'utf8' });
  if (out.status !== 0) throw new Error('ffprobe 失败：' + out.stderr);
  return JSON.parse(out.stdout);
}

function waitFor(url, timeoutMs = 15000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = async () => {
      try {
        const res = await fetch(url);
        if (res.ok) return resolve();
      } catch { /* 还没起来 */ }
      if (Date.now() - start > timeoutMs) return reject(new Error('服务没起来'));
      setTimeout(tick, 200);
    };
    tick();
  });
}

async function main() {
  await fsp.rm(TMP, { recursive: true, force: true });
  await fsp.mkdir(path.join(TMP, 'data'), { recursive: true });
  fs.writeFileSync(path.join(TMP, 'data', 'config.json'), JSON.stringify({
    doubaoMode: 'external', agentEngine: 'gateway', generator: 'gateway', providers: [],
  }, null, 2));

  const sampleVideo = path.join(TMP, 'sample.mp4');
  const sampleImage = path.join(TMP, 'sample.png');
  ffmpeg([
    '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=24',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100',
    '-t', '3', '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', sampleVideo,
  ]);
  ffmpeg(['-f', 'lavfi', '-i', 'color=c=#3366cc:s=320x240', '-frames:v', '1', sampleImage]);

  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    windowsHide: true,
    env: {
      ...process.env,
      PORT: String(PORT),
      CANVAS_ROOT: TMP,
      LOCALAPPDATA: path.join(TMP, 'local'),
      APPDATA: path.join(TMP, 'roaming'),
      TEMP: path.join(TMP, 'tmp'),
      TMP: path.join(TMP, 'tmp'),
      HERONBO_NATIVE_MOCK: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  child.stdout.on('data', (chunk) => { serverLog += chunk; });
  child.stderr.on('data', (chunk) => { serverLog += chunk; });

  try {
    await waitFor(`http://127.0.0.1:${PORT}/api/health`);
    const home = await (await fetch(`http://127.0.0.1:${PORT}/`)).text();
    const tokenMatch = home.match(/__CANVAS_TOKEN__\s*=\s*['"]([a-f0-9]+)['"]/);
    check('拿到页面令牌', Boolean(tokenMatch));
    const token = tokenMatch ? tokenMatch[1] : '';
    const api = async (method, pathname, body) => {
      const res = await fetch(`http://127.0.0.1:${PORT}${pathname}`, {
        method,
        headers: { 'x-canvas-token': token, ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      let data = null;
      try { data = await res.json(); } catch { data = null; }
      return { status: res.status, data };
    };
    const upload = async (file, mime, w, h) => {
      const buffer = await fsp.readFile(file);
      const res = await fetch(`http://127.0.0.1:${PORT}/api/upload`, {
        method: 'POST',
        headers: {
          'x-canvas-token': token,
          'x-filename': encodeURIComponent(path.basename(file)),
          'x-width': String(w), 'x-height': String(h), 'x-duration': '0',
          'Content-Type': mime,
        },
        body: buffer,
      });
      return { status: res.status, data: await res.json() };
    };
    const mediaPath = (id) => path.join(TMP, 'data', 'media', storeFileName(id));

    const videoUp = await upload(sampleVideo, 'video/mp4', 320, 240);
    const imageUp = await upload(sampleImage, 'image/png', 320, 240);
    check('上传测试视频', videoUp.status === 200 && videoUp.data.asset.kind === 'video', JSON.stringify(videoUp.data));
    check('上传测试图片', imageUp.status === 200 && imageUp.data.asset.kind === 'image', JSON.stringify(imageUp.data));
    const videoAsset = videoUp.data.asset;
    const imageAsset = imageUp.data.asset;

    const created = await api('POST', '/api/canvases', { title: '素材处理自测' });
    const canvasId = created.data.canvas.id;
    await api('PUT', `/api/canvases/${canvasId}`, {
      title: '素材处理自测',
      nodes: [
        { id: 'nvideo001', kind: 'upload', title: '测试视频', x: 100, y: 100, w: 300, assets: [{ id: videoAsset.id, kind: 'video', w: 320, h: 240, duration: 3, coverId: videoAsset.coverId || '' }] },
        { id: 'nimage001', kind: 'upload', title: '测试图片', x: 100, y: 460, w: 300, assets: [{ id: imageAsset.id, kind: 'image', w: 320, h: 240 }] },
      ],
      edges: [],
    });
    const readCanvas = async () => (await api('GET', `/api/canvases/${canvasId}`)).data.canvas;
    const runOp = (body) => api('POST', '/api/media/ops', { canvasId, ...body });

    // 1) 分离音频
    let r = await runOp({ nodeId: 'nvideo001', assetId: videoAsset.id, op: 'extract_audio' });
    check('分离音频返回成功', r.status === 200 && r.data.ok && r.data.asset.kind === 'audio', JSON.stringify(r.data));
    const audioAsset = r.data.asset;
    const audioPath = mediaPath(audioAsset.id);
    const audioProbe = ffprobe(audioPath);
    check('分离出来的是纯音频 m4a', audioProbe.streams.some((s) => s.codec_type === 'audio') && !audioProbe.streams.some((s) => s.codec_type === 'video') && /\.m4a$/.test(audioAsset.name), JSON.stringify({ name: audioAsset.name, streams: audioProbe.streams.map((s) => s.codec_type) }));
    check('音频节点标成音频类型', r.data.node && r.data.node.kind === 'upload' && r.data.node.assets[0].kind === 'audio', JSON.stringify(r.data.node));
    let canvas = await readCanvas();
    check('画布多了一个音频节点和一条连线', canvas.nodes.length === 3 && canvas.edges.length === 1 && canvas.edges[0].from === 'nvideo001' && canvas.edges[0].to === r.data.node.id, JSON.stringify(canvas.edges));
    const audioRes = await fetch(`http://127.0.0.1:${PORT}/api/media/${audioAsset.id}`);
    check('分离出的音频能从画布播放地址取到', audioRes.status === 200 && (audioRes.headers.get('content-type') || '').includes('audio'), audioRes.headers.get('content-type'));

    // 2) 视频静音
    r = await runOp({ nodeId: 'nvideo001', assetId: videoAsset.id, op: 'mute_video' });
    check('视频静音返回成功', r.status === 200 && r.data.ok && r.data.asset.kind === 'video', JSON.stringify(r.data));
    const mutedPath = mediaPath(r.data.asset.id);
    const mutedProbe = ffprobe(mutedPath);
    check('静音视频只剩画面没有音轨', mutedProbe.streams.some((s) => s.codec_type === 'video') && !mutedProbe.streams.some((s) => s.codec_type === 'audio'), JSON.stringify(mutedProbe.streams.map((s) => s.codec_type)));
    check('静音视频带封面和时长', Boolean(r.data.asset.coverId) && Number(r.data.asset.duration) > 2.5, JSON.stringify(r.data.asset));

    // 3) 裁剪视频时长
    r = await runOp({ nodeId: 'nvideo001', assetId: videoAsset.id, op: 'trim_video', start: 0.5, end: 2 });
    check('裁剪视频返回成功', r.status === 200 && r.data.ok && r.data.asset.kind === 'video', JSON.stringify(r.data));
    const trimPath = mediaPath(r.data.asset.id);
    const trimProbe = ffprobe(trimPath);
    const trimDuration = Number(trimProbe.format.duration);
    check('裁剪后的视频时长在 1.5 秒左右', trimDuration > 1.25 && trimDuration < 1.75, String(trimDuration));
    check('裁剪视频带画面和声音', trimProbe.streams.some((s) => s.codec_type === 'video') && trimProbe.streams.some((s) => s.codec_type === 'audio'), JSON.stringify(trimProbe.streams.map((s) => s.codec_type)));

    // 4) 裁剪音频时长
    const trimmedVideoNodeId = r.data.node.id;
    const trimmedVideoAssetId = r.data.asset.id;
    r = await runOp({ nodeId: trimmedVideoNodeId, assetId: trimmedVideoAssetId, op: 'trim_audio', start: 0.2, end: 1.2 });
    check('从视频直接裁音频也支持', r.status === 200 && r.data.asset.kind === 'audio', JSON.stringify(r.data));
    const trimmedFromVideoAssetId = r.data.asset.id;
    r = await runOp({ nodeId: 'nvideo001', assetId: videoAsset.id, op: 'extract_audio' });
    const freshAudio = r.data.asset;
    let canvasNow = await readCanvas();
    const audioNode = canvasNow.nodes.find((n) => n.assets && n.assets[0] && n.assets[0].id === freshAudio.id);
    r = await runOp({ nodeId: audioNode.id, assetId: freshAudio.id, op: 'trim_audio', start: 0.5, end: 1.7 });
    check('裁剪音频返回成功', r.status === 200 && r.data.asset.kind === 'audio', JSON.stringify(r.data));
    const trimAudioProbe = ffprobe(mediaPath(r.data.asset.id));
    check('裁剪后的音频时长在 1.2 秒左右', Math.abs(Number(trimAudioProbe.format.duration) - 1.2) < 0.25, String(trimAudioProbe.format.duration));
    check('从视频直接裁出的音频文件在 1 秒左右', Math.abs(Number(ffprobe(mediaPath(trimmedFromVideoAssetId)).format.duration) - 1) < 0.25, '');

    // 5) 视频按比例裁画面
    r = await runOp({ nodeId: 'nvideo001', assetId: videoAsset.id, op: 'crop_ratio', ratio: '9:16' });
    check('视频按 9:16 裁画面返回成功', r.status === 200 && r.data.asset.kind === 'video' && r.data.asset.w === 134 && r.data.asset.h === 240, JSON.stringify(r.data && r.data.asset));
    const cropProbe = ffprobe(mediaPath(r.data.asset.id));
    const vStream = cropProbe.streams.find((s) => s.codec_type === 'video');
    check('裁出来的画面实际宽高是 134×240', vStream && vStream.width === 134 && vStream.height === 240, JSON.stringify(vStream));

    // 6) 图片按比例裁画面
    r = await runOp({ nodeId: 'nimage001', assetId: imageAsset.id, op: 'crop_ratio', ratio: '1:1' });
    check('图片按 1:1 裁画面返回成功', r.status === 200 && r.data.asset.kind === 'image' && r.data.asset.w === 240 && r.data.asset.h === 240, JSON.stringify(r.data && r.data.asset));
    const cropImgProbe = ffprobe(mediaPath(r.data.asset.id));
    const iStream = cropImgProbe.streams.find((s) => s.codec_type === 'video');
    check('裁出来的图片实际宽高是 240×240', iStream && iStream.width === 240 && iStream.height === 240, JSON.stringify(iStream));

    // 7) 视频截一帧
    r = await runOp({ nodeId: 'nvideo001', assetId: videoAsset.id, op: 'extract_frame', time: 1.5 });
    check('视频截一帧返回图片', r.status === 200 && r.data.asset.kind === 'image' && /\.jpg$/.test(r.data.asset.name), JSON.stringify(r.data && r.data.asset));
    check('截出来的图片宽高 320×240', r.data.asset.w === 320 && r.data.asset.h === 240, JSON.stringify(r.data && r.data.asset));

    // 8) 错误输入给白话提示，不改画布
    const before = (await readCanvas()).nodes.length;
    r = await runOp({ nodeId: 'nimage001', assetId: imageAsset.id, op: 'extract_audio' });
    check('图片不能分离音频，返回 400 和白话提示', r.status === 400 && /视频/.test(r.data.error || ''), JSON.stringify(r.data));
    r = await runOp({ nodeId: 'nvideo001', assetId: videoAsset.id, op: 'trim_video', start: 0, end: 99 });
    check('裁剪结束时间超长，返回 400', r.status === 400 && /总长/.test(r.data.error || ''), JSON.stringify(r.data));
    r = await runOp({ nodeId: 'nvideo001', assetId: videoAsset.id, op: 'trim_video', start: 2, end: 1 });
    check('裁剪结束早于开始，返回 400', r.status === 400, JSON.stringify(r.data));
    r = await runOp({ nodeId: 'nvideo001', assetId: videoAsset.id, op: 'crop_ratio', ratio: '4:3' });
    check('4:3 视频再裁 4:3 会提示本来就是', r.status === 400 && /本来就是/.test(r.data.error || ''), JSON.stringify(r.data));
    r = await runOp({ nodeId: 'nvideo001', assetId: videoAsset.id, op: 'unknown_op' });
    check('未知操作返回 400', r.status === 400, JSON.stringify(r.data));
    r = await runOp({ nodeId: 'n-gone-001', assetId: videoAsset.id, op: 'extract_audio' });
    check('节点不存在返回 404', r.status === 404, JSON.stringify(r.data));
    canvas = await readCanvas();
    check('失败的操作不会往画布乱加节点', canvas.nodes.length === before, `${before} -> ${canvas.nodes.length}`);

    // 9) 节点里的素材信息在保存后还齐全
    const nodeCheck = canvas.nodes.find((n) => n.id === 'nvideo001');
    check('上传节点重新读取时素材名还在', nodeCheck && nodeCheck.assets[0].name === 'sample.mp4', JSON.stringify(nodeCheck && nodeCheck.assets[0]));

    // 10) Agent 也能通过画布操作接口直接处理素材（不经过模型）
    const beforeAgent = canvas.nodes.length;
    r = await api('POST', '/api/agent/ops', {
      canvasId,
      ops: [{ op: 'asset.process', id: 'nvideo001', assetId: videoAsset.id, action: 'extract_frame', time: 0.5 }],
    });
    check('agent/ops 支持 asset.process 别名处理素材（不传 allowRun 也可执行本地加工）', r.status === 200 && r.data.ok && r.data.changed && r.data.results && r.data.results[0].ok, JSON.stringify(r.data && r.data.results));
    canvas = await readCanvas();
    check('Agent 处理素材后画布多了一个新节点', canvas.nodes.length === beforeAgent + 1 && canvas.nodes[canvas.nodes.length - 1].assets[0].kind === 'image', JSON.stringify(canvas.nodes.map((n) => n.title)));
    const audioViaOps = await api('POST', '/api/agent/ops', {
      canvasId,
      ops: [{ op: 'op.media', id: 'nvideo001', action: 'extract_audio' }],
    });
    check('op.media 标准名分离音频且不传 assetId 自动取当前素材', audioViaOps.status === 200 && audioViaOps.data.results?.[0]?.ok === true, JSON.stringify(audioViaOps.data.results));
    const cliOpsRes = spawnSync(process.execPath, [path.join(ROOT, 'canvas-cli.js'), 'ops', canvasId, JSON.stringify([
      { op: 'node.add', kind: 'text', title: 'CLI测试便签', text: 'hello', id: 'custom-cli-note' },
      { op: 'edge.add', from: 'nvideo001', to: 'custom-cli-note' },
    ])], { env: { ...process.env, CANVAS_URL: `http://127.0.0.1:${PORT}`, CANVAS_TOKEN: token }, encoding: 'utf8', timeout: 20000, windowsHide: true });
    let cliOpsData = null;
    try { cliOpsData = JSON.parse(cliOpsRes.stdout || '{}'); } catch {}
    check('canvas-cli ops 下发的 edge.add 别名与自定义 id 连线成功', cliOpsRes.status === 0 && cliOpsData && (cliOpsData.results || []).every((x) => x.ok), `${cliOpsRes.stdout} ${cliOpsRes.stderr}`);
    canvas = await readCanvas();
    check('CLI 连线真实落在画布里', canvas.edges.some((e) => e.from === 'nvideo001' && (e.to || '').length > 4 && e.to !== 'nvideo001'), JSON.stringify(canvas.edges.slice(-3)));
  } finally {
    try { child.kill(); } catch { /* ignore */ }
    await new Promise((resolve) => setTimeout(resolve, 300));
    await fsp.rm(TMP, { recursive: true, force: true }).catch(() => {});
  }

  const failed = results.filter((item) => !item.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 项通过`);
  if (failed.length) {
    console.error('失败：' + failed.map((item) => item.name).join('、'));
    process.exitCode = 1;
  }
}

function storeFileName(id) {
  const dir = path.join(TMP, 'data', 'media');
  const prefix = id.slice(0, 32);
  const match = fs.readdirSync(dir).find((name) => name.startsWith(prefix + '.'));
  if (!match) throw new Error('找不到素材文件 ' + id);
  return match;
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});