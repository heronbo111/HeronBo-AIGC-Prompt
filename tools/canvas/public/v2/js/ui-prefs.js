/* 画布界面偏好统一层：先同步读本地缓存防闪屏，再从服务端 /api/ui-prefs 拉权威值合并，写入双写 */
const LS_KEY = 'hb_canvas_ui_prefs_v1';
const TOKEN = String(window.__CANVAS_TOKEN__ || '');
const BASE = (() => {
  if (window.__CANVAS_BASE__) return String(window.__CANVAS_BASE__).replace(/\/+$/, '');
  return location.pathname.startsWith('/canvas') ? '/canvas' : '';
})();

let state = {};
try {
  const raw = JSON.parse(localStorage.getItem(LS_KEY) || '{}');
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) state = { ...raw };
} catch {}
window.__HB_UIPREFS_CACHE__ = state;

const touched = new Set();
const listeners = new Set();
let pushTimer = null;
const pendingPatch = {};

function saveLocal() {
  try { localStorage.setItem(LS_KEY, JSON.stringify(state)); } catch {}
}

function pushNow() {
  pushTimer = null;
  const keys = Object.keys(pendingPatch);
  if (!keys.length) return;
  const body = {};
  for (const k of keys) { body[k] = pendingPatch[k]; delete pendingPatch[k]; }
  fetch(BASE + '/api/ui-prefs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-canvas-token': TOKEN },
    body: JSON.stringify(body),
    cache: 'no-store',
  }).catch(() => {});
}

function schedulePush(key, val) {
  pendingPatch[key] = val;
  if (pushTimer) clearTimeout(pushTimer);
  pushTimer = setTimeout(pushNow, 300);
}

function sameVal(a, b) {
  if (a === b) return true;
  try { return JSON.stringify(a) === JSON.stringify(b); } catch { return false; }
}

export const UiPrefs = {
  get(key, fallback) {
    return state[key] !== undefined ? state[key] : fallback;
  },
  set(key, val, opts = {}) {
    if (sameVal(state[key], val)) return;
    state[key] = val;
    window.__HB_UIPREFS_CACHE__ = state;
    if (opts.localOnly) {
      // 仅缓存、不标 touched（用于启动回填时同步本地缓存）
    } else {
      touched.add(key);
      schedulePush(key, val);
    }
    saveLocal();
    for (const fn of listeners) { try { fn(key, val); } catch {} }
  },
  onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  flush: pushNow,
  ready: null,
};

try {
  window.addEventListener('pagehide', () => { if (Object.keys(pendingPatch).length) pushNow(); });
  window.addEventListener('beforeunload', () => { if (Object.keys(pendingPatch).length) pushNow(); });
} catch {}

UiPrefs.ready = fetch(BASE + '/api/ui-prefs', {
  method: 'GET',
  headers: { 'x-canvas-token': TOKEN },
  cache: 'no-store',
}).then((r) => (r.ok ? r.json() : null)).then((d) => {
  const sp = d && d.ok && d.prefs && typeof d.prefs === 'object' ? d.prefs : {};
  for (const [k, v] of Object.entries(sp)) {
    if (touched.has(k)) continue;
    if (k === 'views') {
      state.views = { ...(state.views && typeof state.views === 'object' ? state.views : {}), ...(v && typeof v === 'object' ? v : {}) };
    } else {
      state[k] = v;
    }
  }
  window.__HB_UIPREFS_CACHE__ = state;
  saveLocal();
  return state;
}).catch(() => state);

window.__HB_UIPREFS__ = UiPrefs;
