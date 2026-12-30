/**
 * 画布工具层：
 * 1. AI 画布操作 applyOps / summarizeCanvas / opsGuide / collectRefs（server.js 的 AI 助手与自检直接引用，签名保持不变）。
 * 2. 八个原生节点工具（外加契约白名单里的 fast_edit）的参数整理、素材与蒙版校验、两段式确认和统一 native 任务转换。
 *
 * 节点工具在 server.js 路由里的接法（POST /api/node/tool，使用 server.js 已有的 readJsonBody 与 json）：
 *   const { runNodeTool, nodeToolErrorPayload } = require('./lib/canvas_tools');
 *   // const body = await readJsonBody(req);
 *   try { return json(res, 200, await runNodeTool({ store, tasks, nativeBridge, ...body })); }
 *   catch (err) { const p = nodeToolErrorPayload(err, console); return json(res, p.status, p.body); }
 * 工具只通过 tasks.create 进入统一任务队列，由 TaskManager.runNative 调 DoubaoNativeBridge.submit；
 * 本文件不建提交连接、不做鼠标键盘模拟，confirmed !== true（严格布尔判断）时只返回预检，不落画布、不建任务。
 */
const fs = require('node:fs');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const modelsApi = require('./models');
const { catalog: modelCatalog } = modelsApi;
const { runMediaOpForNode, attachDerivedAsset } = require('./media_ops');
const { TOOL_DEFS, getNativeBridge, humanizeError } = require('./doubao-native');

const DEFAULT_IMAGE_MODEL = (modelsApi.DEFAULT_MODEL_ID && modelsApi.DEFAULT_MODEL_ID.image) || 'seedream_5.5';
const DEFAULT_VIDEO_MODEL = (modelsApi.DEFAULT_MODEL_ID && modelsApi.DEFAULT_MODEL_ID.video) || 'seedance_2.5';
const RATIO_SET = new Set(['auto', '1:1', '4:3', '3:4', '16:9', '9:16', '21:9', '3:2', '2:3', '9:21']);
const MAX_RESULT_ASSETS = 24;

// ── 基础小工具 ──────────────────────────────────────────────

function newNodeId() {
  return 'n' + crypto.randomBytes(5).toString('hex');
}

function truncate(text, max) {
  const s = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max) + '…' : s;
}

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function firstNonEmpty(...values) {
  for (const v of values) {
    if (v === undefined || v === null) continue;
    const s = String(v).trim();
    if (s) return s;
  }
  return '';
}

/** 界面与提示给用户看的错误只留人话，原始技术细节只进执行记录。 */
function cleanUserText(text) {
  let s = String(text == null ? '' : text).split(/\r?\n\s+at\s+/)[0];
  s = s
    .replace(/^(Error|NEED_CONFIRM|TOO_MANY_REFS|IMAGE_COUNT_MISMATCH|COMMERCE_FAIL)\s*:\s*/i, '')
    .replace(/DoubaoNativeBridge|doubao-native\.js/gi, '画布工具')
    .replace(/__hbReq|__CAPTURE|__cvHarness/gi, '页面组件')
    .replace(/\b(cdp|cli|api|pid|gateway|websocket|token)\b/gi, '')
    .replace(/端口|进程|网关|密钥|令牌|画布编号\s*[:：]?\s*[a-z0-9_-]+/gi, '')
    .replace(/\bcws_[a-z0-9_-]+\b/gi, '')
    .replace(/\bCANVAS\s*ID\b/gi, '')
    .replace(/https?:\/\/[^\s，。；]+/gi, '')
    .replace(/127\.0\.0\.1|localhost/gi, '')
    .replace(/\b17982\b|\b9333\b/g, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([，。；：！？])/g, '$1')
    .trim();
  if (!s || /[\{\}\[\]]\s*$/.test(s) && s.length > 80) return '操作没成功，请检查素材和参数后再试一次';
  return s.slice(0, 180);
}

function logRawError(logger, err, context = {}) {
  const target = logger && typeof logger.warn === 'function' ? logger : null;
  if (!target || !err || typeof err !== 'object') return;
  if (err[RAW_LOGGED]) return;
  Object.defineProperty(err, RAW_LOGGED, { value: true, enumerable: false, configurable: true });
  const raw = err && (err.stack || err.rawMessage || err.message) ? (err.stack || err.rawMessage || err.message) : String(err || '');
  const where = context.tool ? ` tool=${context.tool}` : '';
  target.warn(`[node-tool${where}] ${raw}`);
}
const RAW_LOGGED = Symbol('nodeToolRawLogged');

// ── AI 助手画布摘要与提示词说明 ─────────────────────────────

function summarizeCanvas(doc, store, opts = {}) {
  const nodes = Array.isArray(doc.nodes) ? doc.nodes : [];
  const edges = Array.isArray(doc.edges) ? doc.edges : [];
  const maxNodes = opts.maxNodes || 80;
  const hasCanvasImages = Boolean(opts.hasCanvasImages);
  const list = nodes.slice(0, maxNodes).map((n) => {
    const id = String(n.id || '');
    const assetIds = (Array.isArray(n.assets) ? n.assets : []).map((a) => String(a && a.id || '')).filter(Boolean);
    const upstream = edges.filter((e) => e.to === id).map((e) => String(e.from));
    const down = edges.filter((e) => e.from === id).map((e) => String(e.to));
    const entry = {
      id: id.slice(0, 12),
      fullId: id,
      kind: n.kind,
      title: n.title || '',
      x: Math.round(Number(n.x) || 0),
      y: Math.round(Number(n.y) || 0),
      prompt: truncate(n.prompt, 160),
      from: upstream.map((x) => x.slice(0, 12)),
      to: down.map((x) => x.slice(0, 12)),
    };
    if (n.kind === 'text') entry.text = truncate(n.text || n.content, 120);
    if (n.params && n.params.model) entry.model = n.params.model;
    if (assetIds.length) {
      entry.hasAsset = true;
      entry.assets = assetIds.slice(0, 4).map((a) => a.slice(0, 12));
    }
    return entry;
  });
  return {
    canvasId: doc.id,
    title: doc.title || '',
    nodeCount: nodes.length,
    edgeCount: edges.length,
    omittedNodes: Math.max(0, nodes.length - maxNodes),
    nodes: list,
    hasCanvasImages,
  };
}

function opsGuide() {
  return [
    '你能对画布做的操作（通过 ops 数组下发，按顺序执行，后面的 op 可以引用前面 node.add 新建节点的 id）：',
    '- {"op":"node.add","kind":"image|video|text","title":"短标题","prompt":"生图/生视频提示词","text":"文字内容（kind=text 时填）","model":"模型id（可选）","ratio":"16:9|9:16|1:1|4:3|3:4 等（可选）","quality":"1K|2K|480P|720P 等（可选）","count":1,"duration":10,"x":100,"y":100,"from":["上游节点id"],"assetId":"已有素材id（可选，直接放进节点）","subjectIds":["主体id"]}',
    '- {"op":"node.set","id":"节点id","prompt":"新提示词","title":"新标题","model":"模型id","ratio":"16:9","quality":"2K","count":2,"duration":10}',
    ' - {"op":"edge.connect","from":"上游节点id","to":"下游节点id"}（方向是参考从 from 流向 to；视频连图片会自动反过来连；音频卡也可以 connect 到视频卡一起当参考素材；音频不能连给图片卡）',
    '- {"op":"edge.disconnect","from":"上游节点id","to":"下游节点id"}',
    '- {"op":"node.move","id":"节点id","x":0,"y":0} 或 {"op":"node.layout","ids":["id1","id2"],"mode":"row|col|grid"}',
    '- {"op":"node.delete","id":"节点id"}',
    '- {"op":"node.duplicate","id":"节点id","dx":60,"dy":60}',
    '- {"op":"node.asset","id":"节点id","assetId":"素材id","mode":"add|replace|activate"}',
    '- {"op":"op.media","id":"素材所在节点id","action":"extract_audio|mute_video|trim_video|trim_audio|crop_ratio|extract_frame","assetId":"素材id（可选，默认当前选中素材）","start":0,"end":5,"time":1,"ratio":"9:16"}（本地处理音视频，不扣点数；完成后在右侧另存新卡片，原素材不动）',
    '- {"op":"node.tool","id":"图片或视频节点id","tool":"upscale_image|cutout|outpaint|erase|layer_split|edit_image|fast_edit|video_upscale|video_desub","prompt":"指令改图时必填","params":{"expand_top":0,"expand_right":0,"expand_bottom":0,"expand_left":0,"maskAssetId":"消除蒙版素材id","quality":"1080p或4k"},"confirmed":false}',
    '- {"op":"node.run","id":"节点id","prompt":"可选，覆盖提示词","model":"可选"}（只有本次明确允许自动运行时才生效）',
    '规则：',
    '1. 引用已有节点时优先用清单里的 fullId（或前 12 位短 id）；node.add 之后可以用 "new:0"、"new:1"（本次第几个新建节点）或你给的自定义 id 引用刚建的节点。',
    '2. 用户只让你改提示词、排版、连线、整理节点时，绝对不要加 node.run。默认也不加 node.run；只有用户明确说「直接生成/直接跑/帮我出图出视频」且运行环境允许时才加。',
    '3. node.tool 默认只返回预检预览（confirmed 传 false 或省略），把预览念给用户确认；只有用户明确同意本次工具且环境允许运行时才用 confirmed:true 执行，结果会放到源卡片右侧的新卡片里，原素材不动。',
    '4. 不要把对话里说的内容当成已执行：ops 没列出的操作就是没做。修改提示词时保留用户原意和画面细节，不要写成空泛短句。',
    '5. 图片参考会自动取节点里连接的「主体」形象图和上游节点的图，不用把图片 base64 塞进 ops。',
  ].join('\n');
}

function findNodeInDoc(doc, idOrPrefix) {
  const id = String(idOrPrefix || '').trim();
  if (!id) return null;
  const nodes = doc.nodes || [];
  const exact = nodes.find((n) => n.id === id);
  if (exact) return exact;
  const matches = nodes.filter((n) => n.id.startsWith(id));
  return matches.length === 1 ? matches[0] : null;
}

function findAssetByPrefix(store, idOrPrefix) {
  const id = String(idOrPrefix || '').trim();
  if (!id || !store || typeof store.getAsset !== 'function') return null;
  const direct = store.getAsset(id);
  if (direct) return direct;
  const pool = store.media && store.media.assets
    ? Object.values(store.media.assets)
    : (typeof store.listAssets === 'function' ? store.listAssets() : []);
  const matches = pool.filter((a) => a && String(a.id || '').startsWith(id));
  return matches.length === 1 ? matches[0] : null;
}

function modelMap(config) {
  const catalog = modelCatalog(config, { doubaoAvailable: true });
  const byId = new Map();
  for (const model of catalog.models) {
    byId.set(model.id, model);
    if (!byId.has(String(model.id).toLowerCase())) byId.set(String(model.id).toLowerCase(), model);
  }
  return { byId, ids: catalog.models.map((model) => model.id), models: catalog.models };
}

