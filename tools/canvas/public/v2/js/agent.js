// 与 AI 对话（仿即梦 Agent 面板）
// 对话与生成全走豆包：对话模型用豆包可用模型自由切换，出图出片只走豆包原生模型（seedream_* / seedance_*）。
import { S, M, bus, EV, $, icon, api, mediaUrl, toast, plainText } from './core.js';
import * as actions from './actions.js';

const LS_KEY = 'hb_jm_agent_prefs_v1';
const MSG_KEY_PREFIX = 'hb_jm_agent_msgs_v1_';
const LS_MAX_MSGS = 40;
const TERMINAL_TASK_STATUS = new Set(['done', 'error', 'cancelled']);

const SVG = {
  monitor: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="13" rx="2.5"/><path d="M8 20h8M12 17v3"/></svg>',
  grid: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="3.5" width="17" height="17" rx="3"/><path d="M9 3.5v17M3.5 9h17"/></svg>',
  sliders: '<svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/></svg>',
  hand: '<svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M9 11V5.5a1.5 1.5 0 0 1 3 0V11m0-5.5a1.5 1.5 0 0 1 3 0V11m0-4a1.5 1.5 0 0 1 3 0v7.5c0 4-2.5 6.5-6.5 6.5-3.2 0-5.2-1.6-6.8-4.4L3.3 13a1.4 1.4 0 0 1 2.4-1.4L7 14V6.5a1.5 1.5 0 0 1 2-1.4"/></svg>',
  wave: '<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M5 10v4M9 6v12M13 9v6M17 4v16M21 10v4"/></svg>',
  up: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5.5 11.5L12 5l6.5 6.5"/></svg>',
  ticket: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"><rect x="2.1" y="3.6" width="11.8" height="8.8" rx="2"/><path d="M5.4 6.5h5.2M5.4 9.3h3.1"/></svg>',
  coin: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5v9M9.5 9.6c0-1 1.1-1.6 2.5-1.6s2.5.6 2.5 1.6-1 1.4-2.5 1.8-2.5.8-2.5 1.9 1.1 1.6 2.5 1.6 2.5-.6 2.5-1.6"/></svg>',
  caretDown: '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>',
  check: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
  closeSm: '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  play: '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M7 4.8v14.4a.8.8 0 0 0 1.2.7l11.2-7.2a.8.8 0 0 0 0-1.4L8.2 4.1a.8.8 0 0 0-1.2.7z"/></svg>',
  refresh: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6"/></svg>',
  at: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M16 12v1.5a2.5 2.5 0 0 0 5 0V12a9 9 0 1 0-3.5 7.1"/></svg>',
  skill: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l2.4 5.8L20 11l-5.6 2.2L12 19l-2.4-5.8L4 11l5.6-2.2z"/></svg>',
  spin: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" style="animation:hbSpin 1s linear infinite"><path d="M12 3a9 9 0 1 1-6.4 2.6"/></svg>',
};

function ensureSpinStyle() {
  if (document.getElementById('hbAgentSpinStyle')) return;
  const st = document.createElement('style');
  st.id = 'hbAgentSpinStyle';
  st.textContent = '@keyframes hbSpin { to { transform: rotate(360deg); } }';
  document.head.appendChild(st);
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// 把报错与后端文案洗成大白话：不出现命令行名、IP、端口、进程类术语
function cleanUiText(input) {
  let s = plainText(input || '');
  s = s.replace(/豆包\s*CLI/gi, '豆包');
  s = s.replace(/\bCLI\b/gi, '助手通道');
  s = s.replace(/\bAPI\b/gi, '通道');
  s = s.replace(/\bCDP\b/gi, '调试通道');
  s = s.replace(/\bPID\b/gi, '编号');
  s = s.replace(/\b127\.0\.0\.1(:\d+)?/g, '本机');
  s = s.replace(/\blocalhost(:\d+)?/gi, '本机');
  s = s.replace(/端口\s*\d+/g, '连接');
  return s.trim();
}

function uid(prefix = 'm') {
  return prefix + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
}

function loadPrefs() {
  try { return JSON.parse(localStorage.getItem(LS_KEY) || '{}') || {}; } catch { return {}; }
}

function savePrefs() {
  try {
    localStorage.setItem(LS_KEY, JSON.stringify({
      scope: state.scope,
      chatModel: state.chatModel,
      gen: state.gen,
    }));
  } catch {}
}

function defaultGen() {
  return {
    preferKind: 'image',
    imageModel: 'seedream_5.5',
    videoModel: 'seedance_2.6',
    ratio: '9:16',
    quality: '720P',
    duration: 4,
    count: 1,
  };
}

const prefs = loadPrefs();
const state = {
  scope: prefs.scope === 'canvas' ? 'canvas' : 'local', // local = 对话/拆脚本；canvas = 画布操作
  chatModel: String(prefs.chatModel || ''),
  gen: { ...defaultGen(), ...(prefs.gen && typeof prefs.gen === 'object' ? prefs.gen : {}) },
  approvalMode: 'ask', // 永远默认先确认，绝不默认自动提交扣费
  agentModels: [],
  agentModelsSelectable: true,
  agentModelsReason: '',
  skills: [],
  skillsLoaded: false,
  messages: [],
  busy: false,
  refs: [], // { kind: 'node'|'subject'|'asset', id, title, thumb, assetIds:[], subjectIds:[] }
  activeSkill: null, // { id, name, icon }
  credits: null,
  creditsLoading: false,
  historyLoadedFor: '',
  canvasId: '',
  built: false,
  voiceRec: null,
  voiceActive: false,
  composing: false,
};

let popEl = null;
let popCleanup = null;
let popAnchor = null;
let prefTokenAt = 0; // @ 或 / 触发的位置，方便选中后清理

/* ── 原生模型工具：只认非 jimeng-cli 的豆包模型 ── */
function nativeModels(kind) {
  const list = Array.isArray(S.models) ? S.models : [];
  const out = list.filter((m) => m && m.id && !String(m.id).startsWith('jimeng-cli:') && m.external !== true && m.kind === kind);
  if (out.length) return out;
  return list.filter((m) => m && m.id && !String(m.id).startsWith('jimeng-cli:') && m.external !== true && (kind === 'image' ? /seedream|image|图/i.test(String(m.id) + (m.label || '')) : /seedance|video|视频/i.test(String(m.id) + (m.label || ''))));
}

function findNativeModel(id, kind) {
  const list = nativeModels(kind);
  return list.find((m) => m.id === id) || list.find((m) => m.def) || list[0] || null;
}

function sanitizeModelForKind(id, kind) {
  const m = findNativeModel(id, kind);
  return m ? m.id : (kind === 'video' ? 'seedance_2.6' : 'seedream_5.5');
}

function modelRatios(m, kind) {
  const r = m && Array.isArray(m.ratios) && m.ratios.length ? m.ratios : null;
  const fallback = kind === 'video' ? ['9:16', '16:9', '1:1', '3:4', '4:3'] : ['auto', '9:16', '16:9', '3:4', '4:3', '1:1'];
  return r || fallback;
}

function modelQualities(m) {
  if (!m || m.hasQualityParam === false && (!m.qualities || !m.qualities.length)) return [];
  const q = Array.isArray(m.qualities) ? m.qualities : [];
  return q.map((item) => (typeof item === 'string' ? item : String(item.value || item.label || ''))).filter(Boolean);
}

function ratioLabel(r) {
  const s = String(r || 'auto');
  if (s === 'auto') return '比例自适应';
  return s;
}

function sanitizeGenSettings() {
  state.gen.imageModel = sanitizeModelForKind(state.gen.imageModel, 'image');
  state.gen.videoModel = sanitizeModelForKind(state.gen.videoModel, 'video');
  state.gen.ratio = String(state.gen.ratio || '9:16');
  state.gen.duration = Math.min(15, Math.max(4, Number(state.gen.duration) || 4));
  state.gen.count = Math.min(4, Math.max(1, Number(state.gen.count) || 1));
}

function currentGenSettings() {
  sanitizeGenSettings();
  return {
    preferKind: state.gen.preferKind,
    imageModel: state.gen.imageModel,
    videoModel: state.gen.videoModel,
    ratio: state.gen.ratio,
    quality: state.gen.quality,
    duration: state.gen.duration,
    count: state.gen.count,
  };
}

/* ── 面板历史持久化（按画布隔离） ── */
function loadLocalMessages(cid) {
  try {
    const arr = JSON.parse(localStorage.getItem(MSG_KEY_PREFIX + cid) || '[]');
    if (!Array.isArray(arr)) return [];
    return arr.map((m) => {
      if (m.ap && (m.ap.status === 'submitting' || m.ap.status === 'running')) {
        if (Array.isArray(m.ap.taskIds) && m.ap.taskIds.length) {
          m.ap.status = 'running';
        } else {
          m.ap.status = 'error';
          m.ap.errorText = '上次刷新时还没提交出去，需要的话点下方「改好重试」再来一单。';
          m.costText = '本次消耗 0 积分';
        }
      }
      return m;
    });
  } catch { return []; }
}

function saveLocalMessages() {
  const cid = String(S.doc?.id || state.canvasId || '');
  if (!cid) return;
  try {
    const compact = state.messages.slice(-LS_MAX_MSGS).map((m) => {
      const copy = JSON.parse(JSON.stringify(m));
      if (copy.ap) {
        copy.ap.resultAssets = (copy.ap.resultAssets || []).map((a) => ({ id: a.id, kind: a.kind || copy.ap.kind, coverId: a.coverId || '' }));
        copy.ap.preview = null;
      }
      return copy;
    });
    localStorage.setItem(MSG_KEY_PREFIX + cid, JSON.stringify(compact));
  } catch {}
}

/* ── 浮层管理（挂 body，不在面板内避免毛玻璃裁剪；带 hb-pop-card 让画布滚轮/拖拽不抢事件） ── */
function closePop() {
  if (popCleanup) { try { popCleanup(); } catch {} popCleanup = null; }
  if (popEl && popEl.parentNode) popEl.parentNode.removeChild(popEl);
  popEl = null;
  popAnchor = null;
}

function isPopOpen() { return Boolean(popEl); }

function openPop(buildFn, anchorEl, opts = {}) {
  if (popAnchor === anchorEl && popEl) { closePop(); return null; }
  closePop();
  const hostPanel = $('#agentPanel');
  const pop = document.createElement('div');
  pop.className = 'hb-pop-card hb-jm-pop ' + (opts.className || '');
  pop.style.width = opts.width ? opts.width + 'px' : '';
  pop.style.maxWidth = 'calc(100vw - 20px)';
  if (anchorEl && typeof anchorEl.getBoundingClientRect === 'function') {
    pop.style.visibility = 'hidden';
  }
  pop.appendChild(buildFn());
  document.body.appendChild(pop);
  popEl = pop;
  popAnchor = anchorEl || null;

  const place = () => {
    if (!popEl) return;
    pop.style.visibility = '';
    const pw = pop.offsetWidth || opts.width || 280;
    const ph = pop.offsetHeight || 200;
    let left = 16;
    let top = 16;
    if (anchorEl && typeof anchorEl.getBoundingClientRect === 'function') {
      const r = anchorEl.getBoundingClientRect();
      left = opts.align === 'right' ? r.right - pw : r.left;
      if (opts.align === 'center') left = r.left + r.width / 2 - pw / 2;
      const aboveTop = r.top - ph - 10;
      const belowTop = r.bottom + 10;
      top = opts.below ? belowTop : (aboveTop >= 62 ? aboveTop : (belowTop + ph <= window.innerHeight - 12 ? belowTop : Math.max(62, window.innerHeight - ph - 14)));
    } else {
      const pr = hostPanel ? hostPanel.getBoundingClientRect() : { left: 300, top: 80, bottom: window.innerHeight - 100, right: 700 };
      left = pr.right - pw - 12;
      top = opts.top ? opts.top : pr.bottom - ph - 12;
    }
    left = Math.max(8, Math.min(window.innerWidth - pw - 8, left));
    top = Math.max(8, Math.min(window.innerHeight - ph - 8, top));
    pop.style.left = Math.round(left) + 'px';
    pop.style.top = Math.round(top) + 'px';
  };
  place();
  requestAnimationFrame(place);

  const onDown = (e) => {
    if (!popEl) return;
    if (popEl.contains(e.target)) return;
    if (popAnchor && (e.target === popAnchor || (popAnchor.contains && popAnchor.contains(e.target)))) return;
    closePop();
  };
  const onKey = (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); closePop(); }
  };
  const onWin = (e) => {
    if (e && e.type === 'resize') closePop();
  };
  setTimeout(() => {
    document.addEventListener('pointerdown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', onWin);
  }, 0);
  popCleanup = () => {
    document.removeEventListener('pointerdown', onDown, true);
    window.removeEventListener('keydown', onKey, true);
    window.removeEventListener('resize', onWin);
  };
  return pop;
}

function popNode(cls = '') {
  const d = document.createElement('div');
  if (cls) d.className = cls;
  return d;
}

/* ── 外壳构建 ── */
function ensureShell() {
  const panel = $('#agentPanel');
  if (!panel) return false;
  panel.classList.add('hb-agent-panel');
  if (panel.dataset.jmShell === '1') return true;
  panel.dataset.jmShell = '1';
  ensureSpinStyle();
  panel.innerHTML = `
    <div class="hb-jm-head">
      <div class="hb-jm-head-title"><span class="hb-jm-head-spark">✦</span><span>与 AI 对话</span></div>
      <div class="hb-jm-head-r">
        <button type="button" class="hb-jm-icon-btn" data-ag="points" title="查看免费次数与积分" aria-label="点数">${SVG.coin}<span class="hb-jm-free-pip hidden" id="agentFreePip"></span></button>
        <button type="button" class="hb-jm-icon-btn" data-ag="newChat" title="新开一段对话" aria-label="新对话">${icon('edit', 16)}</button>
        <button type="button" class="hb-jm-icon-btn" data-ag="close" title="收起面板" aria-label="收起">${icon('close', 17)}</button>
      </div>
    </div>
    <div class="hb-jm-msgs" id="agentMsgs"></div>
    <div class="hb-jm-composer-wrap">
      <div class="hb-jm-composer" id="agentComposerCard">
        <div class="hb-jm-refbar hidden" id="agentRefBar"></div>
        <div class="hb-jm-input-wrap">
          <div class="hb-jm-fake-ph" id="agentFakePh">输入想法、剧本或上传参考，支持 “/” 使用技能，<span class="hb-jm-keycap">@</span>添加主体，和 Agent 一起创作</div>
          <textarea id="agentInput" class="hb-jm-input" rows="3" placeholder="" spellcheck="false"></textarea>
        </div>
        <div class="hb-jm-tools">
          <div class="hb-jm-tools-l">
            <button type="button" class="hb-jm-tool-btn" data-ag="addMenu" aria-label="添加参考和技能">${icon('plus', 21)}</button>
            <button type="button" class="hb-jm-tool-btn" data-ag="genSettings" id="agentGenSettingsBtn" title="创作设置" aria-label="创作设置">${SVG.sliders}</button>
            <button type="button" class="hb-jm-tool-btn" data-ag="approval" id="agentApprovalBtn" data-tip="请求批准" aria-label="批准方式">${SVG.hand}</button>
          </div>
          <div class="hb-jm-tools-r">
            <button type="button" class="hb-jm-model-btn" data-ag="chatModel" id="agentModelBtn" title="切换对话模型"><span class="hb-jm-model-name" id="agentModelName">豆包</span>${SVG.caretDown}</button>
            <button type="button" class="hb-jm-voice-btn" data-ag="voice" id="agentVoiceBtn" title="说话输入（看本机支不支持）" aria-label="语音输入">${SVG.wave}</button>
            <button type="button" class="hb-jm-send" id="agentSendBtn" data-ag="send" title="发送" aria-label="发送">${SVG.up}</button>
          </div>
        </div>
      </div>
      <div class="hb-jm-disclaimer">以上内容由 AI 生成</div>
    </div>
  `;

  panel.addEventListener('click', onPanelClick);
  panel.addEventListener('input', onPanelInput);
  panel.addEventListener('keydown', onPanelKeydown);
  panel.addEventListener('error', (e) => { if (e.target && e.target.tagName === 'IMG') e.target.style.display = 'none'; }, true);

  const input = $('#agentInput');
  input.addEventListener('compositionstart', () => { state.composing = true; });
  input.addEventListener('compositionend', () => { state.composing = false; });

  state.built = true;
  return true;
}

