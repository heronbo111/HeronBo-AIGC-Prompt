/* HeronBo 画布 v2：左右面板、资产抽屉、任务队列、AI 助手与添加菜单 */
import {
  S, M, bus, EV, $, api, icon, mediaUrl, fmtDuration, fmtBytes, plainText, toast, openModal, modelById, nodeAssets, getActiveAsset,
} from './core.js';
import * as actions from './actions.js';
import { displayFailReason, failAdviceLines, copyFailReasonForNode } from './nodes.js';

const KIND_LABEL = { image: '图片', video: '视频', audio: '音频', text: '文本', upload: '上传', subject: '角色' };
const STATUS_LABEL = { idle: '待生成', queued: '排队中', running: '生成中', done: '已完成', error: '没成功' };
const TOOL_LABEL = {
  edit_image: '改图',
  fast_edit: '快速改图',
  erase: '消除',
  cutout: '抠图',
  upscale_image: '变清晰',
  outpaint: '扩图',
  layer_split: '拆图层',
  video_desub: '去字幕',
  video_upscale: '视频变清晰',
};

const IMAGE_TOOLS = [
  ['edit_image', '改图'],
  ['fast_edit', '快速改图'],
  ['erase', '消除'],
  ['cutout', '抠图'],
  ['upscale_image', '变清晰'],
  ['outpaint', '扩图'],
  ['layer_split', '拆图层'],
];
const VIDEO_TOOLS = [
  ['video_desub', '去字幕'],
  ['video_upscale', '视频变清晰'],
];

let inited = false;
let assetsTimer = null;
let inspectorTimer = null;
let allAssetsRefreshing = false;
let allAssetsRefreshAt = 0;
let subjectsRefreshing = false;
let subjectsRefreshAt = 0;
let assetQuery = '';
let assetKind = 'all';

let addMenuBound = false;
let addMenuIgnoreUntil = 0;


/* ── 小工具 ── */

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function emptyBox(text) {
  const box = el('div', 'hb-panel-empty');
  String(text || '').split('\n').forEach((line, i) => {
    if (i) box.appendChild(document.createElement('br'));
    box.appendChild(document.createTextNode(line));
  });
  return box;
}

function section(title) {
  const sec = el('div', 'hb-insp-sec');
  const head = el('div', 'hb-insp-title', title);
  sec.appendChild(head);
  return sec;
}

function kv(sec, key, value) {
  const row = el('div', 'hb-kv');
  row.appendChild(el('span', '', key));
  row.appendChild(el('b', '', value));
  sec.appendChild(row);
  return row;
}

function isLeftOpen() {
  const drawer = $('#assetsDrawer');
  return Boolean(S.leftOpen || (drawer && !drawer.classList.contains('hidden')));
}

function isRightOpen() {
  const drawer = $('#inspectorDrawer');
  return Boolean(S.rightOpen || (drawer && !drawer.classList.contains('hidden')));
}

function isEditingRoot(root) {
  const active = document.activeElement;
  if (!root || !active || !root.contains(active)) return false;
  return /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName);
}

function callLayout(name, value) {
  if (M.layout && typeof M.layout[name] === 'function') return M.layout[name](value);
  if (name === 'toggleAgent') {
    if (typeof actions.openAgentPanel === 'function') return actions.openAgentPanel(value !== false);
    return null;
  }
  const isLeft = name === 'toggleLeft';
  const open = Boolean(value);
  if (isLeft) S.leftOpen = open;
  else S.rightOpen = open;
  const drawer = $(isLeft ? '#assetsDrawer' : '#inspectorDrawer');
  if (drawer) drawer.classList.toggle('hidden', !open);
  const btn = $(isLeft ? '#btnAssetsPanel' : '#btnInspectorPanel');
  if (btn) btn.classList.toggle('active', open);
  document.body.classList.toggle(isLeft ? 'hb-left-open' : 'hb-right-open', open);
  return null;
}

function modelLabel(node) {
  const id = String(node?.params?.model || '');
  const found = id ? modelById(id) : null;
  return (found && (found.label || found.name)) || id || '未选';
}

function assetThumbId(asset) {
  if (!asset) return '';
  if (asset.kind === 'video') return asset.coverId || asset.previewId || '';
  return asset.id || '';
}

function buildMediaThumb(asset, className) {
  const wrap = el('div', className || 'hb-asset-thumb');
  const kind = asset?.kind === 'video' ? 'video' : (asset?.kind === 'audio' ? 'audio' : 'image');
  const coverId = assetThumbId(asset);
  if (kind !== 'audio' && coverId) {
    const img = document.createElement('img');
    img.src = mediaUrl(coverId);
    img.alt = asset?.name || '';
    img.loading = 'lazy';
    img.draggable = false;
    wrap.appendChild(img);
  } else if (kind === 'video' && asset?.id) {
    const video = document.createElement('video');
    video.src = mediaUrl(asset.id);
    video.muted = true;
    video.playsInline = true;
    video.preload = 'metadata';
    wrap.appendChild(video);
  } else {
    const fb = el('div', 'hb-asset-thumb-fallback');
    fb.innerHTML = icon(kind === 'audio' ? 'volume' : (kind === 'video' ? 'video' : 'image'), 22);
    wrap.appendChild(fb);
  }
  if (kind === 'video' && Number(asset?.duration) > 0) {
    wrap.appendChild(el('span', 'hb-asset-badge', fmtDuration(asset.duration)));
  }
  return wrap;
}

function addAssetRef(assetId, name, { silent = false } = {}) {
  const id = String(assetId || '');
  if (!id) return false;
  const composer = M.composer;
  let ok = false;
  if (composer && typeof composer.addRefAsset === 'function') {
    ok = composer.addRefAsset(id);
  } else {
    if (!S.composerDraft) S.composerDraft = { kind: 'image', prompt: '', refAssetIds: [], subjectIds: [], params: {} };
    if (!Array.isArray(S.composerDraft.refAssetIds)) S.composerDraft.refAssetIds = [];
    if (!S.composerDraft.refAssetIds.includes(id)) S.composerDraft.refAssetIds.push(id);
    if (typeof composer?.refresh === 'function') composer.refresh();
    ok = true;
  }
  if (ok && !silent) toast(`已把「${name || '素材'}」加进底部参考栏`, 'ok', 1900);
  return ok;
}

function addSubjectRef(subjectId, name) {
  const id = String(subjectId || '');
  if (!id) return false;
  const composer = M.composer;
  let ok = false;
  if (composer && typeof composer.addSubjectRef === 'function') {
    ok = composer.addSubjectRef(id);
  } else {
    if (!S.composerDraft) S.composerDraft = { kind: 'image', prompt: '', refAssetIds: [], subjectIds: [], params: {} };
    if (!Array.isArray(S.composerDraft.subjectIds)) S.composerDraft.subjectIds = [];
    if (!S.composerDraft.subjectIds.includes(id)) S.composerDraft.subjectIds.push(id);
    if (typeof composer?.refresh === 'function') composer.refresh();
    ok = true;
  }
  if (ok) toast(`已把「${name || '角色'}」加进底部参考栏`, 'ok', 1900);
  return ok;
}

