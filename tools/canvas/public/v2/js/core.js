/* HeronBo 画布 v2 公共底座：状态、事件、API 封装、通用弹层、图标与模型参数工具 */

export const TOKEN = String(window.__CANVAS_TOKEN__ || '');
export const CANVAS_BASE = (() => {
  if (window.__CANVAS_BASE__) return String(window.__CANVAS_BASE__).replace(/\/+$/, '');
  return location.pathname.startsWith('/canvas') ? '/canvas' : '';
})();

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

export const S = {
  token: TOKEN,
  theme: (window.__HB_UIPREFS_CACHE__ && window.__HB_UIPREFS_CACHE__.theme === 'dark') ? 'dark' : 'light',
  tool: 'select',
  view: { x: 0, y: 0, scale: 1 },
  snap: true,
  showMinimap: false,
  leftOpen: false,
  rightOpen: false,
  assetsTab: 'canvas',
  agentOpen: false,
  canvases: [],
  doc: null,
  sel: new Set(),
  selEdge: null,
  history: [],
  future: [],
  saveState: 'saved',
  models: [],
  modelsMeta: {},
  nativeStatus: { ok: false, state: 'checking', message: '正在连接豆包…', mock: false, freeCount: null },
  activeTasks: new Map(),
  taskHistory: [],
  composerTargetId: null,
  composerDraft: {
    kind: 'image',
    prompt: '',
    refAssetIds: [],
    subjectIds: [],
    params: { model: '', ratio: 'auto', quality: '', count: 1, duration: 10, transparent: false },
  },
  subjects: [],
  allAssets: [],
  skills: [],
  railWorldPos: null,
  workbenchContext: null,
};

export const M = {
  viewport: null,
  nodes: null,
  composer: null,
  tools: null,
  panels: null,
};

const _listeners = new Map();
export const bus = {
  on(event, fn) {
    if (!_listeners.has(event)) _listeners.set(event, new Set());
    _listeners.get(event).add(fn);
    return () => { _listeners.get(event)?.delete(fn); };
  },
  emit(event, payload) {
    const set = _listeners.get(event);
    if (!set) return;
    for (const fn of Array.from(set)) {
      try { fn(payload, event); } catch (err) { console.error('[hb-bus]', event, err); }
    }
  },
};

export const EV = {
  CANVAS_LOADED: 'CANVAS_LOADED',
  CANVAS_CHANGED: 'CANVAS_CHANGED',
  CANVAS_META_CHANGED: 'CANVAS_META_CHANGED',
  SELECTION_CHANGED: 'SELECTION_CHANGED',
  VIEW_CHANGED: 'VIEW_CHANGED',
  SAVE_STATE: 'SAVE_STATE',
  MODELS_UPDATED: 'MODELS_UPDATED',
  NATIVE_STATUS: 'NATIVE_STATUS',
  TASKS_UPDATED: 'TASKS_UPDATED',
  TOOLBAR_ACTION: 'TOOLBAR_ACTION',
  PANEL_CHANGED: 'PANEL_CHANGED',
};

/* ── URL 与 API 封装（自动兼容工作台 /canvas/ 前缀） ── */

