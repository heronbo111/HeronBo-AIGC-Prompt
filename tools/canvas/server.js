const http = require('node:http');
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const { spawn } = require('node:child_process');

const { Store, sniffKind, extFor } = require('./lib/store');
const { deriveVideo } = require('./lib/video_preview');
const { applyMediaOpToCanvas } = require('./lib/media_ops');
const { parseShots, parsePreamble } = require('./lib/storyboard');
const { makeStoryboardSheet } = require('./lib/storyboard_sheet');
const { grabLatest } = require('./lib/cdp_grab');
const { Gateway, detectApiKey, GatewayError } = require('./lib/gateway');
const { DoubaoWorkGateway } = require('./lib/doubaowork');
const { CliGateway } = require('./lib/cli_gateway');
const { resolveCliExe } = require('./lib/cli_bridge');
const { listCliModels } = require('./lib/cli_models');
const { TaskManager, dialogUsageCost } = require('./lib/tasks');
const { SkillLibrary } = require('./lib/skills');
const { DEFAULT_PRICING } = require('./lib/pricing');
const { catalog: modelCatalog, sanitizeProvider, resolveModel, listProviders, refLimitsFor, normalizeGenerateParams } = require('./lib/models');
const dreaminaCli = require('./lib/dreamina_cli');
const { applyOps: applyCanvasOps, summarizeCanvas, opsGuide, runNodeTool, nodeToolErrorPayload, cleanUserText } = require('./lib/canvas_tools');
const { AgentChatStore, cleanCanvasId } = require('./lib/agent_chat');
const { Ledger } = require('./lib/ledger');
const { safeName, writeJsonAtomic, readJson } = require('./lib/json-file');
const { getNativeBridge, humanizeError } = require('./lib/doubao-native');
const PKG = require('./package.json');

const ROOT = __dirname;
// 启动时记录一份 server.js 内容指纹，供创作台识别当前画布后端是否为最新代码。
const SELF_STAMP = crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex').slice(0, 16);
const DATA_ROOT = process.env.CANVAS_ROOT || __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const V2_DIR = path.join(PUBLIC_DIR, 'v2');
const PORT = Number(process.env.PORT) || 9190;
const HOST = '127.0.0.1';
const TOKEN = crypto.randomBytes(18).toString('hex');

const store = new Store(DATA_ROOT);
const skills = new SkillLibrary(ROOT);
const agentChats = new AgentChatStore(store.dataDir);
const ledger = new Ledger(store.dataDir);
const tasks = new TaskManager({ store, getGateway: makeGateway, ledger, log: logLine });

function logLine(...args) {
  const time = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  console.log(`[${time}]`, ...args);
}

function makeGateway() {
  const full = store.getConfig();
  if ((full.doubaoMode || 'doubaowork') === 'doubaowork') {
    return new DoubaoWorkGateway({ rootDir: ROOT, dataDir: store.dataDir, config: full });
  }
  const config = full.gateway || {};
  let apiKey = config.apiKey || detectApiKey(ROOT);
  // 分发到别人电脑时，网关目录是用户自己选的：顺手读它旁边的 .api_key。
  if (!apiKey) {
    const script = full.gatewayStartScript;
    if (script) {
      try {
        const file = path.join(path.dirname(script), '.api_key');
        if (fs.existsSync(file)) apiKey = fs.readFileSync(file, 'utf8').trim();
      } catch { /* ignore */ }
    }
  }
  return new Gateway({
    baseUrl: config.baseUrl,
    apiKey,
  });
}

/**
 * Agent 对话走哪条路：默认跟生成一样用豆包 CLI（装了就用），
 * CLI 不在就退回原来的客户端 / 外部网关。生成那条链路仍走 makeGateway，不受影响。
 * 想强制用客户端，把配置里的 agentEngine 设成 gateway。
 */
function makeAgentGateway() {
  const full = store.getConfig();
  const engine = String(full.agentEngine || 'cli').trim();
  if (engine === 'cli' && resolveCliExe()) {
    return new CliGateway({ rootDir: ROOT, dataDir: store.dataDir, model: String(full.agentModel || '').trim() });
  }
  return makeGateway();
}

/**
 * 工作模型能不能选：豆包 CLI 和外部网关都能选，豆包工作客户端选不了。
 * CLI 走 model list --json 拿真实清单；客户端是把文字塞进对话框，模型由客户端决定，
 * 这里如实返回，界面上不能给出一个点了没反应的假下拉。
 */
async function agentModelCapability(config = store.getConfig()) {
  if (String(config.agentEngine || 'cli') === 'cli' && resolveCliExe()) {
    const listed = await listCliModels();
    if (listed.ok && listed.models.length) {
      const fallback = listed.models.find((m) => m.isDefault);
      return {
        models: listed.models.map((m) => m.name),
        selectable: true,
        reason: '',
        defaultModel: fallback ? fallback.name : '',
      };
    }
    return { models: [], selectable: false, reason: '没读到豆包命令行的模型清单：' + (listed.error || '命令没返回内容') };
  }
  if ((config.doubaoMode || 'doubaowork') === 'doubaowork') {
    return {
      models: [],
      selectable: false,
      reason: '当前是「豆包工作客户端」接入，模型由客户端决定，画布不能选。切到「外部网关」后可选。',
    };
  }
  try {
    const gateway = makeGateway();
    const health = await gateway.health();
    const models = (health.models || []).filter(Boolean);
    return {
      models,
      selectable: models.length > 0,
      reason: models.length ? '' : '网关没有返回模型列表，先点「检测网关」。',
    };
  } catch (error) {
    return { models: [], selectable: false, reason: '网关不可用：' + error.message };
  }
}

/** 当前工作模型的名字（记到账本用）；CLI 没选时就是命令行自己的默认模型。 */
function agentModel() {
  const config = store.getConfig();
  const picked = String(config.agentModel || '').trim();
  if (picked) return picked;
  return String(config.agentEngine || 'cli') === 'cli' && resolveCliExe() ? '豆包 CLI 默认' : 'doubao-pro';
}

function resolveChatModel(body = {}) {
  const raw = String((body && body.chatModel) || '').trim().slice(0, 80);
  return raw || agentModel();
}

function cleanGenSettings(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const str = (v, n = 40) => String(v || '').trim().slice(0, n);
  const num = (v) => { const x = Number(v); return Number.isFinite(x) && x > 0 ? Math.min(60, Math.round(x)) : undefined; };
  const out = {
    preferKind: raw.preferKind === 'video' ? 'video' : 'image',
    imageModel: str(raw.imageModel, 60),
    videoModel: str(raw.videoModel, 60),
    ratio: str(raw.ratio, 12),
    quality: str(raw.quality, 20),
    duration: num(raw.duration),
    count: num(raw.count),
  };
  return out;
}

/** 把最近几轮对话压成一段上下文，让模型能听懂「刚才那个」「它」指的是什么。 */
function historyBlock(messages = [], limit = 8) {
  if (!Array.isArray(messages) || !messages.length) return '';
  return messages.slice(-limit).map((item) => {
    const who = item.role === 'assistant' ? '画布助手' : '用户';
    return `${who}：${String(item.content || '').replace(/\s+/g, ' ').slice(0, 1000)}`;
  }).join('\n');
}

/** 助手动手后留给人看的那句摘要，写进对话记录里，刷新后还能看到做过什么。 */
function actSummary(say, results = []) {
  const lines = [];
  if (say) lines.push(String(say));
  const ok = (Array.isArray(results) ? results : []).filter((item) => item && item.ok);
  if (ok.length) {
    const names = {
      'node.add': '建节点', 'node.set': '改节点', 'node.remove': '删节点',
      'edge.add': '连线', 'edge.remove': '删线', 'asset.attach': '挂素材', 'node.run': '提交生成',
    };
    const counts = new Map();
    for (const item of ok) counts.set(item.op, (counts.get(item.op) || 0) + 1);
    lines.push('操作：' + [...counts.entries()].map(([op, count]) => `${names[op] || op} ${count}`).join('、'));
  }
  return lines.join('\n');
}

/**
 * 文本调用落账：不计生成点数，只记次数、字符数和（网关返回了才有）token。
 * CDP 模式不回传 usage，这一点直接写在 note 里，别让人误以为是账单级数据。
 */
function recordChat({ action, canvasId = '', model = '', startedAt = Date.now(), raw = '', charsIn = 0, gateway = null, status = 'done', error = '' }) {
  const usage = gateway && gateway.lastUsage;
  ledger.record({
    kind: 'chat',
    action,
    canvasId: String(canvasId || ''),
    model: model || '（默认）',
    status,
    error: error || '',
    ms: Date.now() - startedAt,
    charsIn,
    charsOut: String(raw || '').length,
    tokensIn: Number((usage && (usage.prompt_tokens || usage.input_tokens)) || 0),
    tokensOut: Number((usage && (usage.completion_tokens || usage.output_tokens)) || 0),
    points: 0,
    pointsEstimated: false,
    note: usage ? '网关返回了 usage' : '客户端不回传 token，只记调用次数与字符数',
  });
}

// ── HTTP 小工具 ─────────────────────────────────────────────

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function fail(res, status, message) {
  json(res, status, { error: String(message || '出错了') });
}

function sizeForRatio(ratio, width = 300) {
  const w = Math.round(Number(width) || 300);
  const m = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(String(ratio || ''));
  if (!m) return { w, h: w };
  const h = Math.round(w * Number(m[2]) / Number(m[1]));
  return { w, h: Math.min(900, Math.max(200, h)) };
}

