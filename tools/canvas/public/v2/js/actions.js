/* HeronBo 画布 v2 公共底座：动作层（节点/连线/保存/生成确认/任务/模板/AI） */
import {
  S, M, bus, EV, api, uid, clamp, esc, toast, openModal, openConfirm, icon, closeAllModals, plainText, modelById, defaultModelFor, normalizeNodeParams, nodeSizeForRatio, getActiveAsset, nodeAssets, collectUpstreamRefs,
} from './core.js';
import { UiPrefs } from './ui-prefs.js';

const VALID_KINDS = new Set(['image', 'video', 'audio', 'upload', 'text', 'subject']);
const ACTIVE_TASK_STATES = new Set(['queued', 'running', 'downloading']);

let _saveTimer = null;
let _saveChain = Promise.resolve();
let _queuedFullSave = false;
let _cleanEdges = [];
let _cleanNodeIds = new Set();
let _baseUpdatedAt = 0;
let _docRev = 0;
let _nodeDrafts = new Map(); // 每个节点的草稿暂存，切节点不丢未保存输入
let _taskTimer = null;
let _pollingBusy = false;
let _listEndpointMissing = false;
let _lastListTryAt = 0;
let _cancelledTaskIds = new Set();

/* ── 节点数据规整 ── */

function normalizeAsset(a) {
  if (!a || !a.id) return null;
  return {
    id: String(a.id),
    kind: a.kind === 'video' ? 'video' : (a.kind === 'audio' ? 'audio' : 'image'),
    w: Number(a.w) || 0,
    h: Number(a.h) || 0,
    duration: Number(a.duration) || 0,
    coverId: String(a.coverId || ''),
    previewId: String(a.previewId || ''),
    name: String(a.name || ''),
    bytes: Number(a.bytes) || 0,
    mime: String(a.mime || ''),
  };
}

export function normalizeNode(raw = {}) {
  const rawAssets = (Array.isArray(raw.assets) ? raw.assets : []).map(normalizeAsset).filter(Boolean).slice(0, 24);
  const hasImageAsset = rawAssets.some((a) => a.kind === 'image');
  const hasVideoAsset = rawAssets.some((a) => a.kind === 'video');
  const firstAudio = rawAssets.find((a) => a.kind === 'audio');
  let kind = VALID_KINDS.has(raw.kind) ? raw.kind : 'image';
  // 旧画布把音频塞进了图片卡：里面没有图片或视频时自动纠正为音频卡
  if (kind !== 'audio' && kind !== 'text' && kind !== 'video' && firstAudio && !hasImageAsset && !hasVideoAsset) {
    kind = 'audio';
  }
  const isAudio = kind === 'audio';
  const params = isAudio
    ? { ratio: 'auto' }
    : (kind === 'image' || kind === 'video')
      ? normalizeNodeParams({ ...(raw.params || {}), ...(raw.ratio && raw.ratio !== '1:1' && !raw.params?.ratio ? { ratio: raw.ratio } : {}) }, kind === 'video' ? 'video' : 'image')
      : { ...(raw.params || {}) };
  const ratio = isAudio ? 'auto' : String(raw.ratio || params.ratio || 'auto');
  const defaultSize = isAudio ? { w: 340, h: 216 } : nodeSizeForRatio(ratio, Number(raw.w) || 320, kind);
  const assets = isAudio ? (firstAudio ? [firstAudio] : rawAssets.filter((a) => a.kind === 'audio')) : rawAssets;
  const activeAssetId = isAudio
    ? (assets[0]?.id || '')
    : (assets.some((a) => a.id === raw.activeAssetId) ? String(raw.activeAssetId) : (assets[0]?.id || ''));
  return {
    id: String(raw.id || uid('n')),
    kind,
    title: String(raw.title || defaultTitleFor(kind)).slice(0, 60),
    x: Math.round(Number(raw.x) || 0),
    y: Math.round(Number(raw.y) || 0),
    w: isAudio ? Math.round(clamp(Number(raw.w) || defaultSize.w, 280, 560)) : Math.round(clamp(Number(raw.w) || defaultSize.w, 220, 560)),
    h: isAudio ? Math.round(clamp(Number(raw.h) || defaultSize.h, 176, 300)) : Math.round(clamp(Number(raw.h) || defaultSize.h, 160, 900)),
    prompt: String(raw.prompt || '').slice(0, 8000),
    text: String(raw.text || '').slice(0, 8000),
    ratio,
    params,
    assets,
    activeAssetId,
    subjectIds: isAudio ? [] : (Array.isArray(raw.subjectIds) ? raw.subjectIds.map(String).slice(0, 6) : []),
    subjectId: isAudio ? '' : String(raw.subjectId || ''),
    status: isAudio ? (assets.length ? 'done' : 'idle') : (['idle', 'queued', 'running', 'error', 'done'].includes(raw.status) ? raw.status : 'idle'),
    statusText: plainText(String(raw.statusText || '')),
    usageCostText: String(raw.usageCostText || '').slice(0, 120),
    builtinItemId: String(raw.builtinItemId || ''),
    tool: String(raw.tool || ''),
    projectTag: String(raw.projectTag || ''),
  };
}

function defaultTitleFor(kind) {
  if (kind === 'video') return '视频节点';
  if (kind === 'audio') return '音频素材';
  if (kind === 'text') return '文本便签';
  if (kind === 'subject') return '角色主体';
  if (kind === 'upload') return '上传素材';
  return '图片节点';
}

function cloneDocSlice() {
  return JSON.parse(JSON.stringify({
    nodes: S.doc?.nodes || [],
    edges: S.doc?.edges || [],
    sel: Array.from(S.sel || []),
    selEdge: S.selEdge || null,
  }));
}

function setSaveState(state) {
  S.saveState = state;
  bus.emit(EV.SAVE_STATE, { state });
}

function syncHistoryButtons() {
  const u = document.getElementById('btnUndo');
  const r = document.getElementById('btnRedo');
  if (u) u.disabled = S.history.length === 0;
  if (r) r.disabled = S.future.length === 0;
}

function centerWorldPos(offsetIndex = 0) {
  if (M.viewport?.screenToWorld) {
    const base = M.viewport.screenToWorld(window.innerWidth / 2, window.innerHeight * 0.38);
    const stagger = (offsetIndex % 6) * 28 - 60;
    return { x: Math.round(base.x - 160 + stagger), y: Math.round(base.y - 120 + (offsetIndex % 4) * 24) };
  }
  return { x: Math.round(-S.view.x / S.view.scale + window.innerWidth / (2 * S.view.scale) - 160) + (offsetIndex % 5) * 28, y: Math.round(-S.view.y / S.view.scale + window.innerHeight * 0.38 / S.view.scale) };
}

/* 找一个不压现有节点、且在屏幕可视区内的落点；基准点本身不重叠时原样返回 */
export function findFreeWorldPos(w = 320, h = 260, basePos = null) {
  const toWorld = (sx, sy) => {
    if (M.viewport?.screenToWorld) return M.viewport.screenToWorld(sx, sy);
    const sc = Number(S.view?.scale) || 1;
    return { x: (sx - (S.view?.x || 0)) / sc, y: (sy - (S.view?.y || 0)) / sc };
  };
  const sc = Number(S.view?.scale) || 1;
  const toScreen = (wx, wy) => ({ x: wx * sc + (S.view?.x || 0), y: wy * sc + (S.view?.y || 0) });
  const nodes = (S.doc?.nodes || []);
  const pad = 18;
  const overlaps = (x, y) => nodes.some((n) => {
    const nw = Number(n.w) || 300, nh = Number(n.h) || 260;
    return x < n.x + nw + pad && x + w + pad > n.x && y < n.y + nh + pad && y + h + pad > n.y;
  });
  const inView = (x, y) => {
    const tl = toScreen(x, y);
    const br = toScreen(x + w, y + h);
    const maxX = window.innerWidth - (S.agentOpen ? 420 : 80) - 30;
    const minX = (S.leftOpen ? 330 : 80);
    return tl.x >= minX - 20 && br.x <= maxX && tl.y >= 74 && br.y <= window.innerHeight - 225;
  };
  const cx = window.innerWidth * 0.5 + (S.leftOpen ? 80 : 0) - (S.agentOpen ? 150 : 0);
  const cy = window.innerHeight * 0.42;
  const origin = basePos
    ? { x: Number(basePos.x) || 0, y: Number(basePos.y) || 0 }
    : (() => { const c = toWorld(cx, cy); return { x: Math.round(c.x - w / 2), y: Math.round(c.y - h / 2) }; })();

  if (!overlaps(origin.x, origin.y) && (inView(origin.x, origin.y) || basePos)) return origin;
  for (let ring = 1; ring <= 12; ring++) {
    const r = ring * 44;
    for (let step = 0; step < 16; step++) {
      const a = (Math.PI * 2 * step) / 16 + ring * 0.31;
      const x = Math.round(origin.x + Math.cos(a) * r - w * 0.2 * Math.cos(a));
      const y = Math.round(origin.y + Math.sin(a) * r * 0.72);
      if (!overlaps(x, y) && inView(x, y)) return { x, y };
    }
  }
  for (let ring = 1; ring <= 16; ring++) {
    const x = Math.round(origin.x + (ring % 4) * (w + 30) - 60);
    const y = Math.round(origin.y + Math.floor(ring / 4) * (h + 30) - 60);
    if (!overlaps(x, y)) return { x, y };
  }
  return origin;
}

/* ── 模型与原生状态 ── */

export async function loadModels({ force = false } = {}) {
  try {
    const data = await api('/api/models' + (force ? '?force=1' : ''));
    S.models = Array.isArray(data.models) ? data.models : [];
    S.modelsMeta = { ...data };
    delete S.modelsMeta.models;
  } catch (err) {
    console.warn('模型列表拉取失败', err);
  }
  // 若服务端返回模型不全，兜底补齐 11 个模型基础配置，保证模型下拉永远有完整豆包模型
  const requiredIds = ['seedream_5.5', 'seedream_5.0_pro', 'seedream_5.0_flash', 'seedream_4.5', 'seedance_2.6', 'seedance_2.6_flash', 'seedance_2.5', 'seedance_2.5_flash', 'seedance_2.0', 'seedance_2.0_fast', 'seedance_2.0_mini'];
  if (!S.models.length || !requiredIds.every((id) => S.models.some((m) => m.id === id))) {
    try {
      const fb = await fetch('./models_fallback.json', { cache: 'no-store' }).then((r) => r.ok ? r.json() : null).catch(() => null);
      const fbList = Array.isArray(fb) ? fb : (fb && Array.isArray(fb.models) ? fb.models : null);
      if (fbList && fbList.length) {
        const merged = [];
        for (const base of fbList) {
          const found = S.models.find((m) => m.id === base.id);
          merged.push(found ? { ...base, ...found, ratios: found.ratios?.length ? found.ratios : base.ratios, qualities: found.qualities?.length ? found.qualities : base.qualities } : { ...base, providerLabel: '豆包' });
        }
        for (const m of S.models) if (!merged.some((x) => x.id === m.id) && m.id !== 'seedream_4.0') merged.push(m);
        S.models = merged;
      }
    } catch {}
  }
  S.models = S.models.filter((m) => m.id !== 'seedream_4.0');
  bus.emit(EV.MODELS_UPDATED, { models: S.models });
  return S.models;
}

export async function refreshNativeStatus({ refreshModels = false } = {}) {
  try {
    const data = await api('/api/native/status' + (refreshModels ? '?refreshModels=1' : ''), { timeoutMs: 20000 });
    S.nativeStatus = { ...(S.nativeStatus || {}), ...data, message: plainText(data.message || '') };
  } catch (err) {
    S.nativeStatus = { ...S.nativeStatus, ok: false, state: 'unavailable', message: plainText(err.message || '暂时没查到豆包连接状态') };
  }
  bus.emit(EV.NATIVE_STATUS, S.nativeStatus);
  return S.nativeStatus;
}

/* ── 画布 CRUD 与保存 ── */

export async function refreshCanvases() {
  const data = await api('/api/canvases');
  S.canvases = Array.isArray(data.canvases) ? data.canvases : [];
  return S.canvases;
}

function _edgeSig(e) {
  return `${e.from}->${e.to}`;
}

function _setCleanBaseline(edges, nodes) {
  _cleanEdges = (Array.isArray(edges) ? edges : [])
    .filter((e) => e && e.from && e.to)
    .map((e) => ({ id: String(e.id || ''), from: String(e.from), to: String(e.to) }));
  _cleanNodeIds = new Set((Array.isArray(nodes) ? nodes : []).filter(Boolean).map((n) => String(n.id)));
}

/* 三路合并连线：本地改动优先；上次同步过而本地现在没有的边说明是本地刚删的，远端还没收到删除，不能复活；远端新增的边照常合进来 */
function _mergeEdgesThreeWay(localEdges, remoteEdges, validNodeIds = null) {
  const merged = (Array.isArray(localEdges) ? localEdges : [])
    .filter((e) => e && e.id && e.from && e.to)
    .map((e) => ({ id: String(e.id), from: String(e.from), to: String(e.to) }));
  const seen = new Set(merged.map(_edgeSig));
  const baseSigs = new Set(_cleanEdges.map(_edgeSig));
  for (const re of (Array.isArray(remoteEdges) ? remoteEdges : [])) {
    if (!re || !re.id || !re.from || !re.to) continue;
    const sig = _edgeSig(re);
    if (seen.has(sig) || baseSigs.has(sig)) continue;
    merged.push({ id: String(re.id), from: String(re.from), to: String(re.to) });
    seen.add(sig);
  }
  return validNodeIds ? merged.filter((e) => validNodeIds.has(e.from) && validNodeIds.has(e.to)) : merged;
}

function _hasLocalUnsaved() {
  return Boolean(S.saveState === 'dirty' || S.saveState === 'saving' || _queuedFullSave || _saveTimer);
}

async function _syncDocFromServer({ keepView = true, emitLoad = false } = {}) {
  if (!S.doc?.id) return;
  const data = await api('/api/canvases/' + encodeURIComponent(S.doc.id));
  const remote = data.canvas;
  if (!remote) return;
  const localNodesMap = new Map((S.doc.nodes || []).map((n) => [n.id, n]));
  const isDirty = _hasLocalUnsaved();
  const mergedNodes = [];
  for (const rn of (remote.nodes || [])) {
    if (isDirty && _cleanNodeIds.has(String(rn?.id)) && !localNodesMap.has(String(rn?.id))) continue;
    const nn = normalizeNode(rn);
    const ln = localNodesMap.get(nn.id);
    if (ln && isDirty) {
      mergedNodes.push({ ...ln, assets: nn.assets, activeAssetId: nn.activeAssetId, status: nn.status, statusText: nn.statusText });
    } else {
      mergedNodes.push(nn);
    }
  }
  const remoteIds = new Set(mergedNodes.map((n) => n.id));
  if (isDirty) {
    for (const ln of S.doc.nodes || []) if (!remoteIds.has(ln.id)) mergedNodes.push(ln);
  }
  const mergedNodeIds = new Set(mergedNodes.map((n) => n.id));
  const mergedEdges = _mergeEdgesThreeWay(S.doc.edges, remote.edges, mergedNodeIds);
  S.doc = {
    ...S.doc,
    ...remote,
    title: remote.title || S.doc.title,
    nodes: mergedNodes,
    edges: mergedEdges,
    updatedAt: !isDirty && remote.updatedAt ? remote.updatedAt : S.doc.updatedAt,
  };
  if (!isDirty) {
    _setCleanBaseline(mergedEdges, mergedNodes);
    _baseUpdatedAt = Number(remote.updatedAt) || _baseUpdatedAt;
  }
  if (!keepView) {
    S.view = { ...(remote.viewport || S.view) };
  }
  bus.emit(emitLoad ? EV.CANVAS_LOADED : EV.CANVAS_CHANGED, { doc: S.doc, structural: true });
}