function locateNode(nodeId) {
  if (!nodeId || !S.doc) return;
  const node = (S.doc.nodes || []).find((n) => n.id === nodeId);
  if (!node) {
    toast('这张卡片已经不在当前画布上了', 'info', 2200);
    return;
  }
  actions.selectNodes([node.id]);
  if (M.viewport && typeof M.viewport.focusNode === 'function') M.viewport.focusNode(node.id);
}

/* ── 左侧资产抽屉 ── */

function syncAssetTabs() {
  const tab = ['canvas', 'all', 'subjects'].includes(S.assetsTab) ? S.assetsTab : 'canvas';
  document.querySelectorAll('#assetsTabs button[data-tab]').forEach((btn) => {
    const on = btn.dataset.tab === tab;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-selected', on ? 'true' : 'false');
  });
}

function buildCanvasCard(node, asset) {
  const card = el('div', 'hb-asset-card');
  card.dataset.nodeId = node.id;
  card.dataset.assetId = asset.id;
  if (S.sel && S.sel.has(node.id)) card.classList.add('on');
  card.appendChild(buildMediaThumb(asset, 'hb-asset-thumb'));
  const tag = el('span', 'hb-asset-tag', KIND_LABEL[asset.kind] || '素材');
  card.appendChild(tag);
  const foot = el('div', 'hb-asset-foot');
  foot.appendChild(el('div', 'hb-asset-name', asset.name || node.title || '未命名素材'));
  const refBtn = el('button', 'hb-asset-add', '＋参考');
  refBtn.type = 'button';
  refBtn.title = '加进底部参考栏';
  refBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    addAssetRef(asset.id, asset.name || node.title);
  });
  const locBtn = el('button', 'hb-asset-locate', '定位');
  locBtn.type = 'button';
  locBtn.title = '跳到这张卡片并选中';
  locBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    locateNode(node.id);
  });
  foot.append(refBtn, locBtn);
  card.appendChild(foot);
  card.title = '点一下加进底部参考栏，双击跳到这张卡片';
  card.addEventListener('click', (e) => {
    if (e.detail > 1) return;
    addAssetRef(asset.id, asset.name || node.title);
  });
  card.addEventListener('dblclick', (e) => {
    e.preventDefault();
    locateNode(node.id);
  });
  return card;
}

function renderCanvasTab(body) {
  const nodes = S.doc?.nodes || [];
  const groups = [
    { key: 'image', label: '图片', items: [] },
    { key: 'video', label: '视频', items: [] },
    { key: 'audio', label: '音频', items: [] },
  ];
  for (const node of nodes) {
    for (const asset of nodeAssets(node)) {
      if (!asset || !asset.id || !asset.kind) continue;
      const g = groups.find((x) => x.key === asset.kind) || groups[0];
      g.items.push({ node, asset });
    }
  }
  const total = groups.reduce((sum, g) => sum + g.items.length, 0);
  if (!total) {
    body.appendChild(emptyBox('画布上还没有图片或视频\n在下方写一句画面生成，或者点左侧加号添加卡片'));
    return;
  }
  for (const group of groups) {
    if (!group.items.length) continue;
    body.appendChild(el('div', 'hb-group-label', `${group.label} · ${group.items.length}`));
    const grid = el('div', 'hb-asset-grid hb-asset-grid-3');
    for (const item of group.items) grid.appendChild(buildCanvasCard(item.node, item.asset));
    body.appendChild(grid);
  }
}

function applyAssetFilter(body) {
  const grid = body.querySelector('[data-asset-grid]');
  if (!grid) return;
  const q = assetQuery.trim().toLowerCase();
  let visible = 0;
  grid.querySelectorAll('.hb-asset-card').forEach((card) => {
    const kindOk = assetKind === 'all' || card.dataset.kind === assetKind;
    const textOk = !q || String(card.dataset.search || '').includes(q);
    const show = kindOk && textOk;
    card.classList.toggle('hidden', !show);
    if (show) visible += 1;
  });
  const empty = body.querySelector('[data-empty-filter]');
  if (empty) empty.classList.toggle('hidden', visible > 0);
  const allEmpty = body.querySelector('[data-empty-all]');
  if (allEmpty) allEmpty.classList.toggle('hidden', visible > 0 || !(S.allAssets || []).length);
}

function buildAllAssetCard(asset) {
  const card = el('div', 'hb-asset-card');
  card.dataset.kind = asset.kind === 'video' ? 'video' : (asset.kind === 'audio' ? 'audio' : 'image');
  const kindLabel = card.dataset.kind === 'video' ? '视频' : (card.dataset.kind === 'audio' ? '音频' : '图片');
  const name = asset.name || kindLabel;
  card.dataset.search = `${name} ${kindLabel}`.toLowerCase();
  card.appendChild(buildMediaThumb(asset, 'hb-asset-thumb'));
  const tag = el('span', 'hb-asset-tag', kindLabel);
  card.appendChild(tag);
  const foot = el('div', 'hb-asset-foot');
  foot.appendChild(el('div', 'hb-asset-name', name));
  const addBtn = el('button', 'hb-asset-add', '＋ 参考');
  addBtn.type = 'button';
  addBtn.title = '加进底部参考栏';
  addBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    addAssetRef(asset.id, name);
  });
  foot.appendChild(addBtn);
  card.appendChild(foot);
  card.addEventListener('click', () => addAssetRef(asset.id, name));
  return card;
}

function renderAllTab(body) {
  const tools = el('div', 'hb-asset-tools');
  const search = document.createElement('input');
  search.type = 'search';
  search.className = 'hb-input hb-asset-search';
  search.placeholder = '搜素材名字';
  search.value = assetQuery;
  search.setAttribute('aria-label', '搜索全部素材');
  search.addEventListener('input', () => {
    assetQuery = search.value;
    applyAssetFilter(body);
  });
  tools.appendChild(search);
  const filters = el('div', 'hb-asset-filters');
  const filterDefs = [['all', '全部'], ['image', '图片'], ['video', '视频']];
  for (const [key, label] of filterDefs) {
    const btn = el('button', 'hb-chip' + (assetKind === key ? ' on' : ''), label);
    btn.type = 'button';
    btn.dataset.filter = key;
    btn.addEventListener('click', () => {
      assetKind = key;
      filters.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.filter === key));
      applyAssetFilter(body);
    });
    filters.appendChild(btn);
  }
  tools.appendChild(filters);
  body.appendChild(tools);

  const assets = Array.isArray(S.allAssets) ? S.allAssets : [];
  const allEmpty = emptyBox('还没有历史素材，生成或上传的图和视频会出现在这');
  allEmpty.dataset.emptyAll = '1';
  if (!assets.length) body.appendChild(allEmpty);
  const grid = el('div', 'hb-asset-grid');
  grid.dataset.assetGrid = '1';
  for (const asset of assets) {
    if (!asset || !asset.id) continue;
    grid.appendChild(buildAllAssetCard(asset));
  }
  body.appendChild(grid);
  const emptyFilter = emptyBox('没有找到匹配的素材\n换个词再找找');
  emptyFilter.dataset.emptyFilter = '1';
  emptyFilter.classList.add('hidden');
  body.appendChild(emptyFilter);
  applyAssetFilter(body);
}

