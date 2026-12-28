/* 隔离自测：临时数据目录（D 盘 _test_env）+ 19190 端口起一份画布，原生通道走 Mock，mock 一个外部模型渠道和一个假对话网关。 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
// 所有测试数据都落在 D 盘 _test_env 下，跑完即删，不碰真实数据和 C 盘用户目录。
const TEST_ENV_ROOT = process.env.HERONBO_TEST_ENV || 'D:\\AI开发\\提示词与工作台\\_test_env';
fs.mkdirSync(TEST_ENV_ROOT, { recursive: true });
const TMP = fs.mkdtempSync(path.join(TEST_ENV_ROOT, 'upgrade-check-'));
const PORT = Number(process.env.HERONBO_TEST_PORT || 19195);
const MOCK_PORT = Number(process.env.HERONBO_TEST_MOCK_PORT || 19192);
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

for (const dir of ['data', 'localappdata', 'appdata', 'tmp', 'downloads']) {
  fs.mkdirSync(path.join(TMP, dir), { recursive: true });
}

// 子进程环境：固定 19190 端口，数据目录和用户目录全部指到临时目录，原生桥强制 Mock；PATH 只留 node 所在目录，避免探测到本机真实命令行工具。
function isolatedEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(path|localappdata|appdata|userprofile|home|temp|tmp|canvas_root|canvas_url|canvas_token|dreamina_canvas_exe|heronbo_native_mock)$/i.test(key)) delete env[key];
  }
  return {
    ...env,
    PORT: String(PORT),
    CANVAS_ROOT: TMP,
    LOCALAPPDATA: path.join(TMP, 'localappdata'),
    APPDATA: path.join(TMP, 'appdata'),
    USERPROFILE: TMP,
    HOME: TMP,
    TEMP: path.join(TMP, 'tmp'),
    TMP: path.join(TMP, 'tmp'),
    HERONBO_NATIVE_MOCK: '1',
    Path: path.dirname(process.execPath),
  };
}

const state = { chatCalls: 0, lastImageBody: null, lastAuth: '', errors: [] };

function startMock() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const send = (code, obj) => {
          res.writeHead(code, { 'content-type': 'application/json' });
          res.end(JSON.stringify(obj));
        };
        if (req.url === '/v1/models' && req.method === 'GET') return send(200, { data: [{ id: 'mock-chat' }] });
        if (req.url === '/v1/chat/completions' && req.method === 'POST') {
          state.chatCalls += 1;
          const n = state.chatCalls;
          let reply;
          if (n === 1) {
            reply = {
              say: '建一个新节点连到旧节点，顺手改一下旧节点的提示词，换个模型。',
              ops: [
                { op: 'node.add', kind: 'image', title: 'AI 新节点', prompt: '一只橘猫坐在窗台', ratio: '16:9', model: 'mock:test-image', quality: '2K', from: [state.firstNodeId] },
                { op: 'node.set', id: state.firstNodeId, prompt: '被 AI 改写过的提示词', model: 'seedream_5.5' },
              ],
              done: false,
            };
          } else {
            reply = { say: '搞定，节点已经建好并连上线了。', ops: [], done: true };
          }
          return send(200, { choices: [{ message: { content: JSON.stringify(reply) } }] });
        }
        if (req.url === '/v1/images/generations' && req.method === 'POST') {
          state.lastAuth = req.headers.authorization || '';
          try { state.lastImageBody = JSON.parse(body); } catch { state.lastImageBody = null; }
          return send(200, { data: [{ b64_json: PNG_B64 }] });
        }
        send(404, { error: 'mock 没有这个路由 ' + req.url });
      });
    });
    server.listen(MOCK_PORT, '127.0.0.1', () => resolve(server));
  });
}

function waitFor(url, timeoutMs = 15000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = async () => {
      try {
        const res = await fetch(url);
        if (res.ok) return resolve();
      } catch { /* 还没起来 */ }
      if (Date.now() - start > timeoutMs) return reject(new Error('服务没在 ' + timeoutMs + 'ms 内起来'));
      setTimeout(tick, 250);
    };
    tick();
  });
}

