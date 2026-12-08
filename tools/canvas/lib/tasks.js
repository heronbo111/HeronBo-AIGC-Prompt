const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const fsp = fs.promises;
const { grabLatest, baselineSrcs, listPages } = require('./cdp_grab');
const { DEFAULT_PRICING, estimatePoints } = require('./pricing');
const builtin = require('./builtin-canvas');
const cliBridge = require('./cli_bridge');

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

/**
 * 生成任务队列。
 *
 * 为什么分两条车道：视频一单要等好几分钟，如果和图片共用一条队列，
 * 后面排着的图片全被堵住；反过来图片偶尔并发两张也没问题。
 * 网关自己有 RPM 限制（默认 20），这里的并发刻意保守。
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
 * 引擎选择：显式指定优先，否则按配置里的 generator（默认 gateway，等 CLI 跑通再切）。
 * cli = 豆包官方命令行；gateway = CDP 桥；builtin = 客户端内置画布。
 */
function engineOf(input, config) {
  const asked = String((input && input.engine) || '').trim();
  if (asked === 'builtin') return 'builtin';
  if (asked === 'gateway' || asked === 'cdp') return 'gateway';
  if (asked === 'cli') return 'cli';
  // 默认走豆包官方命令行（doubao.exe）：整个过程不打开、不点击豆包客户端。
  // CDP 那套要操作客户端界面，不能当默认——只有显式传 engine=gateway 才用。
  const wanted = String((config && config.generator) || 'cli').trim();
  if (wanted === 'cdp' || wanted === 'gateway') return 'gateway';
  if (wanted === 'builtin') return 'builtin';
  return 'cli';
}

class TaskManager {
  constructor({ store, getGateway, ledger = null, log = () => {} }) {
    this.store = store;
    this.getGateway = getGateway;
    this.ledger = ledger;
    this.log = log;
    this.tasks = new Map();
    this.lanes = { image: new Lane(2), video: new Lane(1) };
  }

