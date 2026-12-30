const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { writeJsonAtomic, readJson, sha256, safeName } = require('./json-file');
const { deriveVideo } = require('./video_preview');

/* 用户级小开关放哪儿。
   跟工作台一个规矩：先在 %LOCALAPPDATA%\HeronBoScoreTool 下，那地方换版本不会被清；
   实在读不到环境变量再退回安装目录（老机器/权限异常时至少能跑）。 */
function userDataDir(rootDir) {
  const base = process.env.LOCALAPPDATA || process.env.XDG_CONFIG_HOME || '';
  if (base) return path.join(base, 'HeronBoScoreTool');
  return rootDir;
}

// 画布归属元信息统一转成字符串并去掉首尾空白，缺省为空串。
function cleanMetaText(value, maxLen = 120) {
  if (value === undefined || value === null) return '';
  return String(value).trim().slice(0, maxLen);
}

const MIME_EXT = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/aac': 'aac',
  'audio/ogg': 'ogg',
  'audio/flac': 'flac',
  'audio/x-flac': 'flac',
};

function sniffKind(buffer, mime) {
  const m = String(mime || '');
  if (m.startsWith('video/')) return 'video';
  if (m.startsWith('image/')) return 'image';
  if (m.startsWith('audio/')) return 'audio';
  if (buffer.length > 12) {
    if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'image';
    if (buffer[0] === 0xff && buffer[1] === 0xd8) return 'image';
    if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return 'image';
    if (buffer.subarray(0, 3).toString('ascii') === 'GIF') return 'image';
    if (buffer.subarray(4, 8).toString('ascii') === 'ftyp') return 'video';
    if (buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) return 'video';
    if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'AVI ') return 'video';
    if (buffer.subarray(0, 3).toString('ascii') === 'FLV') return 'video';
    if (buffer[0] === 0x30 && buffer[1] === 0x26 && buffer[2] === 0xb2 && buffer[3] === 0x75) return 'video';
    // 音频：ID3 标签 / WAVE / OggS / fLaC / ADTS-AAC / ftypM4A
    if (buffer.subarray(0, 3).toString('ascii') === 'ID3') return 'audio';
    if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WAVE') return 'audio';
    if (buffer.subarray(0, 4).toString('ascii') === 'OggS') return 'audio';
    if (buffer.subarray(0, 4).toString('ascii') === 'fLaC') return 'audio';
    if (buffer[0] === 0xff && (buffer[1] & 0xf6) === 0xf0) return 'audio';
    if (buffer.subarray(4, 8).toString('ascii') === 'ftyp' && buffer.subarray(8, 11).toString('ascii') === 'M4A') return 'audio';
  }
  return 'file';
}

function extFor(mime, kind, url) {
  const fromMime = MIME_EXT[String(mime || '').toLowerCase()];
  if (fromMime) return fromMime;
  try {
    const ext = path.extname(new URL(url).pathname).replace('.', '').toLowerCase();
    if (/^[a-z0-9]{2,5}$/.test(ext)) return ext;
  } catch { /* ignore */ }
  return kind === 'video' ? 'mp4' : kind === 'image' ? 'png' : kind === 'audio' ? 'mp3' : 'bin';
}

class Store {
  constructor(rootDir) {
    this.root = rootDir;
    this.dataDir = path.join(rootDir, 'data');
    this.canvasDir = path.join(this.dataDir, 'canvases');
    this.mediaDir = path.join(this.dataDir, 'media');
    this.configFile = path.join(this.dataDir, 'config.json');
    this.mediaIndexFile = path.join(this.mediaDir, 'index.json');
    this.subjectFile = path.join(this.dataDir, 'subjects.json');
    // 「向导看过了没」这类小开关，单独放用户目录。
    // 为什么不跟 config.json 放一起：data 目录在安装位置，换版本会被整个换掉，
    // 结果每次更新完又弹一遍向导（2026-11-23 用户反馈"每次打开都弹"）。
    this.flagsFile = path.join(userDataDir(rootDir), 'canvas-flags.json');
    this.flags = {};
    this.config = null;
    this.media = null;
    this.subjects = [];
    this.canvasWriteQueue = new Map();
    this._coverPending = new Set();
    this._coverFailed = new Map();
    this._coverTimer = null;
  }