export async function syncDocFromServer(opts = {}) {
  await _syncDocFromServer({ keepView: true, ...opts });
}

export async function openCanvas(canvasId, opts = {}) {
  if (!canvasId) return null;
  if (S.doc && opts.skipFlush !== true && _hasLocalUnsaved()) {
    if (_saveTimer) { clearTimeout(_saveTimer); _saveTimer = null; }
    await saveNow().catch(() => {});
  }
  _flushActiveDraft();
  const data = await api('/api/canvases/' + encodeURIComponent(canvasId));
  const canvas = data.canvas;
  if (!canvas) throw new Error('这张画布不存在或已经被删了');
  const nodes = (canvas.nodes || []).map(normalizeNode);
  S.doc = {
    ...canvas,
    nodes,
    edges: Array.isArray(canvas.edges) ? canvas.edges : [],
    viewport: canvas.viewport && Number.isFinite(Number(canvas.viewport.scale)) ? canvas.viewport : null,
  };
  _setCleanBaseline(S.doc.edges, nodes);
  _baseUpdatedAt = Number(canvas.updatedAt) || Date.now();
  S.sel = new Set();
  S.selEdge = null;
  S.history = [];
  S.future = [];
  _nodeDrafts = new Map();
  syncHistoryButtons();
  setSaveState('saved');
  S.activeTasks.clear();
  bus.emit(EV.TASKS_UPDATED, { tasks: [] });

  const pv = (UiPrefs.get('views', {}) || {})[canvasId];
  const usePrefView = pv && Number(pv.scale) > 0;
  const validView = !usePrefView && S.doc.viewport && Number(S.doc.viewport.scale) > 0;
  S.view = usePrefView
    ? { x: Number(pv.x) || 0, y: Number(pv.y) || 0, scale: clamp(Number(pv.scale), 0.15, 2.5) }
    : validView
      ? { x: Number(S.doc.viewport.x) || 0, y: Number(S.doc.viewport.y) || 0, scale: clamp(Number(S.doc.viewport.scale), 0.15, 2.5) }
      : { x: Math.round(window.innerWidth / 2 - 160), y: Math.round(window.innerHeight / 2 - 140), scale: 1 };
  S.composerTargetId = null;
  S.composerDraft.kind = S.composerDraft.kind || 'image';
  S.composerDraft.params = normalizeNodeParams(S.composerDraft.params, S.composerDraft.kind);

  try {
    const u = new URL(location.href);
    u.searchParams.set('canvas', S.doc.id);
    history.replaceState(null, '', u.toString());
  } catch {}
  document.title = (S.doc.title || 'HeronBo') + ' · HeronBo 画布';

  bus.emit(EV.CANVAS_LOADED, { doc: S.doc });
  bus.emit(EV.VIEW_CHANGED, { view: S.view });
  bus.emit(EV.CANVAS_CHANGED, { structural: true });
  bus.emit(EV.SELECTION_CHANGED, { ids: [] });
  refreshSubjects().catch(() => {});
  refreshAssets().catch(() => {});
  startTaskPolling();
  rememberProjectCanvas();
  return S.doc;
}

export async function createCanvas(title = '未命名画布', meta = {}) {
  const body = { title: String(title || '未命名画布').slice(0, 60) };
  if (meta.projectId) body.projectId = String(meta.projectId);
  if (meta.projectName) body.projectName = String(meta.projectName);
  if (meta.version !== undefined && meta.version !== null) body.version = String(meta.version);
  const data = await api('/api/canvases', { method: 'POST', body });
  const canvas = data.canvas;
  await refreshCanvases().catch(() => {});
  if (canvas?.id) await openCanvas(canvas.id);
  return canvas;
}

export async function renameCanvas(title, canvasId) {
  const targetId = canvasId || (S.doc && S.doc.id);
  if (!targetId) return;
  const clean = String(title || '').trim().slice(0, 60) || '未命名画布';
  if (!S.doc || S.doc.id === targetId) {
    S.doc.title = clean;
    document.title = clean + ' · HeronBo 画布';
    markDirty();
    await saveNow().catch(() => {});
  } else {
    await api('/api/canvases/' + encodeURIComponent(targetId), { method: 'PUT', body: { title: clean } });
  }
  await refreshCanvases().catch(() => {});
  bus.emit(EV.CANVAS_META_CHANGED, { id: targetId });
}

export async function deleteCanvas(canvasId) {
  const id = canvasId || S.doc?.id;
  if (!id) return false;
  const known = (S.canvases || []).find((c) => c.id === id);
  const label = (S.doc && S.doc.id === id) ? S.doc.title : (known ? known.title : '这张画布');
  const ok = await openConfirm({
    title: '删掉这张画布？',
    summaryRows: [['要删的画布', label]],
    note: '只会删掉这张画布的卡片和连线布局，已经生成好的图片和视频还留在素材库里。',
    confirmText: '删除画布',
    cancelText: '留着',
  });
  if (!ok) return false;
  await api('/api/canvases/' + encodeURIComponent(id), { method: 'DELETE' });
  await refreshCanvases();
  if (S.doc && S.doc.id === id) {
    if (S.canvases.length) await openCanvas(S.canvases[0].id);
    else await createCanvas('我的第一张画布');
  }
  bus.emit(EV.CANVAS_META_CHANGED, { id });
  toast('画布已删掉', 'ok');
  return true;
}

export async function duplicateCanvas(canvasId) {
  const id = canvasId || S.doc?.id;
  if (!id) return null;
  let src;
  if (S.doc && S.doc.id === id) src = JSON.parse(JSON.stringify({ ...S.doc, nodes: S.doc.nodes, edges: S.doc.edges }));
  else src = (await api('/api/canvases/' + encodeURIComponent(id))).canvas;
  const body = { title: (src.title || '画布') + ' 副本' };
  if (src.projectId) body.projectId = src.projectId;
  if (src.projectName) body.projectName = src.projectName;
  if (src.version !== undefined && src.version !== null) body.version = src.version;
  const created = await api('/api/canvases', { method: 'POST', body });
  const newId = created.canvas.id;
  const idMap = new Map();
  const nodes = (src.nodes || []).map((n) => {
    const copy = normalizeNode({ ...n, id: uid('n') });
    idMap.set(n.id, copy.id);
    return copy;
  });
  const edges = (src.edges || [])
    .filter((e) => idMap.has(e.from) && idMap.has(e.to))
    .map((e) => ({ id: uid('e'), from: idMap.get(e.from), to: idMap.get(e.to) }));
  await api('/api/canvases/' + encodeURIComponent(newId), { method: 'PUT', body: { title: created.canvas.title, nodes, edges, viewport: src.viewport || S.view } });
  await refreshCanvases();
  await openCanvas(newId);
  toast('已复制一张新画布', 'ok');
  return newId;
}

function _scheduleSaveTimer(delay = 900) {
  if (_saveTimer) clearTimeout(_saveTimer);
  _saveTimer = setTimeout(() => {
    _saveTimer = null;
    saveNow().catch((err) => {
      setSaveState('error');
      toast('自动保存没成功：' + plainText(err.message || ''), 'bad');
    });
  }, delay);
}

export function markDirty() {
  if (!S.doc) return;
  _docRev++;
  setSaveState('dirty');
  _scheduleSaveTimer(900);
}

function _buildSavePayload(docId) {
  const nodes = (S.doc.nodes || []).map((n) => ({
    ...n,
    ratio: n.kind === 'audio' ? 'auto' : (n.ratio || n.params?.ratio || 'auto'),
    params: n.kind === 'audio' ? { ratio: 'auto' } : { ...(n.params || {}), ratio: n.params?.ratio || n.ratio || 'auto' },
    activeAssetId: n.activeAssetId || nodeAssets(n)[0]?.id || '',
  }));
  const edges = (S.doc.edges || [])
    .filter((e) => e && e.id && e.from && e.to)
    .map((e) => ({ id: String(e.id), from: String(e.from), to: String(e.to) }));
  return {
    title: S.doc.title,
    nodes,
    edges,
    viewport: { ...S.view },
    baseUpdatedAt: _baseUpdatedAt || Number(S.doc.updatedAt) || 0,
  };
}

function _afterSaveSucceeded(sentPayload, res, sentRev) {
  const nowTs = Number(res && res.updatedAt) || Date.now();
  _baseUpdatedAt = nowTs;
  _setCleanBaseline(sentPayload.edges, sentPayload.nodes);
  if (S.doc) S.doc.updatedAt = nowTs;
  if (_docRev === sentRev) {
    setSaveState('saved');
  } else {
    // 保存途中本地又有改动：保持 dirty 并补排保存，绝不漏存新改动
    setSaveState('dirty');
    _scheduleSaveTimer(350);
  }
}

export function saveNow({ onlyViewport = false } = {}) {
  if (!S.doc) return Promise.resolve();
  if (onlyViewport && S.saveState !== 'dirty' && !_queuedFullSave && !_saveTimer) {
    const docId = S.doc.id;
    _saveChain = _saveChain.catch(() => {}).then(async () => {
      try {
        const res = await api('/api/canvases/' + encodeURIComponent(docId), { method: 'PUT', body: { viewport: { ...S.view } } });
        if (res && res.updatedAt) _baseUpdatedAt = Number(res.updatedAt) || _baseUpdatedAt;
      } catch {}
    });
    return _saveChain;
  }
  // 队列里已有一个全量保存未执行完时直接复用，轮到它跑时会抓最新状态，绝不把入队时的旧快照再写一遍
  if (_queuedFullSave) return _saveChain;
  _queuedFullSave = true;
  if (_saveTimer) { clearTimeout(_saveTimer); _saveTimer = null; }
  const docId = S.doc.id;
  setSaveState('saving');
  const runTask = _saveChain.catch(() => {}).then(async () => {
    try {
      if (!S.doc || S.doc.id !== docId) return;
      const payload = _buildSavePayload(docId);
      const sentRev = _docRev;
      try {
        const res = await api('/api/canvases/' + encodeURIComponent(docId), { method: 'PUT', body: payload });
        if (S.doc && S.doc.id === docId) _afterSaveSucceeded(payload, res, sentRev);
      } catch (err) {
        if (err && err.status === 409 && S.doc && S.doc.id === docId) {
          // 别处先改了画布：拉最新内容跟本地改动做合并后再发，不拿旧快照盖掉本地刚删的线
          const fresh = await api('/api/canvases/' + encodeURIComponent(docId));
          const fc = fresh && fresh.canvas;
          if (fc) {
            const localMap = new Map((S.doc.nodes || []).map((n) => [n.id, n]));
            const mergedNodes = (fc.nodes || []).map((rn) => {
              const nn = normalizeNode(rn);
              const ln = localMap.get(nn.id);
              return ln ? { ...ln, assets: nn.assets, activeAssetId: nn.activeAssetId, status: nn.status, statusText: nn.statusText } : nn;
            });
            const rIds = new Set(mergedNodes.map((n) => n.id));
            for (const ln of (S.doc.nodes || [])) if (!rIds.has(ln.id) && !_cleanNodeIds.has(String(ln.id))) mergedNodes.push(ln);
            const mIds = new Set(mergedNodes.map((n) => n.id));
            S.doc.nodes = mergedNodes;
            S.doc.edges = _mergeEdgesThreeWay(S.doc.edges, fc.edges, mIds);
            _baseUpdatedAt = Number(fc.updatedAt) || Date.now();
            const payload2 = _buildSavePayload(docId);
            const sentRev2 = _docRev;
            const res2 = await api('/api/canvases/' + encodeURIComponent(docId), { method: 'PUT', body: payload2 });
            _afterSaveSucceeded(payload2, res2, sentRev2);
            bus.emit(EV.CANVAS_CHANGED, { structural: true });
          }
          return;
        }
        throw err;
      }
    } catch (err) {
      setSaveState('error');
      throw err;
    } finally {
      _queuedFullSave = false;
    }
  });
  _saveChain = runTask.catch(() => {});
  return runTask;
}

window.addEventListener('beforeunload', () => {
  if (S.doc && S.saveState === 'dirty' && TOKEN_PLACEHOLDER_OK()) {
    try {
      const u = apiUrlLocal('/api/canvases/' + S.doc.id);
      const blob = new Blob([JSON.stringify({ title: S.doc.title, nodes: S.doc.nodes, edges: S.doc.edges, viewport: S.view, baseUpdatedAt: _baseUpdatedAt || S.doc.updatedAt || 0 })], { type: 'application/json' });
      if (navigator.sendBeacon) {
        // sendBeacon 不支持自定义 header，走隐藏 fetch keepalive 带 token
        fetch(u, { method: 'PUT', headers: { 'Content-Type': 'application/json', 'x-canvas-token': S.token }, body: blob, keepalive: true }).catch(() => {});
      }
    } catch {}
  }
});

function TOKEN_PLACEHOLDER_OK() { return Boolean(S.token && S.token !== '__TOKEN_VALUE__'); }
function apiUrlLocal(p) { return (location.pathname.startsWith('/canvas') ? '/canvas' : '') + p; }

/* ── 撤销 / 重做 ── */

export function pushHistory() {
  if (!S.doc) return;
  S.history.push(cloneDocSlice());
  if (S.history.length > 40) S.history.shift();
  S.future = [];
  syncHistoryButtons();
}

export function undo() {
  if (!S.doc || !S.history.length) return false;
  S.future.push(cloneDocSlice());
  const prev = S.history.pop();
    S.doc.nodes = prev.nodes.map(normalizeNode);
    S.doc.edges = prev.edges;
  const prevSel = Array.isArray(prev.sel) ? prev.sel : Array.from(S.sel);
  S.sel = new Set(prevSel.filter((id) => S.doc.nodes.some((n) => n.id === id)));
  S.selEdge = prev.selEdge && S.doc.edges.some((e) => e.id === prev.selEdge) ? prev.selEdge : null;
  syncHistoryButtons();
  markDirty();
  bus.emit(EV.CANVAS_CHANGED, { structural: true });
  bus.emit(EV.SELECTION_CHANGED, { ids: Array.from(S.sel) });
  return true;
}