function pickParams(rawParams, modelInfo, current = {}) {
  const params = {
    model: current.model || '',
    quality: current.quality || '',
    count: current.count || 1,
    duration: current.duration || 5,
  };
  if (!isPlainObject(rawParams)) return params;
  if (rawParams.model !== undefined) {
    const wanted = String(rawParams.model || '').trim();
    if (!wanted) params.model = '';
    else {
      const hit = modelInfo.byId.get(wanted) || modelInfo.byId.get(wanted.toLowerCase());
      if (!hit) throw new Error(`模型「${wanted}」不在可用清单里；可选：${modelInfo.ids.join('、')}`);
      params.model = hit.id;
    }
  }
  const modelEntry = modelInfo.byId.get(params.model);
  const allowedQualities = (modelEntry && modelEntry.qualities && modelEntry.qualities.length ? modelEntry.qualities : null)
    || ['1K', '2K', '4K', '480P', '720P', '1080P'];
  if (rawParams.quality !== undefined) {
    const q = String(rawParams.quality || '').trim().toUpperCase();
    params.quality = allowedQualities.includes(q) ? q : (allowedQualities.includes(String(rawParams.quality || '').trim()) ? String(rawParams.quality).trim() : '');
  }
  if (rawParams.count !== undefined) params.count = clamp(Math.round(Number(rawParams.count) || 1), 1, 4);
  if (rawParams.duration !== undefined) {
    const dSpec = modelEntry && modelEntry.duration && typeof modelEntry.duration === 'object' ? modelEntry.duration : null;
    const minD = dSpec ? Number(dSpec.min) || 4 : 4;
    const maxD = dSpec ? Number(dSpec.max) || 30 : 30;
    params.duration = clamp(Math.round(Number(rawParams.duration) || minD), minD, maxD);
  }
  return params;
}

/** 收集上游参考素材：图片目标只收图片，视频目标收图片和参考视频，音频一律不进画面参考列表。 */
function collectRefs(doc, store, node, opts = {}) {
  const refs = [];
  const seen = new Set();
  const modelId = String(node.params && node.params.model || '');
  let limit = 30;
  let allowVideo = node.kind === 'video';
  if (typeof modelsApi.refLimitsFor === 'function') {
    const lim = modelsApi.refLimitsFor(modelId || node.kind);
    if (lim && Number(lim.maxTotal) > 0) limit = Number(lim.maxTotal);
    if (node.kind === 'video' && lim && lim.maxVideos === 0) allowVideo = false;
    if (node.kind !== 'video') allowVideo = false;
  } else if (node.kind === 'video' && /^seedance_2\.0/.test(modelId)) {
    limit = 9;
  }
  limit = Math.min(30, Math.max(1, Number(opts.limit) || limit));

  const push = (assetId) => {
    const id = String(assetId || '').trim();
    if (!id || seen.has(id) || refs.length >= limit) return;
    const asset = typeof store.getAsset === 'function' ? store.getAsset(id) : null;
    if (!asset) return;
    const kind = asset.kind || (String(asset.mime || '').startsWith('audio/') ? 'audio' : 'image');
    if (kind === 'audio' || String(asset.mime || '').startsWith('audio/')) return;
    if (kind === 'video' && !allowVideo) return;
    seen.add(id);
    refs.push(id);
  };

  // 节点上挂的主体：只取形象参考图，主体音色不进生成参考列表
  for (const sid of Array.isArray(node.subjectIds) ? node.subjectIds : []) {
    const subject = typeof store.getSubject === 'function' ? store.getSubject(sid) : null;
    if (!subject) continue;
    const sAssets = Array.isArray(subject.assets) ? subject.assets : (Array.isArray(subject.assetIds) ? subject.assetIds : []);
    for (const aid of sAssets) push(aid);
  }

  const edges = (doc.edges || []).filter((e) => e.to === node.id);
  for (const edge of edges) {
    const up = findNodeInDoc(doc, edge.from);
    if (!up || up.id === node.id) continue;
    if (up.kind === 'subject') {
      const subject = typeof store.getSubject === 'function' ? store.getSubject(up.subjectId) : null;
      const sAssets = subject && (Array.isArray(subject.assets) ? subject.assets : (Array.isArray(subject.assetIds) ? subject.assetIds : []));
      for (const aid of sAssets || []) push(aid);
      continue;
    }
    if (up.kind === 'text') continue;
    const assets = Array.isArray(up.assets) ? up.assets : [];
    if (up.activeAssetId) push(up.activeAssetId);
    else {
      const first = assets.find((a) => a && a.kind !== 'audio');
      if (first) push(first.id);
    }
  }
  return refs.slice(0, limit);
}

function nextSpot(doc, takenCount) {
  const nodes = doc.nodes || [];
  if (!nodes.length) return { x: 160, y: 160 + takenCount * 320 };
  let maxRight = 0;
  let minTop = Infinity;
  for (const node of nodes) {
    maxRight = Math.max(maxRight, (Number(node.x) || 0) + (Number(node.w) || 300));
    minTop = Math.min(minTop, Number(node.y) || 0);
  }
  return { x: Math.round(maxRight + 80), y: Math.round(minTop + 40 + takenCount * 320) };
}

/**
 * 执行 AI 下发的画布操作。allowRun 默认 false：没有显式允许时 node.run 跳过、node.tool 只做预检。
 * 返回 results 数组，每项 { op, ok, ... }。
 */