function findBuiltinSubjectNode(kind) {
  const nodes = S.doc?.nodes || [];
  for (const node of nodes) {
    const imgs = nodeAssets(node).filter((a) => a && a.kind !== 'video' && a.kind !== 'audio');
    if (!imgs.length) continue;
    const title = String(node.title || '');
    if (kind === 'xiaoyan' && (node.id === 'node_jhbhw5ffjc' || (/晓艳/.test(title) && /三视图|形象/.test(title)))) return { node, imgs };
    if (kind === 'demuyan' && (/德穆艳/.test(title) || /图片\s*9/.test(title))) return { node, imgs };
  }
  return null;
}

function buildSubjectCards() {
  const saved = Array.isArray(S.subjects) ? S.subjects.filter((s) => s && s.id) : [];
  const xySaved = saved.find((s) => /晓艳/.test(String(s.name || ''))) || null;
  const dmySaved = saved.find((s) => /德穆艳/.test(String(s.name || ''))) || null;
  const cards = [];
  const builtinDefs = [
    { key: 'xiaoyan', name: '晓艳形象1三视图', note: '奶油立领拉链外套、左胸红字「晓艳英语」、灰条纹内搭（严格只用三视图）', saved: xySaved },
    { key: 'demuyan', name: '德穆艳图片9', note: '德穆艳形象以「图片9」参考图为准', saved: dmySaved },
  ];
  for (const def of builtinDefs) {
    const matchedNode = def.saved ? null : findBuiltinSubjectNode(def.key);
    const savedAssets = def.saved && Array.isArray(def.saved.assetIds) ? def.saved.assetIds : [];
    const assetIds = savedAssets.length ? savedAssets : (matchedNode ? matchedNode.imgs.map((a) => a.id) : []);
    const coverId = def.saved?.coverId || assetIds[0] || '';
    cards.push({
      key: def.key,
      id: def.saved ? def.saved.id : '',
      name: def.name,
      note: def.saved?.note || def.note,
      assetIds,
      coverId,
      audioId: def.saved?.audioId || '',
      isSaved: Boolean(def.saved),
      preset: def.key,
    });
  }
  for (const s of saved) {
    const assetIds = Array.isArray(s.assetIds) ? s.assetIds.map(String) : [];
    const name = s.name || '未命名主体';
    if (cards.some((c) => c.id === s.id && c.name === name)) continue;
    cards.push({
      key: s.id,
      id: s.id,
      name,
      note: s.note || '',
      assetIds,
      coverId: s.coverId || assetIds[0] || '',
      audioId: s.audioId || '',
      isSaved: true,
    });
  }
  return cards;
}

function renderSubjectsTab(body) {
  const bar = el('div', 'hb-subject-toolbar');
  bar.appendChild(el('span', 'hb-subject-tip', '点一下角色卡就能加进底部参考，不扣费'));
  const newBtn = el('button', 'hb-soft-btn hb-subject-new', '新建主体');
  newBtn.type = 'button';
  newBtn.addEventListener('click', () => {
    if (M.tools && typeof M.tools.openSubjectModal === 'function') M.tools.openSubjectModal();
    else toast('角色主体库还没准备好，稍等一下再点', 'info');
  });
  bar.appendChild(newBtn);
  body.appendChild(bar);

  const cards = buildSubjectCards();
  for (const card of cards) {
    const wrap = el('div', 'hb-subject-card');
    wrap.dataset.subjectKey = card.key;
    wrap.dataset.subjectId = card.id || '';
    const mosaic = el('div', 'hb-subject-mosaic');
    const ids = (card.assetIds || []).slice(0, 3);
    if (ids.length) {
      for (const id of ids) {
        const img = document.createElement('img');
        img.src = mediaUrl(id);
        img.alt = card.name;
        img.loading = 'lazy';
        img.draggable = false;
        mosaic.appendChild(img);
      }
    } else {
      const ph = el('div', 'hb-subject-mosaic-empty');
      ph.innerHTML = icon('user', 20);
      mosaic.appendChild(ph);
    }
    mosaic.appendChild(el('span', 'hb-asset-tag', '角色'));
    const info = el('div', 'hb-subject-info');
    info.appendChild(el('div', 'hb-asset-name', card.name));
    const metaText = card.note || `${card.assetIds.length} 张参考图${card.audioId ? ' · 有参考音频' : ''}`;
    info.appendChild(el('div', 'hb-subject-meta', metaText));
    const metaLine = el('div', 'hb-subject-meta hb-subject-meta-sub',
      `${card.assetIds.length || 0} 张参考图${card.audioId ? ' · 有参考音频' : ''}${card.isSaved ? '' : ' · 还没存进角色库'}`);
    info.appendChild(metaLine);
    const manage = el('button', 'hb-soft-btn hb-subject-manage', '管理');
    manage.type = 'button';
    manage.title = '打开角色主体库';
    manage.addEventListener('click', (e) => {
      e.stopPropagation();
      if (M.tools && typeof M.tools.openSubjectModal === 'function') M.tools.openSubjectModal();
      else toast('角色主体库还没准备好，稍等一下再点', 'info');
    });
    wrap.append(mosaic, info, manage);
    wrap.addEventListener('click', () => {
      if (card.id && card.isSaved) {
        addSubjectRef(card.id, card.name);
        return;
      }
      if (card.assetIds.length) {
        let added = 0;
        for (const id of card.assetIds.slice(0, 3)) {
          if (addAssetRef(id, card.name, { silent: true })) added += 1;
        }
        if (added) toast(`已把「${card.name}」加进底部参考栏`, 'ok', 1900);
        return;
      }
      if (M.tools && typeof M.tools.openSubjectModal === 'function') {
        toast('先在角色主体库里把这张三视图存好，之后点一下就能放进参考', 'info', 3200);
        M.tools.openSubjectModal();
      }
    });
    body.appendChild(wrap);
  }
}