  async init() {
    await fsp.mkdir(this.canvasDir, { recursive: true });
    await fsp.mkdir(this.mediaDir, { recursive: true });
    await fsp.mkdir(path.dirname(this.flagsFile), { recursive: true }).catch(() => {});
    const flags = await readJson(this.flagsFile, {});
    this.flags = flags && typeof flags === 'object' ? flags : {};
    let loaded = {};
    try {
      const text = await fsp.readFile(this.configFile, 'utf8');
      loaded = JSON.parse(text);
    } catch (error) {
      if (error && error.code !== 'ENOENT') {
        // 配置坏了不要静默覆盖：留一份原件，再用默认值启动，用户还能找回手改的内容。
        const backup = `${this.configFile}.bad-${Date.now()}`;
        await fsp.rename(this.configFile, backup).catch(() => {});
        console.warn(`[config] config.json 解析失败（${error.message}），已备份到 ${backup}，本次使用默认配置`);
      }
    }
    this.config = { ...this.defaultConfig(), ...(loaded && typeof loaded === 'object' ? loaded : {}) };
    this.media = await readJson(this.mediaIndexFile, { assets: {} });
    if (!this.media || typeof this.media.assets !== 'object') this.media = { assets: {} };
    const subjects = await readJson(this.subjectFile, { subjects: [] });
    this.subjects = Array.isArray(subjects && subjects.subjects) ? subjects.subjects.filter((item) => item && item.id) : [];
    this._scheduleMissingCovers();
  }

  defaultConfig() {
    return {
      generator: 'native',
      gateway: { baseUrl: 'http://127.0.0.1:9090', apiKey: '' },
      gatewayStartScript: '',
      doubaoMode: 'doubaowork',
      // 画布接入方式：cdp=纯 CDP 不开画布；manual=帮你把豆包和面板准备好，你自己点「打开画布」。
      canvasEntry: 'manual',
      doubaoworkExe: '',
      downloadDir: path.join(this.dataDir, 'downloads'),
      theme: 'light',
      performanceMode: 'auto',
      providers: [],
    };
  }

  getConfig() {
    return this.config;
  }

  /* 小开关读写（布尔字段）：目前只有「首次使用向导看过了没」。 */
  getFlag(name) {
    return Boolean(this.flags && this.flags[name] === true);
  }

  async setFlag(name, on) {
    this.flags = { ...(this.flags || {}), [name]: Boolean(on) };
    try {
      await writeJsonAtomic(this.flagsFile, this.flags, { pretty: true });
    } catch (error) {
      // 用户目录写不进去不该让整个画布挂掉，最多下次再弹一遍
      console.warn(`[flags] 写入失败（${error.message}）：${this.flagsFile}`);
    }
    return this.flags;
  }

  async updateConfig(patch) {
    const next = { ...this.config, ...patch };
    next.gateway = { ...this.config.gateway, ...(patch.gateway || {}) };
    this.config = next;
    await writeJsonAtomic(this.configFile, this.config, { pretty: true });
    return this.config;
  }

  // ── 画布 ────────────────────────────────────────────────

  canvasFile(id) {
    return path.join(this.canvasDir, `${id}.json`);
  }

  async listCanvases() {
    const items = [];
    const names = await fsp.readdir(this.canvasDir).catch(() => []);
    for (const name of names) {
      if (!name.endsWith('.json') || name.startsWith('.')) continue;
      const data = await readJson(path.join(this.canvasDir, name), null);
      if (!data || !data.id) continue;
      items.push({
        id: data.id,
        title: data.title || '未命名画布',
        projectId: cleanMetaText(data.projectId, 120),
        projectName: cleanMetaText(data.projectName, 120),
        version: cleanMetaText(data.version, 80),
        nodeCount: Array.isArray(data.nodes) ? data.nodes.length : 0,
        edgeCount: Array.isArray(data.edges) ? data.edges.length : 0,
        createdAt: data.createdAt || 0,
        updatedAt: data.updatedAt || 0,
        cover: this.coverOf(data),
      });
    }
    items.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return items;
  }

  coverOf(data) {
    for (const node of data.nodes || []) {
      const asset = (node.assets || []).find((item) => item && item.id);
      if (asset && asset.kind === 'image') return `/api/media/${asset.id}`;
    }
    return '';
  }

  async readCanvas(id) {
    if (!/^[a-z0-9-]{6,40}$/i.test(String(id || ''))) return null;
    const doc = await readJson(this.canvasFile(id), null);
    if (doc && Array.isArray(doc.nodes)) doc.nodes = this.sanitizeNodes(doc.nodes);
    return doc;
  }

