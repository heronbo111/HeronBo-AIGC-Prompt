/**
 * 即梦画布 CLI（dreamina-canvas）这条生成渠道。
 *
 * 和 config.json 里的外部渠道不一样：不用填接口地址和密钥，走本机已经登录的
 * dreamina-canvas 命令行；出图 / 出视频都落到用户在即梦里的一个专用画布
 * 「豆包画布 · 即梦通道」，生成完下载回本地素材库，和豆包、外部渠道一个走法。
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { RATIOS } = require('./models');

const PROVIDER_ID = 'jimeng-cli';
const PROVIDER_LABEL = '即梦画布 CLI';
const PROJECT_NAME = '豆包画布 · 即梦通道';

const _statusCache = { at: 0, value: null };
const _modelsCache = { at: 0, loading: null, data: null };
const _projectCache = new Map();

function findExe() {
  const cands = [];
  const envExe = String(process.env.DREAMINA_CANVAS_EXE || '').trim();
  if (envExe) cands.push(envExe);
  const exeName = process.platform === 'win32' ? 'dreamina-canvas.exe' : 'dreamina-canvas';
  cands.push(path.join(os.homedir(), 'bin', exeName));
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (dir && dir.trim()) cands.push(path.join(dir.trim(), exeName));
  }
  for (const item of cands) {
    try {
      if (item && fs.statSync(item).isFile()) return item;
    } catch { /* 候选路径不存在就跳过 */ }
  }
  return '';
}

/** 跑一句命令行，收齐 stdout / stderr；超时就结束进程。 */
function run(args, timeoutMs = 60000) {
  return new Promise((resolve) => {
    const exe = findExe();
    if (!exe) {
      resolve({ code: -1, stdout: '', stderr: '', spawnError: '没找到 dreamina-canvas 命令行' });
      return;
    }
    let child;
    try {
      child = spawn(exe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ code: -1, stdout: '', stderr: '', spawnError: error.message });
      return;
    }
    const out = [];
    const err = [];
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(result);
    };
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.stderr.on('data', (chunk) => err.push(chunk));
    child.on('error', (error) => finish({
      code: -1, spawnError: error.message,
      stdout: Buffer.concat(out).toString('utf8'),
      stderr: Buffer.concat(err).toString('utf8'),
    }));
    child.on('close', (code, signal) => finish({
      code, signal,
      stdout: Buffer.concat(out).toString('utf8'),
      stderr: Buffer.concat(err).toString('utf8'),
    }));
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* 已经退出 */ }
      finish({
        code: -2, timedOut: true,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      });
    }, timeoutMs);
  });
}

/** 命令行返回的是 JSON 回执：优先按行找，找不到再整段试一遍。 */
function parseEnvelope(text) {
  const raw = String(text || '');
  const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (!lines[i].startsWith('{')) continue;
    try { return JSON.parse(lines[i]); } catch { /* 继续往上找 */ }
  }
  try { return JSON.parse(raw.trim()); } catch { /* 不是 JSON */ }
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(raw.slice(start, end + 1)); } catch { /* 解析不了 */ }
  }
  return null;
}

function errorText(env, result) {
  const errObj = env && env.error;
  const bits = [];
  if (errObj && errObj.message) bits.push(String(errObj.message));
  const diags = (errObj && Array.isArray(errObj.diagnostics)) ? errObj.diagnostics : [];
  for (const d of diags) {
    if (d && d.detail) bits.push(String(d.detail));
  }
  if (env && typeof env.message === 'string' && env.message) bits.push(env.message);
  if (!bits.length) {
    const tail = String((result && (result.stderr || result.stdout)) || '').trim().split(/\r?\n/).filter(Boolean).slice(-2);
    if (tail.length) bits.push(tail.join(' '));
  }
  if (!bits.length && result && result.spawnError) bits.push(result.spawnError);
  if (!bits.length && result && result.timedOut) bits.push('命令超时了');
  return bits.join('；').slice(0, 400) || '没有详细报错';
}

