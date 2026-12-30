/* 节点卡、多版本轮播、并排对比、进度遮罩、选中工具条与右键菜单。
   只做视觉和公共动作接线：生成、扣费、存盘都在别的模块，这里不写。 */

import {
  S, M, bus, EV, mediaUrl, coverUrl, fmtBytes, clamp, esc, toast, plainText,
  showMenu, modelById, nodeAssets, getActiveAsset, activeIndex, collectUpstreamRefs, icon, openModal,
} from './core.js';
import * as actions from './actions.js';

/* ── 常量与模块状态 ── */
const ACTIVE_STATES = new Set(['queued', 'running', 'downloading']);
const RING = 2 * Math.PI * 21; // 进度环半径 21 的周长
const MAX_VERSIONS = 24;
const KIND_ICON = { image: 'image', video: 'video', audio: 'music', text: 'text', upload: 'upload', subject: 'user' };
const KIND_LABEL = { image: '图片', video: '视频', audio: '音频', text: '文本', upload: '上传素材', subject: '角色主体' };
const MUTED_SVG = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 5 6 9H3v6h3l5 4V5z"/><path d="m16 9 5 6M21 9l-5 6"/></svg>';

const cards = new Map(); // 节点 id → 卡片记录
const taskStartAt = new Map(); // 任务 id → 第一次看到的时间，用来显示已用时长
const toolbar = { nodeId: '', key: '', list: [], more: null, hidden: [] };
/* 工具条放不下时按这个顺序往「更多」里收：越靠后越先被收走，改图 / 消除 / 收进项目留到最后 */
const TB_KEEP = new Set(['edit_image', 'erase', 'to_workbench']);
const TB_ORDER = [
  'edit_image', 'erase', 'to_workbench',
  'video_desub', 'video_upscale', 'upscale_image', 'cutout', 'outpaint', 'layer_split',
  'text_to_image', 'text_to_video', 'regenerate', 'frame_ref', 'focus_prompt',
  'gen_video_from_image', 'set_ref', 'download', 'preview', 'copy_text', 'delete',
];
const tbRank = (action) => {
  const i = TB_ORDER.indexOf(action);
  return i < 0 ? TB_ORDER.length : i;
};
let compareState = null;
let lightboxState = null;
let tickTimer = 0;
let inited = false;

/* ── 小工具 ── */
const $ = (id) => document.getElementById(id);

function nodeById(id) {
  const nodes = S.doc && Array.isArray(S.doc.nodes) ? S.doc.nodes : [];
  return nodes.find((n) => n && n.id === id) || null;
}

function cardOf(el) {
  const host = el && el.closest ? el.closest('.hb-node') : null;
  return host ? cards.get(host.dataset.nodeId) || null : null;
}

function setText(el, text) {
  const next = String(text ?? '');
  if (el && el.textContent !== next) el.textContent = next;
}

function toggleClass(el, name, on) {
  if (el && el.classList.contains(name) !== !!on) el.classList.toggle(name, !!on);
}

function fmtClock(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}

function isSel(id) {
  const sel = S.sel;
  if (!sel) return false;
  if (typeof sel.has === 'function') return sel.has(id);
  return Array.isArray(sel) ? sel.includes(id) : false;
}

function selectedIds() {
  const sel = S.sel;
  if (!sel) return [];
  if (typeof sel.size === 'number') return Array.from(sel);
  return Array.isArray(sel) ? sel.slice() : [];
}

function singleSelected() {
  const ids = selectedIds();
  return ids.length === 1 ? nodeById(ids[0]) : null;
}

function eachActiveTask(fn) {
  const src = S.activeTasks;
  if (!src) return;
  if (typeof src.forEach === 'function') src.forEach((t) => fn(t));
  else if (Array.isArray(src)) src.forEach((t) => fn(t));
}

function activeTasksOf(nodeId) {
  const out = [];
  eachActiveTask((t) => {
    if (t && t.nodeId === nodeId && ACTIVE_STATES.has(String(t.status))) out.push(t);
  });
  return out;
}

function taskStart(task) {
  const id = String((task && task.id) || '');
  if (!id) return Date.now();
  if (!taskStartAt.has(id)) taskStartAt.set(id, Date.now());
  if (taskStartAt.size > 400) taskStartAt.clear();
  return taskStartAt.get(id);
}

function versionNo(node, asset) {
  const arr = nodeAssets(node);
  const i = arr.findIndex((a) => a && a.id === (asset && asset.id));
  return i < 0 ? 1 : arr.length - i;
}

function assetMeta(asset) {
  const bits = [];
  if (asset && asset.w && asset.h) bits.push(`${asset.w}×${asset.h}`);
  if (asset && asset.duration) bits.push(fmtClock(asset.duration));
  if (asset && asset.bytes) bits.push(fmtBytes(asset.bytes));
  return bits.join(' · ');
}