  create(input) {
    const id = 't' + crypto.randomBytes(8).toString('hex');
    const task = {
      id,
      engine: engineOf(input, this.store.getConfig() || {}),
      kind: input.kind === 'video' ? 'video' : 'image',
      canvasId: String(input.canvasId || ''),
      nodeId: String(input.nodeId || ''),
      prompt: String(input.prompt || ''),
      ratio: String(input.ratio || ''),
      quality: String(input.quality || ''),
      model: String(input.model || ''),
      count: Number(input.count) || 1,
      duration: Number(input.duration) || 5,
      refAssetIds: Array.isArray(input.refAssetIds) ? input.refAssetIds.slice(0, 8).map(String) : [],
      conversationId: String(input.conversationId || ''),
      conversationTitle: String(input.conversationTitle || ''),
      builtinItemId: String(input.builtinItemId || ''),
      status: 'queued',
      message: '排队中',
      assets: [],
      createdAt: Date.now(),
      startedAt: 0,
      finishedAt: 0,
      error: '',
      cancelled: false,
    };
    task.points = pointsFor(task, (this.store.getConfig() || {}).pricing);
    task.pointsEstimated = true;
    this.tasks.set(id, task);
    this.trim();
    const lane = this.lanes[task.kind];
    const ahead = lane.queue.length + lane.running;
    task.message = task.kind === 'video'
      ? `排队中（视频任务单车道，前面还有 ${Math.max(0, ahead - 1)} 个）`
      : `排队中（前面还有 ${Math.max(0, ahead - 1)} 个）`;
    lane.add(() => this.runTask(task)).catch((error) => this.fail(task, error));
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

  publicView(task) {
    return {
      id: task.id,
      engine: task.engine || 'gateway',
      kind: task.kind,
      nodeId: task.nodeId,
      canvasId: task.canvasId,
      status: task.status,
      message: task.message,
      error: task.error,
      assets: task.assets,
      builtinItemId: task.builtinItemId || '',
      createdAt: task.createdAt,
      startedAt: task.startedAt,
      finishedAt: task.finishedAt,
      progress: task.progress || 0,
      sessionSid: task.sessionSid || '',
      points: task.points || 0,
      pointsEstimated: Boolean(task.pointsEstimated),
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

  cancel(id) {
    const task = this.get(id);
    if (!task) return false;
    if (task.status === 'done' || task.status === 'error' || task.status === 'cancelled') return false;
    task.cancelled = true;
    task.status = 'cancelled';
    task.message = '已取消（豆包那边的生成不会因此停止）';
    task.finishedAt = Date.now();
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
      model: task.model || '（默认）',
      quality: task.quality || '',
      duration: task.duration || 0,
      count: task.count || 0,
      points: task.points || 0,
      pointsEstimated: true,
      status,
      error: task.error || '',
      ms: (task.finishedAt || Date.now()) - (task.createdAt || Date.now()),
      charsIn: String(task.prompt || '').length,
      note: status === 'done' ? '按档位估算' : '失败或取消也可能已产生扣费，按档位估算',
    });
  }

  /**
   * 内置画布执行器：本地前台点确认后，真正在内置画布里提交并等结果。
   * 与旧 run() 的区别：不走网关、不走 actMedia，全部动作都落在内置画布的 UI 上。
   */
  async runBuiltin(task) {
    if (task.cancelled) return;
    task.status = 'running';
    task.startedAt = Date.now();
    const cfg = this.store.getConfig() || {};
    const conversationId = String(task.conversationId || cfg.conversationId || '');
    const conversationTitle = String(task.conversationTitle || cfg.conversationTitle || '豆包无限画布项目交接');
    const port = Number(cfg.doubaoworkPort) || 9333;
    if (!conversationId) throw new Error('内置画布缺少 conversationId：请在本地生成面板里填写目标会话');
    let itemId = task.builtinItemId;
    try {
      builtin.setActiveConversation(conversationId);
      task.message = '连接内置画布…';
      await builtin.ensureBuiltinCanvas({
        canvasId: task.canvasId,
        conversationId,
        title: conversationTitle,
        // 画布没开就自己去找：按对话标题把画布产物点出来。用户不用再去豆包里
        // 手动点「更多技能 → 打开画布」，点了生成就能往下走。
        autoOpen: true,
      }, port);
      if (task.cancelled) return;

      if (!itemId) {
        task.message = task.kind === 'video' ? '在内置画布创建视频节点…' : '在内置画布创建图片节点…';
        const created = await builtin.createBuiltinGenerationNode(task.kind, port);
        itemId = (created.created && created.created[0] && created.created[0].id) || '';
        if (!itemId) {
          // 按钮点了、8 秒里一个节点都没多出来：多半是豆包那边画布根本没就绪。
          // 别只说"没返回 id"——没人看得懂，也找不到该点哪。
          const bad = new Error('豆包画布没建出新节点：先在豆包客户端把画布打开、能手动点出一个生成节点，再回来点生成。');
          bad.code = 'canvas-no-new-node';
          throw bad;
        }
        task.builtinItemId = itemId;
      }
      if (task.cancelled) return;

      task.message = '写入提示词并同步参数…';
      await builtin.fillBuiltinPromptForItem(itemId, task.prompt, port);
      const configured = await builtin.configureBuiltinGeneration(itemId, {
        kind: task.kind,
        model: task.model,
        ratio: task.ratio,
        duration: task.duration,
        quality: task.quality,
      }, port);
      task.builtinLabel = configured && configured.model || '';
      if (task.cancelled) return;

      // 提交前的基线：只认新出现的媒体，避免把内置画布上旧结果当成这次结果。
      const before = await builtin.readBuiltinGeneration(itemId, port);
      const baseline = new Set((before.node.media || []).map((entry) => entry.src).filter(Boolean));

      task.message = task.kind === 'video' ? '提交到内置画布，等待视频…' : '提交到内置画布，等待图片…';
      const clicked = await builtin.startBuiltinGeneration(itemId, port);
      task.submittedAt = Date.now();
      this.log(`[task] ${task.id} 内置提交 item=${itemId} send=${JSON.stringify(clicked)}`);

      const waited = await builtin.waitBuiltinGeneration(itemId, {
        port,
        timeoutMs: task.kind === 'video' ? 600000 : 240000,
        intervalMs: 5000,
        baseline,
      });
      if (task.cancelled) return;
      const node = waited.node || {};
      let media = (node.media || []).filter((entry) => entry && entry.src && !baseline.has(entry.src));
      if (!media.length) {
        const state = String(node.generationState || '').toLowerCase();
        throw new Error(`内置画布没有回传媒体（状态：${state || '未知'}）`);
      }

      task.status = 'downloading';
      task.message = `从内置画布取回结果（${media.length} 个）…`;
      const assets = [];
      for (const entry of media.slice(0, task.kind === 'image' ? 4 : 1)) {
        if (task.cancelled) return;
        try {
          const downloaded = await builtin.downloadBuiltinMedia(entry.src, port);
          const asset = await this.store.saveMedia(downloaded.buffer, {
            mime: downloaded.mime || (task.kind === 'video' ? 'video/mp4' : 'image/png'),
            kind: task.kind,
            url: entry.src,
            w: Number(entry.width) || 0,
            h: Number(entry.height) || 0,
            duration: Number(entry.duration) || 0,
            source: 'builtin',
          });
          if (!assets.some((item) => item.id === asset.id)) {
            assets.push({ id: asset.id, kind: asset.kind, w: asset.w, h: asset.h, duration: asset.duration });
          }
        } catch (error) {
          this.log(`[task] ${task.id} 内置媒体下载失败（${entry.src}）：${error.message}`);
        }
      }
      if (!assets.length) throw new Error('内置画布结果下载失败，没有可落库的媒体');
      task.assets = assets;
      task.status = 'done';
      task.message = task.kind === 'video'
        ? `完成，内置画布生成 ${assets.length} 个视频`
        : `完成，内置画布生成 ${assets.length} 张图片`;
      task.finishedAt = Date.now();
      this.settle(task, 'done');
      await this.persistCanvas(task).catch((error) => this.log(`[task] ${task.id} 本地节点回写失败：${error.message}`));
      this.log(`[task] ${task.id} 内置完成：${task.message}`);
    } catch (error) {
      if (task.cancelled) return;
      this.fail(task, error);
      await this.persistCanvas(task).catch((writeError) => this.log(`[task] ${task.id} 本地节点回写失败：${writeError.message}`));
    }
  }

  runTask(task) {
    if (task.engine === 'builtin') return this.runBuiltin(task);
    if (task.engine === 'cli') return this.runCli(task);
    return this.run(task);
  }

  /** 把画布节点上的参考素材 id 换成 CLI 能直接读的本机文件路径。 */
  resolveRefFiles(task) {
    const files = [];
    const mediaDir = this.store.mediaDir;
    for (const id of task.refAssetIds || []) {
      try {
        const asset = this.store.getAsset(id);
        if (!asset) continue;
        // 素材库实际文件名是 id 前 32 位，而 index.json 的 file 字段记的是完整 id，两个都要试。
        const ext = path.extname(asset.file || '') || '.png';
        const candidates = [
          path.join(mediaDir, String(id).slice(0, 32) + ext),
          path.join(mediaDir, String(asset.file || '')),
        ].filter(Boolean);
        const hit = candidates.find((item) => { try { return fs.existsSync(item); } catch { return false; } });
        if (hit) files.push(hit);
        else this.log(`[task] ${task.id} 参考素材找不到本地文件：${id}`);
      } catch { /* 单个素材跳过 */ }
    }
    return files;
  }

  /**
   * CLI 引擎：开一个豆包终端 agent 干活，拿回短链再下载落库。
   * 不依赖客户端、不占 9333；失败就是失败，不拖累队列。
   */
  /**
   * 命令行会一步步报状态。收到哪一步就把进度条推到对应位置——
   * 这些是它真跑到的阶段，不是拿时间猜的。
   */
  readCliStage(task, stage, detail) {
    const pct = { init: 8, writing: 30, tool: 55, result: 88 }[stage];
    if (!pct || pct <= (task.progress || 0)) return;   // 只往前走，别来回跳
    task.progress = pct;
    if (stage === 'init') task.message = '已连上豆包，开始干活…';
    else if (stage === 'writing') task.message = '豆包在构思画面…';
    else if (stage === 'tool') task.message = '豆包在调工具出图…';
    else task.message = '出结果了，正在取回…';
  }

  async runCli(task) {
    if (task.cancelled) return;
    task.status = 'running';
    task.startedAt = Date.now();
    task.progress = 0;
    const config = this.store.getConfig() || {};
    const kindText = task.kind === 'video' ? '视频' : '图片';
    const workDir = path.join(this.store.dataDir, 'cli_runs', task.id);

    try {
      const refFiles = this.resolveRefFiles(task);
      task.message = task.kind === 'video'
        ? '豆包 CLI 正在生成视频（通常 1~5 分钟）…'
        : '豆包 CLI 正在生成图片（通常 30 秒~2 分钟）…';

      const prompt = cliBridge.buildPrompt(task, refFiles);
      this.diag(`[task] ${task.id} CLI prompt:\n${prompt}`);

      const timeoutMs = task.kind === 'video'
        ? Number(config.cliVideoTimeoutMs) || 600000
        : Number(config.cliImageTimeoutMs) || 300000;

      const result = await cliBridge.runCli({
        prompt,
        workDir,
        timeoutMs,
        onStage: (stage, detail) => this.readCliStage(task, stage, detail),
      });
      if (task.cancelled) return;

      if (!result.ok) {
        const reasonText = {
          cli_not_found: '找不到 doubao 命令行，请确认已安装豆包 CLI',
          timeout: `豆包 CLI 超时（${Math.round(timeoutMs / 1000)} 秒）`,
          no_url: '豆包 CLI 跑完了，但没输出结果链接',
          exit_nonzero: `豆包 CLI 退出码 ${result.code}`,
          spawn_failed: '豆包 CLI 启动失败',
          child_error: '豆包 CLI 进程异常',
        }[result.reason] || `豆包 CLI 失败（${result.reason || '未知'}）`;
        throw new Error(reasonText);
      }

      task.status = 'downloading';
      task.message = `CLI 返回 ${result.urls.length} 个结果，正在下载…`;

      const assets = [];
      for (const url of result.urls) {
        if (task.cancelled) return;
        try {
          const downloaded = await cliBridge.downloadUrl(url);
          const size = probeSize(downloaded.buffer);
          const asset = await this.store.saveMedia(downloaded.buffer, {
            mime: downloaded.mime || '',
            kind: task.kind === 'video' ? 'video' : 'image',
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

      // 链接被 CDN 限流、或者它压根没贴链接时，成品就在工作目录里，直接收下。
      if (!assets.length && Array.isArray(result.files) && result.files.length) {
        task.message = '命令行把成品放在本地，正在收下…';
        for (const file of result.files) {
          try {
            const buffer = await fsp.readFile(file.path);
            const size = probeSize(buffer);
            const asset = await this.store.saveMedia(buffer, {
              mime: '',
              kind: task.kind === 'video' ? 'video' : 'image',
              url: '',
              w: size.w,
              h: size.h,
              source: 'generated',
            });
            assets.push({ id: asset.id, kind: asset.kind, w: asset.w, h: asset.h, duration: asset.duration });
          } catch (error) {
            this.log(`[task] ${task.id} 本地成品入库失败（${file.path}）：${error.message}`);
          }
        }
      }

      if (!assets.length) throw new Error('豆包跑完了，但没拿到能用的成品（链接下不下来、本地也没有新文件）');

      task.assets = assets;
      task.status = 'done';
      task.progress = 100;
      task.message = `完成，CLI 生成 ${assets.length} 个${kindText}`;
      task.finishedAt = Date.now();
      this.settle(task, 'done');
      await this.persistCanvas(task).catch((error) => this.log(`[task] ${task.id} 本地节点回写失败：${error.message}`));
      this.log(`[task] ${task.id} CLI 完成：${task.message}`);
    } catch (error) {
      if (task.cancelled) return;
      this.fail(task, error);
      await this.persistCanvas(task).catch((writeError) => this.log(`[task] ${task.id} 本地节点回写失败：${writeError.message}`));
    }
  }

  async persistCanvas(task) {
    if (!task.canvasId || !task.nodeId) return;
    const canvas = await this.store.readCanvas(task.canvasId);
    if (!canvas) return;
    const node = (canvas.nodes || []).find((item) => item.id === task.nodeId);
    if (!node) return;
    node.status = task.status === 'done' ? 'done' : task.status === 'error' ? 'error' : node.status;
    node.statusText = task.message || task.error || '';
    node.builtinItemId = task.builtinItemId || node.builtinItemId || '';
    node.updatedAt = Date.now();
    if (task.status === 'done') {
      node.assets = (task.assets || []).map((asset) => ({ ...asset }));
    }
    await this.store.saveCanvas(task.canvasId, canvas);
  }

  async run(task) {
    if (task.cancelled) return;
    task.status = 'running';
    task.startedAt = Date.now();
    const gateway = this.getGateway();
    let baseline = null;
    let watchPort = 9333;
    let sessionWatch = null;
    let sessionBaseMap = null;

    try {
      const refKey = await this.prepareRef(task, gateway);      if (task.cancelled) return;
      task.message = task.kind === 'video'
        ? '豆包正在生成视频（通常 1~5 分钟）…'
        : '豆包正在生成图片…';

      // 桥接取结果不可靠（豆包有时只在某个标签页渲染），这里并行开一个直连 CDP 的看守：
      // 谁先拿到结果用谁的，桥接那边超时也不影响出片。
      let sid = '';
      try { sid = gateway.sessionSidFor ? gateway.sessionSidFor(task.canvasId) || '' : ''; } catch { /* ignore */ }
      const port = Number((this.store.getConfig() || {}).doubaoworkPort) || 9333;
      // 看守不再要求已知会话 id：先拍一张"当前页面已有媒体"的基线，
      // 之后只认基线里没有的新图。否则第一次生成（会话还没绑定）时看守是关着的，
      // 桥接又看不见后台标签页，就成了"豆包出图了画布收不到"。
      let watcher = null;
      if (gateway.kind === 'doubaowork') {
        watchPort = port;
        baseline = await baselineSrcs({ port, sid }).catch(() => new Set());
        // 基线一个都没读到，说明这会儿页面根本渲染不出来——这时开看守只会把旧图当新图抓，
        // 宁可不看，让桥自己去等结果（等不到就明确报失败，别假装成功）。
        if (baseline && baseline.size) {
          watcher = (async () => {
          for (let i = 0; i < 70; i += 1) {
            await new Promise((resolve) => setTimeout(resolve, 5000));
            if (task.cancelled) return null;
            const got = await grabLatest({ port, sid, kind: task.kind, exclude: baseline }).catch(() => []);
            if (got && got.length) return got;
          }
          return null;
          })();
        }
        // 会话条数基线：必须在桥发消息之前拍，之后"多出来的那条"才是本轮。
        sessionBaseMap = await this.sessionBase(gateway, port, task.canvasId).catch(() => null);
      }
      const bridge = (async () => (task.kind === 'video'
        ? gateway.generateVideo({ prompt: task.prompt, ratio: task.ratio, refKey, canvasId: task.canvasId, duration: task.duration, quality: task.quality, model: task.model })
        : gateway.generateImage({ prompt: task.prompt, ratio: task.ratio, refKey, canvasId: task.canvasId, quality: task.quality, count: task.count, model: task.model })))();

      // 第三路：从提交起就盯会话记录。桥在页面上常常等到七八分钟还看不见图，
      // 而豆包那边两三分钟就出片了，中间这几分钟干等着最亏。
      sessionWatch = this.watchSession(task, gateway, port, 10 * 60 * 1000, sessionBaseMap).catch(() => false);

      let payload = null;
      let grabbed = null;
      let bridgeError = null;
      const racers = [
        bridge.then((data) => ({ from: 'bridge', data }), (error) => ({ from: 'bridge-error', error })),
      ];
      if (watcher) racers.push(watcher.then((list) => (list && list.length ? { from: 'grab', list } : new Promise(() => {}))));
      racers.push(sessionWatch.then((ok) => (ok ? { from: 'session' } : new Promise(() => {}))));
      const winner = await Promise.race(racers);

      if (winner.from === 'session') {
        // 会话记录这一路已经连资产和画布节点一起写完了，直接交差。
        return;
      }
      if (winner.from === 'grab') {
        grabbed = winner.list;
      } else if (winner.from === 'bridge-error') {
        bridgeError = winner.error;
        const late = watcher ? await watcher : null;
        if (late && late.length) grabbed = late;
        else if (await sessionWatch) return;
        else throw bridgeError;
      } else {
        payload = winner.data;
      }
      let payloadJson = '';
      try { payloadJson = JSON.stringify(payload); } catch { payloadJson = '<unserializable>'; }
      this.diag(`[task] ${task.id} bridge 返回 typeof=${typeof payload} json=${String(payloadJson).slice(0, 300)}`);
      if (task.cancelled) return;

      if (grabbed) {
        task.status = 'downloading';
        task.message = `已从豆包页面直接取回（${grabbed.length} 个）…`;
        // 桥接可能还在傻等，掐掉它，别把后面的生成任务堵在串行队列里。
        try { if (gateway.abortCurrent) gateway.abortCurrent(); } catch { /* ignore */ }
        const assets = [];
        for (const item of grabbed) {
          const asset = await this.store.saveMedia(item.buffer, {
            mime: item.mime || '',
            kind: task.kind,
            url: item.url || '',
            w: item.w || 0,
            h: item.h || 0,
            duration: item.duration || 0,
            source: 'collected',
          });
          assets.push({ id: asset.id, kind: asset.kind, w: asset.w, h: asset.h, duration: asset.duration });
        }
        task.assets = assets;
        task.status = 'done';
        task.message = `完成，生成 ${assets.length} 个${task.kind === 'video' ? '视频' : '图片'}（直连取回）`;
        task.finishedAt = Date.now();
        // 顺手把这次真正落到的会话 id 记下来，下次看守就能直接盯那一页。
        const chatSid = (grabbed[0] && grabbed[0].chatSid) || sid;
        task.sessionSid = chatSid;
        try { if (gateway.rememberSession) gateway.rememberSession(task.canvasId, chatSid); } catch { /* ignore */ }
        this.settle(task, 'done');
        // 后端自己把结果写回画布节点：以前只靠前端轮询 applyTask，画布页一关/一卡结果就丢在素材库里。
        await this.persistCanvas(task).catch((error) => this.log(`[task] ${task.id} 本地节点回写失败：${error.message}`));
        this.log(`[task] ${task.id} 完成（直连取回）：${task.message}`);
        return;
      }

      const items = Array.isArray(payload.data) ? payload.data : [];
      if (!items.length) {
        const shape = payload === null || payload === undefined
          ? String(payload)
          : 'keys=' + Object.keys(payload).join(',') + ' data=' + typeof payload.data;
        this.diag(`[task] ${task.id} 结果为空：payload(${shape}) 来自=${payload === null ? '?' : 'gateway'}`);
        const hint = payload.message ? String(payload.message) : '网关没有返回任何结果';
        throw new Error(hint);
      }

      task.status = 'downloading';
      task.message = `下载结果（${items.length} 个）…`;
      const assets = [];
      for (const item of items) {
        if (task.cancelled) return;
        const url = item.url || item.video_url || item.videoUrl || '';
        if (!url) continue;
        const downloaded = await gateway.download(url);
        const kind = task.kind === 'video' ? 'video' : 'image';
        const asset = await this.store.saveMedia(downloaded.buffer, {
          mime: downloaded.mime || item.mime || '',
          kind,
          url,
          name: item.name || '',
          w: Number(item.width) || 0,
          h: Number(item.height) || 0,
          duration: Number(item.duration) || 0,
          source: 'generated',
        });
        let record = assets.find((entry) => entry.id === asset.id);
        if (!record) {
          record = { id: asset.id, kind: asset.kind, w: asset.w, h: asset.h, duration: asset.duration };
          assets.push(record);
        }
        // 视频封面也顺手存一份，卡片上先显示封面，点开才加载视频。
        const coverUrl = item.cover_url || item.coverUrl || '';
        if (kind === 'video' && coverUrl) {
          try {
            const cover = await gateway.download(coverUrl);
            const coverAsset = await this.store.saveMedia(cover.buffer, {
              mime: cover.mime,
              kind: 'image',
              url: coverUrl,
              source: 'generated',
            });
            record.coverId = coverAsset.id;
          } catch (error) {
            this.log('[task] 视频封面下载失败（不影响视频）:', error.message);
          }
        }
      }

      if (!assets.length) throw new Error('结果里没有可下载的媒体地址');
      task.assets = assets;
      task.status = 'done';
      task.message = task.kind === 'video'
        ? `完成，生成 ${assets.length} 个视频`
        : `完成，生成 ${assets.length} 张图片`;
      task.finishedAt = Date.now();
      try { if (gateway.sessionSidFor) task.sessionSid = gateway.sessionSidFor(task.canvasId) || ''; } catch { /* ignore */ }
      this.settle(task, 'done');
      // 同上：后端回写，保证纯 API 调用也能闭环。
      await this.persistCanvas(task).catch((error) => this.log(`[task] ${task.id} 本地节点回写失败：${error.message}`));
      this.log(`[task] ${task.id} 完成：${task.message}`);
    } catch (error) {
      if (task.cancelled) return;
      // 桥接超时/报错时，客户端可能其实已经出片了：按基线再直连抓一次（只认新出现的媒体）。
      if (baseline) {
        const late = await grabLatest({ port: watchPort, sid: '', kind: task.kind, exclude: baseline }).catch(() => []);
        if (late && late.length && !task.cancelled) {
          const assets = [];
          for (const item of late) {
            try {
              const asset = await this.store.saveMedia(item.buffer, {
                mime: item.mime || '',
                kind: task.kind,
                url: item.url || '',
                w: item.w || 0,
                h: item.h || 0,
                duration: item.duration || 0,
                source: 'collected',
              });
              assets.push({ id: asset.id, kind: asset.kind, w: asset.w, h: asset.h, duration: asset.duration });
            } catch { /* 单个失败跳过 */ }
          }
          if (assets.length) {
            task.assets = assets;
            task.status = 'done';
            task.error = '';
            task.message = `桥接没等到，但客户端已出片，已直接取回 ${assets.length} 个`;
            task.finishedAt = Date.now();
            task.sessionSid = (late[0] && late[0].chatSid) || task.sessionSid || '';
            this.settle(task, 'done');
            await this.persistCanvas(task).catch((writeError) => this.log(`[task] ${task.id} 本地节点回写失败：${writeError.message}`));
            this.diag(`[task] ${task.id} 桥接失败后补抓成功：${assets.length} 个`);
            this.log(`[task] ${task.id} 补抓成功：${task.message}`);
            return;
          }
        }
      }
      // 桥报错了但会话看守还在跑：让它先收（豆包那边可能刚好刚出片）。
      if (sessionWatch && await sessionWatch) return;
      if (await this.watchSession(task, gateway, watchPort, 300000, sessionBaseMap).catch(() => false)) return;
      this.fail(task, error);
      // 失败也要落到节点上，否则画布上永远停在「生成中」。
      await this.persistCanvas(task).catch((writeError) => this.log(`[task] ${task.id} 本地节点回写失败：${writeError.message}`));
    }
  }

  /** 可能是本次任务会话的那几个：画布记着的 + 客户端当前开着的会话页。 */
  async sessionCandidates(gateway, port, canvasId) {
    const list = [];
    let bound = '';
    try { bound = gateway && gateway.sessionSidFor ? gateway.sessionSidFor(canvasId) || '' : ''; } catch { /* ignore */ }
    if (bound) list.push(bound);
    // 画布没记住会话号（上一轮失败时不会记），就从客户端当前开着的会话页里拿：
    // 桥发消息一定是在某个会话页里发的，页面地址里那串数字就是会话号。
    if (port) {
      try {
        const pages = await listPages(port);
        for (const page of pages) {
          const m = String(page.url || '').match(/chat\/(\d{10,})/);
          if (m && !list.includes(m[1])) list.push(m[1]);
        }
      } catch { /* ignore */ }
    }
    return list;
  }

  /** 提交前记下每个会话已经有多少条：之后只有"变多了"才算本轮，免把上一轮的图当成新的。 */
  async sessionBase(gateway, port, canvasId) {
    const base = {};
    const exe = cliBridge.resolveCliExe();
    if (!exe) return base;
    for (const sid of await this.sessionCandidates(gateway, port, canvasId)) {
      const result = await cliBridge.exportRows(exe, sid).catch(() => null);
      base[sid] = ((result && result.rows) || []).length;
    }
    return base;
  }

  /** 扫一遍会话记录，看这次任务的回复有没有落地。命中返回 {sid, url}。 */
  async sessionHit(task, gateway, port, base) {
    if (!gateway || gateway.kind !== 'doubaowork') return null;
    const exe = cliBridge.resolveCliExe();
    if (!exe) return null;

    const candidates = await this.sessionCandidates(gateway, port, task.canvasId);
    if (!candidates.length) return null;

    const needle = String(task.prompt || '').replace(/@\S+/g, '').replace(/\s+/g, '').slice(0, 10);
    for (const sid of candidates) {
      const result = await cliBridge.exportRows(exe, sid).catch(() => null);
      const rows = (result && result.rows) || [];
      // 提交前就有的那几条不算：本轮一定是在基线之后多出来的。
      if (base && Number.isFinite(base[sid]) && rows.length <= base[sid]) continue;
      const last = rows[rows.length - 1];
      const answer = String((last && last.response) || '');
      if (!answer) continue;
      const urls = cliBridge.pickUrls(cliBridge.extractUrls(answer));
      if (!urls.length) continue;
      // 认"哪条是本轮"：最后一条的提问里得有这次的字。对不上就是别的会话，跳过。
      if (needle && !String((last && last.query) || '').replace(/\s+/g, '').includes(needle)) continue;
      return { sid, url: urls[urls.length - 1] };
    }
    return null;
  }

  /** 把会话里那条结果下载进来、记账、写回节点。成了返回 true。 */
  async takeSessionHit(task, gateway, hit) {
    task.status = 'downloading';
    task.message = '从会话记录取回结果…';
    // 桥可能还在原地傻等，掐掉它，别把后面的任务堵住。
    try { if (gateway.abortCurrent) gateway.abortCurrent(); } catch { /* ignore */ }
    let asset = null;
    try {
      const got = await cliBridge.downloadUrl(hit.url);
      const size = probeSize(got.buffer);
      asset = await this.store.saveMedia(got.buffer, {
        mime: got.mime || '',
        kind: task.kind,
        url: hit.url,
        w: size.w,
        h: size.h,
        source: 'collected',
      });
    } catch (error) {
      this.log(`[task] ${task.id} 会话里的链接下载失败：${error.message}`);
      return false;
    }
    if (!asset) return false;

    task.assets = [{ id: asset.id, kind: asset.kind, w: asset.w, h: asset.h, duration: asset.duration }];
    task.status = 'done';
    task.error = '';
    task.message = `完成，生成 1 个${task.kind === 'video' ? '视频' : '图片'}（会话记录取回）`;
    task.finishedAt = Date.now();
    task.sessionSid = hit.sid;
    try { if (gateway.rememberSession) gateway.rememberSession(task.canvasId, hit.sid); } catch { /* ignore */ }
    this.settle(task, 'done');
    await this.persistCanvas(task).catch((error) => this.log(`[task] ${task.id} 本地节点回写失败：${error.message}`));
    this.log(`[task] ${task.id} 会话取回成功：${hit.sid} ${hit.url}`);
    return true;
  }

  /**
   * 从提交那一刻起就一直盯着会话记录：豆包一出片就拿回来，不等桥。
   * 每 20 秒问一次（导出一次两秒上下，不花点数），最多盯 deadlineMs 那么久。
   */
  async watchSession(task, gateway, port, deadlineMs, base) {
    if (!gateway || gateway.kind !== 'doubaowork') return false;
    if (!cliBridge.resolveCliExe()) return false;
    const startedAt = Date.now();
    let saidOnce = false;
    while (Date.now() - startedAt < deadlineMs) {
      await new Promise((resolve) => setTimeout(resolve, 20000));
      if (task.cancelled) return false;
      if (task.status === 'done' || task.status === 'error') return false;   // 别人先收了，别抢
      let hit = null;
      try { hit = await this.sessionHit(task, gateway, port, base); } catch { hit = null; }
      if (!hit) {
        if (!saidOnce) { saidOnce = true; task.message = '页面里还没看到结果，盯着会话记录…'; }
        continue;
      }
      if (await this.takeSessionHit(task, gateway, hit)) return true;
    }
    return false;
  }

  fail(task, error) {
    task.status = 'error';
    task.error = friendlyError(error);
    task.message = task.error;
    task.finishedAt = Date.now();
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

  async prepareRef(task, gateway) {
    // 参考素材可来自多条上游连线：每条连线取它的一张。
    // 按类型分别限流（图片 6 / 视频 1 / 音频 1），这样主体挂满 6 张形象时音色也不会被挤掉
    // —— 桥那边 --video/--audio 本来也只能各带一条。
    const refs = [];
    const seen = new Set();
    let images = 0;
    let videos = 0;
    let audios = 0;
    for (const id of task.refAssetIds) {
      const asset = this.store.getAsset(id);
      if (!asset || !['image', 'video', 'audio'].includes(asset.kind) || seen.has(asset.id)) continue;
      // 图片任务只吃图片参考：视频/音频既送不进桥，复制到 refs 也是白占地方。
      if (task.kind !== 'video' && asset.kind !== 'image') continue;
      if (asset.kind === 'image') {
        if (images >= 6) continue;
        images += 1;
      } else if (asset.kind === 'video') {
        if (videos >= 1) continue;
        videos += 1;
      } else {
        if (audios >= 1) continue;
        audios += 1;
      }
      seen.add(asset.id);
      refs.push(asset);
    }
    if (!refs.length) return [];
    task.message = `准备参考素材（${refs.length} 个）…`;
    const prepared = [];
    for (const asset of refs) {
      const file = this.store.assetPath(asset);
      const stat = await fsp.stat(file).catch(() => null);
      if (!stat || stat.size < 128) {
        throw new Error(`参考素材「${asset.name || asset.id.slice(0, 8)}」的本地文件无效（${stat ? stat.size + ' 字节' : '不存在'}），请重新上传这张素材后再生成。`);
      }
      if (gateway.kind === 'doubaowork') {
        // 豆包工作客户端：把素材复制成带语义名字的文件，让豆包直接按路径读。
        const preparedPath = await gateway.prepareRefFile(file, asset.name, task.canvasId, asset.kind);
        prepared.push({ path: preparedPath, kind: asset.kind });
      } else {
        // 外部网关模式只支持图片参考：视频 / 音频素材跳过。
        if (asset.kind !== 'image') continue;
        if (asset.gatewayKey) { prepared.push({ path: asset.gatewayKey, kind: 'image' }); continue; }
        const buffer = await fsp.readFile(this.store.assetPath(asset));
        const rawName = asset.name || `${asset.id}.png`;
        const filename = /\.[a-z0-9]{2,5}$/i.test(rawName) ? rawName : `${rawName}.png`;
        const uploaded = await gateway.uploadImage(buffer, filename, asset.mime);
        await this.store.setAssetGatewayKey(asset.id, uploaded.uri);
        prepared.push({ path: uploaded.uri, kind: 'image' });
        break; // 外部网关单参考图限制
      }
    }
    return prepared;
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

/** 生成前先按档位估算；估不出来就记 0，不让定价问题挡住生成。 */
function pointsFor(task, custom) {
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

function friendlyError(error) {
  const message = String((error && error.message) || error || '未知错误');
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

module.exports = { TaskManager, friendlyError };