async function applyOps({ store, tasks, doc, ops, allowRun = false, logger = null }) {
  if (!Array.isArray(ops) || !ops.length) return [];
  const modelInfo = modelMap(store.getConfig());
  const results = [];
  const createdIds = [];
  const addedCount = { n: 0 };
  const resolveNodeId = (rawId) => {
    const s = String(rawId || '').trim();
    if (/^new:\d+$/.test(s)) {
      const idx = Number(s.slice(4));
      return createdIds[idx] || '';
    }
    if (s.startsWith('new:') && createdIds.named && createdIds.named[s.slice(4)]) return createdIds.named[s.slice(4)];
    if (createdIds.named && createdIds.named[s]) return createdIds.named[s];
    return s;
  };
  const ensureEdge = (from, to) => {
    if (!from || !to || from === to) return false;
    doc.edges = Array.isArray(doc.edges) ? doc.edges : [];
    if (doc.edges.some((e) => e.from === from && e.to === to)) return false;
    const reaches = (cur, target, visited = new Set()) => {
      if (cur === target) return true;
      if (visited.has(cur)) return false;
      visited.add(cur);
      return doc.edges.filter((e) => e.from === cur).some((e) => reaches(e.to, target, visited));
    };
    if (reaches(to, from)) return false;
    doc.edges.push({ id: 'e' + crypto.randomBytes(4).toString('hex'), from, to });
    return true;
  };
  const edgeKindOf = (n) => {
    if (!n) return 'image';
    if (n.kind === 'audio') return 'audio';
    if (n.kind === 'text') return 'text';
    if (n.kind === 'video') return 'video';
    const arr = Array.isArray(n.assets) ? n.assets : [];
    const hasAud = arr.some((a) => a && (a.kind === 'audio' || String(a.mime || '').startsWith('audio/')));
    const hasVis = arr.some((a) => a && (a.kind === 'image' || a.kind === 'video'));
    if (hasAud && !hasVis) return 'audio';
    return 'image';
  };
  const checkEdgeDir = (fromNode, toNode) => {
    const fk = edgeKindOf(fromNode);
    const tk = edgeKindOf(toNode);
    if (tk === 'audio') return { ok: false, msg: '音频卡是独立素材源头，不用往里连线' };
    if (fk === 'audio') {
      if (tk === 'video') return { ok: true };
      return { ok: false, msg: '音频只能连给视频卡，不能连给图片或其他卡' };
    }
    if (fk === 'video' && tk === 'image') return { ok: false, canFlip: true, msg: '图片生成不吃视频参考' };
    return { ok: true };
  };
  const removeNode = (nodeId) => {
    const before = (doc.nodes || []).length;
    doc.nodes = (doc.nodes || []).filter((n) => n.id !== nodeId);
    doc.edges = (doc.edges || []).filter((e) => e.from !== nodeId && e.to !== nodeId);
    return doc.nodes.length !== before;
  };
  const save = async () => {
    doc.updatedAt = Date.now();
    await store.saveCanvas(doc.id, doc);
  };
  let changed = false;

  // 内部标准名与 canvas-cli 文档别名都认，避免照说明书发操作被当成不认识
  const opAlias = {
    'node.remove': 'node.delete',
    'edge.add': 'edge.connect',
    'edge.remove': 'edge.disconnect',
    'asset.attach': 'node.asset',
    'asset.process': 'op.media',
  };
  for (const item of ops.slice(0, 40)) {
    const rawIn = item && typeof item === 'object' ? item : {};
    const rawOp = String(rawIn.op || rawIn.type || '').trim();
    const op = opAlias[rawOp] || rawOp;
    const raw = opAlias[rawOp] ? Object.assign({}, rawIn, { op }) : rawIn;
    try {
      if (op === 'node.add') {
        const kind = ['image', 'video', 'text', 'audio'].includes(raw.kind) ? raw.kind : 'image';
        const rawAsset = raw.assetId ? findAssetByPrefix(store, raw.assetId) : null;
        const finalKind = kind === 'audio' || (rawAsset && rawAsset.kind === 'audio') ? 'audio' : kind;
        let nodeParams = pickParams(raw.params || raw, modelInfo, {});
        if (finalKind === 'audio') {
          nodeParams = { model: '', ratio: 'auto' };
        } else {
          if (!nodeParams.model) {
            const def = finalKind === 'video' ? DEFAULT_VIDEO_MODEL : DEFAULT_IMAGE_MODEL;
            nodeParams = pickParams({ model: def, quality: nodeParams.quality, duration: nodeParams.duration }, modelInfo, nodeParams);
            if (finalKind === 'image') nodeParams.quality = '';
          }
          if (finalKind === 'text' && raw.model === undefined && (!raw.params || raw.params.model === undefined)) nodeParams.model = '';
        }
        const spot = raw.x !== undefined && raw.y !== undefined
          ? { x: Math.round(Number(raw.x) || 0), y: Math.round(Number(raw.y) || 0) }
          : nextSpot(doc, addedCount.n++);
        let ratio = finalKind === 'audio' ? 'auto' : String(raw.ratio || (raw.params && raw.params.ratio) || '').trim();
        const modelEntry = modelInfo.byId.get(nodeParams.model);
        const allowedRatios = (modelEntry && Array.isArray(modelEntry.ratios) && modelEntry.ratios.length)
          ? modelEntry.ratios
          : Array.from(RATIO_SET);
        if (ratio && !allowedRatios.includes(ratio) && !RATIO_SET.has(ratio)) ratio = '';
        if (ratio && modelEntry && Array.isArray(modelEntry.ratios) && !modelEntry.ratios.includes(ratio)) ratio = '';
        if (!ratio) ratio = finalKind === 'audio' ? 'auto' : (finalKind === 'text' ? '1:1' : (allowedRatios.includes('9:16') ? '9:16' : (allowedRatios[0] || '1:1')));
        const node = {
          id: newNodeId(),
          kind: finalKind,
          title: String(raw.title || (finalKind === 'text' ? '文字' : (finalKind === 'audio' ? '音频素材' : 'AI 新建'))).slice(0, 40),
          x: spot.x,
          y: spot.y,
          w: finalKind === 'audio' ? 340 : (finalKind === 'text' ? 320 : 300),
          h: finalKind === 'audio' ? 216 : (finalKind === 'text' ? 220 : 520),
          prompt: finalKind === 'audio' ? '' : String(raw.prompt || '').slice(0, 4000),
          text: finalKind === 'text' ? String(raw.text || raw.prompt || '').slice(0, 5000) : '',
          ratio,
          params: nodeParams,
          subjectIds: finalKind === 'audio' ? [] : (Array.isArray(raw.subjectIds) ? raw.subjectIds.map(String).slice(0, 6) : []),
          status: finalKind === 'audio' && rawAsset ? 'done' : 'idle',
          statusText: '',
          assets: [],
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
        doc.nodes = Array.isArray(doc.nodes) ? doc.nodes : [];
        doc.nodes.push(node);
        createdIds.push(node.id);
        const customKey = raw.nodeKey || raw.key || raw.id;
        if (customKey) {
          createdIds.named = createdIds.named || {};
          createdIds.named[String(customKey)] = node.id;
        }
        if (rawAsset) {
          const ref = { id: rawAsset.id, kind: rawAsset.kind, w: rawAsset.w, h: rawAsset.h, duration: rawAsset.duration, name: rawAsset.name || '', poster: rawAsset.poster || '' };
          node.assets = finalKind === 'audio' && rawAsset.kind !== 'audio' ? [] : [ref];
          node.activeAssetId = node.assets.length ? rawAsset.id : '';
          if (node.assets.length) node.status = 'done';
        }
        const fromList = Array.isArray(raw.from) ? raw.from : (raw.from ? [raw.from] : []);
        for (const f of fromList) ensureEdge(resolveNodeId(f), node.id);
        if (Array.isArray(raw.subjectIds)) {
          for (const sid of raw.subjectIds.slice(0, 6)) {
            const subject = typeof store.getSubject === 'function' ? store.getSubject(sid) : null;
            if (subject) ensureEdge(subject.id, node.id);
          }
        }
        changed = true;
        results.push({ op, ok: true, id: node.id, nodeId: node.id, kind: node.kind, message: `已新建「${node.title}」` });
        continue;
      }

      if (op === 'node.set') {
        const node = findNodeInDoc(doc, resolveNodeId(raw.id || raw.nodeId));
        if (!node) throw new Error('找不到要修改的节点');
        if (raw.prompt !== undefined) node.prompt = String(raw.prompt || '').slice(0, 4000);
        if (raw.text !== undefined && node.kind === 'text') node.text = String(raw.text || '').slice(0, 5000);
        if (raw.title !== undefined) node.title = String(raw.title || '').slice(0, 40);
        node.params = pickParams(raw.params || raw, modelInfo, node.params || {});
        const nextRatio = String(raw.ratio || (raw.params && raw.params.ratio) || '').trim();
        if (nextRatio && (RATIO_SET.has(nextRatio) || (modelInfo.byId.get(node.params.model)?.ratios || []).includes(nextRatio))) node.ratio = nextRatio;
        if (Array.isArray(raw.subjectIds)) node.subjectIds = raw.subjectIds.map(String).slice(0, 6);
        node.updatedAt = Date.now();
        changed = true;
        results.push({ op, ok: true, id: node.id, nodeId: node.id, message: `已更新「${node.title || node.id}」` });
        continue;
      }

      if (op === 'edge.connect') {
        const fromNode = findNodeInDoc(doc, resolveNodeId(raw.from));
        const toNode = findNodeInDoc(doc, resolveNodeId(raw.to));
        if (!fromNode || !toNode) throw new Error('连线两端的节点没找到');
        let fNode = fromNode;
        let tNode = toNode;
        let note = '';
        let check = checkEdgeDir(fNode, tNode);
        if (!check.ok && check.canFlip && checkEdgeDir(toNode, fromNode).ok) {
          fNode = toNode;
          tNode = fromNode;
          check = checkEdgeDir(fNode, tNode);
          note = '图片生成用不上视频，已自动反过来连：图片给视频当参考';
        }
        if (!check.ok) throw new Error(check.msg || '这条连线不符合参考规则');
        if (doc.edges.some((e) => e.from === fNode.id && e.to === tNode.id)) {
          results.push({ op, ok: true, from: fNode.id, to: tNode.id, note: note || '这两个节点已经连着线了' });
          continue;
        }
        if (!ensureEdge(fNode.id, tNode.id)) throw new Error('这条线会绕成一圈参考关系，没有连上');
        changed = true;
        results.push({ op, ok: true, from: fNode.id, to: tNode.id, ...(note ? { note } : {}) });
        continue;
      }

      if (op === 'edge.disconnect') {
        if (raw.id && !raw.from && !raw.to) {
          const eid = String(raw.id);
          const beforeCount = (doc.edges || []).length;
          doc.edges = (doc.edges || []).filter((e) => e.id !== eid);
          changed = true;
          results.push({ op, ok: true, removed: beforeCount - doc.edges.length });
          continue;
        }
        const fromNode = findNodeInDoc(doc, resolveNodeId(raw.from));
        const toNode = findNodeInDoc(doc, resolveNodeId(raw.to));
        if (!fromNode || !toNode) throw new Error('连线的节点没找到');
        doc.edges = (doc.edges || []).filter((e) => !(e.from === fromNode.id && e.to === toNode.id));
        changed = true;
        results.push({ op, ok: true, from: fromNode.id, to: toNode.id });
        continue;
      }

      if (op === 'node.move') {
        const node = findNodeInDoc(doc, resolveNodeId(raw.id || raw.nodeId));
        if (!node) throw new Error('节点没找到');
        node.x = Math.round(Number(raw.x) || 0);
        node.y = Math.round(Number(raw.y) || 0);
        changed = true;
        results.push({ op, ok: true, id: node.id, nodeId: node.id });
        continue;
      }

      if (op === 'node.layout') {
        const ids = Array.isArray(raw.ids) && raw.ids.length
          ? raw.ids.map((x) => findNodeInDoc(doc, resolveNodeId(x))).filter(Boolean).map((n) => n.id)
          : (doc.nodes || []).map((n) => n.id);
        const mode = ['row', 'col', 'grid'].includes(raw.mode) ? raw.mode : 'grid';
        const startX = Number(raw.x) || 120;
        const startY = Number(raw.y) || 120;
        ids.forEach((id, idx) => {
          const n = (doc.nodes || []).find((item) => item.id === id);
          if (!n) return;
          if (mode === 'row') { n.x = startX + idx * 380; n.y = startY; }
          else if (mode === 'col') { n.x = startX; n.y = startY + idx * 560; }
          else { n.x = startX + (idx % 3) * 380; n.y = startY + Math.floor(idx / 3) * 560; }
        });
        changed = true;
        results.push({ op, ok: true, count: ids.length });
        continue;
      }

      if (op === 'node.delete') {
        const node = findNodeInDoc(doc, resolveNodeId(raw.id || raw.nodeId));
        if (!node) throw new Error('节点没找到');
        removeNode(node.id);
        changed = true;
        results.push({ op, ok: true, id: node.id, nodeId: node.id });
        continue;
      }

      if (op === 'node.duplicate') {
        const src = findNodeInDoc(doc, resolveNodeId(raw.id || raw.nodeId));
        if (!src) throw new Error('要复制的节点没找到');
        const copy = JSON.parse(JSON.stringify(src));
        copy.id = newNodeId();
        copy.title = String(src.title || '节点') + ' 副本';
        copy.x = (Number(src.x) || 0) + (Number(raw.dx) || 60);
        copy.y = (Number(src.y) || 0) + (Number(raw.dy) || 60);
        copy.status = 'idle';
        copy.statusText = '';
        copy.createdAt = Date.now();
        copy.updatedAt = Date.now();
        doc.nodes.push(copy);
        for (const e of (doc.edges || []).filter((item) => item.to === src.id)) ensureEdge(e.from, copy.id);
        createdIds.push(copy.id);
        changed = true;
        results.push({ op, ok: true, id: copy.id, nodeId: copy.id });
        continue;
      }

      if (op === 'node.asset') {
        const node = findNodeInDoc(doc, resolveNodeId(raw.id || raw.nodeId));
        if (!node) throw new Error('节点没找到');
        const asset = findAssetByPrefix(store, raw.assetId);
        if (!asset) throw new Error('素材没找到');
        const ref = { id: asset.id, kind: asset.kind, w: asset.w, h: asset.h, duration: asset.duration, name: asset.name || '', poster: asset.poster || '' };
        if (asset.kind === 'audio') {
          node.kind = 'audio';
          node.assets = [ref];
          node.activeAssetId = asset.id;
          node.ratio = 'auto';
          node.params = { model: '', ratio: 'auto' };
          node.w = 340;
          node.h = 216;
          node.status = 'done';
          node.subjectIds = [];
        } else {
          node.assets = Array.isArray(node.assets) ? node.assets : [];
          if (raw.mode === 'replace' || raw.replace === true) node.assets = [ref];
          else if (!node.assets.some((a) => a.id === asset.id)) node.assets.unshift(ref);
          node.assets = node.assets.slice(0, MAX_RESULT_ASSETS);
          if (raw.mode !== 'add') node.activeAssetId = asset.id;
        }
        node.updatedAt = Date.now();
        changed = true;
        results.push({ op, ok: true, id: node.id, nodeId: node.id, kind: node.kind });
        continue;
      }

      if (op === 'node.tool') {
        const node = findNodeInDoc(doc, resolveNodeId(raw.id || raw.nodeId || raw.sourceNodeId));
        const plan = await buildToolPlan({
          store,
          doc,
          sourceNode: node,
          tool: raw.tool,
          prompt: raw.prompt,
          params: raw.params,
          sourceAssetId: raw.assetId || raw.sourceAssetId,
        });
        // AI 工具默认只出预检；同时满足用户确认与外部允许运行才真正走统一任务入口。
        if (!(allowRun === true && raw.confirmed === true)) {
          results.push({
            op,
            ok: false,
            skipped: true,
            needConfirm: true,
            preview: plan.preview,
            nodeId: node ? node.id : String(raw.id || ''),
            error: '这次工具只做了预检，还没经过确认，没有提交',
          });
          continue;
        }
        if (!tasks) throw new Error('任务通道还没准备好，刷新后再试');
        const committed = await commitNodeTool({ store, tasks, plan, doc, logger });
        changed = true;
        results.push({
          op,
          ok: true,
          nodeId: committed.resultNodeId,
          resultNodeId: committed.resultNodeId,
          sourceNodeId: committed.sourceNodeId,
          taskId: committed.task.id,
          tool: plan.tool,
          message: `已在右侧新建「${plan.resultTitle}」并开始处理，原素材没动`,
        });
        continue;
      }

      if (op === 'node.run') {
        const node = findNodeInDoc(doc, resolveNodeId(raw.id || raw.nodeId));
        if (!node) throw new Error('要运行的节点没找到');
        if (node.kind !== 'image' && node.kind !== 'video') throw new Error('只有图片或视频节点能生成');
        if (!allowRun) {
          results.push({ op, ok: false, skipped: true, id: node.id, nodeId: node.id, error: '这次没有开自动生成（要用户确认后才能跑）' });
          continue;
        }
        if (['queued', 'running'].includes(node.status)) throw new Error('这个节点已经在生成了');
        if (raw.prompt !== undefined) node.prompt = String(raw.prompt || '').slice(0, 4000);
        if (!node.prompt.trim()) throw new Error('提示词为空，先填提示词再生成');
        const modelPatch = {};
        if (raw.model !== undefined) modelPatch.model = raw.model;
        node.params = pickParams(modelPatch, modelInfo, node.params || {});
        const modelId = node.params.model || (node.kind === 'video' ? DEFAULT_VIDEO_MODEL : DEFAULT_IMAGE_MODEL);
        const isExternal = Boolean(modelInfo.byId.get(modelId) && modelInfo.byId.get(modelId).external);
        const refs = collectRefs(doc, store, node);
        const task = tasks.create({
          engine: isExternal ? 'provider' : 'native',
          kind: node.kind,
          canvasId: doc.id,
          nodeId: node.id,
          prompt: node.prompt.trim(),
          ratio: node.ratio || '9:16',
          quality: node.params.quality || '',
          model: modelId,
          count: node.kind === 'image' ? (node.params.count || 1) : 1,
          duration: node.params.duration || 10,
          refAssetIds: refs,
          subjectIds: node.subjectIds || [],
          paramsSnapshot: { ...node.params, model: modelId, refAssetIds: refs, subjectIds: node.subjectIds || [] },
          confirmed: !isExternal,
        });
        node.status = 'idle';
        node.statusText = '排队准备中…';
        node.updatedAt = Date.now();
        changed = true;
        results.push({ op, ok: true, id: node.id, nodeId: node.id, taskId: task.id, message: `已开始生成「${node.title || node.id}」` });
        continue;
      }

      if (op === 'op.media') {
        // 本地 ffmpeg 处理不花点数、原素材不动，不占用生成扣费的 allowRun 闸门
        const node = findNodeInDoc(doc, resolveNodeId(raw.id || raw.nodeId));
        if (!node) throw new Error('节点没找到');
        const mediaAction = String(raw.action || raw.mediaOp || raw.tool || '').trim();
        const params = Object.assign({}, raw.params && typeof raw.params === 'object' ? raw.params : {});
        if (raw.args && typeof raw.args === 'object') Object.assign(params, raw.args);
        for (const k of ['start', 'end', 'time', 'ratio']) {
          if (raw[k] !== undefined && params[k] === undefined) params[k] = raw[k];
        }
        const assetId = String(raw.assetId || (raw.args && raw.args.assetId) || '').trim();
        const out = await runMediaOpForNode({ store, node, assetId, op: mediaAction, params });
        const createdNode = attachDerivedAsset(doc, node, out.asset, out.summary);
        changed = true;
        results.push({ op: rawOp, ok: true, id: createdNode.id, nodeId: createdNode.id, fromNodeId: node.id, assetId: out.asset.id });
        continue;
      }

      results.push({ op: op || 'unknown', ok: false, error: `不认识的画布操作「${op}」` });
    } catch (err) {
      const rawMsg = String((err && err.message) || err || '');
      logRawError(logger, err, { tool: 'ai_ops' });
      results.push({ op, ok: false, error: err instanceof NodeToolError ? err.userMessage : cleanUserText(rawMsg) });
    }
  }

  if (changed) await save();
  return results;
}

// ── 原生节点工具：契约对照表 ─────────────────────────────────
// 契约字段来源：_specs/NATIVE_API_SPEC.md 第 5.2~5.4 节、_specs/DESIGN_CONTRACT.md 第 4.4 节。
// 每个工具的 operation / image_param / video_param 键名在这里登记，提交时由 DoubaoNativeBridge 组装原生指令。

const TOOL_WHITELIST = Object.freeze([
  'upscale_image',
  'cutout',
  'outpaint',
  'erase',
  'layer_split',
  'edit_image',
  'fast_edit',
  'video_upscale',
  'video_desub',
]);

const EXTRA_SPEC_META = {
  upscale_image: {
    sourceKind: 'image', resultTitle: '变清晰', multiResult: false, needsPrompt: false,
    summaryText: '把图片变清晰，放在右侧新卡片里，原图不动。',
    contract: {
      triggerScene: 'infinite_canvas_image_generator', bidingType: 1,
      operationKeys: ['canvas_type', 'generate_type', 'origin_image'],
      toolExtraKeys: [],
    },
  },
  cutout: {
    sourceKind: 'image', resultTitle: '抠图', multiResult: false, needsPrompt: false,
    summaryText: '去掉图片背景留下主体，放在右侧新卡片里，原图不动。',
    contract: {
      triggerScene: 'infinite_canvas_image_generator', bidingType: 1,
      operationKeys: ['canvas_type', 'generate_type', 'origin_image'],
      toolExtraKeys: [],
    },
  },
  outpaint: {
    sourceKind: 'image', resultTitle: '扩图', multiResult: false, needsPrompt: false,
    summaryText: '按上下左右扩出的像素向外补画面，放在右侧新卡片里，原图不动。',
    contract: {
      triggerScene: 'infinite_canvas_image_generator', bidingType: 1,
      operationKeys: ['canvas_type', 'generate_type', 'origin_image', 'image_param'],
      imageParamKeys: ['expand_top', 'expand_right', 'expand_bottom', 'expand_left', 'target_width', 'target_height'],
      toolExtraKeys: [],
    },
  },
  erase: {
    sourceKind: 'image', resultTitle: '消除结果', multiResult: false, needsPrompt: false,
    summaryText: '抹掉涂白区域并补好背景，放在右侧新卡片里，原图不动。',
    contract: {
      triggerScene: 'infinite_canvas_image_generator', bidingType: 1,
      operationKeys: ['canvas_type', 'generate_type', 'origin_image', 'image_param'],
      imageParamKeys: ['mask'], maskKeys: ['uri', 'width', 'height'],
      maskRule: '与原图同尺寸 PNG，黑色保留、白色消除',
      toolExtraKeys: [],
    },
  },
  layer_split: {
    sourceKind: 'image', resultTitle: '拆图层', multiResult: true, needsPrompt: false,
    summaryText: '把图片拆成多个图层，全部放进右侧结果卡的版本列表里，原图不动。',
    contract: {
      triggerScene: 'infinite_canvas_image_generator', bidingType: 1,
      operationKeys: ['canvas_type', 'generate_type', 'origin_image'],
      toolExtraKeys: [],
      outputCollection: 'result_node_assets',
    },
  },
  edit_image: {
    sourceKind: 'image', resultTitle: '改图', multiResult: false, needsPrompt: true,
    summaryText: '按你写的指令修改这张图片，放在右侧新卡片里，原图不动。',
    contract: {
      triggerScene: 'infinite_canvas_image_generator', bidingType: 1,
      operationKeys: ['canvas_type', 'generate_type', 'prompt', 'display_prompt', 'origin_image'],
      optionalKeys: ['ref_images'],
      toolExtraKeys: [],
    },
  },
  fast_edit: {
    sourceKind: 'image', resultTitle: '快速改图', multiResult: false, needsPrompt: true,
    summaryText: '用快速通道按指令修改图片，放在右侧新卡片里，原图不动。',
    contract: {
      triggerScene: 'infinite_canvas_image_generator', bidingType: 1,
      operationKeys: ['canvas_type', 'generate_type', 'prompt', 'display_prompt', 'origin_image'],
      optionalKeys: ['ref_images'],
      toolExtraKeys: [],
    },
  },
  video_upscale: {
    sourceKind: 'video', resultTitle: '视频变清晰', multiResult: false, needsPrompt: false,
    summaryText: '把视频提升到所选清晰度，放在右侧新卡片里，原视频不动。',
    contract: {
      triggerScene: 'infinite_canvas_video_post_process', bidingType: 2,
      operationKeys: ['canvas_type', 'generate_type', 'attachments', 'video_param'],
      attachmentKeys: ['attachment_type', 'video'],
      videoParamKeys: ['duration', 'ratio', 'target_resolution'],
      videoParamValues: { duration: 0, ratio: '' },
      qualityValues: ['1080p', '4k'],
      toolExtraKeys: ['source_item_ids', 'source_item_version', 'vid'],
    },
  },
  video_desub: {
    sourceKind: 'video', resultTitle: '去字幕', multiResult: false, needsPrompt: false,
    summaryText: '去掉视频画面里的字幕文字，放在右侧新卡片里，原视频不动。',
    contract: {
      triggerScene: 'infinite_canvas_video_post_process', bidingType: 2,
      operationKeys: ['canvas_type', 'generate_type', 'attachments'],
      attachmentKeys: ['attachment_type', 'video'],
      forbiddenOperationKeys: ['video_param'],
      forbiddenParams: ['target_resolution'],
      toolExtraKeys: ['source_item_ids', 'source_item_version', 'vid'],
    },
  },
};

const NODE_TOOL_SPECS = Object.freeze(Object.fromEntries(TOOL_WHITELIST.map((id) => {
  const base = TOOL_DEFS[id] || { label: id, kind: EXTRA_SPEC_META[id].sourceKind, canvasType: 0 };
  const extra = EXTRA_SPEC_META[id];
  return [id, Object.freeze({
    tool: id,
    label: base.label,
    kind: base.kind, // 产物类型：图片工具出图片，视频工具出视频
    canvasType: base.canvasType,
    triggerScene: id === 'video_upscale' || id === 'video_desub' ? 'infinite_canvas_video_post_process' : 'infinite_canvas_image_generator',
    modelLabel: '豆包画布工具',
    defaultModelId: extra.sourceKind === 'video' ? DEFAULT_VIDEO_MODEL : DEFAULT_IMAGE_MODEL,
    ...extra,
  })];
})));

const TOOL_LABELS = Object.freeze(Object.fromEntries(TOOL_WHITELIST.map((id) => [id, NODE_TOOL_SPECS[id].label])));

class NodeToolError extends Error {
  constructor(message, opts = {}) {
    super(message);
    this.name = 'NodeToolError';
    this.status = Number(opts.status) || 400;
    this.code = opts.code || 'TOOL_PARAM_INVALID';
    this.userMessage = cleanUserText(opts.userMessage || message) || '参数不对，请检查后再试';
    if (opts.cause) this.rawMessage = String(opts.cause.stack || opts.cause.message || opts.cause);
  }
}

function fail(message, code, status = 400) {
  throw new NodeToolError(message, { code, status });
}

function toPublicErrorPayload(err, logger, context = {}) {
  logRawError(logger, err, context);
  if (err instanceof NodeToolError) {
    return { status: err.status || 400, body: { ok: false, needConfirm: false, code: err.code, error: err.userMessage, submitted: 0 } };
  }
  const raw = String((err && (err.rawMessage || err.message)) || err || '');
  const friendly = err && err.code === 'NEED_CONFIRM'
    ? '这个工具还没确认，先确认后再提交'
    : (err && err.code === 'NATIVE_OFFLINE' ? '豆包没打开，先打开豆包工作再点确认' : humanizeError(err));
  return {
    status: Number(err && err.status) || (err && err.code === 'NATIVE_OFFLINE' ? 502 : 500),
    body: { ok: false, needConfirm: false, code: (err && err.code) || 'TOOL_RUN_FAILED', error: cleanUserText(friendly) || '处理没成功，请稍后再试', submitted: 0 },
  };
}

/** 给 HTTP 路由用的错误转换：把原始错误写进执行记录，返回适合 json() 的 { status, body }。 */
function nodeToolErrorPayload(err, logger = console, context = {}) {
  return toPublicErrorPayload(err, logger, context);
}

function assetKindOf(asset) {
  if (!asset) return '';
  if (asset.kind) return String(asset.kind);
  const mime = String(asset.mime || '');
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith('image/')) return 'image';
  return '';
}