/** 看即梦账号登没登录、剩多少积分（缓存一分钟）。 */
async function status(force = false) {
  const exe = findExe();
  if (!exe) return { installed: false, loggedIn: false, account: '', credits: 0, error: '没装即梦画布工具' };
  if (!force && _statusCache.value && Date.now() - _statusCache.at < 60000) return _statusCache.value;
  const result = await run(['auth', 'account', '--format', 'json'], 20000);
  const env = parseEnvelope(result.stdout) || parseEnvelope(result.stderr);
  let value;
  if (result.code === 0 && env && env.ok) {
    const data = env.data || {};
    value = {
      installed: true,
      loggedIn: true,
      account: String(data.displayName || ''),
      vip: Boolean(data.isVip),
      credits: Math.round(Number(data.availableCredits) || 0) || 0,
      error: '',
    };
  } else {
    value = {
      installed: true,
      loggedIn: false,
      account: '',
      vip: false,
      credits: 0,
      error: errorText(env, result) || '还没登录',
    };
  }
  _statusCache.at = Date.now();
  _statusCache.value = value;
  return value;
}

function modeSpec(mode) {
  const flags = {};
  for (const flag of (mode && Array.isArray(mode.flags) ? mode.flags : [])) {
    if (flag && flag.flag) flags[flag.flag] = flag;
  }
  const ratioFlag = flags['--ratio'];
  const resFlag = flags['--resolution'];
  const countFlag = flags['--count'];
  const durFlag = flags['--duration'];
  const resolutions = (resFlag && Array.isArray(resFlag.values)) ? resFlag.values.map(String) : [];
  const qualityMap = {};
  for (const value of resolutions) {
    const key = value.toUpperCase();
    if (!qualityMap[key]) qualityMap[key] = value;
  }
  const countMin = countFlag && countFlag.min != null ? Number(countFlag.min) : 1;
  const countMax = countFlag && countFlag.max != null ? Number(countFlag.max) : Math.max(1, countMin);
  let duration = null;
  if (durFlag) {
    if (Array.isArray(durFlag.values) && durFlag.values.length) {
      const nums = durFlag.values.map(Number).filter((n) => Number.isFinite(n) && n > 0);
      if (nums.length) duration = { min: Math.min(...nums), max: Math.max(...nums) };
    } else if (durFlag.min != null || durFlag.max != null) {
      duration = {
        min: Math.max(1, Math.round(Number(durFlag.min) || 4)),
        max: Math.max(1, Math.round(Number(durFlag.max) || durFlag.min || 15)),
      };
      if (duration.max < duration.min) duration.max = duration.min;
    }
  }
  return {
    ratios: (ratioFlag && Array.isArray(ratioFlag.values)) ? ratioFlag.values.map(String) : [],
    resolutions,
    qualities: Object.keys(qualityMap),
    qualityMap,
    countMin: Math.max(1, Math.round(countMin) || 1),
    countMax: Math.max(1, Math.round(countMax) || 1),
    duration,
  };
}

const QUALITY_ORDER = ['1K', '1.5K', '2K', '3K', '4K', '8K', '480P', '720P', '1080P', '2K'];

function sortQualities(list) {
  return [...new Set(list)].sort((a, b) => {
    const ia = QUALITY_ORDER.indexOf(a);
    const ib = QUALITY_ORDER.indexOf(b);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  });
}

function describeModel(item, kind) {
  const modes = {};
  for (const mode of (Array.isArray(item.modes) ? item.modes : [])) {
    if (mode && mode.name) modes[mode.name] = modeSpec(mode);
  }
  const primary = kind === 'image' ? 't2i' : 't2v';
  if (!modes[primary]) return null;
  const base = modes[primary];
  if (kind === 'image' && (base.countMax < 1)) return null;
  const ratios = RATIOS.filter((r) => base.ratios.includes(r));
  const qualities = sortQualities(base.qualities.length ? base.qualities : (kind === 'video' ? ['720P'] : ['2K']));
  let maxRefs = 0;
  if (kind === 'image') {
    const i2i = item.modes.find((m) => m && m.name === 'i2i');
    const refs = i2i && i2i.references;
    maxRefs = refs && refs.max != null ? Math.max(0, Math.round(Number(refs.max) || 0)) : 0;
  } else {
    const m2v = item.modes.find((m) => m && m.name === 'm2v');
    const refs = m2v && m2v.references;
    if (modes.m2v && refs) maxRefs = Math.min(6, Math.max(0, Math.round(Number(refs.max) || 0)));
    else if (modes.first_last_frame) maxRefs = 2;
  }
  const counts = kind === 'image'
    ? [1, 2, 4].filter((n) => n <= base.countMax && n >= base.countMin)
    : [1];
  return {
    model: String(item.model || ''),
    label: String(item.displayName || item.model || ''),
    kind,
    modes,
    ratios: ratios.length ? ratios : ['1:1'],
    qualities,
    counts: counts.length ? counts : [1],
    duration: base.duration,
    maxRefs,
    note: kind === 'image'
      ? `即梦画布 CLI · ${qualities.join('/')}${maxRefs ? ` · 最多 ${maxRefs} 张参考图` : ''}`
      : `即梦画布 CLI · ${base.duration ? `${base.duration.min}~${base.duration.max} 秒` : '按模型默认时长'}${maxRefs ? ' · 支持参考素材' : ''}`,
    default: kind === 'image' ? item.model === 'seedream_5.5' : item.model === 'seedance_2.5',
  };
}