function assetTime(asset) {
  if (!asset) return '';
  let raw = asset.createdAt || asset.created_at || asset.time || asset.ts;
  if (!raw && asset.id) {
    const found = (S.allAssets || []).find((a) => a && a.id === asset.id);
    if (found) raw = found.createdAt || found.created_at || found.time || found.ts;
  }
  if (!raw) return '';
  const d = new Date(typeof raw === 'number' && raw < 1e12 ? raw * 1000 : raw);
  if (Number.isNaN(d.getTime())) return '';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function headTitle(node) {
  const t = String(node.title || '').trim();
  if (t) return t;
  const kind = KIND_LABEL[node.kind] || '节点';
  const m = modelById(node.params && node.params.model);
  return m && m.label ? `${kind} · ${m.label}` : kind;
}

function mediaRatio(node, asset) {
  const raw = String(node.ratio || (node.params && node.params.ratio) || 'auto');
  const m = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(raw);
  let rw = 1;
  let rh = 1;
  if (m && Number(m[1]) > 0 && Number(m[2]) > 0) {
    rw = Number(m[1]);
    rh = Number(m[2]);
  } else if (asset && asset.w > 0 && asset.h > 0) {
    rw = asset.w;
    rh = asset.h;
  }
  // 高宽比夹一下：太扁或太长的框会把卡片挤坏，媒体本身按 contain 完整显示
  const k = clamp(rh / rw, 0.42, 2.4);
  return `1 / ${k.toFixed(4)}`;
}

function isAudioCard(node) {
  if (!node) return false;
  if (node.kind === 'audio') return true;
  // 兜底兼容还没被 normalize 的旧数据：节点里只有音频、没有图片和视频时按音频卡画
  const arr = nodeAssets(node);
  return arr.length > 0
    && arr.some((a) => a && a.kind === 'audio')
    && !arr.some((a) => a && (a.kind === 'image' || a.kind === 'video'));
}

/* ── 卡片骨架：每个节点只建一次，之后只改内容 ── */
function createCard(node) {
  const el = document.createElement('div');
  el.className = 'hb-node';
  el.dataset.nodeId = node.id;
  el.innerHTML = `
    <div class="hb-node-head">
      <span class="hb-node-ic"></span>
      <span class="hb-node-title"></span>
      <span class="hb-node-dot"></span>
    </div>
    <div class="hb-node-media">
      <div class="hb-node-media-in"></div>
      <div class="hb-node-placeholder">
        <span class="hb-ph-ic">${icon('image', 18)}</span>
        <span class="hb-ph-text">${node.kind === 'video' ? '在下方写句提示词就能出视频' : '在下方写句提示词就能出图'}</span>
      </div>
      <div class="hb-ver-cap hidden">只保留最近 ${MAX_VERSIONS} 版</div>
      <div class="hb-film"></div>
      <div class="hb-node-bar">
        <div class="hb-node-vtime hidden"><span class="hb-vt-cur"></span><span class="hb-vt-total"></span></div>
        <div class="hb-ver-row hidden">
          <div class="hb-ver">
            <button type="button" class="hb-ver-btn" data-act="ver-prev" data-nodrag="true" title="上一版">${icon('chevronLeft', 14)}</button>
            <span class="hb-ver-num"></span>
            <button type="button" class="hb-ver-btn" data-act="ver-next" data-nodrag="true" title="下一版">${icon('chevronRight', 14)}</button>
          </div>
          <button type="button" class="hb-ver-cmp" data-act="ver-cmp" data-nodrag="true" title="并排对比几个版本">${icon('grid', 13)}<span>并排</span></button>
        </div>
      </div>
      <div class="hb-node-tools">
        <button type="button" class="hb-node-tool" data-act="tool-mute" data-nodrag="true" title="开声音">${icon('volume', 15)}</button>
        <button type="button" class="hb-node-tool" data-act="tool-preview" data-nodrag="true" title="全屏看">${icon('maximize', 15)}</button>
        <button type="button" class="hb-node-tool" data-act="tool-download" data-nodrag="true" title="下载">${icon('download', 15)}</button>
        <button type="button" class="hb-node-tool" data-act="tool-more" data-nodrag="true" title="更多">${icon('more', 15)}</button>
      </div>
      <div class="hb-node-progress hidden">
        <button type="button" class="hb-np-cancel" data-act="cancel" data-nodrag="true" title="取消这次生成">${icon('close', 13)}</button>
        <div class="hb-np-ring">
          <svg viewBox="0 0 48 48" aria-hidden="true"><circle class="trk" cx="24" cy="24" r="21"></circle><circle class="val" cx="24" cy="24" r="21"></circle></svg>
          <span class="hb-np-pct"></span>
        </div>
        <div class="hb-np-text"></div>
        <div class="hb-np-time"></div>
      </div>
    </div>
    <div class="hb-node-audio hidden"></div>
    <div class="hb-node-text hidden"></div>
    <div class="hb-node-foot">
      <span class="hb-node-spec"></span>
      <span class="hb-node-meta"></span>
    </div>
    <div class="hb-node-err hidden">
      <span class="hb-node-err-text"></span>
      <div class="hb-node-err-ops">
        <button type="button" class="hb-node-err-more" data-act="show-error" data-nodrag="true">看原因</button>
        <button type="button" class="hb-node-err-retry" data-act="retry" data-nodrag="true">重试</button>
      </div>
    </div>
    <span class="hb-port in" data-port="in"></span>
    <span class="hb-port out" data-port="out"></span>
    <div class="hb-node-resize" data-resize-handle></div>`;
  const q = (sel) => el.querySelector(sel);
  return {
    id: node.id,
    el,
    parts: {
      ic: q('.hb-node-ic'),
      title: q('.hb-node-title'),
      media: q('.hb-node-media'),
      mediaIn: q('.hb-node-media-in'),
      placeholder: q('.hb-node-placeholder'),
      vtime: q('.hb-node-vtime'),
      vtCur: q('.hb-vt-cur'),
      vtTotal: q('.hb-vt-total'),
      verCap: q('.hb-ver-cap'),
      film: q('.hb-film'),
      verRow: q('.hb-ver-row'),
      verNum: q('.hb-ver-num'),
      mute: q('[data-act="tool-mute"]'),
      progress: q('.hb-node-progress'),
      ringVal: q('.hb-np-ring .val'),
      pct: q('.hb-np-pct'),
      npText: q('.hb-np-text'),
      npTime: q('.hb-np-time'),
      cancel: q('.hb-np-cancel'),
      text: q('.hb-node-text'),
      audio: q('.hb-node-audio'),
      foot: q('.hb-node-foot'),
      spec: q('.hb-node-spec'),
      meta: q('.hb-node-meta'),
      err: q('.hb-node-err'),
      errText: q('.hb-node-err-text'),
    },
    x: null,
    y: null,
    w: null,
    ratio: '',
    iconName: '',
    mediaKey: '',
    mediaKind: 'none',
    mediaEl: null,
    vDur: 0,
    filmKey: '',
    textValue: null,
    audioKey: '',
    running: false,
    hover: false,
    filmTimer: 0,
    editing: false,
    order: -1,
  };
}

/* ── 媒体元素：只在换版本时重建，版本没变就原样留着 ── */
function makeImage(asset) {
  const img = document.createElement('img');
  img.className = 'hb-node-img';
  img.loading = 'lazy';
  img.draggable = false;
  img.alt = '';
  img.src = mediaUrl(asset);
  return img;
}

function makeVideo(card, asset) {
  const v = document.createElement('video');
  v.className = 'hb-node-video';
  v.muted = true;
  v.loop = true;
  v.playsInline = true;
  v.preload = 'auto';
  v.setAttribute('muted', '');
  v.setAttribute('playsinline', '');
  const poster = coverUrl(asset);
  if (poster) v.poster = poster;
  v.src = mediaUrl(asset);
  card.vDur = Number(asset.duration) || 0;
  v.addEventListener('loadedmetadata', () => {
    if (!v.poster && v.currentTime === 0) {
      try { v.currentTime = Math.min(0.08, Number(v.duration || 1) * 0.02); } catch {}
    }
    syncVideoTime(card);
  });
  v.addEventListener('seeked', () => { if (!card.hover) syncVideoTime(card); });
  v.addEventListener('timeupdate', () => syncVideoTime(card));
  return v;
}

function syncVideoTime(card) {
  const v = card.mediaEl;
  if (!v || v.tagName !== 'VIDEO') return;
  const total = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : card.vDur;
  setText(card.parts.vtCur, `▶ ${fmtClock(v.currentTime)}`);
  setText(card.parts.vtTotal, ` / ${fmtClock(total)}`);
}

/* 静音按钮换图标而不是在图标上叠一道斜杠，一格里永远只有一个图 */
function syncMuteIcon(card) {
  const v = card.mediaEl;
  const muted = !v || v.tagName !== 'VIDEO' || v.muted;
  const btn = card.parts.mute;
  if (btn.dataset.muted !== String(muted)) {
    btn.dataset.muted = String(muted);
    btn.innerHTML = muted ? MUTED_SVG : icon('volume', 15);
  }
  btn.title = muted ? '开声音' : '关声音';
}

function playMedia(card) {
  const v = card.mediaEl;
  if (!v || v.tagName !== 'VIDEO' || typeof v.play !== 'function') return;
  const pr = v.play();
  if (pr && typeof pr.catch === 'function') pr.catch(() => {});
}

function pauseMedia(card) {
  const v = card.mediaEl;
  if (!v || v.tagName !== 'VIDEO') return;
  try {
    v.pause();
    v.currentTime = 0;
  } catch { /* 视频还没加载好，复位失败就算了 */ }
  syncVideoTime(card);
}

function toggleMute(card) {
  const v = card.mediaEl;
  if (!v || v.tagName !== 'VIDEO') return;
  v.muted = !v.muted;
  if (!v.muted) v.volume = 1;
  syncMuteIcon(card);
  if (!v.muted) playMedia(card);
}

/* ── 逐块刷新一张卡片 ── */
function paint(card, node) {
  const el = card.el;
  const p = card.parts;
  const assets = nodeAssets(node);
  const asset = getActiveAsset(node);
  const audioCard = isAudioCard(node);
  const isText = !audioCard && node.kind === 'text';
  const tasks = audioCard ? [] : activeTasksOf(node.id);
  const running = !audioCard && (tasks.length > 0 || node.status === 'queued' || node.status === 'running');
  const errored = !audioCard && !running && node.status === 'error';
  const multi = !audioCard && assets.length > 1;
  card.running = running;

  // 位置和宽度只在变化时写，生成中的视频不会被拽回去重载
  const x = Math.round(Number(node.x) || 0);
  const y = Math.round(Number(node.y) || 0);
  if (card.x !== x || card.y !== y) {
    el.style.transform = `translate(${x}px, ${y}px)`;
    card.x = x;
    card.y = y;
  }
  const w = Math.round(Number(node.w) || (audioCard ? 340 : 300));
  if (card.w !== w) {
    el.style.width = w + 'px';
    card.w = w;
  }

  toggleClass(el, 'sel', isSel(node.id));
  toggleClass(el, 'is-text', isText);
  toggleClass(el, 'is-audio', audioCard);
  toggleClass(el, 'multi', multi);
  toggleClass(el, 'running', running);
  toggleClass(el, 'errored', errored);
  const kindAttr = audioCard ? 'audio' : node.kind;
  if (el.dataset.kind !== kindAttr) el.dataset.kind = kindAttr;
  if (el.dataset.status !== node.status) el.dataset.status = node.status;

  const iconName = audioCard ? 'music' : (KIND_ICON[node.kind] || 'image');
  if (card.iconName !== iconName) {
    card.iconName = iconName;
    p.ic.innerHTML = icon(iconName, 13);
  }
  if (!card.editing) setText(p.title, plainText(headTitle(node)));

  if (audioCard) {
    toggleClass(p.media, 'hidden', true);
    toggleClass(p.text, 'hidden', true);
    toggleClass(p.audio, 'hidden', false);
    paintAudio(card, node, asset);
    toggleClass(p.verRow, 'hidden', true);
    toggleClass(p.verCap, 'hidden', true);
    if (card.filmKey !== '__audio__') { card.filmKey = '__audio__'; p.film.textContent = ''; }
  } else if (isText) {
    toggleClass(p.media, 'hidden', true);
    toggleClass(p.audio, 'hidden', true);
    toggleClass(p.text, 'hidden', false);
    paintText(card, node);
    paintVersions(card, node, assets, asset, multi);
  } else {
    toggleClass(p.media, 'hidden', false);
    toggleClass(p.audio, 'hidden', true);
    toggleClass(p.text, 'hidden', true);
    paintMedia(card, node, asset);
    paintVersions(card, node, assets, asset, multi);
  }

  paintProgress(card, node, tasks, running);
  paintFoot(card, node, assets, asset, errored);
}

function paintAudio(card, node, asset) {
  const p = card.parts;
  const boxAsset = asset && asset.kind === 'audio' ? asset : nodeAssets(node).find((a) => a && a.kind === 'audio');
  const key = boxAsset ? String(boxAsset.id) : '';
  if (card.audioKey === key && p.audio.firstChild) return; // 同一音频不重建 DOM，避免打断播放进度
  card.audioKey = key;
  p.audio.textContent = '';
  if (!boxAsset) {
    const empty = document.createElement('div');
    empty.className = 'hb-audio-empty';
    empty.textContent = '这张音频卡里还没有音频文件，可以删掉重传一个音频';
    p.audio.appendChild(empty);
    return;
  }
  const wrap = document.createElement('div');
  wrap.className = 'hb-audio-box';
  const top = document.createElement('div');
  top.className = 'hb-audio-top';
  const badge = document.createElement('div');
  badge.className = 'hb-audio-badge';
  badge.innerHTML = icon('music', 20);
  const info = document.createElement('div');
  info.className = 'hb-audio-info';
  const nameEl = document.createElement('div');
  nameEl.className = 'hb-audio-name';
  nameEl.textContent = plainText(node.title || boxAsset.name || '音频素材');
  nameEl.title = plainText(boxAsset.name || node.title || '音频素材');
  const subEl = document.createElement('div');
  subEl.className = 'hb-audio-sub';
  const renderSub = (durSec) => {
    const parts = [];
    if (durSec && Number.isFinite(durSec)) parts.push(fmtClock(Math.round(durSec)));
    if (boxAsset.bytes) parts.push(fmtBytes(boxAsset.bytes));
    parts.push('音频');
    subEl.textContent = parts.join(' · ');
  };
  renderSub(Number(boxAsset.duration) || 0);
  info.appendChild(nameEl);
  info.appendChild(subEl);
  top.appendChild(badge);
  top.appendChild(info);

  const audioEl = document.createElement('audio');
  audioEl.className = 'hb-audio-native';
  audioEl.controls = true;
  audioEl.preload = 'metadata';
  audioEl.setAttribute('data-nodrag', 'true');
  audioEl.src = mediaUrl(boxAsset);
  audioEl.addEventListener('loadedmetadata', () => {
    renderSub(audioEl.duration);
  });
  audioEl.addEventListener('pointerdown', (ev) => ev.stopPropagation());

  wrap.appendChild(top);
  wrap.appendChild(audioEl);
  p.audio.appendChild(wrap);
}

function paintText(card, node) {
  if (card.editing) return;
  const body = card.parts.text;
  const value = String(node.text || node.prompt || '');
  if (card.textValue === value) return;
  card.textValue = value;
  setText(body, value || '双击这里写提示词或文案');
  toggleClass(body, 'is-empty', !value);
  requestAnimationFrame(() => {
    if (card.textValue !== value) return;
    toggleClass(body, 'is-long', body.scrollHeight > body.clientHeight + 4);
  });
}

function paintMedia(card, node, asset) {
  const p = card.parts;
  const ratio = mediaRatio(node, asset);
  if (card.ratio !== ratio) {
    card.ratio = ratio;
    p.media.style.aspectRatio = ratio;
  }

  const isVideo = !!asset && asset.kind === 'video';
  toggleClass(p.placeholder, 'hidden', !!asset);
  toggleClass(p.vtime, 'hidden', !isVideo);
  toggleClass(p.mute, 'hidden', !isVideo);

  if (!asset) {
    if (card.mediaKey !== '') {
      p.mediaIn.textContent = '';
      card.mediaKey = '';
      card.mediaKind = 'none';
      card.mediaEl = null;
    }
    return;
  }

  const kind = isVideo ? 'video' : 'image';
  const key = String(asset.id);
  if (card.mediaKey === key && card.mediaKind === kind) {
    if (isVideo && card.mediaEl) {
      const poster = coverUrl(asset);
      if (poster && card.mediaEl.poster !== poster) card.mediaEl.poster = poster;
    }
    return;
  }
  const next = isVideo ? makeVideo(card, asset) : makeImage(asset);
  p.mediaIn.textContent = '';
  p.mediaIn.appendChild(next);
  card.mediaKey = key;
  card.mediaKind = kind;
  card.mediaEl = next;
  p.mediaIn.classList.remove('swap');
  void p.mediaIn.offsetWidth;
  p.mediaIn.classList.add('swap');
  syncMuteIcon(card);
  if (isVideo) syncVideoTime(card);
  if (card.hover) playMedia(card);
}

/* 缩略图：视频没封面图时用小图标占位，不把打不开的视频地址塞进图片标签 */
function makeThumb(asset) {
  const isVideo = asset.kind === 'video';
  const src = isVideo ? (asset.coverId || asset.thumbUrl ? coverUrl(asset) : '') : mediaUrl(asset);
  if (src) {
    const img = document.createElement('img');
    img.loading = 'lazy';
    img.draggable = false;
    img.alt = '';
    img.src = src;
    return img;
  }
  const sp = document.createElement('span');
  sp.className = 'hb-thumb-ic';
  sp.innerHTML = icon(isVideo ? 'film' : 'image', 14);
  return sp;
}

function paintVersions(card, node, assets, asset, multi) {
  const p = card.parts;
  toggleClass(p.verRow, 'hidden', !multi);
  toggleClass(p.verCap, 'hidden', assets.length < MAX_VERSIONS);
  if (multi && asset) setText(p.verNum, `${versionNo(node, asset)} / ${assets.length}`);

  const curId = asset ? asset.id : '';
  const key = assets.map((a) => a.id).join('|') + '#' + curId;
  if (card.filmKey === key) return;
  card.filmKey = key;
  p.film.textContent = '';
  let activeBtn = null;
  // 素材数组里新的排最前，胶片条反过来从旧到新排，和左右箭头、并排对比的顺序一致
  for (let i = assets.length - 1; i >= 0; i--) {
    const a = assets[i];
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'hb-film-item' + (a.id === curId ? ' on' : '');
    b.dataset.act = 'film';
    b.dataset.assetId = a.id;
    b.dataset.nodrag = 'true';
    b.title = `第 ${versionNo(node, a)} 版`;
    b.appendChild(makeThumb(a));
    p.film.appendChild(b);
    if (a.id === curId) activeBtn = b;
  }
  // 当前版滚到胶片条中间，只挪胶片条自己，不牵动整个页面
  if (activeBtn) {
    p.film.scrollLeft = Math.max(0, activeBtn.offsetLeft - (p.film.clientWidth - activeBtn.offsetWidth) / 2);
  }
}

function progressOf(node, tasks) {
  let pct = 0;
  for (const t of tasks) pct = Math.max(pct, Number(t && t.progress) || 0);
  if (!tasks.length && node.status === 'running') pct = 1;
  return clamp(pct, 0, 100);
}

function stageOf(node, tasks) {
  const total = Math.max(tasks.length, Number(node.params && node.params.count) || 1);
  if (tasks.length && total > 1) {
    return `正在出第 ${clamp(total - tasks.length + 1, 1, total)} / ${total} 张`;
  }
  const msg = plainText((tasks[0] && tasks[0].message) || node.statusText || '');
  if (msg) return msg;
  if (node.status === 'queued' || (tasks[0] && tasks[0].status === 'queued')) return '正在排队';
  return '正在出画面';
}

function paintProgress(card, node, tasks, running) {
  const p = card.parts;
  toggleClass(p.progress, 'hidden', !running);
  if (!running) return;
  toggleClass(p.progress, 'has-old', nodeAssets(node).length > 0);
  const pct = progressOf(node, tasks);
  p.ringVal.style.strokeDasharray = String(RING);
  p.ringVal.style.strokeDashoffset = String(RING * (1 - pct / 100));
  setText(p.pct, `${Math.round(pct)}%`);
  setText(p.npText, stageOf(node, tasks));
  const starts = tasks.map(taskStart);
  const earliest = starts.length ? Math.min(...starts) : Date.now();
  setText(p.npTime, `已用 ${fmtClock(Math.round((Date.now() - earliest) / 1000))}`);
  toggleClass(p.cancel, 'hidden', !tasks.length);
}

function specText(node, asset) {
  if (isAudioCard(node)) return '音频素材';
  if (node.kind === 'text') return '';
  if (node.kind === 'upload' || node.kind === 'subject') {
    if (asset && asset.w && asset.h) return `${asset.w}×${asset.h}`;
    return node.kind === 'subject' ? '角色主体' : '上传素材';
  }
  const m = modelById(node.params && node.params.model);
  const bits = [];
  if (m && m.label) bits.push(plainText(m.label));
  if (node.kind === 'video') bits.push(`${Math.round(Number(node.params && node.params.duration) || 10)} 秒`);
  bits.push(node.ratio && node.ratio !== 'auto' ? plainText(node.ratio) : '自动比例');
  if (node.params && node.params.quality) bits.push(plainText(String(node.params.quality)).toUpperCase());
  return bits.join(' · ');
}

function paintFoot(card, node, assets, asset, errored) {
  const p = card.parts;
  toggleClass(p.err, 'hidden', !errored);
  toggleClass(p.foot, 'hidden', errored);
  if (errored) {
    const rawMsg = plainText(node.statusText || '');
    const msg = displayFailReason(rawMsg);
    const costNote = plainText(node.usageCostText || '');
    setText(p.errText, costNote ? `${msg}\n${costNote}` : msg);
    p.err.title = (msg !== rawMsg ? `${msg}（豆包原话：${rawMsg || '生成失败，请重试'}）` : msg) + (costNote ? `；${costNote}` : '');
    return;
  }
  if (isAudioCard(node)) {
    setText(p.spec, '音频');
    toggleClass(p.spec, 'hidden', false);
    p.spec.title = '';
    p.meta.className = 'hb-node-meta';
    setText(p.meta, '');
    p.meta.title = '';
    return;
  }
  const spec = specText(node, asset);
  setText(p.spec, spec);
  toggleClass(p.spec, 'hidden', !spec);
  p.spec.title = spec ? '双击修改参数' : '';
  const ups = (collectUpstreamRefs(node.id) || []).filter(Boolean);
  const bits = [];
  let refs = ups.length;
  if (node.kind === 'image') {
    // 图片卡不吃视频与音频参考，底部参考张数只算真正用得上图片的连线
    refs = ups.filter((un) => un.kind !== 'video' && un.kind !== 'audio').length;
  }
  if (refs) bits.push(`${refs} 张参考`);
  if (assets.length > 1) bits.push(`共 ${assets.length} 版`);
  const costText = plainText(node.usageCostText || '');
  if (costText) {
    // 右下角单独放实扣小胶囊，左边模型参数不被挤掉；悬停看套餐明细
    const shortMatch = costText.match(/实扣\s*[\d.]+\s*点/);
    const shortLabel = shortMatch ? shortMatch[0] : costText;
    p.meta.className = 'hb-node-meta has-cost';
    setText(p.meta, shortLabel);
    p.meta.title = bits.length ? `${bits.join(' · ')}\n${costText}` : costText;
    return;
  }
  p.meta.className = 'hb-node-meta';
  setText(p.meta, bits.join(' · '));
  p.meta.title = '';
}

/* ── 整层同步：老卡片复用，只补新卡、删旧卡 ── */
function render() {
  const layer = $('nodesLayer');
  if (!layer) return;
  const nodes = S.doc && Array.isArray(S.doc.nodes) ? S.doc.nodes : [];
  const alive = new Set();
  let orderChanged = false;

  nodes.forEach((node, i) => {
    if (!node || !node.id) return;
    alive.add(node.id);
    let card = cards.get(node.id);
    if (!card) {
      card = createCard(node);
      cards.set(node.id, card);
      layer.appendChild(card.el);
    }
    paint(card, node);
    if (card.order !== i) {
      card.order = i;
      orderChanged = true;
    }
  });

  for (const [id, card] of cards) {
    if (alive.has(id)) continue;
    clearTimeout(card.filmTimer);
    card.el.remove();
    cards.delete(id);
  }

  // 只挪位置不一样的卡片，不重建任何节点
  if (orderChanged) {
    nodes.forEach((node, i) => {
      const card = node && cards.get(node.id);
      if (card && layer.children[i] !== card.el) layer.insertBefore(card.el, layer.children[i] || null);
    });
  }

  renderToolbar();
  syncTick();
}

function refreshNode(nodeId) {
  const card = cards.get(nodeId);
  const node = nodeById(nodeId);
  if (!card || !node) {
    render();
    return;
  }
  paint(card, node);
  if (toolbar.nodeId === nodeId) {
    fitToolbar();
    positionToolbar();
  }
}

function clearCards() {
  cards.forEach((card) => {
    clearTimeout(card.filmTimer);
    card.el.remove();
  });
  cards.clear();
  closeCompare();
  closeLightbox();
  hideToolbar();
}

/* 生成中的卡片每秒刷一次已用时长；没有卡片在跑就停掉定时器 */
function syncTick() {
  let any = false;
  cards.forEach((card) => {
    if (card.running) any = true;
  });
  if (any && !tickTimer) tickTimer = setInterval(tick, 1000);
  if (!any && tickTimer) {
    clearInterval(tickTimer);
    tickTimer = 0;
  }
}

function tick() {
  let any = false;
  cards.forEach((card, id) => {
    const node = nodeById(id);
    if (!node) return;
    const tasks = activeTasksOf(id);
    const running = tasks.length > 0 || node.status === 'queued' || node.status === 'running';
    if (!running) return;
    any = true;
    paintProgress(card, node, tasks, true);
  });
  if (!any) syncTick();
}

/* ── 工具条内容：按节点里装的素材类型给不同按钮 ── */
function itemsFor(node) {
  if (isAudioCard(node) || (getActiveAsset(node) && getActiveAsset(node).kind === 'audio')) {
    return [
      { action: 'download', label: '下载音频', icon: 'download' },
      { sep: true },
      { action: 'delete', label: '删除', icon: 'trash', danger: true },
    ];
  }
  if (node.kind === 'text') {
    return [
      { action: 'text_to_image', label: '转为生图', icon: 'image' },
      { action: 'text_to_video', label: '转为生视频', icon: 'video' },
      { sep: true },
      { action: 'copy_text', label: '复制文本', icon: 'copy' },
      { action: 'delete', label: '删除', icon: 'trash', danger: true },
    ];
  }
  const asset = getActiveAsset(node);
  if (!asset) {
    return [
      { action: 'focus_prompt', label: '写提示词', icon: 'edit' },
      { sep: true },
      { action: 'delete', label: '删除', icon: 'trash', danger: true },
    ];
  }
  if (asset.kind === 'video') {
    return [
      { action: 'video_desub', label: '去字幕', icon: 'subtitles' },
      { action: 'video_upscale', label: '变清晰', icon: 'sparkles' },
      { action: 'frame_ref', label: '截一帧', icon: 'film' },
      { action: 'regenerate', label: '再出一条', icon: 'refresh' },
      { sep: true },
      { action: 'download', label: '下载', icon: 'download' },
      { action: 'preview', label: '全屏看', icon: 'maximize' },
      { action: 'to_workbench', label: '收进项目', icon: 'send' },
      { action: 'delete', label: '删除', icon: 'trash', danger: true },
    ];
  }
  return [
    { action: 'edit_image', label: '改图', icon: 'edit' },
    { action: 'erase', label: '消除', icon: 'eraser' },
    { action: 'outpaint', label: '扩图', icon: 'expand' },
    { action: 'cutout', label: '抠图', icon: 'scissors' },
    { action: 'upscale_image', label: '变清晰', icon: 'sparkles' },
    { action: 'layer_split', label: '拆图层', icon: 'layers' },
    { sep: true },
    { action: 'gen_video_from_image', label: '生视频', icon: 'video' },
    { action: 'set_ref', label: '设参考', icon: 'plus' },
    { sep: true },
    { action: 'download', label: '下载', icon: 'download' },
    { action: 'preview', label: '全屏看', icon: 'maximize' },
    { action: 'delete', label: '删除', icon: 'trash', danger: true },
  ];
}

function buildToolbar(node, items) {
  const tb = $('nodeToolbar');
  tb.textContent = '';
  const list = [];
  items.forEach((it) => {
    if (it.sep) {
      const s = document.createElement('span');
      s.className = 'hb-tb-sep';
      tb.appendChild(s);
      list.push({ sep: true, el: s });
      return;
    }
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'hb-tb-btn' + (it.danger ? ' danger' : '');
    b.dataset.act = 'tb';
    b.dataset.action = it.action;
    b.dataset.nodrag = 'true';
    b.title = it.label;
    b.innerHTML = `<span class="hb-tb-ic">${icon(it.icon, 16)}</span><span class="hb-tb-label">${esc(it.label)}</span>`;
    tb.appendChild(b);
    list.push({ item: it, el: b });
  });
  const more = document.createElement('button');
  more.type = 'button';
  more.className = 'hb-tb-btn hb-tb-more hidden';
  more.dataset.act = 'tb-more';
  more.dataset.nodrag = 'true';
  more.title = '更多';
  more.innerHTML = `<span class="hb-tb-ic">${icon('more', 16)}</span><span class="hb-tb-label">更多</span>`;
  tb.appendChild(more);
  toolbar.list = list;
  toolbar.more = more;
  toolbar.hidden = [];
}

function hideToolbar() {
  const tb = $('nodeToolbar');
  if (!tb) return;
  tb.classList.add('hidden');
  tb.dataset.nodeId = '';
  toolbar.nodeId = '';
}

function renderToolbar() {
  const tb = $('nodeToolbar');
  if (!tb) return;
  const node = singleSelected();
  if (!node) {
    hideToolbar();
    return;
  }
  const items = itemsFor(node);
  const key = `${node.id}|${items.map((i) => i.action || '-').join(',')}`;
  if (toolbar.key !== key) {
    toolbar.key = key;
    buildToolbar(node, items);
  }
  if (toolbar.nodeId !== node.id) {
    toolbar.nodeId = node.id;
    tb.dataset.nodeId = node.id;
    tb.classList.remove('swap');
    void tb.offsetWidth;
    tb.classList.add('swap');
  }
  tb.classList.remove('hidden');
  fitToolbar();
  positionToolbar();
}

/* 放不下时把最不常用的按钮收进「更多」，改图 / 消除 / 收进项目留到最后，功能一个不丢 */
function fitToolbar() {
  const tb = $('nodeToolbar');
  if (!tb || tb.classList.contains('hidden') || !toolbar.list.length) return;
  const area = blankArea();
  const avail = toolbarRoom(area);
  const list = toolbar.list;
  const over = (x) => x.el.classList.contains('hb-tb-over');
  const width = () => Math.ceil(tb.getBoundingClientRect().width);

  tb.classList.remove('compact', 'scroll');
  tb.style.maxWidth = '';
  list.forEach((x) => x.el.classList.remove('hb-tb-over'));
  if (toolbar.more) toolbar.more.classList.add('hidden');
  toolbar.hidden = [];

  if (width() > avail) {
    const movable = list
      .filter((x) => !x.sep && !TB_KEEP.has(x.item.action))
      .sort((a, b) => tbRank(b.item.action) - tbRank(a.item.action));
    for (const x of movable) {
      if (width() <= avail) break;
      x.el.classList.add('hb-tb-over');
      if (toolbar.more && toolbar.more.classList.contains('hidden')) toolbar.more.classList.remove('hidden');
    }
    if (width() > avail) tb.classList.add('compact');
    if (width() > avail) {
      tb.classList.add('scroll');
      tb.style.maxWidth = `${avail}px`;
    }
  }

  toolbar.hidden = list.filter((x) => !x.sep && over(x)).map((x) => x.item);
  if (toolbar.more) toolbar.more.classList.toggle('hidden', !toolbar.hidden.length);

  // 分隔线两边只要有一边被收走，这条线就不留，免得孤零零挂在那儿
  list.forEach((x, i) => {
    if (!x.sep) return;
    const prev = list[i - 1];
    const next = list[i + 1];
    const prevGone = !prev || prev.sep || over(prev);
    const nextGone = !next || next.sep || over(next);
    x.el.classList.toggle('hb-tb-over', prevGone || nextGone);
  });
}

function visibleBox(id) {
  const el = $(id);
  if (!el || el.classList.contains('hidden')) return null;
  const cs = getComputedStyle(el);
  if (cs.display === 'none' || cs.visibility === 'hidden') return null;
  const r = el.getBoundingClientRect();
  if (r.width < 4 || r.height < 4) return null;
  return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
}

/* 工具条不能压到的固定悬浮块：底部提示词框、左下缩放胶囊、小地图、右下对话入口 */
function toolbarObstacles() {
  const list = [];
  const add = (id, pad) => {
    const r = visibleBox(id);
    if (r) list.push({ left: r.left - pad, top: r.top - pad, right: r.right + pad, bottom: r.bottom + pad });
  };
  add('composer', 10);
  add('canvasDock', 8);
  add('minimapBox', 8);
  add('btnChatFloat', 8);
  return list;
}

function hitsObstacle(box, obstacles) {
  for (const o of obstacles) {
    if (box.right > o.left && box.left < o.right && box.bottom > o.top && box.top < o.bottom) return true;
  }
  return false;
}

/* 工具条只待在左右浮层之间的空白里，不压顶栏、不钻抽屉，底部停在提示词对话框上方 */
function blankArea() {
  const stage = $('stage');
  const sr = stage ? stage.getBoundingClientRect() : { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
  let left = sr.left + 12;
  let right = sr.right - 12;
  const top = sr.top + 60;
  let bottom = sr.bottom - 12;
  const comp = visibleBox('composer');
  if (comp) bottom = Math.min(bottom, comp.top - 10);
  const push = (id, side) => {
    const r = visibleBox(id);
    if (!r) return;
    if (side === 'left') left = Math.max(left, r.right + 12);
    else right = Math.min(right, r.left - 12);
  };
  push('leftRail', 'left');
  push('assetsDrawer', 'left');
  push('inspectorDrawer', 'right');
  push('agentPanel', 'right');
  if (right - left < 240) {
    left = sr.left + 12;
    right = sr.right - 12;
  }
  if (bottom < top + 48) bottom = Math.min(sr.bottom - 12, top + 48);
  return { left, right, top, bottom, width: Math.max(240, right - left) };
}

/* 工具条最多占空白区的七成，永远给左右留出呼吸位，不顶满屏幕 */
function toolbarRoom(area) {
  return Math.max(320, Math.min(area.width - 24, Math.round(area.width * 0.72)));
}

function worldToScreen(wx, wy) {
  const vp = M.viewport;
  if (vp && typeof vp.worldToScreen === 'function') {
    const p = vp.worldToScreen(wx, wy);
    if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) return p;
  }
  const stage = $('stage');
  const sr = stage ? stage.getBoundingClientRect() : { left: 0, top: 0 };
  const sc = Number(S.view && S.view.scale) || 1;
  return {
    x: sr.left + (Number(S.view && S.view.x) || 0) + wx * sc,
    y: sr.top + (Number(S.view && S.view.y) || 0) + wy * sc,
  };
}

function nodeScreenRect(node) {
  const sc = Math.max(0.05, Number(S.view && S.view.scale) || 1);
  const p = worldToScreen(Number(node.x) || 0, Number(node.y) || 0);
  const card = cards.get(node.id);
  const h = card && card.el.isConnected ? card.el.offsetHeight : Number(node.h) || 300;
  const w = (Number(node.w) || 300) * sc;
  const hh = h * sc;
  return { left: p.x, top: p.y, width: w, height: hh, right: p.x + w, bottom: p.y + hh, cx: p.x + w / 2 };
}

function positionToolbar() {
  const tb = $('nodeToolbar');
  if (!tb || tb.classList.contains('hidden')) return;
  const node = nodeById(tb.dataset.nodeId || toolbar.nodeId);
  if (!node) {
    hideToolbar();
    return;
  }
  const area = blankArea();
  const obstacles = toolbarObstacles();
  const rect = nodeScreenRect(node);
  const tbW = tb.offsetWidth || tb.scrollWidth || 0;
  const tbH = tb.offsetHeight || 44;
  const gap = 10;
  const minLeft = area.left;
  const maxLeft = Math.max(minLeft, area.right - tbW);
  const minTop = area.top;
  const maxTop = Math.max(minTop, area.bottom - tbH);
  const leftOf = (l) => clamp(l, minLeft, maxLeft);

  /* 优先贴节点上方，放不下再试节点下方；节点贴底对话框时，收在对话框上沿外侧 */
  const candidates = [
    { top: rect.top - tbH - gap, left: leftOf(rect.cx - tbW / 2) },
    { top: rect.bottom + gap, left: leftOf(rect.cx - tbW / 2) },
    { top: maxTop, left: leftOf(rect.cx - tbW / 2) },
    { top: minTop, left: leftOf(rect.cx - tbW / 2) },
  ];
  let chosen = null;
  let flipped = false;
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    const top = clamp(c.top, minTop, maxTop);
    const box = { left: c.left, top, right: c.left + tbW, bottom: top + tbH };
    if (!hitsObstacle(box, obstacles)) {
      chosen = { left: c.left, top };
      flipped = top > rect.bottom;
      break;
    }
  }
  if (!chosen) {
    chosen = { left: leftOf(rect.cx - tbW / 2), top: maxTop };
    flipped = chosen.top > rect.bottom;
  }
  tb.style.left = `${Math.round(chosen.left)}px`;
  tb.style.top = `${Math.round(chosen.top)}px`;
  toggleClass(tb, 'flip', flipped);
}