function syncFakePlaceholder() {
  const input = $('#agentInput');
  const ph = $('#agentFakePh');
  if (!input || !ph) return;
  ph.classList.toggle('hidden', Boolean(input.value));
  input.style.height = 'auto';
  input.style.height = Math.min(156, Math.max(66, input.scrollHeight)) + 'px';
  syncSendBtn();
}

function syncSendBtn() {
  const btn = $('#agentSendBtn');
  const input = $('#agentInput');
  if (!btn || !input) return;
  const has = Boolean(input.value.trim() || state.refs.length);
  btn.classList.toggle('ready', has && !state.busy);
  btn.classList.toggle('busy', state.busy);
  btn.innerHTML = state.busy ? SVG.spin : SVG.up;
}

function syncModelButton() {
  const name = $('#agentModelName');
  if (name) name.textContent = state.chatModel || '豆包 2.2 Turbo';
}

function syncApprovalButton() {
  const btn = $('#agentApprovalBtn');
  if (!btn) return;
  btn.classList.toggle('is-active', state.approvalMode !== 'ask');
  btn.dataset.tip = state.approvalMode === 'ask' ? '请求批准' : '自动提交（会扣次数）';
}

function syncGenSettingsDot() {
  const btn = $('#agentGenSettingsBtn');
  if (!btn) return;
  btn.classList.toggle('has-dot', state.gen.preferKind === 'video' || state.gen.imageModel !== 'seedream_5.5' || state.gen.videoModel !== 'seedance_2.6');
  btn.classList.toggle('is-active', state.gen.preferKind === 'video');
}

function updateFreePip() {
  const pip = $('#agentFreePip');
  if (!pip) return;
  const n = state.credits && state.credits.freeCount != null ? Number(state.credits.freeCount) : null;
  if (n != null && Number.isFinite(n) && !state.creditsLoading) {
    pip.textContent = String(n);
    pip.classList.remove('hidden');
  } else {
    pip.classList.add('hidden');
  }
}

/* ── 参考胶囊栏 ── */
function refThumbHtml(r) {
  if (r.thumb) return `<span class="hb-jm-refchip-thumb"><img src="${esc(r.thumb)}" alt=""></span>`;
  const ic = r.kind === 'subject' ? 'user' : (r.mediaKind === 'video' ? 'video' : 'image');
  return `<span class="hb-jm-refchip-thumb">${icon(ic, 13)}</span>`;
}

function renderRefBar() {
  const bar = $('#agentRefBar');
  if (!bar) return;
  const parts = [];
  if (state.activeSkill) {
    parts.push(`<span class="hb-jm-refchip"><span class="hb-jm-refchip-skill">${esc(state.activeSkill.icon || '')} ${esc(state.activeSkill.name)}</span><button type="button" class="hb-jm-refchip-x" data-rm-skill="1" title="去掉这个技能">${SVG.closeSm}</button></span>`);
  }
  state.refs.forEach((r, i) => {
    parts.push(`<span class="hb-jm-refchip">${refThumbHtml(r)}<span class="hb-jm-refchip-name" title="${esc(r.title)}">${esc(r.title)}</span><button type="button" class="hb-jm-refchip-x" data-rm-ref="${i}" title="取消引用">${SVG.closeSm}</button></span>`);
  });
  bar.innerHTML = parts.join('');
  bar.classList.toggle('hidden', parts.length === 0);
  syncSendBtn();
  syncFakePlaceholder();
}

function addNodeRef(node) {
  if (!node || !node.id) return false;
  if (state.refs.some((r) => r.kind === 'node' && r.id === node.id)) return false;
  const assets = Array.isArray(node.assets) ? node.assets : [];
  const assetIds = assets.map((a) => a && a.id).filter(Boolean).slice(0, 6);
  const first = assets[0];
  const thumb = first && first.kind !== 'audio' && first.kind !== 'video' ? mediaUrl(first.id) : '';
  state.refs.push({
    kind: 'node',
    id: node.id,
    title: node.title || (node.kind === 'text' ? '文本便签' : '画布卡片'),
    mediaKind: node.kind,
    assetIds,
    subjectIds: Array.isArray(node.subjectIds) ? node.subjectIds.slice() : [],
    thumb,
  });
  return true;
}