export function redo() {
  if (!S.doc || !S.future.length) return false;
  S.history.push(cloneDocSlice());
  const next = S.future.pop();
    S.doc.nodes = next.nodes.map(normalizeNode);
    S.doc.edges = next.edges;
  const nextSel = Array.isArray(next.sel) ? next.sel : Array.from(S.sel);
  S.sel = new Set(nextSel.filter((id) => S.doc.nodes.some((n) => n.id === id)));
  S.selEdge = next.selEdge && S.doc.edges.some((e) => e.id === next.selEdge) ? next.selEdge : null;
  syncHistoryButtons();
  markDirty();
  bus.emit(EV.CANVAS_CHANGED, { structural: true });
  bus.emit(EV.SELECTION_CHANGED, { ids: Array.from(S.sel) });
  return true;
}

/* ── 选中与草稿切换 ── */

function _stashCurrentDraft() {
  if (!S.composerTargetId) return;
  _nodeDrafts.set(S.composerTargetId, JSON.parse(JSON.stringify(S.composerDraft)));
}

function _flushActiveDraft() {
  if (!S.composerTargetId || !S.doc) return;
  const node = S.doc.nodes.find((n) => n.id === S.composerTargetId);
  if (!node) return;
  if (typeof S.composerDraft.prompt === 'string' && S.composerDraft.prompt !== node.prompt) {
    node.prompt = S.composerDraft.prompt.slice(0, 8000);
    markDirty();
  }
  if (S.composerDraft.params && (node.kind === 'image' || node.kind === 'video')) {
    node.params = { ...(node.params || {}), ...S.composerDraft.params };
    if (node.params.ratio) node.ratio = node.params.ratio;
  }
}

export function switchComposerTarget(nodeId, { keepDraft = true } = {}) {
  const same = S.composerTargetId === nodeId;
  if (!same) {
    _flushActiveDraft();
    _stashCurrentDraft();
  }
  S.composerTargetId = nodeId || null;
  if (!nodeId) {
    if (!same && !keepDraft) {
      S.composerDraft = { kind: S.composerDraft.kind || 'image', prompt: '', refAssetIds: [], subjectIds: [], params: normalizeNodeParams({}, S.composerDraft.kind || 'image') };
    }
  } else {
    const node = S.doc?.nodes.find((n) => n.id === nodeId);
    if (node) {
      const cached = _nodeDrafts.get(nodeId);
      if (cached) {
        S.composerDraft = JSON.parse(JSON.stringify(cached));
      } else {
        const k = node.kind === 'video' ? 'video' : 'image';
        S.composerDraft = {
          kind: k,
          prompt: node.prompt || '',
          refAssetIds: Array.isArray(node.refAssetIds) ? [...node.refAssetIds] : [],
          subjectIds: Array.isArray(node.subjectIds) ? [...node.subjectIds] : [],
          params: normalizeNodeParams(node.params || {}, k),
        };
      }
    }
  }
  M.composer?.refresh?.();
}

export function selectNodes(ids, { additive = false } = {}) {
  const arr = Array.isArray(ids) ? ids : (ids ? [ids] : []);
  if (!additive) S.sel = new Set(arr);
  else {
    for (const id of arr) {
      if (S.sel.has(id)) S.sel.delete(id);
      else S.sel.add(id);
    }
  }
  S.selEdge = null;
  bus.emit(EV.SELECTION_CHANGED, { ids: Array.from(S.sel) });
}

export function clearSelection() {
  if (!S.sel.size && !S.selEdge) return;
  S.sel.clear();
  S.selEdge = null;
  bus.emit(EV.SELECTION_CHANGED, { ids: [] });
}

bus.on(EV.SELECTION_CHANGED, () => {
  if (S.sel.size === 1) {
    const id = Array.from(S.sel)[0];
    const n = S.doc?.nodes.find((x) => x.id === id);
    if (n && (n.kind === 'image' || n.kind === 'video' || n.kind === 'upload')) {
      if (S.composerTargetId !== id) switchComposerTarget(id);
      return;
    }
  }
  if (S.composerTargetId) {
    // 取消选择节点时保留当前草稿内容作为新建草稿，不强制清空，方便接着写
    _stashCurrentDraft();
    S.composerTargetId = null;
    M.composer?.refresh?.();
  }
});

/* ── 节点与连线变更 ── */

export function addNode(kindOrPartial = 'image', opts = {}) {
  if (!S.doc) return null;
  if (opts.history !== false) pushHistory();
  const { history: _hist, ...cleanOpts } = opts;
  const partial = typeof kindOrPartial === 'string' ? { ...cleanOpts, kind: kindOrPartial } : { ...kindOrPartial, ...cleanOpts };
  let kind = VALID_KINDS.has(partial.kind) ? partial.kind : 'image';
  if (kind !== 'audio' && partial.params && partial.params.model) {
    const m = modelById(partial.params.model);
    if (m && m.kind) kind = m.kind === 'video' ? 'video' : 'image';
  }
  const ratio = kind === 'audio' ? 'auto' : (partial.ratio || partial.params?.ratio || (kind === 'video' ? '9:16' : 'auto'));
  const size = kind === 'audio' ? { w: 340, h: 216 } : nodeSizeForRatio(ratio, partial.w || 320, kind);
  const nodeW = partial.w || size.w;
  const nodeH = partial.h || size.h;
  const explicitXY = partial.x !== undefined && partial.y !== undefined;
  const rawPos = explicitXY
    ? { x: partial.x, y: partial.y }
    : (opts.position || S.railWorldPos || null);
  S.railWorldPos = null;
  const pos = findFreeWorldPos(nodeW, nodeH, rawPos);
  const node = normalizeNode({
    kind,
    title: partial.title || defaultTitleFor(kind),
    x: Math.round(Number(pos.x) || 0),
    y: Math.round(Number(pos.y) || 0),
    w: nodeW,
    h: nodeH,
    prompt: partial.prompt || '',
    text: partial.text || '',
    ratio,
    params: { ...(partial.params || {}), ratio },
    assets: partial.assets || [],
    activeAssetId: partial.activeAssetId || '',
    subjectIds: partial.subjectIds || (partial.subjectId ? [partial.subjectId] : []),
    subjectId: partial.subjectId || '',
    status: partial.status || 'idle',
    statusText: partial.statusText || '',
  });
  if (partial.id && /^[A-Za-z0-9_-]{4,60}$/.test(String(partial.id))) node.id = String(partial.id);
  S.doc.nodes.push(node);
  markDirty();
  bus.emit(EV.CANVAS_CHANGED, { structural: true });
  if (opts.select !== false) selectNodes([node.id]);
  return node;
}

export function updateNode(nodeId, patch = {}, opts = {}) {
  if (!S.doc) return null;
  const node = S.doc.nodes.find((n) => n.id === nodeId);
  if (!node) return null;
  if (opts.history !== false) pushHistory();
  const next = { ...node, ...patch };
  if (patch.params) next.params = { ...(node.params || {}), ...patch.params };
  if (patch.assets) {
    next.assets = patch.assets.map(normalizeAsset).filter(Boolean).slice(0, 24);
    if (!next.assets.some((a) => a.id === next.activeAssetId)) next.activeAssetId = next.assets[0]?.id || '';
  }
  if (next.ratio && next.kind === 'image' || next.ratio && next.kind === 'video') {
    next.params.ratio = next.ratio;
    if (!opts.keepSize) {
      const sz = nodeSizeForRatio(next.ratio, node.w, next.kind);
      if (!patch.w) next.w = sz.w;
      next.h = sz.h;
    }
  }
  const clean = normalizeNode(next);
  const idx = S.doc.nodes.findIndex((n) => n.id === nodeId);
  S.doc.nodes[idx] = clean;
  // hbDraftSyncPatched：外部（详情面板等）改提示词/参数时同步生成坞草稿与缓存，防止切走时被旧草稿回写覆盖
  if (typeof patch.prompt === 'string' || patch.params || typeof patch.ratio === 'string') {
    if (S.composerTargetId === nodeId) {
      if (typeof patch.prompt === 'string') S.composerDraft.prompt = patch.prompt;
      if (clean.params) S.composerDraft.params = { ...(S.composerDraft.params || {}), ...clean.params };
      if (opts.syncComposer !== false) M.composer?.refresh?.();
    }
    const cached = typeof _nodeDrafts !== 'undefined' && _nodeDrafts instanceof Map ? _nodeDrafts.get(nodeId) : null;
    if (cached) {
      if (typeof patch.prompt === 'string') cached.prompt = patch.prompt;
      if (clean.params) cached.params = { ...(cached.params || {}), ...clean.params };
    }
  }
  markDirty();
  if (opts.silent !== true) bus.emit(EV.CANVAS_CHANGED, { structural: Boolean(opts.structural), nodeIds: [nodeId] });
  else M.nodes?.refreshNode?.(nodeId);
  return clean;
}

export function removeNodes(ids, opts = {}) {
  if (!S.doc) return;
  const set = new Set(Array.isArray(ids) ? ids : [ids]);
  if (!set.size) return;
  if (opts.history !== false) pushHistory();
  S.doc.nodes = S.doc.nodes.filter((n) => !set.has(n.id));
  S.doc.edges = S.doc.edges.filter((e) => !set.has(e.from) && !set.has(e.to));
  for (const id of set) {
    S.sel.delete(id);
    if (S.composerTargetId === id) switchComposerTarget(null);
  }
  markDirty();
  bus.emit(EV.CANVAS_CHANGED, { structural: true });
  bus.emit(EV.SELECTION_CHANGED, { ids: Array.from(S.sel) });
}

export function duplicateNodes(ids) {
  if (!S.doc) return [];
  const list = Array.isArray(ids) ? ids : [ids];
  const sources = S.doc.nodes.filter((n) => list.includes(n.id));
  if (!sources.length) return [];
  pushHistory();
  const map = new Map();
  const copies = sources.map((n) => {
    const c = normalizeNode({ ...n, id: uid('n'), title: n.title + ' 副本', x: n.x + 48, y: n.y + 48 });
    map.set(n.id, c.id);
    return c;
  });
  // 复制节点之间原有的连线也一起带上
  for (const e of S.doc.edges) {
    if (map.has(e.from) && map.has(e.to)) S.doc.edges.push({ id: uid('e'), from: map.get(e.from), to: map.get(e.to) });
  }
  S.doc.nodes.push(...copies);
  markDirty();
  bus.emit(EV.CANVAS_CHANGED, { structural: true });
  selectNodes(copies.map((c) => c.id));
  return copies;
}

export function nudgeSelected(dx, dy, { recordHistory = true } = {}) {
  if (!S.doc || !S.sel.size) return false;
  const list = S.doc.nodes.filter((n) => S.sel.has(n.id));
  if (!list.length) return false;
  if (recordHistory) pushHistory();
  for (const n of list) {
    n.x = Math.round((Number(n.x) || 0) + dx);
    n.y = Math.round((Number(n.y) || 0) + dy);
  }
  markDirty();
  bus.emit(EV.CANVAS_CHANGED, { structural: false, nodeIds: list.map((n) => n.id) });
  return true;
}

// 画布内部节点剪贴板只活在内存里；复制时往系统剪贴板写一句说明，用来分辨外部后来复制的文字
let _nodeClipboard = null;
let _nodePasteSeq = 0;
let _nodeClipLabel = '';
const NODE_CLIP_LABEL_RE = /^画布卡片 ×\d+（回到画布按 Ctrl\+V 粘贴）$/;

export function copySelectedNodes() {
  if (!S.doc || !S.sel.size) return 0;
  const picked = S.doc.nodes.filter((n) => S.sel.has(n.id));
  if (!picked.length) return 0;
  const idSet = new Set(picked.map((n) => n.id));
  const innerEdges = (S.doc.edges || []).filter((e) => idSet.has(e.from) && idSet.has(e.to));
  _nodeClipboard = JSON.parse(JSON.stringify({ nodes: picked, edges: innerEdges }));
  _nodePasteSeq = 0;
  _nodeClipLabel = `画布卡片 ×${picked.length}（回到画布按 Ctrl+V 粘贴）`;
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(_nodeClipLabel).catch(() => {});
  }
  toast(`已复制 ${picked.length} 张卡片，按 Ctrl+V 粘贴`, 'info', 1800);
  return picked.length;
}

function pasteNodeCopies() {
  pushHistory();
  _nodePasteSeq += 1;
  const offset = 48 * _nodePasteSeq;
  const idMap = new Map();
  const copies = _nodeClipboard.nodes.map((raw) => {
    const nextId = uid('n');
    idMap.set(raw.id, nextId);
    return normalizeNode({
      ...raw,
      id: nextId,
      x: (Number(raw.x) || 0) + offset,
      y: (Number(raw.y) || 0) + offset,
    });
  });
  for (const e of _nodeClipboard.edges) {
    const from = idMap.get(e.from);
    const to = idMap.get(e.to);
    if (from && to && from !== to) S.doc.edges.push({ id: uid('e'), from, to });
  }
  S.doc.nodes.push(...copies);
  markDirty();
  bus.emit(EV.CANVAS_CHANGED, { structural: true });
  selectNodes(copies.map((c) => c.id));
  return { kind: 'nodes', nodes: copies };
}

function pasteTextAsNote(text, position) {
  const clean = String(text || '').replace(/\r\n/g, '\n').replace(/^\n+|\n+$/g, '');
  if (!clean.trim()) return null;
  const h = Math.min(480, Math.max(180, Math.ceil(clean.length / 20) * 26 + 70));
  const pos = position
    ? { x: Math.round(position.x - 160), y: Math.round(position.y - 24) }
    : null;
  const node = addNode('text', {
    text: clean,
    prompt: clean,
    title: '文本便签',
    w: 320,
    h,
    position: pos,
  });
  if (!node) return null;
  toast('已把粘贴的文字放进文本便签', 'ok', 1800);
  return { kind: 'text', node };
}

export function pasteFromClipboard(clipboardText = '', opts = {}) {
  if (!S.doc) return { kind: 'none' };
  const text = String(clipboardText || '');
  if (_nodeClipboard && _nodeClipboard.nodes.length && (_nodeClipLabel ? text === _nodeClipLabel : !text.trim())) {
    return pasteNodeCopies();
  }
  if (NODE_CLIP_LABEL_RE.test(text.trim())) {
    toast('卡片复制记录已失效，重新选中卡片复制吧', 'info', 2200);
    return { kind: 'none' };
  }
  const created = pasteTextAsNote(text, opts.position || null);
  return created || { kind: 'none' };
}

/* 节点连线时对外提供的参考类型：图片类节点提供图片，视频节点提供视频，音频节点提供音频 */
function _edgeNodeKind(node) {
  if (!node) return 'image';
  if (node.kind === 'audio') return 'audio';
  if (node.kind === 'text') return 'text';
  if (node.kind === 'video') return 'video';
  return 'image';
}