function isAudioAsset(asset) {
  return assetKindOf(asset) === 'audio' || String(asset && asset.mime || '').startsWith('audio/');
}

// ── PNG 读取与蒙版像素检查（纯本地计算，不碰网络） ─────────────

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td), 0);
  return Buffer.concat([len, td, crc]);
}

/** 解码 8 位非隔行 PNG 为 RGBA，便于检查蒙版是否真的涂了内容。解不了返回 null。 */
function decodePng(buffer) {
  try {
    if (!Buffer.isBuffer(buffer) || buffer.length < 33 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
    let offset = 8;
    let width = 0;
    let height = 0;
    let bitDepth = 0;
    let colorType = -1;
    let interlace = 1;
    let palette = null;
    let trns = null;
    const idats = [];
    while (offset + 8 <= buffer.length) {
      const len = buffer.readUInt32BE(offset);
      const type = buffer.toString('ascii', offset + 4, offset + 8);
      const ds = offset + 8;
      const de = ds + len;
      if (de + 4 > buffer.length || len > 64 * 1024 * 1024) return null;
      if (type === 'IHDR') {
        width = buffer.readUInt32BE(ds);
        height = buffer.readUInt32BE(ds + 4);
        bitDepth = buffer[ds + 8];
        colorType = buffer[ds + 9];
        interlace = buffer[ds + 12];
      } else if (type === 'PLTE') {
        palette = [];
        for (let i = 0; i + 2 < len; i += 3) palette.push([buffer[ds + i], buffer[ds + i + 1], buffer[ds + i + 2]]);
      } else if (type === 'tRNS') {
        trns = Buffer.from(buffer.subarray(ds, de));
      } else if (type === 'IDAT') {
        idats.push(buffer.subarray(ds, de));
      } else if (type === 'IEND') {
        break;
      }
      offset = de + 4;
    }
    const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
    if (!channels || bitDepth !== 8 || interlace !== 0 || !idats.length) return null;
    if (!width || !height || width * height > 80 * 1024 * 1024) return null;
    if (colorType === 3 && !palette) return null;
    const stride = width * channels;
    const raw = zlib.inflateSync(Buffer.concat(idats), { maxOutputLength: (stride + 1) * height + 1024 });
    if (raw.length < (stride + 1) * height) return null;
    const px = Buffer.alloc(stride * height);
    for (let y = 0; y < height; y += 1) {
      const inRow = y * (stride + 1);
      const filter = raw[inRow];
      if (filter < 0 || filter > 4) return null;
      const outRow = y * stride;
      const prevRow = (y - 1) * stride;
      for (let x = 0; x < stride; x += 1) {
        const cur = raw[inRow + 1 + x];
        const a = x >= channels ? px[outRow + x - channels] : 0;
        const b = y > 0 ? px[prevRow + x] : 0;
        const c = x >= channels && y > 0 ? px[prevRow + x - channels] : 0;
        let val = cur;
        if (filter === 1) val = cur + a;
        else if (filter === 2) val = cur + b;
        else if (filter === 3) val = cur + ((a + b) >> 1);
        else if (filter === 4) {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          const pr = pa <= pb && pa <= pc ? a : (pb <= pc ? b : c);
          val = cur + pr;
        }
        px[outRow + x] = val & 0xff;
      }
    }
    const rgba = Buffer.alloc(width * height * 4);
    for (let i = 0; i < width * height; i += 1) {
      const s = i * channels;
      const d = i * 4;
      if (colorType === 0) {
        const g = px[s]; rgba[d] = g; rgba[d + 1] = g; rgba[d + 2] = g; rgba[d + 3] = 255;
      } else if (colorType === 2) {
        rgba[d] = px[s]; rgba[d + 1] = px[s + 1]; rgba[d + 2] = px[s + 2]; rgba[d + 3] = 255;
      } else if (colorType === 4) {
        const g = px[s]; rgba[d] = g; rgba[d + 1] = g; rgba[d + 2] = g; rgba[d + 3] = px[s + 1];
      } else if (colorType === 6) {
        rgba[d] = px[s]; rgba[d + 1] = px[s + 1]; rgba[d + 2] = px[s + 2]; rgba[d + 3] = px[s + 3];
      } else {
        const idx = px[s];
        const c = palette[idx] || [0, 0, 0];
        rgba[d] = c[0]; rgba[d + 1] = c[1]; rgba[d + 2] = c[2];
        rgba[d + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    }
    return { width, height, data: rgba };
  } catch {
    return null;
  }
}

/** 统计蒙版里涂白的像素（不透明且亮度非黑），并计算等比缩放后的二值蒙版。 */
function analyzeMaskPixels(rgba, countLimit = Infinity) {
  const total = rgba.length / 4;
  let painted = 0;
  for (let i = 0; i < rgba.length && painted < countLimit; i += 4) {
    const a = rgba[i + 3];
    if (a < 16) continue;
    if (rgba[i] > 24 || rgba[i + 1] > 24 || rgba[i + 2] > 24) painted += 1;
  }
  return { paintedPixels: painted, totalPixels: total, paintedRatio: total ? painted / total : 0 };
}

/** 把黑白/透明底白笔刷的蒙版统一缩放为 srcW×srcH 的不透明黑白 PNG（黑=保留，白=消除）。 */
function renderResizedMaskPng(decoded, targetW, targetH) {
  const srcW = decoded.width;
  const srcH = decoded.height;
  const lum = new Float32Array(srcW * srcH);
  for (let i = 0; i < srcW * srcH; i += 1) {
    const s = i * 4;
    lum[i] = decoded.data[s + 3] < 16 ? 0 : Math.max(decoded.data[s], decoded.data[s + 1], decoded.data[s + 2]);
  }
  const rgb = Buffer.alloc(targetW * targetH * 3);
  for (let y = 0; y < targetH; y += 1) {
    const sy = ((y + 0.5) * srcH / targetH) - 0.5;
    const y0 = clamp(Math.floor(sy), 0, srcH - 1);
    const y1 = Math.min(y0 + 1, srcH - 1);
    const fy = clamp(sy - y0, 0, 1);
    for (let x = 0; x < targetW; x += 1) {
      const sx = ((x + 0.5) * srcW / targetW) - 0.5;
      const x0 = clamp(Math.floor(sx), 0, srcW - 1);
      const x1 = Math.min(x0 + 1, srcW - 1);
      const fx = clamp(sx - x0, 0, 1);
      const v = lum[y0 * srcW + x0] * (1 - fx) * (1 - fy)
        + lum[y0 * srcW + x1] * fx * (1 - fy)
        + lum[y1 * srcW + x0] * (1 - fx) * fy
        + lum[y1 * srcW + x1] * fx * fy;
      const val = v >= 96 ? 255 : 0;
      const d = (y * targetW + x) * 3;
      rgb[d] = val; rgb[d + 1] = val; rgb[d + 2] = val;
    }
  }
  return encodePngRgb(targetW, targetH, rgb);
}

function encodePngRgb(width, height, rgb) {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (width * 3 + 1);
    raw[rowStart] = 0;
    rgb.copy(raw, rowStart + 1, y * width * 3, (y + 1) * width * 3);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** 读 PNG / JPEG 头拿图片像素尺寸，不需要外部解码库。 */
function probeImageSizeFromFile(file) {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const head = Buffer.alloc(64 * 1024);
      const n = fs.readSync(fd, head, 0, head.length, 0);
      const buf = head.subarray(0, n);
      if (buf.length >= 24 && buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
        return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
      }
      if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
        let i = 2;
        while (i + 9 < buf.length) {
          if (buf[i] !== 0xff) { i += 1; continue; }
          const marker = buf[i + 1];
          const len = buf.readUInt16BE(i + 2);
          if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
            return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
          }
          if (len < 2) break;
          i += 2 + len;
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { w: 0, h: 0 };
  }
  return { w: 0, h: 0 };
}

function isRealStore(store) {
  return Boolean(store && store.mediaDir && store.media && store.media.assets);
}

/** 读素材文件信息：真实素材库磁盘文件缺失视为缺素材；纯内存模拟对象按台账字段校验。 */
function inspectAssetFile(store, asset, label) {
  const out = { file: '', exists: null, size: 0, w: Number(asset && asset.w) || 0, h: Number(asset && asset.h) || 0 };
  if (!store || typeof store.assetPath !== 'function') return out;
  let file = '';
  try { file = store.assetPath(asset) || ''; } catch { file = ''; }
  if (!file) return out;
  out.file = file;
  out.exists = fs.existsSync(file);
  if (!out.exists) {
    if (isRealStore(store)) fail(`${label}的本地文件不在了，重新上传这份素材后再试`, 'ASSET_FILE_MISSING', 400);
    return out;
  }
  const stat = fs.statSync(file);
  out.size = stat.size;
  if (stat.size <= 0) fail(`${label}的文件是空的，重新上传或生成后再试`, 'ASSET_EMPTY_FILE', 400);
  if ((out.w <= 0 || out.h <= 0) && assetKindOf(asset) === 'image') {
    const probed = probeImageSizeFromFile(file);
    if (probed.w > 0) out.w = probed.w;
    if (probed.h > 0) out.h = probed.h;
  }
  return out;
}

function readFileIfExists(file) {
  try { return file && fs.existsSync(file) ? fs.readFileSync(file) : null; } catch { return null; }
}

// ── 参数整理（纯函数部分） ──────────────────────────────────

function readIntegerField(obj, keys, label) {
  for (const k of keys) {
    if (!Object.prototype.hasOwnProperty.call(obj, k)) continue;
    const v = obj[k];
    if (v === undefined || v === null || v === '') continue;
    if ((typeof v !== 'number' && typeof v !== 'string') || String(v).trim() === '' || !Number.isFinite(Number(v)) || !Number.isInteger(Number(v))) {
      fail(`扩图的${label}要填整数像素，现在填的不是整数`, 'OUTPAINT_GEOMETRY_INVALID', 400);
    }
    return Math.round(Number(v));
  }
  return null;
}

function readOutpaintGeometry(rawParams, srcW, srcH) {
  const w0 = Math.round(Number(srcW) || 0);
  const h0 = Math.round(Number(srcH) || 0);
  if (w0 <= 0 || h0 <= 0) fail('没读到这张图的尺寸，重新上传这张图再扩图', 'SOURCE_SIZE_UNKNOWN', 400);

  const keysOf = (snake, camel) => [snake, camel];
  const topRaw = readIntegerField(rawParams, keysOf('expand_top', 'expandTop'), '上方扩出');
  const rightRaw = readIntegerField(rawParams, keysOf('expand_right', 'expandRight'), '右方扩出');
  const bottomRaw = readIntegerField(rawParams, keysOf('expand_bottom', 'expandBottom'), '下方扩出');
  const leftRaw = readIntegerField(rawParams, keysOf('expand_left', 'expandLeft'), '左方扩出');
  const targetWRaw = readIntegerField(rawParams, keysOf('target_width', 'targetWidth'), '目标宽度');
  const targetHRaw = readIntegerField(rawParams, keysOf('target_height', 'targetHeight'), '目标高度');

  const hasExpand = [topRaw, rightRaw, bottomRaw, leftRaw].some((v) => v !== null);
  const hasTarget = targetWRaw !== null || targetHRaw !== null;
  let top = topRaw || 0;
  let right = rightRaw || 0;
  let bottom = bottomRaw || 0;
  let left = leftRaw || 0;
  let targetW = 0;
  let targetH = 0;

  if (hasExpand) {
    if (top < 0 || right < 0 || bottom < 0 || left < 0) {
      fail('扩出的像素不能是负数，检查上下左右四个方向的数值', 'OUTPAINT_GEOMETRY_NEGATIVE', 400);
    }
    targetW = w0 + left + right;
    targetH = h0 + top + bottom;
    if (targetWRaw !== null && targetWRaw !== targetW) {
      fail(`扩图宽度对不上：原图宽 ${w0} 像素，左右共扩出 ${left + right} 像素，扩完应是 ${targetW} 像素（现在填的是 ${targetWRaw}），请调整扩出数值`, 'OUTPAINT_TARGET_MISMATCH', 400);
    }
    if (targetHRaw !== null && targetHRaw !== targetH) {
      fail(`扩图高度对不上：原图高 ${h0} 像素，上下共扩出 ${top + bottom} 像素，扩完应是 ${targetH} 像素（现在填的是 ${targetHRaw}），请调整扩出数值`, 'OUTPAINT_TARGET_MISMATCH', 400);
    }
  } else if (hasTarget) {
    targetW = targetWRaw !== null ? targetWRaw : w0;
    targetH = targetHRaw !== null ? targetHRaw : h0;
    if (targetW <= 0 || targetH <= 0 || targetW < w0 || targetH < h0) {
      fail(`扩图尺寸不能比原图小（原图是 ${w0}×${h0} 像素），请填不小于原图的宽高`, 'OUTPAINT_GEOMETRY_TOO_SMALL', 400);
    }
    const dw = targetW - w0;
    const dh = targetH - h0;
    left = Math.floor(dw / 2);
    right = dw - left;
    top = Math.floor(dh / 2);
    bottom = dh - top;
  } else {
    fail('还没设置要往外扩多少像素，填一下上下左右扩出数值或选个比例', 'OUTPAINT_GEOMETRY_MISSING', 400);
  }

  if (top + right + bottom + left <= 0) {
    fail('四个方向的扩出像素都是 0，等于没扩；至少一个方向填大于 0 的数', 'OUTPAINT_EMPTY_GEOMETRY', 400);
  }
  if (Math.max(top, right, bottom, left) > 8192 || targetW > 16384 || targetH > 16384 || targetW * targetH > 64 * 1024 * 1024) {
    fail('这次扩完的画面太大了：单方向最多扩 8192 像素，可以分两次扩', 'OUTPAINT_GEOMETRY_TOO_LARGE', 400);
  }

  return {
    expand_top: top,
    expand_right: right,
    expand_bottom: bottom,
    expand_left: left,
    target_width: targetW,
    target_height: targetH,
  };
}

function normalizeVideoQuality(rawQuality) {
  const q = String(rawQuality == null ? '' : rawQuality).trim().toLowerCase();
  if (!q) return '1080p';
  if (q === '1080p' || q === '4k') return q;
  fail('视频变清晰只能选 1080P 或 4K，选一个清晰度再确认', 'VIDEO_QUALITY_INVALID', 400);
}

function normalizeEditPrompt(rawPrompt) {
  const prompt = String(rawPrompt == null ? '' : rawPrompt).trim();
  if (!prompt) fail('先写一句想怎么改这张图，再点确认', 'EDIT_PROMPT_EMPTY', 400);
  if (prompt.length > 8000) fail('改图要求太长了，精简到 8000 字以内再试', 'EDIT_PROMPT_TOO_LONG', 400);
  return prompt;
}

/**
 * 纯参数整理：把前端传来的 params 规整成 DoubaoNativeBridge.submit 认识的 toolParams 键名。
 * context 提供 sourceWidth/sourceHeight、sourceAssetId、prompt、quality 等上下文；不碰 store、不发任务。
 */
function normalizeToolParams(tool, rawParams = {}, context = {}) {
  const spec = NODE_TOOL_SPECS[String(tool || '')];
  if (!spec) fail('这个工具暂时不能用，换一个工具再试', 'TOOL_NOT_SUPPORTED', 400);
  const p = isPlainObject(rawParams) ? rawParams : {};

  switch (spec.tool) {
    case 'outpaint':
      return readOutpaintGeometry(p, context.sourceWidth, context.sourceHeight);
    case 'erase': {
      const maskAssetId = firstNonEmpty(p.maskAssetId, p.maskId, context.maskAssetId);
      if (!maskAssetId) fail('还没涂要消除的地方，先在图上涂抹后再使用消除', 'MASK_MISSING', 400);
      if (context.sourceAssetId && maskAssetId === context.sourceAssetId) {
        fail('消除蒙版不能直接用原图本身，请在图上涂出要去的区域', 'MASK_INVALID', 400);
      }
      return { maskAssetId };
    }
    case 'edit_image':
    case 'fast_edit': {
      const prompt = normalizeEditPrompt(context.prompt !== undefined ? context.prompt : p.prompt);
      const out = { prompt };
      if (Array.isArray(p.refAssetIds)) {
        const extra = [];
        for (const id of p.refAssetIds) {
          const s = String(id || '').trim();
          if (s && s !== context.sourceAssetId && !extra.includes(s)) extra.push(s);
        }
        if (extra.length) out.refAssetIds = extra.slice(0, 29);
      }
      return out;
    }
    case 'video_upscale':
      return { quality: normalizeVideoQuality(p.quality !== undefined ? p.quality : context.quality) };
    default:
      return {};
  }
}

function gcd(a, b) {
  let x = Math.abs(Math.round(a));
  let y = Math.abs(Math.round(b));
  while (y) { const t = y; y = x % y; x = t; }
  return x || 1;
}

function ratioFromSize(w, h, fallback = '1:1') {
  const W = Math.round(Number(w) || 0);
  const H = Math.round(Number(h) || 0);
  if (W > 0 && H > 0) {
    const g = gcd(W, H);
    const r = `${W / g}:${H / g}`;
    if (r.length <= 12) return r;
  }
  return String(fallback || '1:1').slice(0, 12);
}

function heightForRatio(w, ratio, fallback = 400) {
  const m = String(ratio || '').match(/^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/);
  if (!m) return fallback;
  const rw = Number(m[1]);
  const rh = Number(m[2]);
  if (!(rw > 0 && rh > 0)) return fallback;
  return clamp(Math.round((Number(w) || 300) * rh / rw), 160, 1200);
}

function normalizeSourceItemVersion(raw) {
  if (raw === undefined || raw === null || raw === '') return '1';
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) fail('素材版本号不对，刷新一下画布再试', 'SOURCE_VERSION_INVALID', 400);
  return String(n);
}

function resolveSourceAsset(store, sourceNode, explicitAssetId) {
  if (!sourceNode) fail('选中的卡片已经不在画布上了，刷新后再试', 'NODE_NOT_FOUND', 404);
  const assets = Array.isArray(sourceNode.assets) ? sourceNode.assets : [];
  const wantedId = String(explicitAssetId || sourceNode.activeAssetId || '').trim();
  if (!wantedId) {
    if (!assets.length) fail('这张卡片还没有素材，先生成或上传素材再用这个工具', 'SOURCE_ASSET_MISSING', 400);
    const first = assets[0];
    const found = findAssetByPrefix(store, first && first.id);
    if (!found) fail('这张卡片里的素材找不到了，重新上传素材后再试', 'SOURCE_ASSET_MISSING', 400);
    return found;
  }
  const found = findAssetByPrefix(store, wantedId);
  if (!found) {
    const inNode = assets.find((a) => a && (a.id === wantedId || String(a.id || '').startsWith(wantedId)));
    const fallback = inNode ? findAssetByPrefix(store, inNode.id) : null;
    if (!fallback) fail('要处理的这份素材找不到了，重新选一张素材再试', 'SOURCE_ASSET_MISSING', 404);
    return fallback;
  }
  return found;
}

function typeMismatchMessage(spec, sourceNode, asset) {
  const got = assetKindOf(asset);
  const gotText = got === 'video' ? '视频' : (got === 'audio' ? '音频' : '图片');
  const wantText = spec.sourceKind === 'video' ? '视频' : '图片';
  const hasWantedVersion = (sourceNode && Array.isArray(sourceNode.assets) ? sourceNode.assets : [])
    .some((a) => assetKindOf(a) === spec.sourceKind);
  if (hasWantedVersion && got !== spec.sourceKind) {
    return `「${spec.label}」只能处理${wantText}，当前选中的是${gotText}版本，先切到${wantText}版本再用这个工具`;
  }
  return `「${spec.label}」只能处理${wantText}，这张是${gotText}，换一张${wantText}卡再试`;
}

async function buildToolPlan(opts = {}) {
  const { store, doc, sourceNode } = opts;
  const params = isPlainObject(opts.params) ? opts.params : {};
  const tool = firstNonEmpty(opts.tool, params.tool);
  const spec = NODE_TOOL_SPECS[tool];
  if (!spec || !TOOL_WHITELIST.includes(tool)) {
    fail('这个工具暂时不能用，支持的八个工具是变清晰、抠图、扩图、消除、拆图层、指令改图、视频去字幕、视频变清晰', 'TOOL_NOT_SUPPORTED', 400);
  }
  if (!store || typeof store.getAsset !== 'function') {
    fail('画布数据还没准备好，刷新后再试', 'STORE_UNAVAILABLE', 500);
  }
  const sourceAsset = resolveSourceAsset(store, sourceNode, firstNonEmpty(params.assetId, params.sourceAssetId, opts.sourceAssetId));
  if (assetKindOf(sourceAsset) !== spec.sourceKind) {
    fail(typeMismatchMessage(spec, sourceNode, sourceAsset), 'SOURCE_TYPE_MISMATCH', 400);
  }
  const sourceInfo = inspectAssetFile(store, sourceAsset, '源素材');
  const srcW = sourceInfo.w || Number(sourceAsset.w) || 0;
  const srcH = sourceInfo.h || Number(sourceAsset.h) || 0;

  const rawPrompt = firstNonEmpty(
    opts.prompt,
    params.prompt && spec.needsPrompt ? params.prompt : '',
  );
  const qualityInput = params.quality !== undefined ? params.quality : opts.quality;
  const toolParams = { ...normalizeToolParams(tool, params, {
    sourceWidth: srcW,
    sourceHeight: srcH,
    sourceAssetId: sourceAsset.id,
    prompt: rawPrompt,
    quality: qualityInput,
    maskAssetId: firstNonEmpty(params.maskAssetId, opts.maskAssetId),
  }) };

  const warnings = [];
  let finalPrompt = '';
  let quality = '';
  let duration = spec.kind === 'video' ? clamp(Math.round(Number(sourceAsset.duration) || 10), 1, 3600) : 0;
  let ratio = ratioFromSize(srcW, srcH, sourceNode.ratio || '1:1');
  let refAssetIds = [sourceAsset.id];
  let sourceItemId = firstNonEmpty(params.sourceItemId, opts.sourceItemId, sourceNode.builtinItemId).slice(0, 80);
  const rawVersion = params.sourceItemVersion !== undefined
    ? params.sourceItemVersion
    : (opts.sourceItemVersion !== undefined ? opts.sourceItemVersion : 1);
  let sourceItemVersion = normalizeSourceItemVersion(rawVersion);
  let maskDecoded = null;
  let maskResize = null;
  let maskPrompt = '';
  let publicToolParams = { ...toolParams };

  if (tool === 'outpaint') {
    ratio = ratioFromSize(toolParams.target_width, toolParams.target_height, '1:1');
    publicToolParams = { ...toolParams };
  } else if (tool === 'erase') {
    const maskAsset = findAssetByPrefix(store, toolParams.maskAssetId);
    if (!maskAsset) fail('涂抹蒙版找不到了，重新涂一下要消除的区域再确认', 'MASK_NOT_FOUND', 400);
    if (assetKindOf(maskAsset) !== 'image' || isAudioAsset(maskAsset)) {
      fail('消除蒙版必须是一张图片，请重新在图片上涂抹', 'MASK_TYPE_MISMATCH', 400);
    }
    if (maskAsset.id === sourceAsset.id) {
      fail('消除蒙版不能直接用原图本身，请在图上涂出要去的区域', 'MASK_INVALID', 400);
    }
    const maskInfo = inspectAssetFile(store, maskAsset, '涂抹蒙版');
    let mw = maskInfo.w || Number(maskAsset.w) || 0;
    let mh = maskInfo.h || Number(maskAsset.h) || 0;
    let paintedRatio = null;
    if (maskInfo.exists === true) {
      const buf = readFileIfExists(maskInfo.file);
      if (!buf || !buf.length) fail('蒙版图片是空的，重新涂抹后再确认', 'MASK_EMPTY', 400);
      maskDecoded = decodePng(buf);
      if (!maskDecoded) {
        fail('蒙版图片读不出来或不是标准 PNG，请在消除弹窗里重新涂一次', 'MASK_FORMAT_INVALID', 400);
      }
      mw = maskDecoded.width;
      mh = maskDecoded.height;
      const stats = analyzeMaskPixels(maskDecoded.data);
      paintedRatio = stats.paintedRatio;
      if (stats.paintedPixels === 0) {
        fail('蒙版还是空的，没有涂到任何区域；先在图上涂白要去掉的东西再确认', 'MASK_EMPTY', 400);
      }
    } else if (Number(maskAsset.w) === 0 || (maskAsset.bytes !== undefined && Number(maskAsset.bytes) <= 0)) {
      fail('蒙版图片是空的，重新涂抹后再确认', 'MASK_EMPTY', 400);
    }

    if (srcW > 0 && srcH > 0 && mw > 0 && mh > 0 && (mw !== srcW || mh !== srcH)) {
      maskResize = { fromWidth: mw, fromHeight: mh, toWidth: srcW, toHeight: srcH };
      warnings.push(`涂抹蒙版尺寸（${mw}×${mh}）和原图（${srcW}×${srcH}）不一致，提交时会自动对齐到原图尺寸。`);
    }
    maskPrompt = firstNonEmpty(params.maskPrompt, params.erasePrompt);
    if (maskPrompt) {
      warnings.push('消除会直接抹掉涂白处并补背景，不会按文字生成新内容；想按描述改画面，可以消除后再用「指令改图」。');
    }
    publicToolParams = { maskAssetId: maskAsset.id };
    toolParams.maskAssetId = maskAsset.id;
  } else if (spec.needsPrompt) {
    finalPrompt = toolParams.prompt;
    const rawExtra = Array.isArray(toolParams.refAssetIds) ? toolParams.refAssetIds : [];
    const extraImageIds = [];
    let ignoredRefs = 0;
    for (const rid of rawExtra) {
      const extraAsset = findAssetByPrefix(store, rid);
      if (!extraAsset || extraAsset.id === sourceAsset.id || assetKindOf(extraAsset) !== 'image' || isAudioAsset(extraAsset)) {
        ignoredRefs += 1;
        continue;
      }
      if (!extraImageIds.includes(extraAsset.id)) extraImageIds.push(extraAsset.id);
    }
    if (ignoredRefs > 0) warnings.push(`有 ${ignoredRefs} 个参考不是图片，改图时已自动跳过（参考只带图片）。`);
    extraImageIds.splice(29);
    refAssetIds = [sourceAsset.id, ...extraImageIds];
    publicToolParams = extraImageIds.length ? { prompt: finalPrompt, refAssetIds: extraImageIds.slice() } : { prompt: finalPrompt };
  } else if (tool === 'video_upscale') {
    quality = toolParams.quality;
    publicToolParams = { quality };
    if (quality === '4k') warnings.push('4K 处理时间更长，也需要对应会员或点数；点数不够时豆包会直接拒绝，不会反复重试扣费。');
  } else if (tool === 'video_desub') {
    // 去字幕不传 video_param，也不传 target_resolution / quality，与契约 5.4 保持一致。
    publicToolParams = {};
  } else {
    publicToolParams = {};
  }

  if (spec.kind === 'video' && ratio === 'auto') ratio = sourceNode.ratio || '16:9';
  const isMock = process.env.HERONBO_NATIVE_MOCK === '1';
  const modelId = spec.defaultModelId;

  const preview = {
    kind: spec.kind,
    sourceKind: spec.sourceKind,
    tool: spec.tool,
    toolLabel: spec.label,
    model: modelId,
    modelLabel: spec.modelLabel,
    canvasType: spec.canvasType,
    triggerScene: spec.triggerScene,
    ratio,
    count: 1,
    refCount: refAssetIds.length,
    sourceAssetId: sourceAsset.id,
    sourceNodeId: sourceNode.id,
    sourceTitle: sourceNode.title || '',
    resultTitle: spec.resultTitle,
    outputMode: 'new_node_right',
    multiResult: Boolean(spec.multiResult),
    costText: isMock ? '演示模式 · 不扣费' : '按豆包页面工具规则计次/点数，不会自动重试扣费',
    mock: isMock,
    summaryText: spec.summaryText,
    warnings,
    params: publicToolParams,
  };
  if (spec.kind === 'video') {
    preview.duration = duration;
    preview.qualityLabel = quality ? (quality === '4k' ? '4K' : '1080P') : '';
  }

  return {
    tool: spec.tool,
    spec,
    kind: spec.kind,
    canvasId: doc ? doc.id : '',
    sourceNodeId: sourceNode.id,
    sourceAssetId: sourceAsset.id,
    sourceWidth: srcW,
    sourceHeight: srcH,
    modelId,
    prompt: finalPrompt,
    ratio,
    quality,
    duration,
    refAssetIds,
    toolParams: { ...toolParams },
    sourceItemId,
    sourceItemVersion,
    multiResult: Boolean(spec.multiResult),
    resultTitle: spec.resultTitle,
    warnings,
    preview,
    _maskDecoded: maskDecoded,
    _maskResize: maskResize,
  };
}

/** 预检入口：只查参数、源素材、蒙版、几何与指令，绝不创建任务、保存画布或调用桥层提交。 */
async function precheckNodeTool(options = {}) {
  const src = isPlainObject(options.body) ? { ...options.body, ...options } : options;
  if (!storeLike(src.store)) fail('画布数据还没准备好，刷新后再试', 'STORE_UNAVAILABLE', 500);
  const doc = src.doc && isPlainObject(src.doc) ? src.doc : await src.store.readCanvas(String(src.canvasId || ''));
  if (!doc) fail('这张画布不存在或已经被删了，刷新后再试', 'CANVAS_NOT_FOUND', 404);
  const sourceNode = src.sourceNode || findNodeInDoc(doc, src.nodeId || (src.params && (src.params.nodeId || src.params.sourceNodeId)));
  const plan = await buildToolPlan({
    store: src.store,
    doc,
    sourceNode,
    tool: src.tool,
    prompt: src.prompt,
    params: src.params,
    sourceAssetId: src.sourceAssetId,
    maskAssetId: src.maskAssetId,
    quality: src.quality,
  });
  return { ok: true, needConfirm: true, confirmed: false, tool: plan.tool, preview: plan.preview, submitted: 0 };
}

function storeLike(store) {
  return Boolean(store && typeof store.readCanvas === 'function' && typeof store.getAsset === 'function');
}

/**
 * 转成统一任务入口 TaskManager.create(input) 的入参（engine: 'native'，一工具一单，多结果不拆多单）。
 * 所有 tool / sourceAssetId / toolParams / 拆图层多结果标记同时放在顶层与 paramsSnapshot，方便 runNative 原样转给桥层 submit。
 */
function toNativeTaskInput(input = {}) {
  const plan = input.plan || input;
  const resultNode = input.resultNode || {};
  const canvasId = String(input.canvasId || plan.canvasId || resultNode.canvasId || '');
  const paramsSnapshot = {
    model: plan.modelId,
    ratio: plan.ratio || 'auto',
    quality: plan.quality || '',
    count: 1,
    duration: plan.duration || 10,
    transparent: false,
    refAssetIds: (plan.refAssetIds || []).slice(),
    tool: plan.tool,
    toolParams: { ...(plan.toolParams || {}) },
    sourceAssetId: plan.sourceAssetId,
    sourceNodeId: plan.sourceNodeId,
    sourceItemId: plan.sourceItemId || '',
    sourceItemVersion: plan.sourceItemVersion || '1',
    multiResult: Boolean(plan.multiResult),
  };
  return {
    engine: 'native',
    confirmed: true, // 只会在上层 confirmed === true 严格判断通过后走到这里
    kind: plan.kind,
    tool: plan.tool,
    canvasId,
    nodeId: resultNode.id, // 输出归属：只落新建的结果节点，绝不覆盖源节点
    resultNodeId: resultNode.id,
    outputNodeId: resultNode.id,
    sourceNodeId: plan.sourceNodeId,
    sourceAssetId: plan.sourceAssetId,
    sourceItemId: plan.sourceItemId || '',
    sourceItemVersion: plan.sourceItemVersion || '1',
    title: plan.resultTitle || plan.spec?.label || '工具结果',
    prompt: plan.prompt || '',
    model: plan.modelId,
    ratio: plan.ratio || 'auto',
    quality: plan.quality || '',
    count: 1,
    duration: plan.duration || 10,
    transparent: false,
    refAssetIds: (plan.refAssetIds || []).slice(),
    toolParams: { ...(plan.toolParams || {}) },
    multiResult: Boolean(plan.multiResult),
    collectAllResults: Boolean(plan.multiResult), // 拆图层一单可能出多张图层：全部落进 task.assets 再合并到结果节点
    maxResults: plan.multiResult ? MAX_RESULT_ASSETS : 1,
    paramsSnapshot,
    x: Number(resultNode.x) || 0,
    y: Number(resultNode.y) || 0,
    width: Number(resultNode.w) || 300,
    height: Number(resultNode.h) || 400,
  };
}

/** 在源节点右侧创建结果占位节点与连线（纯内存改 doc，不覆盖源节点 assets）。 */
function createToolResultNode(doc, sourceNode, plan, options = {}) {
  const nodes = Array.isArray(doc.nodes) ? doc.nodes : (doc.nodes = []);
  let id = newNodeId();
  while (nodes.some((n) => n.id === id)) id = newNodeId();
  const sourceW = Number(sourceNode.w) || 300;
  const w = clamp(Math.round(sourceW), 220, 560);
  const x = Math.round((Number(sourceNode.x) || 0) + sourceW + 80);
  const y = Math.round(Number(sourceNode.y) || 0);
  const ratio = plan.ratio || ratioFromSize(plan.sourceWidth, plan.sourceHeight, '1:1');
  const now = Date.now();
  const node = {
    id,
    kind: plan.kind,
    title: plan.resultTitle || plan.spec.label,
    x,
    y,
    w,
    h: heightForRatio(w, ratio, Number(sourceNode.h) || 400),
    prompt: plan.prompt || '',
    text: '',
    ratio,
    tool: plan.tool,
    params: {
      model: plan.modelId,
      ratio,
      quality: plan.quality || '',
      count: 1,
      duration: plan.duration || 10,
      transparent: false,
    },
    subjectIds: [],
    assets: [],
    activeAssetId: '',
    // 初始存 idle + 排队文案，避免旧版保存清洗把 queued/running 误标成「软件重启中断」；runNative 接手后推进真实状态。
    status: 'idle',
    statusText: '排队准备中…',
    sourceNodeId: sourceNode.id,
    sourceAssetId: plan.sourceAssetId,
    createdAt: now,
    updatedAt: now,
  };
  nodes.push(node);
  doc.edges = Array.isArray(doc.edges) ? doc.edges : [];
  const edge = { id: 'e' + crypto.randomBytes(4).toString('hex'), from: sourceNode.id, to: node.id };
  doc.edges.push(edge);
  if (options.select !== false) {
    doc.selectedNodeId = node.id;
  }
  return { node, edge };
}

/**
 * 已确认后的统一提交：准备结果占位节点落画布 → 调 tasks.create（唯一提交通道）。
 * 若 tasks.create 同步抛错，回滚刚加的占位节点和连线，不留半截节点。
 */
async function commitNodeTool({ store, tasks, plan, doc = null, logger = console }) {
  if (!tasks || typeof tasks.create !== 'function') {
    fail('任务通道还没准备好，刷新页面后再试', 'TASKS_UNAVAILABLE', 503);
  }
  let workDoc = doc;
  if (!workDoc) {
    workDoc = await store.readCanvas(plan.canvasId);
  }
  if (!workDoc || !workDoc.id) fail('这张画布不存在或已经被删了，刷新后再试', 'CANVAS_NOT_FOUND', 404);
  const freshSource = findNodeInDoc(workDoc, plan.sourceNodeId);
  if (!freshSource) fail('原卡片已经不在画布上了，刷新后再试', 'NODE_NOT_FOUND', 404);

  // 消除蒙版尺寸与原图不一致时，只在确认执行后生成对齐原图尺寸的黑白 PNG 蒙版，预检阶段绝不写盘。
  if (plan.tool === 'erase' && plan._maskResize && plan._maskDecoded) {
    const { toWidth, toHeight } = plan._maskResize;
    const png = renderResizedMaskPng(plan._maskDecoded, toWidth, toHeight);
    const saved = await store.saveMedia(png, {
      kind: 'image',
      mime: 'image/png',
      name: `消除蒙版_${toWidth}x${toHeight}.png`,
      w: toWidth,
      h: toHeight,
      source: 'tool-mask',
      derive: false,
    });
    if (!saved || !saved.id) fail('蒙版对齐原图尺寸时没保存成功，重新涂一次再试', 'MASK_SAVE_FAILED', 500);
    plan = { ...plan, toolParams: { ...plan.toolParams, maskAssetId: saved.id } };
    plan.preview = { ...plan.preview, params: { maskAssetId: saved.id } };
  }

  const { node: resultNode, edge } = createToolResultNode(workDoc, freshSource, plan);
  workDoc.updatedAt = Date.now();
  await store.saveCanvas(workDoc.id, workDoc);

  const taskInput = toNativeTaskInput({ plan, resultNode, canvasId: workDoc.id });
  let task = null;
  try {
    task = tasks.create(taskInput);
  } catch (err) {
    try {
      const latest = await store.readCanvas(workDoc.id);
      if (latest) {
        latest.nodes = (latest.nodes || []).filter((n) => n.id !== resultNode.id);
        latest.edges = (latest.edges || []).filter((e) => !(e.from === edge.from && e.to === edge.to) && e.id !== edge.id);
        latest.updatedAt = Date.now();
        await store.saveCanvas(workDoc.id, latest);
        if (doc && doc.id === workDoc.id) {
          doc.nodes = (doc.nodes || []).filter((n) => n.id !== resultNode.id);
          doc.edges = (doc.edges || []).filter((e) => e.id !== edge.id);
        }
      }
    } catch (rollbackErr) {
      logRawError(logger, rollbackErr, { tool: plan.tool });
    }
    logRawError(logger, err, { tool: plan.tool });
    const msg = err && err.code === 'NEED_CONFIRM'
      ? '工具还没确认，先确认后再提交'
      : (err && err.status === 400 ? cleanUserText(err.message) : '这次工具没能开始处理，请稍后再点一次确认');
    throw new NodeToolError(msg || '这次工具没能开始处理，请稍后再试', {
      code: (err && err.code) || 'TASK_CREATE_FAILED',
      status: Number(err && err.status) || 500,
      cause: err,
    });
  }

  const publicTask = tasks && typeof tasks.publicView === 'function' ? tasks.publicView(task) : task;
  // 注意：workDoc 保存时经过 sanitizeNodes，返回真实落盘的 resultNode 字段供前端乐观渲染。
  const latestSaved = await store.readCanvas(workDoc.id).catch(() => null);
  const savedNode = latestSaved ? findNodeInDoc(latestSaved, resultNode.id) : null;
  return {
    ok: true,
    needConfirm: false,
    engine: 'native',
    tool: plan.tool,
    submitted: 1,
    task: publicTask,
    tasks: [publicTask],
    taskId: task.id,
    taskIds: [task.id],
    resultNode: savedNode || resultNode,
    resultNodeId: resultNode.id,
    sourceNodeId: plan.sourceNodeId,
    multiResult: Boolean(plan.multiResult),
    preview: plan.preview,
  };
}

/**
 * 节点工具两段式入口（对应 POST /api/node/tool）：
 * - confirmed !== true（包括 'true'、1 等真值）：只预检返回 needConfirm:true + preview，提交数严格为 0。
 * - confirmed === true：先完整重跑参数与素材校验，复用 DoubaoNativeBridge.status 探活（非演示模式），
 *   再在源节点右侧建结果卡并调用统一任务入口 tasks.create。
 */
async function runNodeTool(options = {}) {
  const src = isPlainObject(options.body) ? { ...options.body, ...options } : (options || {});
  const logger = src.logger || console;
  try {
    if (!src.store || typeof src.store.readCanvas !== 'function') {
      fail('画布数据还没准备好，刷新后再试', 'STORE_UNAVAILABLE', 500);
    }
    const doc = src.doc && isPlainObject(src.doc) ? src.doc : await src.store.readCanvas(String(src.canvasId || (src.params && src.params.canvasId) || ''));
    if (!doc) fail('这张画布不存在或已经被删了，刷新后再试', 'CANVAS_NOT_FOUND', 404);
    const params = isPlainObject(src.params) ? src.params : {};
    const sourceNode = src.sourceNode || findNodeInDoc(doc, src.nodeId || params.nodeId || params.sourceNodeId);

    // 确认与否都跑同一套完整参数/素材校验，非法输入即使带 confirmed:true 也进不了任务队列。
    const plan = await buildToolPlan({
      store: src.store,
      doc,
      sourceNode,
      tool: src.tool,
      prompt: src.prompt,
      params,
      sourceAssetId: firstNonEmpty(params.assetId, params.sourceAssetId, src.sourceAssetId),
      maskAssetId: src.maskAssetId,
      quality: src.quality,
    });

    if (src.confirmed !== true) {
      return { ok: true, needConfirm: true, confirmed: false, tool: plan.tool, preview: plan.preview, submitted: 0 };
    }

    // 非演示模式下复用 DoubaoNativeBridge 做只读状态检查（不发任何任务、不碰鼠标键盘）。
    if (process.env.HERONBO_NATIVE_MOCK !== '1' && src.checkNativeStatus !== false) {
      const bridge = src.nativeBridge || getNativeBridge(src.store);
      if (bridge && typeof bridge.status === 'function') {
        let st = null;
        try {
          st = await bridge.status({ refreshModels: false });
        } catch (err) {
          st = { ok: false, message: humanizeError(err), raw: String(err && err.message || err) };
        }
        if (!st || st.ok === false) {
          const msg = cleanUserText((st && st.message) || '') || '豆包没连上，先打开豆包工作再点确认';
          throw new NodeToolError(msg, { code: 'NATIVE_NOT_READY', status: 502 });
        }
      }
    }

    return await commitNodeTool({ store: src.store, tasks: src.tasks, plan, logger });
  } catch (err) {
    // 非参数类的异常（如提交异常、网络异常）把原始错误留进执行记录；常规参数预检拦截交给路由层按需处理。
    if (!(err instanceof NodeToolError) || (err.status >= 500 && err.rawMessage)) {
      logRawError(logger, err, { tool: String(src.tool || '') });
    }
    throw err;
  }
}

module.exports = {
  // 原有 AI 画布操作导出（保持不变）
  applyOps,
  summarizeCanvas,
  opsGuide,
  collectRefs,
  newNodeId,
  // 节点工具：元数据与参数整理
  NODE_TOOLS: NODE_TOOL_SPECS,
  NODE_TOOL_SPECS,
  TOOL_LABELS,
  TOOL_WHITELIST,
  SUPPORTED_TOOLS: TOOL_WHITELIST,
  NodeToolError,
  normalizeToolParams,
  normalizeVideoQuality,
  normalizeEditPrompt,
  readOutpaintGeometry,
  ratioFromSize,
  // 节点工具：预检、两段式执行与统一任务转换
  buildToolPlan,
  precheckNodeTool,
  runNodeTool,
  handleNodeTool: runNodeTool,
  runNodeToolRequest: runNodeTool,
  toNativeTaskInput,
  buildNativeToolTaskInput: toNativeTaskInput,
  createToolResultNode,
  commitNodeTool,
  nodeToolErrorPayload,
  cleanUserText,
  // 纯本地图片工具（供蒙版测试与校验复用）
  decodePng,
  encodePngRgb,
  analyzeMaskPixels,
  renderResizedMaskPng,
};
