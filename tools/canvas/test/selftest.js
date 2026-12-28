/* 画布离线自测：起一份临时画布，走豆包原生模拟桥（HERONBO_NATIVE_MOCK=1），全程不连外部、不扣次数。 */
const assert = require('node:assert');
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { findTool } = require('../lib/video_preview');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.HERONBO_TEST_PORT || 19196);
assert.notStrictEqual(PORT, 19190, '自测严禁使用 19190 端口');
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = path.join('D:/AI开发/提示词与工作台/_test_env', 'canvas-selftest-' + process.pid);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: Boolean(cond) });
  console.log((cond ? 'PASS ' : 'FAIL ') + name + (cond ? '' : '  ' + String(detail).slice(0, 300)));
}

async function waitReady(timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return true;
    } catch {}
    await sleep(200);
  }
  return false;
}

async function main() {
  for (const sub of ['local', 'roaming', 'tmp']) {
    fs.mkdirSync(path.join(TMP, sub), { recursive: true });
  }
  const ffmpeg = findTool('ffmpeg');
  const childEnv = {
    PATH: [path.dirname(process.execPath), (process.env.SystemRoot || 'C:\\Windows') + '\\System32'].join(';'),
    SystemRoot: process.env.SystemRoot || 'C:\\Windows',
    PORT: String(PORT),
    CANVAS_ROOT: TMP,
    LOCALAPPDATA: path.join(TMP, 'local'),
    APPDATA: path.join(TMP, 'roaming'),
    TEMP: path.join(TMP, 'tmp'),
    TMP: path.join(TMP, 'tmp'),
    USERPROFILE: path.join(TMP, 'local'),
    HOME: path.join(TMP, 'local'),
    HERONBO_NATIVE_MOCK: '1',
    HERONBO_FFMPEG: ffmpeg,
    NO_PROXY: '127.0.0.1,localhost',
    no_proxy: '127.0.0.1,localhost',
  };
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    windowsHide: true,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  child.stdout.on('data', (c) => { serverLog += c.toString(); });
  child.stderr.on('data', (c) => { serverLog += c.toString(); });

  let token = '';
  const api = async (method, pathname, body, useToken = true) => {
    const headers = {};
    if (useToken && token) headers['x-canvas-token'] = token;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(`${BASE}${pathname}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    let data = null;
    try { data = await res.json(); } catch { data = null; }
    return { status: res.status, data, headers: res.headers };
  };
  const readDoc = async (canvasId) => {
    const r = await api('GET', `/api/canvases/${canvasId}`);
    return (r.data && r.data.canvas) || {};
  };
  const readNode = async (canvasId, nodeId) => (await readDoc(canvasId)).nodes?.find((n) => n.id === nodeId) || null;
  const waitTask = async (taskId, timeoutMs = 60000) => {
    const deadline = Date.now() + timeoutMs;
    let task = null;
    while (Date.now() < deadline) {
      const r = await api('GET', `/api/tasks/${taskId}`);
      task = (r.data && r.data.task) || null;
      if (task && (task.status === 'done' || task.status === 'error' || task.status === 'cancelled')) return task;
      await sleep(300);
    }
    return task;
  };

  try {
    const ready = await waitReady();
    check('临时画布服务启动', ready);
    assert(ready, '服务未启动');

    const homeRes = await fetch(`${BASE}/`);
    const homeHtml = await homeRes.text();
    const tm = homeHtml.match(/__CANVAS_TOKEN__\s*=\s*['"]([a-f0-9]+)['"]/);
    check('首页注入画布令牌（兼容单双引号）', Boolean(tm));
    token = tm ? tm[1] : '';

    const v2Res = await fetch(`${BASE}/v2/`);
    const v2Html = await v2Res.text();
    check('/v2/ 返回 v2 入口且令牌已替换', v2Res.status === 200 && /__CANVAS_TOKEN__/.test(v2Html) && !v2Html.includes('__TOKEN_VALUE__'));

    const noToken = await api('GET', '/api/canvases', undefined, false);
    check('不带令牌访问接口被拒绝', noToken.status === 401 || noToken.status === 403, String(noToken.status));

    const mRes = await api('GET', '/api/models');
    const builtin = ((mRes.data && mRes.data.models) || []).filter((m) => !m.external);
    const byId = Object.fromEntries(builtin.map((m) => [m.id, m]));
    check('内置 11 个豆包模型在线', builtin.length === 11, String(builtin.length));
    check('Seedream 5.5 模型映射正确', byId['seedream_5.5'] && byId['seedream_5.5'].nativeModel === 'Seedream 5.5' && byId['seedream_5.5'].kind === 'image');
    check('Seedance 2.6 模型映射正确（use_model=seedance_v2.6，4~30s）',
      Boolean(byId['seedance_2.6']) && byId['seedance_2.6'].nativeModel === 'seedance_v2.6'
      && byId['seedance_2.6'].kind === 'video' && byId['seedance_2.6'].duration?.min === 4 && byId['seedance_2.6'].duration?.max === 30);

    const cRes = await api('POST', '/api/canvases', { title: '离线自测画布' });
    const canvasId = cRes.data && cRes.data.canvas && cRes.data.canvas.id;
    check('新建画布成功', Boolean(canvasId));
    const imgNodeId = 'nimgself01';
    const vidNodeId = 'nvidself01';
    const putRes = await api('PUT', `/api/canvases/${canvasId}`, {
      title: '离线自测画布',
      nodes: [
        { id: imgNodeId, kind: 'image', title: '生图位', x: 100, y: 120, w: 320, h: 360, prompt: '测试图片', assets: [] },
        { id: vidNodeId, kind: 'video', title: '生视频位', x: 520, y: 120, w: 320, h: 480, prompt: '测试视频', assets: [] },
      ],
      edges: [],
    });
    check('保存两个生成节点成功', putRes.status === 200 && putRes.data && putRes.data.ok !== false, JSON.stringify(putRes.data).slice(0, 200));

    const beforePre = await readDoc(canvasId);
    const preImage = await api('POST', '/api/generate', {
      canvasId, nodeId: imgNodeId, kind: 'image', model: 'seedream_5.5', ratio: '9:16', count: 2,
      prompt: '考研英语礼盒海报，写实摄影', confirmed: false,
    });
    check('Seedream 5.5 未确认时只返回预检（needConfirm=true）', preImage.status === 200 && preImage.data?.needConfirm === true && !preImage.data?.task, JSON.stringify(preImage.data).slice(0, 200));

    const preVideo = await api('POST', '/api/generate', {
      canvasId, nodeId: vidNodeId, kind: 'video', model: 'seedance_2.6', ratio: '9:16', duration: 10, quality: '720p',
      prompt: '镜头缓慢推进，人物看向镜头说话', confirmed: false,
    });
    check('Seedance 2.6 未确认时只返回预检（needConfirm=true）', preVideo.status === 200 && preVideo.data?.needConfirm === true && !preVideo.data?.task, JSON.stringify(preVideo.data).slice(0, 200));

    const stringTrue = await api('POST', '/api/generate', {
      canvasId, nodeId: vidNodeId, kind: 'video', model: 'seedance_2.6', ratio: '9:16', duration: 10,
      prompt: '字符串 true 不能当作确认', confirmed: 'true',
    });
    check('confirmed 传字符串 "true" 不会被当成已确认（严格布尔闸）', stringTrue.data?.needConfirm === true && !stringTrue.data?.task, JSON.stringify(stringTrue.data).slice(0, 200));

    const afterPre = await readDoc(canvasId);
    check('预检后画布节点与连线完全未改动', JSON.stringify(beforePre.nodes) === JSON.stringify(afterPre.nodes) && JSON.stringify(beforePre.edges) === JSON.stringify(afterPre.edges));

    // 严格冲突保护：带旧 baseUpdatedAt 保存应返回 409
    const staleSave = await api('PUT', `/api/canvases/${canvasId}`, {
      title: '冲突写入', nodes: beforePre.nodes || [], edges: [], baseUpdatedAt: (beforePre.updatedAt || 1) - 1000,
    });
    check('过期 baseUpdatedAt 保存返回 409 冲突保护', staleSave.status === 409, String(staleSave.status));

    // Seedream 5.5 确认生图（模拟桥：一次请求演示桥回 1 张演示图）
    const genImg = await api('POST', '/api/generate', {
      canvasId, nodeId: imgNodeId, kind: 'image', model: 'seedream_5.5', ratio: '9:16', count: 1,
      prompt: '考研英语礼盒海报，写实摄影，柔和自然光', confirmed: true,
    });
    const imgTaskId = genImg.data?.task?.id;
    check('Seedream 5.5 确认后创建原生任务', genImg.status === 200 && Boolean(imgTaskId) && genImg.data?.engine === 'native', JSON.stringify(genImg.data).slice(0, 200));
    const imgTask = imgTaskId ? await waitTask(imgTaskId) : null;
    check('Seedream 5.5 模拟任务跑完并返回素材', imgTask && imgTask.status === 'done' && Array.isArray(imgTask.assets) && imgTask.assets.length >= 1, JSON.stringify(imgTask && { status: imgTask.status, n: (imgTask.assets || []).length, error: imgTask.error }));

    // 任务状态置为 done 早于 persistCanvas 串行队列写完节点，轮询等待卡片回写收敛并记录耗时
    const tWaitImg = Date.now();
    let imgNodeAfter = await readNode(canvasId, imgNodeId);
    while (Date.now() - tWaitImg < 15000 && !(imgNodeAfter && imgNodeAfter.status === 'done' && (imgNodeAfter.assets || []).length >= 1)) {
      await sleep(200);
      imgNodeAfter = await readNode(canvasId, imgNodeId);
    }
    const imgSettleMs = Date.now() - tWaitImg;
    check(`生图结果回写到原节点（收敛耗时 ${imgSettleMs}ms）`, imgNodeAfter && imgNodeAfter.status === 'done' && Array.isArray(imgNodeAfter.assets) && imgNodeAfter.assets.length >= 1, JSON.stringify({ status: imgNodeAfter?.status, n: (imgNodeAfter?.assets || []).length }));
    if (imgNodeAfter?.assets?.[0]?.id) {
      const aid = imgNodeAfter.assets[0].id;
      const mr = await fetch(`${BASE}/api/media/${aid}`, { headers: { 'x-canvas-token': token } });
      const buf = Buffer.from(await mr.arrayBuffer());
      check('生图素材文件可读且是有效 PNG', mr.status === 200 && buf.length > 100 && buf[0] === 0x89 && buf[1] === 0x50, `${mr.status} len=${buf.length}`);
    }

    // Seedance 2.6 确认生视频（模拟桥，ffmpeg 合成真 mp4）
    const genVid = await api('POST', '/api/generate', {
      canvasId, nodeId: vidNodeId, kind: 'video', model: 'seedance_2.6', ratio: '9:16', duration: 10, quality: '720p',
      prompt: '镜头缓慢推进，人物看向镜头自然说话', confirmed: true,
    });
    const vidTaskId = genVid.data?.task?.id;
    check('Seedance 2.6 确认后创建原生任务', genVid.status === 200 && Boolean(vidTaskId) && genVid.data?.engine === 'native', JSON.stringify(genVid.data).slice(0, 200));
    const vidTask = vidTaskId ? await waitTask(vidTaskId, 90000) : null;
    const vidAssets = (vidTask && vidTask.assets) || [];
    check('Seedance 2.6 模拟任务跑完并产出 video 素材', vidTask && vidTask.status === 'done' && vidAssets.some((a) => a.kind === 'video'), JSON.stringify(vidTask && { status: vidTask.status, assets: vidAssets, error: vidTask.error }));

    const tWaitVid = Date.now();
    let vidNodeAfter = await readNode(canvasId, vidNodeId);
    while (Date.now() - tWaitVid < 15000 && !(vidNodeAfter && vidNodeAfter.status === 'done' && (vidNodeAfter.assets || []).some((a) => a.kind === 'video'))) {
      await sleep(200);
      vidNodeAfter = await readNode(canvasId, vidNodeId);
    }
    const vidSettleMs = Date.now() - tWaitVid;
    check(`生视频结果回写到原节点（收敛耗时 ${vidSettleMs}ms）`, vidNodeAfter && vidNodeAfter.status === 'done' && Array.isArray(vidNodeAfter.assets) && vidNodeAfter.assets.some((a) => a.kind === 'video'), JSON.stringify({ status: vidNodeAfter?.status, n: (vidNodeAfter?.assets || []).length }));
    const vAsset = vidAssets.find((a) => a.kind === 'video');
    if (vAsset) {
      const mr = await fetch(`${BASE}/api/media/${vAsset.id}`, { headers: { 'x-canvas-token': token } });
      const head = Buffer.from(await mr.arrayBuffer()).subarray(0, 16).toString('latin1');
      check('视频素材下载到的是真 mp4（含 ftyp 文件头）', mr.status === 200 && head.includes('ftyp'), `${mr.status} head=${head}`);
    }

    // canvas-cli.js 不手传 token，让它自己从首页读取
    const cliEnv = { ...childEnv, CANVAS_URL: BASE, CANVAS_TOKEN: '' };
    const cliList = spawnSync(process.execPath, [path.join(ROOT, 'canvas-cli.js'), 'list'], { env: cliEnv, encoding: 'utf8', timeout: 15000, windowsHide: true });
    check('canvas-cli list 自动提取双引号令牌成功', cliList.status === 0 && (cliList.stdout || '').includes(canvasId), `${cliList.status} ${cliList.stdout} ${cliList.stderr}`);
    const cliShow = spawnSync(process.execPath, [path.join(ROOT, 'canvas-cli.js'), 'show', canvasId], { env: cliEnv, encoding: 'utf8', timeout: 15000, windowsHide: true });
    check('canvas-cli show 读到刚生成的节点与素材', cliShow.status === 0 && (cliShow.stdout || '').includes(imgNodeAfter.assets[0].id), `${cliShow.status} ${(cliShow.stdout || '').slice(0, 200)}`);

    const delRes = await api('DELETE', `/api/canvases/${canvasId}`);
    const listAfter = await api('GET', '/api/canvases');
    const stillThere = (listAfter.data?.canvases || []).some((c) => c.id === canvasId);
    check('删除画布后清单不再包含它', (delRes.status === 200 || delRes.status === 204) && !stillThere, String(delRes.status));
  } finally {
    try { child.kill(); } catch {}
    await sleep(500);
    await fsp.rm(TMP, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }).catch(() => {});
    if (serverLog) {
      fs.mkdirSync('D:/AI开发/提示词与工作台/_test_env', { recursive: true });
      fs.writeFileSync('D:/AI开发/提示词与工作台/_test_env/canvas-selftest-last.log', serverLog.slice(-8000), 'utf8');
    }
  }
  const failed = results.filter((x) => !x.ok);
  console.log(`\n合计 ${results.length} 项，失败 ${failed.length} 项`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