/* ── 动作分发：工具弹窗交给 tools.js，节点自己的事直接做 ── */
function emitAction(action, nodeId, extra) {
  bus.emit(EV.TOOLBAR_ACTION, { action, nodeId, extra });
}

function dispatch(action, nodeId) {
  const node = nodeById(nodeId);
  if (!node) return;
  const asset = getActiveAsset(node);
  const extra = { assetId: asset ? asset.id : '' };

  switch (action) {
    // 这几个弹窗由 tools.js 接手；它还没装上时，下载和预览自己兜住
    case 'edit_image':
    case 'erase':
    case 'outpaint':
    case 'upscale_image':
    case 'cutout':
    case 'layer_split':
    case 'video_upscale':
    case 'video_desub':
    case 'gen_video_from_image':
      emitAction(action, nodeId, extra);
      break;
    case 'regenerate':
      emitAction(action, nodeId, extra);
      if (!M.tools) {
        actions.selectNodes([nodeId]);
        if (M.composer && typeof M.composer.focus === 'function') M.composer.focus();
      }
      break;
    case 'download':
      emitAction(action, nodeId, extra);
      if (!M.tools) downloadAsset(node, asset);
      break;
    case 'preview':
      emitAction(action, nodeId, extra);
      if (!M.tools) openLightbox(nodeId);
      break;
    case 'to_workbench':
      if (typeof actions.importToWorkbench === 'function') actions.importToWorkbench(nodeId);
      else emitAction(action, nodeId, extra);
      break;
    // 下面这些是节点自己的事，直接做完，不再往外发，免得重复执行
    case 'delete':
      actions.removeNodes([nodeId]);
      break;
    case 'duplicate':
      actions.duplicateNodes([nodeId]);
      break;
    case 'copy_text':
      copyText(node);
      break;
    case 'set_ref':
      addRef(asset);
      break;
    case 'focus_prompt':
      actions.selectNodes([nodeId]);
      if (M.composer && typeof M.composer.focus === 'function') M.composer.focus();
      break;
    case 'text_to_image':
      spawnFromText(node, 'image');
      break;
    case 'text_to_video':
      spawnFromText(node, 'video');
      break;
    case 'frame_ref':
      captureFrame(node);
      break;
    case 'compare':
      openCompare(nodeId);
      break;
    default:
      emitAction(action, nodeId, extra);
  }
}