async function loadModels(force = false) {
  const now = Date.now();
  if (!force && _modelsCache.data && now - _modelsCache.at < 600000) return _modelsCache.data;
  if (!force && _modelsCache.loading) return _modelsCache.loading;
  _modelsCache.loading = (async () => {
    const st = await status(force);
    const exe = findExe();
    if (!exe) {
      return { installed: false, loggedIn: false, account: '', credits: 0, error: '没装即梦画布工具', items: [] };
    }
    const [imageRes, videoRes] = await Promise.all([
      run(['model', 'ls', '--type', 'image', '--format', 'json'], 30000),
      run(['model', 'ls', '--type', 'video', '--format', 'json'], 30000),
    ]);
    const items = [];
    for (const [kind, result] of [['image', imageRes], ['video', videoRes]]) {
      const env = parseEnvelope(result.stdout) || parseEnvelope(result.stderr);
      const list = env && env.ok && env.data && Array.isArray(env.data.items) ? env.data.items : [];
      for (const raw of list) {
        const desc = describeModel(raw, kind);
        if (desc && desc.model) items.push(desc);
      }
    }
    for (const kind of ['image', 'video']) {
      const list = items.filter((item) => item.kind === kind);
      if (list.length && !list.some((item) => item.default)) list[0].default = true;
    }
    return {
      installed: true,
      loggedIn: Boolean(st.loggedIn),
      account: st.account || '',
      credits: st.credits || 0,
      error: st.loggedIn ? '' : (st.error || '还没登录'),
      items,
    };
  })();
  try {
    const data = await _modelsCache.loading;
    _modelsCache.data = data;
    _modelsCache.at = Date.now();
    return data;
  } catch (error) {
    _modelsCache.at = Date.now() - 570000;   // 失败后过 30 秒就重试
    const fallback = _modelsCache.data || { installed: Boolean(findExe()), loggedIn: false, account: '', credits: 0, error: error.message, items: [] };
    return fallback;
  } finally {
    _modelsCache.loading = null;
  }
}

/** 给 /api/models 用的清单：每个模型都带上 jimeng-cli: 前缀。 */
function toCatalogModels(data) {
  return (data.items || []).map((item) => ({
    id: `${PROVIDER_ID}:${item.model}`,
    model: item.model,
    provider: PROVIDER_ID,
    providerLabel: PROVIDER_LABEL,
    kind: item.kind,
    label: item.label,
    note: item.note,
    default: Boolean(item.default),
    qualities: item.qualities.slice(),
    counts: item.counts.slice(),
    ratios: item.ratios.slice(),
    duration: item.duration,
    modes: Object.keys(item.modes || {}),
    external: true,
    available: Boolean(data.loggedIn),
  }));
}

/** 服务端拿状态 + 可用模型清单。 */
async function state(force = false) {
  const data = await loadModels(force);
  return {
    installed: data.installed,
    loggedIn: data.loggedIn,
    account: data.account,
    credits: data.credits,
    error: data.error,
    models: toCatalogModels(data),
  };
}

function looksLikeUuid(text) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(text || ''));
}