export function apiUrl(path = '') {
  const p = String(path || '');
  if (/^https?:\/\//i.test(p) || p.startsWith('data:') || p.startsWith('blob:')) return p;
  const clean = p.startsWith('/') ? p : '/' + p;
  return (CANVAS_BASE || '') + clean;
}

function extractAssetId(assetOrId) {
  if (!assetOrId) return '';
  if (typeof assetOrId === 'object') return String(assetOrId.id || '');
  const s = String(assetOrId);
  if (s.startsWith('/api/media/')) return s.slice('/api/media/'.length).split('?')[0];
  return s;
}

export function mediaUrl(assetOrId) {
  if (!assetOrId) return '';
  if (typeof assetOrId === 'object' && assetOrId.url && !assetOrId.id) {
    const u = String(assetOrId.url);
    if (/^https?:\/\//i.test(u)) return u;
  }
  const id = extractAssetId(assetOrId);
  if (!id) return '';
  if (/^https?:\/\//i.test(id) || id.startsWith('blob:') || id.startsWith('data:')) return id;
  return apiUrl('/api/media/' + encodeURIComponent(id));
}

export function coverUrl(asset) {
  if (!asset) return '';
  if (typeof asset === 'string') return mediaUrl(asset);
  if (asset.coverId) return mediaUrl(asset.coverId);
  if (asset.kind === 'video') return asset.thumbUrl || '';
  return mediaUrl(asset);
}

export async function api(path, opts = {}) {
  const method = String(opts.method || 'GET').toUpperCase();
  const headers = { ...(opts.headers || {}), 'x-canvas-token': TOKEN };
  let body = opts.body;
  const isBlobLike = body != null && typeof body === 'object'
    && typeof body.arrayBuffer === 'function' && typeof body.size === 'number'
    && typeof body.type === 'string' && !Array.isArray(body);
  const isRawBody = isBlobLike || body instanceof ArrayBuffer || ArrayBuffer.isView(body)
    || (typeof FormData !== 'undefined' && body instanceof FormData)
    || Object.prototype.toString.call(body) === '[object FormData]';
  if (body !== undefined && body !== null && !isRawBody && typeof body !== 'string') {
    body = JSON.stringify(body);
    if (!headers['Content-Type']) headers['Content-Type'] = 'application/json';
  }
  const ctrl = new AbortController();
  const timeoutMs = Number(opts.timeoutMs) || 60000;
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(apiUrl(path), {
      method,
      headers,
      body: body === null ? undefined : body,
      cache: 'no-store',
      signal: ctrl.signal,
      credentials: 'same-origin',
    });
    const ct = String(res.headers.get('content-type') || '');
    let data = null;
    if (ct.includes('application/json')) data = await res.json().catch(() => ({}));
    else if (!isRawBody || !res.ok) data = await res.text().catch(() => '');
    if (!res.ok) {
      const msg = (data && typeof data === 'object' && (data.error || data.message))
        || (typeof data === 'string' && data.trim() ? data.trim().slice(0, 160) : '')
        || `操作没成功（状态码 ${res.status}）`;
      const err = new Error(plainText(msg));
      err.status = res.status;
      err.payload = data;
      err.code = data && data.code;
      throw err;
    }
      return opts.raw ? { data, status: res.status, headers: res.headers, response: res } : data;
  } catch (err) {
    if (err && err.name === 'AbortError') {
      const e = new Error('等后台回复超时了，点右下角进度或重试一下看看');
      e.code = 'TIMEOUT';
      throw e;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/* ── 小工具 ── */

export function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function uid(prefix = 'n') {
  const r = crypto.getRandomValues(new Uint8Array(5));
  return prefix + '_' + Array.from(r, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function clamp(v, lo, hi) {
  const n = Number(v);
  if (!Number.isFinite(n)) return lo;
  return Math.min(hi, Math.max(lo, n));
}

export function fmtDuration(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (s >= 60) return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
  return s + 's';
}

export function fmtBytes(n) {
  const b = Number(n) || 0;
  if (b >= 1024 * 1024 * 1024) return (b / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  if (b >= 1024 * 1024) return (b / 1024 / 1024).toFixed(1) + ' MB';
  if (b >= 1024) return Math.round(b / 1024) + ' KB';
  return Math.round(b) + ' B';
}

/* ── Toast 提示 ── */

export function plainText(text) {
  return String(text ?? '')
    .replace(/IP\s*地址\s*(?:https?:\/\/)?(?:127\.0\.0\.1|localhost|\d{1,3}(?:\.\d{1,3}){3})(?::\d{1,5})?/gi, '本机服务')
    .replace(/(?:https?:\/\/)?(?:127\.0\.0\.1|localhost|\d{1,3}(?:\.\d{1,3}){3})(?::\d{1,5})?/gi, '本机服务')
    .replace(/IP\s*地址/gi, '网络地址')
    .replace(/\bIP\b/gi, '网络')
    .replace(/豆包\s*CLI/gi, '豆包')
    .replace(/\bCLI\b/gi, '豆包连接')
    .replace(/\bCDP\b/gi, '豆包窗口连接')
    .replace(/\bWebSocket\b/gi, '实时连接')
    .replace(/\bAPI\s*ID\b/gi, '接口编号')
    .replace(/\bAPI\b/gi, '接口')
    .replace(/\bPID\b/gi, '编号')
    .replace(/端口\s*\d+/g, '连接地址')
    .replace(/端口/g, '连接')
    .replace(/进程/g, '后台任务')
    .replace(/\bCANVAS\s*ID\b/gi, '画布编号')
    .replace(/\bcanvasId\b/g, '画布编号')
    .replace(/\bnodeId\b/g, '卡片编号')
    .replace(/\bassetId\b/g, '素材编号')
    .replace(/\bcws_[A-Za-z0-9_-]+/g, '画布记录')
    .replace(/\bgateway\b/gi, '连接服务')
    .replace(/\b17982\b/g, '')
    .replace(/__hbReq/g, '内部模块')
    .replace(/\bTODO\b/g, '').replace(/\btodo\b/gi, '待办')
    .replace(/接口\s*接口/g, '接口')
    .replace(/网络地址\s*地址/g, '网络地址')
    .replace(/网络地址\s*(?:本机服务)/g, '本机服务')
    .replace(/连接地址\s*(?:连接地址|连接服务)/g, '连接地址')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s+([，。！？、；：）])/g, '$1')
    .trim();
}

export function toast(message, type = 'info', duration) {
  const root = $('#toastRoot');
  if (!root) return;
  const el = document.createElement('div');
  el.className = 'hb-toast';
  el.dataset.type = type === 'error' ? 'bad' : type;
  el.textContent = plainText(message);
  root.appendChild(el);
  while (root.children.length > 4) root.firstElementChild.remove();
  const ms = duration || (type === 'bad' || type === 'error' ? 5200 : 3200);
  setTimeout(() => {
    el.classList.add('out');
    setTimeout(() => el.remove(), 220);
  }, ms);
}

/* ── 弹窗 Modal ── */

const MODALS = new Map();
let _confirmState = null; // { id, finish } 仅跟踪当前确认框

export function closeModal(id) {
  if (!id) {
    const ids = Array.from(MODALS.keys());
    if (!ids.length) return false;
    id = ids[ids.length - 1];
  }
  const rec = MODALS.get(id);
  if (!rec) return false;
  MODALS.delete(id);
  try { rec.onClose && rec.onClose(); } catch {}
  rec.backdrop.remove();
  return true;
}
export function closeAllModals() {
  if (_confirmState) {
    const st = _confirmState;
    _confirmState = null;
    try { st.finish(false); } catch {}
  }
  for (const id of Array.from(MODALS.keys())) closeModal(id);
}
export function openModal(opts = {}) {
  const id = String(opts.id || 'modal_' + uid('m'));
  if (MODALS.has(id)) closeModal(id);
  const root = $('#modalRoot') || document.body;
  const backdrop = document.createElement('div');
  backdrop.className = 'hb-modal-backdrop';
  backdrop.dataset.modalId = id;

  const card = document.createElement('div');
  card.className = 'hb-modal-card ' + (opts.className || '');
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-modal', 'true');
  if (opts.width) {
    const w = typeof opts.width === 'number' ? opts.width + 'px' : String(opts.width);
    card.style.width = w.startsWith('min(') ? w : `min(${w}, calc(100vw - 40px))`;
  }

  const headHtml = (opts.title || opts.subtitle || opts.showClose !== false) ? `
    <div class="hb-modal-head">
      <div style="min-width:0">
        ${opts.title ? `<h3 class="hb-modal-title">${esc(opts.title)}</h3>` : ''}
        ${opts.subtitle ? `<p class="hb-modal-subtitle">${esc(opts.subtitle)}</p>` : ''}
      </div>
      ${opts.showClose !== false ? `<button type="button" class="hb-icon-btn hb-modal-close" data-close-modal aria-label="关闭">${icon('close', 18)}</button>` : ''}
    </div>` : '';

  const footerHtml = opts.footerHtml
    ? `<div class="hb-modal-foot">${opts.footerHtml}</div>`
    : '';

  card.innerHTML = `${headHtml}<div class="hb-modal-body"></div>${footerHtml}`;
  const bodyEl = $('.hb-modal-body', card);
  if (opts.bodyEl) bodyEl.appendChild(opts.bodyEl);
  else if (opts.bodyHtml != null) bodyEl.innerHTML = opts.bodyHtml;
  else bodyEl.innerHTML = '';

  backdrop.appendChild(card);
  root.appendChild(backdrop);

  card.modalId = id;
  card.closeModal = () => closeModal(id);

  backdrop.addEventListener('pointerdown', (e) => {
    if (e.target === backdrop && !opts.persistent) closeModal(id);
  });
  card.addEventListener('click', (e) => {
    const closer = e.target.closest('[data-close-modal]');
    if (closer) closeModal(id);
  });

  MODALS.set(id, { backdrop, card, onClose: opts.onClose });
  if (typeof opts.onMount === 'function') {
    try { opts.onMount(card); } catch (err) { console.error(err); toast('弹窗打开出了点小问题：' + err.message, 'bad'); }
  }
  return card;
}


export function openConfirm(opts = {}) {
  if (_confirmState) {
    const prev = _confirmState;
    _confirmState = null;
    try { prev.finish(false); } catch {}
  }
  const id = '__confirm_' + uid('c');
  return new Promise((resolve) => {
    const rowsHtml = Array.isArray(opts.summaryRows) && opts.summaryRows.length
      ? `<div class="hb-confirm-rows">${opts.summaryRows.map(([k, v]) => `<div class="hb-confirm-row"><span class="hb-confirm-row-label">${esc(k)}</span><span class="hb-confirm-row-value">${esc(v)}</span></div>`).join('')}</div>`
      : '';
    const warnHtml = opts.warnText ? `<div class="hb-confirm-warn">${esc(opts.warnText)}</div>` : '';
    const noteHtml = opts.note ? `<div class="hb-confirm-note">${esc(opts.note)}</div>` : '';
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      if (_confirmState && _confirmState.id === id) _confirmState = null;
      closeModal(id);
      resolve(val);
    };
    openModal({
      id,
      title: opts.title || '确认继续吗？',
      subtitle: opts.subtitle || '',
      width: opts.width || 480,
      bodyHtml: rowsHtml + warnHtml + noteHtml + (opts.bodyHtml || ''),
      footerHtml: `
        <button type="button" class="hb-soft-btn" data-confirm-no style="height:36px;padding:0 18px">${esc(opts.cancelText || '先不生成')}</button>
        <button type="button" class="hb-primary-btn" data-confirm-yes>${esc(opts.confirmText || '确认生成')}</button>`,
      onMount: (card) => {
        $('[data-confirm-no]', card).addEventListener('click', () => finish(false));
        $('[data-confirm-yes]', card).addEventListener('click', () => finish(true));
        setTimeout(() => { const b = $('[data-confirm-yes]', card); if (b) b.focus(); }, 40);
      },
      onClose: () => {
        if (!settled) {
          settled = true;
          if (_confirmState && _confirmState.id === id) _confirmState = null;
          resolve(false);
        }
      },
    });
    _confirmState = { id, finish };
  });
}

/* ── 下拉 / 右键菜单 ── */

let _menuOpen = false;
export function hideMenus() {
  const ctx = $('#ctxMenu');
  if (ctx) ctx.innerHTML = '';
  $('#addMenu')?.classList.add('hidden');
  $('#mentionMenu')?.classList.add('hidden');
  _menuOpen = false;
}

document.addEventListener('pointerdown', (e) => {
  if (!_menuOpen) return;
  if (e.target.closest('#ctxMenu') || e.target.closest('[data-menu-trigger]')) return;
  hideMenus();
}, true);

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (MODALS.size > 0) {
    e.preventDefault();
    e.stopPropagation();
    if (_confirmState) { const st = _confirmState; _confirmState = null; st.finish(false); return; }
    closeModal();
    return;
  }
  if (_menuOpen || !$('#addMenu')?.classList.contains('hidden') || !$('#mentionMenu')?.classList.contains('hidden')) {
    e.preventDefault();
    e.stopPropagation();
    hideMenus();
  }
}, true);
export function showMenu(anchorOrRect, items = [], opts = {}) {
  const ctx = $('#ctxMenu');
  if (!ctx) return null;
  ctx.innerHTML = '';
  const point = Boolean(opts.point || (anchorOrRect && anchorOrRect.point));
  const pop = document.createElement('div');
  pop.className = 'hb-pop-card' + (opts.context ? ' hb-ctx-card' : '');
  pop.style.position = 'fixed';
  pop.style.zIndex = '250';
  pop.setAttribute('role', 'menu');

  let seq = 0;
  for (const item of items || []) {
    if (!item) continue;
    if (item.section) {
      const sh = document.createElement('div');
      sh.className = 'hb-menu-section';
      sh.textContent = item.section;
      pop.appendChild(sh);
      continue;
    }
    if (item.sep) {
      const sep = document.createElement('div');
      sep.className = 'hb-menu-sep';
      pop.appendChild(sep);
      continue;
    }
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'hb-menu-item' + (item.danger ? ' danger' : '') + (item.checked ? ' is-checked' : '');
    if (item.disabled) btn.disabled = true;
    btn.setAttribute('role', 'menuitem');
    btn.style.setProperty('--i', String(Math.min(seq, 14)));
    seq += 1;
    if (item.accent) btn.dataset.accent = String(item.accent);
    const iconHtml = item.icon
      ? '<span class="hb-menu-ic">' + (String(item.icon).startsWith('<svg') ? item.icon : icon(item.icon, 15)) + '</span>'
      : '<span class="hb-menu-ic hb-menu-ic-plain"><i class="hb-menu-dot"></i></span>';
    const sideHtml = item.checked
      ? '<span class="hb-menu-check">' + icon('check', 15) + '</span>'
      : (item.shortcut ? '<span class="hb-menu-item-side">' + esc(item.shortcut) + '</span>' : '');
    btn.innerHTML = iconHtml
      + '<span class="hb-menu-item-main"><span class="hb-menu-item-title">' + esc(item.label) + '</span>'
      + (item.hint ? '<span class="hb-menu-item-hint">' + esc(item.hint) + '</span>' : '')
      + '</span>' + sideHtml;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (item.disabled) return;
      hideMenus();
      if (typeof item.onClick === 'function') setTimeout(() => { try { item.onClick(); } catch (err) { toast(err.message || '操作失败', 'bad'); } }, 0);
    });
    pop.appendChild(btn);
  }
  ctx.appendChild(pop);
  _menuOpen = true;

  const rect = anchorOrRect && typeof anchorOrRect.getBoundingClientRect === 'function'
    ? anchorOrRect.getBoundingClientRect()
    : (anchorOrRect || { x: window.innerWidth / 2, y: window.innerHeight / 2, width: 0, height: 0 });
  const rx = Number(rect.x ?? rect.left ?? 0);
  const ry = Number(rect.y ?? rect.top ?? 0);
  const rh = Number(rect.height || 0);

  const pw = pop.offsetWidth || 240;
  const ph = pop.offsetHeight || 200;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  let left, top;
  if (point) {
    left = rx + pw > vw - 10 ? rx - pw : rx;
    top = ry + ph > vh - 10 ? Math.max(10, ry - ph) : ry;
  } else {
    left = rx;
    top = ry + rh + 6;
    if (top + ph > vh - 10) top = Math.max(10, ry - ph - 6);
  }
  if (left + pw > vw - 10) left = vw - pw - 10;
  if (left < 10) left = 10;
  if (top < 10) top = 10;

  const ox = point ? rx - left : pw / 2;
  const oy = point ? ry - top : (top < ry ? ph : 0);
  pop.style.transformOrigin = Math.max(12, Math.min(pw - 12, ox)) + 'px ' + Math.max(12, Math.min(ph - 12, oy)) + 'px';
  pop.style.left = Math.round(left) + 'px';
  pop.style.top = Math.round(top) + 'px';
  return pop;
}


/* ── 模型与参数工具 ── */

export function modelById(id) {
  const list = Array.isArray(S.models) ? S.models : [];
  if (!list.length) return null;
  const key = String(id || '');
  return list.find((m) => m.id === key || m.model === key || m.nativeModel === key) || null;
}

export function defaultModelFor(kind = 'image') {
  const k = kind === 'video' ? 'video' : 'image';
  const list = (Array.isArray(S.models) ? S.models : []).filter((m) => m.kind === k || (!m.kind && m.type === k));
  if (!list.length) return null;
  const doubao = list.filter((m) => m.provider === 'doubao' || !m.external);
  const pool = doubao.length ? doubao : list;
  const preferId = k === 'video' ? 'seedance_2.5' : 'seedream_5.5';
  return pool.find((m) => m.id === preferId) || pool.find((m) => m.default) || pool[0];
}

export function normalizeNodeParams(params = {}, kind = 'image') {
  const p = { ...(params || {}) };
  let k = p.kind || kind;
  let model = p.model ? modelById(p.model) : null;
  if (kind === 'video' || kind === 'image') {
    if (!model || model.kind !== kind) model = defaultModelFor(kind) || model;
    k = kind;
  } else if (model && model.kind) {
    k = model.kind;
  }
  if (!model) model = defaultModelFor(k);

  const ratios = Array.isArray(model?.ratios) && model.ratios.length
    ? model.ratios
    : (k === 'video' ? ['auto', '21:9', '16:9', '4:3', '1:1', '3:4', '9:16'] : ['auto', '21:9', '16:9', '3:2', '4:3', '1:1', '3:4', '2:3', '9:16', '9:21']);
  let ratio = String(p.ratio || model?.defaultRatio || (k === 'video' ? '9:16' : 'auto'));
  if (!ratios.includes(ratio)) ratio = ratios.includes('auto') && ratio === 'auto' ? 'auto' : (ratios.includes('auto') ? 'auto' : ratios[0]);

  let quality = String(p.quality || '').trim();
  const qualityOptions = Array.isArray(model?.qualityOptions) && model.qualityOptions.length
    ? model.qualityOptions
    : (Array.isArray(model?.qualities) ? model.qualities.map((q) => typeof q === 'object' ? q : { value: String(q).toLowerCase(), label: String(q) }) : []);
  const hasQual = model?.hasQualityParam !== undefined ? Boolean(model.hasQualityParam) : qualityOptions.length > 0;
  if (hasQual && qualityOptions.length) {
    const found = qualityOptions.find((q) => String(q.value).toLowerCase() === quality.toLowerCase() || String(q.label || '').toLowerCase() === quality.toLowerCase());
    quality = found ? String(found.value).toLowerCase() : String(model.defaultQuality || qualityOptions[0].value).toLowerCase();
  } else {
    quality = qualityOptions.length ? (model?.defaultQuality || quality.toLowerCase()) : '';
  }

  let duration = Math.round(Number(p.duration) || (model?.duration?.default ?? 10));
  if (model?.duration && typeof model.duration === 'object') {
    const lo = Number(model.duration.min) || 4;
    const hi = Number(model.duration.max) || 30;
    duration = Math.round(clamp(duration, Math.min(lo, hi), Math.max(lo, hi)));
  } else {
    duration = Math.round(clamp(duration, 4, 30));
  }

  let count = Math.round(Number(p.count) || 1);
  const mInfo = (Array.isArray(S.models) ? S.models : []).find((m) => m && model && m.id === model.id) || model;
  const nums = mInfo && Array.isArray(mInfo.counts) ? mInfo.counts.map(Number).filter((n) => Number.isFinite(n) && n >= 1) : [];
  const maxCount = nums.length ? Math.min(8, Math.max(...nums)) : (mInfo && Number(mInfo.maxCount) ? Math.min(8, Math.round(Number(mInfo.maxCount))) : 8);
  count = Math.round(clamp(count, 1, Math.max(1, maxCount)));
  if (k === 'video') count = 1;

  const transparent = Boolean(p.transparent && model?.supportsTransparent && k === 'image');

  return {
    ...p,
    model: model ? model.id : (k === 'video' ? 'seedance_2.5' : 'seedream_5.5'),
    kind: k,
    ratio,
    quality,
    duration,
    count,
    transparent,
    videoRefMode: k === 'video' && p.videoRefMode === 'first_last' ? 'first_last' : 'omni',
  };
}

export function nodeSizeForRatio(ratio, baseW = 320, kind = 'image') {
  const w = Math.round(clamp(baseW, 220, 560));
  const m = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(String(ratio || ''));
  if (!m) return { w, h: w }; // auto 按 1:1
  const rw = Number(m[1]);
  const rh = Number(m[2]);
  if (!rw || !rh) return { w, h: w };
  const h = Math.round(clamp(w * rh / rw, 200, 760));
  return { w, h };
}

export function nodeAssets(node) {
  return Array.isArray(node?.assets) ? node.assets.filter((a) => a && typeof a === 'object') : [];
}

export function getActiveAsset(node) {
  const arr = nodeAssets(node);
  if (!arr.length) return null;
  if (node?.kind === 'audio') {
    const audio = arr.find((a) => a && a.kind === 'audio');
    if (audio) return audio;
  }
  const id = node?.activeAssetId;
  if (id) {
    const found = arr.find((a) => a.id === id);
    if (found) return found;
  }
  return arr[0];
}

export function activeIndex(node) {
  const arr = nodeAssets(node);
  if (!arr.length) return -1;
  const id = node?.activeAssetId;
  const idx = id ? arr.findIndex((a) => a.id === id) : 0;
  return idx < 0 ? 0 : idx;
}

export function collectUpstreamRefs(nodeId) {
  const doc = S.doc;
  if (!doc || !Array.isArray(doc.edges) || !Array.isArray(doc.nodes)) return [];
  const ids = doc.edges.filter((e) => e && e.to === nodeId).map((e) => e.from);
  const out = [];
  const seen = new Set();
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    const n = doc.nodes.find((x) => x && x.id === id);
    if (n) out.push(n);
  }
  return out;
}

/* ── 内联 SVG 图标库 ── */

const ICON_PATHS = {
  plus: '<path d="M12 5v14M5 12h14"/>',
  image: '<rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="m21 15-4.5-4.5L7 20"/>',
  video: '<rect x="2.5" y="5" width="14" height="14" rx="3"/><path d="m16.5 10 5-3v10l-5-3z"/>',
  audio: '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>',
  music: '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>',
  text: '<path d="M5 6V4h14v2M12 4v16M9 20h6"/>',
  upload: '<path d="M12 16V4m-4 4 4-4 4 4"/><path d="M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/>',
  download: '<path d="M12 4v12m-4-4 4 4 4-4"/><path d="M4 16v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/>',
  sparkles: '<path d="m12 3 1.8 4.7L18.5 9.5l-4.7 1.8L12 16l-1.8-4.7L5.5 9.5l4.7-1.8L12 3z"/><path d="m19 15 .9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9L19 15z"/>',
  copy: '<rect x="9" y="9" width="12" height="12" rx="2.5"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
  trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5"/>',
  refresh: '<path d="M20 11a8 8 0 0 0-14.5-4.5L4 8M4 4v4h4M4 13a8 8 0 0 0 14.5 4.5L20 16m0 4v-4h-4"/>',
  expand: '<path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/>',
  wand: '<path d="m15 4 5 5L7 22l-5-5L15 4zM14 7l3 3M5 3v4M3 5h4M19 13v4M17 15h4"/>',
  scissors: '<circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M20 4 8.12 15.88M14.47 14.48 20 20M8.12 8.12 12 12"/>',
  layers: '<path d="m12 3 9 5-9 5-9-5 9-5z"/><path d="m3 13 9 5 9-5M3 17l9 5 9-5"/>',
  send: '<path d="M12 19V5m-6 6 6-6 6 6"/>',
  check: '<path d="m5 12 4.5 4.5L19 7"/>',
  close: '<path d="M6 6l12 12M18 6 6 18"/>',
  x: '<path d="M6 6l12 12M18 6 6 18"/>',
  chevronLeft: '<path d="m15 6-6 6 6 6"/>',
  chevronRight: '<path d="m9 6 6 6-6 6"/>',
  chevronDown: '<path d="m6 9 6 6 6-6"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z"/>',
  film: '<rect x="3" y="3" width="18" height="18" rx="3"/><path d="M7 3v18M17 3v18M3 8h4M3 16h4M17 8h4M17 16h4"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  grid: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
  help: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9a2.5 2.5 0 0 1 5 .5c0 1.8-2.5 2.2-2.5 3.8M12 17h.01"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/>',
  moon: '<path d="M20.5 14.5A8.5 8.5 0 0 1 9.5 3.5a8.5 8.5 0 1 0 11 11z"/>',
  hand: '<path d="M8 12V5.5a1.5 1.5 0 0 1 3 0V11m0-5.5a1.5 1.5 0 0 1 3 0V11m0-4.5a1.5 1.5 0 0 1 3 0V12m0-3a1.5 1.5 0 0 1 3 0v5.5A6.5 6.5 0 0 1 13.5 21h-2A6.5 6.5 0 0 1 5 14.5V11a1.5 1.5 0 0 1 3 0z"/>',
  cursor: '<path d="m5 3 14 8-6.2 1.8L9.5 19 5 3z"/>',
  zoomIn: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5M11 8v6M8 11h6"/>',
  zoomOut: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5M8 11h6"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.5 1.5"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.5-1.5"/>',
  external: '<path d="M14 4h6v6M20 4l-9 9"/><path d="M19 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h6"/>',
  alert: '<path d="M12 3 2.5 20h19L12 3z"/><path d="M12 9v5M12 17.5h.01"/>',
  play: '<path d="m7 4 13 8-13 8V4z"/>',
  pause: '<rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/>',
  volume: '<path d="M11 5 6 9H3v6h3l5 4V5z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
  edit: '<path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/>',
  maximize: '<path d="M8 3H3v5M16 3h5v5M8 21H3v-5M16 21h5v-5"/>',
  fit: '<path d="M4 9V5a1 1 0 0 1 1-1h4M15 4h4a1 1 0 0 1 1 1v4M20 15v4a1 1 0 0 1-1 1h-4M9 20H5a1 1 0 0 1-1-1v-4"/><rect x="8" y="8" width="8" height="8" rx="1.5"/>',
  magnet: '<path d="M6 4v7a6 6 0 0 0 12 0V4M6 4h4v4H6zM14 4h4v4h-4z"/>',
  map: '<rect x="3" y="4" width="18" height="16" rx="2"/><rect x="5.5" y="7" width="5" height="4" rx="1" fill="currentColor" stroke="none"/><rect x="12" y="13" width="6" height="4" rx="1"/>',
  eraser: '<path d="m7 20-4.5-4.5a2 2 0 0 1 0-2.8L13 2.2a2 2 0 0 1 2.8 0l6 6a2 2 0 0 1 0 2.8L14 19H4.5"/><path d="M7 20h14"/>',
  scan: '<path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3"/><circle cx="12" cy="12" r="4" stroke-dasharray="3 2"/>',
  split: '<path d="M12 3v18M3 8l6 4-6 4V8zM21 8l-6 4 6 4V8z"/>',
  arrowRight: '<path d="M5 12h14m-6-6 6 6-6 6"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  subtitles: '<rect x="3" y="5" width="18" height="14" rx="3"/><path d="M6 11h5M14 11h4M6 15h3M12 15h6"/>',
  bot: '<rect x="4" y="7" width="16" height="12" rx="3"/><path d="M12 7V4M9 4h6"/><circle cx="9" cy="13" r="1" fill="currentColor"/><circle cx="15" cy="13" r="1" fill="currentColor"/>',
  undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>',
  redo: '<path d="m15 14 5-5-5-5"/><path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13"/>',
  more: '<circle cx="5" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.5" fill="currentColor" stroke="none"/>',
};

export function icon(name, size = 16) {
  const body = ICON_PATHS[name] || ICON_PATHS.sparkles;
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
}

export function loadScriptlessIcons() {
  const map = {
    btnUndo: 'undo', btnRedo: 'redo', railAdd: 'plus', railSelect: 'cursor', railHand: 'hand',
    railUpload: 'upload', railText: 'text', railSubjects: 'user', railStoryboard: 'film', railKit: 'grid',
    zoomOut: 'zoomOut', zoomIn: 'zoomIn', fitViewBtn: 'fit', snapToggle: 'magnet', minimapToggle: 'map',
    assetsClose: 'close', inspectorClose: 'close',
  };
  for (const [id, name] of Object.entries(map)) {
    const el = document.getElementById(id);
    if (el && el.childElementCount === 0) el.innerHTML = icon(name, id.startsWith('rail') ? 19 : 16);
  }
  const themeBtn = document.getElementById('btnTheme');
  if (themeBtn) themeBtn.innerHTML = icon(S.theme === 'dark' ? 'sun' : 'moon', 16);
}