function _checkEdgeDirection(fromNode, toNode) {
  if (fromNode.id === toNode.id) {
    return { ok: false, code: 'self', title: '不能连给自己', sub: '把线拉到另一张卡片上', msg: '不能连给自己，把线拉到另一张卡片上吧' };
  }
  const fk = _edgeNodeKind(fromNode);
  const tk = _edgeNodeKind(toNode);
  if (tk === 'audio') {
    return { ok: false, code: 'to_audio', title: '音频卡不用往里连线', sub: '它是素材源头，拉它右边的圆点连出去', msg: '音频卡是素材源头，不用往里连线' };
  }
  if (fk === 'audio') {
    if (tk === 'video') return { ok: true };
    if (tk === 'image') {
      return { ok: false, code: 'audio_to_image', title: '图片生成用不上音频', sub: '声音要连给视频卡才能当参考', msg: '图片生成用不上音频；把这条线连到视频卡上。' };
    }
    return { ok: false, code: 'audio_to_other', title: '这张卡不接音频', sub: '把音频连给视频卡', msg: '这张卡不支持接音频，请把线连给视频卡。' };
  }
  if (fk === 'video' && tk === 'image') {
    return { ok: false, canFlip: true, code: 'video_to_image', title: '图片卡不吃视频参考', sub: '反过来连：从图片卡右边拉到视频卡', msg: '图片生成不吃视频参考' };
  }
  return { ok: true };
}

function _edgeWouldCycle(fromId, toId, ignoreEdgeId = '') {
  const edges = (S.doc?.edges || []).filter((e) => e && e.id !== ignoreEdgeId);
  const reaches = (cur, target, visited = new Set()) => {
    if (cur === target) return true;
    if (visited.has(cur)) return false;
    visited.add(cur);
    return edges.filter((e) => e.from === cur).some((e) => reaches(e.to, target, visited));
  };
  return reaches(toId, fromId);
}

function _shortNodeTitle(node, fallback) {
  const t = String(node?.title || '').trim() || fallback;
  return t.length > 10 ? t.slice(0, 10) + '…' : t;
}

/* 连线唯一预检入口：拖拽预览和 addEdge 共用同一套规则，纯函数不弹提示也不改数据 */
export function checkEdgeConnect(fromId, toId, opts = {}) {
  const autoFlip = opts.autoFlip !== false;
  const findNode = (id) => (S.doc?.nodes || []).find((n) => n.id === id) || null;
  const resultFail = (code, title, sub, msg, extra = {}) => ({
    ok: false, code, title, sub, msg: msg || (sub ? `${title}：${sub}` : title), ...extra,
  });

  if (!S.doc || !fromId || !toId) {
    return resultFail('missing', '没找到这张卡', '把线拉到画布上的卡片上再松开', '没找到要连接的卡片');
  }
  const fromNode = findNode(fromId);
  const toNode = findNode(toId);
  if (!fromNode || !toNode) {
    return resultFail('missing', '没找到这张卡', '把线拉到画布上的卡片上再松开', '没找到要连接的卡片');
  }

  const checkFinal = (fId, tId, flipped) => {
    const fN = findNode(fId);
    const tN = findNode(tId);
    const dup = (S.doc.edges || []).find((e) => e.from === fId && e.to === tId);
    if (dup) {
      return resultFail('duplicate', '这两张卡已经连过了', '想断开点连线中点的 ×，或选中按退格', '这两个节点已经连着线了，不用重复连接', {
        fromId: fId, toId: tId, flipped: Boolean(flipped), edgeId: dup.id,
      });
    }
    if (_edgeWouldCycle(fId, tId)) {
      const fName = _shortNodeTitle(fN, '这张卡');
      const tName = _shortNodeTitle(tN, '那张卡');
      return resultFail(
        'cycle',
        '下游不能倒连上游',
        `「${tName}」已经是「${fName}」的下游，倒连回去会绕成死循环`,
        '下游不能倒连上游：参考要从前面的卡流向后一张卡，倒连会绕成死循环',
        { fromId: fId, toId: tId, flipped: Boolean(flipped) },
      );
    }
    return {
      ok: true,
      code: 'ok',
      fromId: fId,
      toId: tId,
      flipped: Boolean(flipped),
      title: flipped ? '松手自动反过来连' : '松手连上参考',
      sub: flipped ? `${_shortNodeTitle(fN, '上游')} → ${_shortNodeTitle(tN, '下游')}（参考顺流方向）` : '',
      msg: '',
    };
  };

  const dir = _checkEdgeDirection(fromNode, toNode);
  if (dir.ok) return checkFinal(fromId, toId, false);

  if (dir.canFlip && autoFlip) {
    const revDir = _checkEdgeDirection(toNode, fromNode);
    if (revDir.ok) {
      return checkFinal(toId, fromId, true);
    }
  }
  return resultFail(dir.code || 'type', dir.title || '这样连不行', dir.sub || '', dir.msg || dir.title, {
    fromId, toId, flipped: false, canFlip: Boolean(dir.canFlip),
  });
}

/* 连线：方向理顺为「上游参考卡 -> 下游产出卡」，视频不能给图片当参考 */
export function addEdge(fromId, toId, opts = {}) {
  if (!S.doc || !fromId || !toId || fromId === toId) return null;
  const res = checkEdgeConnect(fromId, toId, opts);
  if (!res.ok) {
    if (opts.silent !== true) toast(res.msg || res.title || '这条连线不符合参考规则，没连上', 'bad', 3600);
    return null;
  }
  pushHistory();
  const edge = { id: uid('e'), from: String(res.fromId), to: String(res.toId) };
  S.doc.edges.push(edge);
  markDirty();
  bus.emit(EV.CANVAS_CHANGED, { structural: true });
  if (res.flipped) {
    toast('已帮你反过来连：图片给视频当参考（箭头指向收参考的卡）', 'ok', 3600);
  }
  return edge;
}

/* 多选一键批量连线：chain 从左到右依次串联，toRight 全部连向最右侧那张卡；只记一次历史，可整体撤销 */
export function connectSelectedNodes(mode = 'chain') {
  if (!S.doc || !Array.isArray(S.doc.nodes)) return { added: 0, skipped: 0 };
  const picked = S.doc.nodes.filter((n) => n && S.sel.has(n.id));
  if (picked.length < 2) {
    toast('先框选或按住 Ctrl 点选至少 2 张卡片，再一键连线', 'info', 2600);
    return { added: 0, skipped: 0 };
  }
  const sorted = picked.slice().sort((a, b) => {
    const dx = (Number(a.x) || 0) - (Number(b.x) || 0);
    if (Math.abs(dx) > 60) return dx;
    return (Number(a.y) || 0) - (Number(b.y) || 0);
  });
  const pairs = [];
  if (mode === 'toRight') {
    let target = picked[0];
    for (const n of picked) {
      if ((Number(n.x) || 0) >= (Number(target.x) || 0)) target = n;
    }
    for (const n of sorted) {
      if (n.id !== target.id) pairs.push([n.id, target.id]);
    }
  } else {
    for (let i = 0; i < sorted.length - 1; i += 1) pairs.push([sorted[i].id, sorted[i + 1].id]);
  }
  pushHistory();
  let added = 0;
  for (const [f, t] of pairs) {
    const chk = checkEdgeConnect(f, t, { autoFlip: true });
    if (!chk.ok) continue;
    S.doc.edges.push({ id: uid('e'), from: chk.fromId, to: chk.toId });
    added += 1;
  }
  if (added === 0) {
    S.history.pop();
    syncHistoryButtons();
    toast('这些卡片之间没有能新连的线（可能已连过或方向不合适）', 'info', 3000);
    return { added: 0, skipped: pairs.length };
  }
  markDirty();
  bus.emit(EV.CANVAS_CHANGED, { structural: true });
  const skipped = pairs.length - added;
  toast(skipped > 0 ? `已连好 ${added} 条线（跳过 ${skipped} 条已连或不合适的）` : `已连好 ${added} 条线`, 'ok', 3000);
  return { added, skipped };
}

export function reverseEdge(edgeId) {
  if (!S.doc || !edgeId) return false;
  const idx = S.doc.edges.findIndex((e) => e.id === edgeId);
  if (idx < 0) return false;
  const e = S.doc.edges[idx];
  const newFromNode = S.doc.nodes.find((n) => n.id === e.to);
  const newToNode = S.doc.nodes.find((n) => n.id === e.from);
  if (!newFromNode || !newToNode) return false;
  const check = _checkEdgeDirection(newFromNode, newToNode);
  if (!check.ok) {
    toast(check.msg || '这两个卡片不适合反过来连', 'bad', 3600);
    return false;
  }
  if (S.doc.edges.some((x) => x.id !== edgeId && x.from === newFromNode.id && x.to === newToNode.id)) {
    toast('反方向已经有一条连线了，直接断开多余的那条就行', 'bad', 3200);
    return false;
  }
  if (_edgeWouldCycle(newFromNode.id, newToNode.id, edgeId)) {
    toast('反转后会绕成一圈参考关系，先断开其它相连的线再反转', 'bad', 3200);
    return false;
  }
  pushHistory();
  S.doc.edges[idx] = { ...e, from: newFromNode.id, to: newToNode.id };
  markDirty();
  bus.emit(EV.CANVAS_CHANGED, { structural: true });
  bus.emit(EV.SELECTION_CHANGED, { ids: Array.from(S.sel || []), edgeId });
  saveNow().catch(() => {});
  toast(`已反转方向：「${plainText(newFromNode.title || '这张卡')}」给「${plainText(newToNode.title || '那张卡')}」当参考`, 'ok', 2800);
  return true;
}

export function removeEdge(edgeId) {
  if (!S.doc || !edgeId) return;
  const before = S.doc.edges.length;
  const next = S.doc.edges.filter((e) => e.id !== edgeId);
  if (next.length === before) return;
  pushHistory();
  S.doc.edges = next;
  if (S.selEdge === edgeId) S.selEdge = null;
  markDirty();
  bus.emit(EV.CANVAS_CHANGED, { structural: true });
  bus.emit(EV.SELECTION_CHANGED, { ids: Array.from(S.sel || []), edgeId: S.selEdge || null });
  // 连线删除不等防抖，立刻排入串行保存队列，缩短被其它同步打岔的窗口
  saveNow().catch((err) => toast('连线改动保存没成功：' + plainText(err.message || ''), 'bad'));
}

/* ── 上传素材 ── */

function readMediaMeta(file) {
  return new Promise((resolve) => {
    const type = String(file.type || '');
    const url = URL.createObjectURL(file);
    let mediaEl = null;
    let settled = false;
    const done = (m) => {
      if (settled) return;
      settled = true;
      if (mediaEl) {
        try { mediaEl.onloadedmetadata = null; mediaEl.onload = null; mediaEl.onerror = null; } catch {}
        try { mediaEl.removeAttribute('src'); if (mediaEl.load) mediaEl.load(); } catch {}
        mediaEl = null;
      }
      try { URL.revokeObjectURL(url); } catch {}
      resolve(m || {});
    };
    const timer = setTimeout(() => done({}), 2500);
    if (type.startsWith('image/')) {
      const img = new Image();
      mediaEl = img;
      img.onload = () => { clearTimeout(timer); done({ w: img.naturalWidth, h: img.naturalHeight }); };
      img.onerror = () => { clearTimeout(timer); done({}); };
      img.src = url;
    } else if (type.startsWith('video/')) {
      const v = document.createElement('video');
      mediaEl = v;
      v.preload = 'metadata';
      v.muted = true;
      v.onloadedmetadata = () => { clearTimeout(timer); done({ w: v.videoWidth, h: v.videoHeight, duration: Math.round(v.duration * 10) / 10 }); };
      v.onerror = () => { clearTimeout(timer); done({}); };
      v.src = url;
    } else {
      clearTimeout(timer);
      done({});
    }
  });
}

export async function uploadFiles(files, opts = {}) {
  const list = Array.from(files || []).filter(Boolean);
  if (!list.length) return [];
  const createNodes = opts.createNodes !== false;
  const basePos = opts.position || centerWorldPos(1);
  const createdNodes = [];
  const uploadedAssets = [];
  const cols = Math.ceil(Math.sqrt(list.length));
  let idx = 0;
  for (const file of list) {
    const blob = file.blob || file;
    const name = file.name || `素材_${Date.now()}.${blob.type.includes('video') ? 'mp4' : 'png'}`;
    if (blob.size && blob.size > 2 * 1024 * 1024 * 1024) {
      toast(`「${name}」太大了（超过 2GB），先剪短或压缩一下再拖进来`, 'bad');
      continue;
    }
    try {
      const meta = await readMediaMeta(blob);
      const assetRes = await api('/api/upload', {
        method: 'POST',
        headers: {
          'Content-Type': blob.type || file.mime || 'application/octet-stream',
          'x-filename': encodeURIComponent(name),
          ...(meta.w ? { 'x-width': String(meta.w) } : {}),
          ...(meta.h ? { 'x-height': String(meta.h) } : {}),
          ...(meta.duration ? { 'x-duration': String(meta.duration) } : {}),
        },
        body: blob,
        timeoutMs: 180000,
      });
      const asset = assetRes.asset || assetRes;
      uploadedAssets.push(asset);
      if (createNodes && S.doc) {
        const kind = asset.kind === 'video' ? 'video' : (asset.kind === 'audio' ? 'audio' : 'image');
        const ratio = kind === 'audio' ? 'auto' : (meta.w && meta.h ? `${meta.w}:${meta.h}` : 'auto');
        const w = kind === 'audio' ? 340 : (kind === 'video' ? 280 : 300);
        const h = kind === 'audio' ? 216 : (meta.w && meta.h ? Math.round(w * meta.h / meta.w) : 360);
        const col = idx % Math.max(1, Math.min(cols, 4));
        const row = Math.floor(idx / Math.max(1, Math.min(cols, 4)));
        const node = addNode(kind, {
          title: String(name).replace(/\.[a-z0-9]+$/i, '').slice(0, 40),
          x: Math.round(basePos.x + col * 340),
          y: Math.round(basePos.y + row * 520),
          w,
          h: kind === 'audio' ? 216 : clamp(h, 200, 620),
          ratio,
          assets: [asset],
          activeAssetId: asset.id,
          status: 'done',
          statusText: '已上传',
        });
        if (node) createdNodes.push(node);
      }
      idx++;
    } catch (err) {
      toast(`「${name}」上传没成功：${plainText(err.message)}`, 'bad');
    }
  }
  if (uploadedAssets.length) refreshAssets().catch(() => {});
  const needCoverIds = uploadedAssets.filter((a) => a && a.kind === 'video' && !a.coverId).map((a) => a.id);
  if (needCoverIds.length) scheduleVideoCoverSync(needCoverIds);
  if (createdNodes.length) toast(`已放上画布 ${createdNodes.length} 个素材`, 'ok');
  return createNodes ? createdNodes : uploadedAssets;
}