function renderAssets(opts = {}) {
  const body = $('#assetsBody');
  if (!body) return;
  const tab = ['canvas', 'all', 'subjects'].includes(S.assetsTab) ? S.assetsTab : 'canvas';
  syncAssetTabs();
  if (opts.auto && isEditingRoot(body)) return;
  const scrollTop = body.scrollTop || 0;
  body.textContent = '';
  if (tab === 'canvas') {
    renderCanvasTab(body);
  } else if (tab === 'all') {
    renderAllTab(body);
    const now = Date.now();
    if (!opts.skipRefresh && !allAssetsRefreshing && now - allAssetsRefreshAt > 1200) {
      allAssetsRefreshing = true;
      allAssetsRefreshAt = now;
      Promise.resolve(actions.refreshAssets()).catch(() => {}).finally(() => {
        allAssetsRefreshing = false;
        if ((S.assetsTab || 'canvas') === 'all' && isLeftOpen()) renderAssets({ skipRefresh: true });
      });
    }
  } else {
    renderSubjectsTab(body);
    const now = Date.now();
    if (!opts.skipRefresh && !subjectsRefreshing && now - subjectsRefreshAt > 1200) {
      subjectsRefreshing = true;
      subjectsRefreshAt = now;
      Promise.resolve(actions.refreshSubjects()).catch(() => {}).finally(() => {
        subjectsRefreshing = false;
        if ((S.assetsTab || 'canvas') === 'subjects' && isLeftOpen()) renderAssets({ skipRefresh: true });
      });
    }
  }
  body.scrollTop = scrollTop;
}

/* ── 右侧详情面板 ── */

function renderEmptyInspector(body) {
  const sec = section('还没选中卡片');
  sec.appendChild(el('div', 'hb-insp-guide', '点一下画布里的卡片，就能在这里改提示词、翻历史版本；底部输入框随时能写新画面。'));
  const nodes = S.doc?.nodes || [];
  const imgCount = nodes.filter((n) => n.kind === 'image' || n.kind === 'upload').length;
  const vidCount = nodes.filter((n) => n.kind === 'video').length;
  const edgeCount = (S.doc?.edges || []).length;
  sec.appendChild(el('div', 'hb-insp-stats', `${imgCount} 张图 · ${vidCount} 条视频 · ${edgeCount} 条连线`));
  body.appendChild(sec);
}

function renderEdgeInspector(body, edge) {
  const nodes = S.doc?.nodes || [];
  const from = nodes.find((n) => n.id === edge.from);
  const to = nodes.find((n) => n.id === edge.to);
  const sec = section('参考关系');
  kv(sec, '方向', `${from?.title || '上游卡片'} → ${to?.title || '下游卡片'}`);
  kv(sec, '参考用途', to?.kind === 'video' ? '给视频当画面参考' : '给图片当画面参考');
  sec.appendChild(el('div', 'hb-insp-guide', '箭头指向哪张卡，哪张卡就收参考。按 Delete / 退格键、点连线中点的蓝色叉，或点下面按钮都能断开。'));
  const row = el('div', 'hb-btn-row');
  const rev = el('button', 'hb-soft-btn', '反转方向');
  rev.type = 'button';
  rev.addEventListener('click', () => {
    if (typeof actions.reverseEdge === 'function') actions.reverseEdge(edge.id);
  });
  const cut = el('button', 'hb-danger-btn', '断开这条连线');
  cut.type = 'button';
  cut.addEventListener('click', () => {
    if (typeof actions.removeEdge === 'function') actions.removeEdge(edge.id);
  });
  row.appendChild(rev);
  row.appendChild(cut);
  sec.appendChild(row);
  body.appendChild(sec);
}