  async createCanvas(title = '未命名画布', meta = {}) {
    const metaObj = meta && typeof meta === 'object' ? meta : {};
    const metaSrc = title && typeof title === 'object' ? { ...title, ...metaObj } : metaObj;
    const titleText = title && typeof title === 'object' ? metaSrc.title : title;
    const id = 'c' + crypto.randomBytes(9).toString('hex');
    const now = Date.now();
    const canvas = {
      id,
      title: String(titleText || '未命名画布').slice(0, 60),
      projectId: cleanMetaText(metaSrc.projectId, 120),
      projectName: cleanMetaText(metaSrc.projectName, 120),
      version: cleanMetaText(metaSrc.version, 80),
      createdAt: now,
      updatedAt: now,
      viewport: { x: 120, y: 120, scale: 1 },
      nodes: [],
      edges: [],
    };
    await writeJsonAtomic(this.canvasFile(id), canvas);
    return canvas;
  }

  async saveCanvas(id, incoming) {
    const body = incoming && typeof incoming === 'object' ? incoming : {};
    const prev = this.canvasWriteQueue.get(id) || Promise.resolve();
    const job = prev.catch(() => {}).then(async () => {
      const current = await this.readCanvas(id);
      if (!current) return null;
      const prevById = new Map((Array.isArray(current.nodes) ? current.nodes : []).map((n) => [n.id, n]));
      const rawById = new Map((Array.isArray(body.nodes) ? body.nodes : [])
        .filter((n) => n && n.id)
        .map((n) => [String(n.id), n]));

      const nodes = body.nodes === undefined ? current.nodes : this.sanitizeNodes(body.nodes).map((node) => {
        const prevNode = prevById.get(node.id);
        if (!prevNode) return node;
        const rawNode = rawById.get(node.id) || {};
        const mergedAssets = [];
        const seenAsset = new Set();
        for (const item of [...(Array.isArray(node.assets) ? node.assets : []), ...(Array.isArray(prevNode.assets) ? prevNode.assets : [])]) {
          if (!item || !item.id || seenAsset.has(item.id)) continue;
          seenAsset.add(item.id);
          mergedAssets.push(item);
          if (mergedAssets.length >= 24) break;
        }
        const assetIds = new Set(mergedAssets.map((a) => a.id));
        const hasActiveField = rawNode.activeAssetId !== undefined;
        const wantedActive = String(rawNode.activeAssetId || '').slice(0, 80);
        const prevActive = String(prevNode.activeAssetId || '').slice(0, 80);
        const activeAssetId = assetIds.has(wantedActive) && wantedActive
          ? wantedActive
          : (!hasActiveField && assetIds.has(prevActive) ? prevActive : '');
        const prevUpdated = Number(prevNode.updatedAt) || 0;
        const rawUpdated = Number(rawNode.updatedAt) || 0;
        return {
          ...node,
          assets: mergedAssets,
          activeAssetId,
          updatedAt: Math.max(Number(node.updatedAt) || 0, prevUpdated + 1, rawUpdated),
        };
      });

      const nodeIds = new Set(nodes.map((n) => n.id));
      const edges = body.edges === undefined
        ? current.edges
        : this.sanitizeEdges(body.edges).filter((e) => nodeIds.has(e.from) && nodeIds.has(e.to));
      const title = body.title !== undefined ? String(body.title).slice(0, 60) : (current.title || '未命名画布');
      const prevProjectId = cleanMetaText(current.projectId, 120);
      const prevProjectName = cleanMetaText(current.projectName, 120);
      const prevVersion = cleanMetaText(current.version, 80);
      const projectId = body.projectId !== undefined ? cleanMetaText(body.projectId, 120) : prevProjectId;
      const projectName = body.projectName !== undefined ? cleanMetaText(body.projectName, 120) : prevProjectName;
      const version = body.version !== undefined ? cleanMetaText(body.version, 80) : prevVersion;
      const contentChanged = body.nodes !== undefined || body.edges !== undefined || title !== (current.title || '')
        || projectId !== prevProjectId || projectName !== prevProjectName || version !== prevVersion;
      const now = Date.now();
      const canvas = {
        id,
        title,
        projectId,
        projectName,
        version,
        createdAt: current.createdAt,
        updatedAt: contentChanged ? Math.max(now, (Number(current.updatedAt) || 0) + 1) : (current.updatedAt || now),
        viewport: this.sanitizeViewport(body.viewport || current.viewport),
        nodes,
        edges,
      };
      await writeJsonAtomic(this.canvasFile(id), canvas);
      return canvas;
    });
    this.canvasWriteQueue.set(id, job);
    try {
      return await job;
    } finally {
      if (this.canvasWriteQueue.get(id) === job) this.canvasWriteQueue.delete(id);
    }
  }