function stepVersion(node, dir) {
  const assets = nodeAssets(node);
  if (assets.length < 2) return;
  // 素材数组里新的排最前：往左翻是更旧的一版，往右翻是更新的一版，到头绕回来
  const next = (activeIndex(node) - dir + assets.length) % assets.length;
  actions.setActiveAsset(node.id, assets[next].id);
}

function downloadAsset(node, asset) {
  const url = asset ? mediaUrl(asset) : '';
  if (!url) return;
  const a = document.createElement('a');
  a.href = url;
  a.download = asset.name || `${KIND_LABEL[node.kind] || '素材'}_第${versionNo(node, asset)}版`;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

export function displayFailReason(statusText) {
  const s = String(statusText || '').trim();
  if (/^(本次)?(视频|图片)?生成失败[，,]?\s*(请重试|请稍后重试|请重新生成)?[。.!！]?$/.test(s)) {
    return '豆包只回了「生成失败」，没写具体原因';
  }
  return s || '这张卡没生成出来，豆包没给具体原因';
}

export function failAdviceLines(text) {
  const s = String(text || '');
  const noCharge = /未消耗.*额度/.test(s);
  const withChargeNote = (lines) => (noCharge ? ['这次拦截豆包官方说了不扣生成额度，放心调整后再试。', ...lines] : lines);

  if (/没写具体原因|没给具体原因|只回了「生成失败」/.test(s)) {
    return withChargeNote([
      '上游这次只给了「生成失败」这句笼统提示，没把具体原因传给画布（画布没有截断它）。',
      '最常见三类原因：① 提示词含知名 IP 角色名（版权）；② 参考图里有真人正脸照片（肖像保护）；③ 有敏感词或冲突画面（内容审核）。',
      '你也可以去豆包客户端左侧「画布」打开同一个画布，看豆包原生那条作品旁边有没有官方提示。',
    ]);
  }
  if (/冒充|伪造身份|误导他人/.test(s)) {
    return withChargeNote([
      '这段描述可能被判定为伪造真人身份或误导他人。',
      '把涉及具体真人身份、新闻现场感的描述换掉，改成普通原创角色的动作或口播再试。',
    ]);
  }
  if (/肖像|分身|人脸/.test(s)) {
    return withChargeNote([
      'Seedance 对真人肖像有分身保护：参考图里如果有真人明星、网红或陌生人的正脸照片，容易被拦。',
      '去豆包完成分身认证后用分身形象生成；或者换非真人参考图（插画、三视图），也可以先只写文字描述试试。',
    ]);
  }
  if (/版权|著作权|侵权|未授权/.test(s)) {
    return withChargeNote([
      '提示词或参考图里可能有受版权保护的角色或形象（比如知名动画、影视、游戏里的角色名）。',
      '把角色名换成原创外观描述（写清穿着、颜色、发型、体型，不提角色名），或者换一张非 IP 的参考图再试。',
      '想确认有没有扣额度，可以去豆包「我的」里看一眼生成额度。',
    ]);
  }
  if (/额度不足|次数不足|余额不足|额度已用完|会员|付费|开通/.test(s)) {
    return [
      '这是账号额度或会员权益不够，不是提示词写坏了。',
      '去豆包「我的」里看剩余生成次数或会员状态，也可以先换个模型试试。',
    ];
  }
  if (/审核|违规|敏感|踩线/.test(s)) {
    return withChargeNote([
      '内容审核没通过，但豆包没展开具体是哪个词或哪张图踩线。',
      '试着把冲突、敏感词换成温和的日常描述，或者换一张更干净的参考图再试。',
    ]);
  }
  return withChargeNote([
    '按上面的原因调整一下提示词或参考图，再重新生成。',
    '如果看不太懂这句原因，点「复制原因」把它发给我，我帮你判断卡在哪。',
  ]);
}

function copyFailReasonText(text) {
  const body = String(text || '').trim();
  if (!body) {
    toast('现在还没有可复制的失败原因', 'info', 2000);
    return;
  }
  const done = () => toast('已复制失败原因和修改建议，可以直接发给我', 'ok', 2400);
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(body).then(done, () => fallbackCopy(body, done));
  } else {
    fallbackCopy(body, done);
  }
}

