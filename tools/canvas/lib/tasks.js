const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const fsp = fs.promises;
const { DEFAULT_PRICING, estimatePoints } = require('./pricing');
const cliBridge = require('./cli_bridge');
const { resolveModel, listProviders, normalizeGenerateParams } = require('./models');
const { ExternalProvider, downloadBuffer } = require('./providers');
const { DreaminaCliProvider, cleanupOutputs } = require('./dreamina_cli');
const { getNativeBridge, humanizeError } = require('./doubao-native');

const RESULT_VERSION_LIMIT = 24;

/** 从文件头读宽高。没装解码库，就自己拆 JPEG/PNG 头——只为了卡片能显示正确尺寸。 */
function probeSize(buffer) {
  try {
    if (!buffer || buffer.length < 24) return { w: 0, h: 0 };
    if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
      return { w: buffer.readUInt32BE(16), h: buffer.readUInt32BE(20) };
    }
    if (buffer[0] === 0xff && buffer[1] === 0xd8) {
      let i = 2;
      while (i + 9 < buffer.length) {
        if (buffer[i] !== 0xff) { i += 1; continue; }
        const marker = buffer[i + 1];
        const len = buffer.readUInt16BE(i + 2);
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { h: buffer.readUInt16BE(i + 5), w: buffer.readUInt16BE(i + 7) };
        }
        i += 2 + len;
      }
    }
  } catch { /* ignore */ }
  return { w: 0, h: 0 };
}

/** 浅拷贝一份纯数据，避免任务之间共用同一个对象引用互相改。 */
function clonePlain(value) {
  if (value === null || typeof value !== 'object') return value;
  try { return JSON.parse(JSON.stringify(value)); } catch { return Array.isArray(value) ? value.slice() : { ...value }; }
}

function firstNonEmpty(...values) {
  for (const value of values) {
    if (value === undefined || value === null) continue;
    if (typeof value === 'string' && value.trim() === '') continue;
    return value;
  }
  return '';
}