/** 拿到专用画布 ID：先看缓存，再看即梦当前画布，再按名字找，都没有就新建一个。 */
async function ensureProject(dataDir) {
  const cacheFile = path.join(dataDir, 'dreamina_cli.json');
  if (_projectCache.has(cacheFile)) return _projectCache.get(cacheFile);
  try {
    const saved = JSON.parse(await fsp.readFile(cacheFile, 'utf8'));
    if (saved && looksLikeUuid(saved.projectId)) {
      _projectCache.set(cacheFile, saved);
      return saved;
    }
  } catch { /* 还没存过 */ }

  let project = null;
  const current = await run(['canvas', 'current', '--format', 'json'], 20000);
  const currentEnv = parseEnvelope(current.stdout) || parseEnvelope(current.stderr);
  const cur = currentEnv && currentEnv.ok ? currentEnv.data && currentEnv.data.currentCanvas : null;
  const curId = cur && ((cur.canvas && cur.canvas.projectId) || cur.projectId);
  if (curId && looksLikeUuid(curId)) {
    const canvas = (cur && cur.canvas) || cur;
    project = { projectId: curId, name: String(canvas.name || ''), webUrl: String(canvas.webUrl || '') };
  }

  if (!project) {
    const listed = await run(['canvas', 'ls', '--format', 'json'], 20000);
    const listEnv = parseEnvelope(listed.stdout) || parseEnvelope(listed.stderr);
    const items = listEnv && listEnv.ok && listEnv.data && Array.isArray(listEnv.data.items) ? listEnv.data.items : [];
    const hit = items.find((item) => item && item.name === PROJECT_NAME && looksLikeUuid(item.projectId));
    if (hit) project = { projectId: hit.projectId, name: hit.name, webUrl: String(hit.webUrl || '') };
  }

  if (!project) {
    const created = await run(['canvas', 'create', PROJECT_NAME, '--non-interactive', '--format', 'json'], 30000);
    const env = parseEnvelope(created.stdout) || parseEnvelope(created.stderr);
    const p = env && env.ok && env.data ? env.data.project : null;
    if (!p || !looksLikeUuid(p.projectId)) throw new Error(`即梦画布准备失败：${errorText(env, created)}`);
    project = { projectId: p.projectId, name: String(p.name || PROJECT_NAME), webUrl: String(p.webUrl || '') };
  }

  try {
    await fsp.mkdir(dataDir, { recursive: true });
    await fsp.writeFile(cacheFile, JSON.stringify(project, null, 2), 'utf8');
  } catch { /* 写不进缓存也不耽误本次生成 */ }
  _projectCache.set(cacheFile, project);
  return project;
}

async function uploadResource(file, projectId) {
  const result = await run([
    'resource', 'upload', '--project-id', projectId, '--file', file,
    '--name', path.basename(file), '--non-interactive', '--format', 'json',
  ], 120000);
  const env = parseEnvelope(result.stdout) || parseEnvelope(result.stderr);
  const rid = env && env.ok && env.data ? env.data.resourceId : '';
  if (result.code !== 0 || !rid) throw new Error(`即梦参考素材上传失败：${errorText(env, result)}`);
  return rid;
}

function pickMode(desc, kind, refCount, videoRefMode = 'omni') {
  if (kind === 'image') {
    if (refCount > 0) {
      if (desc.modes.i2i) return 'i2i';
      throw new Error(`即梦模型「${desc.label}」不支持参考图，去掉上游参考图或换一个模型`);
    }
    return desc.modes.t2i ? 't2i' : 'i2i';
  }
  if (videoRefMode === 'first_last') {
    if (!desc.modes.first_last_frame) throw new Error(`即梦模型「${desc.label}」不支持首尾帧，换个带首尾帧的模型或切回全能参考`);
    if (refCount < 1) throw new Error('首尾帧模式需要至少 1 张图片当首帧，先把图片连过来或加进参考');
    return 'first_last_frame';
  }
  if (refCount === 0) {
    if (desc.modes.t2v) return 't2v';
    if (desc.modes.m2v) return 'm2v';
    throw new Error(`即梦模型「${desc.label}」不支持纯文字生成视频，换 Seedance 2.5 再试`);
  }
  if (desc.modes.m2v) return 'm2v';
  if (desc.modes.first_last_frame && refCount <= 2) return 'first_last_frame';
  throw new Error(`即梦模型「${desc.label}」不支持参考素材，换 Seedance 2.5 或去掉上游素材`);
}

function pickRatio(spec, desc, wanted) {
  const list = (spec && spec.ratios && spec.ratios.length) ? spec.ratios : (desc.ratios || []);
  if (!list.length) return '';
  const want = String(wanted || '').trim();
  if (list.includes(want)) return want;
  if (list.includes('1:1')) return '1:1';
  return list[0];
}

function pickResolution(spec, desc, quality) {
  const map = spec && spec.qualityMap ? spec.qualityMap : {};
  const keys = Object.keys(map);
  if (!keys.length) return '';
  const want = String(quality || '').trim().toUpperCase();
  if (map[want]) return map[want];
  if (map['2K']) return map['2K'];
  if (map['720P']) return map['720P'];
  return map[keys[0]];
}