export function copyFailReasonForNode(node) {
  if (!node) return;
  const text = displayFailReason(node.statusText);
  const advice = failAdviceLines(text).map((line, i) => `${i + 1}. ${line}`).join('\n');
  copyFailReasonText(`失败原因：${text}\n\n修改建议：\n${advice}`);
}

function openFailReasonModal(node) {
  const reason = displayFailReason(node.statusText);
  const tips = failAdviceLines(reason);
  const kindName = node.kind === 'video' ? '视频卡片' : node.kind === 'image' ? '图片卡片' : '画布卡片';

  const box = document.createElement('div');
  box.className = 'hb-fail-modal';

  const reasonLabel = document.createElement('div');
  reasonLabel.className = 'hb-fail-sec-label';
  reasonLabel.textContent = '失败原因';
  box.appendChild(reasonLabel);

  const reasonBox = document.createElement('div');
  reasonBox.className = 'hb-fail-reason-box';
  reasonBox.textContent = reason;
  box.appendChild(reasonBox);

  const tipsLabel = document.createElement('div');
  tipsLabel.className = 'hb-fail-sec-label hb-fail-sec-label-2';
  tipsLabel.textContent = '怎么改更容易过';
  box.appendChild(tipsLabel);

  const list = document.createElement('ul');
  list.className = 'hb-fail-tips-list';
  for (const line of tips) {
    const li = document.createElement('li');
    li.textContent = line;
    list.appendChild(li);
  }
  box.appendChild(list);

  openModal({
    title: '这次为什么没生成出来',
    subtitle: `${kindName} · 改好提示词或参考图再试，比直接重试更容易过`,
    width: 520,
    bodyEl: box,
    footerHtml: '<button type="button" class="hb-text-btn" data-fail-copy>复制原因</button><button type="button" class="hb-primary-btn" data-close-modal>知道了</button>',
    onMount(card) {
      const copyBtn = card.querySelector('[data-fail-copy]');
      if (copyBtn) copyBtn.addEventListener('click', () => copyFailReasonForNode(node));
    },
  });
}