function renderInspector(opts = {}) {
  const body = $('#inspectorBody');
  if (!body) return;
  if (opts.auto && isEditingRoot(body)) return;
  const scrollTop = body.scrollTop || 0;
  body.textContent = '';

  const selIds = Array.from(S.sel || []);
  const nodes = S.doc?.nodes || [];
  if (!selIds.length) {
    if (S.selEdge) {
      const edge = (S.doc?.edges || []).find((e) => e.id === S.selEdge);
      if (edge) {
        renderEdgeInspector(body, edge);
        body.scrollTop = scrollTop;
        return;
      }
    }
    renderEmptyInspector(body);
    body.scrollTop = scrollTop;
    return;
  }
  const node = nodes.find((n) => n.id === selIds[0]);
  if (!node) {
    renderEmptyInspector(body);
    body.scrollTop = scrollTop;
    return;
  }
  if (selIds.length > 1) {
    const multi = el('div', 'hb-insp-multi', `当前共选了 ${selIds.length} 张卡，这里先显示第一张的详情`);
    body.appendChild(multi);
  }

  const activeAsset = getActiveAsset(node);
  const assets = nodeAssets(node);
  const isAudioNode = node.kind === 'audio' || Boolean(activeAsset && activeAsset.kind === 'audio' && !assets.some((a) => a.kind === 'image' || a.kind === 'video'));

  /* 标题与预览 */
  const headSec = el('div', 'hb-insp-sec');
  const headRow = el('div', 'hb-insp-node-head');
  const titleInput = document.createElement('input');
  titleInput.type = 'text';
  titleInput.className = 'hb-input hb-insp-title-input';
  titleInput.value = node.title || '';
  titleInput.maxLength = 60;
  titleInput.spellcheck = false;
  titleInput.setAttribute('aria-label', '卡片标题');
  titleInput.addEventListener('change', () => {
    const next = titleInput.value.trim();
    if (!next) {
      titleInput.value = node.title || '';
      toast('标题不能空着', 'info', 2000);
      return;
    }
    if (next !== node.title) actions.updateNode(node.id, { title: next });
  });
  titleInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      titleInput.blur();
    }
  });
  const kindChip = el('span', 'hb-chip muted hb-insp-kind', isAudioNode ? '音频' : (KIND_LABEL[node.kind] || '卡片'));
  headRow.append(titleInput, kindChip);
  headSec.appendChild(headRow);
  if (activeAsset && activeAsset.kind === 'audio') {
    const preview = el('div', 'hb-insp-preview hb-insp-audio-preview');
    const audio = document.createElement('audio');
    audio.controls = true;
    audio.preload = 'metadata';
    audio.src = mediaUrl(activeAsset);
    preview.appendChild(audio);
    headSec.appendChild(preview);
  } else if (activeAsset && activeAsset.kind !== 'audio') {
    const preview = el('div', 'hb-insp-preview');
    if (activeAsset.kind === 'video') {
      const video = document.createElement('video');
      video.src = mediaUrl(activeAsset.id);
      if (activeAsset.coverId) video.poster = mediaUrl(activeAsset.coverId);
      video.controls = true;
      video.muted = true;
      video.playsInline = true;
      video.preload = 'metadata';
      preview.appendChild(video);
    } else {
      const img = document.createElement('img');
      img.src = mediaUrl(activeAsset.id);
      img.alt = node.title || '当前版本';
      img.loading = 'lazy';
      img.draggable = false;
      preview.appendChild(img);
    }
    headSec.appendChild(preview);
  }
  body.appendChild(headSec);

  if (isAudioNode) {
    const audioAsset = activeAsset && activeAsset.kind === 'audio' ? activeAsset : assets.find((a) => a.kind === 'audio');
    const paramSec = section('文件信息');
    kv(paramSec, '类型', '音频');
    if (audioAsset) {
      kv(paramSec, '文件名', plainText(audioAsset.name || node.title || '音频'));
      if (Number(audioAsset.bytes) > 0) kv(paramSec, '大小', fmtBytes(audioAsset.bytes));
    }
    body.appendChild(paramSec);

    const actionSec = section('操作');
    const actionRow = el('div', 'hb-btn-row');
    if (audioAsset) {
      const dl = el('button', 'hb-soft-btn', '下载音频');
      dl.type = 'button';
      dl.addEventListener('click', () => {
        const a = document.createElement('a');
        a.href = mediaUrl(audioAsset);
        a.download = audioAsset.name || '音频';
        document.body.appendChild(a);
        a.click();
        a.remove();
      });
      actionRow.appendChild(dl);
    }
    const del = el('button', 'hb-danger-btn', '删除这张音频卡');
    del.type = 'button';
    del.addEventListener('click', () => { actions.removeNodes([node.id]); });
    actionRow.appendChild(del);
    actionSec.appendChild(actionRow);
    body.appendChild(actionSec);
    body.scrollTop = scrollTop;
    return;
  }

  /* 提示词 */
  const promptSec = section('提示词');
  const promptInput = document.createElement('textarea');
  promptInput.className = 'hb-textarea hb-insp-textarea';
  promptInput.rows = 4;
  promptInput.placeholder = '写下这张卡要用的画面描述';
  promptInput.value = node.prompt || '';
  promptSec.appendChild(promptInput);
  const promptRow = el('div', 'hb-btn-row');
  const savePrompt = el('button', 'hb-primary-btn', '保存提示词');
  savePrompt.type = 'button';
  savePrompt.addEventListener('click', () => {
    actions.updateNode(node.id, { prompt: promptInput.value });
    toast('提示词已保存', 'ok', 1800);
  });
  promptInput.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      savePrompt.click();
    }
  });
  promptRow.appendChild(savePrompt);
  promptSec.appendChild(promptRow);
  body.appendChild(promptSec);

  /* 文本便签正文 */
  if (node.kind === 'text') {
    const textSec = section('便签文案');
    const textInput = document.createElement('textarea');
    textInput.className = 'hb-textarea hb-insp-textarea';
    textInput.rows = 4;
    textInput.placeholder = '写下文案或提示词';
    textInput.value = node.text || '';
    textSec.appendChild(textInput);
    const textRow = el('div', 'hb-btn-row');
    const saveText = el('button', 'hb-primary-btn', '保存文案');
    saveText.type = 'button';
    saveText.addEventListener('click', () => {
      actions.updateNode(node.id, { text: textInput.value });
      toast('文案已保存', 'ok', 1800);
    });
    textRow.appendChild(saveText);
    textSec.appendChild(textRow);
    body.appendChild(textSec);
  }

  /* 参数摘要 */
  const paramSec = section('参数与状态');
  kv(paramSec, '类型', KIND_LABEL[node.kind] || '卡片');
  kv(paramSec, '当前模型', modelLabel(node));
  const params = node.params || {};
  kv(paramSec, '比例', node.ratio || params.ratio || '自动');
  if (params.quality) kv(paramSec, '清晰度', String(params.quality).toUpperCase());
  if (node.kind === 'video' || params.duration) {
    kv(paramSec, '时长', `${Number(params.duration) || 10} 秒`);
  }
  if (node.kind === 'image' || node.kind === 'upload') {
    kv(paramSec, '张数', `${Math.max(1, Number(params.count) || 1)} 张`);
  }
  if (params.transparent) kv(paramSec, '透明底', '是');
  const stLabel = STATUS_LABEL[node.status] || '待生成';
  const stText = (node.status !== 'error' && node.statusText) ? ` · ${plainText(node.statusText)}` : '';
  kv(paramSec, '状态', `${stLabel}${stText}`);
  if (node.status === 'error') {
    const errBox = el('div', 'hb-detail-errbox');
    const head = el('div', 'hb-detail-errbox-head');
    head.appendChild(el('span', 'hb-detail-errbox-label', '失败原因'));
    const copyBtn = el('button', 'hb-detail-errbox-copy', '复制原因');
    copyBtn.type = 'button';
    copyBtn.addEventListener('click', (e) => { e.stopPropagation(); copyFailReasonForNode(node); });
    head.appendChild(copyBtn);
    errBox.appendChild(head);
    const dispReason = displayFailReason(node.statusText);
    errBox.appendChild(el('div', 'hb-detail-errbox-text', dispReason));
    const firstTip = failAdviceLines(dispReason)[0] || '';
    if (firstTip) errBox.appendChild(el('div', 'hb-detail-errbox-tips', firstTip));
    paramSec.appendChild(errBox);
  }
  if (activeAsset) {
    if (Number(activeAsset.w) > 0 && Number(activeAsset.h) > 0) {
      kv(paramSec, '分辨率', `${activeAsset.w}×${activeAsset.h}`);
    }
    if (Number(activeAsset.bytes) > 0) kv(paramSec, '大小', fmtBytes(activeAsset.bytes));
  }
  const editRow = el('div', 'hb-btn-row');
  const editInComposer = el('button', 'hb-text-btn', '在下方修改');
  editInComposer.type = 'button';
  editInComposer.addEventListener('click', () => {
    if (M.composer && typeof M.composer.openForNode === 'function') M.composer.openForNode(node.id);
    else actions.selectNodes([node.id]);
    if (M.composer && typeof M.composer.focus === 'function') M.composer.focus();
  });
  editRow.appendChild(editInComposer);
  paramSec.appendChild(editRow);
  body.appendChild(paramSec);

  /* 历史版本 */
  const verSec = section('历史版本');
  verSec.querySelector('.hb-insp-title').appendChild(el('span', 'hb-insp-count', `共 ${assets.length} 版`));
  if (!assets.length) {
    verSec.appendChild(emptyBox('还没有生成版本\n生成后会存成新版本，旧版一直留着'));
  } else {
    const row = el('div', 'hb-ver-row');
    const activeId = activeAsset?.id || node.activeAssetId || assets[0].id;
    assets.forEach((asset, idx) => {
      const versionNo = assets.length - idx;
      const isOn = asset.id === activeId;
      const thumb = el('div', 'hb-ver-thumb' + (isOn ? ' on' : ''));
      thumb.title = `第 ${versionNo} 版${isOn ? '（当前）' : ''}，点一下切换`;
      thumb.dataset.assetId = asset.id;
      const coverId = assetThumbId(asset);
      if (asset.kind !== 'audio' && coverId) {
        const img = document.createElement('img');
        img.src = mediaUrl(coverId);
        img.alt = `第 ${versionNo} 版`;
        img.loading = 'lazy';
        img.draggable = false;
        thumb.appendChild(img);
      } else {
        const fb = el('div', 'hb-asset-thumb-fallback');
        fb.innerHTML = icon(asset.kind === 'video' ? 'video' : (asset.kind === 'audio' ? 'volume' : 'image'), 18);
        thumb.appendChild(fb);
      }
      thumb.addEventListener('click', () => {
        actions.setActiveAsset(node.id, asset.id);
      });
      row.appendChild(thumb);
    });
    verSec.appendChild(row);
  }
  body.appendChild(verSec);

  /* 常用工具 */
  const isVideoNode = node.kind === 'video' || (node.kind === 'upload' && activeAsset?.kind === 'video');
  if (node.kind === 'image' || node.kind === 'video' || node.kind === 'upload') {
    const toolSec = section('常用工具');
    const toolDefs = isVideoNode ? VIDEO_TOOLS : IMAGE_TOOLS;
    const toolRow = el('div', 'hb-btn-row hb-tool-row');
    for (const [toolId, label] of toolDefs) {
      const btn = el('button', 'hb-soft-btn hb-tool-btn', label);
      btn.type = 'button';
      btn.dataset.tool = toolId;
      btn.title = `对这张卡使用「${label}」，会先弹确认卡`;
      btn.addEventListener('click', () => {
        if (M.tools && typeof M.tools.openTool === 'function') {
          M.tools.openTool(toolId, node.id);
        } else {
          toast('工具面板还没准备好，稍等一下再点', 'info');
        }
      });
      toolRow.appendChild(btn);
    }
    toolSec.appendChild(toolRow);
    body.appendChild(toolSec);
  } else if (node.kind === 'subject') {
    const subSec = section('角色主体');
    subSec.appendChild(el('div', 'hb-insp-guide', '角色主体只用存好的三视图或图片 9，点下面按钮去角色主体库管理。'));
    const subRow = el('div', 'hb-btn-row');
    const manage = el('button', 'hb-soft-btn', '打开角色主体库');
    manage.type = 'button';
    manage.addEventListener('click', () => {
      if (M.tools && typeof M.tools.openSubjectModal === 'function') M.tools.openSubjectModal();
      else toast('角色主体库还没准备好，稍等一下再点', 'info');
    });
    subRow.appendChild(manage);
    subSec.appendChild(subRow);
    body.appendChild(subSec);
  }

  /* 操作按钮 */
  const actionSec = section('操作');
  const actionRow = el('div', 'hb-btn-row');
  const importBtn = el('button', 'hb-soft-btn', '收进项目');
  importBtn.type = 'button';
  importBtn.title = '把当前选中版本的图片或视频收进工作台当前项目';
  if (!assets.length) {
    importBtn.disabled = true;
    importBtn.title = '这张卡还没有可收进项目的图片或视频';
  }
  importBtn.addEventListener('click', () => {
    actions.importToWorkbench(node.id);
  });
  actionRow.appendChild(importBtn);
  if (node.kind === 'image' || node.kind === 'video' || node.kind === 'upload') {
    const regen = el('button', 'hb-primary-btn', '按此提示词再生成');
    regen.type = 'button';
    regen.title = '会先弹出确认卡，确认后才开始';
    regen.addEventListener('click', () => {
      actions.requestGenerate(node.id);
    });
    actionRow.appendChild(regen);
  }
  actionSec.appendChild(actionRow);
  body.appendChild(actionSec);

  body.scrollTop = scrollTop;
}

