/**
 * 豆包命令行的语言模型清单。
 * 画布设置里「Agent 模型」下拉直接照它渲染；选中的模型名或 ID 由这里翻成 --model 要的 ID。
 * 清单十分钟刷新一次，不然每开一次设置页都得等命令行想几秒。
 */
const { execFile } = require('node:child_process');
const { resolveCliExe } = require('./cli_bridge');

const CACHE_TTL_MS = 10 * 60 * 1000;
const cache = { at: 0, models: [] };
let pending = null;

function normalizeModels(raw) {
  const list = raw && raw.result && Array.isArray(raw.result.models) ? raw.result.models : [];
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const id = String(item.id || '').trim();
    const name = String(item.name || id).trim();
    if (!id || !name) continue;
    const efforts = (Array.isArray(item.efforts) ? item.efforts : [])
      .map((e) => String(e || '').trim())
      .filter(Boolean);
    out.push({
      id,
      name,
      efforts,
      defaultEffort: String(item.default_effort || '').trim(),
      isDefault: Boolean(item.is_default),
    });
  }
  return out;
}

function runModelList(exe, timeoutMs) {
  return new Promise((resolve) => {
    execFile(exe, ['model', 'list', '--json'], {
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024,
      encoding: 'utf8',
    }, (error, stdout, stderr) => {
      if (error) {
        const tail = String(stderr || '').trim().split(/\r?\n/).pop();
        const why = error.killed ? '命令行超时了' : (tail || error.message || '命令行没跑起来');
        return resolve({ ok: false, models: [], error: why.slice(0, 200) });
      }
      let parsed = null;
      try { parsed = JSON.parse(String(stdout || '').replace(/^\uFEFF/, '').trim()); } catch { /* 下面统一报错 */ }
      const models = normalizeModels(parsed);
      if (!models.length) return resolve({ ok: false, models: [], error: '命令行没返回模型清单' });
      resolve({ ok: true, models, error: '' });
    });
  });
}

async function listCliModels({ force = false, timeoutMs = 25000 } = {}) {
  const now = Date.now();
  if (!force && cache.models.length && now - cache.at < CACHE_TTL_MS) {
    return { ok: true, models: cache.models, cached: true };
  }
  const exe = resolveCliExe();
  if (!exe) return { ok: false, models: cache.models, error: '没找到豆包命令行' };
  if (pending) return pending;
  pending = runModelList(exe, timeoutMs)
    .then((res) => {
      if (res.ok) {
        cache.at = Date.now();
        cache.models = res.models;
      }
      return { ...res, models: res.ok ? res.models : cache.models };
    })
    .finally(() => { pending = null; });
  return pending;
}

/** 按 ID 或名字找模型（不区分大小写）；找不到返回 null。 */
async function resolveCliModel(value) {
  const key = String(value || '').trim();
  if (!key) return null;
  const listed = await listCliModels();
  const low = key.toLowerCase();
  return listed.models.find((m) => m.id.toLowerCase() === low || m.name.toLowerCase() === low) || null;
}

module.exports = { listCliModels, resolveCliModel };