async function readJsonBody(req, limit = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('请求体太大'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('请求体不是合法 JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function requireToken(req, res) {
  if (req.headers['x-canvas-token'] !== TOKEN) {
    const sendForbidden = () => {
      if (res.writableEnded || res.destroyed) return;
      fail(res, 403, '缺少画布令牌（刷新页面重试）');
    };
    // 带请求体时先读完再回 403，避免连接里还有未读字节触发 TCP 重置把 403 吞掉
    const contentLength = Number(req.headers['content-length'] || 0);
    if (!req.readableEnded && req.method !== 'GET' && req.method !== 'HEAD' && contentLength > 0) {
      req.resume();
      const timer = setTimeout(sendForbidden, 15000);
      const onDone = () => { clearTimeout(timer); sendForbidden(); };
      req.on('end', onDone);
      req.on('close', onDone);
      req.on('error', onDone);
    } else {
      sendForbidden();
    }
    return false;
  }
  return true;
}

function decodeName(req) {
  const raw = String(req.headers['x-filename'] || '');
  try { return decodeURIComponent(raw); } catch { return raw; }
}

const MIME_BY_EXT = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.gif': 'image/gif', '.avif': 'image/avif', '.bmp': 'image/bmp', '.mp4': 'video/mp4', '.webm': 'video/webm',
  '.mov': 'video/quicktime', '.mkv': 'video/x-matroska', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4',
  '.wav': 'audio/wav', '.aac': 'audio/aac', '.ogg': 'audio/ogg',
  '.avi': 'video/x-msvideo', '.flv': 'video/x-flv', '.m4v': 'video/mp4',
  '.wmv': 'video/x-ms-wmv', '.mpg': 'video/mpeg', '.mpeg': 'video/mpeg', '.ts': 'video/mp2t',
};

function contentTypeOf(asset) {
  return asset.mime || MIME_BY_EXT[path.extname(asset.file).toLowerCase()] || 'application/octet-stream';
}

// ── 静态文件 ───────────────────────────────────────────────

async function serveStatic(req, res, pathname) {
  const rawPath = String(pathname || '/').split('?')[0];
  let rel = rawPath;
  if (rel === '/canvas' || rel === '/canvas/') rel = '/';
  else if (rel.startsWith('/canvas/')) rel = rel.slice('/canvas'.length);
  if (rel.includes('..')) return fail(res, 400, '非法路径');

  const isHtmlEntry = rel === '/' || rel === '/index.html' || rel === '/v2' || rel === '/v2/' || rel === '/v2/index.html';
  let file = '';
  if (isHtmlEntry) {
    file = path.join(V2_DIR, 'index.html');
  } else {
    const vRel = rel.startsWith('/v2/') ? rel.slice('/v2'.length) : rel;
    const candV2 = path.join(V2_DIR, vRel.replace(/^\/+/, ''));
    try {
      const st = await fsp.stat(candV2);
      if (st.isFile()) file = candV2;
    } catch {}
    if (!file) file = path.join(PUBLIC_DIR, rel.replace(/^\/+/, ''));
  }

  if (!file.startsWith(V2_DIR) && !file.startsWith(PUBLIC_DIR)) return fail(res, 400, '非法路径');
  let stat;
  try { stat = await fsp.stat(file); } catch { return fail(res, 404, '页面不存在'); }
  if (!stat.isFile()) return fail(res, 404, '页面不存在');

  if (isHtmlEntry) {
    let html = await fsp.readFile(file, 'utf8');
    html = html.replaceAll('__TOKEN_VALUE__', TOKEN);
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': Buffer.byteLength(html),
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; media-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'",
    });
    return res.end(html);
  }

  const ext = path.extname(file).toLowerCase();
  const type = MIME_BY_EXT[ext] || (ext === '.js' ? 'text/javascript; charset=utf-8' : ext === '.css' ? 'text/css; charset=utf-8' : ext === '.svg' ? 'image/svg+xml' : ext === '.json' ? 'application/json; charset=utf-8' : 'application/octet-stream');
  const etag = `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
  const cacheControl = ext === '.js' || ext === '.css' ? 'no-cache' : 'public, max-age=86400';
  const baseHeaders = { ETag: etag, 'Cache-Control': cacheControl, 'Last-Modified': stat.mtime.toUTCString() };
  if (String(req.headers['if-none-match'] || '') === etag) {
    res.writeHead(304, { ...baseHeaders, 'Content-Length': 0 });
    return res.end();
  }
  res.writeHead(200, {
    ...baseHeaders,
    'Content-Type': type,
    'Content-Length': stat.size,
  });
  fs.createReadStream(file).pipe(res);
}

// ── 媒体读取（支持 Range，视频才能拖进度）──────────────────

async function serveMedia(req, res, id) {
  const asset = store.getAsset(id);
  if (!asset) return fail(res, 404, '素材不存在');
  const file = store.assetPath(asset);
  let stat;
  try { stat = await fsp.stat(file); } catch { return fail(res, 404, '素材文件不在磁盘上'); }

  const type = contentTypeOf(asset);
  const range = String(req.headers.range || '');
  const headers = {
    'Content-Type': type,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'public, max-age=31536000, immutable',
  };
  if (req.url.includes('download=1')) {
    headers['Content-Disposition'] = `attachment; filename="${encodeURIComponent(asset.name || asset.file)}"`;
  }

  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (match) {
      let start = match[1] ? Number(match[1]) : 0;
      let end = match[2] ? Number(match[2]) : stat.size - 1;
      if (!match[1] && match[2]) {
        start = Math.max(0, stat.size - Number(match[2]));
        end = stat.size - 1;
      }
      start = Math.max(0, Math.min(start, stat.size - 1));
      end = Math.max(start, Math.min(end, stat.size - 1));
      headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
      headers['Content-Length'] = end - start + 1;
      res.writeHead(206, headers);
      return fs.createReadStream(file, { start, end }).pipe(res);
    }
  }

  headers['Content-Length'] = stat.size;
  res.writeHead(200, headers);
  fs.createReadStream(file).pipe(res);
}

// ── 上传：原始字节流落盘 ────────────────────────────────────

const MAX_UPLOAD = (Number(process.env.CANVAS_MAX_UPLOAD_MB) > 0 ? Number(process.env.CANVAS_MAX_UPLOAD_MB) : 2048) * 1024 * 1024;

async function handleUpload(req, res) {
  const tmp = path.join(store.mediaDir, `.upload-${process.pid}-${Date.now()}.tmp`);
  const hash = crypto.createHash('sha256');
  let size = 0;
  let head = Buffer.alloc(0);
  const out = fs.createWriteStream(tmp);

  let tooBig = false;
  try {
    await new Promise((resolve, reject) => {
      req.on('data', (chunk) => {
        if (tooBig) return;
        size += chunk.length;
        if (size > MAX_UPLOAD) {
          tooBig = true;
          out.destroy();
          fsp.rm(tmp, { force: true }).catch(() => {});
          return;
        }
        if (head.length < 16) head = Buffer.concat([head, chunk.subarray(0, 16 - head.length)]);
        hash.update(chunk);
        if (!out.write(chunk)) req.pause();
      });
      out.on('drain', () => { if (!tooBig) req.resume(); });
      req.on('end', () => {
        if (tooBig) resolve();
        else out.end(resolve);
      });
      out.on('error', (err) => { if (!tooBig) reject(err); });
      req.on('error', reject);
    });
  } catch (error) {
    out.destroy();
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }

  if (tooBig) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    const limitMb = Math.round(MAX_UPLOAD / 1024 / 1024);
    const limitText = limitMb >= 1024 ? `${(limitMb / 1024).toFixed(limitMb % 1024 ? 1 : 0)}GB` : `${limitMb}MB`;
    return fail(res, 413, `文件超过单文件大小上限（${limitText}），请先剪短或压缩后再拖进来`);
  }

  const mime = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  const rawFname = decodeName(req);
  const fext = path.extname(rawFname || '').toLowerCase();
  let kind = sniffKind(head, mime);
  const VIDEO_EXTS = new Set(['.mp4', '.mov', '.mkv', '.avi', '.webm', '.flv', '.m4v', '.wmv', '.mpg', '.mpeg', '.ts']);
  if (kind !== 'image' && kind !== 'video' && kind !== 'audio' && VIDEO_EXTS.has(fext)) {
    kind = 'video';
  }
  const name = safeName(rawFname, kind === 'video' ? 'video.mp4' : kind === 'audio' ? 'audio.mp3' : 'image.png');
  if (kind !== 'image' && kind !== 'video' && kind !== 'audio') {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    return fail(res, 415, '只支持图片、视频或音频文件');
  }
  const digest = hash.digest('hex');
  let ext = extFor(mime, kind, '');
  if (fext && (!mime || mime === 'application/octet-stream')) ext = fext.slice(1);
  const existing = store.getAsset(digest);
  if (existing) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    return json(res, 200, { asset: publicAsset(existing) });
  }

  const file = `${digest.slice(0, 32)}.${ext}`;
  await fsp.rename(tmp, path.join(store.mediaDir, file));
  const asset = {
    id: digest,
    file,
    kind,
    mime: mime || MIME_BY_EXT['.' + ext] || '',
    bytes: size,
    w: Number(req.headers['x-width']) || 0,
    h: Number(req.headers['x-height']) || 0,
    duration: Number(req.headers['x-duration']) || 0,
    name,
    source: 'upload',
    createdAt: Date.now(),
  };
  store.media.assets[digest] = asset;
  await store.persistMediaIndex();
  json(res, 200, { asset: publicAsset(asset) });
}

function publicAsset(asset) {
  return {
    id: asset.id,
    kind: asset.kind,
    w: asset.w,
    h: asset.h,
    duration: asset.duration,
    name: asset.name,
    bytes: asset.bytes,
    createdAt: Number(asset.createdAt) || 0,
    coverId: asset.coverId || '',
    previewId: asset.previewId || '',
    url: `/api/media/${asset.id}`,
  };
}

/**
 * 宽容解析模型返回的 JSON：先直解，失败再把字符串里的裸换行/制表符转义后重试。
 * 豆包经常在 prompt 字符串里直接换行（JSON 不允许），直解会整个失败。
 */
function parseLooseJson(text) {
  const raw = String(text || '');
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  const slice = raw.slice(start, end + 1);
  try { return JSON.parse(slice); } catch { /* 继续尝试修复 */ }
  let out = '';
  let inString = false;
  let escaped = false;
  for (const ch of slice) {
    if (inString) {
      if (escaped) { out += ch; escaped = false; continue; }
      if (ch === '\\') { out += ch; escaped = true; continue; }
      if (ch === '"') { inString = false; out += ch; continue; }
      if (ch === '\n') { out += '\\n'; continue; }
      if (ch === '\r') continue;
      if (ch === '\t') { out += '\\t'; continue; }
      out += ch;
      continue;
    }
    if (ch === '"') inString = true;
    out += ch;
  }
  try { return JSON.parse(out); } catch { return null; }
}

function normalizeAgentPlan(raw, allowedNodeIds = []) {
  const obj = parseLooseJson(raw);
  if (!obj) throw new Error('Agent 没有返回有效的 JSON 计划');
  const rawNodes = Array.isArray(obj.nodes) ? obj.nodes : [];
  const rawUpdates = Array.isArray(obj.updates) ? obj.updates : [];
  if (!rawNodes.length && !rawUpdates.length) throw new Error('Agent 没有给出可用的节点');
  const allowedRatios = new Set(['1:1', '4:3', '3:4', '16:9', '9:16']);
  const allowedIds = new Set((Array.isArray(allowedNodeIds) ? allowedNodeIds : []).map(String));
  const keys = new Set();
  const nodes = [];
  for (const rawNode of rawNodes.slice(0, 6)) {
    if (!rawNode || typeof rawNode !== 'object') continue;
    const kind = ['image', 'video', 'text'].includes(rawNode.kind) ? rawNode.kind : 'image';
    const prompt = typeof rawNode.prompt === 'string' ? rawNode.prompt.trim().slice(0, 2000) : '';
    const textValue = typeof rawNode.text === 'string' ? rawNode.text.trim().slice(0, 4000) : '';
    if (kind !== 'text' && !prompt) continue;
    if (kind === 'text' && !textValue && !prompt) continue;
    let key = String(rawNode.key || `n${nodes.length + 1}`).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 20) || `n${nodes.length + 1}`;
    while (keys.has(key)) key += '_';
    const refRaw = rawNode.ref ? String(rawNode.ref) : '';
    const ref = refRaw && keys.has(refRaw) ? refRaw : null;
    keys.add(key);
    nodes.push({
      key,
      kind,
      title: String(rawNode.title || ({ image: '图片', video: '视频', text: '文本' }[kind])).trim().slice(0, 60),
      prompt,
      text: textValue || (kind === 'text' ? prompt : ''),
      ratio: allowedRatios.has(rawNode.ratio) ? rawNode.ratio : '16:9',
      ref,
    });
  }
  const updates = [];
  for (const rawUpdate of rawUpdates.slice(0, 6)) {
    if (!rawUpdate || typeof rawUpdate !== 'object') continue;
    const nodeId = String(rawUpdate.nodeId || rawUpdate.id || '').slice(0, 40);
    if (!nodeId) continue;
    // 只允许改这次真正传给模型的选中节点，避免模型编 id 改错节点。
    // 没有选中节点时不允许任何 updates：模型手上有全画布 id，否则会擅自改别的节点。
    if (!allowedIds.size || !allowedIds.has(nodeId)) continue;
    const patch = { nodeId };
    if (typeof rawUpdate.title === 'string' && rawUpdate.title.trim()) patch.title = rawUpdate.title.trim().slice(0, 60);
    if (typeof rawUpdate.prompt === 'string' && rawUpdate.prompt.trim()) patch.prompt = rawUpdate.prompt.trim().slice(0, 4000);
    if (typeof rawUpdate.text === 'string' && rawUpdate.text.trim()) patch.text = rawUpdate.text.trim().slice(0, 4000);
    if (!patch.title && !patch.prompt && !patch.text) continue;
    if (updates.some((entry) => entry.nodeId === nodeId)) continue;
    updates.push(patch);
  }
  if (!nodes.length && !updates.length) throw new Error('Agent 没有给出可用的节点');
  const autoRun = Array.isArray(obj.autoRun)
    ? obj.autoRun.map(String).filter((key) => keys.has(key))
    : [];
  const summary = nodes.length && updates.length
    ? `新建 ${nodes.length} 个节点、改写 ${updates.length} 个`
    : nodes.length
      ? `已拆解为 ${nodes.length} 个节点`
      : `已改写 ${updates.length} 个节点的提示词`;
  return {
    summary: String(obj.summary || summary).slice(0, 300),
    nodes,
    updates,
    autoRun,
  };
}

/** 「只出提示词」模式的结果：一张提示词清单，不涉及画布结构。 */
function normalizeAgentPrompts(raw) {
  const obj = parseLooseJson(raw);
  if (!obj) throw new Error('Agent 没有返回有效的提示词 JSON');
  const list = Array.isArray(obj.prompts) ? obj.prompts : (Array.isArray(obj.nodes) ? obj.nodes : []);
  const prompts = [];
  for (const item of list.slice(0, 4)) {
    if (!item || typeof item !== 'object') continue;
    const prompt = String(item.prompt || '').trim().slice(0, 4000);
    if (!prompt) continue;
    const kind = ['image', 'video'].includes(item.kind) ? item.kind : 'image';
    prompts.push({
      title: String(item.title || (kind === 'video' ? '视频提示词' : '图片提示词')).trim().slice(0, 60),
      kind,
      prompt,
    });
  }
  if (!prompts.length) throw new Error('Agent 没有给出可用的提示词');
  return {
    summary: String(obj.summary || `给了 ${prompts.length} 条提示词`).slice(0, 300),
    prompts,
  };
}

/** 把模型返回的"提示词"洗成可以直接塞进输入框的一段正文。 */
function cleanPromptText(raw) {  let text = String(raw || '').trim();
  if (!text) return '';
  text = text.replace(/^```[a-z]*\s*/i, '').replace(/```\s*$/, '').trim();
  text = text.replace(/^(改写后(的)?提示词|提示词|正文|prompt)\s*[:：]\s*/i, '').trim();
  text = text.replace(/^["'“”「『]+/, '').replace(/["'“”」』]+$/, '').trim();
  // 模型偶尔会先写一段解释再给正文：空行分段后如果某一段明显更长，只留最长那段。
  if (/\n{2,}/.test(text)) {
    const parts = text.split(/\n{2,}/).map((part) => part.trim()).filter(Boolean);
    if (parts.length > 1) {
      const best = parts.reduce((a, b) => (b.length > a.length ? b : a), '');
      const restLength = parts.filter((part) => part !== best).join('').length;
      if (best.length > restLength) text = best;
    }
  }
  return text.replace(/\s*\n+\s*/g, ' ').replace(/[ \t]{2,}/g, ' ').trim().slice(0, 3000);
}

/**
 * 把提示词里的 @名字 归一化：模型很爱在名字里塞空格（@晓艳 1），
 * 这里按已知素材名做"最长匹配 + 去掉内部空格"重建，保证 @ 能和本地参考文件对上。
 */
function normalizeMentions(text, names) {
  const list = (Array.isArray(names) ? names : [])
    .map((name) => String(name || '').replace(/\s+/g, ''))
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  const src = String(text || '');
  if (!list.length) return src;
  let out = '';
  let cursor = 0;
  while (cursor < src.length) {
    const at = src.indexOf('@', cursor);
    if (at < 0) { out += src.slice(cursor); break; }
    out += src.slice(cursor, at);
    let end = at + 1;
    let run = '';
    while (end < src.length && src[end] !== '@' && !/[，。；、！？\n]/.test(src[end]) && run.length <= 60) {
      run += src[end];
      end += 1;
    }
    const normalized = run.replace(/\s+/g, '');
    let matched = '';
    for (const name of list) {
      if (normalized.startsWith(name) && name.length > matched.length) matched = name;
    }
    if (!matched) { out += '@'; cursor = at + 1; continue; }
    let consumed = 0;
    let letters = 0;
    while (consumed < run.length && letters < matched.length) {
      if (!/\s/.test(run[consumed])) letters += 1;
      consumed += 1;
    }
    out += '@' + matched;
    cursor = at + 1 + consumed;
  }
  return out;
}

// ── 路由 ───────────────────────────────────────────────────
async function handleApi(req, res, url) {
  const pathname = url.pathname;

  // 媒体读取不需要令牌（<img>/<video> 带不了自定义头），只读且只认索引里的 id。
  if (pathname === '/api/subjects' && req.method === 'GET') {
    return json(res, 200, { subjects: store.listSubjects() });
  }
  if (pathname === '/api/subjects' && req.method === 'POST') {
    const body = await readJsonBody(req);
    try {
      const subject = await store.createSubject({ name: body.name, assetIds: body.assetIds, note: body.note, audioId: body.audioId, draft: body.draft === true });
      return json(res, 200, { subject });
    } catch (error) {
      return fail(res, error.status || 400, error.message);
    }
  }
  const subjectId = pathname.startsWith('/api/subjects/') ? pathname.slice('/api/subjects/'.length) : '';
  if (subjectId && /^[A-Za-z0-9_-]{4,60}$/.test(subjectId) && req.method === 'PATCH') {
    const body = await readJsonBody(req);
    const subject = await store.updateSubject(subjectId, body || {});
    if (!subject) return fail(res, 404, '主体不存在');
    return json(res, 200, { subject });
  }
  if (subjectId && /^[A-Za-z0-9_-]{4,60}$/.test(subjectId) && req.method === 'DELETE') {
    const ok = await store.deleteSubject(subjectId);
    if (!ok) return fail(res, 404, '主体不存在');
    return json(res, 200, { ok: true });
  }

  if (pathname === '/api/media' && req.method === 'GET') {
    return json(res, 200, { assets: store.listAssets().map(publicAsset) });
  }
  if (pathname.startsWith('/api/media/') && req.method === 'GET') {
    return serveMedia(req, res, pathname.slice('/api/media/'.length));
  }
  if (pathname === '/api/health' && req.method === 'GET') {
    return json(res, 200, {
      ok: true,
      version: PKG.version,
      desktop: process.env.HERONBO_DESKTOP === '1',
      pid: process.pid,
      ppid: process.ppid,
      stamp: SELF_STAMP,
    });
  }
  if (!requireToken(req, res)) return;

  if (pathname === '/api/bridge' || pathname.startsWith('/api/bridge/')) {
    return fail(res, 404, '这个旧操作入口已经下线了，请刷新画布页面后再用');
  }

  // 原生执行桥状态：前端顶栏和生成前预检用，只读查询，不会触发提交。
  if (pathname === '/api/native/points' && req.method === 'GET') {
    const detail = url.searchParams.get('detail') === '1';
    const fresh = url.searchParams.get('fresh') === '1';
    try {
      const info = await getNativeBridge(store).queryCredits({ detail, fresh });
      return json(res, 200, info);
    } catch (error) {
      const msg = cleanUserText(humanizeError(error)) || '暂时没查到豆包额度，稍后再试';
      return json(res, 200, { ok: false, mock: process.env.HERONBO_NATIVE_MOCK === '1', freeCount: null, creditNum: null, creditText: '积分', message: msg, checkedAt: Date.now() });
    }
  }

  if (pathname === '/api/native/status' && req.method === 'GET') {
    const refreshModels = url.searchParams.get('refreshModels') === '1';
    try {
      const st = await getNativeBridge(store).status({ refreshModels });
      return json(res, 200, { ...st, message: cleanUserText(st && st.message) || (st && st.ok ? '已连上豆包创作通道' : '还没连上豆包工作，先打开豆包工作') });
    } catch (error) {
      return json(res, 200, {
        ok: false,
        state: 'unreachable',
        mock: process.env.HERONBO_NATIVE_MOCK === '1',
        freeCount: null,
        message: cleanUserText(humanizeError(error)) || '还没连上豆包工作，先打开豆包工作',
      });
    }
  }

  if (pathname === '/api/native/refresh-models' && req.method === 'POST') {
    try {
      const result = await getNativeBridge(store).listModels({ force: true });
      const list = Array.isArray(result) ? result : (result && Array.isArray(result.models) ? result.models : []);
      return json(res, 200, {
        ok: true,
        count: list.length,
        source: (!Array.isArray(result) && result && result.source) || 'cache',
        models: list,
      });
    } catch (error) {
      const msg = cleanUserText(humanizeError(error)) || '模型清单刷新没成功，请稍后再试';
      return json(res, 502, { ok: false, error: msg, message: msg });
    }
  }


  // 模型清单：豆包原生档位 + 即梦画布 CLI + config.json 里配的外部渠道，前端下拉直接照这份渲染。
  if (pathname === '/api/models' && req.method === 'GET') {
    const config = store.getConfig() || {};
    const cliReady = Boolean(resolveCliExe());
    const force = url.searchParams.get('force') === '1';
    let nativeSt = null;
    try {
      nativeSt = await getNativeBridge(store).status({ refreshModels: force });
    } catch { nativeSt = null; }
    const doubaoAvailable = Boolean(process.env.HERONBO_NATIVE_MOCK === '1' || (nativeSt && nativeSt.ok) || cliReady);
    let dreamina = null;
    try {
      dreamina = await dreaminaCli.state();
    } catch (error) {
      dreamina = { installed: Boolean(dreaminaCli.findExe()), loggedIn: false, account: '', credits: 0, error: error.message, models: [] };
    }
    return json(res, 200, {
      ok: true,
      nativeAvailable: doubaoAvailable,
      nativeMock: process.env.HERONBO_NATIVE_MOCK === '1',
      ...modelCatalog(config, { doubaoAvailable, dreamina }),
    });
  }

  const uiPrefsFile = path.join(path.dirname(store.flagsFile), 'canvas-ui-prefs.json');
  if (pathname === '/api/ui-prefs' && req.method === 'GET') {
    const prefs = await readJson(uiPrefsFile, {});
    const safe = prefs && typeof prefs === 'object' && !Array.isArray(prefs) ? prefs : {};
    return json(res, 200, { ok: true, prefs: safe });
  }
  if (pathname === '/api/ui-prefs' && (req.method === 'POST' || req.method === 'PATCH')) {
    const body = await readJsonBody(req);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return json(res, 400, { ok: false, error: '偏好必须是对象' });
    const clean = {};
    for (const [k, v] of Object.entries(body)) {
      if (['__proto__', 'constructor', 'prototype'].includes(k)) continue;
      if (v === undefined) continue;
      clean[String(k).slice(0, 60)] = v;
    }
    if (JSON.stringify(clean).length > 262144) return json(res, 413, { ok: false, error: '偏好数据过大' });
    const curRaw = await readJson(uiPrefsFile, {});
    const cur = curRaw && typeof curRaw === 'object' && !Array.isArray(curRaw) ? curRaw : {};
    const next = { ...cur, ...clean };
    if (clean.views && typeof clean.views === 'object' && !Array.isArray(clean.views)) {
      next.views = { ...(cur.views && typeof cur.views === 'object' && !Array.isArray(cur.views) ? cur.views : {}), ...clean.views };
    }
    await fsp.mkdir(path.dirname(uiPrefsFile), { recursive: true });
    await writeJsonAtomic(uiPrefsFile, next);
    return json(res, 200, { ok: true, prefs: next });
  }

  if (pathname === '/api/config' && req.method === 'GET') {
    const config = store.getConfig();
    const agentProbe = await agentModelCapability(config);
    return json(res, 200, {
      config: {
        gateway: { baseUrl: config.gateway.baseUrl, apiKeySet: Boolean(config.gateway.apiKey || detectApiKey(ROOT)), apiKeyHint: maskKey(config.gateway.apiKey || detectApiKey(ROOT)) },
        gatewayStartScript: config.gatewayStartScript || '',
        doubaoMode: config.doubaoMode || 'doubaowork',
        canvasEntry: config.canvasEntry === 'manual' ? 'manual' : 'cdp',
        doubaoworkExe: config.doubaoworkExe || '',
        downloadDir: config.downloadDir,
        theme: config.theme,
        performanceMode: config.performanceMode,
        agentModel: config.agentModel || agentProbe.defaultModel || '',
        agentModels: agentProbe.models,
        agentModelSelectable: agentProbe.selectable,
        agentModelReason: agentProbe.reason,
        // 外部渠道：给设置页回填用，密钥只回一个「有没有」，不回原文。
        providers: listProviders(config).map(({ apiKey, ...rest }) => ({ ...rest, hasKey: Boolean(apiKey) })),
        dreaminaCreditCeiling: config.dreaminaCreditCeiling == null ? 50 : Number(config.dreaminaCreditCeiling) || 0,
        onboardSeen: store.getFlag('onboardSeen'),
      },
      paths: { data: store.dataDir, media: store.mediaDir },
      platform: process.platform,
    });
  }

  if (pathname === '/api/config' && req.method === 'PATCH') {
    const body = await readJsonBody(req);
    const patch = {};
    if (body.gateway && typeof body.gateway === 'object') {
      patch.gateway = {};
      if (typeof body.gateway.baseUrl === 'string') patch.gateway.baseUrl = body.gateway.baseUrl.trim().slice(0, 300) || 'http://127.0.0.1:9090';
      if (typeof body.gateway.apiKey === 'string' && body.gateway.apiKey !== '__KEEP__') patch.gateway.apiKey = body.gateway.apiKey.trim().slice(0, 300);
    }
    if (typeof body.gatewayStartScript === 'string') patch.gatewayStartScript = body.gatewayStartScript.trim().slice(0, 500);
    if (['doubaowork', 'external'].includes(body.doubaoMode)) patch.doubaoMode = body.doubaoMode;
    if (['cdp', 'manual'].includes(body.canvasEntry)) patch.canvasEntry = body.canvasEntry;
    if (typeof body.doubaoworkExe === 'string') patch.doubaoworkExe = body.doubaoworkExe.trim().slice(0, 500);
    if (typeof body.downloadDir === 'string' && body.downloadDir.trim()) patch.downloadDir = body.downloadDir.trim().slice(0, 500);
    if (body.theme === 'dark' || body.theme === 'light') patch.theme = body.theme;
    if (['auto', 'quality', 'speed'].includes(body.performanceMode)) patch.performanceMode = body.performanceMode;
    if (typeof body.agentModel === 'string') patch.agentModel = body.agentModel.trim().slice(0, 80);
    if (body.dreaminaCreditCeiling !== undefined) {
      const ceiling = Math.round(Number(body.dreaminaCreditCeiling));
      if (Number.isFinite(ceiling) && ceiling >= 0 && ceiling <= 5000) patch.dreaminaCreditCeiling = ceiling;
    }
    // 外部模型渠道：整份覆盖，不合规的渠道直接丢，不认识的字段不进配置。
    // 页面读不到密钥和接口路径（也不该回传），所以没传这两样的已有渠道沿用原来的值；
    // 密钥传空字符串就是明确要清空。
    if (Array.isArray(body.providers)) {
      const before = new Map(listProviders(store.getConfig()).map((item) => [item.id, item]));
      patch.providers = body.providers.map((raw) => {
        const clean = sanitizeProvider(raw);
        if (!clean) return null;
        const old = before.get(clean.id);
        if (!old) return clean;
        if (raw.apiKey === undefined) clean.apiKey = old.apiKey;
        if (raw.imagePath === undefined) clean.imagePath = old.imagePath;
        if (raw.videoPath === undefined) clean.videoPath = old.videoPath;
        return clean;
      }).filter(Boolean);
    }
    // 「首次使用向导看过了」：存到用户目录，换地址、换版本都不会再弹（见 store.setFlag）
    if (typeof body.onboardSeen === 'boolean') await store.setFlag('onboardSeen', body.onboardSeen);
    const config = await store.updateConfig(patch);
    return json(res, 200, { ok: true, onboardSeen: store.getFlag('onboardSeen'), config: { gateway: { baseUrl: config.gateway.baseUrl, apiKeySet: Boolean(config.gateway.apiKey) }, doubaoMode: config.doubaoMode, canvasEntry: config.canvasEntry === 'manual' ? 'manual' : 'cdp', theme: config.theme, agentModel: config.agentModel || '' } });
  }

  if (pathname === '/api/gateway/status' && req.method === 'GET') {
    const gateway = makeAgentGateway();
    const health = await gateway.health({ canvasId: String(url.searchParams.get('canvasId') || '') });
    if (health.ok) health.login = await gateway.loginStatus();
    return json(res, 200, { ...health, baseUrl: gateway.baseUrl });
  }

  if (pathname === '/api/gateway/open-admin' && req.method === 'POST') {
    const gateway = makeGateway();
    if (gateway.kind === 'doubaowork') {
      try {
        await gateway.show();
        return json(res, 200, { ok: true });
      } catch (error) {
        return fail(res, 502, error.message);
      }
    }
    if (!gateway.apiKey) return fail(res, 400, '还没有配置网关 API Key');
    const url = `${gateway.baseUrl}/admin?key=${encodeURIComponent(gateway.apiKey)}`;
    openWith('cmd.exe', ['/c', 'start', '', url]);
    return json(res, 200, { ok: true });
  }

  if (pathname === '/api/gateway/qr-login' && req.method === 'POST') {
    try {
      const result = await makeGateway().startQrLogin();
      return json(res, 200, result);
    } catch (error) {
      return fail(res, 502, error.message);
    }
  }

  if (pathname === '/api/gateway/qr-login' && req.method === 'GET') {
    try {
      const result = await makeGateway().pollQrLogin();
      return json(res, 200, result);
    } catch (error) {
      return fail(res, 502, error.message);
    }
  }

  if (pathname === '/api/media/import' && req.method === 'POST') {
    const body = await readJsonBody(req).catch(() => ({}));
    const rawFile = String(body.path || '').trim();
    if (!rawFile || !path.isAbsolute(rawFile)) {
      return json(res, 400, { ok: false, error: '请提供本机媒体文件的完整路径' });
    }
    const ext = path.extname(rawFile).toLowerCase();
    const allowedExt = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.mp4', '.mov', '.webm', '.mkv', '.mp3', '.wav', '.m4a']);
    if (!allowedExt.has(ext)) {
      return json(res, 400, { ok: false, error: '这个文件类型不支持导入，请选图片、视频或音频文件' });
    }
    try {
      const st = await fsp.stat(rawFile);
      if (!st.isFile()) throw new Error('不是文件');
    } catch {
      return json(res, 404, { ok: false, error: '文件不存在或已经被移走了' });
    }
    try {
      const asset = await store.importMediaFile(rawFile, {
        name: body.name ? String(body.name).trim().slice(0, 120) : undefined,
        source: 'workbench',
      });
      const pub = publicAsset(asset);
      return json(res, 200, { ok: true, id: asset.id, asset: pub, ...pub });
    } catch (error) {
      return json(res, 500, { ok: false, error: cleanUserText(error && error.message) || '文件读取没成功，换个位置再试' });
    }
  }

  if (pathname === '/api/gateway/launch' && req.method === 'POST') {
    const gateway = makeGateway();
    if (gateway.kind === 'doubaowork') {
      try {
        await gateway.show();
        return json(res, 200, { ok: true, message: '已打开豆包工作客户端，请在客户端里登录' });
      } catch (error) {
        return json(res, 200, { ok: false, message: error.message });
      }
    }
    const result = await launchGateway();
    return json(res, result.ok ? 200 : 400, result);
  }

  if (pathname === '/api/canvases' && req.method === 'GET') {
    return json(res, 200, { canvases: await store.listCanvases() });
  }

  if (pathname === '/api/canvases' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const canvas = await store.createCanvas(body.title || '未命名画布', {
      projectId: body.projectId,
      projectName: body.projectName,
      version: body.version,
    });
    return json(res, 200, { canvas });
  }

  const canvasMetaMatch = /^\/api\/canvases\/([a-z0-9-]{6,40})\/meta$/i.exec(pathname);
  if (canvasMetaMatch && req.method === 'GET') {
    const id = canvasMetaMatch[1];
    const canvas = await store.readCanvas(id);
    if (!canvas) return fail(res, 404, '画布不存在');
    return json(res, 200, {
      ok: true,
      id: canvas.id,
      title: canvas.title || '未命名画布',
      updatedAt: canvas.updatedAt || 0,
      nodeCount: (canvas.nodes || []).length,
      edgeCount: (canvas.edges || []).length,
      running: tasks.hasRunningForCanvas(id),
    });
  }

  const canvasMatch = /^\/api\/canvases\/([a-z0-9-]{6,40})$/i.exec(pathname);
  if (canvasMatch) {
    const id = canvasMatch[1];
    if (req.method === 'GET') {
      const canvas = await store.readCanvas(id);
      if (!canvas) return fail(res, 404, '画布不存在');
      // 节点里只有素材编号，封面和能播的预览在这补齐，老节点也能直接显示。
      for (const node of canvas.nodes || []) store.decorateAssets(node.assets);
      return json(res, 200, { canvas });
    }
    if (req.method === 'PUT') {
      const body = await readJsonBody(req, 24 * 1024 * 1024);
      const current = await store.readCanvas(id);
      if (!current) return fail(res, 404, '画布不存在');
      const viewOnly = body.nodes === undefined && body.edges === undefined && body.title === undefined;
      const base = Number(body.baseUpdatedAt) || 0;
      // 带旧时间戳保存时，磁盘上已经被别的 Agent 改过就先拦下，避免把别人的改动盖掉。
      if (!viewOnly && base && (current.updatedAt || 0) > base) {
        return json(res, 409, {
          error: '画布刚被别的地方改过，已刷新最新内容',
          conflict: true,
          updatedAt: current.updatedAt || 0,
        });
      }
      const canvas = await store.saveCanvas(id, body || {});
      if (!canvas) return fail(res, 404, '画布不存在');
      const decorated = JSON.parse(JSON.stringify(canvas));
      for (const node of decorated.nodes || []) store.decorateAssets(node.assets);
      return json(res, 200, { ok: true, updatedAt: canvas.updatedAt, canvas: decorated });
    }
    if (req.method === 'DELETE') {
      await store.deleteCanvas(id);
      return json(res, 200, { ok: true });
    }
  }

  if (pathname === '/api/upload' && req.method === 'POST') {
    return handleUpload(req, res);
  }

  if (pathname === '/api/gateway/reset-session' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const canvasId = String(body.canvasId || '');
    if (!canvasId) return fail(res, 400, '缺少画布');
    try {
      await makeAgentGateway().resetSession(canvasId);
      return json(res, 200, { ok: true });
    } catch (error) {
      return fail(res, 500, error.message);
    }
  }

  if (pathname === '/api/storyboard/parse' && req.method === 'POST') {
    // 只解析文案，不触发任何生成，随便试，不花积分。
    const body = await readJsonBody(req);
    const text = body && body.text ? String(body.text) : '';
    json(res, 200, { preamble: parsePreamble(text), shots: parseShots(text) });
    return;
  }

  // 把各镜头已经生成的首帧拼成一张分镜总览图，存成图片素材。
  if (pathname === '/api/storyboard/sheet' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const items = [];
    for (const it of Array.isArray(body.items) ? body.items : []) {
      const asset = store.getAsset(it.assetId);
      if (!asset) continue;
      items.push({
        file: store.assetPath(asset),
        label: it.label, duration: it.duration, narration: it.narration,
        w: asset.w, h: asset.h,
      });
    }
    if (!items.length) return fail(res, 400, '这些镜头还没有首帧图，先生成图片再拼总览');
    try {
      const result = await makeStoryboardSheet(store, items, { title: body.title });
      const asset = await store.saveMedia(result.buffer, {
        kind: 'image', mime: 'image/jpeg', derive: false,
        name: `${body.title || '分镜总览'}.jpg`, w: result.width, h: result.height,
      });
      return json(res, 200, { asset });
    } catch (error) {
      return fail(res, 500, `拼图失败：${error.message}`);
    }
  }

  // 画布 AI 对话记录：刷新页面或换设备打开同一张画布时，把之前聊过的拉回来。
  if (pathname === '/api/agent/history' && req.method === 'GET') {
    const canvasId = cleanCanvasId(url.searchParams.get('canvasId') || '');
    if (!canvasId) return fail(res, 400, '缺少画布');
    const messages = await agentChats.history(canvasId, 60);
    const sessionId = await agentChats.sessionId(canvasId);
    return json(res, 200, { ok: true, canvasId, messages, sessionId });
  }
  if (pathname === '/api/agent/history/clear' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const canvasId = cleanCanvasId(body.canvasId || '');
    if (!canvasId) return fail(res, 400, '缺少画布');
    await agentChats.clear(canvasId);
    return json(res, 200, { ok: true, canvasId });
  }

  if (pathname === '/api/agent/plan' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const goal = String(body.goal || '').trim().slice(0, 2000);
    const canvasKey = cleanCanvasId(body.canvasId);
    if (!goal) return fail(res, 400, '先写下你想做什么');
    if (tasks.hasRunningForCanvas(String(body.canvasId || ''))) {
      return fail(res, 409, '这个画布正在生成，先等它结束再用「与 AI 对话」：Agent 会占用豆包会话，中途插话会打断生成。');
    }
    const gateway = makeAgentGateway();
    const health = await gateway.health();
    if (!health.ok) {
      return fail(res, 502, health.mode === 'cli'
        ? (health.error || '豆包 CLI 不可用：先确认装好并登录')
        : health.mode === 'doubaowork'
          ? '豆包工作客户端没启动：点左侧「启动豆包工作」'
          : '连不上本机豆包网关：' + (health.error || '未知原因'));
    }
    if (health.login && health.login.known && health.login.loggedIn === false) {
      return fail(res, 503, health.mode === 'cli'
        ? '豆包 CLI 还没登录：在工作台里扫码登录一次'
        : health.mode === 'doubaowork'
          ? '豆包工作还没登录：点「打开豆包工作」后在客户端里扫码'
          : '豆包还没登录：点「扫码登录豆包」');
    }
    const context = Array.isArray(body.context && body.context.nodes)
      ? body.context.nodes.slice(0, 30).map((node) => ({
        id: String(node.id || '').slice(0, 40),
        title: String(node.title || '').slice(0, 60),
        kind: String(node.kind || '').slice(0, 20),
        prompt: String(node.prompt || '').slice(0, 240),
      }))
      : [];
    // 素材识别的真相源是磁盘上的画布文档：客户端只报 id/标题，素材明细在这里补齐。
    let canvasDoc = null;
    try { canvasDoc = await store.readCanvas(String(body.canvasId || '')); } catch { canvasDoc = null; }
    const nodeMap = new Map((((canvasDoc || {}).nodes) || []).map((node) => [String(node.id), node]));
    const assetBrief = (node) => (node && Array.isArray(node.assets) ? node.assets : []).slice(0, 6).map((asset) => ({
      kind: String(asset.kind || ''),
      name: String(asset.name || '').slice(0, 50),
      w: Number(asset.w) || 0,
      h: Number(asset.h) || 0,
      duration: Number(asset.duration) || 0,
    }));
    const subjectBrief = (node) => {
      if (!node || node.kind !== 'subject') return null;
      const subject = store.getSubject(String(node.subjectId || ''));
      if (!subject) return null;
      return { name: subject.name, images: (subject.assetIds || []).length, hasVoice: Boolean(subject.audioId) };
    };
    const describeNode = (raw) => {
      const docNode = nodeMap.get(String(raw.id || ''));
      const assets = assetBrief(docNode);
      const subject = subjectBrief(docNode);
      return {
        id: String(raw.id || '').slice(0, 40),
        title: String((docNode && docNode.title) || raw.title || '').slice(0, 60),
        kind: String((docNode && docNode.kind) || raw.kind || '').slice(0, 20),
        assets,
        subject,
        has: {
          image: assets.some((asset) => asset.kind === 'image'),
          video: assets.some((asset) => asset.kind === 'video'),
          audio: assets.some((asset) => asset.kind === 'audio'),
        },
      };
    };
    const mentionedRaw = (body.context && body.context.mentioned) || body.mentioned;
    const mentionedIds = Array.isArray(mentionedRaw)
      ? mentionedRaw.map((id) => String(id || '')).filter(Boolean).slice(0, 8)
      : [];
    const mentioned = mentionedIds
      .map((id) => nodeMap.get(id))
      .filter(Boolean)
      .map((node) => describeNode({ id: node.id, title: node.title, kind: node.kind }));
    // 画布上所有带素材的节点：让模型知道"手头有哪些素材可用"。
    const inventory = [...nodeMap.values()]
      .filter((node) => (node.assets || []).length || node.kind === 'subject')
      .slice(0, 20)
      .map((node) => {
        const brief = describeNode({ id: node.id, title: node.title, kind: node.kind });
        return {
          id: brief.id,
          title: brief.title,
          kind: brief.kind,
          assets: brief.assets,
          subject: brief.subject,
        };
      });
    const subjectList = store.listSubjects().slice(0, 12).map((subject) => ({
      id: subject.id,
      name: subject.name,
      images: (subject.assetIds || []).length,
      hasVoice: Boolean(subject.audioId),
    }));
    const selected = Array.isArray(body.context && body.context.selected)
      ? body.context.selected.slice(0, 8).map((node) => ({
        ...describeNode(node),
        prompt: String(node.prompt || '').slice(0, 1200),
        text: String(node.text || '').slice(0, 1200),
        ratio: String(node.ratio || '').slice(0, 12),
        params: node.params && typeof node.params === 'object' ? node.params : {},
        upstream: Array.isArray(node.upstream) ? node.upstream.slice(0, 8).map((name) => String(name).slice(0, 40)) : [],
      }))
      : [];
    const edgeList = Array.isArray(body.context && body.context.edges)
      ? body.context.edges.slice(0, 60).map((edge) => ({
        from: String(edge.from || '').slice(0, 40),
        to: String(edge.to || '').slice(0, 40),
      }))
      : [];
    const mode = ['prompt', 'plan', 'chat'].includes(body.mode) ? body.mode : 'plan';
    const planSystem = [
      '你是「HeronBo 豆包画布」的创作助理。你可以（a）把目标拆成新节点，或（b）直接改写用户选中的节点。',
      '只输出一个 JSON 对象，不要 Markdown、不要解释。',
      'JSON 结构：{"summary":"一句话说明","nodes":[{"key":"a","kind":"image","title":"首帧","prompt":"...","text":"","ratio":"16:9","ref":null}],"updates":[{"nodeId":"真实节点id","title":"可选新标题","prompt":"可选新提示词","text":"可选新文案"}],"autoRun":["a"]}',
      '规则：',
      '- kind 只能是 image / video / text。text 节点用 text 字段写文案；image/video 用 prompt 字段。',
      '- ref 指向上游节点的 key，只能引用数组里更早的节点；没有上游就 null。',
      '- 分镜类目标：先 image 首帧，再 video 镜头；视频 prompt 写清镜头运动、节奏、光线。',
      '- 节点数 1~6 个；提示词要具体、可直接给豆包用。',
      '- updates 只能引用「当前选中的节点」里给出的 nodeId，不要编造 id。',
      '- 提示词里引用参考素材名字时要**原样照抄**（例如 @晓艳1、@1四级真题详解+模拟预测），不要在 @ 与名字之间、名字中间加空格。',
      '- @名字 指的是画布上的某个节点（它带着具体素材，明细见「画布现有素材」的 assets）。用户用 @ 指定素材时，提示词里必须原样保留这个 @名字，不要改写成文件名或泛泛的描述。',
      '- 想用某个已有素材节点做参考：直接在 prompt 里写 @它的标题即可（画布会自动把它接成上游参考）；nodes 里的 ref 只能指向本次新建节点的 key，不能填已有节点 id。',
      '- 只能用「画布现有素材」「主体库」里真实存在的名字，不要编造素材名、不要写本地文件路径。',
      '- 用户说“改写/优化/润色/扩写这个提示词”“换个风格”“帮我写提示词”时：只输出 updates，nodes 留空数组。',
      '- 用户要新增内容时：输出 nodes；除非他明确要求，不要顺手改已有节点。',
      '- autoRun 填建议立即生成的节点 key（用户明确说“直接生成/出图/出片”时）；不确定就空数组。',
      '- 不要输出画布以外的内容。',
    ].join('\n');
    // 只出提示词：不建节点、不改画布，直接给 1~4 条可复制的提示词。
    const promptSystem = [
      '你是「HeronBo 豆包画布」的提示词写手。用户只要提示词，不要画布结构、不要建节点。',
      '只输出一个 JSON 对象，不要 Markdown、不要解释。',
      'JSON 结构：{"summary":"一句话说明","prompts":[{"title":"这条提示词的用途，≤8 字","kind":"image|video","prompt":"完整提示词正文"}]}',
      '规则：',
      '- prompts 给 1~4 条，每条都是可以直接粘进生成框、完整可用的中文一段式正文。',
      '- 正文里不要出现画幅 / 清晰度 / 时长 / 张数（这些由画布单独传参）。',
      '- 需要参考素材时用 @素材名 引用，名字必须来自「画布现有素材」「主体库」，不要编造、不要写文件路径。',
      '- 需要保持人物/商品一致时，写明「以参考图为准」，不要自己手写外观去覆盖参考图。',
      '- 每条 80~320 字，具体可拍，不要空话；不要输出参数表格或分点清单。',
      '- @名字 原样照抄，不要在 @ 与名字之间、名字中间加空格。',
    ].join('\n');
    // 自然对话：聊想法、问建议、看脚本，直接用人话回答，不强行套 JSON。
    const chatSystem = [
      '你是「HeronBo 豆包画布」里陪用户一起做短视频创作的搭档，懂四六级、考研、专升本课程的口播带货、分镜节奏、爆款开头和即梦 Seedream / Seedance 出图出片。',
      '用户跟你聊天、问建议、让你看脚本找问题、解释画布功能时，直接用自然、真诚的大白话回答，别端着、别说官话套话。',
      '格式用简短段落或清晰的数字编号，方便手机上扫一眼看完；不要输出 JSON，不要用代码块把整段话包起来，不要长篇大论。',
      '需要看画布上的卡片或参考图时，下面给了真实清单，只能用清单里真实存在的名字，绝不编造卡片名、素材名或文件路径。',
      '你不替用户扣费出图出片；如果用户想直接出图或出片，告诉他可以在输入框左侧滑块里挑好模型，或切到「出图 / 出片」模式一句话发起，确认后就会走豆包生成。',
    ].join('\n');
    const genSettings = cleanGenSettings(body.genSettings);
    const genSettingsBlock = genSettings
      ? `\n\n【用户当前创作设置】图片模型 ${genSettings.imageModel || '默认'}，视频模型 ${genSettings.videoModel || '默认'}，画幅 ${genSettings.ratio || '自动'}，清晰度 ${genSettings.quality || '默认'}，视频时长 ${genSettings.duration || '默认'} 秒，图片张数 ${genSettings.count || 1}。铺节点时尽量按这套偏好来。`
      : '';
    const system = (mode === 'prompt' ? promptSystem : (mode === 'chat' ? chatSystem : planSystem)) + genSettingsBlock;
    // 提示词 skill：选了具体 skill 就把它的口径整段喂进去；auto 给索引让模型自己套。
    const wantedSkill = skills.get(body.skill);
    const skillBlock = wantedSkill
      ? `\n\n【本次必须遵循的提示词 skill：${wantedSkill.name}】\n${wantedSkill.body}`
      : `\n\n【可选提示词 skill（按任务类型自行套用对应口径，不要在输出里提 skill 名字）】\n${skills.indexText()}`;
    const past = canvasKey ? await agentChats.history(canvasKey, 12) : [];
    const pastText = historyBlock(past, 8);
    const pastSession = canvasKey ? await agentChats.sessionId(canvasKey) : '';
    const user = [
      pastText ? `最近聊过的（只用来理解"刚才那个""它"指什么，不要重复回复）：\n${pastText}` : '',
      `目标：${goal}`,
      `用户用 @ 明确指定的节点：${JSON.stringify(mentioned)}`,
      `当前选中节点（可被 updates 改写）：${JSON.stringify(selected)}`,
      `画布全部节点：${JSON.stringify(context)}`,
      `画布现有素材（标题 + 素材明细）：${JSON.stringify(inventory)}`,
      `主体库：${JSON.stringify(subjectList)}`,
      `连线（from→to）：${JSON.stringify(edgeList)}`,
    ].filter(Boolean).join('\n');
    let raw;
    const chatStarted = Date.now();
    const chatModel = resolveChatModel(body);
    const charsIn = system.length + skillBlock.length + user.length;
    try {
      raw = await gateway.chat({
        messages: [{ role: 'system', content: system + skillBlock }, { role: 'user', content: user }],
        model: chatModel,
        json: mode !== 'chat',
        temperature: 0.7,
        canvasId: String(body.canvasId || ''),
        sessionId: pastSession,
      });
    } catch (error) {
      recordChat({ action: mode, canvasId: body.canvasId, model: chatModel, startedAt: chatStarted, charsIn, gateway, status: 'error', error: error.message });
      return fail(res, 502, error.message);
    }
    if (canvasKey && gateway.lastSessionId) await agentChats.setSession(canvasKey, gateway.lastSessionId).catch(() => {});
    recordChat({ action: mode, canvasId: body.canvasId, model: chatModel, startedAt: chatStarted, raw, charsIn, gateway });
    const knownNames = [...new Set([
      ...selected.flatMap((node) => node.upstream || []),
      ...context.map((node) => node.title),
      ...mentioned.map((node) => node.title),
      ...inventory.map((node) => node.title),
    ])].filter(Boolean);
    if (mode === 'prompt') {
      try {
        const result = normalizeAgentPrompts(raw);
        for (const item of result.prompts) {
          if (knownNames.length) item.prompt = normalizeMentions(item.prompt, knownNames);
        }
        if (canvasKey) {
          const reply = [result.summary, ...result.prompts.slice(0, 4).map((item) => `提示词：${item.title}`)].filter(Boolean).join('\n');
          await agentChats.appendTurn(canvasKey, goal, reply).catch(() => {});
        }
        return json(res, 200, { mode, summary: result.summary, prompts: result.prompts, chatModel, skill: wantedSkill ? wantedSkill.id : 'auto', raw: raw.slice(0, 4000) });
      } catch (error) {
        return json(res, 200, { mode, prompts: null, skill: wantedSkill ? wantedSkill.id : 'auto', error: error.message, raw: raw.slice(0, 4000) });
      }
    }
    if (mode === 'chat') {
      const say = String(raw || '').trim().replace(/^```(?:text|markdown)?\s*|\s*```$/g, '').trim() || '我在听，接着说你的想法。';
      if (canvasKey) await agentChats.appendTurn(canvasKey, goal, say).catch(() => {});
      return json(res, 200, { mode: 'chat', say, chatModel, skill: wantedSkill ? wantedSkill.id : 'auto' });
    }
    try {
      const plan = normalizeAgentPlan(raw, selected.map((node) => node.id));
      // 计划里的提示词同样洗一遍 @名字（素材名来自选中节点的上游 + 画布节点标题）。
      if (knownNames.length) {
        for (const update of plan.updates || []) {
          if (update.prompt) update.prompt = normalizeMentions(update.prompt, knownNames);
          if (update.text) update.text = normalizeMentions(update.text, knownNames);
        }
        for (const node of plan.nodes || []) {
          if (node.prompt) node.prompt = normalizeMentions(node.prompt, knownNames);
          if (node.text) node.text = normalizeMentions(node.text, knownNames);
        }
      }
      if (canvasKey) {
        const reply = [
          plan.summary,
          plan.nodes && plan.nodes.length ? `建了 ${plan.nodes.length} 个节点：${plan.nodes.map((item) => item.title).join('、')}` : '',
          plan.updates && plan.updates.length ? `改写了 ${plan.updates.length} 个节点` : '',
        ].filter(Boolean).join('\n');
        await agentChats.appendTurn(canvasKey, goal, reply).catch(() => {});
      }
      return json(res, 200, { mode, plan, chatModel, skill: wantedSkill ? wantedSkill.id : 'auto', raw: raw.slice(0, 4000) });
    } catch (error) {
      return json(res, 200, { mode, plan: null, skill: wantedSkill ? wantedSkill.id : 'auto', error: error.message, raw: raw.slice(0, 4000) });
    }
  }

  // 给外部 Agent / 脚本直接用的画布操作口：不经过模型，照着 ops 数组直接改画布。
  if (pathname === '/api/agent/ops' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const canvasId = String(body.canvasId || '');
    if (!canvasId) return fail(res, 400, '缺少画布');
    const rawOps = body.ops;
    const ops = Array.isArray(rawOps) ? rawOps : (rawOps && typeof rawOps === 'object' ? [rawOps] : null);
    if (!ops || !ops.length) return fail(res, 400, '缺少 ops 操作列表');
    const before = await store.readCanvas(canvasId).catch(() => null);
    if (!before) return fail(res, 404, '画布不存在');
    const allowRun = body.allowRun === true;
    const opsLogger = { warn: (...args) => logLine(...args) };
    const out = await applyCanvasOps({ store, tasks, doc: before, ops, allowRun, logger: opsLogger });
    const results = Array.isArray(out) ? out : [];
    const after = (await store.readCanvas(canvasId).catch(() => null)) || before;
    const changed = JSON.stringify(before.nodes || []) !== JSON.stringify(after.nodes || [])
      || JSON.stringify(before.edges || []) !== JSON.stringify(after.edges || []);
    return json(res, 200, {
      ok: true,
      canvasId,
      results,
      changed,
      canvas: summarizeCanvas(after, store),
      updatedAt: (after && after.updatedAt) || (before && before.updatedAt) || 0,
    });
  }

  // AI 直接动手：模型出操作 → 服务端执行 → 把结果喂回去，最多来回几轮。
  // 和 /api/agent/plan 的区别：plan 只把计划交给前端执行；这里真去改磁盘上的画布。
  if (pathname === '/api/agent/act' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const canvasId = String(body.canvasId || '');
    const goal = String(body.goal || '').trim().slice(0, 2000);
    if (!canvasId) return fail(res, 400, '缺少画布');
    if (!goal) return fail(res, 400, '先写一句你想让 AI 做什么');
    const before = await store.readCanvas(canvasId).catch(() => null);
    if (!before) return fail(res, 404, '画布不存在');
    const canvasKey = cleanCanvasId(canvasId);
    if (tasks.hasRunningForCanvas(canvasId)) {
      return fail(res, 409, '这个画布正在生成，先等它结束再让 AI 动手：Agent 会占用豆包会话，中途插话会打断生成。');
    }
    const gateway = makeAgentGateway();
    const health = await gateway.health();
    if (!health.ok) {
      return fail(res, 502, health.mode === 'cli'
        ? (health.error || '豆包 CLI 不可用：先确认装好并登录')
        : health.mode === 'doubaowork'
          ? '豆包工作客户端没启动：点左侧「启动豆包工作」'
          : '连不上本机豆包网关：' + (health.error || '未知原因'));
    }
    if (health.login && health.login.known && health.login.loggedIn === false) {
      return fail(res, 503, health.mode === 'cli'
        ? '豆包 CLI 还没登录：在工作台里扫码登录一次'
        : health.mode === 'doubaowork'
          ? '豆包工作还没登录：点「打开豆包工作」后在客户端里扫码'
          : '豆包还没登录：点「扫码登录豆包」');
    }
    const allowRun = body.allowRun === true;
    const maxRounds = Math.min(4, Math.max(1, Number(body.maxRounds) || 2));
    const models = modelCatalog(store.getConfig() || {}, { doubaoAvailable: true }).models;
    const modelLines = models.map((m) => `${m.id}（${m.kind === 'video' ? '视频' : '图片'}·${m.providerLabel}）`).join('、');
    const system = [
      '你是「HeronBo 豆包画布」的操作助手。用户提要求，你直接改画布上的节点、连线和参数。',
      opsGuide(),
      '可用模型（model 只能从这里挑）：' + modelLines,
      '这次' + (allowRun ? '允许' : '不允许') + '直接生成（不允许时 node.run 会被跳过，让用户自己点生成）。',
      cleanGenSettings(body.genSettings) ? '用户当前创作设置（新建节点优先按这里的模型、画幅、清晰度、时长来）：' + JSON.stringify(cleanGenSettings(body.genSettings)) : '',
    ].filter(Boolean).join('\n');
    let canvasView = summarizeCanvas(before, store);
    const transcript = [];
    const allResults = [];
    let finalSay = '';
    const past = canvasKey ? await agentChats.history(canvasKey, 12) : [];
    const pastText = historyBlock(past, 8);
    let sessionId = canvasKey ? await agentChats.sessionId(canvasKey) : '';
    const chatStarted = Date.now();
    const chatModel = resolveChatModel(body);
    const charsIn = system.length + goal.length;
    let rawAll = '';
    try {
      for (let round = 0; round < maxRounds; round += 1) {
        const last = transcript[transcript.length - 1];
        const user = [
          round === 0 && pastText ? `之前聊过的（只用来理解"刚才那个""它"指什么，不要重复回复）：\n${pastText}` : '',
          `用户目标：${goal}`,
          `画布现状：${JSON.stringify(canvasView)}`,
          last ? `上一轮你说：${last.say || '（没有话）'}` : '',
          last ? `上一轮操作结果：${JSON.stringify(last.results)}` : '',
        ].filter(Boolean).join('\n');
        let raw;
        try {
          raw = await gateway.chat({
            messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
            model: chatModel,
            temperature: 0.4,
            canvasId,
            sessionId,
          });
        } catch (error) {
          recordChat({ action: 'act', canvasId, model: chatModel, startedAt: chatStarted, charsIn, gateway, status: 'error', error: error.message });
          return fail(res, 502, error.message);
        }
        if (gateway.lastSessionId) {
          sessionId = gateway.lastSessionId;
          if (canvasKey) await agentChats.setSession(canvasKey, sessionId).catch(() => {});
        }
        rawAll = raw;
        const obj = parseLooseJson(raw);
        if (!obj) {
          recordChat({ action: 'act', canvasId, model: chatModel, startedAt: chatStarted, raw, charsIn, gateway, status: 'error', error: 'AI 没有返回有效的操作 JSON' });
          return fail(res, 502, 'AI 没有返回有效的操作 JSON，换个说法再试一次');
        }
        const say = String(obj.say || obj.summary || '').slice(0, 500);
        const ops = Array.isArray(obj.ops) ? obj.ops : [];
        if (say) finalSay = say;
        if (!ops.length) {
          transcript.push({ round: round + 1, say, results: [] });
          break;
        }
        const liveDoc = (await store.readCanvas(canvasId).catch(() => null)) || before;
        const out = await applyCanvasOps({ store, tasks, doc: liveDoc, ops, allowRun, logger: { warn: (...args) => logLine(...args) } });
        const roundResults = Array.isArray(out) ? out : [];
        transcript.push({ round: round + 1, say, results: roundResults });
        allResults.push(...roundResults);
        const afterRound = (await store.readCanvas(canvasId).catch(() => null)) || liveDoc;
        canvasView = summarizeCanvas(afterRound, store);
        if (obj.done !== false) break;
      }
    } catch (error) {
      recordChat({ action: 'act', canvasId, model: chatModel, startedAt: chatStarted, raw: rawAll, charsIn, gateway, status: 'error', error: error.message });
      return fail(res, 500, cleanUserText(error && error.message) || 'AI 操作没成功，换个说法再试一次');
    }
    recordChat({ action: 'act', canvasId, model: chatModel, startedAt: chatStarted, raw: rawAll || JSON.stringify(transcript), charsIn, gateway });
    const sayOut = finalSay || '已完成';
    if (canvasKey) await agentChats.appendTurn(canvasKey, goal, actSummary(sayOut, allResults)).catch(() => {});
    const after = (await store.readCanvas(canvasId).catch(() => null)) || before;
    const changed = JSON.stringify(before.nodes || []) !== JSON.stringify(after.nodes || [])
      || JSON.stringify(before.edges || []) !== JSON.stringify(after.edges || []);
    return json(res, 200, {
      ok: true,
      say: sayOut,
      results: allResults,
      changed,
      rounds: transcript.length,
      canvas: summarizeCanvas(after, store),
      chatModel,
    });
  }

  // 单条提示词改写：生成面板上「用 skill 优化」按钮走这里，不建节点、不动画布结构。
  if (pathname === '/api/agent/rewrite' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const prompt = String(body.prompt || '').trim().slice(0, 4000);
    if (!prompt) return fail(res, 400, '提示词不能为空');
    const kind = body.kind === 'video' ? 'video' : 'image';
    if (tasks.hasRunningForCanvas(String(body.canvasId || ''))) {
      return fail(res, 409, '这个画布正在生成，等它结束再优化提示词（优化会占用豆包会话）。');
    }
    const gateway = makeAgentGateway();
    const health = await gateway.health();
    if (!health.ok) {
      return fail(res, 502, health.mode === 'cli'
        ? (health.error || '豆包 CLI 不可用：先确认装好并登录')
        : health.mode === 'doubaowork'
          ? '豆包工作客户端没启动：点左侧「启动豆包工作」'
          : '连不上本机豆包网关：' + (health.error || '未知原因'));
    }
    if (health.login && health.login.known && health.login.loggedIn === false) {
      return fail(res, 503, health.mode === 'cli'
        ? '豆包 CLI 还没登录：在工作台里扫码登录一次'
        : health.mode === 'doubaowork'
          ? '豆包工作还没登录：点「打开豆包工作」后在客户端里扫码'
          : '豆包还没登录：点「扫码登录豆包」');
    }
    const wantedSkill = skills.get(body.skill);
    const system = [
      '你是提示词编辑，负责把用户给的提示词改写成可直接投喂生成模型的一条中文提示词。',
      '只输出改写后的正文：一整段（首尾不要引号）、不分点、不加小标题、不解释、不写“以下是”。',
      `目标类型：${kind === 'video' ? '视频（首帧图或参考素材已经给模型，动作/运镜/节奏要写清）' : '图片（Seedream 出图）'}。`,
      '画幅、清晰度、时长、张数不要写进正文——程序会单独传这些参数，写进去只会打架。',
      '保留原文里已经正确的 @素材名 和具体设定，不要自己新增素材、不要编造文件名。',
      wantedSkill
        ? `【必须遵循的提示词 skill：${wantedSkill.name}】\n${wantedSkill.body}`
        : `【按任务类型套用下面 skill 的口径】\n${skills.indexText()}`,
    ].join('\n');
    const contextLines = [];
    if (body.title) contextLines.push('节点标题：' + String(body.title).slice(0, 60));
    if (Array.isArray(body.upstream) && body.upstream.length) {
      contextLines.push('可用参考素材：' + body.upstream.slice(0, 8).map((name) => String(name).slice(0, 40)).join('、'));
    }
    if (body.note) contextLines.push('用户补充要求：' + String(body.note).slice(0, 400));
    const user = (contextLines.length ? contextLines.join('\n') + '\n\n' : '') + '原提示词：\n' + prompt;
    let raw;
    const chatStarted = Date.now();
    const chatModel = resolveChatModel(body);
    const charsIn = system.length + user.length;
    try {
      raw = await gateway.chat({
        messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
        model: chatModel,
        json: false,
        temperature: 0.6,
        canvasId: String(body.canvasId || ''),
      });
    } catch (error) {
      recordChat({ action: 'rewrite', canvasId: body.canvasId, model: chatModel, startedAt: chatStarted, charsIn, gateway, status: 'error', error: error.message });
      return fail(res, 502, error.message);
    }
    recordChat({ action: 'rewrite', canvasId: body.canvasId, model: chatModel, startedAt: chatStarted, raw, charsIn, gateway });
    const cleaned = normalizeMentions(cleanPromptText(raw), body.upstream);
    if (!cleaned) return fail(res, 502, '模型没有返回可用的提示词');
    return json(res, 200, { prompt: cleaned, skill: wantedSkill ? wantedSkill.id : 'auto' });
  }

  // 消耗账本：最近的调用明细 + 汇总，给「设置 → 消耗记录」用。
  if (pathname === '/api/ledger' && req.method === 'GET') {
    const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get('limit')) || 200));
    const rows = ledger.recent(limit);
    return json(res, 200, { rows, summary: ledger.summary(rows), path: ledger.file });
  }

  if (pathname === '/api/skills' && req.method === 'GET') {
    return json(res, 200, { skills: skills.list() });
  }

  // 点数预估表：默认值 + 用户在 config.json 里的覆盖
  if (pathname === '/api/pricing' && req.method === 'GET') {
    const custom = (store.getConfig() || {}).pricing || {};
    const merged = {
      note: custom.note || DEFAULT_PRICING.note,
      image: {
        perSheet: { ...DEFAULT_PRICING.image.perSheet, ...(custom.image && custom.image.perSheet) },
        modelFactor: { ...DEFAULT_PRICING.image.modelFactor, ...(custom.image && custom.image.modelFactor) },
      },
      video: {
        perSecond: {
          ...DEFAULT_PRICING.video.perSecond,
          ...(custom.video && custom.video.perSecond),
        },
      },
    };
    return json(res, 200, { pricing: merged });
  }

  if (pathname === '/api/generate' && req.method === 'POST') {
    const body = await readJsonBody(req).catch(() => ({}));
    const config = store.getConfig() || {};
    const rawParams = body.params && typeof body.params === 'object' && !Array.isArray(body.params) ? body.params : {};
    const pickField = (key) => (body[key] !== undefined ? body[key] : rawParams[key]);
    const prompt = String(body.prompt || '').trim().slice(0, 8000);
    if (!prompt) return fail(res, 400, '先写一句想要生成的提示词');

    const rawModel = String(pickField('model') || '').trim().slice(0, 120);
    const modelRef = resolveModel(rawModel, config);
    const extModelSpec = modelRef.external && Array.isArray(modelRef.provider.models)
      ? (modelRef.provider.models.find((m) => m.id === modelRef.model || m.label === modelRef.model) || null)
      : null;
    const kind = body.kind === 'video' || rawParams.kind === 'video'
      ? 'video'
      : (body.kind === 'image' || rawParams.kind === 'image'
        ? 'image'
        : ((extModelSpec && extModelSpec.kind) || modelRef.kind || 'image') === 'video' ? 'video' : 'image');
    const confirmed = body.confirmed === true;

    // 主体参考：只取图片/视频参考图，主体音色（audioId）与任何音频素材一律不放进参考列表。
    const rawSubjectIds = Array.isArray(body.subjectIds) ? body.subjectIds : (Array.isArray(rawParams.subjectIds) ? rawParams.subjectIds : []);
    const subjectIds = [];
    const subjectNames = [];
    const subjectRefs = [];
    for (const sidRaw of rawSubjectIds.slice(0, 12)) {
      const sid = String(sidRaw || '').trim();
      if (!sid || subjectIds.includes(sid)) continue;
      const subject = store.getSubject(sid);
      if (!subject) continue;
      subjectIds.push(sid);
      subjectNames.push(String(subject.name || '主体'));
      for (const assetIdRaw of Array.isArray(subject.assetIds) ? subject.assetIds : []) {
        const assetId = String(assetIdRaw || '').trim();
        const asset = assetId ? store.getAsset(assetId) : null;
        if (!asset || asset.kind === 'audio' || (subject.audioId && asset.id === subject.audioId)) continue;
        if (!subjectRefs.includes(asset.id)) subjectRefs.push(asset.id);
      }
    }

    const explicitRefs = Array.isArray(body.refAssetIds) ? body.refAssetIds : (Array.isArray(rawParams.refAssetIds) ? rawParams.refAssetIds : []);
    const extraRefs = Array.isArray(body.extraRefAssetIds) ? body.extraRefAssetIds : [];
    const rawCandidateRefs = [...explicitRefs, ...extraRefs, ...subjectRefs];
    const videoRefMode = (kind === 'video' && String(pickField('videoRefMode') || '') === 'first_last') ? 'first_last' : 'omni';
    let candidateRefs = rawCandidateRefs;
    let firstLastSkipped = 0;
    if (videoRefMode === 'first_last') {
      const keptIds = [];
      const seen = new Set();
      for (const raw of rawCandidateRefs) {
        const id = String(raw || '').trim();
        if (!id || seen.has(id)) continue;
        const a = store.getAsset(id);
        if (a && (a.kind === 'video' || a.kind === 'audio')) continue;
        seen.add(id);
        if (keptIds.length < 2) keptIds.push(id);
      }
      const keepSet = new Set(keptIds);
      candidateRefs = rawCandidateRefs.filter((raw) => keepSet.has(String(raw || '').trim()));
      const allUniqueCount = new Set(rawCandidateRefs.map((x) => String(x || '').trim()).filter(Boolean)).size;
      firstLastSkipped = Math.max(0, allUniqueCount - keptIds.length);
    }

    const warnings = [];
    if (videoRefMode === 'first_last' && firstLastSkipped > 0) {
      warnings.push(`首尾帧模式只带前 2 张以内的图片（第 1 张首帧、第 2 张尾帧），其余 ${firstLastSkipped} 个参考这次没带`);
    }
    let normalized = null;
    let effectiveModelId = modelRef.model || rawModel;
    let modelLabel = '';
    let hasQualityParam = false;
    let ratio = String(pickField('ratio') || 'auto').trim() || 'auto';
    let quality = String(pickField('quality') || '').trim();
    let count = Number(pickField('count'));
    count = Number.isInteger(count) && count >= 1 && count <= 8 ? count : 1;
    let duration = Number(pickField('duration'));
    const transparent = Boolean(pickField('transparent'));
    let refAssetIds = [];

    if (modelRef.external) {
      const extQualities = extModelSpec && Array.isArray(extModelSpec.qualities) ? extModelSpec.qualities : [];
      hasQualityParam = extQualities.length > 0;
      if (quality && extQualities.length) {
        const hit = extQualities.find((q) => String(q).toUpperCase() === quality.toUpperCase());
        quality = hit || extQualities[0];
      } else if (!hasQualityParam) {
        quality = '';
      } else {
        quality = extQualities[0];
      }
      if (hasQualityParam) quality = quality.toUpperCase();
      modelLabel = (extModelSpec && (extModelSpec.label || extModelSpec.id)) || modelRef.model;
      duration = Number.isFinite(duration) && duration > 0 ? Math.min(30, Math.max(4, Math.round(duration))) : (kind === 'video' ? 10 : 5);
      for (const raw of candidateRefs) {
        const id = String(raw || '').trim();
        const asset = store.getAsset(id);
        if (!id || refAssetIds.includes(id) || (asset && asset.kind === 'audio')) continue;
        refAssetIds.push(id);
        if (refAssetIds.length >= 8) break;
      }
    } else {
      normalized = normalizeGenerateParams({
        kind,
        model: rawModel || modelRef.model,
        ratio: pickField('ratio'),
        quality: pickField('quality'),
        count: pickField('count'),
        duration: pickField('duration'),
        transparent: pickField('transparent'),
        refAssetIds: [], // 参考素材在下面按契约顺序合并并套用同一套上限
      }, { getAsset: (id) => store.getAsset(id) });
      effectiveModelId = normalized.model;
      modelLabel = normalized.modelLabel;
      hasQualityParam = Boolean(normalized.hasQualityParam);
      ratio = normalized.ratio;
      quality = hasQualityParam ? normalized.quality : '';
      count = normalized.count || 1;
      duration = kind === 'video' ? (normalized.duration || 10) : (Number(pickField('duration')) || 10);
      for (const w of Array.isArray(normalized.warnings) ? normalized.warnings : []) {
        if (!w || String(w).includes('没有清晰度选项')) continue;
        warnings.push(String(w));
      }
      if (!hasQualityParam) warnings.unshift('该模型没有清晰度选项，将用模型默认清晰度');

      const limits = refLimitsFor(normalized.modelInfo || effectiveModelId) || { maxImages: 30, maxVideos: 3, maxTotal: 30 };
      const maxTotal = Number(limits.maxTotal) || 30;
      const maxImages = limits.maxImages == null ? maxTotal : Number(limits.maxImages);
      const maxVideos = limits.maxVideos == null ? 0 : Number(limits.maxVideos);
      let usedImages = 0;
      let usedVideos = 0;
      let overCap = 0;
      let usedAudios = 0;
      for (const raw of candidateRefs) {
        const id = String(raw || '').trim();
        if (!id || !/^[A-Za-z0-9_-]{1,80}$/.test(id) || refAssetIds.includes(id)) continue;
        const asset = store.getAsset(id);
        if (asset && asset.kind === 'audio') {
          if (kind === 'video' && usedAudios < 3 && refAssetIds.length < maxTotal) {
            usedAudios += 1;
            refAssetIds.push(id);
          }
          continue;
        }
        if (asset && asset.kind === 'video') {
          if (kind === 'image' || usedVideos >= maxVideos || refAssetIds.length >= maxTotal) { overCap += 1; continue; }
          usedVideos += 1;
        } else {
          if (usedImages >= maxImages || refAssetIds.length >= maxTotal) { overCap += 1; continue; }
          usedImages += 1;
        }
        refAssetIds.push(id);
      }
      if (overCap > 0) warnings.push(`参考素材最多放 ${maxTotal} 个，超出的 ${overCap} 个已略过`);
    }

    let textUpstreamBlock = '';
    if (body.canvasId && body.nodeId) {
      try {
        const tDoc = await store.readCanvas(String(body.canvasId));
        const fromIds = (tDoc?.edges || []).filter((e) => e && e.to === String(body.nodeId)).map((e) => String(e.from));
        const texts = [];
        for (const fid of fromIds) {
          const un = (tDoc?.nodes || []).find((n) => n && n.id === fid);
          if (!un) continue;
          const t = String(un.text || un.content || un.prompt || '').trim();
          if (t && !texts.includes(t)) texts.push(t.slice(0, 1500));
        }
        if (texts.length) textUpstreamBlock = '\n\n参考文案（来自连线文本便签）：\n' + texts.join('\n');
      } catch {}
    }
    let finalPrompt = (subjectNames.length
      ? prompt + '\n\n主体：' + subjectNames.join('、') + '（严格保持该主体的外观 / 长相 / 服饰一致，见参考图）'
      : prompt) + textUpstreamBlock;
    if (videoRefMode === 'first_last') {
      if (refAssetIds.length === 0) {
        warnings.unshift('首尾帧模式需要至少 1 张图片当首帧，先把图片卡连过来或加进参考');
      } else {
        finalPrompt += refAssetIds.length > 1
          ? '\n\n首尾帧约束：严格以第1张参考图作为视频第 0 秒首帧画面，以第2张参考图作为视频最后一帧尾帧画面，中间运动自然过渡。'
          : '\n\n首尾帧约束：严格以第1张参考图作为视频第 0 秒首帧画面，画面从这张图的构图自然起幅运动。';
      }
    }
    const qualityLabel = hasQualityParam ? String(quality || '').toUpperCase() : '';

    // 视频挂了声音参考时，不走画布原生直连（原生画布不收音频），自动改走豆包对话 video_generation 通道。
    const audioCandidateSet = new Set();
    const rawAudioIds = Array.isArray(body.audioRefAssetIds)
      ? body.audioRefAssetIds
      : (Array.isArray(rawParams.audioRefAssetIds) ? rawParams.audioRefAssetIds : []);
    const registerAudioId = (rawId) => {
      const id = String(rawId || '').trim();
      if (!id || audioCandidateSet.has(id)) return;
      const asset = store.getAsset(id);
      if (asset && asset.kind === 'audio') audioCandidateSet.add(id);
    };
    candidateRefs.forEach(registerAudioId);
    rawAudioIds.forEach(registerAudioId);
    if (kind === 'video' && !modelRef.external) {
      const bodyCanvasId = String(body.canvasId || '').trim();
      const bodyNodeId = String(body.nodeId || '').trim();
      if (bodyCanvasId && bodyNodeId) {
        try {
          const cDoc = await store.readCanvas(bodyCanvasId);
          if (cDoc) {
            const fromIds = (cDoc.edges || []).filter((e) => e && e.to === bodyNodeId).map((e) => String(e.from));
            for (const fid of fromIds) {
              const upNode = (cDoc.nodes || []).find((n) => n && n.id === fid);
              if (!upNode) continue;
              const upAssets = Array.isArray(upNode.assets) ? upNode.assets : [];
              const activeUp = upAssets.find((a) => a && a.id && String(a.id) === String(upNode.activeAssetId)) || upAssets[0];
              if (activeUp && (activeUp.kind === 'audio' || String(activeUp.mime || '').startsWith('audio/'))) {
                registerAudioId(activeUp.id);
              }
            }
          }
        } catch {}
      }
    }
    if (videoRefMode === 'first_last') audioCandidateSet.clear();
    const hasAudioRef = kind === 'video' && !modelRef.external && audioCandidateSet.size > 0;
    const audioRefIds = hasAudioRef ? Array.from(audioCandidateSet).slice(0, 3) : [];
    const checkDialogCliReady = () => {
      const exe = resolveCliExe();
      if (!exe || !fs.existsSync(exe)) {
        return '这台电脑没找到豆包命令行程序，暂时没法提交这次生成。可以先去工作台「设置」里检查豆包命令行。';
      }
      try {
        const acc = JSON.parse(fs.readFileSync(path.join(process.env.LOCALAPPDATA || '', 'doubao_cli', 'doubao-cli-pc-login', 'account'), 'utf8'));
        if (!acc || !acc.user_id) throw new Error('no uid');
      } catch {
        return '豆包还没登录账号，暂时没法提交这次生成。请先去工作台「设置」里登录豆包。';
      }
      return '';
    };
    if (hasAudioRef) {
      const cliErr = checkDialogCliReady();
      if (cliErr) warnings.push(cliErr);
    }

    // 未确认（缺失、false、0、1、字符串 'true' 等一律算未确认）：只返回预检，不建任务、不改画布、不提交桥。
    if (!confirmed) {
      let st = null;
      if (!modelRef.external) {
        if (process.env.HERONBO_NATIVE_MOCK === '1') {
          st = { ok: true, mock: true, freeCount: 10 };
        } else {
          try { st = await getNativeBridge(store).status({ refreshModels: false }); } catch { st = null; }
          if (!hasAudioRef && st && st.ok === false) warnings.push(st.message ? cleanUserText(st.message) : '还没连上豆包工作，确认前请先打开豆包工作');
        }
      }
      const isMock = process.env.HERONBO_NATIVE_MOCK === '1' || Boolean(st && st.mock);
      let costText = '外部渠道按它自己的计费规则扣费，确认后才会提交';
      if (!modelRef.external) {
        if (isMock) {
          costText = kind === 'video' ? '演示模式：本机模拟出片，不会扣豆包次数' : '演示模式：本机模拟出图，不会扣豆包次数';
        } else if (kind === 'video' && hasAudioRef) {
          costText = dialogUsageCost({ model: effectiveModelId, quality, duration, ratio }, config.pricing).costText;
        } else if (kind === 'video') {
          const freeCount = st && st.freeCount != null ? Number(st.freeCount) : null;
          costText = freeCount != null
            ? `预计消耗 1 次视频生成次数（当前剩 ${freeCount} 次免费次数）`
            : '视频生成按豆包页面规则扣次数，确认后才会提交';
        } else {
          costText = '图片生成按豆包页面规则计次或扣点数，确认后才会提交';
        }
      }
      if (modelRef.providerId === 'jimeng-cli') {
        if (process.env.HERONBO_NATIVE_MOCK === '1') {
          costText = '演示模式：模拟走即梦积分流程，不扣积分也不扣豆包次数';
        } else {
          costText = '走即梦官方积分：按即梦规则扣积分（单次超过设定上限会先停下问你），不扣豆包次数';
          try {
            const djSt = await dreaminaCli.state(false);
            if (djSt && !djSt.loggedIn) warnings.push('即梦积分账号还没登录或登录已过期，请先登录即梦账号');
            if (videoRefMode === 'first_last' && djSt && Array.isArray(djSt.models)) {
              const djM = djSt.models.find((m) => m && m.id === modelRef.fullId);
              if (djM && Array.isArray(djM.modes) && djM.modes.length && !djM.modes.includes('first_last_frame')) {
                warnings.push('当前选的即梦模型不支持首尾帧，换个带首尾帧的模型或切回全能参考');
              }
            }
          } catch {}
        }
      }
      return json(res, 200, {
        needConfirm: true,
        preview: {
          kind,
          model: modelRef.external ? modelRef.fullId : effectiveModelId,
          modelLabel: modelLabel || effectiveModelId,
          ratio,
          quality,
          qualityLabel,
          hasQualityParam,
          duration: kind === 'video' ? duration : (Number(duration) || 10),
          count: kind === 'image' ? count : 1,
          transparent,
          videoRefMode,
          audioRefIds: audioRefIds.slice(),
          refCount: refAssetIds.length,
          refAssetIds: refAssetIds.slice(),
          subjectIds: subjectIds.slice(),
          subjectNames: subjectNames.slice(),
          warnings,
          freeCount: st && st.freeCount != null ? st.freeCount : (isMock ? 10 : null),
          mock: isMock,
          billingMode: (hasAudioRef && kind === 'video' && !modelRef.external && !isMock) ? 'usage_plan' : '',
          usagePoints: (hasAudioRef && kind === 'video' && !modelRef.external)
            ? dialogUsageCost({ model: effectiveModelId, quality, duration, ratio }, config.pricing).points
            : 0,
          costText,
        },
      });
    }

    const useCliFallback = !modelRef.external
      && String(body.engine || '').trim().toLowerCase() === 'cli'
      && (String(config.generator || '').trim().toLowerCase() === 'cli' || config.allowCliFallback === true);
    const targetEngine = hasAudioRef ? 'cli' : (modelRef.external ? 'provider' : (useCliFallback ? 'cli' : 'native'));
    const taskModel = modelRef.external ? modelRef.fullId : effectiveModelId;

    if (hasAudioRef) {
      const cliErr = checkDialogCliReady();
      if (cliErr) return json(res, 502, { ok: false, error: cliErr, message: cliErr });
    }
    if (videoRefMode === 'first_last' && refAssetIds.length < 1) {
      const msg = '首尾帧模式需要至少 1 张图片当首帧，先把图片卡连过来或加进参考再生成';
      return json(res, 400, { ok: false, error: msg, message: msg });
    }
    if (videoRefMode === 'first_last' && modelRef.providerId === 'jimeng-cli') {
      let unsupportedMsg = '';
      try {
        const djSt2 = await dreaminaCli.state(false);
        const djM2 = (djSt2 && Array.isArray(djSt2.models) ? djSt2.models : []).find((m) => m && m.id === modelRef.fullId);
        if (djM2 && Array.isArray(djM2.modes) && djM2.modes.length && !djM2.modes.includes('first_last_frame')) {
          unsupportedMsg = '当前选的即梦模型不支持首尾帧，请换个带首尾帧的模型，或切回全能参考';
        }
      } catch {}
      if (unsupportedMsg) return json(res, 400, { ok: false, error: unsupportedMsg, message: unsupportedMsg });
    }

    if (targetEngine === 'native' && process.env.HERONBO_NATIVE_MOCK !== '1') {
      let nativeSt = null;
      try { nativeSt = await getNativeBridge(store).status({ refreshModels: false }); } catch { nativeSt = null; }
      if (!nativeSt || nativeSt.ok !== true) {
        const msg = '豆包没打开或没连上，先打开豆包工作再来点生成';
        return json(res, 502, { ok: false, error: msg, message: msg });
      }
    }

    // 确认后：先确保有承接节点（nodeId 为空或在画布上找不到时自动补建），再交统一任务调度。
    let canvasId = String(body.canvasId || '').trim();
    let doc = canvasId ? await store.readCanvas(canvasId).catch(() => null) : null;
    if (!doc) {
      doc = await store.createCanvas(prompt.slice(0, 20) || '画布生成');
      canvasId = doc.id;
    }
    const wantedNodeId = String(body.nodeId || '').trim();
    let targetNode = wantedNodeId ? (doc.nodes || []).find((n) => n.id === wantedNodeId) : null;
    const taskNodeId = targetNode
      ? targetNode.id
      : (/^[A-Za-z0-9_-]{4,60}$/.test(wantedNodeId) ? wantedNodeId : 'n' + crypto.randomBytes(6).toString('hex'));
    const size = sizeForRatio(ratio, 300);
    const nodeParams = {
      model: modelRef.external ? modelRef.fullId : effectiveModelId,
      ratio,
      quality: hasQualityParam ? quality : '',
      count: kind === 'image' ? count : 1,
      duration: kind === 'video' ? duration : (Number(duration) || 10),
      transparent,
      videoRefMode: kind === 'video' ? videoRefMode : 'omni',
    };
    const keepNodeModel = body.keepNodeModel === true;
    const persistModel = String(body.nativeModelId || (targetNode && targetNode.params && targetNode.params.model) || 'seedream_5.5');
    if (targetNode) {
      targetNode.kind = kind;
      targetNode.prompt = prompt;
      if (!keepNodeModel) targetNode.ratio = ratio;
      targetNode.params = keepNodeModel
        ? { ...(targetNode.params || {}), ratio: targetNode.ratio || ratio, model: persistModel }
        : { ...(targetNode.params || {}), ...nodeParams };
      if (body.subjectIds !== undefined || rawParams.subjectIds !== undefined) targetNode.subjectIds = subjectIds.slice();
      targetNode.status = 'queued';
      targetNode.statusText = '排队准备中…';
      targetNode.updatedAt = Date.now();
    } else {
      const rightEdge = doc.nodes && doc.nodes.length
        ? Math.max(...doc.nodes.map((n) => (Number(n.x) || 0) + (Number(n.w) || 300)))
        : 0;
      targetNode = {
        id: taskNodeId,
        kind,
        title: prompt.slice(0, 16) || (kind === 'video' ? '视频生成' : '图片生成'),
        x: doc.nodes && doc.nodes.length ? rightEdge + 80 : 120,
        y: 120,
        w: size.w,
        h: size.h,
        prompt,
        text: '',
        ratio,
        params: keepNodeModel ? { ...nodeParams, model: persistModel } : nodeParams,
        activeAssetId: '',
        tool: '',
        projectTag: String(body.projectTag || rawParams.projectTag || '').slice(0, 80),
        subjectIds: subjectIds.slice(),
        status: 'queued',
        statusText: '排队准备中…',
        assets: [],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      doc.nodes.push(targetNode);
    }
    await store.saveCanvas(canvasId, doc);

    let first = null;
    try {
      first = tasks.create({
        engine: targetEngine,
        confirmed: true,
        kind,
        prompt: finalPrompt,
        model: taskModel,
        ratio,
        quality: nodeParams.quality,
        count: kind === 'image' ? count : 1,
        duration: nodeParams.duration,
        transparent,
        videoRefMode,
        refAssetIds: refAssetIds.slice(),
        audioRefIds: audioRefIds.slice(),
        dialogRefAssetIds: hasAudioRef ? refAssetIds.slice() : [],
        subjectIds: subjectIds.slice(),
        tool: '',
        toolParams: {},
        canvasId,
        nodeId: targetNode.id,
        resultNodeId: targetNode.id,
        outputNodeId: targetNode.id,
        paramsSnapshot: {
          model: taskModel,
          ratio,
          quality: nodeParams.quality,
          count: kind === 'image' ? count : 1,
          duration: nodeParams.duration,
          transparent,
          videoRefMode,
          refAssetIds: refAssetIds.slice(),
          audioRefIds: audioRefIds.slice(),
          subjectIds: subjectIds.slice(),
          tool: '',
          toolParams: {},
        },
      });
    } catch (error) {
      const msg = cleanUserText(error && error.message) || '提交生成没成功，请稍后再试';
      return json(res, error && error.status >= 400 && error.status < 600 ? error.status : 500, { ok: false, error: msg, message: msg });
    }

    const created = first && Array.isArray(first.batch)
      ? first.batch.slice()
      : (first && Array.isArray(first.batchTasks) ? first.batchTasks.slice() : (first ? [first] : []));
    if (!created.length) {
      const msg = '提交生成没成功，请稍后再试';
      return json(res, 500, { ok: false, error: msg, message: msg });
    }

    return json(res, 200, {
      ok: true,
      task: tasks.publicView(first),
      tasks: created.map((t) => tasks.publicView(t)),
      engine: targetEngine,
      nodeId: targetNode.id,
      canvasId,
    });
  }

  // 节点工具统一入口：两段确认、源素材/蒙版/几何校验、右侧结果节点与原生任务都走 canvas_tools。
  if (pathname === '/api/node/tool' && req.method === 'POST') {
    const body = await readJsonBody(req).catch(() => ({}));
    try {
      const result = await runNodeTool({
        ...body,
        store,
        tasks,
        confirmed: body.confirmed === true,
      });
      return json(res, 200, result);
    } catch (error) {
      const payload = nodeToolErrorPayload(error, console);
      return json(res, payload.status, payload.body);
    }
  }

  if (pathname === '/api/collect' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const kind = body.kind === 'video' ? 'video' : 'image';
    const gateway = makeGateway();
    const health = await gateway.health();
    if (!health.ok) return fail(res, 502, '豆包工作客户端没启动：先启动客户端再取回');
    if (!gateway.collect) return fail(res, 400, '当前网关不支持取回结果');
    try {
      const sid = String(body.sid || '').slice(0, 40);
      // 先走直连 CDP：不依赖桥接的会话接管，最稳。
      let grabbed = [];
      const port = Number(store.getConfig().doubaoworkPort) || 9333;
      grabbed = await grabLatest({ port, sid, kind }).catch(() => []);
      if (grabbed.length) {
        const assets = [];
        for (const item of grabbed) {
          const asset = await store.saveMedia(item.buffer, {
            mime: item.mime, kind, url: item.url || '',
            w: item.w || 0, h: item.h || 0, duration: item.duration || 0, source: 'collected',
          });
          assets.push(publicAsset(asset));
        }
        return json(res, 200, { assets });
      }
      const payload = await gateway.collect(String(body.canvasId || ''), kind, String(body.match || '').slice(0, 40), sid);
      const assets = [];
      for (const item of payload.data || []) {
        const downloaded = await gateway.download(item.url);
        const asset = await store.saveMedia(downloaded.buffer, {
          mime: downloaded.mime || item.mime || '',
          kind,
          url: item.url,
          name: item.name || '',
          w: Number(item.width) || 0,
          h: Number(item.height) || 0,
          duration: Number(item.duration) || 0,
          source: 'collected',
        });
        assets.push(publicAsset(asset));
      }
      return json(res, 200, { assets });
    } catch (error) {
      return fail(res, 502, error.message);
    }
  }
  // 把选中的画布成片收回工作台当前项目：只回 127.0.0.1 工作台本机地址，失败自动去掉 project 重试一次。
  if (pathname === '/api/native/to-workbench' && req.method === 'POST') {
    const body = await readJsonBody(req).catch(() => ({}));
    const rawIds = Array.isArray(body.ids) ? body.ids
      : (Array.isArray(body.assetIds) ? body.assetIds : (body.assetId ? [body.assetId] : []));
    const ids = [];
    for (const raw of rawIds) {
      const id = String(raw || '').trim();
      if (!id || !/^[A-Za-z0-9_-]{4,64}$/.test(id) || ids.includes(id)) continue;
      ids.push(id);
      if (ids.length >= 30) break;
    }
    if (!ids.length) return json(res, 400, { ok: false, error: '没选素材', message: '没选素材' });

    let refOrigin = '';
    try { refOrigin = new URL(String(req.headers.referer || '')).origin; } catch { refOrigin = ''; }
    const rawWbOrigin = String(
      body.wbOrigin
      || process.env.HERONBO_WORKBENCH_URL
      || (store.getConfig() && store.getConfig().workbenchUrl)
      || refOrigin
      || '',
    ).trim();
    let wbOrigin = '';
    try {
      const parsed = new URL(rawWbOrigin);
      if (parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')) wbOrigin = parsed.origin;
    } catch { wbOrigin = ''; }
    if (!wbOrigin) {
      return json(res, 502, { ok: false, error: '没连上工作台，先从工作台里打开画布再试', message: '没连上工作台，先从工作台里打开画布再试' });
    }

    const projectDir = String(body.projectDir || '').trim();
    const postImport = async (withProject) => {
      const payload = withProject && projectDir ? { ids, project: projectDir } : { ids };
      const resp = await fetch(`${wbOrigin}/api/canvas/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Origin': wbOrigin },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(20000),
      });
      return resp.json().catch(() => ({}));
    };
    try {
      let data = await postImport(true);
      if (data && data.ok === false && projectDir) data = await postImport(false);
      if (data && data.ok) {
        const imported = Number.isInteger(data.imported)
          ? data.imported
          : (Array.isArray(data.added) ? data.added.length : (data.added ? 1 : ids.length));
        const skipped = Array.isArray(data.skipped) ? data.skipped : [];
        const whyRaw = (skipped[0] && (skipped[0].why || skipped[0].reason || skipped[0].error)) || '';
        const why = cleanUserText(whyRaw || '');
        return json(res, 200, {
          ok: true,
          imported,
          ids,
          assetIds: ids,
          added: Array.isArray(data.added) ? data.added : [],
          skipped,
          message: imported > 0
            ? ('已收进工作台当前项目（' + imported + ' 件），去②栏/③栏就能看到')
            : (why || '这几件素材已经在项目里了，没有重复添加'),
        });
      }
      const errText = cleanUserText((data && data.error) || '') || '工作台没收下，先在工作台里选一个项目再试';
      return json(res, 502, { ok: false, error: errText, message: errText });
    } catch {
      return json(res, 502, { ok: false, error: '没连上工作台，先从工作台里打开画布再试', message: '没连上工作台，先从工作台里打开画布再试' });
    }
  }

  // 最近任务列表（默认最近 40 条，可按 ?canvasId= 过滤），供任务面板和刷新恢复轮询用。
  if (pathname === '/api/tasks' && req.method === 'GET') {
    const canvasId = String(url.searchParams.get('canvasId') || '').trim();
    let list = [];
    if (typeof tasks.recent === 'function') {
      list = tasks.recent({ canvasId, limit: 40 });
    } else {
      const rawList = tasks.tasks instanceof Map ? Array.from(tasks.tasks.values()) : [];
      list = rawList
        .filter((task) => !canvasId || task.canvasId === canvasId)
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
        .slice(0, 40)
        .map((task) => tasks.publicView(task));
    }
    return json(res, 200, { ok: true, tasks: Array.isArray(list) ? list.slice(0, 40) : [] });
  }

  const taskMatch = /^\/api\/tasks\/([a-z0-9]+)$/i.exec(pathname);
  if (taskMatch && req.method === 'GET') {
    const task = tasks.get(taskMatch[1]);
    if (!task) return fail(res, 404, '任务不存在（可能已过期）');
    return json(res, 200, { ok: true, task: tasks.publicView(task) });
  }
  const cancelMatch = /^\/api\/tasks\/([a-z0-9]+)\/cancel$/i.exec(pathname);
  if (cancelMatch && req.method === 'POST') {
    tasks.cancel(cancelMatch[1]);
    return json(res, 200, { ok: true });
  }

  if (pathname === '/api/download' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const asset = store.getAsset(body.assetId);
    if (!asset) return fail(res, 404, '素材不存在');
    const dir = store.getConfig().downloadDir || path.join(store.dataDir, 'downloads');
    await fsp.mkdir(dir, { recursive: true });
    const base = safeName(asset.name || `doubao-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}`, 'doubao');
    const ext = path.extname(asset.file) || '.bin';
    const name = path.extname(base) ? base : base + ext;
    let target = path.join(dir, name);
    let index = 1;
    while (fs.existsSync(target)) {
      target = path.join(dir, `${path.basename(name, path.extname(name))}-${index}${path.extname(name)}`);
      index += 1;
    }
    await fsp.copyFile(store.assetPath(asset), target);
    return json(res, 200, { ok: true, path: target, dir });
  }

  if (pathname === '/api/open-download-dir' && req.method === 'POST') {
    const dir = store.getConfig().downloadDir || path.join(store.dataDir, 'downloads');
    await fsp.mkdir(dir, { recursive: true });
    openWith('explorer.exe', [dir]);
    return json(res, 200, { ok: true, path: dir });
  }

  if (pathname === '/api/stats' && req.method === 'GET') {
    return json(res, 200, { media: await store.mediaStats(), tasks: tasks.list().length });
  }

  // 对画布上已有的视频 / 音频 / 图片直接做处理，结果另存成右侧新素材节点。
  if (pathname === '/api/media/ops' && req.method === 'POST') {
    try {
      const body = await readJsonBody(req, 1024 * 1024);
      const result = await applyMediaOpToCanvas({
        store,
        canvasId: body.canvasId,
        nodeId: body.nodeId,
        assetId: body.assetId,
        op: body.op,
        params: body,
      });
      store.decorateAssets(result.node.assets);
      return json(res, 200, {
        ok: true,
        node: result.node,
        asset: publicAsset(result.asset),
        message: result.message,
      });
    } catch (error) {
      return fail(res, Number(error.status) || 500, error.message || '素材处理失败');
    }
  }

  if (pathname === '/api/media/derive' && req.method === 'POST') {
    const body = await readJsonBody(req).catch(() => ({}));
    const refresh = Boolean(body && body.refresh);
    const list = Object.values(store.media.assets).filter((a) => a && a.kind === 'video' && a.source !== 'preview');
    const results = [];
    for (const asset of list) {
      try {
        await deriveVideo(store, asset, { refresh });
        results.push({ id: asset.id.slice(0, 8), cover: !!asset.coverId, preview: !!asset.previewId, w: asset.w, h: asset.h });
      } catch (error) {
        results.push({ id: asset.id.slice(0, 8), error: error.message });
      }
    }
    return json(res, 200, { ok: true, count: results.length, results });
  }

  if (pathname === '/api/media/clean' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const days = Number(body.olderThanDays) || 0;
    const removed = await store.cleanMedia({ olderThanMs: days > 0 ? days * 86400000 : 0 });
    return json(res, 200, { ok: true, removed, media: await store.mediaStats() });
  }

  return fail(res, 404, '接口不存在');
}