/* ── 消息渲染 ── */
function heroSuggestions() {
  if (state.scope === 'canvas') {
    return [
      { ic: 'edit', text: '帮我把选中的卡片提示词改得更具体' },
      { ic: 'grid', text: '整理一下画布上的卡片，按顺序连好线' },
      { ic: 'layers', text: '参考选中的素材，在画布右侧铺一组分镜卡片' },
    ];
  }
  return [
    { ic: 'compass', text: '用浏览器帮我找点四六级带货的灵感', svg: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="8.5"/><path d="M15.5 8.5l-2 5-5 2 2-5z" stroke-linejoin="round"/></svg>' },
    { ic: 'folder', text: '帮我写一段晓艳风的四六级口播提示词', svg: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M4 4h5v16H4zM15 4h5v16h-5z"/></svg>' },
    { ic: 'film', text: '拆一条 4 镜口播分镜，首帧和成片串起来', svg: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M12 3l3 6 6.5.9-4.8 4.6 1.2 6.5L12 18l-5.9 3 1.2-6.5L2.5 9.9 9 9z"/></svg>' },
  ];
}

function costTicketHtml(msg) {
  const label = msg.costText || (msg.ap ? '本次消耗以豆包记录为准' : '本次消耗 0 积分');
  return `<button type="button" class="hb-jm-cost-row" data-mact="costDetail" data-mid="${esc(msg.id)}" title="点这里查看实时免费次数与积分">${SVG.ticket}<span>${esc(label)}</span></button>`;
}

function planHtml(msg) {
  const plan = msg.plan || {};
  const nodes = Array.isArray(plan.nodes) ? plan.nodes : [];
  const updates = Array.isArray(plan.updates) ? plan.updates : [];
  if (!nodes.length && !updates.length) return '';
  const rows = nodes.map((n, i) => {
    const kindLabel = n.kind === 'video' ? '视频' : (n.kind === 'text' ? '文案' : '图片');
    const cls = n.kind === 'video' ? 'hb-jm-tag v' : 'hb-jm-tag';
    return `<div class="hb-jm-plan-row">
      <div class="hb-jm-plan-idx">${i + 1}</div>
      <div class="hb-jm-plan-main">
        <div class="hb-jm-plan-title"><span class="${cls}">${kindLabel}</span><span>${esc(n.title || ('镜头 ' + (i + 1)))}</span></div>
        <div class="hb-jm-plan-p">${esc(n.prompt || n.text || '')}</div>
      </div>
    </div>`;
  }).join('');
  const appliedIds = Array.isArray(msg.planAppliedIds) ? msg.planAppliedIds : [];
  const btnLabel = msg.planApplied ? '已铺到画布 · 点这里定位' : `铺到画布（新卡 ${nodes.length}${updates.length ? ' · 改旧卡 ' + updates.length : ''}）`;
  return `<div class="hb-jm-plan">
    ${rows}
    <div class="hb-jm-row-actions">
      <button type="button" class="hb-jm-btn ${msg.planApplied ? '' : 'primary'}" data-mact="applyPlan" data-mid="${esc(msg.id)}">${icon(msg.planApplied ? 'fit' : 'layers', 14)}<span>${esc(btnLabel)}</span></button>
      ${!msg.planApplied ? `<button type="button" class="hb-jm-btn ghost" data-mact="copyPlan" data-mid="${esc(msg.id)}">复制分镜文案</button>` : `<button type="button" class="hb-jm-btn ghost" data-mact="planToApprove" data-mid="${esc(msg.id)}">挑首镜去生成</button>`}
    </div>
  </div>`;
}

function promptsHtml(msg) {
  const list = Array.isArray(msg.prompts) ? msg.prompts : [];
  if (!list.length) return '';
  return list.map((it, idx) => `
    <div class="hb-jm-prompt-item">
      <div class="hb-jm-prompt-title"><span>${esc(it.title || ('提示词 ' + (idx + 1)))}</span><span class="hb-jm-tag ${it.kind === 'video' ? 'v' : ''}">${it.kind === 'video' ? '视频' : '图片'}</span></div>
      <div class="hb-jm-prompt-body">${esc(it.prompt || '')}</div>
      <div class="hb-jm-row-actions">
        <button type="button" class="hb-jm-btn sm" data-mact="copyPrompt" data-mid="${esc(msg.id)}" data-idx="${idx}">${icon('copy', 12)} 复制</button>
        <button type="button" class="hb-jm-btn sm primary" data-mact="promptToApprove" data-mid="${esc(msg.id)}" data-idx="${idx}">去生成</button>
      </div>
    </div>
  `).join('');
}

function resultsHtml(msg) {
  const ap = msg.ap;
  const assets = (ap.resultAssets || []).filter((a) => a && a.id);
  if (!assets.length) return '';
  const ratio = String(ap.ratio || '9:16');
  const landscape = ['16:9', '21:9', '4:3', '3:2'].includes(ratio);
  const items = assets.slice(0, 4).map((a, i) => {
    const src = mediaUrl(a.id);
    const isVideo = ap.kind === 'video' || a.kind === 'video';
    if (isVideo) {
      return `<div class="hb-jm-res-item" data-vsrc="${esc(src)}" data-mact="playVid" data-mid="${esc(msg.id)}">
        <img src="${esc(mediaUrl(a.coverId || a.id))}" alt="成片预览">
        <div class="hb-jm-res-play"><span>${SVG.play}</span></div>
      </div>`;
    }
    return `<div class="hb-jm-res-item" data-mact="viewImg" data-mid="${esc(msg.id)}" data-idx="${i}"><img src="${esc(src)}" alt="生成的图片" loading="lazy"></div>`;
  }).join('');
  return `<div class="hb-jm-results ${assets.length === 1 ? 'single' : ''} ${landscape ? 'landscape' : ''}">${items}</div>`;
}

function approveCardHtml(msg) {
  const ap = msg.ap;
  if (!ap) return '';
  const st = ap.status;
  const models = nativeModels(ap.kind);
  const curModel = findNativeModel(ap.model, ap.kind);
  const modelLabel = curModel ? curModel.label : ap.model;
  const qualities = modelQualities(curModel);
  const pending = st === 'pending' || st === 'error' || st === 'cancelled';

  const head = `<div class="hb-jm-ap-head">
    <div class="hb-jm-ap-kind-seg">
      <button type="button" class="${ap.kind === 'image' ? 'on' : ''}" data-mact="apKind" data-kind="image" data-mid="${esc(msg.id)}" ${pending ? '' : 'disabled'}>图片</button>
      <button type="button" class="${ap.kind === 'video' ? 'on' : ''}" data-mact="apKind" data-kind="video" data-mid="${esc(msg.id)}" ${pending ? '' : 'disabled'}>视频</button>
    </div>
    <span class="hb-jm-ap-eta">${pending ? '全部走豆包原生模型' : (st === 'running' || st === 'submitting' ? '豆包正在处理' : '')}</span>
  </div>`;

  const params = `<div class="hb-jm-ap-params">
    <button type="button" class="hb-jm-ap-pchip" data-mact="apModel" data-mid="${esc(msg.id)}" ${pending ? '' : 'disabled'} title="选择豆包出图/出片模型"><span>${esc(modelLabel)}</span>${SVG.caretDown}</button>
    <button type="button" class="hb-jm-ap-pchip" data-mact="apRatio" data-mid="${esc(msg.id)}" ${pending ? '' : 'disabled'}><span>${esc(ratioLabel(ap.ratio))}</span>${SVG.caretDown}</button>
    ${qualities.length ? `<button type="button" class="hb-jm-ap-pchip" data-mact="apQuality" data-mid="${esc(msg.id)}" ${pending ? '' : 'disabled'}><span>${esc(ap.quality || qualities[0])}</span>${SVG.caretDown}</button>` : `<span class="hb-jm-ap-pchip" style="cursor:default;opacity:.75">默认清晰度</span>`}
    ${ap.kind === 'video' ? `<button type="button" class="hb-jm-ap-pchip" data-mact="apDuration" data-mid="${esc(msg.id)}" ${pending ? '' : 'disabled'}><span>${esc(ap.duration || 4)} 秒</span>${SVG.caretDown}</button>` : `<button type="button" class="hb-jm-ap-pchip" data-mact="apCount" data-mid="${esc(msg.id)}" ${pending ? '' : 'disabled'}><span>${esc(ap.count || 1)} 张</span>${SVG.caretDown}</button>`}
  </div>`;

  const refsCount = (ap.refAssetIds || []).length + (ap.subjectIds || []).length;
  const refLine = refsCount ? `<div class="hb-jm-ai-sub">已带 ${refsCount} 份参考素材（自动按豆包参考图契约传入，不出声音）</div>` : '';

  const pv = ap.preview;
  let estInner = pv && pv.costText ? esc(pv.costText) : (ap.kind === 'video' ? '视频按豆包规则扣免费次数或积分' : '图片按豆包规则计次或扣点数');
  const c = state.credits;
  if (c && (c.freeCount != null || c.creditNum != null)) {
    estInner += `<div style="margin-top:2px;color:var(--ag-text-3);font-size:11px">当前实时余额：免费视频剩 ${c.freeCount != null ? c.freeCount + ' 次' : '未知'} · 个人积分 ${c.creditNum != null ? c.creditNum : '未知'}</div>`;
  }
  const visWarns = (pv && Array.isArray(pv.warnings) ? pv.warnings : []).filter((w) => !String(w).includes('没有清晰度选项'));
  const warnHtml = visWarns.length
    ? `<div class="hb-jm-ap-est-warn">${esc(visWarns[0])}</div>` : '';

  if (st === 'pending') {
    return `<div class="hb-jm-approve">
      <div class="hb-jm-ap-tag">请求批准 · 不确认不扣费</div>
      ${head}
      <textarea class="hb-jm-ap-ta" data-ap-prompt="${esc(msg.id)}" placeholder="写想生成什么画面或动作…">${esc(ap.prompt)}</textarea>
      <div class="hb-jm-ap-polish-row">
        <button type="button" class="hb-jm-link-btn" data-mact="polishAp" data-mid="${esc(msg.id)}" ${ap.polishing ? 'disabled' : ''}>✦ ${ap.polishing ? '正在润色…' : '让 ' + esc(state.chatModel || '豆包') + ' 帮我润色提示词'}</button>
        <button type="button" class="hb-jm-link-btn" style="color:var(--ag-text-3)" data-mact="apPickRefs" data-mid="${esc(msg.id)}">${icon('plus', 11)} 加参考</button>
      </div>
      ${params}
      ${refLine}
      <div class="hb-jm-ap-est">${estInner}${warnHtml}<div style="margin-top:2px;color:var(--ag-text-3);font-size:10.5px">上方是预估规则，真实扣了多少会在出完这单后按豆包前后余额差算给你看。</div></div>
      ${ap.polishErr ? `<div class="hb-jm-err-box">${esc(ap.polishErr)}</div>` : ''}
      <div class="hb-jm-ap-foot">
        <button type="button" class="hb-jm-btn ghost" data-mact="cancelAp" data-mid="${esc(msg.id)}">先不用</button>
        <button type="button" class="hb-jm-btn primary" data-mact="confirmAp" data-mid="${esc(msg.id)}">${icon('sparkles', 14)} 确认生成</button>
      </div>
    </div>`;
  }

  if (st === 'submitting' || st === 'running') {
    const pct = Math.max(4, Math.min(100, Math.round(Number(ap.progress) || 6)));
    const sec = ap.startedAt ? Math.max(0, Math.round((Date.now() - ap.startedAt) / 1000)) : 0;
    return `<div class="hb-jm-approve is-running" data-ap-live="${esc(msg.id)}">
      <div class="hb-jm-ap-tag">${st === 'submitting' ? '正在提交给豆包…' : '正在生成中'}</div>
      ${head}
      <div style="font-size:12.5px;color:var(--ag-text-2);line-height:1.6">${esc(ap.prompt).slice(0, 160)}</div>
      <div class="hb-jm-ap-prog-wrap">
        <div class="hb-jm-ap-prog-top"><span class="hb-jm-ap-prog-text">${esc(ap.progressText || '排队准备中…')}</span><span class="hb-jm-ap-sec">${sec} 秒</span></div>
        <div class="hb-jm-ap-bar"><div class="hb-jm-ap-bar-fill" style="width:${pct}%"></div></div>
      </div>
      <div class="hb-jm-ap-note">模型：${esc(modelLabel)} · 画布右侧也同步建了卡片，可以直接去画布看</div>
    </div>`;
  }

  if (st === 'done') {
    return `<div class="hb-jm-approve is-done">
      <div class="hb-jm-ap-tag">已出好 · ${esc(modelLabel)}</div>
      ${resultsHtml(msg)}
      <div class="hb-jm-row-actions">
        ${ap.nodeId ? `<button type="button" class="hb-jm-btn sm" data-mact="locateAp" data-mid="${esc(msg.id)}">${icon('fit', 12)} 在画布查看</button>` : ''}
        ${ap.resultAssets && ap.resultAssets[0] ? `<button type="button" class="hb-jm-btn sm" data-mact="downloadAp" data-mid="${esc(msg.id)}">${icon('download', 12)} 下载</button>` : ''}
        <button type="button" class="hb-jm-btn sm ghost" data-mact="cloneAp" data-mid="${esc(msg.id)}">再来一单</button>
      </div>
    </div>`;
  }

  if (st === 'cancelled') {
    return `<div class="hb-jm-approve">
      <div class="hb-jm-ai-sub" style="margin:0">这单没有提交，什么也没扣。</div>
      <div class="hb-jm-row-actions"><button type="button" class="hb-jm-btn sm ghost" data-mact="cloneAp" data-mid="${esc(msg.id)}">重新打开这单</button></div>
    </div>`;
  }

  // error
  return `<div class="hb-jm-approve">
    <div class="hb-jm-ap-tag">没出成</div>
    <div class="hb-jm-err-box">${esc(ap.errorText || '这次没出成功，换个提示词或稍后再试')}</div>
    <div class="hb-jm-row-actions">
      <button type="button" class="hb-jm-btn sm primary" data-mact="editAp" data-mid="${esc(msg.id)}">改改再试</button>
      <button type="button" class="hb-jm-btn sm ghost" data-mact="locateAp" data-mid="${esc(msg.id)}" ${ap.nodeId ? '' : 'disabled'}>去画布看卡片</button>
    </div>
  </div>`;
}

function renderMessages(opts = {}) {
  if (!state.built && !ensureShell()) return;
  const box = $('#agentMsgs');
  if (!box) return;
  const keepScroll = opts.keepScroll !== false && box.scrollHeight - box.scrollTop - box.clientHeight > 160;

  if (!state.messages.length) {
    const envLabel = state.scope === 'canvas' ? '画布' : '本地';
    const suggs = heroSuggestions().map((s) => `<button type="button" class="hb-jm-sugg" data-sugg="${esc(s.text)}">${s.svg || icon(s.ic, 16)}<span>${esc(s.text)}</span></button>`).join('');
    box.innerHTML = `<div class="hb-jm-hero">
      <div class="hb-jm-hero-title">
        <span>让 Agent 在</span>
        <button type="button" class="hb-jm-env-pill" data-ag="scopeMenu" id="agentScopePill">${state.scope === 'canvas' ? SVG.grid : SVG.monitor}<span>${esc(envLabel)}</span></button>
        <span>为你工作</span>
      </div>
      <div class="hb-jm-hero-suggs">${suggs}</div>
    </div>`;
  } else {
    const html = state.messages.map((m) => {
      if (m.role === 'user') {
        const refsHtml = Array.isArray(m.refsShow) && m.refsShow.length
          ? `<div class="hb-jm-user-refs">${m.refsShow.map((r) => `<span class="hb-jm-refchip">${refThumbHtml(r)}<span class="hb-jm-refchip-name">${esc(r.title)}</span></span>`).join('')}</div>`
          : '';
        return `<div class="hb-jm-msg hb-jm-msg-user">${refsHtml}<div class="hb-jm-user-bubble">${esc(m.text)}</div></div>`;
      }
      const open = Boolean(m.stepOpen);
      const detail = m.stepDetail
        ? `<div class="hb-jm-step-detail ${open ? '' : 'hidden'}">${esc(m.stepDetail)}</div>` : '';
      const top = m.showStep !== false
        ? `<div class="hb-jm-ai-top"><button type="button" class="hb-jm-done-toggle ${open ? 'open' : ''}" data-mact="toggleStep" data-mid="${esc(m.id)}"><span>${m.failed ? '处理过程' : '已完成'}</span>${icon('chevronRight', 12)}</button></div>${detail}` : '';
      const body = m.ap ? approveCardHtml(m) : `<div class="hb-jm-ai-text">${esc(m.text || '')}</div>`;
      const extra = m.prompts ? promptsHtml(m) : (m.plan ? planHtml(m) : '');
      const sub = m.costSub ? `<div class="hb-jm-ai-sub">${esc(m.costSub)}</div>` : '';
      const showCost = !m.ap || m.ap.status === 'done' || m.ap.status === 'error';
      return `<div class="hb-jm-msg hb-jm-msg-ai">${top}${body}${extra}${showCost ? costTicketHtml(m) : ''}${showCost ? sub : ''}</div>`;
    }).join('');
    const busyHtml = state.busy ? `<div class="hb-jm-thinking"><span class="hb-jm-dots"><i></i><i></i><i></i></span><span>${esc(state.busyLabel || (state.chatModel || '豆包') + ' 正在想…')}</span></div>` : '';
    box.innerHTML = html + busyHtml;
  }

  if (!keepScroll) box.scrollTop = box.scrollHeight;
  syncFakePlaceholder();
}

function appendMessage(msg) {
  state.messages.push({ id: msg.id || uid('msg'), time: Date.now(), ...msg });
  saveLocalMessages();
  renderMessages({ keepScroll: false });
}

/* ── 模型配置与点数查询 ── */
async function loadAgentModels() {
  if (state.agentModels.length || state.agentModelsSelectable === false) return state.agentModels;
  try {
    const res = await api('/api/config');
    const cfg = res && res.config && typeof res.config === 'object' ? res.config : (res || {});
    const list = Array.isArray(cfg.agentModels) ? cfg.agentModels.filter(Boolean).map(String) : [];
    state.agentModels = list;
    if (cfg.agentModelSelectable === false || !list.length) {
      state.agentModelsSelectable = false;
      state.agentModelsReason = String(cfg.agentModelReason || '当前接入方式没有可切换的模型清单，对话模型由当前接入方式自己决定。');
      if (!state.chatModel) state.chatModel = String(cfg.agentModel || '默认模型');
    } else if (!state.chatModel) {
      state.chatModel = list.includes('豆包 2.2 Turbo') ? '豆包 2.2 Turbo' : (cfg.agentModel || list[0] || '豆包 2.2 Turbo');
    }
  } catch {
    state.agentModelsSelectable = false;
    state.agentModelsReason = '暂时没读到可用模型清单，先确认画布服务已连上再点开试试。';
    if (!state.chatModel) state.chatModel = '默认模型';
  }
  if (!state.agentModels.includes(state.chatModel) && state.chatModel !== '豆包 2.2 Turbo') {
    // 本地存过的模型若不在可选列表里，也保留它并放到最前，不悄悄替用户改模型
    state.agentModels.unshift(state.chatModel);
  }
  syncModelButton();
  return state.agentModels;
}

async function loadSkills() {
  if (state.skillsLoaded) return state.skills;
  try {
    const res = await api('/api/skills');
    state.skills = Array.isArray(res.skills) ? res.skills : [];
  } catch { state.skills = []; }
  state.skillsLoaded = true;
  return state.skills;
}

async function fetchCredits(fresh = false, detail = false) {
  state.creditsLoading = true;
  updateFreePip();
  try {
    const q = `/api/native/points?${fresh ? 'fresh=1&' : ''}${detail ? 'detail=1' : ''}`;
    const r = await api(q, { timeoutMs: 28000 });
    if (r && r.ok) state.credits = r;
    return state.credits;
  } catch {
    return state.credits;
  } finally {
    state.creditsLoading = false;
    updateFreePip();
  }
}

function openPointsPopover(anchorEl, mid = '') {
  const msg = mid ? state.messages.find((m) => m.id === mid) : null;
  openPop(() => {
    const wrap = popNode();
    const head = popNode('hb-jm-pop-head');
    head.innerHTML = `<span>点数与免费次数（实时从豆包读取）</span><button type="button" class="hb-jm-link-btn" data-credit-refresh="1">${SVG.refresh} 刷新</button>`;
    const body = popNode('hb-jm-credits-body');
    body.innerHTML = `<div class="hb-jm-credit-empty">正在向豆包读取实时点数和免费次数…</div>`;
    wrap.append(head, body);

    const fill = (data, msgLocal) => {
      const b = wrap.querySelector('.hb-jm-credits-body');
      if (!b) return;
      if (!data || !data.ok) {
        b.innerHTML = `<div class="hb-jm-credit-empty">这次没读到豆包的点数数据，先确认豆包工作开着并登录了，再点右上角「刷新」。</div>`;
        return;
      }
      const freeTxt = data.freeCount != null ? String(data.freeCount) : '—';
      const credTxt = data.creditNum != null ? String(data.creditNum) : '—';
      let html = `<div class="hb-jm-credit-tiles">
        <div class="hb-jm-credit-tile"><div class="hb-jm-credit-num">${esc(freeTxt)}</div><div class="hb-jm-credit-cap">免费视频生成次数（剩）</div></div>
        <div class="hb-jm-credit-tile"><div class="hb-jm-credit-num">${esc(credTxt)}</div><div class="hb-jm-credit-cap">${esc(data.creditText || '积分')}余额</div></div>
      </div>
      <div class="hb-jm-credit-meta">套餐：${esc(data.planLabel || '未标注')}${data.enterprise ? ' · 已绑企业身份' : ''} · 内测用户：${data.betaUser ? '是' : '否'}</div>`;

      if (msgLocal) {
        html += `<div class="hb-jm-credit-hist-title">这一单的实际扣费核对</div><div class="hb-jm-credit-empty" style="margin-bottom:10px">${esc(msgLocal.costDetail || msgLocal.costSub || '这条消息本身只是对话或铺卡片，不会扣生成点数，实扣 0 积分。')}</div>`;
      }

      const hist = Array.isArray(data.history) ? data.history : [];
      html += `<div class="hb-jm-credit-hist-title">最近积分收支记录</div>`;
      if (hist.length) {
        html += `<div class="hb-jm-credit-hist-list">` + hist.slice(0, 10).map((it) => {
          const title = it.title || it.name || it.desc || it.biz_desc || '积分变动';
          const amt = it.amount != null ? it.amount : (it.credit_num != null ? it.credit_num : (it.change != null ? it.change : ''));
          const t = it.time || it.create_time || it.created_at || '';
          return `<div class="hb-jm-credit-hist-row"><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(title)}</span><span style="flex:0 0 auto">${esc(amt)} ${t ? esc(String(t).slice(5, 16)) : ''}</span></div>`;
        }).join('') + `</div>`;
      } else {
        html += `<div class="hb-jm-credit-empty">最近没有个人积分收支记录。之前出的图和出的片走的是豆包内测免费额度，没扣这里的免费次数和个人积分。</div>`;
      }
      html += `<div class="hb-jm-credit-foot">说明：豆包页面不返回每一笔任务的扣点回执，所以生成完成后我会对比生成前后两次实时余额的差值算给你看；前后都没变就是真没扣。</div>`;
      b.innerHTML = html;
    };

    const doLoad = (fresh) => {
      body.innerHTML = `<div class="hb-jm-credit-empty">正在读取最新点数…</div>`;
      fetchCredits(fresh, true).then((d) => fill(d, msg));
    };
    wrap.addEventListener('click', (e) => {
      const r = e.target.closest('[data-credit-refresh]');
      if (r) doLoad(true);
    });
    fetchCredits(true, true).then((d) => fill(d, msg));
    return wrap;
  }, anchorEl, { width: 310, align: anchorEl ? 'center' : 'right' });
}

/* ── 下拉浮层们：模型切换 / 环境模式 / 创作设置 / 批准方式 ── */
async function openModelPopover(anchorEl) {
  await loadAgentModels();
  if (state.agentModelsSelectable === false) {
    openPop(() => {
      const wrap = popNode();
      wrap.innerHTML = `<div class="hb-jm-pop-head"><span>对话模型暂不能在这里切换</span></div>
        <div style="padding:6px 14px 14px;font-size:12.5px;line-height:1.65;color:var(--md-muted)">${esc(state.agentModelsReason || '当前接入方式不支持在这里挑对话模型。')}</div>`;
      return wrap;
    }, anchorEl);
    return;
  }
  const pop = openPop(() => {
    const wrap = popNode();
    const listWrap = popNode('hb-jm-pop-list');
    const renderList = (kw = '') => {
      const q = kw.trim().toLowerCase();
      const filtered = state.agentModels.filter((m) => !q || m.toLowerCase().includes(q));
      const autos = filtered.filter((m) => /^auto$/i.test(m));
      const doubao = filtered.filter((m) => !/^auto$/i.test(m) && /豆包|doubao/i.test(m));
      const others = filtered.filter((m) => !/^auto$/i.test(m) && !/豆包|doubao/i.test(m));
      const itemHtml = (m) => {
        const title = /^auto$/i.test(m) ? 'Auto（自动挑模型）' : m;
        return `<button type="button" class="hb-jm-pop-item ${m === state.chatModel ? 'on' : ''}" data-pick-model="${esc(m)}">
        <span class="hb-jm-pop-check">${m === state.chatModel ? SVG.check : ''}</span>
        <span class="hb-jm-pop-item-txt"><div class="hb-jm-pop-item-title">${esc(title)}</div></span>
      </button>`;
      };
      let h = '';
      if (autos.length) h += autos.map(itemHtml).join('');
      if (doubao.length) h += `<div class="hb-jm-pop-group">豆包系列</div>` + doubao.map(itemHtml).join('');
      if (others.length) h += `<div class="hb-jm-pop-group">其他可用模型</div>` + others.map(itemHtml).join('');
      if (!filtered.length) h = `<div class="hb-jm-credit-empty" style="margin:6px 8px">没找到叫这个名字的模型</div>`;
      listWrap.innerHTML = h;
    };
    wrap.innerHTML = `<div class="hb-jm-pop-head"><span>切换对话模型（出图出片另在滑块里选）</span></div>
      <div style="padding:0 12px 6px"><input type="text" class="hb-jm-select" placeholder="搜模型名字…" data-model-filter="1" style="height:30px"></div>`;
    wrap.appendChild(listWrap);
    renderList('');
    wrap.addEventListener('input', (e) => {
      if (e.target && e.target.dataset.modelFilter) renderList(e.target.value);
    });
    wrap.addEventListener('click', (e) => {
      const b = e.target.closest('[data-pick-model]');
      if (!b) return;
      state.chatModel = b.dataset.pickModel;
      savePrefs();
      syncModelButton();
      closePop();
      toast('对话模型已换成 ' + state.chatModel, 'ok');
    });
    setTimeout(() => { const inp = wrap.querySelector('[data-model-filter]'); if (inp) inp.focus(); }, 40);
    return wrap;
  }, anchorEl, { width: 276, align: 'right' });
}

function openScopePopover(anchorEl) {
  openPop(() => {
    const wrap = popNode();
    const mk = (key, iconHtml, title, desc) => `<button type="button" class="hb-jm-pop-item ${state.scope === key ? 'on' : ''}" data-pick-scope="${key}">
      <span class="hb-jm-pop-item-ic">${iconHtml}</span>
      <span class="hb-jm-pop-item-txt"><div class="hb-jm-pop-item-title">${title}</div><div class="hb-jm-pop-item-desc">${desc}</div></span>
      <span class="hb-jm-pop-check">${state.scope === key ? SVG.check : ''}</span>
    </button>`;
    wrap.innerHTML = `<div class="hb-jm-pop-head"><span>让 Agent 在哪里帮你干活</span></div>
      <div class="hb-jm-pop-list" style="max-height:none">
        ${mk('local', SVG.monitor, '本地', '聊想法、写口播提示词、拆脚本，不随便动你的画布')}
        ${mk('canvas', SVG.grid, '画布', '直接读写整理画布卡片（改动前先跟你说明）')}
      </div>`;
    wrap.addEventListener('click', (e) => {
      const b = e.target.closest('[data-pick-scope]');
      if (!b) return;
      state.scope = b.dataset.pickScope;
      savePrefs();
      closePop();
      renderMessages({ keepScroll: false });
    });
    return wrap;
  }, anchorEl, { width: 306, align: 'center' });
}

function openGenSettingsPopover(anchorEl) {
  openPop(() => {
    sanitizeGenSettings();
    const wrap = popNode('hb-jm-settings');
    const imgModels = nativeModels('image');
    const vidModels = nativeModels('video');
    const curKind = state.gen.preferKind;
    const curModel = curKind === 'video' ? findNativeModel(state.gen.videoModel, 'video') : findNativeModel(state.gen.imageModel, 'image');
    const vModelForQuals = findNativeModel(state.gen.videoModel, 'video');
    const quals = modelQualities(vModelForQuals);
    const durOptions = [4, 5, 6, 8, 10, 12, 15];

    const optsHtml = (arr, cur, labelFn, valFn) => arr.map((it) => {
      const v = valFn ? valFn(it) : it;
      const l = labelFn ? labelFn(it) : it;
      return `<option value="${esc(v)}" ${String(v) === String(cur) ? 'selected' : ''}>${esc(l)}</option>`;
    }).join('');

    const render = () => {
      sanitizeGenSettings();
      const kind = state.gen.preferKind;
      const cm = kind === 'video' ? findNativeModel(state.gen.videoModel, 'video') : findNativeModel(state.gen.imageModel, 'image');
      const rs = modelRatios(cm, kind);
      const qs = modelQualities(findNativeModel(state.gen.videoModel, 'video'));
      if (!rs.includes(state.gen.ratio)) state.gen.ratio = rs.includes('9:16') ? '9:16' : rs[0];
      if (qs.length && !qs.includes(state.gen.quality)) state.gen.quality = qs[0];
      wrap.innerHTML = `
        <div class="hb-jm-set-title">创作设置（默认走豆包）</div>
        <div class="hb-jm-set-sub">只挑豆包创作页的正式模型，绝不碰即梦积分渠道；出图出片前都会给你看确认卡。</div>
        <div class="hb-jm-set-row">
          <span class="hb-jm-set-label">默认出什么</span>
          <div class="hb-jm-set-seg">
            <button type="button" class="${kind === 'image' ? 'on' : ''}" data-set-kind="image">出图片</button>
            <button type="button" class="${kind === 'video' ? 'on' : ''}" data-set-kind="video">出视频</button>
          </div>
        </div>
        <div class="hb-jm-set-row">
          <span class="hb-jm-set-label">图片模型</span>
          <select class="hb-jm-select" data-gen-field="imageModel">${optsHtml(imgModels, state.gen.imageModel, (m) => m.label, (m) => m.id)}</select>
        </div>
        <div class="hb-jm-set-row">
          <span class="hb-jm-set-label">视频模型</span>
          <select class="hb-jm-select" data-gen-field="videoModel">${optsHtml(vidModels, state.gen.videoModel, (m) => m.label, (m) => m.id)}</select>
        </div>
        <div class="hb-jm-set-row">
          <span class="hb-jm-set-label">默认画幅</span>
          <select class="hb-jm-select" data-gen-field="ratio">${optsHtml(rs, state.gen.ratio, ratioLabel)}</select>
        </div>
        <div class="hb-jm-set-row">
          <span class="hb-jm-set-label">视频清晰度</span>
          ${qs.length ? `<select class="hb-jm-select" data-gen-field="quality">${optsHtml(qs, state.gen.quality)}</select>` : `<select class="hb-jm-select" disabled><option>跟随模型默认清晰度</option></select>`}
        </div>
        <div class="hb-jm-set-row">
          <span class="hb-jm-set-label">视频时长</span>
          <select class="hb-jm-select" data-gen-field="duration">${optsHtml(durOptions, state.gen.duration, (d) => d + ' 秒')}</select>
        </div>
        <div class="hb-jm-set-row">
          <span class="hb-jm-set-label">图片张数</span>
          <select class="hb-jm-select" data-gen-field="count">${optsHtml([1, 2, 3, 4], state.gen.count, (c) => c + ' 张')}</select>
        </div>
      `;
    };
    render();

    wrap.addEventListener('click', (e) => {
      const kb = e.target.closest('[data-set-kind]');
      if (kb) {
        state.gen.preferKind = kb.dataset.setKind;
        savePrefs();
        render();
        syncGenSettingsDot();
      }
    });
    wrap.addEventListener('change', (e) => {
      const f = e.target.dataset.genField;
      if (!f) return;
      state.gen[f] = (f === 'duration' || f === 'count') ? Number(e.target.value) : e.target.value;
      savePrefs();
      syncGenSettingsDot();
      render();
    });
    return wrap;
  }, anchorEl, { width: 336, align: 'left' });
}

function openApprovalPopover(anchorEl) {
  openPop(() => {
    const wrap = popNode();
    const mk = (key, title, desc) => `<button type="button" class="hb-jm-pop-item ${state.approvalMode === key ? 'on' : ''}" data-pick-appr="${key}">
      <span class="hb-jm-pop-item-txt"><div class="hb-jm-pop-item-title">${title}</div><div class="hb-jm-pop-item-desc" style="white-space:normal">${desc}</div></span>
      <span class="hb-jm-pop-check">${state.approvalMode === key ? SVG.check : ''}</span>
    </button>`;
    wrap.innerHTML = `<div class="hb-jm-pop-head"><span>出图出片的批准方式</span></div>
      <div class="hb-jm-pop-list" style="max-height:none">
        ${mk('ask', '请求批准（推荐）', '每次生成都先弹确认卡给你核对模型、画幅、时长和预估点数，你点头才提交，绝不乱扣。')}
        ${mk('auto', '说“画/生成”时直接提交', '你说“帮我画一张”这类明确指令时不弹确认卡直接出（拆脚本和闲聊永远不自动出图）。')}
      </div>`;
    wrap.addEventListener('click', (e) => {
      const b = e.target.closest('[data-pick-appr]');
      if (!b) return;
      state.approvalMode = b.dataset.pickAppr;
      syncApprovalButton();
      closePop();
      toast(state.approvalMode === 'ask' ? '已设为「请求批准」：每次生成都会先问你' : '已允许明确生成指令直接提交：仍会先看清扣费规则', 'warn');
    });
    return wrap;
  }, anchorEl, { width: 318, align: 'left' });
}

/* ── ＋ 菜单、@ 引用（主体+画布卡片）、/ 技能 ── */
function openPlusMenu(anchorEl) {
  openPop(() => {
    const wrap = popNode();
    const items = [
      { act: 'selNodes', ic: 'link', title: '引用当前选中的卡片', desc: '把你在画布上选中的卡片挂为参考' },
      { act: 'pickCanvas', ic: 'grid', title: '从画布挑选素材（@）', desc: '从画布所有卡片里挑图片、视频或文案' },
      { act: 'subjects', ic: 'user', title: '引用角色主体', desc: '引用晓艳、德穆艳等形象主体（去左侧主体库管理）' },
      { act: 'upload', ic: 'upload', title: '上传图片或视频当参考', desc: '传到本机素材库直接挂为参考，不在画布铺卡' },
      { act: 'skills', ic: 'sparkles', title: '用提示词技能（/）', desc: '套用分镜规划、图生视频、换人换物等写法规范' },
      { act: 'polishInput', ic: 'wand', title: '润色输入框里的提示词', desc: '用当前选的对话模型把这段话写得更适合出图出片' },
    ];
    wrap.innerHTML = `<div class="hb-jm-pop-list">${items.map((it) => `<button type="button" class="hb-jm-pop-item" data-plus-act="${it.act}">
      <span class="hb-jm-pop-item-ic">${icon(it.ic, 15)}</span>
      <span class="hb-jm-pop-item-txt"><div class="hb-jm-pop-item-title">${it.title}</div><div class="hb-jm-pop-item-desc">${it.desc}</div></span>
    </button>`).join('')}</div>`;
    wrap.addEventListener('click', (e) => {
      const b = e.target.closest('[data-plus-act]');
      if (!b) return;
      const act = b.dataset.plusAct;
      const anchor = popAnchor || anchorEl;
      closePop();
      if (act === 'selNodes') {
        const nodes = (S.selectedNodes || []).map((n) => (typeof n === 'string' ? (S.doc?.nodes || []).find((x) => x.id === n) : n)).filter(Boolean);
        if (!nodes.length) { toast('先在画布上点选几张卡片，再点「引用当前选中的卡片」', 'warn'); return; }
        let added = 0;
        nodes.forEach((n) => { if (addNodeRef(n)) added++; });
        renderRefBar();
        toast(added ? `已把 ${added} 张选中的卡片挂到输入框` : '这几张卡片刚才已经挂上了', 'ok');
      } else if (act === 'pickCanvas') {
        openMentionPicker(anchor || $('#agentInput'), 'nodes');
      } else if (act === 'subjects') {
        openSubjectPicker(anchor || $('#agentInput'));
      } else if (act === 'upload') {
        triggerRefUpload();
      } else if (act === 'skills') {
        openSkillPicker(anchor || $('#agentInput'), '');
      } else if (act === 'polishInput') {
        polishTextarea();
      }
    });
    return wrap;
  }, anchorEl, { width: 318, align: 'left' });
}

function openMentionPicker(anchorEl, tab = 'auto', opts = {}) {
  const subjects = Array.isArray(S.subjects) ? S.subjects : [];
  let curTab = tab === 'auto' ? (subjects.length ? 'subjects' : 'nodes') : tab;
  const pickedNodeIds = new Set();

  openPop(() => {
    const wrap = popNode('hb-jm-pick-pop');
    const render = () => {
      const tabsHtml = `<div class="hb-jm-pick-tabs">
        <button type="button" class="${curTab === 'nodes' ? 'on' : ''}" data-pick-tab="nodes">画布卡片</button>
        <button type="button" class="${curTab === 'subjects' ? 'on' : ''}" data-pick-tab="subjects">角色主体${subjects.length ? '（' + subjects.length + '）' : ''}</button>
      </div>`;
      let bodyHtml = '';
      if (curTab === 'subjects') {
        if (!subjects.length) {
          bodyHtml = `<div style="padding:6px 12px 12px">
            <div class="hb-jm-credit-empty">主体库还是空的。把晓艳三视图、德穆艳定妆照建进角色主体库后，这里就能一键引用，出图出片自动锁住长相和服饰。</div>
            <div class="hb-jm-row-actions" style="padding:8px 2px 0"><button type="button" class="hb-jm-btn sm primary" data-open-subj-modal="1">去建角色主体</button></div>
          </div>`;
        } else {
          bodyHtml = `<div class="hb-jm-pick-list">` + subjects.map((s) => {
            const aid = Array.isArray(s.assetIds) ? s.assetIds[0] : '';
            const img = aid ? `<img src="${esc(mediaUrl(aid))}" alt="">` : icon('user', 16);
            return `<button type="button" class="hb-jm-pick-row" data-pick-subj="${esc(s.id)}">
              <span class="hb-jm-pick-thumb">${img}</span>
              <span class="hb-jm-pop-item-txt"><div class="hb-jm-pop-item-title">${esc(s.name || '主体')}</div><div class="hb-jm-pop-item-desc">${(s.assetIds || []).length} 张形象参考${s.audioId ? ' · 含音色' : ''}</div></span>
            </button>`;
          }).join('') + `</div>`;
        }
      } else {
        const nodes = (S.doc?.nodes || []).slice().sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
        if (!nodes.length) {
          bodyHtml = `<div class="hb-jm-pick-list"><div class="hb-jm-credit-empty">画布上还是空的，先在画布铺几张卡片再来引用。</div></div>`;
        } else {
          bodyHtml = `<div class="hb-jm-pick-list">` + nodes.slice(0, 40).map((n) => {
            const a = (Array.isArray(n.assets) && n.assets[0]) || null;
            let thumb = icon(n.kind === 'video' ? 'video' : (n.kind === 'text' ? 'text' : 'image'), 16);
            if (a && a.kind !== 'audio') thumb = `<img src="${esc(mediaUrl(a.coverId || a.id))}" alt="">`;
            const on = pickedNodeIds.has(n.id);
            const kindText = n.kind === 'video' ? '视频卡' : (n.kind === 'text' ? '文案卡' : '图片卡');
            return `<button type="button" class="hb-jm-pick-row" data-pick-node="${esc(n.id)}">
              <span class="hb-jm-pick-thumb">${thumb}</span>
              <span class="hb-jm-pop-item-txt"><div class="hb-jm-pop-item-title">${esc(n.title || '未命名卡片')}</div><div class="hb-jm-pop-item-desc">${kindText}${(n.assets || []).length ? ' · ' + n.assets.length + ' 个素材' : ''}</div></span>
              <span class="hb-jm-pop-check">${on ? SVG.check : ''}</span>
            </button>`;
          }).join('') + `</div>`;
        }
      }
      wrap.innerHTML = tabsHtml + bodyHtml + `<div class="hb-jm-pop-head" style="border-top:1px solid var(--ag-border-soft)"><span>选中后会连同参考素材一起带给豆包</span><button type="button" class="hb-jm-btn sm primary" data-pick-done="1" style="display:none">完成引用</button></div>`;
      const doneBtn = wrap.querySelector('[data-pick-done]');
      if (curTab === 'nodes' && pickedNodeIds.size > 0) {
        doneBtn.style.display = '';
        doneBtn.textContent = `引用选中的 ${pickedNodeIds.size} 张`;
      }
    };
    render();

    const commitNodesAndClose = () => {
      if (opts.forApproveMsg && opts.forApproveMsg.ap) {
        const apTarget = opts.forApproveMsg.ap;
        const setA = new Set(apTarget.refAssetIds || []);
        const setS = new Set(apTarget.subjectIds || []);
        let nCount = 0;
        pickedNodeIds.forEach((id) => {
          const n = (S.doc?.nodes || []).find((x) => x.id === id);
          if (!n) return;
          nCount++;
          (n.assets || []).forEach((a) => { if (a && a.id && a.kind !== 'audio') setA.add(a.id); });
          (n.subjectIds || []).forEach((sid) => setS.add(sid));
        });
        apTarget.refAssetIds = Array.from(setA);
        apTarget.subjectIds = Array.from(setS);
        closePop();
        refreshApproveCardDom(opts.forApproveMsg.id);
        scheduleApprovePreview(opts.forApproveMsg);
        toast(nCount ? `已给这张卡加好 ${nCount} 张卡片的参考素材` : '这张卡已带上这些参考', 'ok');
        return;
      }
      let added = 0;
      const titles = [];
      pickedNodeIds.forEach((id) => {
        const n = (S.doc?.nodes || []).find((x) => x.id === id);
        if (n) {
          addNodeRef(n);
          added++;
          titles.push(n.title || '画布卡片');
        }
      });
      renderRefBar();
      const input = $('#agentInput');
      if (input) {
        const toMention = Array.from(pickedNodeIds)
          .map((id) => (S.doc?.nodes || []).find((x) => x.id === id))
          .filter(Boolean)
          .map((n) => '@' + (n.title || '卡片'))
          .filter((tag) => !input.value.includes(tag));
        if (toMention.length) {
          input.value = (input.value.trim() ? input.value.replace(/\s+$/, '') + ' ' : '') + toMention.join(' ') + ' ';
        }
        input.focus();
        syncFakePlaceholder();
      }
      closePop();
      toast(added ? `已挂上 ${added} 张参考卡片` : '这些卡片已经在参考栏里了', 'ok');
    };

    wrap.addEventListener('click', (e) => {
      const tabBtn = e.target.closest('[data-pick-tab]');
      if (tabBtn) { curTab = tabBtn.dataset.pickTab; render(); return; }
      const subBtn = e.target.closest('[data-pick-subj]');
      if (subBtn) {
        const sid = subBtn.dataset.pickSubj;
        const s = subjects.find((x) => x.id === sid);
        if (s && !state.refs.some((r) => r.kind === 'subject' && r.id === sid)) {
          const aid = Array.isArray(s.assetIds) ? s.assetIds[0] : '';
          state.refs.push({ kind: 'subject', id: sid, title: s.name || '主体', assetIds: aid ? [aid] : [], subjectIds: [sid], thumb: aid ? mediaUrl(aid) : '' });
          renderRefBar();
        }
        closePop();
        $('#agentInput')?.focus();
        return;
      }
      const nodeBtn = e.target.closest('[data-pick-node]');
      if (nodeBtn) {
        const id = nodeBtn.dataset.pickNode;
        if (pickedNodeIds.has(id)) pickedNodeIds.delete(id);
        else pickedNodeIds.add(id);
        render();
        return;
      }
      if (e.target.closest('[data-pick-done]')) { commitNodesAndClose(); return; }
      if (e.target.closest('[data-open-subj-modal]')) {
        closePop();
        if (M.tools?.openSubjectModal) M.tools.openSubjectModal();
        else if (actions.openSubjectModal) actions.openSubjectModal();
        else toast('点左侧边栏的小人图标就能管理角色主体', 'ok');
      }
    });
    return wrap;
  }, anchorEl, { width: 352, align: 'left' });
}

function openSubjectPicker(anchorEl) {
  openMentionPicker(anchorEl, 'subjects');
}

async function openSkillPicker(anchorEl, removeRange = null) {
  await loadSkills();
  openPop(() => {
    const wrap = popNode();
    const list = state.skills.length ? state.skills : [
      { id: 'storyboard', name: '分镜规划', icon: '🎬', hint: '把需求拆成 3~6 个连续镜头' },
      { id: 'image', name: '图片提示词', icon: '🖼', hint: '按 Seedream 口径写可直接出图的正文' },
      { id: 'i2v', name: '图生视频', icon: '🎞', hint: '只写动作、运镜、节奏与光线变化' },
    ];
    wrap.innerHTML = `<div class="hb-jm-pop-head"><span>选一个提示词技能（会带着它写提示词）</span></div>
      <div class="hb-jm-pop-list">${list.map((sk) => `<button type="button" class="hb-jm-pop-item" data-pick-skill="${esc(sk.id)}">
        <span class="hb-jm-pop-item-ic">${esc(sk.icon || '✦')}</span>
        <span class="hb-jm-pop-item-txt"><div class="hb-jm-pop-item-title">${esc(sk.name)}</div><div class="hb-jm-pop-item-desc">${esc(sk.hint || '')}</div></span>
      </button>`).join('')}</div>`;
    wrap.addEventListener('click', (e) => {
      const b = e.target.closest('[data-pick-skill]');
      if (!b) return;
      const sk = list.find((x) => String(x.id) === b.dataset.pickSkill);
      if (sk) {
        state.activeSkill = { id: sk.id, name: sk.name, icon: sk.icon || '' };
        const input = $('#agentInput');
        if (input && removeRange && removeRange.end <= input.value.length) {
          input.value = input.value.slice(0, removeRange.start) + input.value.slice(removeRange.end);
        }
        renderRefBar();
        syncFakePlaceholder();
      }
      closePop();
      input && input.focus();
      toast('已挂上技能：' + (sk ? sk.name : ''), 'ok');
    });
    return wrap;
  }, anchorEl, { width: 306, align: 'left' });
}

function triggerRefUpload() {
  const inp = document.createElement('input');
  inp.type = 'file';
  inp.accept = 'image/*,video/*';
  inp.multiple = true;
  inp.style.display = 'none';
  document.body.appendChild(inp);
  inp.addEventListener('change', async () => {
    const files = Array.from(inp.files || []);
    inp.remove();
    if (!files.length) return;
    toast(`正在上传 ${files.length} 个参考素材…`, 'ok');
    try {
      const assets = await actions.uploadFiles(files, { createNodes: false });
      const list = Array.isArray(assets) ? assets : [];
      let added = 0;
      list.forEach((a) => {
        const assetObj = a && a.asset ? a.asset : a;
        const id = assetObj && assetObj.id ? assetObj.id : (typeof a === 'string' ? a : '');
        if (!id) return;
        if (state.refs.some((r) => r.kind === 'asset' && r.id === id)) return;
        state.refs.push({
          kind: 'asset',
          id,
          title: files[0] && list.length === 1 ? files[0].name.replace(/\.[^.]+$/, '') : ('参考素材 ' + (state.refs.length + 1)),
          mediaKind: assetObj.kind || 'image',
          assetIds: [id],
          subjectIds: [],
          thumb: assetObj.kind === 'audio' || assetObj.kind === 'video' ? '' : mediaUrl(id),
        });
        added++;
      });
      renderRefBar();
      toast(added ? `已上传并挂好 ${added} 份参考素材` : '上传完了，但参考栏没挂上，请再试一次', added ? 'ok' : 'warn');
    } catch (err) {
      toast('上传没成功：' + cleanUiText(err?.message || '文件没传上去'), 'bad');
    }
  });
  setTimeout(() => inp.click(), 30);
}

function prefill(text, opts = {}) {
  state.scope = opts.scope || state.scope;
  ensureShell();
  if (state.refs !== undefined && opts.clearRefs) {
    state.refs = [];
    renderRefBar();
  }
  const input = $('#agentInput');
  if (input && typeof text === 'string') {
    input.value = text;
    syncFakePlaceholder();
    input.focus();
    try { input.setSelectionRange(text.length, text.length); } catch {}
  }
}

/* ── 提示词润色（用当前对话模型，纯文本返回） ── */
async function polishPromptText(rawText, kind) {
  const skillId = state.activeSkill?.id || (kind === 'video' ? 'i2v' : (state.scope === 'canvas' ? 'storyboard' : 'image'));
  const res = await api('/api/agent/rewrite', {
    method: 'POST',
    timeoutMs: 150000,
    body: {
      prompt: String(rawText || '').slice(0, 4000),
      kind: kind === 'video' ? 'video' : 'image',
      skill: skillId,
      canvasId: S.doc?.id || '',
      chatModel: state.chatModel || '',
      model: state.chatModel || '',
      note: state.gen.ratio ? `画幅偏好 ${state.gen.ratio}（只优化画面正文，别把比例写进正文）` : '',
    },
  });
  return String(res.prompt || res.text || res.rewritten || res.result || '').trim();
}

async function polishTextarea() {
  const input = $('#agentInput');
  if (!input) return;
  const txt = input.value.trim();
  if (!txt) { toast('先在输入框写一句想润色的内容', 'warn'); input.focus(); return; }
  if (state.busy) { toast('上一条还在回，等它说完再润色', 'warn'); return; }
  state.busy = true;
  state.busyLabel = (state.chatModel || '豆包') + ' 正在帮你改提示词…';
  renderMessages({ keepScroll: false });
  try {
    const out = await polishPromptText(txt, state.gen.preferKind);
    if (out) {
      input.value = out;
      syncFakePlaceholder();
      toast('提示词润色好了，可以直接发送或生成', 'ok');
    } else {
      toast('模型这次没写出新提示词，原内容给你留着了', 'warn');
    }
  } catch (err) {
    toast('润色没成：' + cleanUiText(err?.message || '稍后再试'), 'bad');
  } finally {
    state.busy = false;
    renderMessages();
  }
}

/* ── 生成确认卡：预检（零扣费）→ 用户点确认 → 提交豆包 → 轮询 → 实扣差值核对 ── */
function makeApprovalMsg(promptText, preset = {}) {
  sanitizeGenSettings();
  const kind = preset.kind === 'video' ? 'video' : (preset.kind === 'image' ? 'image' : state.gen.preferKind);
  const model = sanitizeModelForKind(preset.model || (kind === 'video' ? state.gen.videoModel : state.gen.imageModel), kind);
  const cm = findNativeModel(model, kind);
  const ratios = modelRatios(cm, kind);
  let ratio = String(preset.ratio || state.gen.ratio || '9:16');
  if (!ratios.includes(ratio)) ratio = ratios.includes('9:16') ? '9:16' : (ratios[0] || '9:16');
  const qs = modelQualities(cm);
  let quality = String(preset.quality || state.gen.quality || (qs[0] || ''));
  if (qs.length && !qs.includes(quality)) quality = qs[0];

  const refAssetIds = new Set(Array.isArray(preset.refAssetIds) ? preset.refAssetIds.filter(Boolean) : []);
  const subjectIds = new Set(Array.isArray(preset.subjectIds) ? preset.subjectIds.filter(Boolean) : []);
  const fromRefs = Array.isArray(preset.refs) ? preset.refs : state.refs;
  fromRefs.forEach((r) => {
    (r.assetIds || []).forEach((id) => refAssetIds.add(id));
    (r.subjectIds || []).forEach((id) => subjectIds.add(id));
  });

  const ap = {
    kind,
    model,
    ratio,
    quality,
    duration: Number(preset.duration || state.gen.duration || 4),
    count: Math.min(4, Math.max(1, Number(preset.count || state.gen.count || 1))),
    prompt: String(promptText || '').trim(),
    refAssetIds: Array.from(refAssetIds),
    subjectIds: Array.from(subjectIds),
    status: 'pending',
    progress: 0,
    progressText: '',
    taskIds: [],
    nodeId: '',
    resultAssets: [],
    preview: null,
    polishing: false,
    polishErr: '',
    startedAt: 0,
    beforeSnap: null,
  };
  const msg = {
    id: uid('apmsg'),
    role: 'ai',
    ap,
    showStep: false,
    costText: '本次消耗 0 积分',
  };
  return msg;
}

function scheduleApprovePreview(msg) {
  const ap = msg.ap;
  if (!ap || ap.status !== 'pending') return;
  clearTimeout(ap._pvTimer);
  ap._pvTimer = setTimeout(async () => {
    if (!ap.prompt.trim() || !String(ap.model).startsWith('seed')) return;
    try {
      const res = await api('/api/generate', {
        method: 'POST',
        timeoutMs: 30000,
        body: buildGenerateBody(ap, false),
      });
      if (ap.status === 'pending' && res && res.preview) {
        ap.preview = res.preview;
        const box = findMsgContainer(msg.id)?.querySelector('.hb-jm-approve .hb-jm-ap-est');
        if (box && ap.status === 'pending') {
          const c = state.credits;
          let html = esc(res.preview.costText || '按豆包规则计次');
          if (c && (c.freeCount != null || c.creditNum != null)) {
            html += `<div style="margin-top:2px;color:var(--ag-text-3);font-size:11px">当前实时余额：免费视频剩 ${c.freeCount != null ? c.freeCount + ' 次' : '未知'} · 个人积分 ${c.creditNum != null ? c.creditNum : '未知'}</div>`;
          }
          const vw = (res.preview.warnings || []).filter((w) => !String(w).includes('没有清晰度选项'));
          if (vw.length) html += `<div class="hb-jm-ap-est-warn">${esc(vw[0])}</div>`;
          html += `<div style="margin-top:2px;color:var(--ag-text-3);font-size:10.5px">上方是预估规则，真实扣了多少会在出完这单后按豆包前后余额差算给你看。</div>`;
          box.innerHTML = html;
        }
      }
    } catch {}
  }, 380);
}

function buildGenerateBody(ap, confirmed) {
  const safeModel = String(ap.model || '').startsWith('jimeng-cli:') ? (ap.kind === 'video' ? 'seedance_2.6' : 'seedream_5.5') : ap.model;
  return {
    canvasId: S.doc?.id || state.canvasId || '',
    nodeId: '', // 交给服务端在画布右侧空白处新建承接卡，不覆盖用户已有卡片
    kind: ap.kind,
    prompt: String(ap.prompt || '').trim(),
    model: safeModel,
    ratio: ap.ratio || '9:16',
    quality: ap.quality || '',
    duration: Number(ap.duration) || 4,
    count: ap.kind === 'image' ? (Number(ap.count) || 1) : 1,
    transparent: false,
    refAssetIds: Array.isArray(ap.refAssetIds) ? ap.refAssetIds.slice() : [],
    subjectIds: Array.isArray(ap.subjectIds) ? ap.subjectIds.slice() : [],
    engine: 'native',
    params: {
      model: safeModel,
      ratio: ap.ratio || '9:16',
      quality: ap.quality || '',
      duration: Number(ap.duration) || 4,
      count: ap.kind === 'image' ? (Number(ap.count) || 1) : 1,
      transparent: false,
    },
    confirmed: Boolean(confirmed),
  };
}

function pushApprovalCard(promptText, preset = {}) {
  if (promptText && typeof promptText === 'object' && !Array.isArray(promptText)) {
    const spec = promptText;
    preset = { ...(spec.params || {}), ...spec, ...(preset || {}) };
    promptText = spec.prompt || spec.text || '';
  }
  promptText = String(promptText || '').trim();
  const msg = makeApprovalMsg(promptText, preset);
  appendMessage(msg);
  fetchCredits(false).then(() => { if (msg.ap && msg.ap.status === 'pending') refreshApproveCardDom(msg.id); });
  scheduleApprovePreview(msg);
  // 即梦原版的「直接生成」模式下，明确的出图/出片指令用户已选自动提交才直接跑；默认一律先弹卡等确认
  if (state.approvalMode === 'auto' && preset.fromDirectCmd && !preset.noAuto) {
    setTimeout(() => submitApproval(msg.id), 250);
  }
  return msg;
}

function refreshApproveCardDom(msgId) {
  const msg = state.messages.find((m) => m.id === msgId);
  if (!msg || !msg.ap) return;
  const target = findMsgContainer(msgId);
  if (!target) { renderMessages({ keepScroll: true }); return; }
  const showCost = !msg.ap || msg.ap.status === 'done' || msg.ap.status === 'error';
  const existCost = target.querySelector('.hb-jm-cost-row');
  if (!showCost && existCost) existCost.remove();
  if (showCost && !existCost) {
    target.insertAdjacentHTML('beforeend', costTicketHtml(msg));
  }
  const target2 = findMsgContainer(msgId) || target;
  target2.querySelectorAll('.hb-jm-approve').forEach((c) => c.remove());
  const costBtn = target2.querySelector('.hb-jm-cost-row');
  const wrapFrag = document.createElement('div');
  wrapFrag.innerHTML = approveCardHtml(msg);
  const freshCard = wrapFrag.firstElementChild;
  if (freshCard) {
    if (costBtn && costBtn.parentNode === target2) target2.insertBefore(freshCard, costBtn);
    else target2.appendChild(freshCard);
  } else {
    renderMessages({ keepScroll: true });
  }
}

function findMsgContainer(msgId) {
  const box = $('#agentMsgs');
  if (!box) return null;
  const markers = box.querySelectorAll('[data-mid]');
  for (const el of markers) {
    if (el.dataset.mid === msgId) return el.closest('.hb-jm-msg');
  }
  return null;
}

function patchRunningApproveDom(msg) {
  const ap = msg.ap;
  const root = document.querySelector(`.hb-jm-approve.is-running`);
  if (!root || !findMsgContainer(msg.id)) { renderMessages({ keepScroll: true }); return; }
  const fill = root.querySelector('.hb-jm-ap-bar-fill');
  const pct = Math.max(4, Math.min(100, Math.round(Number(ap.progress) || 6)));
  if (fill) fill.style.width = pct + '%';
  const txt = root.querySelector('.hb-jm-ap-prog-text');
  if (txt && ap.progressText) txt.textContent = cleanUiText(ap.progressText).slice(0, 60);
  const secEl = root.querySelector('.hb-jm-ap-sec');
  if (secEl && ap.startedAt) secEl.textContent = Math.max(0, Math.round((Date.now() - ap.startedAt) / 1000)) + ' 秒';
}

async function submitApproval(msgId) {
  const msg = state.messages.find((m) => m.id === msgId);
  if (!msg || !msg.ap) return;
  const ap = msg.ap;
  if (ap.status === 'submitting' || ap.status === 'running') return;
  if (!ap.prompt.trim()) { toast('提示词还是空的，先写一句想生成什么', 'warn'); return; }
  if (String(ap.model || '').startsWith('jimeng-cli:')) {
    ap.model = sanitizeModelForKind(ap.model, ap.kind);
  }

  ap.polishErr = '';
  ap.status = 'submitting';
  ap.progress = 3;
  ap.progressText = '正在提交给豆包…';
  refreshApproveCardDom(msg.id);
  saveLocalMessages();

  try {
    // 1) 抓提交前实时快照（用来出完算真实差值）
    ap.beforeSnap = await api('/api/native/points?fresh=1', { timeoutMs: 22000 }).catch(() => null);

    // 2) 正式提交豆包原生任务（模型必为 seedream_* / seedance_*，engine=native）
    const res = await api('/api/generate', {
      method: 'POST',
      timeoutMs: 90000,
      body: buildGenerateBody(ap, true),
    });
    if (!res || res.ok === false || (!res.task && !(res.tasks && res.tasks.length))) {
      throw new Error(res?.error || res?.message || '豆包没收下这单，稍后再试');
    }
    const allTasks = (Array.isArray(res.tasks) && res.tasks.length ? res.tasks : [res.task]).filter(Boolean);
    ap.taskIds = allTasks.map((t) => t.id).filter(Boolean);
    ap.nodeId = res.nodeId || (allTasks[0] && allTasks[0].nodeId) || '';
    ap.status = 'running';
    ap.startedAt = Date.now();
    ap.progressText = '豆包已开始生成…';

    // 画布本地立即同步出新承接卡片，并交给画布任务系统统一跟踪
    try { actions.trackTasks(allTasks); } catch {}
    try { await actions.syncDocFromServer({ keepView: true }); } catch {}

    refreshApproveCardDom(msg.id);
    saveLocalMessages();
    pollApprovalTasks(msg.id);
  } catch (err) {
    ap.status = 'error';
    ap.errorText = cleanUiText(err?.message || '提交没成功，等会儿再试');
    ap.costText = '本次消耗 0 积分（没提交成功）';
    refreshApproveCardDom(msg.id);
    saveLocalMessages();
  }
}

async function pollApprovalTasks(msgId) {
  const msg = state.messages.find((m) => m.id === msgId);
  if (!msg || !msg.ap) return;
  const ap = msg.ap;
  const ids = (ap.taskIds || []).filter(Boolean);
  if (!ids.length) {
    ap.status = 'error';
    ap.errorText = '任务编号丢了，去画布上看一下卡片状态。';
    refreshApproveCardDom(msg.id);
    return;
  }
  const startedAt = ap.startedAt || Date.now();
  ap.startedAt = startedAt;
  const tick = async () => {
    const curMsg = state.messages.find((m) => m.id === msgId);
    if (!curMsg || !curMsg.ap || curMsg.ap.status !== 'running') return;
    let results = [];
    try {
      results = await Promise.all(ids.map((id) => api('/api/tasks/' + encodeURIComponent(id), { timeoutMs: 15000 }).then((r) => (r && r.task) ? r.task : r).catch(() => null)));
    } catch { results = []; }
    const valid = results.filter(Boolean);
    if (valid.length) {
      const avg = valid.reduce((sum, t) => sum + (Number(t.progress) || 0), 0) / valid.length;
      ap.progress = avg || ap.progress;
      const msgLine = valid.find((t) => t.progressText || t.message);
      ap.progressText = cleanUiText((msgLine && (msgLine.progressText || msgLine.message)) || '') || (ap.progress > 5 ? '豆包正在出' + (ap.kind === 'video' ? '片' : '图') + '…' : '豆包排队中…');
      patchRunningApproveDom(curMsg);
    } else if (Date.now() - startedAt < 20000) {
      ap.progressText = '正在连接豆包任务进度…';
      patchRunningApproveDom(curMsg);
    }

    const allDone = valid.length === ids.length && valid.every((t) => TERMINAL_TASK_STATUS.has(t.status));
    const timedOut = Date.now() - startedAt > 25 * 60 * 1000;
    if (!allDone && !timedOut) {
      setTimeout(tick, 2000);
      return;
    }

    // 结束收尾：同步画布，取卡片真实素材与豆包前后点数差值
    try { await actions.syncDocFromServer({ keepView: true }); } catch {}
    const assetsById = new Map();
    valid.forEach((t) => {
      (t.assets || []).forEach((a) => { if (a && a.id) assetsById.set(a.id, a); });
    });
    try {
      const dres = await api('/api/canvases/' + encodeURIComponent(curMsg.ap.canvasId || S.doc?.id || ''), { timeoutMs: 15000 });
      const nodes = dres?.canvas?.nodes || dres?.nodes || [];
      const node = nodes.find((n) => n.id === curMsg.ap.nodeId);
      if (node && Array.isArray(node.assets) && node.assets.length) {
        curMsg.ap.resultAssets = node.assets.filter((a) => a && a.kind !== 'audio');
      }
    } catch {}
    if (!curMsg.ap.resultAssets.length && assetsById.size) {
      curMsg.ap.resultAssets = Array.from(assetsById.values());
    }

    const statuses = valid.map((t) => t.status);
    if (timedOut && !statuses.every((s) => TERMINAL_TASK_STATUS.has(s))) {
      curMsg.ap.status = 'error';
      curMsg.ap.errorText = '等了好久还没出完，画布上的卡片可能还在跑，先去画布看看进度吧。';
      curMsg.costText = '本次消耗待核对';
      curMsg.costSub = '这单还没完全结束，出完后可以点下方「本次消耗」手动核对实时余额。';
    } else if (statuses.includes('done') || curMsg.ap.resultAssets.length) {
      curMsg.ap.status = 'done';
      curMsg.showStep = true;
      curMsg.stepDetail = `使用模型：${findNativeModel(curMsg.ap.model, curMsg.ap.kind)?.label || curMsg.ap.model}；画幅 ${curMsg.ap.ratio}；用时约 ${Math.round((Date.now() - startedAt) / 1000)} 秒；已同步到画布卡片并挂为当前成品。`;
    } else if (statuses.every((s) => s === 'cancelled')) {
      curMsg.ap.status = 'cancelled';
      curMsg.costText = '本次消耗 0 积分（已取消）';
    } else {
      curMsg.ap.status = 'error';
      const errTask = valid.find((t) => t.status === 'error' || t.error) || valid[0];
      curMsg.ap.errorText = cleanUiText((errTask && (errTask.error || errTask.message)) || '豆包这次没出成功，换个提示词再试');
    }

    if (curMsg.ap.status !== 'cancelled') {
      const after = await fetchCredits(true).catch(() => null);
      const before = curMsg.ap.beforeSnap;
      const bFree = before && before.freeCount != null ? Number(before.freeCount) : null;
      const aFree = after && after.freeCount != null ? Number(after.freeCount) : null;
      const bCred = before && before.creditNum != null ? Number(before.creditNum) : null;
      const aCred = after && after.creditNum != null ? Number(after.creditNum) : null;

      if (bFree != null && aFree != null && bCred != null && aCred != null) {
        const dFree = bFree - aFree;
        const dCred = bCred - aCred;
        if (dCred > 0 || dFree > 0) {
          curMsg.costText = `本次消耗 ${dCred > 0 ? dCred : 0} 积分`;
          const parts = [];
          if (dFree > 0) parts.push(`扣了 ${dFree} 次免费视频次数（剩 ${aFree} 次）`);
          if (dCred > 0) parts.push(`扣了 ${dCred} 积分（剩 ${aCred}）`);
          curMsg.costSub = `按豆包实时余额前后差算出的实扣：${parts.join('；')}`;
          curMsg.costDetail = curMsg.costSub;
        } else {
          curMsg.costText = '本次消耗 0 积分';
          curMsg.costSub = `实扣核对：免费视频次数没变（仍剩 ${aFree} 次），个人积分没变（仍是 ${aCred}）。这单走的是豆包内测免费额度，点左侧数字可看明细。`;
          curMsg.costDetail = curMsg.costSub;
        }
      } else {
        curMsg.costText = '本次消耗以豆包记录为准';
        curMsg.costSub = '这次没拿到完整的豆包前后余额快照，点上面这行可以直接查当前剩余免费次数和积分。';
        curMsg.costDetail = curMsg.costSub;
      }
    }

    saveLocalMessages();
    renderMessages({ keepScroll: true });
  };
  tick();
}

/* ── 发消息主入口：三种意图按语义智能路由，全走用户选的豆包模型 ── */
function looksLikeDirectGen(text) {
  if (/^(帮我|麻烦)?(直接)?(画|生成|做|出|来)(一张|一个|张|幅|条|段|一[张条个])/.test(text)) return true;
  if (/(画一张|生成一张|生成一个图|出一张图|生成一张图|出张图|做张海报|生成海报|画张海报|生成.*封面图|出一条.*视频|生成.*视频|出一段.*视频|生成.*短片|用\s*Seedream\s*画|用\s*Seedance\s*生成)/i.test(text)) return true;
  return false;
}

function looksLikeStoryboard(text) {
  if (state.activeSkill && state.activeSkill.id === 'storyboard') return true;
  return /(拆.{0,5}分镜|分镜.{0,4}(规划|脚本|方案|拆解)|故事板|帮我拆|拆成.{0,4}镜|出.{0,4}分镜|分镜.{0,3}帮我|镜头脚本|分镜规划)/.test(text);
}

function looksLikePromptWrite(text) {
  if (state.activeSkill && ['image', 'i2v', 'product', 'replace', 'subject'].includes(state.activeSkill.id)) return true;
  if (/提示词/.test(text) && /(写|出几条|来几条|优化|改写|润色|帮我写|给我)/.test(text)) return true;
  return false;
}

function looksLikePureChat(text) {
  const t = text.trim();
  if (t.length <= 90 && /(为什么|是什么|怎么|吗[?？]?$|[?？]$|你好|在吗|^hi\b|^hello\b|介绍一下|讲讲|区别)/i.test(t)) return true;
  return false;
}

function guessKindFromText(text) {
  if (/(视频|出片|成片|运镜|动态镜头|动起来|短片|Seedance)/i.test(text)) return 'video';
  return state.gen.preferKind;
}

async function sendCurrent(overrideText) {
  const input = $('#agentInput');
  const text = String(overrideText !== undefined ? overrideText : (input ? input.value : '')).trim();
  if (!text && !state.refs.length) return;
  if (state.busy) { toast('上一条还在处理，等它回完再发', 'warn'); return; }
  if (!S.doc) { toast('画布还没加载好，等一秒再发', 'warn'); return; }

  // 收集附带的素材和参考（输入文本里 @卡片名 也顺带识别出来）
  const refsSnapshot = state.refs.map((r) => ({ ...r }));
  const extraRefIds = new Set();
  const subjectIds = new Set();
  refsSnapshot.forEach((r) => {
    (r.assetIds || []).forEach((id) => extraRefIds.add(id));
    (r.subjectIds || []).forEach((id) => subjectIds.add(id));
  });
  (S.doc.nodes || []).forEach((n) => {
    if (n.title && text.includes('@' + n.title)) {
      (n.assets || []).forEach((a) => { if (a.kind !== 'audio' && a.id) extraRefIds.add(a.id); });
    }
  });

  const sentRefs = refsSnapshot.map((r) => ({ kind: r.kind, id: r.id, title: r.title, thumb: r.thumb, mediaKind: r.mediaKind }));
  appendMessage({ role: 'user', text: text || '参考这些素材帮我处理', refsShow: sentRefs });
  if (input && overrideText === undefined) { input.value = ''; syncFakePlaceholder(); }
  const skillSnap = state.activeSkill;
  state.refs = [];
  state.activeSkill = null;
  renderRefBar();

  await loadAgentModels();

  // 1) 明确的出图出片指令：走确认卡（或在 auto 批准模式下直接提交）
  if (looksLikeDirectGen(text)) {
    const kind = guessKindFromText(text);
    const preset = {
      kind,
      refs: refsSnapshot,
      refAssetIds: Array.from(extraRefIds),
      subjectIds: Array.from(subjectIds),
      fromDirectCmd: true,
    };
    pushApprovalCard(text, preset);
    return;
  }

  // 2) 画布操作模式：真正读写画布卡片（allowRun 永远 false，生成一律另走确认卡）
  if (state.scope === 'canvas' && !looksLikePureChat(text)) {
    state.busy = true;
    state.busyLabel = (state.chatModel || '豆包') + ' 正在读写画布…';
    renderMessages({ keepScroll: false });
    try {
      const res = await api('/api/agent/act', {
        method: 'POST',
        timeoutMs: 180000,
        body: {
          canvasId: S.doc.id,
          goal: text,
          allowRun: false,
          chatModel: state.chatModel,
          genSettings: currentGenSettings(),
        },
      });
      try { await actions.syncDocFromServer({ keepView: true }); } catch {}
      const results = Array.isArray(res.results) ? res.results : [];
      const nodeIds = [];
      results.forEach((it) => { if (it && (it.nodeId || it.id)) nodeIds.push(it.nodeId || it.id); });
      const stepLines = results.slice(0, 10).map((it) => cleanUiText(it.message || it.error || it.op || '已完成一步')).filter(Boolean);
      const say = cleanUiText(res.say || '画布按你说的处理好了，去画布上看看效果吧。');
      const msg = {
        role: 'ai',
        text: say,
        showStep: true,
        stepDetail: stepLines.length ? stepLines.join('\n') : `由 ${res.chatModel || state.chatModel} 执行，所有操作已同步到当前画布（未自动触发生成）。`,
        costText: '本次消耗 0 积分',
        costDetail: '这次只改了画布上的卡片结构或文案，没有提交出图出片任务，实扣 0 积分。',
      };
      if (nodeIds.length) msg.focusNodeIds = nodeIds.slice(0, 6);
      appendMessage(msg);
      if (nodeIds.length && typeof actions.selectNodes === 'function') {
        try { actions.selectNodes(nodeIds.slice(0, 6)); } catch {}
      }
    } catch (err) {
      appendMessage({
        role: 'ai',
        text: '这次没能改动画布：' + cleanUiText(err?.message || '豆包没接住这次请求，稍后再试'),
        failed: true,
        costText: '本次消耗 0 积分',
      });
    } finally {
      state.busy = false;
      renderMessages({ keepScroll: false });
    }
    return;
  }

  // 3) 分镜拆解：走 plan，出方案卡片，用户一键铺画布（0 扣费）
  if (looksLikeStoryboard(text)) {
    state.busy = true;
    state.busyLabel = (state.chatModel || '豆包') + ' 正在拆镜头…';
    renderMessages({ keepScroll: false });
    try {
      const res = await actions.sendAgentMessage(text, {
        mode: 'plan',
        chatModel: state.chatModel,
        skill: skillSnap ? skillSnap.id : 'storyboard',
        genSettings: currentGenSettings(),
      });
      const plan = res.plan || { nodes: [], edges: [], summary: res.say || '' };
      const count = (plan.nodes || []).length;
      appendMessage({
        role: 'ai',
        text: cleanUiText(plan.summary || res.say || `给你拆好了 ${count} 个镜头，看看节奏顺不顺手。铺到画布只是建卡片，不会扣生成点数。`),
        plan,
        showStep: true,
        stepDetail: `模型：${res.chatModel || state.chatModel}；拆出 ${count} 个镜头节点、${(plan.edges || []).length} 条衔接线。点「铺到画布」只建卡不扣费，出图出片可再单独挑着确认。`,
        costText: '本次消耗 0 积分',
        costDetail: '拆脚本只消耗对话推理，不调用图片或视频生成，实扣 0 积分。',
      });
    } catch (err) {
      appendMessage({
        role: 'ai',
        text: '拆脚本没成：' + cleanUiText(err?.message || '换个说法再试一下'),
        failed: true,
        costText: '本次消耗 0 积分',
      });
    } finally {
      state.busy = false;
      renderMessages({ keepScroll: false });
    }
    return;
  }

  // 4) 提示词写作/优化：走 prompt 模式，出可复制、可一键转生成卡的列表；模型若回了纯文本就原样展示正文，绝不甩报错
  if (looksLikePromptWrite(text)) {
    state.busy = true;
    state.busyLabel = (state.chatModel || '豆包') + ' 正在写提示词…';
    renderMessages({ keepScroll: false });
    try {
      const refNames = refsSnapshot.map((r) => r.title).join('、');
      const goal = refNames && !text.includes('参考') ? `${text}\n（我附了这些参考素材，写提示词时可留意：${refNames}）` : text;
      const res = await actions.sendAgentMessage(goal, {
        mode: 'prompt',
        chatModel: state.chatModel,
        skill: skillSnap ? skillSnap.id : '',
        genSettings: currentGenSettings(),
      });
      const prompts = Array.isArray(res.prompts) ? res.prompts.filter((p) => p && p.prompt) : [];
      if (prompts.length) {
        appendMessage({
          role: 'ai',
          text: cleanUiText(res.say || `写好了 ${prompts.length} 条，可以直接复制，或点「去生成」核一下参数就出片。`),
          prompts: prompts.map((p) => ({ title: cleanUiText(p.title || ''), prompt: String(p.prompt || ''), kind: p.kind === 'video' ? 'video' : 'image' })),
          showStep: true,
          stepDetail: `模型：${res.chatModel || state.chatModel}；已按${state.gen.preferKind === 'video' ? '视频' : '图片'}出图口径写好，具体比例清晰度在「去生成」确认卡里还能改。`,
          costText: '本次消耗 0 积分',
          costDetail: '这里只是写提示词文字，没有提交任何生成任务，实扣 0 积分。',
        });
      } else {
        const rawSay = cleanUiText(res.say || res.raw || '');
        appendMessage({
          role: 'ai',
          text: rawSay || '模型这次没给出可用的提示词列表，换句话或换个对话模型再试。',
          costText: '本次消耗 0 积分',
        });
      }
    } catch (err) {
      appendMessage({
        role: 'ai',
        text: '写提示词没成：' + cleanUiText(err?.message || '稍后再试'),
        failed: true,
        costText: '本次消耗 0 积分',
      });
    } finally {
      state.busy = false;
      renderMessages({ keepScroll: false });
    }
    return;
  }

  // 5) 其余一切自然对话：纯文本聊天（mode: 'chat'），不包 JSON、不瞎改画布
  state.busy = true;
  state.busyLabel = (state.chatModel || '豆包') + ' 正在想…';
  renderMessages({ keepScroll: false });
  try {
    const res = await actions.sendAgentMessage(text, {
      mode: 'chat',
      chatModel: state.chatModel,
      skill: skillSnap ? skillSnap.id : '',
      genSettings: currentGenSettings(),
    });
    const say = cleanUiText(res.say || '我在，刚才那句我没接好，你换个说法再说一遍？');
    appendMessage({
      role: 'ai',
      text: say,
      showStep: true,
      stepDetail: `由 ${res.chatModel || state.chatModel} 回复。想说「画一张…」「拆成 4 镜分镜」我就直接帮你出确认卡或分镜方案。`,
      costText: '本次消耗 0 积分',
      costDetail: '纯文字对话不消耗图片或视频生成次数，实扣 0 积分。',
    });
  } catch (err) {
    appendMessage({
      role: 'ai',
      text: '这次没回成：' + cleanUiText(err?.message || '豆包这会儿没接上，稍后再发一次试试'),
      failed: true,
      costText: '本次消耗 0 积分',
    });
  } finally {
    state.busy = false;
    renderMessages({ keepScroll: false });
  }
}

/* ── 生成卡内部交互：下拉挑参数 / 润色 / 确认 / 取消 / 播放查看 ── */
function openApModelPopover(anchorEl, msg) {
  const ap = msg.ap;
  const models = nativeModels(ap.kind);
  openPop(() => {
    const wrap = popNode();
    wrap.innerHTML = `<div class="hb-jm-pop-head"><span>${ap.kind === 'video' ? '视频模型（豆包 Seedance）' : '图片模型（豆包 Seedream）'}</span></div>
      <div class="hb-jm-pop-list">${models.map((m) => `<button type="button" class="hb-jm-pop-item ${m.id === ap.model ? 'on' : ''}" data-ap-pm="${esc(m.id)}">
        <span class="hb-jm-pop-item-ic">${icon(ap.kind === 'video' ? 'video' : 'image', 14)}</span>
        <span class="hb-jm-pop-item-txt"><div class="hb-jm-pop-item-title">${esc(m.label)}</div><div class="hb-jm-pop-item-desc">${m.qualities && m.qualities.length ? m.qualities.join(' / ') : '默认清晰度'} · ${m.ratios.includes('9:16') ? '支持 9:16' : ''}</div></span>
        <span class="hb-jm-pop-check">${m.id === ap.model ? SVG.check : ''}</span>
      </button>`).join('')}</div>`;
    wrap.addEventListener('click', (e) => {
      const b = e.target.closest('[data-ap-pm]');
      if (!b) return;
      ap.model = b.dataset.apPm;
      const m = findNativeModel(ap.model, ap.kind);
      const qs = modelQualities(m);
      if (qs.length) {
        if (!qs.includes(ap.quality)) ap.quality = qs[0];
      } else ap.quality = '';
      const rs = modelRatios(m, ap.kind);
      if (!rs.includes(ap.ratio)) ap.ratio = rs.includes('9:16') ? '9:16' : rs[0];
      // 同步为当前类型默认模型，下次也省心
      if (ap.kind === 'video') state.gen.videoModel = ap.model; else state.gen.imageModel = ap.model;
      savePrefs();
      closePop();
      refreshApproveCardDom(msg.id);
      scheduleApprovePreview(msg);
    });
    return wrap;
  }, anchorEl, { width: 262, align: 'left' });
}

function openApChoices(anchorEl, title, items, cur, onPick) {
  openPop(() => {
    const wrap = popNode();
    wrap.innerHTML = `<div class="hb-jm-pop-head"><span>${esc(title)}</span></div>
      <div class="hb-jm-pop-list" style="max-height:260px">${items.map((it) => {
        const v = typeof it === 'object' ? it.value : it;
        const label = typeof it === 'object' ? it.label : it;
        return `<button type="button" class="hb-jm-pop-item ${String(v) === String(cur) ? 'on' : ''}" data-choice-v="${esc(v)}">
          <span class="hb-jm-pop-item-txt"><div class="hb-jm-pop-item-title">${esc(label)}</div></span>
          <span class="hb-jm-pop-check">${String(v) === String(cur) ? SVG.check : ''}</span>
        </button>`;
      }).join('')}</div>`;
    wrap.addEventListener('click', (e) => {
      const b = e.target.closest('[data-choice-v]');
      if (!b) return;
      closePop();
      onPick(b.dataset.choiceV);
    });
    return wrap;
  }, anchorEl, { width: 200, align: 'left' });
}

function openImageLightbox(msg, idx) {
  closeLightbox();
  const ap = msg.ap;
  const a = ap.resultAssets[idx];
  if (!a) return;
  const url = mediaUrl(a.id);
  const box = document.createElement('div');
  box.id = 'hbAgentLightbox';
  box.className = 'hb-pop-card';
  box.style.cssText = 'position:fixed;inset:0;z-index:400;background:rgba(8,10,16,0.78);backdrop-filter:blur(10px);display:flex;flex-direction:column;align-items:center;justify-content:center;padding:30px;box-sizing:border-box;';
  box.innerHTML = `
    <div style="max-width:min(92vw,1100px);max-height:80vh;display:flex;align-items:center;justify-content:center;border-radius:16px;overflow:hidden;background:#111;box-shadow:0 24px 70px rgba(0,0,0,0.5)">
      <img src="${esc(url)}" alt="大图预览" style="max-width:100%;max-height:80vh;object-fit:contain;display:block">
    </div>
    <div style="display:flex;gap:10px;margin-top:16px">
      <button type="button" class="hb-jm-btn primary" data-lb="locate">在画布中定位</button>
      <button type="button" class="hb-jm-btn" data-lb="download" style="background:#fff;color:#111;border-color:#fff">下载原图</button>
      <button type="button" class="hb-jm-btn" data-lb="close" style="background:rgba(255,255,255,0.12);color:#fff;border-color:rgba(255,255,255,0.2)">关闭预览</button>
    </div>
  `;
  box.addEventListener('click', (e) => {
    if (e.target === box || e.target.closest('[data-lb="close"]')) closeLightbox();
    if (e.target.closest('[data-lb="download"]')) {
      downloadAsset(a.id);
    }
    if (e.target.closest('[data-lb="locate"]')) {
      closeLightbox();
      locateNodeOnCanvas(msg.ap.nodeId);
    }
  });
  document.body.appendChild(box);
}

function closeLightbox() {
  const old = document.getElementById('hbAgentLightbox');
  if (old) old.remove();
}

function downloadAsset(id) {
  if (!id) return;
  const a = document.createElement('a');
  a.href = mediaUrl(id) + (mediaUrl(id).includes('?') ? '&' : '?') + 'download=1';
  a.download = id;
  a.target = '_blank';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function locateNodeOnCanvas(nodeId) {
  if (!nodeId) return;
  try { if (typeof actions.selectNodes === 'function') actions.selectNodes([nodeId]); } catch {}
  try {
    if (M.viewport && typeof M.viewport.focusNode === 'function') M.viewport.focusNode(nodeId);
    else toast('已在画布上选中这张卡片');
  } catch {
    toast('已经在画布里选中这张卡片了', 'ok');
  }
}

/* ── 面板事件委托 ── */
function onPanelClick(e) {
  const t = e.target;
  // 首屏推荐语
  const sugg = t.closest('[data-sugg]');
  if (sugg) {
    const txt = sugg.dataset.sugg || '';
    const input = $('#agentInput');
    if (input) { input.value = txt; input.focus(); try { input.setSelectionRange(txt.length, txt.length); } catch {} }
    syncFakePlaceholder();
    return;
  }

  // 参考栏移除
  const rmSkill = t.closest('[data-rm-skill]');
  if (rmSkill) { state.activeSkill = null; renderRefBar(); return; }
  const rmRef = t.closest('[data-rm-ref]');
  if (rmRef) {
    state.refs.splice(Number(rmRef.dataset.rmRef), 1);
    renderRefBar();
    return;
  }

  // 顶栏与底栏控制
  const agBtn = t.closest('[data-ag]');
  if (agBtn) {
    const act = agBtn.dataset.ag;
    if (act === 'close') { actions.openAgentPanel(false); return; }
    if (act === 'newChat') { newConversation(); return; }
    if (act === 'points') { openPointsPopover(agBtn); return; }
    if (act === 'scopeMenu') { openScopePopover(agBtn); return; }
    if (act === 'addMenu') { openPlusMenu(agBtn); return; }
    if (act === 'genSettings') { openGenSettingsPopover(agBtn); return; }
    if (act === 'approval') { openApprovalPopover(agBtn); return; }
    if (act === 'chatModel') { openModelPopover(agBtn); return; }
    if (act === 'voice') { toggleVoiceInput(agBtn); return; }
    if (act === 'send') { sendCurrent(); return; }
  }

  // 消息内交互
  const mBtn = t.closest('[data-mact]');
  if (!mBtn) return;
  const mact = mBtn.dataset.mact;
  const mid = mBtn.dataset.mid || mBtn.closest('[data-mid]')?.dataset.mid || '';
  const msg = state.messages.find((m) => m.id === mid);
  if (!msg) return;

  if (mact === 'toggleStep') {
    msg.stepOpen = !msg.stepOpen;
    mBtn.classList.toggle('open', msg.stepOpen);
    const det = findMsgContainer(mid)?.querySelector('.hb-jm-step-detail');
    if (det) det.classList.toggle('hidden', !msg.stepOpen);
    saveLocalMessages();
    return;
  }
  if (mact === 'costDetail') { openPointsPopover(mBtn, mid); return; }

  if (mact === 'copyPrompt') {
    const p = msg.prompts && msg.prompts[Number(mBtn.dataset.idx)];
    if (p) copyText(p.prompt);
    return;
  }
  if (mact === 'promptToApprove') {
    const p = msg.prompts && msg.prompts[Number(mBtn.dataset.idx)];
    if (p) pushApprovalCard(p.prompt, { kind: p.kind === 'video' ? 'video' : 'image', noAuto: true });
    return;
  }
  if (mact === 'applyPlan') {
    if (msg.planApplied && Array.isArray(msg.planAppliedIds) && msg.planAppliedIds.length) {
      try {
        actions.selectNodes(msg.planAppliedIds.slice(0, 8));
        const firstId = msg.planAppliedIds[0];
        locateNodeOnCanvas(firstId);
      } catch {}
      return;
    }
    try {
      const created = actions.applyAgentPlan(msg.plan, { defaultParams: currentGenSettings() }) || [];
      msg.planApplied = true;
      msg.planAppliedIds = (created || []).map((n) => n.id).filter(Boolean);
      saveLocalMessages();
      renderMessages({ keepScroll: true });
      toast(`已铺到画布（新建 ${msg.planAppliedIds.length} 张卡片），没有扣生成次数`, 'ok');
    } catch (err) {
      toast('铺画布没成功：' + cleanUiText(err?.message || '再试一次'), 'bad');
    }
    return;
  }
  if (mact === 'copyPlan') {
    const lines = (msg.plan?.nodes || []).map((n, i) => `镜头${i + 1}《${n.title || ''}》\n${n.prompt || n.text || ''}`);
    copyText(lines.join('\n\n'));
    return;
  }
  if (mact === 'planToApprove') {
    const nodes = msg.plan?.nodes || [];
    const firstImg = nodes.find((n) => n.kind !== 'text' && n.kind !== 'video') || nodes.find((n) => n.kind === 'video') || nodes[0];
    if (firstImg) {
      pushApprovalCard(firstImg.prompt || firstImg.text || '', {
        kind: firstImg.kind === 'video' ? 'video' : 'image',
        ratio: firstImg.ratio || msg.plan?.meta?.ratio,
        model: firstImg.params?.model || firstImg.model,
        noAuto: true,
      });
    }
    return;
  }

  // 生成确认卡按钮
  if (!msg.ap) return;
  const ap = msg.ap;
  if (mact === 'apKind') {
    const k = mBtn.dataset.kind === 'video' ? 'video' : 'image';
    if (k !== ap.kind) {
      ap.kind = k;
      ap.model = sanitizeModelForKind(k === 'video' ? state.gen.videoModel : state.gen.imageModel, k);
      const cm = findNativeModel(ap.model, k);
      const rs = modelRatios(cm, k);
      if (!rs.includes(ap.ratio)) ap.ratio = rs.includes('9:16') ? '9:16' : rs[0];
      const qs = modelQualities(cm);
      ap.quality = qs.length ? (qs.includes(state.gen.quality) ? state.gen.quality : qs[0]) : '';
      ap.preview = null;
      refreshApproveCardDom(msg.id);
      scheduleApprovePreview(msg);
    }
    return;
  }
  if (mact === 'apModel') { openApModelPopover(mBtn, msg); return; }
  if (mact === 'apRatio') {
    const cm = findNativeModel(ap.model, ap.kind);
    const items = modelRatios(cm, ap.kind).map((r) => ({ value: r, label: ratioLabel(r) }));
    openApChoices(mBtn, '画幅比例', items, ap.ratio, (v) => {
      ap.ratio = v; ap.preview = null; refreshApproveCardDom(msg.id); scheduleApprovePreview(msg);
    });
    return;
  }
  if (mact === 'apQuality') {
    const cm = findNativeModel(ap.model, ap.kind);
    const qs = modelQualities(cm);
    openApChoices(mBtn, '清晰度', qs, ap.quality, (v) => {
      ap.quality = v; ap.preview = null; refreshApproveCardDom(msg.id); scheduleApprovePreview(msg);
    });
    return;
  }
  if (mact === 'apDuration') {
    openApChoices(mBtn, '视频时长', [4, 5, 6, 8, 10, 12, 15].map((d) => ({ value: d, label: d + ' 秒' })), ap.duration, (v) => {
      ap.duration = Number(v) || 4; ap.preview = null; refreshApproveCardDom(msg.id); scheduleApprovePreview(msg);
    });
    return;
  }
  if (mact === 'apCount') {
    openApChoices(mBtn, '生成张数', [1, 2, 3, 4].map((c) => ({ value: c, label: c + ' 张' })), ap.count, (v) => {
      ap.count = Number(v) || 1; ap.preview = null; refreshApproveCardDom(msg.id); scheduleApprovePreview(msg);
    });
    return;
  }
  if (mact === 'apPickRefs') {
    openMentionPicker(mBtn, 'nodes', { forApproveMsg: msg });
    return;
  }
  if (mact === 'polishAp') {
    if (ap.polishing) return;
    syncApTextareaDom(msg.id);
    ap.polishing = true;
    ap.polishErr = '';
    refreshApproveCardDom(msg.id);
    polishPromptText(ap.prompt, ap.kind).then((out) => {
      ap.polishing = false;
      if (out) ap.prompt = out;
      else ap.polishErr = '这次模型没给出新提示词，原文给你保留好了。';
      refreshApproveCardDom(msg.id);
      saveLocalMessages();
    }).catch((err) => {
      ap.polishing = false;
      ap.polishErr = '润色没成：' + cleanUiText(err?.message || '稍后再试');
      refreshApproveCardDom(msg.id);
    });
    return;
  }
  if (mact === 'cancelAp') {
    ap.status = 'cancelled';
    msg.costText = '本次消耗 0 积分（没提交，没扣）';
    saveLocalMessages();
    renderMessages({ keepScroll: true });
    return;
  }
  if (mact === 'confirmAp') {
    syncApTextareaDom(msg.id);
    submitApproval(msg.id);
    return;
  }
  if (mact === 'editAp') {
    ap.status = 'pending';
    ap.errorText = '';
    ap.preview = null;
    refreshApproveCardDom(msg.id);
    scheduleApprovePreview(msg);
    saveLocalMessages();
    return;
  }
  if (mact === 'cloneAp') {
    pushApprovalCard(ap.prompt, {
      kind: ap.kind,
      model: ap.model,
      ratio: ap.ratio,
      quality: ap.quality,
      duration: ap.duration,
      count: ap.count,
      refAssetIds: ap.refAssetIds,
      subjectIds: ap.subjectIds,
      noAuto: true,
    });
    return;
  }
  if (mact === 'locateAp') { locateNodeOnCanvas(ap.nodeId); return; }
  if (mact === 'downloadAp') { downloadAsset(ap.resultAssets?.[0]?.id); return; }
  if (mact === 'viewImg') { openImageLightbox(msg, Number(mBtn.dataset.idx) || 0); return; }
  if (mact === 'playVid') {
    const src = mBtn.dataset.vsrc || mediaUrl(ap.resultAssets?.[0]?.id);
    mBtn.innerHTML = `<video src="${esc(src)}" controls autoplay playsinline></video>`;
    mBtn.removeAttribute('data-mact');
    const v = mBtn.querySelector('video');
    if (v) v.addEventListener('click', (ev) => ev.stopPropagation());
  }
}

function syncApTextareaDom(msgId) {
  const ta = document.querySelector(`textarea[data-ap-prompt="${CSS.escape(msgId)}"]`);
  const msg = state.messages.find((m) => m.id === msgId);
  if (ta && msg && msg.ap) msg.ap.prompt = ta.value;
}

function onPanelInput(e) {
  if (e.target && e.target.id === 'agentInput') {
    syncFakePlaceholder();
    // 输入 @ 触发引用挑选器；输入 / 触发技能选择器
    const val = e.target.value;
    const pos = e.target.selectionStart || val.length;
    const before = val.slice(0, pos);
    const mAt = before.match(/(?:^|\s)@([^\s@]*)$/);
    const mSlash = before.match(/(?:^|\s)\/([^\s/]*)$/);
    if (mAt && Date.now() - prefTokenAt > 900) {
      prefTokenAt = Date.now();
      openMentionPicker($('#agentComposerCard'), 'auto');
      setTimeout(() => { prefTokenAt = Date.now(); }, 1000);
    } else if (mSlash && !mAt && (pos === mSlash.index + mSlash[0].length || pos <= 2) && before.trim() === '/' ) {
      prefTokenAt = Date.now();
      openSkillPicker($('#agentComposerCard'), { start: before.lastIndexOf('/'), end: pos });
    }
  } else if (e.target && e.target.dataset.apPrompt) {
    const msg = state.messages.find((m) => m.id === e.target.dataset.apPrompt);
    if (msg && msg.ap) msg.ap.prompt = e.target.value;
  }
}

function onPanelKeydown(e) {
  const input = $('#agentInput');
  if (e.key === 'Escape') {
    if (isPopOpen()) { e.preventDefault(); e.stopPropagation(); closePop(); return; }
    closeLightbox();
    return;
  }
  if (e.target === input && e.key === 'Enter' && !e.shiftKey && !state.composing && !e.isComposing && e.keyCode !== 229) {
    e.preventDefault();
    sendCurrent();
  }
}

function copyText(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(() => toast('已复制到剪贴板', 'ok')).catch(() => fallbackCopy(text));
  } else fallbackCopy(text);
}

function fallbackCopy(text) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  try { document.execCommand('copy'); toast('已复制到剪贴板', 'ok'); } catch { toast('复制没成功，手动选一下文字复制吧', 'warn'); }
  ta.remove();
}

async function newConversation() {
  const cid = String(S.doc?.id || '');
  state.messages = [];
  saveLocalMessages();
  state.refs = [];
  state.activeSkill = null;
  renderRefBar();
  renderMessages({ keepScroll: false });
  const input = $('#agentInput');
  if (input) input.value = '';
  syncFakePlaceholder();
  closePop();
  if (cid) {
    api('/api/agent/history/clear', { method: 'POST', body: { canvasId: cid } }).catch(() => {});
  }
  toast('已新开一段干净对话', 'ok');
}

/* ── 语音输入（本机浏览器支持才开，不支持明说） ── */
function toggleVoiceInput(btn) {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (state.voiceActive && state.voiceRec) {
    try { state.voiceRec.stop(); } catch {}
    state.voiceActive = false;
    btn.classList.remove('recording');
    return;
  }
  if (!SR) {
    toast('这台机器的预览窗口没开语音输入，直接用键盘打字或 Ctrl+V 粘贴最稳', 'warn');
    return;
  }
  try {
    const rec = new SR();
    rec.lang = 'zh-CN';
    rec.interimResults = true;
    rec.continuous = false;
    state.voiceRec = rec;
    state.voiceActive = true;
    btn.classList.add('recording');
    toast('开始听了，说完停一下就自动填进输入框', 'ok');
    rec.onresult = (ev) => {
      let txt = '';
      for (let i = 0; i < ev.results.length; i++) txt += ev.results[i][0].transcript;
      const input = $('#agentInput');
      if (input && txt) { input.value = txt; syncFakePlaceholder(); }
    };
    rec.onend = () => { state.voiceActive = false; btn.classList.remove('recording'); };
    rec.onerror = () => {
      state.voiceActive = false;
      btn.classList.remove('recording');
      toast('语音没听清或没拿到麦克风权限，直接打字更稳', 'warn');
    };
    rec.start();
  } catch {
    state.voiceActive = false;
    btn.classList.remove('recording');
    toast('语音输入这会儿用不了，直接打字就行', 'warn');
  }
}

/* ── 画布加载与面板开关订阅 ── */
function onPanelOpened() {
  if (!ensureShell()) return;
  const cid = String(S.doc?.id || '');
  if (cid && cid !== state.canvasId) {
    state.canvasId = cid;
    state.messages = loadLocalMessages(cid);
    renderMessages({ keepScroll: false });
    // 恢复上次刷新时还挂着的任务轮询
    state.messages.forEach((m) => {
      if (m.ap && m.ap.status === 'running' && Array.isArray(m.ap.taskIds) && m.ap.taskIds.length) {
        pollApprovalTasks(m.id);
      }
    });
  } else {
    renderMessages();
  }
  loadAgentModels();
  loadSkills();
  fetchCredits(false).then(() => updateFreePip());
  actions.refreshSubjects && actions.refreshSubjects().catch(() => {});
  try { if (typeof actions.saveNow === 'function') actions.saveNow().catch(() => {}); } catch {}
}

export function initAgent() {
  ensureShell();
  M.agent = {
    open() { actions.openAgentPanel(true); },
    close() { actions.openAgentPanel(false); },
    toggle(force) { actions.openAgentPanel(force !== undefined ? Boolean(force) : !S.agentOpen); },
    onOpen: onPanelOpened,
    prefill(text, opts) {
      actions.openAgentPanel(true);
      setTimeout(() => prefill(text, opts || {}), 30);
    },
    send(text, opts) {
      actions.openAgentPanel(true);
      setTimeout(() => sendCurrent(text), 60);
    },
    pushApproval(promptText, preset) {
      actions.openAgentPanel(true);
      setTimeout(() => pushApprovalCard(promptText, preset || {}), 30);
    },
  };

  bus.on(EV.PANEL_CHANGED, (p) => {
    if (p && p.agentOpen) onPanelOpened();
    else if (p && p.agentOpen === false) closePop();
  });
  bus.on(EV.CANVAS_LOADED, () => {
    const cid = String(S.doc?.id || '');
    if (cid !== state.canvasId) {
      state.canvasId = cid;
      state.messages = loadLocalMessages(cid);
      state.refs = [];
      state.activeSkill = null;
      if (S.agentOpen) { ensureShell(); renderRefBar(); renderMessages({ keepScroll: false }); }
    }
  });

  // 若启动时面板已是打开状态，立即补一次初始化
  if (S.agentOpen) onPanelOpened();
  return M.agent;
}

export default initAgent;