function copyText(node) {
  const text = String(node.text || node.prompt || '');
  if (!text) {
    toast('这张卡还没有文字可复制', 'info', 2200);
    return;
  }
  const done = () => toast('已复制这段文字', 'ok', 1800);
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(done, () => fallbackCopy(text, done));
  } else {
    fallbackCopy(text, done);
  }
}

function fallbackCopy(text, done) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  try {
    document.execCommand('copy');
    done();
  } catch {
    toast('浏览器没让复制，手动选中复制一下', 'bad', 2600);
  }
  ta.remove();
}

function addRef(asset) {
  if (!asset) {
    toast('这张卡还没有素材可当参考', 'info', 2200);
    return;
  }
  const c = M.composer;
  if (c && typeof c.addRefAsset === 'function') {
    c.addRefAsset(asset.id);
    return;
  }
  const ids = S.composerDraft && S.composerDraft.refAssetIds;
  if (Array.isArray(ids) && !ids.includes(asset.id)) ids.push(asset.id);
  if (c && typeof c.refresh === 'function') c.refresh();
  toast('已加进底部参考栏', 'ok', 2000);
}

function spawnFromText(node, kind) {
  const text = String(node.text || node.prompt || '').trim();
  if (!text) {
    toast('先双击这张卡把提示词写上', 'info', 2400);
    return;
  }
  const created = actions.addNode(kind, {
    x: Math.round((Number(node.x) || 0) + (Number(node.w) || 300) + 80),
    y: Math.round(Number(node.y) || 0),
    w: 300,
    prompt: text,
    title: text.slice(0, 18),
    ratio: kind === 'video' ? '9:16' : 'auto',
  });
  if (!created || !created.id) return;
  actions.addEdge(node.id, created.id);
  actions.selectNodes([created.id]);
  if (M.composer && typeof M.composer.openForNode === 'function') M.composer.openForNode(created.id);
}

/* 截当前视频帧当参考：浏览器里直接截，上传成一张新图卡并连上线，不花钱 */
function captureFrame(node) {
  const card = cards.get(node.id);
  const v = card && card.mediaEl;
  if (!v || v.tagName !== 'VIDEO') {
    toast('这张卡现在不是视频，换一张视频卡再截', 'info', 2400);
    return;
  }
  if (v.readyState < 2) {
    toast('视频还没出画面，先点一下卡片等它出来再截', 'info', 2600);
    return;
  }
  const cw = v.videoWidth || 1280;
  const ch = v.videoHeight || 720;
  const cv = document.createElement('canvas');
  cv.width = cw;
  cv.height = ch;
  const ctx = cv.getContext('2d');
  if (!ctx) {
    toast('这一帧没截下来，换个时间点再试', 'bad', 2600);
    return;
  }
  ctx.drawImage(v, 0, 0, cw, ch);
  const at = fmtClock(v.currentTime).replace(':', '分');
  cv.toBlob((blob) => {
    if (!blob) {
      toast('这一帧没截下来，换个时间点再试', 'bad', 2600);
      return;
    }
    const position = {
      x: Math.round((Number(node.x) || 0) + (Number(node.w) || 300) + 80),
      y: Math.round(Number(node.y) || 0),
    };
    Promise.resolve(actions.uploadFiles([{ blob, name: `截帧_${at}秒.png`, type: 'image/png' }], { position }))
      .then((created) => {
        const first = Array.isArray(created) ? created[0] : null;
        if (first && first.id) actions.addEdge(node.id, first.id);
      })
      .catch((err) => toast(plainText(err && err.message) || '截帧没放上画布', 'bad', 2600));
  }, 'image/png');
}

function cancelNode(node) {
  const ids = activeTasksOf(node.id).map((t) => t.id).filter(Boolean);
  if (!ids.length) {
    toast('这次生成已经不在跑了', 'info', 2200);
    return;
  }
  ids.forEach((id) => {
    Promise.resolve(actions.cancelAgentTask(id)).catch(() => {});
  });
}

/* ── 右键菜单 ── */
function openNodeMenu(node, x, y) {
  if (!node) return;
  const items = [];
  if (S.sel && S.sel.size >= 2 && S.sel.has(node.id)) {
    items.push({ section: `已选中 ${S.sel.size} 张卡 · 批量连线` });
    items.push({
      label: '按顺序依次串联',
      hint: '从左到右 A → B → C，一次 Ctrl+Z 整体撤销',
      icon: 'link',
      shortcut: 'Alt+L',
      onClick: () => { actions.connectSelectedNodes('chain'); },
    });
    items.push({
      label: '全部连向最右侧的卡',
      hint: '左边的卡都连过去，适合多张参考一起喂给视频卡',
      icon: 'link',
      onClick: () => { actions.connectSelectedNodes('toRight'); },
    });
    items.push({ sep: true });
  }
  const assets = nodeAssets(node);
  const isText = node.kind === 'text';
  const isAudio = isAudioCard(node);
  const catAccent = isAudio ? 's4' : (node.kind === 'video' ? 's2' : (isText ? 's3' : 's1'));

  if (!isText && !isAudio && assets.length > 1) {
    const cur = activeIndex(node);
    items.push({ section: '切换版本（共 ' + assets.length + ' 版）' });
    assets.slice(0, 6).forEach((a, i) => {
      items.push({
        icon: a.kind === 'video' ? 'video' : 'image',
        label: '第 ' + (assets.length - i) + ' 版',
        hint: assetMeta(a),
        checked: i === cur,
        accent: catAccent,
        onClick: () => { actions.setActiveAsset(node.id, a.id); render(); },
      });
    });
    if (assets.length >= 2) {
      items.push({
        icon: 'grid',
        label: '并排对比',
        hint: '一共 ' + assets.length + ' 版，放一起挑',
        accent: 's2',
        onClick: () => openCompare(node.id),
      });
    }
    items.push({ sep: true });
  }

  items.push({ section: isAudio ? '音频卡操作' : (isText ? '文本便签操作' : (node.kind === 'video' ? '视频卡操作' : '图片卡操作')) });
  itemsFor(node).forEach((it) => {
    if (it.sep) {
      items.push({ sep: true });
      return;
    }
    const row = {
      icon: it.icon,
      label: it.label,
      danger: it.danger,
      onClick: () => dispatch(it.action, node.id),
    };
    if (row.label === '删除') row.shortcut = 'Delete';
    else if (!row.danger) row.accent = catAccent;
    items.push(row);
  });

  items.push({ sep: true });
  items.push({
    icon: 'copy',
    label: '复制节点',
    accent: 's3',
    shortcut: 'Ctrl+D',
    onClick: () => actions.duplicateNodes([node.id]),
  });

  showMenu({ x, y, width: 0, height: 0, point: true }, items, { context: true });
}

/* ── 并排对比：2~4 版同屏，哪一版都不丢 ── */
function defaultPicks(total, cur) {
  const picks = [cur];
  for (let i = 0; i < total && picks.length < 3; i++) {
    if (!picks.includes(i)) picks.push(i);
  }
  return picks;
}

function openCompare(nodeId) {
  const node = nodeById(nodeId);
  const assets = node ? nodeAssets(node) : [];
  if (assets.length < 2) {
    toast('这张卡只有 1 版，先多出几版再并排对比', 'info', 2600);
    return;
  }
  closeCompare();
  const root = document.createElement('div');
  root.className = 'hb-cmp';
  root.dataset.nodrag = 'true';
  document.body.appendChild(root);
  compareState = { nodeId, picks: defaultPicks(assets.length, activeIndex(node)), viewing: activeIndex(node), root };
  root.addEventListener('click', onCompareClick);
  window.addEventListener('keydown', onCompareKey, true);
  renderCompare();
}