/* ── 右侧任务队列 ── */

function taskElapsed(t) {
  const start = Number(t.startedAt || t.createdAt || 0);
  const end = Number(t.finishedAt || 0) || Date.now();
  if (!start) return '';
  const sec = Math.max(0, Math.round((end - start) / 1000));
  if (sec < 60) return `${sec} 秒`;
  return `${Math.floor(sec / 60)} 分 ${sec % 60} 秒`;
}

function taskTitle(t) {
  const kindText = t.tool
    ? (TOOL_LABEL[t.tool] || '处理素材')
    : (t.kind === 'video' ? '生成视频' : (t.kind === 'text' ? '处理文字' : '生成图片'));
  const model = (modelById(t.model)?.label) || t.model || '';
  const parts = [kindText];
  if (model) parts.push(String(model));
  if (Number(t.batchSize) > 1) parts.push(`第 ${Number(t.batchIndex) || 1}/${t.batchSize} 张`);
  return parts.join(' · ');
}

function renderTasks() {
  const body = $('#taskQueueBody');
  if (!body) return;
  const scrollTop = body.scrollTop || 0;
  const active = Array.from((S.activeTasks || new Map()).values());
  const activeIds = new Set(active.map((t) => t.id));
  const history = (S.taskHistory || []).filter((t) => t && t.id && !activeIds.has(t.id));
  const list = [...active, ...history].slice(0, 40);
  body.textContent = '';
  if (!list.length) {
    body.appendChild(emptyBox('还没有生成任务\n写一句画面点生成，进度会出现在这里'));
    body.scrollTop = 0;
    return;
  }
  const canCancel = typeof actions.cancelAgentTask === 'function';
  for (const t of list) {
    const rawStatus = String(t.status || '');
    const isActive = rawStatus === 'queued' || rawStatus === 'running' || rawStatus === 'downloading';
    const isCancelled = rawStatus === 'cancelled';
    const dataStatus = isActive
      ? (rawStatus === 'queued' ? 'queued' : 'running')
      : (rawStatus === 'error' ? 'error' : (isCancelled ? 'queued' : 'done'));

    const item = el('div', 'hb-task-item' + (isCancelled ? ' is-cancelled' : ''));
    item.dataset.status = dataStatus;
    item.dataset.taskId = t.id;
    if (t.nodeId) item.dataset.nodeId = t.nodeId;

    const head = el('div', 'hb-task-head');
    head.appendChild(el('div', 'hb-task-name', taskTitle(t)));
    let stateText = '排队中';
    let pct = 0;
    if (rawStatus === 'queued') {
      stateText = '排队中';
      pct = 4;
    } else if (isActive) {
      pct = Math.max(0, Math.min(100, Math.round(Number(t.progress) || 0)));
      if (rawStatus === 'downloading' && pct < 80) pct = 90;
      stateText = pct > 0 ? `生成中 ${pct}%` : '生成中';
      if (pct <= 0) pct = 6;
    } else if (rawStatus === 'error') {
      stateText = '没成功';
    } else if (isCancelled) {
      stateText = '已取消';
    } else {
      stateText = '已完成';
    }
    head.appendChild(el('span', 'hb-task-state', stateText));
    item.appendChild(head);

    const elapsed = taskElapsed(t);
    let metaText = '';
    if (rawStatus === 'queued') {
      metaText = plainText(t.progressText || t.message || '排队中，稍等一会儿') + (elapsed ? ` · 已等 ${elapsed}` : '');
    } else if (isActive) {
      metaText = plainText(t.progressText || t.message || '正在生成') + (elapsed ? ` · 已用 ${elapsed}` : '');
    } else if (rawStatus === 'error') {
      const errCost = t.usageCostText && t.pointsEstimated === false ? ' · ' + plainText(t.usageCostText) : '';
      metaText = plainText(t.error || t.message || '这次没生成出来，换个提示词再试试') + errCost;
    } else if (isCancelled) {
      metaText = '已取消接收，旧版本都还在';
    } else {
      metaText = '已完成' + (elapsed ? ` · 耗时 ${elapsed}` : '') + (t.usageCostText ? ' · ' + plainText(t.usageCostText) : '') + (t.nodeId ? ' · 点一下查看卡片' : '');
    }
    item.appendChild(el('div', 'hb-task-meta', metaText));

    if (isActive) {
      const bar = el('div', 'hb-task-bar');
      const fill = document.createElement('i');
      fill.style.width = `${Math.max(0, Math.min(100, pct))}%`;
      bar.appendChild(fill);
      item.appendChild(bar);
      if (canCancel) {
        const cancelBtn = el('button', 'hb-text-btn hb-task-cancel', '取消');
        cancelBtn.type = 'button';
        cancelBtn.dataset.taskCancel = '1';
        cancelBtn.title = '不再等这单结果';
        cancelBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          actions.cancelAgentTask(t.id).catch(() => {});
        });
        item.appendChild(cancelBtn);
      }
    }

    item.addEventListener('click', (e) => {
      if (e.target.closest('[data-task-cancel]')) return;
      if (!t.nodeId) return;
      locateNode(t.nodeId);
    });
    body.appendChild(item);
  }
  body.scrollTop = scrollTop;
}