function scheduleVideoCoverSync(assetIds) {
  const pending = new Set(assetIds.filter(Boolean));
  if (!pending.size) return;
  const delays = [1400, 2800, 5200, 9000];
  delays.forEach((delay) => {
    setTimeout(async () => {
      if (!pending.size || !S.doc) return;
      try {
        const data = await api('/api/media');
        const all = Array.isArray(data.assets) ? data.assets : [];
        const byId = new Map(all.map((a) => [a.id, a]));
        let changed = false;
        for (const n of S.doc.nodes || []) {
          if (!Array.isArray(n.assets)) continue;
          n.assets = n.assets.map((ref) => {
            if (!ref || !pending.has(ref.id)) return ref;
            const fresh = byId.get(ref.id);
            if (!fresh) return ref;
            if (fresh.coverId || fresh.duration || fresh.w) {
              const nextRef = { ...ref, ...fresh };
              if (fresh.coverId) pending.delete(ref.id);
              changed = true;
              return nextRef;
            }
            return ref;
          });
        }
        if (changed) {
          if (Array.isArray(S.allAssets)) {
            S.allAssets = S.allAssets.map((a) => (a && byId.has(a.id) ? { ...a, ...byId.get(a.id) } : a));
          }
          bus.emit(EV.CANVAS_CHANGED);
          if (S.composerTargetId) M.composer?.refresh?.();
        }
      } catch {}
    }, delay);
  });
}

export async function refreshAssets() {
  const data = await api('/api/media');
  S.allAssets = Array.isArray(data.assets) ? data.assets : [];
  let coverChanged = false;
  if (S.doc && Array.isArray(S.doc.nodes) && S.allAssets.length) {
    const coverMap = new Map();
    for (const a of S.allAssets) if (a && a.id && a.coverId) coverMap.set(a.id, a);
    if (coverMap.size) {
      for (const n of S.doc.nodes) {
        if (!Array.isArray(n.assets)) continue;
        for (let i = 0; i < n.assets.length; i++) {
          const ref = n.assets[i];
          if (ref && ref.id && !ref.coverId && coverMap.has(ref.id)) {
            const fresh = coverMap.get(ref.id);
            n.assets[i] = { ...ref, coverId: fresh.coverId, previewId: fresh.previewId || ref.previewId, duration: fresh.duration || ref.duration, w: fresh.w || ref.w, h: fresh.h || ref.h };
            coverChanged = true;
          }
        }
      }
    }
  }
  if (coverChanged) {
    bus.emit(EV.CANVAS_CHANGED);
    if (S.composerTargetId) M.composer?.refresh?.();
  }
  return S.allAssets;
}

export async function refreshSubjects() {
  const data = await api('/api/subjects');
  S.subjects = Array.isArray(data.subjects) ? data.subjects : [];
  return S.subjects;
}

/* ── 参考汇总（手动 + 主体 + 上游连线） ── */

export function collectEffectiveRefs(targetNode = null, draft = S.composerDraft) {
  const out = [];
  const push = (id) => { const s = String(id || ''); if (s && !out.includes(s)) out.push(s); };
  const targetKind = targetNode
    ? (targetNode.kind === 'video' ? 'video' : 'image')
    : (draft?.kind === 'video' || modelById(draft?.params?.model)?.kind === 'video' ? 'video' : 'image');
  const assetKindOf = (id) => {
    const sid = String(id || '');
    const fromAll = (S.allAssets || []).find((a) => a && String(a.id) === sid);
    if (fromAll) return fromAll.kind || '';
    for (const n of (S.doc?.nodes || [])) {
      const hit = nodeAssets(n).find((a) => a && String(a.id) === sid);
      if (hit) return hit.kind || '';
    }
    return '';
  };
  const countAudio = (aid) => {
    const sid = String(aid || '');
    if (audioIdsSeen.includes(sid)) return true;
    if (audioIdsSeen.length >= 3) return false;
    audioIdsSeen.push(sid);
    return true;
  };
  const audioIdsSeen = [];
  // 已连线的上游节点若曾被 @ 加进手动参考（旧版本图），连线会带入它当前最新的图，旧图不再重复占一个参考位
  const upstreamStaleIds = new Set();
  if (targetNode && S.doc) {
    const upIds = new Set((S.doc.edges || []).filter((e) => e && e.to === targetNode.id).map((e) => String(e.from)));
    for (const n of (S.doc.nodes || [])) {
      if (!upIds.has(String(n.id))) continue;
      const actId = String(getActiveAsset(n)?.id || '');
      for (const a of nodeAssets(n)) {
        if (a && a.id && String(a.id) !== actId) upstreamStaleIds.add(String(a.id));
      }
    }
  }
  for (const rid of (draft?.refAssetIds || [])) {
    if (upstreamStaleIds.has(String(rid || ''))) continue;
    const ak = assetKindOf(rid);
    if (ak === 'audio') {
      if (targetKind === 'video' && countAudio(rid)) push(rid);
      continue;
    }
    if (targetKind === 'image' && ak === 'video') continue;
    push(rid);
  }
  const subjectIds = Array.from(new Set([...(draft?.subjectIds || []), ...(targetNode?.subjectIds || [])]));
  for (const sid of subjectIds) {
    const subj = S.subjects.find((s) => s.id === sid);
    if (subj && Array.isArray(subj.assetIds)) subj.assetIds.forEach(push);
  }
  const upstream = targetNode ? collectUpstreamRefs(targetNode.id) : [];
  const upstreamInfo = [];
  for (const un of upstream) {
    const a = getActiveAsset(un);
    if (!a) continue;
    if (a.kind === 'audio') {
      if (targetKind !== 'video') continue;
      const beforeLen = out.length;
      if (countAudio(a.id)) push(a.id);
      upstreamInfo.push({ node: un, asset: a, included: out.includes(a.id), added: out.length > beforeLen });
      continue;
    }
    if (targetKind === 'image' && a.kind !== 'image') continue;
    if (targetKind === 'video' && a.kind !== 'image' && a.kind !== 'video') continue;
    const beforeLen = out.length;
    push(a.id);
    upstreamInfo.push({ node: un, asset: a, included: out.includes(a.id), added: out.length > beforeLen });
  }
  const model = modelById(draft?.params?.model) || defaultModelFor(targetKind);
  const is2 = /2\.0/.test(String(model?.nativeModel || model?.id || ''));
  const maxRefs = model?.kind === 'video' ? (is2 ? 9 : 30) : 30;
  return { assetIds: out.slice(0, maxRefs), allCount: out.length, maxRefs, subjectIds, upstreamInfo, kind: targetKind };
}

/* 把提示词里的 @节点名 统一换成对应的 @图N 编号；被 @ 但没连线的节点自动把当前图并进参考列表，避免文字残留与参考错号 */
function resolvePromptMentionsForSubmit(rawPrompt, targetNode, baseRefIds, targetKind) {
  const refIds = (baseRefIds || []).map((x) => String(x));
  let text = String(rawPrompt || '');
  if (!text || !S.doc) return { submitPrompt: text, submitRefIds: refIds };

  const PROTECT_OPEN = '\uE000FIG';
  const PROTECT_CLOSE = '\uE001';
  text = text.replace(/@图\s*(\d{1,2})/g, (_, n) => `${PROTECT_OPEN}${Number(n)}${PROTECT_CLOSE}`)
    .replace(/@(\d{1,2})号图/g, (_, n) => `${PROTECT_OPEN}${Number(n)}${PROTECT_CLOSE}`);

  const candidates = [];
  for (const n of (S.doc.nodes || [])) {
    if (!n || n.id === targetNode?.id) continue;
    const title = String(n.title || '').trim();
    if (title.length < 2 || /^图\s*\d+$/.test(title)) continue;
    const a = getActiveAsset(n);
    if (!a || (a.kind !== 'image' && a.kind !== 'video')) continue;
    if (targetKind === 'image' && a.kind !== 'image') continue;
    candidates.push({ title, asset: a });
  }
  candidates.sort((x, y) => y.title.length - x.title.length);

  for (const c of candidates) {
    const needle = '@' + c.title;
    if (!text.includes(needle)) continue;
    let idx = refIds.indexOf(String(c.asset.id));
    if (idx < 0) {
      if (refIds.length >= 30) continue;
      refIds.push(String(c.asset.id));
      idx = refIds.length - 1;
    }
    const tag = `${PROTECT_OPEN}${idx + 1}${PROTECT_CLOSE}`;
    text = text.split(needle).join(tag);
  }

  const submitPrompt = text
    .replace(new RegExp(`${PROTECT_OPEN}(\\d+)${PROTECT_CLOSE}`, 'g'), (_, n) => `@图${Number(n)}`);
  return { submitPrompt, submitRefIds: refIds };
}

/* ── 生成与工具（两段式强制确认） ── */