function maskKey(key) {
  const text = String(key || '');
  if (!text) return '';
  if (text.length <= 8) return '****';
  return text.slice(0, 4) + '…' + text.slice(-4);
}

function openWith(exe, args) {
  try {
    const child = spawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: false });
    child.unref();
  } catch (error) {
    logLine('打开失败：', error.message);
  }
}

async function launchGateway() {
  const config = store.getConfig();
  const candidates = [
    config.gatewayStartScript,
    path.join(ROOT, '..', 'doubao2api', 'start.bat'),
    path.join(ROOT, '..', 'doubao2api', 'start_watchdog.bat'),
  ].filter(Boolean);
  for (const file of candidates) {
    try {
      if (!fs.existsSync(file)) continue;
      const child = spawn('cmd.exe', ['/c', file], {
        cwd: path.dirname(file),
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();
      logLine('已启动豆包网关：', file);
      return { ok: true, script: file, message: '已启动 doubao2api，等它登录完成后点「检测」' };
    } catch (error) {
      logLine('启动网关失败：', error.message);
    }
  }
  return { ok: false, message: '没找到 doubao2api 的 start.bat；在设置里填一下「网关启动脚本」路径' };
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || HOST}`);
  if (url.pathname === '/canvas' || url.pathname.startsWith('/canvas/')) {
    url.pathname = url.pathname.slice('/canvas'.length) || '/';
  }
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE', 'Access-Control-Allow-Headers': 'content-type,x-canvas-token,x-filename' });
    return res.end();
  }
  if (url.pathname.startsWith('/api/')) {
    handleApi(req, res, url).catch((error) => {
      const status = error && error.status ? error.status : 500;
      if (status >= 500) logLine('接口出错：', error && error.stack || error);
      const msg = cleanUserText(error && error.message) || (status >= 500 ? '这次操作没成功，请稍后再试' : '请求没处理成功');
      fail(res, status, msg);
    });
    return;
  }
  serveStatic(req, res, url.pathname).catch((error) => fail(res, 500, cleanUserText(error && error.message) || '页面没打开，请刷新重试'));
});

async function main() {
  await store.init();
  await store.markInterruptedTasks();
  if (!store.getConfig().gateway.apiKey) {
    const detected = detectApiKey(ROOT);
    if (detected) {
      await store.updateConfig({ gateway: { ...store.getConfig().gateway, apiKey: detected } });
      logLine('已自动读取豆包网关 API Key');
    }
  }

  server.listen(PORT, HOST, () => {
    const url = `http://${HOST}:${PORT}/`;
    logLine('豆包无限画布已启动：' + url);
    const startupConfig = store.getConfig();
    logLine('数据目录：' + store.dataDir);
    logLine('豆包接入：' + ((startupConfig.doubaoMode || 'doubaowork') === 'doubaowork'
      ? '豆包工作客户端（原生创作直连）'
      : '外部网关 ' + startupConfig.gateway.baseUrl));
    console.log('\n  ⌁ 这是本地绿色版：所有画布和素材都在 data\\ 目录，不上传任何云端\n');
    if (process.env.OPEN === '1') openWith('cmd.exe', ['/c', 'start', '', url]);
  });

  // 拉起画布的创作台主程序退出后，画布自动关闭，避免后台残留占用端口与安装目录。
  const parentPid = parseInt(process.env.HERONBO_PARENT_PID || '0', 10);
  if (parentPid > 0 && parentPid !== process.pid) {
    const watchdog = setInterval(() => {
      let alive = true;
      try { process.kill(parentPid, 0); } catch (err) { alive = !!(err && err.code !== 'ESRCH'); }
      if (!alive) {
        clearInterval(watchdog);
        logLine('创建画布的主程序已退出，画布后端自动关闭');
        try { server.close(() => process.exit(0)); } catch (_) {}
        setTimeout(() => process.exit(0), 1200).unref();
      }
    }, 5000);
    watchdog.unref();
  }

  server.on('error', (error) => {
    if (error.code === 'EADDRINUSE') {
      console.error(`端口 ${PORT} 被占用了。关掉占用它的程序，或者用 PORT=9191 npm start 换一个端口。`);
      process.exit(1);
    }
    throw error;
  });
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    logLine('正在退出…');
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  });
}

main().catch((error) => {
  console.error('启动失败：', error);
  process.exit(1);
});