  async markInterruptedTasks() {
    try {
      const list = await this.listCanvases();
      for (const item of list) {
        const doc = await this.readCanvas(item.id);
        if (!doc || !Array.isArray(doc.nodes)) continue;
        let touched = false;
        for (const node of doc.nodes) {
          if (node && (node.status === 'queued' || node.status === 'running')) {
            node.status = 'error';
            node.statusText = '任务因软件重启而中断';
            touched = true;
          }
        }
        if (touched) await this.saveCanvas(doc.id, doc);
      }
    } catch {}
  }

  // ── 主体库（人物 / 商品 / 风格，用素材当参考图） ──────────
  listSubjects() {
    return this.subjects.slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  getSubject(id) {
    return this.subjects.find((item) => item.id === id) || null;
  }

  sanitizeSubjectAssets(assetIds) {
    const out = [];
    for (const raw of Array.isArray(assetIds) ? assetIds.slice(0, 6) : []) {
      const id = String(raw || '');
      if (this.media.assets[id] && !out.includes(id)) out.push(id);
    }
    return out;
  }

  async saveSubjects() {
    await writeJsonAtomic(this.subjectFile, { subjects: this.subjects }, { pretty: true });
  }

  sanitizeSubjectAudio(audioId) {
    const asset = this.media.assets[String(audioId || '')];
    return asset && asset.kind === 'audio' ? asset.id : '';
  }

  async createSubject({ name, assetIds, note, audioId, draft = false }) {
    const assets = this.sanitizeSubjectAssets(assetIds);
    if (!assets.length && !draft) throw Object.assign(new Error('主体至少要有一张形象参考图'), { status: 400 });
    const subject = {
      id: 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      name: String(name || '').trim().slice(0, 40) || '未命名主体',
      note: String(note || '').trim().slice(0, 200),
      assetIds: assets,
      audioId: this.sanitizeSubjectAudio(audioId),
      coverId: assets[0] || '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.subjects.push(subject);
    await this.saveSubjects();
    return subject;
  }

  async updateSubject(id, patch) {
    const subject = this.getSubject(id);
    if (!subject) return null;
    if (typeof patch.name === 'string' && patch.name.trim()) subject.name = patch.name.trim().slice(0, 40);
    if (typeof patch.note === 'string') subject.note = patch.note.trim().slice(0, 200);
    if (Array.isArray(patch.assetIds)) {
      const assets = this.sanitizeSubjectAssets(patch.assetIds);
      if (assets.length) { subject.assetIds = assets; subject.coverId = assets[0]; }
    }
    if ('audioId' in patch) subject.audioId = this.sanitizeSubjectAudio(patch.audioId);
    subject.updatedAt = Date.now();
    await this.saveSubjects();
    return subject;
  }

  async deleteSubject(id) {
    const index = this.subjects.findIndex((item) => item.id === id);
    if (index < 0) return false;
    this.subjects.splice(index, 1);
    await this.saveSubjects();
    return true;
  }

  listAssets() {
    const items = Object.values(this.media.assets || {});
    return items.slice().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  }

  sanitizeViewport(viewport) {
    const source = viewport && typeof viewport === 'object' ? viewport : {};
    const scale = Number(source.scale);
    return {
      x: Number.isFinite(Number(source.x)) ? Number(source.x) : 0,
      y: Number.isFinite(Number(source.y)) ? Number(source.y) : 0,
      scale: Number.isFinite(scale) ? Math.min(4, Math.max(0.05, scale)) : 1,
    };
  }

  /** 生成参数：白名单 + 范围校验，和前端 nodeParams 的默认值保持一致。 */
  sanitizeParams(raw) {
    const source = raw && typeof raw === 'object' ? raw : {};
    // 外部渠道的模型 id 带「渠道id:模型名」前缀（如 jimeng:seedream_4.0），冒号、斜杠都得放行。
    const model = typeof source.model === 'string' && /^[A-Za-z0-9._:/-]{2,80}$/.test(source.model) ? source.model : '';
    const q = String(source.quality || '').trim();
    const quality = q && q.length <= 8 && /^([1-4][kK]|[48][0-9]{2}[pP]|[0-9]{3,4}[pP])$/.test(q) ? q : '';
    const count = Number(source.count);
    const duration = Number(source.duration);
    return {
      model,
      ratio: String(source.ratio || '').trim().slice(0, 12),
      quality,
      count: Number.isInteger(count) && count >= 1 && count <= 8 ? count : 1,
      duration: Number.isFinite(duration) && duration > 0 ? Math.min(30, Math.max(4, Math.round(duration))) : 10,
      transparent: Boolean(source.transparent),
      resolution: typeof source.resolution === 'string' ? source.resolution.trim().slice(0, 20) : '',
      videoRefMode: source.videoRefMode === 'first_last' ? 'first_last' : 'omni',
    };
  }

  sanitizeNodes(nodes) {
    if (!Array.isArray(nodes)) return [];
    const out = [];
    const seen = new Set();
    for (const raw of nodes.slice(0, 2000)) {
      if (!raw || typeof raw !== 'object') continue;
      const id = String(raw.id || '').slice(0, 60);
      if (!/^[A-Za-z0-9_-]{4,60}$/.test(id) || seen.has(id)) continue;
      seen.add(id);
      let kind = ['image', 'video', 'audio', 'upload', 'text', 'subject'].includes(raw.kind) ? raw.kind : 'image';
      const params = this.sanitizeParams(raw.params);
      let ratio = String(raw.ratio || params.ratio || 'auto').trim().slice(0, 12) || 'auto';
      params.ratio = ratio;
      let w = Math.min(900, Math.max(220, Math.round(Number(raw.w) || 300)));
      const ratioMatch = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(ratio);
      const ratioH = ratioMatch ? Math.round(w * Number(ratioMatch[2]) / Number(ratioMatch[1])) : 400;
      const rawH = Number(raw.h);
      let h = Number.isFinite(rawH) && rawH > 0 ? Math.round(Math.min(1200, Math.max(120, rawH))) : Math.min(1200, Math.max(160, ratioH));
      const assetSeen = new Set();
      const assets = [];
      for (const asset of Array.isArray(raw.assets) ? raw.assets : []) {
        const assetId = String((asset && asset.id) || '').slice(0, 80);
        const full = assetId ? this.media.assets[assetId] : null;
        if (!full || assetSeen.has(assetId)) continue;
        assetSeen.add(assetId);
        const assetKind = full.kind || (asset && asset.kind);
        if (kind === 'audio' && assetKind !== 'audio') continue;
        assets.push({
          id: assetId,
          kind: ['video', 'audio'].includes(assetKind) ? assetKind : 'image',
          w: Number((asset && asset.w) || full.w) || 0,
          h: Number((asset && asset.h) || full.h) || 0,
          duration: Number((asset && asset.duration) || full.duration) || 0,
          coverId: String((asset && asset.coverId) || full.coverId || '').slice(0, 80),
          previewId: String((asset && asset.previewId) || full.previewId || '').slice(0, 80),
          name: String((asset && asset.name) || full.name || '').slice(0, 120),
        });
        if (assets.length >= 24) break;
      }
      if (kind !== 'video' && kind !== 'text' && assets.length > 0 && assets.every((a) => a.kind === 'audio')) {
        kind = 'audio';
      }
      if (kind === 'audio') {
        w = Math.min(560, Math.max(280, w));
        h = 216;
        ratio = 'auto';
        params.ratio = 'auto';
        params.model = '';
      }
      const assetIds = new Set(assets.map((a) => a.id));
      const wantedActive = String(raw.activeAssetId || '').slice(0, 80);
      const node = {
        id,
        kind,
        title: String(raw.title || defaultTitle(kind)).slice(0, 60),
        x: Math.round(Number(raw.x) || 0),
        y: Math.round(Number(raw.y) || 0),
        w,
        h,
        prompt: String(raw.prompt || '').slice(0, 8000),
        text: String(raw.text || '').slice(0, 8000),
        ratio,
        params,
        activeAssetId: kind === 'audio' ? (assets[0]?.id || '') : (wantedActive && assetIds.has(wantedActive) ? wantedActive : ''),
        tool: String(raw.tool || '').slice(0, 40),
        projectTag: String(raw.projectTag || '').slice(0, 80),
        builtinItemId: String(raw.builtinItemId || '').slice(0, 80),
        builtinCanvasId: String(raw.builtinCanvasId || '').slice(0, 80),
        sourceNodeId: String(raw.sourceNodeId || '').slice(0, 60),
        sourceAssetId: String(raw.sourceAssetId || '').slice(0, 80),
        subjectIds: kind === 'audio' ? [] : (Array.isArray(raw.subjectIds) ? Array.from(new Set(raw.subjectIds.map((sid) => String(sid).slice(0, 40)).filter(Boolean))).slice(0, 6) : []),
        subjectId: kind === 'audio' ? '' : String(raw.subjectId || '').slice(0, 40),
        status: kind === 'audio' ? (assets.length ? 'done' : 'idle') : (['idle', 'queued', 'running', 'error', 'done'].includes(raw.status) ? raw.status : 'idle'),
        statusText: String(raw.statusText || '').slice(0, 400),
        usageCostText: String(raw.usageCostText || '').slice(0, 120),
        assets,
        createdAt: Number(raw.createdAt) || Date.now(),
        updatedAt: Number(raw.updatedAt) || Date.now(),
      };
      out.push(node);
    }
    return out;
  }

  sanitizeEdges(edges) {
    if (!Array.isArray(edges)) return [];
    const nodeIds = new Set();
    const out = [];
    const seen = new Set();
    for (const raw of edges.slice(0, 4000)) {
      if (!raw || typeof raw !== 'object') continue;
      const from = String(raw.from || '');
      const to = String(raw.to || '');
      const id = String(raw.id || '').slice(0, 80) || `e-${from}-${to}`;
      if (!from || !to || from === to || seen.has(id)) continue;
      seen.add(id);
      nodeIds.add(from);
      nodeIds.add(to);
      out.push({ id, from, to });
    }
    return out;
  }

  async deleteCanvas(id) {
    if (!/^[a-z0-9-]{6,40}$/i.test(String(id || ''))) return false;
    await fsp.rm(this.canvasFile(id), { force: true });
    return true;
  }

  // ── 素材 ────────────────────────────────────────────────

  async saveMedia(buffer, { mime = '', kind = '', url = '', name = '', w = 0, h = 0, duration = 0, source = 'generated', derive = true } = {}) {
    const digest = sha256(buffer);
    const existing = this.media.assets[digest];
    if (existing) {
      await this.persistMediaIndex();
      // 老素材可能是在还没有封面这套逻辑时存进来的，路过就补齐。
      if (derive && existing.kind === 'video' && (!existing.coverId || !existing.w)) {
        await deriveVideo(this, existing).catch(() => {});
      }
      return existing;
    }
    const guessedKind = kind || sniffKind(buffer, mime);
    const finalKind = ['video', 'image', 'audio'].includes(guessedKind) ? guessedKind : 'file';
    const ext = extFor(mime, guessedKind, url);
    const file = `${digest.slice(0, 32)}.${ext}`;
    await fsp.writeFile(path.join(this.mediaDir, file), buffer);
    const asset = {
      id: digest,
      file,
      kind: finalKind,
      mime: mime || '',
      bytes: buffer.length,
      w: Number(w) || 0,
      h: Number(h) || 0,
      duration: Number(duration) || 0,
      name: safeName(name, file),
      source,
      createdAt: Date.now(),
    };
    this.media.assets[digest] = asset;
    await this.persistMediaIndex();
    // 封面和预览做完再返回，调用方紧跟着就要把它们写进节点。
    if (derive && asset.kind === 'video') await deriveVideo(this, asset).catch(() => {});
    return asset;
  }

  async importMediaFile(sourcePath, meta = {}) {
    const buffer = await fsp.readFile(sourcePath);
    return this.saveMedia(buffer, { ...meta, name: meta.name || path.basename(sourcePath) });
  }

  getAsset(id) {
    return this.media.assets[String(id || '')] || null;
  }

  /* 节点里只存素材编号，卡片要的封面、能播的预览都在素材台账里。
     读画布时顺手补齐：老节点不用重修，生成那边也不用每家都抄一遍字段。 */
  decorateAssets(assets) {
    if (!Array.isArray(assets)) return assets;
    for (const ref of assets) {
      const full = ref && this.getAsset(ref.id);
      if (!full) continue;
      if (full.kind) ref.kind = full.kind;
      if (full.coverId) ref.coverId = full.coverId;
      if (full.previewId) ref.previewId = full.previewId;
      if (!ref.w && full.w) ref.w = full.w;
      if (!ref.h && full.h) ref.h = full.h;
      if (!ref.duration && full.duration) ref.duration = full.duration;
      if (!ref.name && full.name) ref.name = full.name;
      if (!ref.bytes && full.bytes) ref.bytes = full.bytes;
      if (!ref.mime && full.mime) ref.mime = full.mime;
    }
    return assets;
  }

  assetPath(asset) {
    return path.join(this.mediaDir, asset.file);
  }

  async setAssetGatewayKey(id, key) {
    const asset = this.getAsset(id);
    if (!asset) return null;
    asset.gatewayKey = String(key || '');
    await this.persistMediaIndex();
    return asset;
  }

  async persistMediaIndex() {
    await writeJsonAtomic(this.mediaIndexFile, this.media, { pretty: true });
    this._scheduleMissingCovers();
  }

  /* 流式上传直接写素材库不经过 saveMedia，新视频没有封面缩略图；这里异步补齐，不拖慢上传响应。 */
  _scheduleMissingCovers() {
    if (this._coverTimer) return;
    this._coverTimer = setTimeout(() => {
      this._coverTimer = null;
      this._runMissingCovers().catch((err) => {
        try { console.warn('[canvas] 补视频封面任务出错：', err && err.message ? err.message : err); } catch {}
      });
    }, 500);
    if (typeof this._coverTimer.unref === 'function') this._coverTimer.unref();
  }

  async _runMissingCovers() {
    const now = Date.now();
    const list = Object.values(this.media.assets || {}).filter((a) => a
      && a.kind === 'video'
      && a.source !== 'preview'
      && !a.coverId
      && !this._coverPending.has(a.id)
      && !(this._coverFailed.get(a.id) > now - 5 * 60 * 1000));
    if (!list.length) return;
    for (const asset of list.slice(0, 12)) {
      if (!this.media.assets || !this.media.assets[asset.id]) continue;
      this._coverPending.add(asset.id);
      try {
        await deriveVideo(this, asset);
        if (!asset.coverId) this._coverFailed.set(asset.id, Date.now());
      } catch (err) {
        this._coverFailed.set(asset.id, Date.now());
        try { console.warn('[canvas] 视频封面抽取失败（5 分钟后再试）：', asset.name || asset.id, err && err.message ? err.message : err); } catch {}
      } finally {
        this._coverPending.delete(asset.id);
      }
    }
    const rest = Object.values(this.media.assets || {}).some((a) => a
      && a.kind === 'video'
      && a.source !== 'preview'
      && !a.coverId
      && !this._coverPending.has(a.id)
      && !(this._coverFailed.get(a.id) > Date.now() - 5 * 60 * 1000));
    if (rest) this._scheduleMissingCovers();
  }

  async mediaStats() {
    let bytes = 0;
    for (const asset of Object.values(this.media.assets)) bytes += Number(asset.bytes) || 0;
    return { count: Object.keys(this.media.assets).length, bytes };
  }

  /** 删除没有被任何画布引用的素材（以及过旧的可选范围）。返回删除数量。 */
  async cleanMedia({ olderThanMs = 0 } = {}) {
    const referenced = new Set();
    const names = await fsp.readdir(this.canvasDir).catch(() => []);
    for (const name of names) {
      if (!name.endsWith('.json') || name.startsWith('.')) continue;
      const data = await readJson(path.join(this.canvasDir, name), null);
      if (!data) continue;
      for (const node of data.nodes || []) {
        for (const asset of node.assets || []) {
          if (asset && asset.id) referenced.add(asset.id);
          if (asset && asset.coverId) referenced.add(asset.coverId);
        }
      }
    }
    const now = Date.now();
    let removed = 0;
    for (const [id, asset] of Object.entries(this.media.assets)) {
      if (referenced.has(id)) continue;
      if (olderThanMs && now - (asset.createdAt || 0) < olderThanMs) continue;
      await fsp.rm(this.assetPath(asset), { force: true }).catch(() => {});
      delete this.media.assets[id];
      removed += 1;
    }
    if (removed) await this.persistMediaIndex();
    return removed;
  }
}

function defaultTitle(kind) {
  return { image: '图片生成', video: '视频生成', audio: '音频素材', upload: '本地素材', text: '文本' }[kind] || '节点';
}

module.exports = { Store, sniffKind, extFor, MIME_EXT };