export async function requestGenerate(target = null, opts = {}) {
  if (!S.doc) { toast('先打开一张画布再生成', 'bad'); return null; }
  let targetNode = null;
  if (typeof target === 'string') targetNode = S.doc.nodes.find((n) => n.id === target) || null;
  else if (target && target.id) targetNode = S.doc.nodes.find((n) => n.id === target.id) || target;
  else if (S.composerTargetId) targetNode = S.doc.nodes.find((n) => n.id === S.composerTargetId) || null;

  // 若新建模式下用户显式传了 kind 或目标节点不存在，创建新节点来承接生成
  const draft = opts.draft || S.composerDraft;
  const targetIsActiveComposer = targetNode && (targetNode.id === S.composerTargetId || opts.fromComposer);

  if (targetNode && targetIsActiveComposer) {
    // 把生成坞里的提示词/参数同步回节点（空草稿不覆盖节点已有的非空提示词）
    if (typeof draft.prompt === 'string' && (draft.prompt.trim() || !String(targetNode.prompt || '').trim())) {
      targetNode.prompt = draft.prompt;
    }
    if (draft.params) {
      targetNode.params = { ...(targetNode.params || {}), ...draft.params };
      if (targetNode.params.ratio) targetNode.ratio = targetNode.params.ratio;
    }
    if (targetIsActiveComposer && opts.fromComposer) {
      targetNode.subjectIds = Array.isArray(draft.subjectIds) ? [...draft.subjectIds] : (targetNode.subjectIds || []);
    }
  }

  const rawKind = opts.kind || targetNode?.kind || draft?.kind || 'image';
  const kind = rawKind === 'video' ? 'video' : 'image';
  const params = normalizeNodeParams({ ...(targetNode?.params || {}), ...(targetIsActiveComposer || !targetNode ? draft?.params || {} : {}), ...(opts.params || {}) }, kind);
  const model = modelById(params.model) || defaultModelFor(kind);
  const draftPromptSafe = (targetNode && targetIsActiveComposer && String(draft?.prompt || '').trim()) ? draft.prompt : (targetNode?.prompt || draft?.prompt || '');
  const prompt = String(opts.prompt ?? (targetIsActiveComposer ? (String(draft?.prompt || '').trim() || (opts.fromComposer ? draft.prompt : draftPromptSafe)) : draftPromptSafe)).trim();

  if (!prompt) {
    toast('先写一句想要生成的画面提示词，再点生成', 'bad');
    M.composer?.focus?.();
    return null;
  }

  let promptAssetIds = [];
  const effRefs = collectEffectiveRefs(targetNode || null, {
    ...draft,
    refAssetIds: opts.refAssetIds ? opts.refAssetIds.slice() : (targetNode && !targetIsActiveComposer && !opts.fromComposer ? (targetNode.refAssetIds || []) : draft?.refAssetIds || []),
    subjectIds: targetNode && !targetIsActiveComposer && !opts.fromComposer ? (targetNode.subjectIds || []) : (draft?.subjectIds || []),
    params,
  });
  promptAssetIds = effRefs.assetIds || [];
  const kindOfAsset = (id) => {
    const sid = String(id || '');
    const all = (S.allAssets || []).find((a) => a && String(a.id) === sid);
    if (all) return all.kind || 'image';
    for (const n of (S.doc?.nodes || [])) {
      const hit = nodeAssets(n).find((a) => a && String(a.id) === sid);
      if (hit) return hit.kind || 'image';
    }
    return 'image';
  };
  const isAudioAssetId = (id) => kindOfAsset(id) === 'audio';
  const audioRefIds = kind === 'video' ? promptAssetIds.filter(isAudioAssetId).slice(0, 3) : [];

  let createdNewNodeId = '';
  if (!targetNode) {
    // 预建承接卡：不进撤销栈，用户取消或预检失败时无痕清掉
    const pos = opts.position || centerWorldPos(S.doc.nodes.length);
    const size = nodeSizeForRatio(params.ratio, 320, kind);
    targetNode = addNode(kind, {
      title: prompt.slice(0, 18) || (kind === 'video' ? '新视频' : '新图片'),
      x: pos.x, y: pos.y, w: size.w, h: size.h,
      prompt, ratio: params.ratio, params,
      subjectIds: draft?.subjectIds || [],
      select: true, history: false,
    });
    if (targetNode) createdNewNodeId = targetNode.id;
  } else {
    // 点「即梦一键生成」时只更新提示词，不改动卡片默认保存的原生模型参数
    if (opts.channel === 'jimeng') updateNode(targetNode.id, { prompt }, { history: false, silent: true });
    else updateNode(targetNode.id, { prompt, params, ratio: params.ratio }, { history: false, silent: true });
    markDirty();
  }

  // 即梦一键生成：匹配即梦官方积分通道里的同名（或默认）模型，单次生效
  const wantJimeng = opts.channel === 'jimeng';
  let reqModelId = model?.id || params.model;
  let reqRatio = params.ratio;
  let reqQuality = params.quality;
  if (wantJimeng && !model?.external) {
    const jmList = (Array.isArray(S.models) ? S.models : []).filter((m) => m && String(m.id).startsWith('jimeng-cli:'));
    const rawName = String(model?.model || model?.id || '').toLowerCase();
    const hit = jmList.find((m) => m.kind === kind && String(m.model || '').toLowerCase() === rawName)
      || jmList.find((m) => m.kind === kind && m.default)
      || jmList.find((m) => m.kind === kind);
    if (!hit) {
      // 前端模型列表还没拉到即梦项时也强制走即梦积分通道，绝不静默退化成豆包原生生成
      reqModelId = 'jimeng-cli:' + (kind === 'video' ? 'seedance_2.5' : (rawName || 'seedream_5.5'));
      reqQuality = kind === 'video' ? '720p' : '2k';
    }
    if (hit) {
      reqModelId = hit.id;
      const rList = Array.isArray(hit.ratios) && hit.ratios.length ? hit.ratios : ['auto'];
      if (!rList.includes(reqRatio)) reqRatio = rList.includes('auto') ? 'auto' : (rList.includes('9:16') ? '9:16' : rList[0]);
      const qList = Array.isArray(hit.qualities) ? hit.qualities.map((q) => typeof q === 'object' ? q.value : q) : [];
      if (qList.length) {
        const foundQ = qList.find((q) => String(q).toUpperCase() === String(reqQuality || '').toUpperCase());
        reqQuality = foundQ || qList[0];
      } else reqQuality = '';
    }
  }
  const isJimengReq = String(reqModelId).startsWith('jimeng-cli:');

  const { submitPrompt, submitRefIds: rawSubmitRefIds } = resolvePromptMentionsForSubmit(prompt, targetNode, promptAssetIds, kind);
  const videoRefMode = kind === 'video' && params.videoRefMode === 'first_last' ? 'first_last' : 'omni';
  const submitRefIds = videoRefMode === 'first_last'
    ? rawSubmitRefIds.filter((rid) => kindOfAsset(rid) === 'image').slice(0, 2)
    : rawSubmitRefIds;
  if (videoRefMode === 'first_last') audioRefIds.length = 0;

  const reqBody = {
    canvasId: S.doc.id,
    nodeId: targetNode.id,
    kind,
    prompt: submitPrompt,
    ratio: reqRatio,
    model: reqModelId,
    videoRefMode,
    subjectIds: targetIsActiveComposer ? (draft?.subjectIds || []) : (targetNode.subjectIds || []),
    refAssetIds: submitRefIds,
    audioRefAssetIds: audioRefIds,
    params: { ...params, model: reqModelId, ratio: reqRatio, quality: reqQuality, transparent: Boolean(params.transparent && !isJimengReq) },
    engine: (model?.external || isJimengReq) ? 'provider' : 'native',
    keepNodeModel: wantJimeng,
    nativeModelId: model?.id || params.model,
    confirmed: false,
  };

  try {
    const pre = await api('/api/generate', { method: 'POST', body: reqBody, timeoutMs: 45000 });
    let summaryRows = [];
    let warnText = '';
    let noteText = '确认后才会真正开始生成；豆包里的扣费或次数消耗以页面规则为准。';
    let confirmText = '确认生成';

    if (pre && pre.needConfirm && pre.preview) {
      const p = pre.preview;
      summaryRows = [
        ['生成内容', p.kind === 'video' ? '视频' : '图片'],
        ['生成通道', p.billingMode === 'usage_plan' ? '豆包视频生成（走用量套餐）' : (isJimengReq ? '即梦一键生成（用即梦积分）' : '豆包原生直连')],
        ['模型', (() => {
          const raw = String(p.modelLabel || p.model || params.model).replace(/画布\s*CLI/g, '积分').replace(/^jimeng-cli:/, '');
          if (/[\u4e00-\u9fa5]/.test(raw) || /^Seedream\s|^Seedance\s/i.test(raw)) return raw;
          const pretty = raw.replace(/^seedream[-_]/i, 'Seedream ').replace(/^seedance[-_]/i, 'Seedance ').replace(/_/g, ' ');
          return pretty.charAt(0).toUpperCase() + pretty.slice(1);
        })()],
        ['比例', (p.ratio || reqRatio || 'auto') === 'auto' ? '自动' : (p.ratio || reqRatio)],
      ];
      if (model?.hasQualityParam || p.hasQualityParam || (p.qualityLabel && p.qualityLabel !== '自动清晰度')) {
        const qv = p.qualityLabel || (params.quality ? String(params.quality).toUpperCase() : '自动清晰度');
        summaryRows.push(['清晰度', qv]);
      }
      if (p.kind === 'video') summaryRows.push(['时长', `${p.duration ?? params.duration} 秒`]);
      if (p.kind === 'video') summaryRows.push(['参考模式', (p.videoRefMode || videoRefMode) === 'first_last' ? '首尾帧' : '全能参考']);
      summaryRows.push(['张数', `${p.count || params.count || 1} 张`]);
      summaryRows.push(['参考素材', `${p.refCount ?? promptAssetIds.length} 个` + (p.subjectNames?.length ? `（含角色：${p.subjectNames.join('、')}）` : '')]);
      summaryRows.push(['消耗说明', p.costText || (isJimengReq ? (S.nativeStatus?.mock || p.mock ? '演示模式，不扣积分' : '按即梦官方积分规则扣费') : (S.nativeStatus?.mock ? '演示模式，不扣费' : '以豆包页面实际扣费为准'))]);
      if (p.billingMode !== 'usage_plan' && p.freeCount !== null && p.freeCount !== undefined && p.kind === 'video') summaryRows.push(['剩余免费视频次数', `${p.freeCount} 次`]);
      if (p.billingMode === 'usage_plan') {
        noteText = '确认后才会真正开始生成；本次走用量套餐扣点、不扣免费视频次数。上面是预估点数，开始生成后卡片上会直接显示豆包记下的真实扣点数。';
      }
      const visWarns = (Array.isArray(p.warnings) ? p.warnings : []).filter((w) => !String(w || '').includes('没有清晰度选项'));
      if (visWarns.length) warnText = visWarns.map(plainText).join('；');
      if (S.nativeStatus?.mock || p.mock) noteText = isJimengReq ? '当前是演示模式：会完整走一遍即梦出图和版本累积流程，不扣即梦积分也不扣豆包次数。' : '当前是演示模式：会走完整生成和版本累积流程，但不会扣豆包的任何次数。';
    } else {
      // 后端预检未返回 preview 时，前端自己组装确认卡，绝不跳过确认！
      summaryRows = [
        ['生成内容', kind === 'video' ? '视频' : '图片'],
        ['生成通道', (!isJimengReq && kind === 'video' && audioRefIds.length > 0) ? '豆包视频生成（走用量套餐）' : (isJimengReq ? '即梦一键生成（用即梦积分）' : '豆包原生直连')],
        ['模型', model?.label || params.model],
        ['比例', reqRatio],
      ];
      if (kind === 'video') {
        summaryRows.push(['时长', `${params.duration} 秒`]);
        summaryRows.push(['参考模式', videoRefMode === 'first_last' ? '首尾帧' : '全能参考']);
        if (model?.hasQualityParam && params.quality) summaryRows.push(['清晰度', params.quality.toUpperCase()]);
      }
      summaryRows.push(['张数', `${params.count} 张`]);
      summaryRows.push(['参考素材', `${submitRefIds.length} 个`]);
      summaryRows.push(['消耗说明', S.nativeStatus?.mock ? '演示模式，不扣费' : (kind === 'video' ? (audioRefIds.length > 0 ? '走用量套餐扣点，不扣免费视频次数（以豆包实际扣费为准）' : (S.nativeStatus?.freeCount > 0 ? `预计消耗 1 次免费视频次数（当前剩 ${S.nativeStatus.freeCount} 次）` : '以豆包页面实际扣费为准')) : '以豆包页面实际扣费为准')]);
    }

    closeAllModals();
    const ok = await openConfirm({
      title: pre?.preview?.kind === 'video' || kind === 'video' ? '确认生成这条视频吗？' : '确认生成这组画面吗？',
      summaryRows,
      note: noteText,
      warnText,
      confirmText,
      cancelText: '再改改提示词',
    });
    if (!ok) {
      if (createdNewNodeId) removeNodes([createdNewNodeId], { history: false });
      toast('已取消，没有提交生成');
      return { cancelled: true };
    }

    const res = await api('/api/generate', { method: 'POST', body: { ...reqBody, confirmed: true }, timeoutMs: 60000 });
    const newTasks = res.tasks || (res.task ? [res.task] : []);
    if (newTasks.length) {
      updateNode(targetNode.id, { status: 'queued', statusText: '排队准备中…' }, { history: false, silent: true });
      trackTasks(newTasks);
      toast(newTasks.length > 1 ? `已开始出 ${newTasks.length} 张图，出好后都在这张卡里翻页对比` : '已开始生成，好了会自动放进这张卡，旧版本不会丢', 'ok', 3000);
      M.composer?.refresh?.();
    }
    return res;
  } catch (err) {
    const msg = plainText(err.message || '提交生成失败');
    toast(msg, 'bad', 6000);
    if (createdNewNodeId && targetNode && targetNode.status !== 'running' && targetNode.status !== 'queued') {
      removeNodes([createdNewNodeId], { history: false });
    } else if (targetNode) updateNode(targetNode.id, { statusText: msg }, { history: false, silent: true });
    return { error: msg };
  }
}

export async function runNodeTool(opts = {}) {
  const tool = String(opts.tool || '').trim();
  const targetNode = opts.node && opts.node.id
    ? S.doc?.nodes.find((n) => n.id === opts.node.id) || opts.node
    : S.doc?.nodes.find((n) => n.id === (opts.nodeId || '')) || null;
  if (!targetNode) { toast('先选中要处理的卡片再使用这个工具', 'bad'); return null; }
  const params = { ...(opts.params || {}) };
  const srcAsset = getActiveAsset(targetNode);
  if (!params.assetId && srcAsset) params.assetId = srcAsset.id;
  if (!srcAsset) {
    toast('先给这张卡放一张图片或一段视频，再用这个工具', 'bad');
    return null;
  }
  const prompt = String(opts.prompt || params.prompt || '').trim();

  const baseBody = {
    canvasId: S.doc.id,
    nodeId: targetNode.id,
    tool,
    prompt,
    params: { ...params, sourceAssetId: srcAsset?.id || params.assetId || '' },
    sourceAssetId: srcAsset?.id || params.assetId || '',
  };

  const localToolNames = {
    upscale_image: '图片变清晰', cutout: '抠图去背景', outpaint: '扩图', erase: '消除杂物',
    layer_split: '拆图层', edit_image: '指令改图', fast_edit: '快速改图',
    video_upscale: '视频变清晰', video_desub: '视频去字幕',
  };

  try {
    const pre = await api('/api/node/tool', { method: 'POST', body: { ...baseBody, confirmed: false }, timeoutMs: 45000 });
    let summaryRows = [
      ['处理工具', pre?.preview?.toolLabel || localToolNames[tool] || tool],
      ['源素材', targetNode.title || (srcAsset?.kind === 'video' ? '当前视频' : '当前图片')],
    ];
    if (tool === 'outpaint') {
      const p = params;
      summaryRows.push(['外扩像素', `左 ${p.expand_left || 0} / 右 ${p.expand_right || 0} / 上 ${p.expand_top || 0} / 下 ${p.expand_bottom || 0}`]);
    }
    if (tool === 'video_upscale') summaryRows.push(['目标清晰度', String(params.quality || '1080p').toUpperCase()]);
    if (prompt) summaryRows.push(['补充说明', prompt.slice(0, 40)]);
    summaryRows.push(['结果位置', '放在源卡右侧的新卡片里，源素材不动']);
    summaryRows.push(['消耗说明', pre?.preview?.costText || (S.nativeStatus?.mock ? '演示模式，不扣费' : '按豆包页面工具规则计次/点数，不会自动重试扣费')]);

    closeAllModals();
    const ok = await openConfirm({
      title: `确认使用「${pre?.preview?.toolLabel || localToolNames[tool] || '画布工具'}」吗？`,
      summaryRows,
      warnText: Array.isArray(pre?.preview?.warnings) ? pre.preview.warnings.filter((w) => !String(w || '').includes('没有清晰度选项')).map(plainText).join('；') : (params.quality === '4k' ? '4K 处理比较久，而且可能需要会员，豆包拒绝时会直接提示不扣费。' : ''),
      note: S.nativeStatus?.mock ? '当前为演示模式，不会真实扣费。' : '',
      confirmText: '确认开始处理',
      cancelText: '先不用',
    });
    if (!ok) return { cancelled: true };

    const res = await api('/api/node/tool', { method: 'POST', body: { ...baseBody, confirmed: true }, timeoutMs: 60000 });
    await _syncDocFromServer({ keepView: true }).catch(() => {});
    const newTasks = res.tasks || (res.task ? [res.task] : []);
    if (newTasks.length) trackTasks(newTasks);
    // 选中新生成的结果节点（优先 task.nodeId 或 res.node.id）
    const resultNodeId = res.resultNode?.id || res.node?.id || newTasks[0]?.nodeId || '';
    if (resultNodeId && S.doc?.nodes.some((n) => n.id === resultNodeId)) {
      selectNodes([resultNodeId]);
      M.viewport?.focusNode?.(resultNodeId, { keepScale: true });
    }
    toast('已在右侧新建结果卡开始处理，源素材保持不动', 'ok');
    return res;
  } catch (err) {
    const msg = plainText(err.message || '工具提交失败');
    toast(msg, 'bad', 6000);
    return { error: msg };
  }
}

export function setActiveAsset(nodeId, assetId, opts = {}) {
  if (!S.doc) return false;
  const node = S.doc.nodes.find((n) => n.id === nodeId);
  if (!node || !assetId) return false;
  if (!nodeAssets(node).some((a) => a.id === assetId)) return false;
  if (node.activeAssetId === assetId) return true;
  if (opts.history !== false) pushHistory();
  node.activeAssetId = assetId;
  markDirty();
  bus.emit(EV.CANVAS_CHANGED, { structural: false, nodeIds: [nodeId] });
  M.nodes?.refreshNode?.(nodeId);
  return true;
}

/* ── 任务跟踪与进度轮询 ── */

function visibleTasks() {
  const active = Array.from(S.activeTasks.values());
  const activeIds = new Set(active.map((t) => t.id));
  const hist = (S.taskHistory || []).filter((t) => !activeIds.has(t.id));
  return [...active, ...hist].slice(0, 40);
}

function emitTasks() {
  bus.emit(EV.TASKS_UPDATED, { tasks: visibleTasks() });
}

export function trackTasks(list = []) {
  for (const t of list) {
    if (!t || !t.id) continue;
    const prev = S.activeTasks.get(t.id);
    S.activeTasks.set(t.id, { ...prev, ...t });
  }
  emitTasks();
  startTaskPolling();
}

async function _finishTask(task) {
  S.activeTasks.delete(task.id);
  S.taskHistory = [task, ...(S.taskHistory || []).filter((t) => t.id !== task.id)].slice(0, 30);
  emitTasks();
  // 从服务端拉一次最新画布文档，拿到后端 persistCanvas 合并好的多版本素材
  if (S.doc && (!task.canvasId || task.canvasId === S.doc.id)) {
    await _syncDocFromServer({ keepView: true }).catch(() => {});
  }
  bus.emit(EV.CANVAS_CHANGED, { structural: false, nodeIds: task.nodeId ? [task.nodeId] : [] });
  if (!_cancelledTaskIds.has(task.id)) {
    if (task.status === 'done') toast('有一个生成任务出好了，已放进卡片里', 'ok');
    else if (task.status === 'error') toast('有任务没跑成：' + plainText(task.error || task.message || '点卡片上的重试再看看'), 'bad', 6000);
  }
  _cancelledTaskIds.delete(task.id);
}