/* ── 左侧加号菜单 ── */

function addMenuItem({ iconName, title, desc, onPick }) {
  const btn = el('button', 'hb-add-item');
  btn.type = 'button';
  btn.setAttribute('role', 'menuitem');
  const ic = el('span', 'hb-add-ic');
  ic.innerHTML = icon(iconName || 'plus', 18);
  const txt = el('span', 'hb-add-txt');
  txt.appendChild(el('span', 'hb-add-title', title));
  txt.appendChild(el('span', 'hb-add-desc', desc));
  btn.append(ic, txt);
  btn.addEventListener('click', () => {
    closeAddMenu();
    try { onPick(); } catch (err) { toast(plainText(err?.message || '这个操作没成功，再点一次试试'), 'bad'); }
  });
  return btn;
}

function onAddMenuOutside(e) {
  const menu = $('#addMenu');
  if (!menu || menu.classList.contains('hidden')) return;
  if (menu.contains(e.target)) return;
  if (e.target && e.target.closest && e.target.closest('#railAdd')) return;
  closeAddMenu();
}

function onAddMenuKey(e) {
  if (e.key === 'Escape') {
    e.preventDefault();
    closeAddMenu();
  }
}

function closeAddMenu() {
  const menu = $('#addMenu');
  if (menu) menu.classList.add('hidden');
  $('#railAdd')?.classList.remove('menu-open');
  S.railWorldPos = null;
  if (addMenuBound) {
    addMenuBound = false;
    window.removeEventListener('pointerdown', onAddMenuOutside, true);
    window.removeEventListener('keydown', onAddMenuKey, true);
  }
}

function openAddMenu(screenX, screenY, worldPos = null, wireCtx = null) {
  if (Date.now() < addMenuIgnoreUntil) return;
  const menu = $('#addMenu');
  if (!menu) return;
  const pos = worldPos && Number.isFinite(Number(worldPos.x)) && Number.isFinite(Number(worldPos.y))
    ? { x: Math.round(Number(worldPos.x)), y: Math.round(Number(worldPos.y)) }
    : null;
  const posOpts = (title) => ({ title, ...(pos ? { x: pos.x, y: pos.y } : {}) });
  const wireSourceId = wireCtx && wireCtx.connectNodeId ? String(wireCtx.connectNodeId) : '';
  const wireDir = wireCtx && wireCtx.portDir === 'in' ? 'in' : 'out';
  const pickNew = (kind, title) => {
    const n = actions.addNode(kind, posOpts(title));
    if (n && n.id && wireSourceId) {
      const fromId = wireDir === 'in' ? n.id : wireSourceId;
      const toId = wireDir === 'in' ? wireSourceId : n.id;
      const edge = actions.addEdge(fromId, toId, { autoFlip: true });
      if (edge) M.composer?.refresh?.();
    }
    return n;
  };

  menu.textContent = '';
  menu.appendChild(addMenuItem({
    iconName: 'image',
    title: '新建图片卡',
    desc: '用 Seedream 出图，写提示词就能生成',
    onPick: () => pickNew('image', '新图片'),
  }));
  menu.appendChild(addMenuItem({
    iconName: 'video',
    title: '新建视频卡',
    desc: '用 Seedance 出片，可以接上一张图当首帧',
    onPick: () => pickNew('video', '新视频'),
  }));
  menu.appendChild(addMenuItem({
    iconName: 'text',
    title: '新建文本便签',
    desc: '记文案或提示词，连给别人当参考',
    onPick: () => pickNew('text', '文本便签'),
  }));
  menu.appendChild(addMenuItem({
    iconName: 'upload',
    title: '上传素材到画布',
    desc: '图片、视频、音频都行',
    onPick: () => {
      const input = $('#fileInput');
      if (!input) return;
      input.dataset.mode = 'canvas';
      if (wireSourceId) {
        input.dataset.wireFrom = wireSourceId;
        input.dataset.wireDir = wireDir;
      } else {
        delete input.dataset.wireFrom;
        delete input.dataset.wireDir;
      }
      input.value = '';
      input.click();
    },
  }));
  menu.appendChild(el('div', 'hb-add-sep'));
  menu.appendChild(addMenuItem({
    iconName: 'grid',
    title: '分镜模板套件',
    desc: '一键铺好口播分镜流，只铺节点不扣费',
    onPick: () => {
      if (M.tools && typeof M.tools.openStoryboardKit === 'function') M.tools.openStoryboardKit();
      else toast('分镜模板面板还没准备好，稍等一下再点', 'info');
    },
  }));
  menu.appendChild(addMenuItem({
    iconName: 'user',
    title: '角色主体库',
    desc: '管理人物三视图、定妆照与参考音色',
    onPick: () => {
      if (M.tools && typeof M.tools.openSubjectModal === 'function') M.tools.openSubjectModal();
      else {
        S.assetsTab = 'subjects';
        syncAssetTabs();
        callLayout('toggleLeft', true);
        renderAssets();
      }
    },
  }));
  menu.appendChild(el('div', 'hb-add-tip', wireSourceId ? '选好类型后会自动和刚才那张卡连上线' : '双击画布空白处也能打开'));

  menu.classList.remove('hidden');
  $('#railAdd')?.classList.add('menu-open');
  const width = menu.offsetWidth || 270;
  const height = menu.offsetHeight || 380;
  let left = Number(screenX);
  let top = Number(screenY);
  if (!Number.isFinite(left)) left = 70;
  if (!Number.isFinite(top)) top = 70;
  left = Math.max(68, Math.min(left, Math.max(68, window.innerWidth - width - 12)));
  const maxMenuH = Math.max(200, window.innerHeight - 76 - 14);
  if (height > maxMenuH) {
    menu.style.maxHeight = `${Math.round(maxMenuH)}px`;
    menu.style.overflowY = 'auto';
  } else {
    menu.style.maxHeight = '';
    menu.style.overflowY = '';
  }
  top = Math.max(76, Math.min(top, Math.max(76, window.innerHeight - Math.min(height, maxMenuH) - 14)));
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;

  if (!addMenuBound) {
    addMenuBound = true;
    // 挂在 window 捕获阶段：画布正在拖拽时窗口上的取消快捷键会把事件拦下，这里也要能收起菜单
    window.addEventListener('pointerdown', onAddMenuOutside, true);
    window.addEventListener('keydown', onAddMenuKey, true);
  }
}