const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: Boolean(cond), detail });
  console.log((cond ? 'PASS ' : 'FAIL ') + name + (cond ? '' : '  ' + detail));
}

(async () => {
  const mock = await startMock();

  // 临时根目录里先放一份配置：对话和网关都指向 mock，这样 /api/agent/act 也能整条测到。
  fs.mkdirSync(path.join(TMP, 'data'), { recursive: true });
  fs.writeFileSync(path.join(TMP, 'data', 'config.json'), JSON.stringify({
    gateway: { baseUrl: `http://127.0.0.1:${MOCK_PORT}`, apiKey: 'mock-key' },
    doubaoMode: 'external',
    generator: 'cli',
    agentEngine: 'gateway',
    agentModel: 'mock-chat',
    downloadDir: path.join(TMP, 'downloads'),
    providers: [],
  }, null, 2));

  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    windowsHide: true,
    env: isolatedEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  child.stdout.on('data', (c) => { serverLog += c; });
  child.stderr.on('data', (c) => { serverLog += c; });

  try {
    await waitFor(`http://127.0.0.1:${PORT}/api/health`);
    const home = await (await fetch(`http://127.0.0.1:${PORT}/`)).text();
    const tokenMatch = home.match(/__CANVAS_TOKEN__\s*=\s*['"]([a-f0-9]+)['"]/);
    check('拿到页面令牌', Boolean(tokenMatch), home.slice(0, 200));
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

    // 1) 模型清单：豆包 11 个新模型（4 图 + 7 视频），旧 seedream_4.0 已下线
    let r = await api('GET', '/api/models');
    const allModels = (r.data && Array.isArray(r.data.models) ? r.data.models : []);
    const builtinDoubao = allModels.filter((m) => !m.external);
    const doubaoIds = builtinDoubao.map((m) => m.id);
    const byId = Object.fromEntries(builtinDoubao.map((m) => [m.id, m]));
    const expectedIds = ['seedream_5.5', 'seedream_5.0_pro', 'seedream_5.0_flash', 'seedream_4.5', 'seedance_2.6', 'seedance_2.6_flash', 'seedance_2.5', 'seedance_2.5_flash', 'seedance_2.0', 'seedance_2.0_fast', 'seedance_2.0_mini'];
    check('GET /api/models 返回豆包内置 11 个模型', builtinDoubao.length === 11, JSON.stringify(r.data).slice(0, 300));
    check('豆包内置模型是 4 个图片 + 7 个视频', builtinDoubao.filter((m) => m.kind === 'image').length === 4 && builtinDoubao.filter((m) => m.kind === 'video').length === 7, JSON.stringify(builtinDoubao.map((m) => `${m.id}:${m.kind}`)));
    check('11 个模型标识与新菜单一致', doubaoIds.length === expectedIds.length && expectedIds.every((id) => doubaoIds.includes(id)), JSON.stringify(doubaoIds));
    check('已下线的 seedream_4.0 不再出现', !allModels.some((m) => m.id === 'seedream_4.0' || m.model === 'seedream_4.0' || m.nativeModel === 'Seedream 4.0'), JSON.stringify(allModels.filter((m) => /4\.0$/.test(String(m.nativeModel || ''))).map((m) => m.nativeModel)));
    check('豆包内置模型带 default 标记（图 seedream_5.5 / 视频 seedance_2.5）', builtinDoubao.filter((m) => m.default).map((m) => m.id).sort().join(',') === 'seedance_2.5,seedream_5.5', JSON.stringify(builtinDoubao.filter((m) => m.default).map((m) => m.id)));
    const defaultImage = builtinDoubao.find((m) => m.kind === 'image' && m.default);
    const defaultVideo = builtinDoubao.find((m) => m.kind === 'video' && m.default);
    check('默认图片模型是 Seedream 5.5、默认视频模型仍是 Seedance 2.5', Boolean(defaultImage && defaultImage.id === 'seedream_5.5' && defaultVideo && defaultVideo.id === 'seedance_2.5'), JSON.stringify({ image: defaultImage && defaultImage.id, video: defaultVideo && defaultVideo.id }));

    // use_model 大小写精确对表（Seedream 5.5 大写 S、seedance_v2.5 小写、本地 seedance_2.0 映射 seedance_v2.0_std）
    const useModelExpected = {
      'seedream_5.5': 'Seedream 5.5', 'seedream_5.0_pro': 'Seedream 5.0 Pro', 'seedream_5.0_flash': 'Seedream 5.0 Flash', 'seedream_4.5': 'Seedream 4.5',
      'seedance_2.6': 'seedance_v2.6', 'seedance_2.6_flash': 'seedance_v2.6_flash', 'seedance_2.5': 'seedance_v2.5', 'seedance_2.5_flash': 'seedance_v2.5_flash',
      'seedance_2.0': 'seedance_v2.0_std', 'seedance_2.0_fast': 'seedance_v2.0', 'seedance_2.0_mini': 'seedance_v2.0_mini',
    };
    const badUseModel = Object.keys(useModelExpected).filter((id) => !byId[id] || byId[id].nativeModel !== useModelExpected[id]).map((id) => `${id}=${byId[id] && byId[id].nativeModel}`);
    check('11 个模型 use_model 大小写精确对表', badUseModel.length === 0, JSON.stringify(badUseModel));
    check('生成类型画布编号正确（图片 10 / 视频 50）', builtinDoubao.every((m) => m.canvasType === (m.kind === 'video' ? 50 : 10)) && typeof builtinDoubao[0].available === 'boolean', JSON.stringify(builtinDoubao.map((m) => [m.id, m.canvasType, m.available])));

    // 时长：2.5/2.6 系 4~30 秒，2.0 系 4~15 秒
    const maxDur = (id) => (byId[id] && byId[id].duration ? byId[id].duration.max : null);
    const minDur = (id) => (byId[id] && byId[id].duration ? byId[id].duration.min : null);
    check('2.5/2.6 系时长上限 30 秒', ['seedance_2.6', 'seedance_2.6_flash', 'seedance_2.5', 'seedance_2.5_flash'].every((id) => maxDur(id) === 30 && minDur(id) === 4), JSON.stringify(['seedance_2.6', 'seedance_2.6_flash', 'seedance_2.5', 'seedance_2.5_flash'].map((id) => [id, byId[id] && byId[id].duration])));
    check('2.0 系时长上限 15 秒', ['seedance_2.0', 'seedance_2.0_fast', 'seedance_2.0_mini'].every((id) => maxDur(id) === 15 && minDur(id) === 4), JSON.stringify(['seedance_2.0', 'seedance_2.0_fast', 'seedance_2.0_mini'].map((id) => [id, byId[id] && byId[id].duration])));

    // 清晰度：无下拉的模型 qualities 为空且 hasQualityParam=false（提交时不带 target_resolution）；有下拉的带 qualityOptions 与小写 defaultQuality
    const noQualityIds = ['seedream_5.5', 'seedream_5.0_pro', 'seedream_5.0_flash', 'seedream_4.5', 'seedance_2.5', 'seedance_2.0', 'seedance_2.0_fast', 'seedance_2.0_mini'];
    check('无清晰度下拉的模型 hasQualityParam=false 且 qualities 为空', noQualityIds.every((id) => byId[id] && byId[id].hasQualityParam === false && Array.isArray(byId[id].qualities) && byId[id].qualities.length === 0 && !byId[id].defaultQuality), JSON.stringify(noQualityIds.map((id) => byId[id] && [id, byId[id].hasQualityParam, byId[id].qualities, byId[id].defaultQuality])));
    const qualityIds = ['seedance_2.6', 'seedance_2.5_flash', 'seedance_2.6_flash'];
    check('有清晰度下拉的模型带 qualityOptions 与小写 defaultQuality', qualityIds.every((id) => byId[id] && byId[id].hasQualityParam === true && Array.isArray(byId[id].qualityOptions) && byId[id].qualityOptions.length > 0 && byId[id].qualityOptions.every((o) => o && o.value === String(o.value).toLowerCase() && o.label) && byId[id].qualityOptions.some((o) => o.value === byId[id].defaultQuality)), JSON.stringify(qualityIds.map((id) => byId[id] && [id, byId[id].qualities, byId[id].defaultQuality])));
    check('仅 Seedream 5.5 支持透明底', builtinDoubao.filter((m) => m.supportsTransparent === true).map((m) => m.id).join(',') === 'seedream_5.5', JSON.stringify(builtinDoubao.filter((m) => m.supportsTransparent).map((m) => m.id)));

    // 参考素材上限：2.0 系 9 个，其余图片/视频模型 30 个
    if (builtinDoubao.some((m) => m.refLimit !== undefined || m.refRule)) {
      const refMax = (id) => (byId[id] && (byId[id].refLimit !== undefined ? byId[id].refLimit : (byId[id].refRule && byId[id].refRule.maxTotal)));
      check('参考上限：2.0 系 9 个、其余模型 30 个', ['seedance_2.0', 'seedance_2.0_fast', 'seedance_2.0_mini'].every((id) => refMax(id) === 9) && ['seedream_5.5', 'seedance_2.6', 'seedance_2.5'].every((id) => refMax(id) === 30), JSON.stringify(['seedance_2.0', 'seedance_2.0_fast', 'seedance_2.0_mini', 'seedream_5.5', 'seedance_2.6', 'seedance_2.5'].map((id) => [id, refMax(id)])));
    }
    check('即梦画布 CLI 出现时按内置渠道单独列出', (r.data.providers || []).every((p) => p.id !== 'jimeng-cli' || (p.builtin && p.brand === 'jimeng' && p.type === 'dreamina-cli')), JSON.stringify(r.data.providers));

    // 2) 配置里加一个 mock 外部渠道
    r = await api('PATCH', '/api/config', {
      providers: [
        { id: 'mock', label: '模拟渠道', baseUrl: `http://127.0.0.1:${MOCK_PORT}`, apiKey: 'mock-key', models: [{ id: 'test-image', label: '模拟出图', kind: 'image', qualities: ['1K', '2K'] }] },
        { id: 'doubao', label: '冒充豆包', baseUrl: 'http://x', models: [{ id: 'x', kind: 'image' }] },
        { id: 'bad', label: '没地址', models: [{ id: 'x', kind: 'image' }] },
      ],
    });
    check('PATCH /api/config 接受 providers', r.status === 200 && r.data.ok, JSON.stringify(r.data));
    r = await api('GET', '/api/models');
    const ext = (r.data.models || []).find((m) => m.id === 'mock:test-image');
    check('外部模型出现在清单里', Boolean(ext) && ext.provider === 'mock' && ext.qualities.includes('2K'), JSON.stringify(r.data.models.filter((m) => m.external)));
    const configuredProviders = r.data.providers.filter((p) => !p.builtin);
    const configuredExtModels = r.data.models.filter((m) => m.external && m.provider !== 'jimeng-cli');
    check('保留字 doubao / 无地址渠道被过滤', configuredExtModels.length === 1 && configuredProviders.length === 1 && r.data.providers.every((p) => p.id !== 'doubao'), JSON.stringify(r.data.providers));

    // 3) 建设画布 + 建节点（模拟前端保存）
    r = await api('POST', '/api/canvases', { title: '升级自测' });
    const canvasId = r.data.canvas.id;
    const nodeId = 'nfirst001';
    await api('PUT', `/api/canvases/${canvasId}`, {
      title: '升级自测',
      nodes: [{ id: nodeId, kind: 'image', title: '原图', x: 100, y: 100, prompt: '原来提示词', params: { model: 'seedream_5.0_flash', quality: '1K', count: 1, duration: 5 } }],
      edges: [],
    });
    state.firstNodeId = nodeId;

    // 4) 外部渠道走 /api/generate 出图（主进程 MOCK=1 下外部渠道也会走本地演示桥；真实 HTTP 请求头与尺寸另起一台只打本地 mock 网关的临时服务验证，见末尾）
    const extRequest = { canvasId, nodeId, kind: 'image', prompt: '一只猫', ratio: '16:9', params: { model: 'mock:test-image', quality: '2K', count: 1 } };
    r = await api('POST', '/api/generate', extRequest);
    if (r.status === 200 && r.data && r.data.needConfirm === true) {
      check('外部渠道未确认时只返回预检、不建任务', !r.data.task && Boolean(r.data.preview), JSON.stringify(r.data).slice(0, 300));
      r = await api('POST', '/api/generate', { ...extRequest, confirmed: true });
    }
    check('外部模型任务创建成功', r.status === 200 && r.data.task && r.data.task.engine === 'provider' && r.data.task.provider === 'mock', JSON.stringify(r.data));
    const taskId = r.data.task && r.data.task.id;
    let task = null;
    for (let i = 0; i < 40; i += 1) {
      await new Promise((res) => setTimeout(res, 250));
      const t = await api('GET', `/api/tasks/${taskId}`);
      task = t.data && t.data.task;
      if (task && ['done', 'error'].includes(task.status)) break;
    }
    check('外部渠道任务跑完', task && task.status === 'done', JSON.stringify(task));
    check('外部模拟渠道在本机演示桥下不计点数', task && task.points === 0, JSON.stringify(task && task.points));
    check('外部模型不计豆包点数', task && task.points === 0, JSON.stringify(task && task.points));
    r = await api('GET', `/api/canvases/${canvasId}`);
    const savedNode = (r.data.canvas.nodes || []).find((n) => n.id === nodeId);
    check('出图结果回写到节点', savedNode && Array.isArray(savedNode.assets) && savedNode.assets.length === 1 && savedNode.status === 'done', JSON.stringify(savedNode));
    const assetId = savedNode && savedNode.assets[0] && savedNode.assets[0].id;

    // 5) /api/agent/act 两轮：第一轮动手，第二轮收尾
    r = await api('POST', '/api/agent/act', { canvasId, goal: '帮我新建一个节点做参考，把原图提示词也改一下', maxRounds: 3, allowRun: false });
    check('agent/act 返回 200', r.status === 200 && r.data.ok, JSON.stringify(r.data).slice(0, 400));
    check('agent/act 跑了两轮', r.data && r.data.rounds === 2 && state.chatCalls === 2, 'rounds=' + (r.data && r.data.rounds) + ' chatCalls=' + state.chatCalls);
    const opsResults = (r.data && r.data.results) || [];
    check('agent/act 两个操作都成功', opsResults.length === 2 && opsResults.every((x) => x.ok), JSON.stringify(opsResults));
    r = await api('GET', `/api/canvases/${canvasId}`);
    const nodes = r.data.canvas.nodes || [];
    const newNode = nodes.find((n) => n.title === 'AI 新节点');
    const oldNode = nodes.find((n) => n.id === nodeId);
    check('AI 建出的节点带模型和连线', newNode && newNode.params.model === 'mock:test-image' && newNode.params.quality === '2K' && (r.data.canvas.edges || []).some((e) => e.from === nodeId && e.to === newNode.id), JSON.stringify({ newNode, edges: r.data.canvas.edges }));
    check('AI 改过的节点保留原参数并换了模型', oldNode && oldNode.prompt === '被 AI 改写过的提示词' && oldNode.params.model === 'seedream_5.5', JSON.stringify(oldNode));

    // 6) 直接测一遍工具：node.asset / edge.connect / node.delete / node.set 非法模型 / node.run 未授权
    const { Store } = require(path.join(ROOT, 'lib', 'store.js'));
    const { applyOps } = require(path.join(ROOT, 'lib', 'canvas_tools.js'));
    const store = new Store(TMP);
    await store.init();
    const docForOps = await store.readCanvas(canvasId);
    const assetTargetId = newNode ? newNode.id : (docForOps.nodes[0] && docForOps.nodes[0].id);
    const out = await applyOps({
      store,
      tasks: null,
      doc: docForOps,
      allowRun: false,
      ops: [
        { op: 'node.asset', id: assetTargetId, assetId: assetId ? assetId.slice(0, 12) : '' },
        { op: 'node.set', id: nodeId, model: '不存在的模型' },
        { op: 'edge.connect', from: nodeId, to: nodeId },
        { op: 'node.run', id: nodeId },
        { op: 'node.delete', id: 'n没有这个' },
        { op: '乱写', id: 'x' },
      ],
    });
    const rs = Array.isArray(out) ? out : ((out && out.results) || []);
    const docAfter = await store.readCanvas(canvasId);
    check('node.asset 用 12 位前缀能挂上素材', rs[0] && rs[0].ok, JSON.stringify(rs[0]));
    check('非法模型被拦下', rs[1] && !rs[1].ok && /不在可用清单/.test(rs[1].error || ''), JSON.stringify(rs[1]));
    check('自连不会写进画布连线', rs[2] && rs[2].ok && !(docAfter.edges || []).some((e) => e.from === e.to), JSON.stringify({ result: rs[2], edges: docAfter.edges }));
    check('未授权 node.run 被跳过', rs[3] && !rs[3].ok && rs[3].skipped === true, JSON.stringify(rs[3]));
    check('删除不存在的节点报错', rs[4] && !rs[4].ok, JSON.stringify(rs[4]));
    check('未知操作报错', rs[5] && !rs[5].ok, JSON.stringify(rs[5]));
    const attached = (docAfter.nodes || []).find((n) => n.id === assetTargetId);
    check('素材已挂到节点上', attached && attached.assets.some((a) => a.id === assetId), JSON.stringify(attached && attached.assets));

    // 7) 对话记录按画布落盘，刷新后能拿回来；清空也能清掉
    r = await api('GET', `/api/agent/history?canvasId=${canvasId}`);
    const history = (r.data && r.data.messages) || [];
    check('agent/act 后对话记录已保存', history.length === 2 && history[0].role === 'user' && history[1].role === 'assistant' && /搞定/.test(history[1].content), JSON.stringify(history));
    check('对话记录带上做过什么', history.some((m) => m.role === 'assistant' && /操作：/.test(m.content)), JSON.stringify(history));

    // 8) 外部 Agent 直调接口 + 写冲突保护 + 只存视口不改修改时间
    r = await api('GET', `/api/canvases/${canvasId}/meta`);
    check('canvas/meta 返回修改时间与节点数', r.status === 200 && r.data.ok && r.data.updatedAt > 0 && r.data.nodeCount >= 2, JSON.stringify(r.data));
    const metaBefore = r.data.updatedAt;
    await new Promise((res) => setTimeout(res, 8));
    r = await api('PUT', `/api/canvases/${canvasId}`, { viewport: { x: 12, y: 34, scale: 1 } });
    check('只保存视口成功', r.status === 200 && r.data.ok && r.data.updatedAt === metaBefore, JSON.stringify(r.data));
    r = await api('GET', `/api/canvases/${canvasId}`);
    check('只保存视口不冲掉节点', ((r.data.canvas.nodes) || []).length >= 2 && r.data.canvas.viewport.x === 12, JSON.stringify(r.data.canvas.viewport));
    r = await api('PUT', `/api/canvases/${canvasId}`, {
      title: '升级自测', nodes: r.data.canvas.nodes, edges: r.data.canvas.edges, viewport: r.data.canvas.viewport, baseUpdatedAt: metaBefore - 1,
    });
    check('拿旧时间戳保存会被 409 拦下', r.status === 409 && r.data && r.data.conflict === true, JSON.stringify({ status: r.status, data: r.data }));
    r = await api('POST', '/api/agent/ops', {
      canvasId,
      ops: [{ op: 'node.add', kind: 'text', title: '外部直调节点', text: '不经过模型直接写进来', x: 20, y: 20 }],
    });
    check('agent/ops 不经过模型直接改画布', r.status === 200 && r.data.ok && r.data.changed && r.data.results[0].ok, JSON.stringify(r.data).slice(0, 400));
    r = await api('GET', `/api/canvases/${canvasId}`);
    check('agent/ops 建的节点已进画布', (r.data.canvas.nodes || []).some((n) => n.title === '外部直调节点' && n.text === '不经过模型直接写进来'), JSON.stringify(r.data.canvas.nodes.map((n) => n.title)));

        // 8.5) 单独起一台关闭演示桥的临时服务，只调指向 127.0.0.1 模拟网关的外部模型，核实真实 HTTP 请求头、尺寸和 key（PATH 受限且只连本地模拟端口，不碰外部）
    {
      const extRoot = TMP + '-ext';
      fs.mkdirSync(path.join(extRoot, 'data'), { recursive: true });
      fs.writeFileSync(path.join(extRoot, 'data', 'config.json'), JSON.stringify({
        gateway: { baseUrl: `http://127.0.0.1:${MOCK_PORT}`, apiKey: 'mock-key' },
        doubaoMode: 'external', generator: 'gateway', agentEngine: 'gateway', downloadDir: path.join(extRoot, 'downloads'),
        providers: [{ id: 'mock', label: '模拟渠道', baseUrl: `http://127.0.0.1:${MOCK_PORT}`, apiKey: 'mock-key', models: [{ id: 'test-image', label: '模拟出图', kind: 'image', qualities: ['1K', '2K'] }] }],
      }, null, 2));
      const extPort = PORT + 3;
      const extEnv = Object.assign({}, isolatedEnv(), { PORT: String(extPort), CANVAS_ROOT: extRoot, HERONBO_NATIVE_MOCK: '0' });
      const extChild = spawn(process.execPath, ['server.js'], { cwd: ROOT, windowsHide: true, env: extEnv, stdio: ['ignore', 'pipe', 'pipe'] });
      try {
        await waitFor(`http://127.0.0.1:${extPort}/api/health`);
        const eh = (await (await fetch(`http://127.0.0.1:${extPort}/`)).text()).match(/__CANVAS_TOKEN__\s*=\s*['"]([a-f0-9]+)['"]/);
        const etok = eh ? eh[1] : '';
        const eapi = async (method, p, body) => {
          const rr = await fetch(`http://127.0.0.1:${extPort}${p}`, { method, headers: { 'x-canvas-token': etok, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
          return rr.json();
        };
        await eapi('PATCH', '/api/config', { providers: [{ id: 'mock', label: '模拟渠道', baseUrl: `http://127.0.0.1:${MOCK_PORT}`, apiKey: 'mock-key', models: [{ id: 'test-image', label: '模拟出图', kind: 'image', qualities: ['1K', '2K'] }] }] });
        const ec = await eapi('POST', '/api/canvases', { title: '外部请求契约' });
        const ecid = ec.canvas && ec.canvas.id;
        await eapi('PUT', `/api/canvases/${ecid}`, { title: '外部请求契约', nodes: [{ id: 'next001', kind: 'image', title: '原图', x: 100, y: 100, prompt: '猫', params: { model: 'mock:test-image', quality: '2K', count: 1 } }], edges: [] });
        const ed = await eapi('POST', '/api/generate', { canvasId: ecid, nodeId: 'next001', kind: 'image', prompt: '一只猫', ratio: '16:9', params: { model: 'mock:test-image', quality: '2K', count: 1 }, confirmed: true });
        const etid = ed && ed.task && ed.task.id;
        let etask = null;
        for (let i = 0; i < 40; i += 1) {
          await new Promise((res) => setTimeout(res, 250));
          const tr = await (await fetch(`http://127.0.0.1:${extPort}/api/tasks/${etid}`, { headers: { 'x-canvas-token': etok } })).json();
          etask = tr && tr.task;
          if (etask && ['done', 'error'].includes(etask.status)) break;
        }
        check('真实外部适配器把模型 / 尺寸 / Bearer key 发给本地模拟网关', state.lastAuth === 'Bearer mock-key' && state.lastImageBody && state.lastImageBody.model === 'test-image' && state.lastImageBody.size === '2560x1440' && etask && etask.status === 'done', JSON.stringify({ auth: state.lastAuth, body: state.lastImageBody && { model: state.lastImageBody.model, size: state.lastImageBody.size }, st: etask && etask.status, err: etask && etask.error }));
      } finally {
        try { extChild.kill(); } catch {}
      }
    }

// 9) 命令行入口：自己读令牌，能 list / ops / show / history / wait / upload / clear-chat
    const cliPath = path.join(ROOT, 'canvas-cli.js');
    const runCli = (args) => {
      const proc = spawnSync(process.execPath, [cliPath, ...args], {
        encoding: 'utf8',
        env: { ...isolatedEnv(), CANVAS_URL: `http://127.0.0.1:${PORT}`, CANVAS_TOKEN: '' },
      });
      let out = null;
      try { out = JSON.parse(String(proc.stdout || '').trim()); } catch { out = null; }
      return { status: proc.status, out, stdout: proc.stdout, stderr: proc.stderr };
    };
    let cli = runCli(['list']);
    check('命令行 list 能自己读令牌列画布', cli.status === 0 && cli.out && cli.out.ok && cli.out.canvases.some((c) => c.id === canvasId), cli.stdout + cli.stderr);
    cli = runCli(['ops', canvasId, JSON.stringify([{ op: 'node.add', kind: 'image', title: '命令行节点', prompt: '命令行里建的图', ratio: '16:9' }])]);
    check('命令行 ops 能直接建节点', cli.status === 0 && cli.out && cli.out.ok && cli.out.results[0].ok, cli.stdout + cli.stderr);
    cli = runCli(['show', canvasId]);
    check('命令行 show 能看到刚建的节点', cli.status === 0 && cli.out && cli.out.canvas.nodes.some((n) => n.title === '命令行节点'), (cli.stdout || '').slice(0, 300) + cli.stderr);
    cli = runCli(['wait', canvasId, '--timeout', '3', '--interval', '300']);
    check('命令行 wait 在没任务时直接返回完成', cli.status === 0 && cli.out && cli.out.complete === true, cli.stdout + cli.stderr);
    const uploadFile = path.join(TMP, 'tiny.png');
    fs.writeFileSync(uploadFile, Buffer.from(PNG_B64, 'base64'));
    cli = runCli(['upload', uploadFile]);
    check('命令行 upload 能上传素材', cli.status === 0 && cli.out && cli.out.ok && cli.out.asset && cli.out.asset.id, cli.stdout + cli.stderr);
    cli = runCli(['history', canvasId]);
    check('命令行 history 能看对话记录', cli.status === 0 && cli.out && cli.out.ok && cli.out.messages.length >= 2, cli.stdout + cli.stderr);
    cli = runCli(['clear-chat', canvasId]);
    check('命令行 clear-chat 能清空对话', cli.status === 0 && cli.out && cli.out.ok, cli.stdout + cli.stderr);
    r = await api('GET', `/api/agent/history?canvasId=${canvasId}`);
    check('清空后对话记录为空', r.status === 200 && Array.isArray(r.data.messages) && r.data.messages.length === 0, JSON.stringify(r.data));

    // 10) 豆包命令行适配器：参数里带上 --resume，下次接着聊
    const { cliArgs } = require(path.join(ROOT, 'lib', 'cli_bridge.js'));
    const args = cliArgs({ workDir: 'W', prompt: '你好', resumeSessionId: 'sid-123', model: 'm1' });
    check('豆包 CLI 参数支持 --resume 续会话', args.indexOf('--resume') >= 0 && args[args.indexOf('--resume') + 1] === 'sid-123' && args[args.indexOf('-C') + 1] === 'W', JSON.stringify(args));
  } catch (error) {
    console.error('测试脚本异常：', error);
    results.push({ name: '脚本异常', ok: false, detail: error.stack });
  } finally {
    try { child.kill(); } catch { /* ignore */ }
    try { mock.close(); } catch { /* ignore */ }
    console.log('--- 服务日志尾部 ---');
    console.log(serverLog.slice(-1500));
    try { fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }); } catch (e) { console.error('清理临时目录失败：', e.message); }
    const failed = results.filter((x) => !x.ok);
    console.log(`\n合计 ${results.length} 项，失败 ${failed.length} 项`);
    process.exit(failed.length ? 1 : 0);
  }
})();