async function _pollTick() {
  if (_pollingBusy) return;
  _pollingBusy = true;
  try {
    const ids = Array.from(S.activeTasks.keys()).filter((id) => {
      const t = S.activeTasks.get(id);
      return t && ACTIVE_TASK_STATES.has(t.status);
    });
    if (ids.length) {
      const results = await Promise.all(ids.map(async (id) => {
        try {
          const r = await api('/api/tasks/' + encodeURIComponent(id), { timeoutMs: 12000 });
          return r.task || null;
        } catch { return null; }
      }));
      let anyChanged = false;
      const touchedNodes = new Set();
      for (const t of results) {
        if (!t || !t.id) continue;
        S.activeTasks.set(t.id, { ...S.activeTasks.get(t.id), ...t });
        if (!ACTIVE_TASK_STATES.has(t.status)) {
          await _finishTask(t);
          anyChanged = true;
        } else {
          if (t.nodeId && S.doc) {
            const n = S.doc.nodes.find((x) => x.id === t.nodeId);
            if (n && (n.status !== 'running' && n.status !== 'queued' || t.status === 'running')) {
              n.status = t.status === 'running' || t.status === 'downloading' ? 'running' : 'queued';
              n.statusText = plainText(t.message || (n.status === 'queued' ? '排队中…' : '生成中…'));
              touchedNodes.add(n.id);
              anyChanged = true;
            }
          }
        }
      }
      if (anyChanged) emitTasks();
      if (touchedNodes.size) {
        bus.emit(EV.CANVAS_CHANGED, { structural: false, nodeIds: Array.from(touchedNodes) });
        for (const nid of touchedNodes) M.nodes?.refreshNode?.(nid);
      }
    }

    // 若服务端支持任务列表接口，顺带同步从工作台发起的任务；不支持就静默只用本页跟踪的任务
    if (!_listEndpointMissing && S.doc?.id && Date.now() - _lastListTryAt > 5000) {
      _lastListTryAt = Date.now();
      try {
        const listRes = await api('/api/tasks?canvasId=' + encodeURIComponent(S.doc.id), { timeoutMs: 8000 });
        if (Array.isArray(listRes?.tasks)) {
          for (const t of listRes.tasks.slice(0, 40)) {
            if (ACTIVE_TASK_STATES.has(t.status)) {
              const wasKnown = S.activeTasks.has(t.id);
              S.activeTasks.set(t.id, { ...S.activeTasks.get(t.id), ...t });
              if (!wasKnown) emitTasks();
            }
          }
        }
      } catch (err) {
        if (err.status === 404) _listEndpointMissing = true;
      }
    }
  } finally {
    _pollingBusy = false;
  }
}

export function startTaskPolling() {
  if (_taskTimer) return;
  _taskTimer = setInterval(() => { _pollTick().catch(() => {}); }, 1500);
}

export async function refreshTasks() {
  await _pollTick();
  return visibleTasks();
}

export async function cancelAgentTask(taskId) {
  if (!taskId) return false;
  try {
    await api('/api/tasks/' + encodeURIComponent(taskId) + '/cancel', { method: 'POST' });
    const t = S.activeTasks.get(taskId);
    if (t) {
      S.activeTasks.delete(taskId);
      S.taskHistory.unshift({ ...t, status: 'cancelled', message: '已取消接收' });
    }
    _cancelledTaskIds.add(taskId);
    emitTasks();
    if (t?.nodeId && S.doc) {
      const n = S.doc.nodes.find((x) => x.id === t.nodeId);
      if (n && (n.status === 'queued' || n.status === 'running')) {
        n.status = nodeAssets(n).length ? 'done' : 'idle';
        n.statusText = '已取消这次生成';
        bus.emit(EV.CANVAS_CHANGED, { structural: false, nodeIds: [n.id] });
      }
    }
    toast('已取消这次生成；如果豆包那边已经开跑，那边不保证退回次数');
    return true;
  } catch (err) {
    toast(plainText(err.message), 'bad');
    return false;
  }
}

/* ── 自动布局与模板 ── */

export function autoLayout() {
  if (!S.doc) return;
  pushHistory();
  const onlySel = S.sel.size >= 2;
  const nodes = onlySel ? S.doc.nodes.filter((n) => S.sel.has(n.id)) : S.doc.nodes;
  if (!nodes.length) return;
  const nodeSet = new Set(nodes.map((n) => n.id));
  const inDeg = new Map(nodes.map((n) => [n.id, 0]));
  const adj = new Map(nodes.map((n) => [n.id, []]));
  for (const e of S.doc.edges || []) {
    if (nodeSet.has(e.from) && nodeSet.has(e.to) && e.from !== e.to) {
      adj.get(e.from).push(e.to);
      inDeg.set(e.to, (inDeg.get(e.to) || 0) + 1);
    }
  }
  const level = new Map();
  const queue = [];
  for (const n of nodes) if ((inDeg.get(n.id) || 0) === 0) { level.set(n.id, 0); queue.push(n.id); }
  let guard = 0;
  while (queue.length && guard++ < 2000) {
    const cur = queue.shift();
    const curL = level.get(cur) || 0;
    for (const nxt of adj.get(cur) || []) {
      level.set(nxt, Math.max(level.get(nxt) || 0, curL + 1));
      inDeg.set(nxt, (inDeg.get(nxt) || 1) - 1);
      if (inDeg.get(nxt) === 0) queue.push(nxt);
    }
  }
  for (const n of nodes) if (!level.has(n.id)) level.set(n.id, 0);

  const cols = new Map();
  for (const n of nodes) {
    const l = level.get(n.id) || 0;
    if (!cols.has(l)) cols.set(l, []);
    cols.get(l).push(n);
  }
  const sortedLevels = Array.from(cols.keys()).sort((a, b) => a - b);
  let startX = onlySel ? Math.min(...nodes.map((n) => n.x)) : 60;
  let startY = onlySel ? Math.min(...nodes.map((n) => n.y)) : 60;

  for (const lv of sortedLevels) {
    const colNodes = cols.get(lv).sort((a, b) => a.y - b.y);
    const totalH = colNodes.reduce((s, n) => s + (Number(n.h) || 420) + 60, -60);
    let y = Math.round(startY - totalH / 2 + (onlySel ? totalH / 2 : 0));
    if (!onlySel) y = Math.round(260 - totalH / 2 + Math.max(0, totalH / 2) * 0 + 0);
    // 让所有列垂直居中对齐到一个公共中心线
    if (!onlySel) {
      const allH = Math.max(...sortedLevels.map((k) => cols.get(k).reduce((s, n) => s + (Number(n.h) || 420) + 60, -60)));
      y = Math.round(320 - totalH / 2);
      if (lv === sortedLevels[0] && totalH > allH) y = Math.round(320 - allH / 2);
    }
    const maxW = Math.max(...colNodes.map((n) => Number(n.w) || 320), 320);
    for (const n of colNodes) {
      n.x = Math.round(startX);
      n.y = Math.round(y);
      y += (Number(n.h) || 420) + 60;
    }
    startX += maxW + 110;
  }
  markDirty();
  bus.emit(EV.CANVAS_CHANGED, { structural: true });
  setTimeout(() => { if (!onlySel) M.viewport?.fitView?.(); }, 60);
  toast('画布已按从左到右的分镜顺序排整齐', 'ok');
}

export async function applyTemplate(nodes = [], edges = []) {
  if (!S.doc || !nodes.length) return [];
  pushHistory();
  const minX = Math.min(...nodes.map((n) => Number(n.x) || 0));
  const minY = Math.min(...nodes.map((n) => Number(n.y) || 0));
  const hasCoords = nodes.some((n) => n.x !== undefined && n.y !== undefined);
  const origin = M.viewport?.screenToWorld
    ? M.viewport.screenToWorld(Math.max(260, window.innerWidth / 2 - 320), Math.max(120, window.innerHeight * 0.24))
    : { x: 0, y: 0 };

  const idMap = new Map();
  const added = [];
  for (let i = 0; i < nodes.length; i++) {
    const raw = nodes[i] || {};
    const key = raw.key || raw.id || `idx_${i}`;
    const kind = VALID_KINDS.has(raw.kind) ? raw.kind : (raw.kind === 'upload' ? 'upload' : 'image');
    const ratio = raw.ratio || raw.params?.ratio || (kind === 'video' ? '9:16' : '9:16');
    const sz = nodeSizeForRatio(ratio, raw.w || (kind === 'text' ? 280 : 300), kind);
    const x = hasCoords && raw.x !== undefined ? Number(raw.x) - minX + origin.x - 260 : origin.x + (i % 4) * 380;
    const y = hasCoords && raw.y !== undefined ? Number(raw.y) - minY + origin.y : origin.y + Math.floor(i / 4) * 520;
    const node = normalizeNode({
      ...raw,
      id: uid('n'),
      kind,
      ratio,
      w: raw.w || sz.w,
      h: raw.h || sz.h,
      x: Math.round(x),
      y: Math.round(y),
      params: { ...(raw.params || {}), ratio },
      prompt: raw.prompt || '',
      text: raw.text || '',
      subjectIds: raw.subjectIds || (raw.subjectId ? [raw.subjectId] : []),
    });
    if (raw.subjectId) node.subjectId = String(raw.subjectId);
    idMap.set(key, node.id);
    if (raw.id) idMap.set(String(raw.id), node.id);
    S.doc.nodes.push(node);
    added.push(node);
  }
  const addedIds = new Set(added.map((n) => n.id));
  for (const raw of edges || []) {
    const from = idMap.get(String(raw.from || raw.source || '')) || String(raw.from || '');
    const to = idMap.get(String(raw.to || raw.target || '')) || String(raw.to || '');
    if (from && to && from !== to && S.doc.nodes.some((n) => n.id === from) && S.doc.nodes.some((n) => n.id === to)) {
      if (!S.doc.edges.some((e) => e.from === from && e.to === to)) S.doc.edges.push({ id: uid('e'), from, to });
    }
  }
  // agent plan 里的 ref 字段自动转连线
  nodes.forEach((raw, i) => {
    const refKey = raw && raw.ref;
    if (refKey && idMap.has(String(refKey)) && added[i]) {
      const from = idMap.get(String(refKey));
      const to = added[i].id;
      if (from !== to && !S.doc.edges.some((e) => e.from === from && e.to === to)) S.doc.edges.push({ id: uid('e'), from, to });
    }
  });
  markDirty();
  bus.emit(EV.CANVAS_CHANGED, { structural: true });
  selectNodes(Array.from(addedIds));
  await saveNow().catch(() => {});
  setTimeout(() => M.viewport?.fitView?.(), 80);
  return added;
}

/* ── AI 画布助手 ── */

export function openAgentPanel(open = true) {
  S.agentOpen = open !== false;
  const el = document.getElementById('agentPanel');
  if (el) el.classList.toggle('hidden', !S.agentOpen);
  bus.emit(EV.PANEL_CHANGED, { leftOpen: S.leftOpen, rightOpen: S.rightOpen, agentOpen: S.agentOpen, assetsTab: S.assetsTab });
  if (S.agentOpen) M.panels?.onAgentOpen?.();
}

export async function sendAgentMessage(input, maybeOpts = {}) {
  const opts = typeof input === 'string' ? { ...maybeOpts, goal: input } : { ...(input || {}) };
  const goal = String(opts.goal || opts.text || '').trim();
  if (!goal) throw new Error('先写下你想让 AI 做什么');
  if (!S.doc) throw new Error('先打开一张画布');
  const mode = opts.mode || 'plan';
  const canvasId = S.doc.id;
  const chatModel = String(opts.chatModel || '').trim() || undefined;
  const genSettings = opts.genSettings || undefined;

  const nodesBrief = S.doc.nodes.slice(0, 30).map((n) => ({
    id: n.id, title: n.title, kind: n.kind, prompt: (n.prompt || '').slice(0, 240),
  }));
  const selectedBrief = S.doc.nodes.filter((n) => S.sel.has(n.id)).slice(0, 8).map((n) => ({
    id: n.id, title: n.title, kind: n.kind, prompt: (n.prompt || '').slice(0, 1200), text: (n.text || '').slice(0, 1200),
    ratio: n.ratio, params: n.params || {},
    upstream: collectUpstreamRefs(n.id).map((u) => u.title),
  }));
  const edgesBrief = S.doc.edges.slice(0, 60).map((e) => ({ from: e.from, to: e.to }));

  if (mode === 'act') {
    const res = await api('/api/agent/act', {
      method: 'POST',
      body: { canvasId, goal, allowRun: false, chatModel, genSettings },
      timeoutMs: 180000,
    });
    await _syncDocFromServer({ keepView: true }).catch(() => {});
    bus.emit(EV.CANVAS_CHANGED, { structural: true });
    return { mode: 'act', say: plainText(res.say || '已经帮你改好了'), results: res.results || [], changed: Boolean(res.changed), chatModel: res.chatModel || chatModel };
  }

  const res = await api('/api/agent/plan', {
    method: 'POST',
    body: {
      goal,
      canvasId,
      mode: ['prompt', 'plan', 'chat'].includes(mode) ? mode : 'plan',
      skill: String(opts.skill || ''),
      chatModel,
      genSettings,
      context: { nodes: nodesBrief, selected: selectedBrief, edges: edgesBrief, mentioned: opts.mentioned || [] },
    },
    timeoutMs: 120000,
  });
  if (res && res.summary) res.summary = plainText(res.summary);
  if (res && res.error) res.error = plainText(res.error);
  if (res && res.say) res.say = plainText(res.say);
  return res;
}

export function applyAgentPlan(plan, { selectedNodeKeys = null, includeUpdates = true, defaultParams = null } = {}) {
  if (!plan) return;
  pushHistory();
  // 先执行对已存在节点的改写
  if (includeUpdates && Array.isArray(plan.updates)) {
    for (const u of plan.updates) {
      const n = S.doc.nodes.find((x) => x.id === u.nodeId);
      if (!n) continue;
      const patch = {};
      if (u.title) patch.title = String(u.title).slice(0, 60);
      if (u.prompt !== undefined) patch.prompt = String(u.prompt);
      if (u.text !== undefined) patch.text = String(u.text);
      updateNode(n.id, patch, { history: false, structural: true });
    }
  }
  const rawNodes = Array.isArray(plan.nodes) ? plan.nodes : [];
  const filtered = selectedNodeKeys
    ? rawNodes.filter((n, i) => selectedNodeKeys.has(n.key || n.id || `idx_${i}`))
    : rawNodes;
  const baseX = (M.viewport?.screenToWorld ? M.viewport.screenToWorld(window.innerWidth * 0.3, window.innerHeight * 0.26).x : 0);
  const baseY = (M.viewport?.screenToWorld ? M.viewport.screenToWorld(window.innerWidth * 0.3, window.innerHeight * 0.26).y : 0);
  const idMap = new Map();
  const created = [];
  filtered.forEach((raw, i) => {
    const kind = raw.kind === 'video' ? 'video' : (raw.kind === 'text' ? 'text' : 'image');
    const dp = defaultParams && typeof defaultParams === 'object' ? defaultParams : {};
    const ratio = raw.ratio || (kind === 'text' ? 'auto' : (dp.ratio && dp.ratio !== 'auto' ? dp.ratio : '9:16'));
    const sz = nodeSizeForRatio(ratio, kind === 'text' ? 280 : 300, kind);
    const kindModel = kind === 'video' ? dp.videoModel : (kind === 'image' ? dp.imageModel : '');
    const baseParams = {
      ...(kindModel ? { model: kindModel } : {}),
      ratio,
      ...(dp.quality ? { quality: dp.quality } : {}),
      ...(kind === 'video' && dp.duration ? { duration: dp.duration } : {}),
      ...(kind === 'image' && dp.count ? { count: dp.count } : {}),
      ...(raw.params || {}),
      ratio: raw.ratio || (dp.ratio && kind !== 'text' ? dp.ratio : ratio),
    };
    const node = normalizeNode({
      id: uid('n'), kind,
      title: raw.title || defaultTitleFor(kind),
      prompt: raw.prompt || '', text: raw.text || '',
      ratio: baseParams.ratio, params: normalizeNodeParams(baseParams, kind === 'video' ? 'video' : 'image'),
      x: Math.round(baseX + i * 360), y: Math.round(baseY + (i % 2) * 40),
      w: sz.w, h: sz.h,
    });
    S.doc.nodes.push(node);
    idMap.set(raw.key || raw.id || `idx_${rawNodes.indexOf(raw)}`, node.id);
    created.push({ raw, node });
  });
  for (const { raw, node } of created) {
    if (raw.ref) {
      const from = idMap.get(String(raw.ref));
      if (from && from !== node.id) S.doc.edges.push({ id: uid('e'), from, to: node.id });
    }
  }
  markDirty();
  bus.emit(EV.CANVAS_CHANGED, { structural: true });
  selectNodes(created.map((c) => c.node.id));
  setTimeout(() => M.viewport?.focusNode?.(created[0]?.node.id), 120);
  return created.map((c) => c.node);
}