function closeCompare() {
  const st = compareState;
  if (!st) return;
  compareState = null;
  window.removeEventListener('keydown', onCompareKey, true);
  if (st.root) st.root.remove();
}

function syncCompare() {
  if (compareState) renderCompare();
}

function renderCompare() {
  const st = compareState;
  if (!st || !st.root) return;
  const node = nodeById(st.nodeId);
  const assets = node ? nodeAssets(node) : [];
  if (!node || assets.length < 2) {
    closeCompare();
    return;
  }
  const cur = activeIndex(node);
  st.picks = st.picks.filter((i) => i >= 0 && i < assets.length);
  if (st.picks.length < 2) st.picks = defaultPicks(assets.length, cur);
  if (!st.picks.includes(st.viewing) || st.viewing >= assets.length) st.viewing = cur;
  const cols = st.picks.slice().sort((a, b) => b - a); // 旧版在左，新版在右
  const viewingAsset = assets[st.viewing];

  const root = st.root;
  root.textContent = '';

  const panel = document.createElement('div');
  panel.className = 'hb-cmp-panel';

  const top = document.createElement('div');
  top.className = 'hb-cmp-top';
  const title = document.createElement('span');
  title.className = 'hb-cmp-title';
  title.textContent = `并排对比 · ${plainText(headTitle(node))}`;
  const sub = document.createElement('span');
  sub.className = 'hb-cmp-sub';
  sub.textContent = `一共 ${assets.length} 版，点哪一栏就以哪一栏为准`;
  top.append(title, sub);

  const grid = document.createElement('div');
  grid.className = 'hb-cmp-grid';
  grid.dataset.cols = String(cols.length);
  grid.style.setProperty('--cols', String(cols.length));
  cols.forEach((i) => {
    const a = assets[i];
    const col = document.createElement('div');
    col.className = 'hb-cmp-col' + (i === cur ? ' on' : '') + (i === st.viewing ? ' viewing' : '');
    col.dataset.idx = String(i);
    col.dataset.assetId = a.id;

    const head = document.createElement('div');
    head.className = 'hb-cmp-head';
    const name = document.createElement('span');
    const at = assetTime(a);
    name.textContent = `第 ${assets.length - i} 版${at ? ` · ${at}` : ''}`;
    head.appendChild(name);
    if (i === cur) {
      const badge = document.createElement('span');
      badge.className = 'hb-cmp-badge';
      badge.textContent = '当前';
      head.appendChild(badge);
    }

    const media = document.createElement('div');
    media.className = 'hb-cmp-media';
    if (a.kind === 'video') {
      const v = document.createElement('video');
      v.muted = true;
      v.playsInline = true;
      v.controls = true;
      v.preload = 'metadata';
      v.poster = coverUrl(a) || '';
      v.src = mediaUrl(a);
      media.appendChild(v);
    } else {
      const img = document.createElement('img');
      img.loading = 'lazy';
      img.draggable = false;
      img.alt = '';
      img.src = mediaUrl(a);
      media.appendChild(img);
    }

    const foot = document.createElement('div');
    foot.className = 'hb-cmp-foot';
    foot.textContent = assetMeta(a) || '这一版没有尺寸信息';

    col.append(head, media, foot);
    grid.appendChild(col);
  });

  const pick = document.createElement('div');
  pick.className = 'hb-cmp-pick';
  // 挑版条也从旧到新排，和上面的并排栏顺序一致
  for (let i = assets.length - 1; i >= 0; i--) {
    const a = assets[i];
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'hb-cmp-pick-item' + (st.picks.includes(i) ? ' on' : '');
    b.dataset.cmp = 'pick';
    b.dataset.idx = String(i);
    b.title = `第 ${versionNo(node, a)} 版`;
    const num = document.createElement('span');
    num.className = 'hb-cmp-pick-num';
    num.textContent = String(versionNo(node, a));
    b.append(makeThumb(a), num);
    pick.appendChild(b);
  }

  const bar = document.createElement('div');
  bar.className = 'hb-cmp-bar';
  const mkBtn = (act, label, ic, cls) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'hb-cmp-btn' + (cls ? ` ${cls}` : '');
    b.dataset.cmp = act;
    b.innerHTML = `${ic ? `<span style="display:inline-flex">${icon(ic, 14)}</span>` : ''}<span>${esc(label)}</span>`;
    return b;
  };
  const prev = mkBtn('prev', '上一版', 'chevronLeft');
  const next = mkBtn('next', '下一版', 'chevronRight');
  const sp1 = document.createElement('span');
  sp1.className = 'hb-cmp-bar-sp';
  const sp2 = document.createElement('span');
  sp2.className = 'hb-cmp-bar-sp';
  const dl = mkBtn('download', '下载这一版', 'download');
  const close = mkBtn('close', '关闭', 'close');
  // 正在看的就是当前版：给一条看得清的说明；不是当前版才给蓝底白字的「设为当前」
  const viewingIsCurrent = !!viewingAsset && !!assets[cur] && viewingAsset.id === assets[cur].id;
  let middle;
  if (viewingIsCurrent) {
    middle = document.createElement('span');
    middle.className = 'hb-cmp-now';
    middle.innerHTML = `<span style="display:inline-flex">${icon('check', 14)}</span><span>当前正在用这一版</span>`;
  } else {
    middle = mkBtn('set', '把这版设为当前', 'check', 'primary');
  }
  bar.append(prev, next, sp1, middle, sp2, dl, close);

  panel.append(top, grid, pick, bar);
  root.appendChild(panel);
}

function stepViewing(dir) {
  const st = compareState;
  if (!st) return;
  const order = st.picks.slice().sort((a, b) => b - a);
  const pos = order.indexOf(st.viewing);
  st.viewing = order[clamp(pos + dir, 0, order.length - 1)];
  renderCompare();
}

function togglePick(idx) {
  const st = compareState;
  if (!st) return;
  if (st.picks.includes(idx)) {
    if (st.picks.length <= 2) {
      toast('至少留 2 版才能对比', 'info', 2400);
      return;
    }
    st.picks = st.picks.filter((i) => i !== idx);
    if (st.viewing === idx) st.viewing = st.picks[0];
  } else {
    if (st.picks.length >= 4) {
      toast('最多并排 4 版，先取消一版再换', 'info', 2400);
      return;
    }
    st.picks.push(idx);
  }
  renderCompare();
}

function onCompareClick(e) {
  const st = compareState;
  if (!st) return;
  const btn = e.target.closest('[data-cmp]');
  if (btn) {
    const act = btn.dataset.cmp;
    if (act === 'close') {
      closeCompare();
      return;
    }
    if (act === 'prev' || act === 'next') {
      stepViewing(act === 'prev' ? -1 : 1);
      return;
    }
    if (act === 'pick') {
      togglePick(Number(btn.dataset.idx));
      return;
    }
    const node = nodeById(st.nodeId);
    if (!node) return;
    const asset = nodeAssets(node)[st.viewing];
    if (act === 'set' && asset) {
      actions.setActiveAsset(node.id, asset.id);
      toast(`已把第 ${versionNo(node, asset)} 版设为当前版`, 'ok', 2200);
      renderCompare();
      return;
    }
    if (act === 'download' && asset) downloadAsset(node, asset);
    return;
  }
  const col = e.target.closest('.hb-cmp-col');
  if (col) {
    st.viewing = Number(col.dataset.idx);
    renderCompare();
    return;
  }
  if (e.target === st.root) closeCompare();
}

function onCompareKey(e) {
  if (!compareState) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    closeCompare();
  } else if (e.key === 'ArrowLeft') {
    e.preventDefault();
    e.stopPropagation();
    stepViewing(-1);
  } else if (e.key === 'ArrowRight') {
    e.preventDefault();
    e.stopPropagation();
    stepViewing(1);
  }
}

/* ── 全屏看：别的模块还没接手预览时的兜底灯箱 ── */
function openLightbox(nodeId) {
  const node = nodeById(nodeId);
  if (!node || !nodeAssets(node).length) return;
  closeLightbox();
  const root = document.createElement('div');
  root.className = 'hb-lightbox';
  root.dataset.nodrag = 'true';
  document.body.appendChild(root);
  lightboxState = { nodeId, root };
  root.addEventListener('click', onLightboxClick);
  window.addEventListener('keydown', onLightboxKey, true);
  renderLightbox();
}

function closeLightbox() {
  const st = lightboxState;
  if (!st) return;
  lightboxState = null;
  window.removeEventListener('keydown', onLightboxKey, true);
  if (st.root) st.root.remove();
}

function renderLightbox() {
  const st = lightboxState;
  if (!st || !st.root) return;
  const node = nodeById(st.nodeId);
  const assets = node ? nodeAssets(node) : [];
  if (!node || !assets.length) {
    closeLightbox();
    return;
  }
  const cur = getActiveAsset(node);
  const idx = Math.max(0, assets.findIndex((a) => a.id === cur.id));
  const root = st.root;
  root.textContent = '';

  const top = document.createElement('div');
  top.className = 'hb-lightbox-top';
  const title = document.createElement('span');
  title.className = 'hb-lightbox-title';
  title.textContent = plainText(headTitle(node));
  const sub = document.createElement('span');
  sub.className = 'hb-lightbox-sub';
  sub.textContent = `第 ${assets.length - idx} 版 / 共 ${assets.length} 版`;
  const sp = document.createElement('span');
  sp.className = 'hb-lightbox-sp';
  const mkBtn = (act, label, ic) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'hb-lightbox-btn';
    b.dataset.lb = act;
    b.innerHTML = `<span style="display:inline-flex">${icon(ic, 14)}</span><span>${esc(label)}</span>`;
    return b;
  };
  top.append(title, sub, sp, mkBtn('download', '下载', 'download'), mkBtn('close', '关闭', 'close'));

  const body = document.createElement('div');
  body.className = 'hb-lightbox-body';
  if (cur.kind === 'video') {
    const v = document.createElement('video');
    v.controls = true;
    v.playsInline = true;
    v.preload = 'metadata';
    v.poster = coverUrl(cur) || '';
    v.src = mediaUrl(cur);
    body.appendChild(v);
  } else {
    const img = document.createElement('img');
    img.draggable = false;
    img.alt = '';
    img.src = mediaUrl(cur);
    body.appendChild(img);
  }
  if (assets.length > 1) {
    const mkNav = (act, ic, cls, label) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `hb-lightbox-nav ${cls}`;
      b.dataset.lb = act;
      b.title = label;
      b.innerHTML = icon(ic, 18);
      return b;
    };
    body.append(mkNav('prev', 'chevronLeft', 'prev', '上一版'), mkNav('next', 'chevronRight', 'next', '下一版'));
  }

  root.append(top, body);
}