/* ── 画布怎么玩 ── */

function openHelp() {
  const rows = [
    ['写一句画面出图或出视频', '在底部输入框写清楚主体、动作和场景，点「生成」会先弹出确认卡；只有点了确认才开始，不确认不花钱。'],
    ['连线当参考图', '从一张卡右边的小圆点拖到另一张卡，下游生成时就会自动把上游的图片当参考。'],
    ['改图、抠图、消除', '先选中卡片，再点卡片上方的工具条或右侧「常用工具」；改提示词、换背景、抠图、扩图、消除都在这里。'],
    ['翻看多个版本', '一张卡生成多次不会覆盖旧图，点卡片上的左右箭头或右侧「历史版本」就能切回任意一版。'],
    ['一键收进工作台', '选中卡片后在右侧点「收进项目」，当前版本的图片或视频就会进工作台当前项目。'],
  ];
  const shortcuts = [
    ['Backspace 或 Delete', '删除选中的卡片或连线'],
    ['Ctrl + Z / Ctrl + Shift + Z', '撤销 / 重做（撤销删除会重新选中这些卡片）'],
    ['Ctrl + C / Ctrl + V', '复制 / 粘贴选中的卡片（连线一起带上）'],
    ['Ctrl + D', '立即生成一份选中卡片的副本'],
    ['方向键（按住 Shift 更快）', '微移选中的卡片'],
    ['Ctrl + A', '选中画布上全部卡片'],
    ['空格或鼠标中键拖动', '平移画布'],
    ['滚轮', '上下平移画布'],
    ['Shift + 滚轮', '左右平移画布'],
    ['Ctrl + 滚轮', '以鼠标位置为中心缩放视野'],
    ['V / H', '选择工具 / 抓手工具'],
    ['Esc', '在输入框里按一下退出输入（保留卡片选中）；平时收起菜单或取消选中'],
  ];
  const body = document.createElement('div');
  body.className = 'hb-help';
  const guide = el('div', 'hb-help-list');
  for (const [title, desc] of rows) {
    const item = el('div', 'hb-help-item');
    item.appendChild(el('div', 'hb-help-item-title', title));
    item.appendChild(el('div', 'hb-help-item-desc', desc));
    guide.appendChild(item);
  }
  body.appendChild(guide);
  body.appendChild(el('div', 'hb-help-subtitle', '快捷键'));
  const grid = el('div', 'hb-help-keys');
  for (const [key, desc] of shortcuts) {
    const row = el('div', 'hb-help-key-row');
    row.appendChild(el('b', '', key));
    row.appendChild(el('span', '', desc));
    grid.appendChild(row);
  }
  body.appendChild(grid);
  openModal({
    id: 'hbHelpModal',
    title: '画布怎么玩',
    subtitle: '常用玩法和快捷键都在这了',
    width: 560,
    bodyEl: body,
    footerHtml: '<button type="button" class="hb-primary-btn" data-close-modal>知道了</button>',
  });
}

/* ── 事件与初始化 ── */

function scheduleAssetsRender() {
  if (!isLeftOpen()) return;
  if (assetsTimer) clearTimeout(assetsTimer);
  assetsTimer = setTimeout(() => {
    assetsTimer = null;
    if (isLeftOpen()) renderAssets({ skipRefresh: true, auto: true });
  }, 140);
}

function scheduleInspectorRender() {
  if (!isRightOpen()) return;
  if (inspectorTimer) clearTimeout(inspectorTimer);
  inspectorTimer = setTimeout(() => {
    inspectorTimer = null;
    if (isRightOpen()) renderInspector({ auto: true });
  }, 100);
}

function syncLayoutMode() {
  const narrow = window.innerWidth < 1180;
  document.body.dataset.layout = narrow ? 'narrow' : 'wide';
}

function bindOnce() {
  if (inited) return;
  inited = true;

  const tabs = $('#assetsTabs');
  if (tabs) {
    tabs.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-tab]');
      if (!btn) return;
      const key = btn.dataset.tab;
      if (!['canvas', 'all', 'subjects'].includes(key)) return;
      S.assetsTab = key;
      syncAssetTabs();
      renderAssets();
      bus.emit(EV.PANEL_CHANGED, { leftOpen: S.leftOpen, rightOpen: S.rightOpen, assetsTab: S.assetsTab, agentOpen: S.agentOpen });
    });
  }
  syncLayoutMode();
  window.addEventListener('resize', syncLayoutMode, { passive: true });

  bus.on(EV.SELECTION_CHANGED, () => {
    if (isRightOpen()) renderInspector({ force: true });
    scheduleAssetsRender();
  });
  bus.on(EV.CANVAS_CHANGED, () => {
    scheduleInspectorRender();
    scheduleAssetsRender();
  });
  bus.on(EV.CANVAS_LOADED, () => {
    if (isLeftOpen()) renderAssets({ skipRefresh: true });
    if (isRightOpen()) renderInspector({ force: true });
  });
  bus.on(EV.TASKS_UPDATED, () => {
    if (isRightOpen()) renderTasks();
  });
}

/* ── 对外接口 ── */

const panelsApi = {
  renderAssets,
  renderInspector,
  renderTasks,
  openAddMenu,
  closeAddMenu,
  toggleAddMenu(screenX, screenY, worldPos) {
    const menu = $('#addMenu');
    if (menu && !menu.classList.contains('hidden')) { closeAddMenu(); return false; }
    openAddMenu(screenX, screenY, worldPos);
    return true;
  },
  openHelp,
  toggleLeft(force) { return callLayout('toggleLeft', force); },
  toggleRight(force) { return callLayout('toggleRight', force); },
};

M.panels = panelsApi;

export { renderAssets, renderInspector, renderTasks };

export function initPanels() {
  M.panels = panelsApi;
  bindOnce();
  syncAssetTabs();
  syncLayoutMode();
  return M.panels;
}

export default initPanels;