function extFromFormat(format, kind) {
  const f = String(format || '').trim().toLowerCase().replace(/^\./, '');
  if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'mp4', 'mov', 'webm'].includes(f)) return f;
  return kind === 'video' ? 'mp4' : 'png';
}

function mimeFromExt(ext) {
  const map = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
    mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm',
  };
  return map[String(ext || '').toLowerCase()] || 'application/octet-stream';
}

class DreaminaCliProvider {
  constructor({ dataDir, config = {} } = {}) {
    this.dataDir = dataDir;
    this.config = config || {};
    this.kind = 'dreamina-cli';
  }

  generateImage(options) { return this.generate('image', options || {}); }
  generateVideo(options) { return this.generate('video', options || {}); }

  async generate(kind, { model, prompt, ratio, quality, count, duration, refFiles = [], videoRefMode = 'omni', onProgress = () => {} }) {
    let data = await loadModels();
    let desc = (data.items || []).find((item) => item.kind === kind && item.model === model);
    if (!desc) {
      data = await loadModels(true);
      desc = (data.items || []).find((item) => item.kind === kind && item.model === model);
    }
    if (!desc) throw new Error(`即梦积分里暂时没找到模型「${model}」，请刷新模型列表或换个模型`);
    if (!data.loggedIn) {
      throw new Error('即梦积分账号还没登录或登录已过期，请先登录即梦账号再试');
    }

    const project = await ensureProject(this.dataDir);
    const refs = [];
    const isFirstLast = kind === 'video' && videoRefMode === 'first_last';
    const imgExtRe = /\.(png|jpe?g|webp|gif|bmp)$/i;
    const usableRefs = (Array.isArray(refFiles) ? refFiles : [])
      .filter((f) => !isFirstLast || imgExtRe.test(String(f)))
      .slice(0, isFirstLast ? 2 : Math.max(0, desc.maxRefs || 0));
    if (usableRefs.length) {
      onProgress(`正在把 ${usableRefs.length} 个参考素材交给即梦…`);
      for (const file of usableRefs) {
        if (!fs.existsSync(file)) continue;
        const resourceId = await uploadResource(file, project.projectId);
        refs.push(`res:${resourceId}`);
      }
    }

    const mode = pickMode(desc, kind, refs.length, videoRefMode);
    const spec = desc.modes[mode] || {};
    const ratioOut = pickRatio(spec, desc, ratio);
    const resolutionOut = pickResolution(spec, desc, quality);
    const title = String(prompt || '').replace(/\s+/g, ' ').trim().slice(0, 36)
      || (kind === 'video' ? '画布视频' : '画布图片');

    const args = [
      'node', 'create', kind,
      '--project-id', project.projectId,
      '--mode', mode,
      '--model', desc.model,
      '--prompt', String(prompt || ''),
      '--title', title,
    ];
    if (ratioOut) args.push('--ratio', ratioOut);
    if (resolutionOut) args.push('--resolution', resolutionOut);
    if (kind === 'image') {
      const maxCount = Math.max(1, Math.min(spec.countMax || desc.counts[desc.counts.length - 1] || 1, desc.counts[desc.counts.length - 1] || 4));
      const n = Math.max(1, Math.min(maxCount, Math.round(Number(count) || 1)));
      args.push('--count', String(n));
    } else {
      const durSpec = spec.duration || desc.duration;
      let seconds = Math.round(Number(duration) || 0);
      if (durSpec) {
        if (!seconds) seconds = Math.min(durSpec.max, Math.max(durSpec.min, 5));
        seconds = Math.min(durSpec.max, Math.max(durSpec.min, seconds));
        args.push('--duration', String(seconds));
      }
    }
    for (const ref of refs) args.push('--ref', ref);

    let ceiling = Number(this.config.dreaminaCreditCeiling);
    if (!Number.isFinite(ceiling) || ceiling < 0) ceiling = 50;
    ceiling = Math.round(ceiling);
    args.push('--run');
    if (ceiling > 0) args.push('--credit-ceiling', String(ceiling));
    args.push('--non-interactive', '--format', 'json');

    onProgress(kind === 'video' ? (mode === 'first_last_frame' ? '即梦正在按首尾帧模式提交视频…' : '即梦正在按全能参考提交视频…') : '即梦正在提交图片任务…');
    const created = await run(args, 180000);
    const createdEnv = parseEnvelope(created.stdout) || parseEnvelope(created.stderr);
    const needsApproval = created.code === 10
      || (createdEnv && (createdEnv.creditConfirmation || (createdEnv.error && createdEnv.error.code === 40018)));
    if (needsApproval) {
      const min = createdEnv && createdEnv.creditConfirmation ? Number(createdEnv.creditConfirmation.minimumCreditCeiling) || 0 : 0;
      if (ceiling > 0) {
        throw new Error(`即梦这次要确认积分，最多 ${min || '不确定'} 分，超过画布允许自动确认的 ${ceiling} 分；去设置里把「即梦单次积分上限」调高再试`);
      }
      throw new Error(`即梦这次要确认积分（最多 ${min || '不确定'} 分）；去设置里填一下「即梦单次积分上限」再试`);
    }
    const submission = createdEnv && createdEnv.ok && createdEnv.data ? createdEnv.data.submission : null;
    const submitId = submission && (submission.submitId || submission.submitID);
    if (created.code !== 0 || !submitId) {
      throw new Error(`即梦积分提交失败：${errorText(createdEnv, created)}`);
    }

    onProgress(kind === 'video' ? '即梦已接单，视频在生成中…' : '即梦已接单，图片在生成中…');
    const waitTimeoutMs = kind === 'video' ? 900000 : 420000;
    const waited = await run([
      'operation', 'wait', submitId,
      '--project-id', project.projectId,
      '--timeout', kind === 'video' ? '14m' : '6m',
      '--interval', '3s',
      '--format', 'json',
    ], waitTimeoutMs);
    const waitedEnv = parseEnvelope(waited.stdout) || parseEnvelope(waited.stderr);
    if (waited.code !== 0 || !waitedEnv || waitedEnv.ok === false) {
      throw new Error(`即梦生成等待失败：${errorText(waitedEnv, waited)}`);
    }
    const waitData = waitedEnv.data || {};
    const resources = Array.isArray(waitData.resources)
      ? waitData.resources.filter((item) => item && item.resourceId && (!item.state || item.state === 'succeeded'))
      : [];
    if (String(waitData.state || '').toLowerCase() !== 'succeeded' || !resources.length) {
      if (waitData.awaitingConfirmation) {
        const min = Number(waitData.awaitingConfirmation.totalMaxCredits) || 0;
        throw new Error(`即梦生成停在积分确认（最多 ${min || '不确定'} 分），去设置里调高「即梦单次积分上限」再试`);
      }
      const bad = (Array.isArray(waitData.resources) ? waitData.resources : []).find((item) => item && item.message);
      const reason = (bad && bad.message) || waitData.state || '没有可用结果';
      throw new Error(`即梦生成没成功：${reason}`);
    }

    const outputs = [];
    const tmpDir = path.join(this.dataDir, 'tmp');
    await fsp.mkdir(tmpDir, { recursive: true });
    for (let i = 0; i < resources.length; i += 1) {
      const res = resources[i];
      const ext = extFromFormat(res.format, kind);
      const outPath = path.join(tmpDir, `dreamina-${Date.now()}-${crypto.randomBytes(3).toString('hex')}-${i}.${ext}`);
      onProgress(`即梦生成好了，正在取回第 ${i + 1}/${resources.length} 个成品…`);
      const downloaded = await run([
        'resource', 'download', res.resourceId,
        '--project-id', project.projectId,
        '--output', outPath,
        '--format', 'json',
      ], 240000);
      const downEnv = parseEnvelope(downloaded.stdout) || parseEnvelope(downloaded.stderr);
      if (downloaded.code !== 0 || (downEnv && downEnv.ok === false) || !fs.existsSync(outPath)) {
        throw new Error(`即梦成品下载失败：${errorText(downEnv, downloaded)}`);
      }
      outputs.push({ file: outPath, mime: mimeFromExt(ext), format: res.format || ext });
    }
    return outputs;
  }
}

/** 把本地临时路径的文件收尾删掉（任务落库或失败后调用）。 */
function cleanupOutputs(outputs) {
  for (const item of outputs || []) {
    if (item && item.file) {
      try { fs.unlinkSync(item.file); } catch { /* 已经删过 */ }
    }
  }
}

module.exports = {
  PROVIDER_ID,
  PROVIDER_LABEL,
  DreaminaCliProvider,
  findExe,
  state,
  ensureProject,
  cleanupOutputs,
};