function stepLightbox(dir) {
  const st = lightboxState;
  if (!st) return;
  const node = nodeById(st.nodeId);
  const assets = node ? nodeAssets(node) : [];
  if (!node || assets.length < 2) return;
  // 左箭头看更旧的一版，右箭头看更新的一版
  const next = (activeIndex(node) - dir + assets.length) % assets.length;
  actions.setActiveAsset(node.id, assets[next].id);
  renderLightbox();
}

function onLightboxClick(e) {
  const st = lightboxState;
  if (!st) return;
  const btn = e.target.closest('[data-lb]');
  if (btn) {
    const act = btn.dataset.lb;
    if (act === 'close') closeLightbox();
    else if (act === 'prev') stepLightbox(-1);
    else if (act === 'next') stepLightbox(1);
    else if (act === 'download') {
      const node = nodeById(st.nodeId);
      if (node) downloadAsset(node, getActiveAsset(node));
    }
    return;
  }
  if (e.target === st.root || e.target.classList.contains('hb-lightbox-body')) closeLightbox();
}

function onLightboxKey(e) {
  if (!lightboxState) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    closeLightbox();
  } else if (e.key === 'ArrowLeft') {
    e.preventDefault();
    e.stopPropagation();
    stepLightbox(-1);
  } else if (e.key === 'ArrowRight') {
    e.preventDefault();
    e.stopPropagation();
    stepLightbox(1);
  }
}

/* ── 卡片上的事件（整层只绑一次） ── */
function onClick(e) {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const card = cardOf(btn);
  if (!card) return;
  const node = nodeById(card.id);
  if (!node) return;
  e.stopPropagation();
  switch (btn.dataset.act) {
    case 'ver-prev':
      stepVersion(node, -1);
      break;
    case 'ver-next':
      stepVersion(node, 1);
      break;
    case 'ver-cmp':
      openCompare(node.id);
      break;
    case 'film':
      if (btn.dataset.assetId) actions.setActiveAsset(node.id, btn.dataset.assetId);
      break;
    case 'tool-preview':
      dispatch('preview', node.id);
      break;
    case 'tool-download':
      dispatch('download', node.id);
      break;
    case 'tool-more':
      openNodeMenu(node, e.clientX, e.clientY);
      break;
    case 'tool-mute':
      toggleMute(card);
      break;
    case 'cancel':
      cancelNode(node);
      break;
    case 'retry':
      dispatch('regenerate', node.id);
      break;
    case 'show-error':
      openFailReasonModal(node);
      break;
    default:
      break;
  }
}

function onDblClick(e) {
  const card = cardOf(e.target);
  if (!card) return;
  const node = nodeById(card.id);
  if (!node) return;
  if (e.target.closest('.hb-node-spec')) {
    if (isAudioCard(node)) return;
    actions.selectNodes([node.id]);
    if (M.composer && typeof M.composer.focus === 'function') M.composer.focus();
    return;
  }
  if (e.target.closest('.hb-node-title')) {
    startTitleEdit(card, node);
    return;
  }
  if (isAudioCard(node)) {
    if (!e.target.closest('audio')) {
      const box = card.parts.audio?.querySelector('audio');
      if (box) {
        if (box.paused) box.play().catch(() => {});
        else box.pause();
      }
    }
    return;
  }
  if (node.kind === 'text') {
    if (e.target.closest('.hb-node-text')) startTextEdit(card, node);
    return;
  }
  if (e.target.closest('.hb-node-media')) dispatch('preview', node.id);
}


function onPointerOver(e) {
  const media = e.target.closest('.hb-node-media');
  if (!media) return;
  const card = cardOf(media);
  if (!card || card.hover) return;
  card.hover = true;
  media.classList.add('hover');
  clearTimeout(card.filmTimer);
  card.filmTimer = setTimeout(() => {
    if (card.hover) media.classList.add('film-on');
  }, 120);
  playMedia(card);
}

function onPointerOut(e) {
  const media = e.target.closest('.hb-node-media');
  if (!media) return;
  if (e.relatedTarget && media.contains(e.relatedTarget)) return;
  const card = cardOf(media);
  if (!card) return;
  card.hover = false;
  clearTimeout(card.filmTimer);
  media.classList.remove('hover', 'film-on');
  pauseMedia(card);
}

/* ── 文本与标题的双击编辑 ── */
function startTextEdit(card, node) {
  if (card.editing) return;
  const body = card.parts.text;
  const ta = document.createElement('textarea');
  ta.className = 'hb-node-text-edit';
  ta.value = String(node.text || node.prompt || '');
  ta.dataset.nodrag = 'true';
  ta.rows = 3;
  card.editing = true;
  body.classList.add('hidden');
  body.insertAdjacentElement('afterend', ta);
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);
  let closed = false;
  const finish = (commit) => {
    if (closed) return;
    closed = true;
    card.editing = false;
    const next = ta.value;
    ta.remove();
    body.classList.remove('hidden');
    card.textValue = null;
    const before = String(node.text || node.prompt || '');
    if (commit && next !== before) {
      actions.pushHistory();
      actions.updateNode(node.id, { text: next, prompt: next }, { history: false, silent: true });
    }
  };
  ta.addEventListener('blur', () => finish(true));
  ta.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      finish(false);
    } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      ta.blur();
    }
  });
}

function startTitleEdit(card, node) {
  if (card.editing) return;
  const title = card.parts.title;
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'hb-node-title-edit';
  input.value = String(node.title || '');
  input.maxLength = 60;
  input.dataset.nodrag = 'true';
  card.editing = true;
  title.classList.add('hidden');
  title.insertAdjacentElement('afterend', input);
  input.focus();
  input.select();
  let closed = false;
  const finish = (commit) => {
    if (closed) return;
    closed = true;
    card.editing = false;
    const next = input.value.trim().slice(0, 60);
    input.remove();
    title.classList.remove('hidden');
    if (commit && next !== String(node.title || '')) {
      actions.pushHistory();
      actions.updateNode(node.id, { title: next }, { history: false, silent: true });
    }
  };
  input.addEventListener('blur', () => finish(true));
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') {
      e.preventDefault();
      input.blur();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      finish(false);
    }
  });
}

/* ── 工具条点击 ── */
function onToolbarClick(e) {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const nodeId = btn.closest('#nodeToolbar')?.dataset.nodeId || toolbar.nodeId;
  if (!nodeId) return;
  e.stopPropagation();
  if (btn.dataset.act === 'tb-more') {
    const node = nodeById(nodeId);
    if (!node || !toolbar.hidden.length) return;
    const r = btn.getBoundingClientRect();
    showMenu({ x: r.left, y: r.bottom, width: 0, height: 0 }, toolbar.hidden.map((it) => ({
      icon: it.icon,
      label: it.label,
      danger: it.danger,
      onClick: () => dispatch(it.action, nodeId),
    })));
    return;
  }
  if (btn.dataset.act === 'tb' && btn.dataset.action) dispatch(btn.dataset.action, nodeId);
}

/* ── 对外接口 ── */
M.nodes = {
  render,
  refreshNode,
  positionToolbar,
  openNodeMenu,
  };

export function initNodes() {
  if (inited) return M.nodes;
  const layer = $('nodesLayer');
  if (!layer) {
    console.warn('[nodes] 画布上没找到放卡片的位置');
    return M.nodes;
  }
  inited = true;
  M.nodes = { render, refreshNode, positionToolbar, openNodeMenu };

  layer.addEventListener('click', onClick);
  layer.addEventListener('dblclick', onDblClick);
  layer.addEventListener('pointerover', onPointerOver);
  layer.addEventListener('pointerout', onPointerOut);
  $('nodeToolbar')?.addEventListener('click', onToolbarClick);
  $('nodeToolbar')?.addEventListener('pointerdown', (e) => {
    const tag = String(e.target?.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || e.target?.isContentEditable) return;
    const ae = document.activeElement;
    const at = String(ae?.tagName || '').toUpperCase();
    if (ae && ae !== document.body && (at === 'INPUT' || at === 'TEXTAREA' || ae.isContentEditable) && typeof ae.blur === 'function') ae.blur();
  });

  bus.on(EV.CANVAS_LOADED, () => {
    clearCards();
    render();
  });
  bus.on(EV.CANVAS_CHANGED, () => {
    render();
    syncCompare();
  });
  bus.on(EV.SELECTION_CHANGED, () => render());
  bus.on(EV.VIEW_CHANGED, () => positionToolbar());
  bus.on(EV.TASKS_UPDATED, () => render());
  bus.on(EV.PANEL_CHANGED, () => {
    fitToolbar();
    positionToolbar();
  });
  window.addEventListener('resize', () => {
    fitToolbar();
    positionToolbar();
  });
  // 字体到位后按钮宽度会变，重新量一次工具条
  if (document.fonts && document.fonts.ready && typeof document.fonts.ready.then === 'function') {
    document.fonts.ready.then(() => {
      if (!toolbar.nodeId) return;
      fitToolbar();
      positionToolbar();
    }).catch(() => {});
  }

  render();
  return M.nodes;
}