function stringList(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    const id = String(item || '').trim();
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * 生成任务队列。
 *
 * 图片车道一次跑 2 个，视频车道一次跑 1 个；多张图片会拆成多个独立任务排在图片车道里，
 * 各自出结果、各自回写同一节点的版本列表。
 */
class Lane {
  constructor(limit) {
    this.limit = limit;
    this.running = 0;
    this.queue = [];
  }

  add(job) {
    return new Promise((resolve, reject) => {
      this.queue.push({ job, resolve, reject });
      this.pump();
    });
  }

  pump() {
    while (this.running < this.limit && this.queue.length) {
      const item = this.queue.shift();
      this.running += 1;
      Promise.resolve()
        .then(item.job)
        .then(item.resolve, item.reject)
        .finally(() => {
          this.running -= 1;
          this.pump();
        });
    }
  }
}

/**
 * 引擎选择：外部渠道模型走 provider；明确要命令行才走 cli；其余豆包模型默认走创作页原生通道。
 * 旧的客户端内置模拟通道已经下线，传 builtin / gateway / cdp 都统一按原生通道处理。
 */
function engineOf(input, config) {
  const asked = String((input && input.engine) || '').trim().toLowerCase();
  const modelRef = resolveModel(input && input.model, config);
  if (modelRef.external) return 'provider';
  if (asked === 'cli') return 'cli';
  if (asked === 'native' || asked === 'builtin' || asked === 'gateway' || asked === 'cdp') return 'native';
  const wanted = String((config && config.generator) || 'native').trim().toLowerCase();
  if (wanted === 'cli') return 'cli';
  return 'native';
}

class TaskManager {
  constructor({ store, getGateway, ledger = null, log = () => {}, nativeBridge = null, native = null, bridge = null }) {
    this.store = store;
    this.getGateway = getGateway;
    this.ledger = ledger;
    this.log = log;
    this.tasks = new Map();
    this.lanes = { image: new Lane(2), video: new Lane(1) };
    this.nativeBridge = nativeBridge || native || bridge || null;
    this.persistQueues = new Map();
    this.mediaQueue = Promise.resolve();
  }

  /** 素材落库串行排队：多张任务同时完成时不会抢同一个临时文件，素材台账也不会互相覆盖。 */
  saveMediaSafe(buffer, meta) {
    const run = this.mediaQueue.then(() => this.store.saveMedia(buffer, meta));
    this.mediaQueue = run.then(() => {}, () => {});
    return run;
  }

  /** 取原生执行桥；测试或外部可提前注入，平时用进程内共享实例。 */
  getNative() {
    if (this.nativeBridge) return this.nativeBridge;
    this.nativeBridge = getNativeBridge(this.store);
    return this.nativeBridge;
  }

  /**
   * 新建任务。原生生成要求 confirmed 严格等于布尔 true，否则直接抛 NEED_CONFIRM、不入队、不提交。
   * 图片一次要 N 张时拆成 N 个独立原生任务，共用同一个目标节点和批次标识，返回第一个任务（附带 batch 数组）；
   * 需要直接拿全部任务时用 createBatch。
   */
  create(input = {}) {
    const config = (this.store && typeof this.store.getConfig === 'function' ? this.store.getConfig() : null) || {};
    const engine = engineOf(input, config);
    if (engine !== 'native') return this.createLegacy(input, config, engine);

    if (!input || input.confirmed !== true) {
      const error = new Error('还没有确认，所以没提交生成');
      error.code = 'NEED_CONFIRM';
      error.status = 400;
      throw error;
    }

    const normalized = this.normalizeNativeInput(input);
    const rawSnap = clonePlain(input.paramsSnapshot) || {};
    const tool = String(firstNonEmpty(input.tool, rawSnap.tool)).trim();
    const isTool = Boolean(tool);
    const units = (!isTool && normalized.kind === 'image') ? Math.max(1, normalized.count || 1) : 1;
    const batchId = 'b' + crypto.randomBytes(6).toString('hex');
    const created = [];
    for (let index = 0; index < units; index += 1) {
      created.push(this.spawnNativeTask(input, normalized, { batchId, index, total: units, tool }));
    }
    if (created.length === 1) return created[0];
    const first = created[0];
    first.batch = created;
    first.batchTasks = created;
    first.batchIds = created.map((item) => item.id);
    return first;
  }

  /** 新建并返回本次产生的全部任务（多张图片时长度等于张数）。 */
  createBatch(input = {}) {
    const first = this.create(input);
    if (first && Array.isArray(first.batch)) return first.batch.slice();
    return first ? [first] : [];
  }

  /** 外部渠道与命令行旧任务：保持原来的字段形状与车道，不影响原生任务。 */
  createLegacy(input, config, engine) {
    const id = 't' + crypto.randomBytes(8).toString('hex');
    const modelRef = resolveModel(input.model, config);
    const task = {
      id,
      engine,
      kind: input.kind === 'video' ? 'video' : 'image',
      canvasId: String(input.canvasId || ''),
      nodeId: String(input.nodeId || ''),
      prompt: String(input.prompt || ''),
      ratio: String(input.ratio || ''),
      quality: String(input.quality || ''),
      model: modelRef.external ? modelRef.model : String(input.model || ''),
      providerId: modelRef.external ? modelRef.providerId : '',
      count: Number(input.count) || 1,
      duration: Number(input.duration) || 5,
      refAssetIds: Array.isArray(input.refAssetIds) ? input.refAssetIds.slice(0, 8).map(String) : [],
      audioRefIds: Array.isArray(input.audioRefIds) ? input.audioRefIds.map(String).filter(Boolean).slice(0, 3) : [],
      dialogRefAssetIds: Array.isArray(input.dialogRefAssetIds) ? input.dialogRefAssetIds.map(String).filter(Boolean).slice(0, 30) : [],
      paramsSnapshot: (input.paramsSnapshot && typeof input.paramsSnapshot === 'object') ? { ...input.paramsSnapshot } : { ratio: input.ratio || 'auto', quality: input.quality || '', duration: Number(input.duration) || 0 },
      conversationId: String(input.conversationId || ''),
      conversationTitle: String(input.conversationTitle || ''),
      builtinItemId: String(input.builtinItemId || ''),
      status: 'queued',
      message: '排队中',
      progress: 0,
      progressText: '',
      assets: [],
      createdAt: Date.now(),
      startedAt: 0,
      finishedAt: 0,
      error: '',
      cancelled: false,
      settled: false,
      finalized: false,
    };
    if (task.kind === 'video' && task.audioRefIds.length) {
      const uc = dialogUsageCost(task, (this.store.getConfig() || {}).pricing);
      task.points = uc.points;
      task.pointsEstimated = true;
      task.billingMode = 'usage_plan';
      task.usageCostText = uc.taskCostText;
    } else {
      task.points = pointsFor(task, (this.store.getConfig() || {}).pricing);
      task.pointsEstimated = true;
    }
    this.tasks.set(id, task);
    this.trim();
    const lane = this.lanes[task.kind];
    const ahead = lane.queue.length + lane.running;
    task.message = task.kind === 'video'
      ? `排队中（视频任务单车道，前面还有 ${Math.max(0, ahead - 1)} 个）`
      : `排队中（前面还有 ${Math.max(0, ahead - 1)} 个）`;
    task.progressText = task.message;
    lane.add(() => this.runTask(task)).catch((error) => this.fail(task, error));
    return task;
  }

  /** 用统一模型规则把入参整理成合法范围（比例、清晰度、时长、张数、参考素材都在这里过一遍）。 */
  normalizeNativeInput(input) {
    const rawSnap = clonePlain(input.paramsSnapshot) || {};
    const pick = (primary, fallback) => (primary !== undefined && primary !== null ? primary : fallback);
    const refSource = Array.isArray(input.refAssetIds) ? input.refAssetIds : rawSnap.refAssetIds;
    const opts = {};
    if (this.store && typeof this.store.getAsset === 'function') opts.getAsset = (id) => this.store.getAsset(id);
    return normalizeGenerateParams({
      kind: pick(input.kind, rawSnap.kind),
      model: pick(input.model, rawSnap.model),
      ratio: pick(input.ratio, rawSnap.ratio),
      quality: pick(input.quality, rawSnap.quality),
      count: pick(input.count, rawSnap.count),
      duration: pick(input.duration, rawSnap.duration),
      transparent: input.transparent === true || rawSnap.transparent === true,
      refAssetIds: Array.isArray(refSource) ? refSource : [],
    }, opts);
  }

  /** 建一条原生任务并排进对应车道，工具与普通生成走同一套字段和调度。 */
  spawnNativeTask(input, normalized, meta = {}) {
    const id = 't' + crypto.randomBytes(8).toString('hex');
    const config = (this.store && typeof this.store.getConfig === 'function' ? this.store.getConfig() : null) || {};
    const rawSnap = clonePlain(input.paramsSnapshot) || {};
    const tool = String(meta.tool || '').trim();
    const isTool = Boolean(tool);
    const snapToolParams = rawSnap.toolParams && typeof rawSnap.toolParams === 'object' ? rawSnap.toolParams : {};
    const inputToolParams = input.toolParams && typeof input.toolParams === 'object' ? input.toolParams : snapToolParams;
    const toolParams = clonePlain(inputToolParams) || {};
    const sourceAssetId = String(firstNonEmpty(input.sourceAssetId, rawSnap.sourceAssetId)).trim();
    const sourceNodeId = String(firstNonEmpty(input.sourceNodeId, rawSnap.sourceNodeId)).trim();
    const sourceItemId = String(firstNonEmpty(input.sourceItemId, rawSnap.sourceItemId)).trim();
    const sourceItemVersionRaw = firstNonEmpty(input.sourceItemVersion, rawSnap.sourceItemVersion);
    const sourceItemVersion = sourceItemVersionRaw === '' ? '' : String(sourceItemVersionRaw);
    const multiRaw = firstNonEmpty(input.multiResult, rawSnap.multiResult);
    const multiResult = multiRaw === true || multiRaw === 'true';
    const collectRaw = firstNonEmpty(input.collectAllResults, rawSnap.collectAllResults);
    const collectAllResults = collectRaw === true || collectRaw === 'true' ? true : multiResult;
    const maxRaw = Number(firstNonEmpty(input.maxResults, rawSnap.maxResults));
    const maxResults = Math.max(1, Math.min(RESULT_VERSION_LIMIT, Number.isFinite(maxRaw) && maxRaw > 0 ? Math.round(maxRaw) : ((multiResult || collectAllResults) ? RESULT_VERSION_LIMIT : 1)));

    const refs = normalized.refAssetIds.slice();
    if (sourceAssetId && !refs.includes(sourceAssetId)) {
      const known = !this.store || typeof this.store.getAsset !== 'function' || this.store.getAsset(sourceAssetId);
      if (known) refs.unshift(sourceAssetId);
    }
    const subjectIds = stringList(Array.isArray(input.subjectIds) ? input.subjectIds : rawSnap.subjectIds);
    const kind = normalized.kind === 'video' ? 'video' : 'image';
    const duration = kind === 'video'
      ? (Number(normalized.duration) || 10)
      : (Number(input.duration) || 0);
    const paramsSnapshot = {
      ...rawSnap,
      model: normalized.model,
      kind,
      ratio: normalized.ratio,
      quality: normalized.quality,
      count: isTool ? 1 : normalized.count,
      duration,
      transparent: normalized.transparent === true,
      refAssetIds: refs.slice(),
      subjectIds: subjectIds.slice(),
      tool,
      toolParams: clonePlain(toolParams) || {},
      sourceAssetId,
      sourceNodeId,
      sourceItemId,
      sourceItemVersion,
      multiResult,
      collectAllResults,
      maxResults,
    };

    const task = {
      id,
      engine: 'native',
      providerId: '',
      kind,
      canvasId: String(input.canvasId || ''),
      nodeId: String(firstNonEmpty(input.nodeId, input.resultNodeId, input.outputNodeId)),
      prompt: String(input.prompt || ''),
      ratio: normalized.ratio,
      quality: normalized.quality,
      model: normalized.model,
      modelId: normalized.model,
      modelLabel: normalized.modelLabel || '',
      count: 1,
      requestedCount: isTool ? 1 : normalized.count,
      duration,
      transparent: normalized.transparent === true,
      refAssetIds: refs,
      subjectIds,
      tool,
      toolParams: clonePlain(toolParams) || {},
      sourceAssetId,
      sourceNodeId,
      sourceItemId,
      sourceItemVersion,
      multiResult,
      collectAllResults,
      maxResults,
      paramsSnapshot,
      title: String(input.title || ''),
      x: Number.isFinite(Number(input.x)) ? Number(input.x) : 0,
      y: Number.isFinite(Number(input.y)) ? Number(input.y) : 0,
      width: Number(input.width) || 0,
      height: Number(input.height) || 0,
      confirmed: true,
      status: 'queued',
      message: '排队中',
      progress: 0,
      progressText: '排队中',
      assets: [],
      errors: [],
      skippedDuplicates: 0,
      batchId: meta.batchId || '',
      batchIndex: meta.index || 0,
      batchSize: meta.total || 1,
      createdAt: Date.now(),
      startedAt: 0,
      finishedAt: 0,
      error: '',
      cancelled: false,
      settled: false,
      finalized: false,
    };
    task.points = pointsFor(task, config.pricing);
    task.pointsEstimated = true;
    this.tasks.set(id, task);
    this.trim();
    const lane = this.lanes[kind];
    const ahead = lane.queue.length + lane.running;
    task.message = kind === 'video'
      ? `排队中（视频任务单车道，前面还有 ${Math.max(0, ahead - 1)} 个）`
      : `排队中（前面还有 ${Math.max(0, ahead - 1)} 个）`;
    task.progressText = task.message;
    tasksafeLaneAdd(this, lane, task);
    return task;
  }

  get(id) {
    return this.tasks.get(String(id || '')) || null;
  }

  list() {
    return [...this.tasks.values()]
      .filter((task) => task.status === 'queued' || task.status === 'running' || task.status === 'downloading')
      .map((task) => this.publicView(task));
  }

  /** 最近任务列表（新的在前），可按画布筛选，供任务面板展示。 */
  recent({ canvasId = '', limit = 40 } = {}) {
    const target = String(canvasId || '');
    const max = Math.max(1, Math.min(200, Number(limit) || 40));
    return [...this.tasks.values()]
      .filter((task) => !target || task.canvasId === target)
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      .slice(0, max)
      .map((task) => this.publicView(task));
  }

  publicView(task) {
    return {
      id: task.id,
      engine: task.engine || 'native',
      provider: task.providerId || '',
      kind: task.kind,
      nodeId: task.nodeId,
      canvasId: task.canvasId,
      status: task.status,
      message: task.message,
      progressText: task.progressText || task.message || '',
      error: task.error,
      assets: (task.assets || []).map((asset) => ({ ...asset })),
      builtinItemId: task.builtinItemId || '',
      createdAt: task.createdAt,
      startedAt: task.startedAt,
      finishedAt: task.finishedAt,
      progress: task.progress || 0,
      sessionSid: task.sessionSid || '',
      points: task.points || 0,
      pointsEstimated: Boolean(task.pointsEstimated),
      billingMode: task.billingMode || '',
      usageCostText: task.usageCostText || '',
      tool: task.tool || '',
      model: task.model || '',
      batchId: task.batchId || '',
      batchIndex: task.batchIndex || 0,
      batchSize: task.batchSize || 1,
    };
  }

  /** 这张画布还有没有没跑完的任务（Agent 与生成互斥用）。 */
  hasRunningForCanvas(canvasId) {
    const target = String(canvasId || '');
    if (!target) return false;
    for (const task of this.tasks.values()) {
      if (task.canvasId !== target) continue;
      if (['queued', 'running', 'downloading'].includes(task.status)) return true;
    }
    return false;
  }

  isTerminal(task) {
    return Boolean(task && (task.finalized || ['done', 'error', 'cancelled'].includes(task.status)));
  }

  cancel(id) {
    const task = this.get(id);
    if (!task) return false;
    if (this.isTerminal(task)) return false;
    task.cancelled = true;
    task.status = 'cancelled';
    task.message = '已取消（豆包那边的生成不会因此停止）';
    task.progressText = task.message;
    task.finishedAt = Date.now();
    task.finalized = true;
    this.settle(task, 'cancelled');
    return true;
  }

  /**
   * 把一次生成落进账本。任务只会结算一次——重试、补抓、取消都走这里，不会重复扣账。
   */
  settle(task, status) {
    if (!task || task.settled) return;
    task.settled = true;
    if (!this.ledger) return;
    this.ledger.record({
      kind: task.kind,
      action: 'generate',
      canvasId: task.canvasId,
      nodeId: task.nodeId,
      model: task.providerId ? `${task.providerId}:${task.model}` : (task.model || '（默认）'),
      quality: task.quality || '',
      duration: task.duration || 0,
      count: task.count || 0,
      points: task.points || 0,
      pointsEstimated: Boolean(task.pointsEstimated),
      status,
      error: task.error || '',
      ms: (task.finishedAt || Date.now()) - (task.createdAt || Date.now()),
      charsIn: String(task.prompt || '').length,
      note: !task.pointsEstimated && task.usageCostText
        ? ('豆包实扣记录：' + task.usageCostText + (task.usageCostFullText ? '（' + task.usageCostFullText + '）' : ''))
        : (task.billingMode === 'usage_plan'
          ? (status === 'done' ? '走用量套餐，按档位预估（以豆包实际扣费为准）' : '走用量套餐，未出成也可能已产生消耗（以豆包实际扣费为准）')
          : (status === 'done' ? '按档位估算' : '失败或取消也可能已产生扣费，按档位估算')),
    });
  }

  runTask(task) {
    if (task.engine === 'native') return this.runNative(task);
    if (task.engine === 'cli') return this.runCli(task);
    if (task.engine === 'provider') return this.runProvider(task);
    return this.runNative(task);
  }

  /** 交给原生桥的提交参数：工具字段、归属字段与生成参数一起原样带过去。 */
  buildSubmitOptions(task) {
    const options = {
      confirmed: true,
      kind: task.kind,
      modelId: task.modelId || task.model,
      prompt: task.prompt,
      ratio: task.ratio,
      quality: task.quality,
      duration: task.duration,
      transparent: task.transparent === true,
      refAssetIds: (task.refAssetIds || []).slice(),
      tool: task.tool || '',
      toolParams: clonePlain(task.toolParams || {}) || {},
      sourceAssetId: task.sourceAssetId || '',
      sourceNodeId: task.sourceNodeId || '',
      sourceItemId: task.sourceItemId || '',
      sourceItemVersion: task.sourceItemVersion || '',
      multiResult: Boolean(task.multiResult),
      collectAllResults: Boolean(task.collectAllResults),
      maxResults: Number(task.maxResults) || 1,
      title: task.title || '',
      x: task.x,
      y: task.y,
    };
    if (Number(task.width) > 0) options.width = Number(task.width);
    if (Number(task.height) > 0) options.height = Number(task.height);
    return options;
  }

  /**
   * 原生执行：提交一次（严格带 confirmed:true）→ 等结果 → 全部下载落库 → 合并回写节点版本。
   * 失败只按原样收尾，不切旧桥、不重试扣费、不重启豆包。
   */
  async runNative(task) {
    if (this.isTerminal(task)) return;
    task.status = 'running';
    task.startedAt = task.startedAt || Date.now();
    task.progress = 0;
    task.message = task.tool ? '正在准备素材，马上开始处理…' : '正在准备参考图…';
    task.progressText = task.message;

    if (task.confirmed !== true) {
      const error = new Error('还没有确认，所以没提交生成');
      error.code = 'NEED_CONFIRM';
      this.fail(task, error);
      await this.persistCanvas(task).catch((writeError) => this.log(`[task] ${task.id} 本地节点回写失败：${writeError.message}`));
      return;
    }

    await this.persistCanvas(task).catch((writeError) => this.log(`[task] ${task.id} 本地节点回写失败：${writeError.message}`));
    if (task.cancelled) return;

    try {
      const bridge = this.getNative();
      const submitResult = await bridge.submit(this.buildSubmitOptions(task));
      if (task.cancelled) return;
      const itemId = String((submitResult && (submitResult.itemId || submitResult.inputItemId)) || '');
      task.nativeRequestId = String((submitResult && submitResult.requestId) || '');
      task.nativeItemId = itemId;
      if (itemId) task.builtinItemId = itemId;
      task.message = task.kind === 'video' ? '豆包正在生成视频，可以先忙别的…' : '豆包正在出图，稍等一下…';
      task.progressText = task.message;
      const timeoutMs = task.kind === 'video'
        ? 25 * 60 * 1000
        : (task.tool ? 10 * 60 * 1000 : 8 * 60 * 1000);
      const result = await bridge.waitResult(submitResult, {
        kind: task.kind,
        tool: task.tool || '',
        duration: task.duration,
        ratio: task.ratio,
        multiResult: Boolean(task.multiResult || task.collectAllResults || (task.paramsSnapshot && task.paramsSnapshot.multiResult)),
        timeoutMs,
        onProgress: (percent, text) => this.handleNativeProgress(task, percent, text),
        isCancelled: () => task.cancelled === true,
      });
      if (task.cancelled) return;
      await this.completeNative(task, result);
    } catch (error) {
      if (task.cancelled) return;
      if (this.isTerminal(task)) return;
      this.fail(task, error);
      await this.persistCanvas(task).catch((writeError) => this.log(`[task] ${task.id} 本地节点回写失败：${writeError.message}`));
    }
  }

  /** 进度只往前走；任务已经结束或收到迟到的进度通知都不再改状态、不再回写。 */
  handleNativeProgress(task, percent, text) {
    if (!task || this.isTerminal(task)) return;
    const value = Number(percent);
    if (Number.isFinite(value)) task.progress = Math.max(task.progress || 0, Math.min(95, Math.round(value)));
    if (text) {
      task.message = String(text);
      task.progressText = String(text);
    }
    const now = Date.now();
    if (!task.lastProgressPersistAt || now - task.lastProgressPersistAt >= 1500) {
      task.lastProgressPersistAt = now;
      this.persistCanvas(task).catch((writeError) => this.log(`[task] ${task.id} 本地节点回写失败：${writeError.message}`));
    }
  }

  /**
   * 把桥返回的全部有效下载逐个落库。同一稳定标识（结果编号 / 地址 / 视频标识 / 内容指纹）只收一次；
   * 某一个下载失败不影响其它下载，全部失败才算整单失败。
   */
  async collectNativeDownloads(task, result) {
    const downloads = Array.isArray(result && result.downloads) ? result.downloads : [];
    const limit = Math.max(1, Math.min(RESULT_VERSION_LIMIT, Number(task.maxResults) || 1));
    const assets = [];
    const errors = [];
    const seenKeys = new Set();
    const seenAssetIds = new Set();
    let skippedDuplicates = 0;
    let ignored = 0;

    for (let index = 0; index < downloads.length; index += 1) {
      if (task.cancelled) break;
      const item = downloads[index];
      if (!item || typeof item !== 'object') { ignored += 1; continue; }
      const rawUrl = typeof item.url === 'string' ? item.url.trim() : '';
      const hasUrl = /^https?:\/\//i.test(rawUrl);
      const hasBuffer = Buffer.isBuffer(item.buffer) && item.buffer.length > 0;
      const filePath = typeof item.file === 'string' && item.file.trim() ? item.file.trim() : '';
      if (!hasUrl && !hasBuffer && !filePath) { ignored += 1; continue; }

      const stableKey = stableDownloadKey(item, rawUrl, filePath);
      if (stableKey && seenKeys.has(stableKey)) { skippedDuplicates += 1; continue; }
      if (assets.length >= limit) { ignored += 1; continue; }

      try {
        let buffer = null;
        let mime = String(item.mime || '');
        if (hasBuffer) {
          buffer = item.buffer;
        } else if (filePath) {
          buffer = await fsp.readFile(filePath);
        } else {
          const got = await downloadBuffer(rawUrl);
          buffer = got.buffer;
          mime = mime || got.mime;
        }
        if (!buffer || !buffer.length) { errors.push('下载到的内容是空的'); continue; }
        if (!stableKey) {
          const contentKey = 'sha:' + crypto.createHash('sha256').update(buffer).digest('hex');
          if (seenKeys.has(contentKey)) { skippedDuplicates += 1; continue; }
          seenKeys.add(contentKey);
        } else {
          seenKeys.add(stableKey);
        }
        const kind = item.kind === 'video' ? 'video' : (item.kind === 'image' ? 'image' : task.kind);
        const size = probeSize(buffer);
        const width = Number(item.width || item.w) || size.w || 0;
        const height = Number(item.height || item.h) || size.h || 0;
        const duration = Number(item.duration) || (kind === 'video' ? (Number(task.duration) || 0) : 0);
        const saved = await this.saveMediaSafe(buffer, {
          mime: mime || (kind === 'video' ? 'video/mp4' : 'image/png'),
          kind,
          url: hasUrl ? rawUrl : '',
          name: String(item.name || ''),
          w: width,
          h: height,
          duration,
          source: 'native',
        });
        if (!saved || !saved.id) { errors.push('结果没能存进本地素材库'); continue; }
        if (seenAssetIds.has(saved.id)) { skippedDuplicates += 1; continue; }
        seenAssetIds.add(saved.id);
        const ref = {
          id: saved.id,
          kind: saved.kind,
          w: Number(saved.w) || width,
          h: Number(saved.h) || height,
          duration: Number(saved.duration) || duration,
        };
        if (saved.coverId) ref.coverId = saved.coverId;
        assets.push(ref);
      } catch (error) {
        errors.push(String((error && error.message) || error || '下载失败'));
        this.log(`[task] ${task.id} 原生结果落库失败（第 ${index + 1} 项）：${(error && error.message) || error}`);
      }
    }
    return { assets, errors, skippedDuplicates, ignored };
  }

  /** 原生任务完成收尾：只在第一次完成时生效，重复的完成通知直接忽略。 */
  async completeNative(task, result) {
    if (!task || this.isTerminal(task)) return false;
    task.status = 'downloading';
    task.progress = Math.max(task.progress || 0, 96);
    task.message = task.kind === 'video' ? '快好了，正在把成片收进本地画布…' : '快好了，正在把图片收进本地画布…';
    task.progressText = task.message;

    const collected = await this.collectNativeDownloads(task, result);
    if (task.cancelled || this.isTerminal(task)) return false;
    if (!collected.assets.length) {
      const reason = collected.errors[0] || '豆包那边没返回可用的成品，稍后再试一次';
      throw new Error(reason);
    }
    task.assets = collected.assets.slice(0, RESULT_VERSION_LIMIT);
    task.errors = collected.errors.slice();
    task.skippedDuplicates = collected.skippedDuplicates || 0;
    task.status = 'done';
    task.progress = 100;
    task.error = '';
    task.message = task.kind === 'video' ? '已出片，已收进节点版本' : '已出图，已收进节点版本';
    task.progressText = task.message;
    task.notice = String((result && result.message) || '');
    task.finishedAt = Date.now();
    task.finalized = true;
    this.settle(task, 'done');
    await this.persistCanvas(task).catch((writeError) => this.log(`[task] ${task.id} 本地节点回写失败：${writeError.message}`));
    this.log(`[task] ${task.id} 原生完成：${task.message}（${task.assets.length} 个结果）`);
    return true;
  }

  /**
   * 把任务结果合并回写画布节点。同一张画布上的回写按 canvasId 串行排队，避免并发读旧数据互相覆盖；
   * 新素材放最前面、按素材编号去重、最多留 24 个版本，并把当前版本切到这次的新素材；旧版本一张都不删。
   */
  persistCanvas(task) {
    if (!task || !task.canvasId || !task.nodeId) return Promise.resolve();
    const key = String(task.canvasId);
    const previous = this.persistQueues.get(key) || Promise.resolve();
    const job = previous.catch(() => {}).then(() => this.applyPersistCanvas(task));
    this.persistQueues.set(key, job);
    job.then(() => {
      if (this.persistQueues.get(key) === job) this.persistQueues.delete(key);
    }, () => {
      if (this.persistQueues.get(key) === job) this.persistQueues.delete(key);
    });
    return job;
  }

  async applyPersistCanvas(task) {
    const canvas = await this.store.readCanvas(task.canvasId);
    if (!canvas) return;
    const node = (canvas.nodes || []).find((item) => item.id === task.nodeId);
    if (!node) return;

    if (task.status === 'cancelled') return;

    const decorate = (ref) => {
      const clean = {
        id: String(ref.id || ''),
        kind: ref.kind === 'video' || ref.kind === 'audio' ? ref.kind : 'image',
        w: Number(ref.w) || 0,
        h: Number(ref.h) || 0,
        duration: Number(ref.duration) || 0,
      };
      let coverId = String(ref.coverId || '');
      if (!coverId && clean.id && this.store && typeof this.store.getAsset === 'function') {
        const full = this.store.getAsset(clean.id);
        if (full && full.coverId) coverId = String(full.coverId);
      }
      if (coverId) clean.coverId = coverId;
      return clean;
    };

    if (task.status === 'done') {
      const incoming = (task.assets || []).map(decorate).filter((asset) => asset.id);
      const existing = Array.isArray(node.assets) ? node.assets.map(decorate).filter((asset) => asset.id) : [];
      const merged = [];
      const seen = new Set();
      for (const asset of [...incoming, ...existing]) {
        if (seen.has(asset.id)) continue;
        seen.add(asset.id);
        merged.push(asset);
        if (merged.length >= RESULT_VERSION_LIMIT) break;
      }
      if (incoming.length) {
        node.assets = merged;
        node.activeAssetId = incoming[0].id;
        if (task.paramsSnapshot && task.paramsSnapshot.ratio) {
          node.ratio = String(task.paramsSnapshot.ratio).slice(0, 12);
        }
        if (typeof this.store.decorateAssets === 'function') this.store.decorateAssets(node.assets);
      }
      node.status = 'done';
      node.statusText = task.message || (task.kind === 'video' ? '已出片，已收进节点版本' : '已出图，已收进节点版本');
      if (task.usageCostText && (task.billingMode === 'usage_plan' || !task.pointsEstimated)) node.usageCostText = task.usageCostText;
    } else if (task.status === 'error') {
      node.status = 'error';
      node.statusText = task.error || task.message || '这次没成，换个提示词或稍后再试';
      if (task.usageCostText && !task.pointsEstimated) node.usageCostText = task.usageCostText;
      else if (task.billingMode === 'usage_plan') node.usageCostText = '';
    } else if (['queued', 'running', 'downloading'].includes(task.status)) {
      node.status = task.status === 'queued' ? 'queued' : 'running';
      node.statusText = task.message || '排队准备中…';
    } else {
      return;
    }

    if (task.builtinItemId || task.nativeItemId) {
      node.builtinItemId = String(task.builtinItemId || task.nativeItemId || '').slice(0, 80);
    }
    node.updatedAt = Date.now();
    await this.store.saveCanvas(task.canvasId, canvas);
  }

  /**
   * 外部渠道引擎：按 model 前缀找到 config.providers 里的那条渠道，
   * 用 OpenAI 兼容接口出图/出片，回来照样落素材库、回写节点。
   * 不占豆包原生通道，也不碰客户端界面。
   */
  async runProvider(task) {
    if (task.cancelled) return;
    task.status = 'running';
    task.startedAt = Date.now();
    task.progress = 0;
    let outputs = [];
    try {
      const config = this.store.getConfig() || {};
      let adapter;
      let label = '外部渠道';
      if (task.providerId === 'jimeng-cli') {
        label = '即梦官方积分';
        adapter = new DreaminaCliProvider({ dataDir: this.store.dataDir, config });
      } else {
        const provider = listProviders(config).find((item) => item.id === task.providerId);
        if (!provider) throw new Error(`外部渠道「${task.providerId}」不在配置里了，重新配一下再试`);
        label = provider.label;
        adapter = new ExternalProvider(provider);
      }
      const refFiles = this.resolveRefFiles(task);
      const kindText = task.kind === 'video' ? '视频' : '图片';
      task.message = task.providerId === 'jimeng-cli' ? `即梦积分正在生成${kindText}…` : `外部渠道「${label}」正在生成${kindText}…`;
      task.progress = 20;
      const onProgress = (text) => { if (!task.cancelled) task.message = text; };
      if (process.env.HERONBO_NATIVE_MOCK === '1') {
        const mockLabel = task.providerId === 'jimeng-cli' ? '即梦积分通道' : label;
        for (let step = 1; step <= 8; step++) {
          if (task.cancelled) return outputs;
          task.progress = Math.min(80, 20 + step * 8);
          task.message = mockLabel + '演示生成中… ' + task.progress + '%';
          await new Promise((r) => setTimeout(r, 220));
        }
        const bridge = this.nativeBridge || getNativeBridge(this.store);
        const countN = task.kind === 'image' ? Math.max(1, Math.min(4, Number(task.count) || 1)) : 1;
        const pngBuf = bridge._makeMockPng(task.ratio || (task.kind === 'video' ? '9:16' : '1:1'));
        outputs = Array.from({ length: countN }, () => ({ b64: pngBuf.toString('base64'), mime: 'image/png' }));
        task.message = '演示出片完成，正在放进卡片…';
      } else {
        outputs = task.kind === 'video'
          ? await adapter.generateVideo({ model: task.model, prompt: task.prompt, ratio: task.ratio, quality: task.quality, duration: task.duration, refFiles, videoRefMode: (task.paramsSnapshot && task.paramsSnapshot.videoRefMode) || 'omni', onProgress })
          : await adapter.generateImage({ model: task.model, prompt: task.prompt, ratio: task.ratio, quality: task.quality, count: task.count, refFiles, onProgress });
      }
      if (task.cancelled) return;
      if (!outputs.length) throw new Error(`外部渠道「${label}」没返回可用的成品`);

      task.status = 'downloading';
      task.message = `渠道返回 ${outputs.length} 个结果，正在取回…`;
      task.progress = 60;
      const assets = [];
      for (const item of outputs) {
        if (task.cancelled) return;
        try {
          let buffer;
          let mime = item.mime || '';
          if (item.file) {
            buffer = await fs.promises.readFile(item.file);
          } else if (item.b64) {
            buffer = Buffer.from(item.b64.replace(/^data:[^;]+;base64,/, ''), 'base64');
          } else {
            const got = await downloadBuffer(item.url);
            buffer = got.buffer;
            mime = mime || got.mime;
          }
          const size = probeSize(buffer);
          const asset = await this.saveMediaSafe(buffer, {
            mime,
            kind: task.kind === 'video' ? 'video' : 'image',
            url: item.url || '',
            w: size.w,
            h: size.h,
            source: 'generated',
          });
          assets.push({ id: asset.id, kind: asset.kind, w: asset.w, h: asset.h, duration: asset.duration });
        } catch (error) {
          this.log(`[task] ${task.id} 渠道成品入库失败：${error.message}`);
        }
      }
      if (!assets.length) throw new Error('渠道返回了结果，但一个都没取回来');

      task.assets = assets;
      task.status = 'done';
      task.progress = 100;
      task.message = `完成，外部渠道生成 ${assets.length} 个${kindText}`;
      task.finishedAt = Date.now();
      task.finalized = true;
      this.settle(task, 'done');
      await this.persistCanvas(task).catch((error) => this.log(`[task] ${task.id} 本地节点回写失败：${error.message}`));
      this.log(`[task] ${task.id} 外部渠道完成：${task.message}`);
    } catch (error) {
      if (task.cancelled) return;
      this.fail(task, error);
      await this.persistCanvas(task).catch((writeError) => this.log(`[task] ${task.id} 本地节点回写失败：${writeError.message}`));
    } finally {
      cleanupOutputs(outputs);
    }
  }

  /** 把画布节点上的参考素材 id 换成 CLI 能直接读的本机文件路径。 */
  resolveRefFiles(task) {
    const files = [];
    const mediaDir = this.store.mediaDir;
    for (const id of task.refAssetIds || []) {
      try {
        const asset = this.store.getAsset(id);
        if (!asset) continue;
        const ext = path.extname(asset.file || '') || '.png';
        const candidates = [
          path.join(mediaDir, String(id).slice(0, 32) + ext),
          path.join(mediaDir, String(asset.file || '')),
        ].filter(Boolean);
        const hit = candidates.find((item) => { try { return fs.existsSync(item); } catch { return false; } });
        const directPath = typeof this.store.assetPath === 'function' ? this.store.assetPath(asset) : '';
        if (directPath && fs.existsSync(directPath) && !files.includes(directPath)) files.push(directPath);
        else if (hit) files.push(hit);
        else this.log(`[task] ${task.id} 参考素材找不到本地文件：${id}`);
      } catch { /* 单个素材跳过 */ }
    }
    return files;
  }

  /**
   * 命令行会一步步报状态。收到哪一步就把进度条推到对应位置——
   * 这些是它真跑到的阶段，不是拿时间猜的。
   */
  readCliStage(task, stage, detail) {
    if (task._keepVideoMsg) {
      const pct = { init: 6, writing: 12, tool: 20, result: 28 }[stage];
      if (pct && pct > (task.progress || 0)) task.progress = pct;
      task.message = '正在生成视频，出好后会自动放进这张卡…';
      task.progressText = task.message;
      return;
    }
    const pct = { init: 8, writing: 30, tool: 55, result: 88 }[stage];
    if (!pct || pct <= (task.progress || 0)) return;
    task.progress = pct;
    const isVideo = task.kind === 'video';
    if (stage === 'init') task.message = isVideo ? '正在连接豆包准备出片…' : '已连上豆包，开始干活…';
    else if (stage === 'writing') task.message = isVideo ? '正在提交视频生成任务…' : '豆包在构思画面…';
    else if (stage === 'tool') task.message = isVideo ? '豆包正在生成视频，请稍等…' : '豆包在调工具出图…';
    else task.message = isVideo ? '视频出好了，正在收进这张卡片…' : '出结果了，正在取回…';
    task.progressText = task.message;
  }

  /** 命令行引擎：显式指定 engine:'cli' 时才走，开一个豆包终端 agent 干活，拿回短链再下载落库。 */
  async runCli(task) {
    if (task.cancelled) return;
    task.status = 'running';
    task.startedAt = Date.now();
    task.progress = 0;
    const config = this.store.getConfig() || {};
    const kindText = task.kind === 'video' ? '视频' : '图片';
    const workDir = path.join(this.store.dataDir, 'cli_runs', task.id);

    try {
      const refIdList = (Array.isArray(task.dialogRefAssetIds) && task.dialogRefAssetIds.length)
        ? task.dialogRefAssetIds.slice()
        : (Array.isArray(task.refAssetIds) ? task.refAssetIds.slice() : []);
      if (task.kind === 'video' && Array.isArray(task.audioRefIds)) {
        for (const aid of task.audioRefIds) {
          const sid = String(aid || '');
          if (sid && !refIdList.includes(sid)) refIdList.push(sid);
        }
      }
      const orderedRefs = [];
      const resolvedById = new Map();
      for (const rid of refIdList) {
        const sid = String(rid || '');
        if (!sid) continue;
        const found = this.resolveRefFiles({ ...task, refAssetIds: [sid] });
        resolvedById.set(sid, found);
        if (!found.length) continue;
        const asset = (this.store && typeof this.store.getAsset === 'function') ? this.store.getAsset(sid) : null;
        for (const f of found) {
          if (orderedRefs.some((x) => x.file === f)) continue;
          let k = asset && (asset.kind === 'audio' || asset.kind === 'video') ? asset.kind : '';
          if (!k) {
            if (/\.(mp4|mov|webm|m4v)$/i.test(f)) k = 'video';
            else if (/\.(mp3|wav|m4a|ogg|flac|aac)$/i.test(f)) k = 'audio';
            else k = 'image';
          }
          orderedRefs.push({ kind: k, file: f });
        }
      }
      const missingAudio = (task.kind === 'video' && Array.isArray(task.audioRefIds))
        ? task.audioRefIds.some((aid) => !(resolvedById.get(String(aid || '')) || []).length)
        : false;
      if (missingAudio) {
        const missingErr = new Error('音频素材在本地找不到了，请重新把音频文件拖进画布再试一次');
        missingErr.dialogRaw = true;
        throw missingErr;
      }
      const hasAudio = task.kind === 'video' && orderedRefs.some((r) => r.kind === 'audio');
      if (hasAudio) task._keepVideoMsg = true;
      task.message = task.kind === 'video'
        ? '正在生成视频，出好后会自动放进这张卡…'
        : '豆包积分通道正在生成图片（通常 30 秒~2 分钟）…';

      const prompt = hasAudio
        ? cliBridge.buildDialogVideoPrompt(task, orderedRefs)
        : cliBridge.buildPrompt(task, orderedRefs.filter((r) => r.kind !== 'audio').map((r) => r.file));
      this.diag(`[task] ${task.id} CLI prompt:\n${prompt}`);

      const timeoutMs = task.kind === 'video'
        ? Number(config.cliVideoTimeoutMs) || 600000
        : Number(config.cliImageTimeoutMs) || 300000;
      const submitTimeoutMs = 240000;

      const result = await cliBridge.runCli({
        prompt,
        workDir,
        timeoutMs: hasAudio ? submitTimeoutMs : timeoutMs,
        submitOnly: hasAudio,
        onStage: (stage, detail) => this.readCliStage(task, stage, detail),
      });
      if (task.cancelled) return;

      if (hasAudio) {
        if (result.submittedAsync && result.videoTaskId) {
          this.log(`[task] ${task.id} 视频任务已受理，开始按任务号查结果（任务号 ${result.videoTaskId}）`);
          this.diag(`[task] ${task.id} video_task_id=${result.videoTaskId} session=${result.sessionId || ''}`);
          const hasVisualRef = orderedRefs.some((r) => r.kind === 'image' || r.kind === 'video');
          try {
            const asyncUrls = await this.waitDialogVideoResult(task, {
              conversationId: result.sessionId || '',
              videoTaskId: result.videoTaskId,
              timeoutMs: Math.max(timeoutMs, 1800000),
            });
            result.urls = asyncUrls;
            result.ok = true;
          } catch (waitErr) {
            const m = String((waitErr && waitErr.message) || '');
            if (!hasVisualRef && /视频生成失败|未消耗视频生成额度/.test(m) && !/再连一张/.test(m)) {
              const friendly = new Error('这次只挂了音频、没有连画面参考图，模型那边不收单独音频参考（没扣次数）。把一张人物图或画面图跟这段音频一起连到视频卡上再试，就能正常出片了');
              friendly.dialogRaw = true;
              throw friendly;
            }
            throw waitErr;
          }
        }
      }

      if (!result.ok) {
        if (hasAudio) {
          const cleanMsg = cleanDialogSubmitFailure(result, submitTimeoutMs);
          const submitErr = new Error(cleanMsg);
          submitErr.dialogRaw = true;
          throw submitErr;
        }
        const replyText = String(result.text || result.stderr || '').trim();
        const cleanedReply = replyText
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter((s) => s && !/^RESULT_URL:/i.test(s) && !/^\[\w+\]\(https?:/i.test(s))
          .join(' ')
          .slice(0, 480);
        let reasonText = '';
        if (result.reason === 'timeout') {
          reasonText = `生成超时了（等了 ${Math.round(timeoutMs / 60000)} 分钟还没出片，可能排队太久或审核卡住），可以点重试再试一次`;
        } else if (result.reason === 'cli_not_found') {
          reasonText = '没找到本机的豆包助手程序，请到工作台「设置」里检查豆包助手是否装好';
        } else if (cleanedReply) {
          reasonText = cleanedReply;
        } else {
          reasonText = `这次生成没成功（${result.reason || '未知原因'}），可能是版权或内容审核拦截、也可能是额度不足，建议换一句提示词或换个模型再试一次`;
        }
        const failErr = new Error(reasonText);
        failErr.dialogRaw = true;
        throw failErr;
      }

      task.status = 'downloading';
      task.message = task.kind === 'video' ? '视频做好了，正在下载收进卡片…' : `已生成 ${result.urls.length} 个结果，正在下载…`;

      const assets = [];
      const isVideoKind = task.kind === 'video';
      const looksVideo = (buf, mime) => {
        if (!buf || !buf.length) return false;
        if (String(mime || '').toLowerCase().startsWith('video/')) return true;
        if (buf.length > 12 && buf.toString('ascii', 4, 8) === 'ftyp') return true;
        return Boolean(buf.length > 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3);
      };
      const sortedUrls = hasAudio ? (result.urls || []).slice() : (result.urls || []).slice();
      if (isVideoKind) {
        sortedUrls.sort((a, b) => {
          const score = (u) => (/\.mp4(\?|$)/i.test(u) ? 0 : (/video/i.test(u) ? 1 : 2));
          return score(a) - score(b);
        });
      }
      for (const url of sortedUrls) {
        if (task.cancelled) return;
        if (isVideoKind && assets.length >= Math.max(1, Number(task.count) || 1)) break;
        try {
          const downloaded = await cliBridge.downloadUrl(url);
          if (isVideoKind && !looksVideo(downloaded.buffer, downloaded.mime)) {
            this.log(`[task] ${task.id} 跳过非视频链接：${url}`);
            continue;
          }
          const size = probeSize(downloaded.buffer);
          const asset = await this.saveMediaSafe(downloaded.buffer, {
            mime: isVideoKind ? (String(downloaded.mime || '').startsWith('video/') ? downloaded.mime : 'video/mp4') : (downloaded.mime || ''),
            kind: isVideoKind ? 'video' : 'image',
            url,
            w: size.w,
            h: size.h,
            source: 'generated',
          });
          assets.push({ id: asset.id, kind: asset.kind, w: asset.w, h: asset.h, duration: asset.duration });
        } catch (error) {
          this.log(`[task] ${task.id} CLI 结果下载失败（${url}）：${error.message}`);
        }
      }

      const localCandidates = Array.isArray(result.files) ? result.files.map((f) => f.path) : [];
      if (isVideoKind && !assets.length) {
        try {
          const names = await fsp.readdir(workDir);
          for (const name of names) {
            if (/\.(mp4|mov|webm)$/i.test(name)) {
              const full = path.join(workDir, name);
              if (!localCandidates.includes(full)) localCandidates.push(full);
            }
          }
        } catch {}
      }
      if (!assets.length && localCandidates.length) {
        task.message = '成品已下载到本地，正在收下…';
        for (const file of localCandidates) {
          try {
            const buffer = await fsp.readFile(file);
            if (isVideoKind && !looksVideo(buffer, '')) continue;
            const size = probeSize(buffer);
            const asset = await this.saveMediaSafe(buffer, {
              mime: isVideoKind ? 'video/mp4' : '',
              kind: isVideoKind ? 'video' : 'image',
              url: '',
              w: size.w,
              h: size.h,
              source: 'generated',
            });
            assets.push({ id: asset.id, kind: asset.kind, w: asset.w, h: asset.h, duration: asset.duration });
          } catch (error) {
            this.log(`[task] ${task.id} 本地成品入库失败（${file}）：${error.message}`);
          }
        }
      }

      if (!assets.length) {
        const emptyErr = new Error(task.kind === 'video'
          ? '视频生成结束了，但没拿到能用的视频文件（可能被审核撤回或返回的不是视频链接），可以换个提示词重试'
          : '豆包跑完了，但没拿到能用的成品（链接下不下来、本地也没有新文件）');
        emptyErr.dialogRaw = true;
        throw emptyErr;
      }

      task.assets = assets;
      task.status = 'done';
      task.progress = 100;
      task.message = `完成，生成 ${assets.length} 个${kindText}`;
      task.finishedAt = Date.now();
      task.finalized = true;
      this.settle(task, 'done');
      await this.persistCanvas(task).catch((error) => this.log(`[task] ${task.id} 本地节点回写失败：${error.message}`));
      this.log(`[task] ${task.id} CLI 完成：${task.message}`);
    } catch (error) {
      if (task.cancelled) return;
      this.fail(task, error);
      await this.persistCanvas(task).catch((writeError) => this.log(`[task] ${task.id} 本地节点回写失败：${writeError.message}`));
    }
  }

  /**
   * 视频任务已被后台受理后，按任务号轮询那条专属结果消息，拿到视频下载地址或官方失败原因。
   */
  async waitDialogVideoResult(task, { conversationId, videoTaskId, timeoutMs = 600000 } = {}) {
    const startAt = Date.now();
    while (Date.now() - startAt < timeoutMs) {
      if (task.cancelled) {
        const cancelErr = new Error('已取消这次生成');
        cancelErr.code = 'CANCELLED';
        throw cancelErr;
      }
      const st = await this.getNative().evaluate(cliBridge.DIALOG_VIDEO_CHECK_JS, [String(conversationId || ''), String(videoTaskId || '')], 20000)
        .catch(() => ({ state: 'running', note: 'eval_error' }));
      if (st && st.cost) applyDialogActualCost(task, st.cost);
      if (st && st.state === 'failed') {
        const failErr = new Error(String(st.reason || '视频生成失败，请稍后重试'));
        failErr.dialogRaw = true;
        throw failErr;
      }
      if (st && st.state === 'success' && Array.isArray(st.urls) && st.urls.length) {
        this.log(`[task] ${task.id} 异步出片完成，拿到 ${st.urls.length} 个候选地址`);
        return st.urls;
      }
      const elapsed = Date.now() - startAt;
      const pct = Math.min(92, Math.max(Number(task.progress) || 10, Math.round(12 + (elapsed / timeoutMs) * 80)));
      task.progress = pct;
      task.message = (task.usageCostText && !task.pointsEstimated)
        ? '视频生成中 · ' + task.usageCostText
        : '正在生成视频，出好后会自动放进这张卡…';
      task.progressText = task.message;
      await new Promise((r) => setTimeout(r, 5000));
    }
    const lastCheck = await this.getNative().evaluate(cliBridge.DIALOG_VIDEO_CHECK_JS, [String(conversationId || ''), String(videoTaskId || '')], 20000).catch(() => null);
    if (lastCheck && lastCheck.cost) applyDialogActualCost(task, lastCheck.cost);
    if (lastCheck && lastCheck.state === 'failed') {
      const failErr = new Error(String(lastCheck.reason || '视频生成失败，请稍后重试'));
      failErr.dialogRaw = true;
      throw failErr;
    }
    if (lastCheck && lastCheck.state === 'success' && Array.isArray(lastCheck.urls) && lastCheck.urls.length) {
      this.log(`[task] ${task.id} 最后确认时拿到 ${lastCheck.urls.length} 个候选地址`);
      return lastCheck.urls;
    }
    const timeoutErr = new Error(`视频等了 ${Math.round(timeoutMs / 60000)} 分钟还没出好，豆包那边可能还在排队。可以稍后在豆包对话记录里看看这条任务出没出好，出了可以直接拖进画布`);
    timeoutErr.dialogRaw = true;
    throw timeoutErr;
  }

  fail(task, error) {
    if (!task || this.isTerminal(task)) return;
    task.status = 'error';
    task.error = task.engine === 'native' ? nativeErrorText(error) : friendlyError(error);
    task.message = task.error;
    task.progressText = task.error;
    task.finishedAt = Date.now();
    task.finalized = true;
    this.settle(task, 'error');
    this.diag(`[task] ${task.id} 失败：${(error && error.stack) || error}`);
    this.log(`[task] ${task.id} 失败：${task.error}`);
  }

  /** 任务级诊断日志：写到 data/logs/tasks.log，出问题时有据可查。 */
  diag(line) {
    try {
      const dir = path.join(this.store.dataDir, 'logs');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, 'tasks.log');
      try { if (fs.statSync(file).size > 1024 * 1024) fs.renameSync(file, file + '.1'); } catch { /* 首次写 */ }
      fs.appendFileSync(file, '=== ' + new Date().toISOString() + ' ===\n' + line + '\n');
    } catch { /* 日志失败不影响任务 */ }
  }

  trim() {
    if (this.tasks.size <= 300) return;
    const finished = [...this.tasks.values()]
      .filter((task) => task.finishedAt)
      .sort((a, b) => a.finishedAt - b.finishedAt);
    for (const task of finished) {
      if (this.tasks.size <= 250) break;
      this.tasks.delete(task.id);
    }
  }
}

/** 下载项的稳定标识：优先用结果编号，其次地址、视频标识或本地文件路径。 */
function stableDownloadKey(item, rawUrl, filePath) {
  const explicit = firstNonEmpty(item.resultId, item.assetId, item.id, item.sha256, item.sha, item.uid, item.key);
  if (explicit !== '') return 'id:' + String(explicit);
  if (rawUrl) return 'url:' + rawUrl;
  if (item.vid) return 'vid:' + String(item.vid);
  if (filePath) return 'file:' + filePath;
  return '';
}

/** 原生通道报错转成白话；只展示现状与下一步，不甩技术细节。 */
function nativeErrorText(error) {
  try {
    const text = humanizeError(error);
    if (text) return text;
  } catch { /* 兜底走通用翻译 */ }
  return friendlyError(error);
}

function tasksafeLaneAdd(manager, lane, task) {
  lane.add(() => manager.runTask(task)).catch(async (error) => {
    if (manager.isTerminal(task)) return;
    manager.fail(task, error);
    await manager.persistCanvas(task).catch((writeError) => manager.log(`[task] ${task.id} 本地节点回写失败：${writeError.message}`));
  });
}

function mergedPricing(custom = {}) {
  const c = custom || {};
  return {
    note: c.note || DEFAULT_PRICING.note,
    image: {
      perSheet: { ...DEFAULT_PRICING.image.perSheet, ...(c.image && c.image.perSheet) },
      modelFactor: { ...DEFAULT_PRICING.image.modelFactor, ...(c.image && c.image.modelFactor) },
    },
    video: {
      perSecond: { ...DEFAULT_PRICING.video.perSecond, ...(c.video && c.video.perSecond) },
    },
  };
}

/** 视频参考带音频时走用量套餐：按底层实际采用的模型、清晰度与时长算预估花费。 */
function dialogUsageCost(input = {}, custom) {
  const spec = cliBridge.resolveDialogVideoSpec({
    model: input.model,
    quality: input.quality,
    duration: input.duration,
    ratio: input.ratio,
    title: input.videoName,
  });
  const qUsed = spec.resolution ? spec.resolution.toUpperCase() : '720P';
  const est = estimatePoints({
    kind: 'video',
    model: spec.modelVersion,
    quality: qUsed,
    duration: spec.duration,
  }, mergedPricing(custom));
  const points = Math.round((Number(est.points) || 0) * 10) / 10;
  const rate = Number(est.rate) || 0;
  if (points > 0 && rate > 0) {
    return {
      points,
      rate,
      duration: spec.duration,
      quality: qUsed,
      costText: `走用量套餐扣点：预计约 ${points} 点（${rate} 点/秒 × ${spec.duration} 秒，按 ${qUsed} 估算），不扣免费视频次数`,
      taskCostText: `预估消耗约 ${points} 点（走用量套餐）`,
    };
  }
  return {
    points: 0,
    rate: 0,
    duration: spec.duration,
    quality: qUsed,
    costText: '走用量套餐扣点，不扣免费视频次数（这个模型档位暂未配预估单价，以豆包实际扣费为准）',
    taskCostText: '走用量套餐扣点',
  };
}

/** 用豆包消息里记下的真实扣点覆盖预估文本，豆包记多少就显示多少。 */
function applyDialogActualCost(task, c) {
  if (!task || !c || typeof c.points !== 'number' || !Number.isFinite(c.points)) return false;
  const pool = String(c.poolLabel || '').trim();
  task.actualPoints = c.points;
  task.points = c.points;
  task.pointsEstimated = false;
  task.usageCostFullText = String(c.fullText || '').trim();
  task.usageCostText = c.free
    ? '本轮消耗免费'
    : (pool ? `实扣 ${c.points} 点（${pool}）` : `实扣 ${c.points} 点`);
  if (/套餐/.test(pool)) task.billingMode = 'usage_plan';
  return true;
}

/** 生成前先按档位估算；估不出来就记 0，不让定价问题挡住生成。 */
function pointsFor(task, custom) {
  if (task.providerId) return 0;
  try {
    const est = estimatePoints({
      kind: task.kind,
      model: task.model,
      quality: task.quality,
      duration: task.duration,
      count: task.count,
    }, mergedPricing(custom));
    return Math.round((Number(est.points) || 0) * 10) / 10;
  } catch {
    return 0;
  }
}

function cleanDialogSubmitFailure(result, submitMs) {
  const raw = String((result && result.text) || '').trim();
  if (result && result.reason === 'timeout') {
    return `提交视频任务超时了（等了 ${Math.round(submitMs / 60000)} 分钟还没提交上），豆包助手可能正忙，可以点重试再试一次`;
  }
  if (result && result.reason === 'cli_not_found') {
    return '没找到本机的豆包助手程序，请到工作台「设置」里检查豆包助手是否装好';
  }
  if (raw) {
    const errLine = raw.split(/\r?\n/).map((s) => s.trim()).find((s) => /^SUBMIT_ERROR\s*[:：]/i.test(s));
    if (errLine) {
      const t = errLine.replace(/^SUBMIT_ERROR\s*[:：]\s*/i, '').trim();
      if (t) return t.slice(0, 360);
    }
    const noiseRe = /^(查找合适的工具|已查看相关技能|已查阅相关资料|已上传文件|已生成视频|已调用工具|已读取文件|正在|思考中|参数已由你在画布确认|本次使用\s*\S+\s*生成，预计等待|工具本次返回的是|工具返回的是|RESULT_URL|TASK_SUBMITTED)/i;
    const skipRe = /异步任务提交成功回执|不能编造|尚未返回视频链接|不要.*重复调用|完成后会自动|本次生成将消耗付费额度/;
    const keep = [];
    for (const line of raw.split(/\r?\n/)) {
      const s = line.trim().replace(/^[-*•]\s*/, '');
      if (!s || noiseRe.test(s) || skipRe.test(s)) continue;
      if (s.length < 6 && !/失败|错误|不支持|额度|版权|审核|会员|无效/.test(s)) continue;
      keep.push(s);
    }
    const joined = keep.join(' ').replace(/\s+/g, ' ').trim();
    if (joined.length >= 8) return joined.slice(0, 360);
  }
  return '这次视频任务没能提交上去（可能是当前模型不支持这种参考素材组合、额度不够，或提示词触发了审核），可以换一句提示词或调整参考素材后再试一次';
}

function friendlyError(error) {
  const message = String((error && error.message) || error || '未知错误');
  if (error && error.dialogRaw) return message;
  if (/^外部渠道「/.test(message)) return message;
  if (/没等到生成结果|桥超时|timeout/i.test(message)) {
    return '豆包没有回结果（可能卡在确认弹窗、会话跳转或排队）。已记录桥接日志：设置 → 打开数据目录 → logs/bridge.log。原始信息：' + message;
  }
  if (/豆包工作客户端没启动|豆包工作没启动|豆包工作没登录|豆包工作桥失败|找不到输入框|调试端口/i.test(message)) {
    return '豆包工作客户端没就绪：点左侧「启动豆包工作」，在客户端里登录后重试。原始信息：' + message;
  }
  if (/ECONNREFUSED|fetch failed|连不上网关/i.test(message)) {
    return '连不上本机豆包网关：先启动 doubao2api（start.bat），登录豆包工作版后再试。原始信息：' + message;
  }
  if (/Not logged in|未登录|扫码/i.test(message)) {
    return '豆包还没登录：在左侧「豆包」卡片点「扫码登录豆包」，用手机豆包 App 扫码后重试。原始信息：' + message;
  }
  if (/401|403/.test(message)) {
    return '网关没有登录豆包：打开 doubao2api 管理页扫码登录，或检查 API Key。原始信息：' + message;
  }
  if (/额度|次数|会员|套餐|专属能力/.test(message)) {
    return '豆包账号当前不可用：' + message;
  }
  return message;
}

module.exports = { TaskManager, engineOf, friendlyError, dialogUsageCost };