/* ── 画布与项目关联：与 canvas_link.py 同一套 projectId 口径 ── */

export function normCanvasVer(v) {
  const s = String(v || '').trim();
  if (!s || s === '默认版' || s === 'default') return '';
  return s;
}

function normProjectDirPath(dir) {
  return String(dir || '').trim().replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

function sha1HexFallback(bytes) {
  const ml = bytes.length * 8;
  const withOne = new Uint8Array(((bytes.length + 9 + 63) >> 6) << 6);
  withOne.set(bytes);
  withOne[bytes.length] = 0x80;
  const dv = new DataView(withOne.buffer);
  dv.setUint32(withOne.length - 8, Math.floor(ml / 4294967296), false);
  dv.setUint32(withOne.length - 4, ml >>> 0, false);
  let h0 = 0x67452301, h1 = 0xefcdab89, h2 = 0x98badcfe, h3 = 0x10325476, h4 = 0xc3d2e1f0;
  const w = new Uint32Array(80);
  const rol = (x, n) => ((x << n) | (x >>> (32 - n))) >>> 0;
  for (let off = 0; off < withOne.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4, false);
    for (let i = 16; i < 80; i++) w[i] = rol(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
    let a = h0, b = h1, c = h2, d = h3, e = h4;
    for (let i = 0; i < 80; i++) {
      let f, k;
      if (i < 20) { f = (b & c) | ((~b) & d); k = 0x5a827999; }
      else if (i < 40) { f = b ^ c ^ d; k = 0x6ed9eba1; }
      else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8f1bbcdc; }
      else { f = b ^ c ^ d; k = 0xca62c1d6; }
      const t = (rol(a, 5) + f + e + k + w[i]) >>> 0;
      e = d; d = c; c = rol(b, 30); b = a; a = t;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0; h4 = (h4 + e) >>> 0;
  }
  return [h0, h1, h2, h3, h4].map((n) => n.toString(16).padStart(8, '0')).join('');
}

export async function projectIdOfDir(dir) {
  const norm = normProjectDirPath(dir);
  if (!norm) return '';
  const bytes = new TextEncoder().encode(norm);
  let hex = '';
  if (window.crypto && window.crypto.subtle && window.crypto.subtle.digest) {
    try {
      const digest = await window.crypto.subtle.digest('SHA-1', bytes);
      hex = Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
    } catch {}
  }
  if (!hex) hex = sha1HexFallback(bytes);
  return 'p' + hex.slice(0, 16);
}

export async function resolveProjectInfo(ctx = {}) {
  const project = String(ctx.project || ctx.projectName || '').trim();
  const dir = String(ctx.dir || ctx.projectDir || '').trim();
  const version = normCanvasVer(ctx.version);
  const projectId = String(ctx.projectId || '').trim() || (dir ? await projectIdOfDir(dir) : '');
  return { projectId, projectName: project, version, dir };
}

export function docMatchesProject(c, info) {
  if (!c || !info) return false;
  if (normCanvasVer(c.version) !== normCanvasVer(info.version)) return false;
  if (info.projectId) {
    const cpid = String(c.projectId || '').trim();
    if (cpid) return cpid === info.projectId;
    return Boolean(info.projectName) && String(c.projectName || '') === info.projectName;
  }
  return Boolean(info.projectName) && String(c.projectName || '') === info.projectName;
}

function projectKeyOf(info) {
  const idPart = info.projectId ? ('id:' + info.projectId) : ('name:' + (info.projectName || ''));
  return idPart + '|' + normCanvasVer(info.version);
}

function rememberProjectCanvas() {
  if (!S.doc || !S.doc.id) return;
  const pid = String(S.doc.projectId || '').trim();
  const pname = String(S.doc.projectName || '').trim();
  if (!pid && !pname) return;
  const key = projectKeyOf({ projectId: pid, projectName: pname, version: S.doc.version });
  const map = { ...(UiPrefs.get('lastCanvasByProject', {}) || {}) };
  map[key] = S.doc.id;
  const entries = Object.entries(map);
  const trimmed = entries.length > 100 ? Object.fromEntries(entries.slice(entries.length - 100)) : Object.fromEntries(entries);
  UiPrefs.set('lastCanvasByProject', trimmed);
}

export async function setCanvasMeta(canvasId, meta = {}) {
  const id = canvasId || (S.doc && S.doc.id);
  if (!id) return null;
  if (S.doc && S.doc.id === id && (S.saveState === 'dirty' || _saveTimer)) {
    await saveNow().catch(() => {});
  }
  const body = { baseUpdatedAt: (S.doc && S.doc.id === id) ? (Number(S.doc.updatedAt) || 0) : 0 };
  for (const k of ['projectId', 'projectName', 'version', 'title']) {
    if (meta[k] !== undefined && meta[k] !== null) body[k] = String(meta[k]);
  }
  const res = await api('/api/canvases/' + encodeURIComponent(id), { method: 'PUT', body });
  if (S.doc && S.doc.id === id && res) {
    if (res.canvas) {
      if (body.projectId !== undefined) S.doc.projectId = res.canvas.projectId || '';
      if (body.projectName !== undefined) S.doc.projectName = res.canvas.projectName || '';
      if (body.version !== undefined) S.doc.version = res.canvas.version || '';
      if (body.title !== undefined) S.doc.title = res.canvas.title || S.doc.title;
    }
    if (res.updatedAt) S.doc.updatedAt = res.updatedAt;
  }
  await refreshCanvases().catch(() => {});
  bus.emit(EV.CANVAS_META_CHANGED, { id });
  return res;
}

export async function bindCanvasToProject(canvasId, target = {}) {
  const id = canvasId || (S.doc && S.doc.id);
  if (!id) return { ok: false };
  const info = await resolveProjectInfo(target);
  if (!info.projectId && !info.projectName) {
    toast('先在工作台左边选好要关联的项目', 'info');
    return { ok: false };
  }
  await refreshCanvases().catch(() => {});
  const curTitle = (S.doc && S.doc.id === id && S.doc.title)
    || ((S.canvases || []).find((c) => c.id === id) || {}).title
    || '这张画布';
  const others = (S.canvases || []).filter((c) => c.id !== id && docMatchesProject(c, info));
  if (others.length) {
    const ok = await openConfirm({
      title: '把这张设为项目的画布？',
      summaryRows: [
        ['项目', info.projectName || info.projectId],
        ['当前这张画布', curTitle],
        ['原项目画布', others.map((o) => o.title || '未命名').slice(0, 2).join('、') + (others.length > 2 ? ' 等' : '')],
      ],
      note: '原来那张不会被删，只会改成未关联留在画布列表里；以后切到这个项目会优先打开你现在这张。',
      confirmText: '就用这张',
      cancelText: '不改了',
    });
    if (!ok) return { ok: false, cancelled: true };
    for (const o of others) {
      await setCanvasMeta(o.id, { projectId: '', projectName: '', version: '' }).catch(() => {});
    }
  }
  await setCanvasMeta(id, { projectId: info.projectId, projectName: info.projectName, version: info.version });
  if (!S.doc || S.doc.id !== id) {
    await openCanvas(id).catch(() => {});
  }
  rememberProjectCanvas();
  toast('已关联到项目「' + (info.projectName || '当前项目') + '」', 'ok');
  return { ok: true };
}

export async function unbindCanvasProject(canvasId) {
  const id = canvasId || (S.doc && S.doc.id);
  if (!id) return;
  await setCanvasMeta(id, { projectId: '', projectName: '', version: '' });
  toast('已取消项目关联，这张画布现在是自由画布', 'ok');
}

/* 按项目与版本定位（或新建）对应画布；focusActive 只在「去画布看」时聚焦正在跑的节点 */
export async function openProjectCanvas(ctx = {}, opts = {}) {
  const info = await resolveProjectInfo(ctx);
  const { projectId, projectName: project, version } = info;
  try { await refreshCanvases(); } catch {}

  const list = Array.isArray(S.canvases) ? S.canvases : [];
  let target = null;
  const pkey = projectKeyOf(info);
  if (opts.preferLast !== false && (projectId || project)) {
    const lastMap = UiPrefs.get('lastCanvasByProject', {}) || {};
    const lastId = String(lastMap[pkey] || '');
    if (lastId) target = list.find((c) => c.id === lastId && docMatchesProject(c, info)) || null;
  }
  if (!target) target = list.find((c) => docMatchesProject(c, info)) || null;

  if (target && target.id) {
    const patch = {};
    if (projectId && !target.projectId) patch.projectId = projectId;
    if (project && !target.projectName) patch.projectName = project;
    if (Object.keys(patch).length) await setCanvasMeta(target.id, patch).catch(() => {});
    if (!S.doc || S.doc.id !== target.id) await openCanvas(target.id);
  } else {
    const title = String(opts.title || project || '未命名画布').slice(0, 60);
    const meta = { version };
    if (projectId) meta.projectId = projectId;
    if (project) meta.projectName = project;
    const created = await createCanvas(title, meta);
    if (created && created.id && (!S.doc || S.doc.id !== created.id)) await openCanvas(created.id).catch(() => {});
  }

  if (opts.focusActive !== false) {
    await new Promise((r) => setTimeout(r, 250));
    const nodes = (S.doc && S.doc.nodes) || [];
    let focusId = opts.nodeId && nodes.some((n) => n.id === opts.nodeId) ? opts.nodeId : '';
    if (!focusId) {
      const activeNode = nodes.find((n) => n.status === 'running' || n.status === 'queued');
      if (activeNode) focusId = activeNode.id;
    }
    if (focusId) {
      selectNodes([focusId]);
      setTimeout(() => { try { M.viewport?.focusNode?.(focusId); } catch {} }, 120);
    }
  }
  return S.doc;
}

/* ── 一键收进工作台当前项目 ── */
let importingToWbBusy = false;

function guessWbOrigin(explicit) {
  const okHttp = (v) => {
    try {
      const u = new URL(String(v || ''));
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
      if (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') return '';
      return u.origin;
    } catch { return ''; }
  };
  if (explicit) return okHttp(explicit);
  if (S.workbenchContext && S.workbenchContext.wbOrigin) return okHttp(S.workbenchContext.wbOrigin);
  try {
    if (window.location.ancestorOrigins && window.location.ancestorOrigins.length) {
      const o = okHttp(window.location.ancestorOrigins[0]);
      if (o && o !== window.location.origin) return o;
    }
  } catch {}
  try {
    if (document.referrer) {
      const o = okHttp(new URL(document.referrer).origin);
      if (o && o !== window.location.origin) return o;
    }
  } catch {}
  return '';
}

export async function importToWorkbench(target, opts = {}) {
  if (importingToWbBusy) {
    toast('正在收进工作台，稍等一下', 'info', 2500);
    return { ok: false, busy: true };
  }
  const ids = [];
  const pushId = (v) => {
    const s = String(v || '').trim();
    if (s && !ids.includes(s) && ids.length < 30) ids.push(s);
  };
  const collectNode = (node) => {
    if (!node) return;
    const arr = nodeAssets(node) || [];
    if (opts.allVersions) arr.forEach((a) => pushId(a && a.id));
    else {
      const cur = getActiveAsset(node);
      if (cur && cur.id) pushId(cur.id);
    }
  };

  if (Array.isArray(target) && target.length) {
    target.forEach(pushId);
  } else if (typeof target === 'string' && target.trim()) {
    const node = S.doc && (S.doc.nodes || []).find((n) => n.id === target);
    if (node) collectNode(node);
    else pushId(target);
  } else {
    const selIds = Array.from(S.sel || []);
    for (const nid of selIds) {
      const node = S.doc && (S.doc.nodes || []).find((n) => n.id === nid);
      if (node) collectNode(node);
    }
    if (!ids.length && S.composerTargetId) {
      const tnode = S.doc && (S.doc.nodes || []).find((n) => n.id === S.composerTargetId);
      if (tnode) collectNode(tnode);
    }
  }

  if (!ids.length) {
    toast('先在画布上点选要收进工作台的图片或视频', 'info', 3500);
    return { ok: false, error: '没选素材' };
  }

  const projectDir = String((S.workbenchContext && S.workbenchContext.dir) || opts.projectDir || '').trim();
  const wbOrigin = guessWbOrigin(opts.wbOrigin);
  importingToWbBusy = true;
  try {
    const res = await api('/api/native/to-workbench', {
      method: 'POST',
      body: { ids, ...(projectDir ? { projectDir } : {}), ...(wbOrigin ? { wbOrigin } : {}), version: String((S.workbenchContext && S.workbenchContext.version) || opts.version || '') },
      timeoutMs: 90000,
    });
    const imported = Number(res && res.imported || 0);
    if (imported > 0) {
      toast(plainText((res && res.message) || '已收进工作台当前项目，去②栏/③栏就能看到'), 'ok', 4800);
      try {
        if (window.parent && window.parent !== window) {
          window.parent.postMessage({ type: 'hb:canvas-imported', ids, imported, message: plainText((res && res.message) || '') || '已收进工作台当前项目' }, window.location.origin);
        }
      } catch {}
    } else {
      const whyRaw = (Array.isArray(res && res.skipped) && res.skipped[0] && res.skipped[0].why) ? String(res.skipped[0].why) : '';
      const isDup = /相同|重复|已有|已存在|已收|已投放|清单里/.test(whyRaw);
      const dupText = ids.length > 1 ? '这几件素材已经在当前项目里了，不用重复收' : '这张图已经在当前项目里了，不用重复收';
      toast(plainText(isDup ? dupText : (whyRaw || (res && (res.message || res.error)) || dupText)), 'info', 4800);
    }
    return { ok: true, imported, ids, data: res };
  } catch (err) {
    const msg = plainText((err && err.message) || '') || '收进工作台没成功，先在工作台里选好项目再试一次';
    toast(msg, 'bad', 5500);
    return { ok: false, error: msg };
  } finally {
    importingToWbBusy = false;
  }
}
