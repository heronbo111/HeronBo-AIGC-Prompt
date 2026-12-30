/* HeronBo 画布 v2 底部生成坞：提示词、@ 提及、参考缩略图、动态参数芯片与发送 */
import {
  S, M, bus, EV, $, icon, toast, plainText, esc, clamp, coverUrl, mediaUrl, fmtDuration,
  modelById, defaultModelFor, normalizeNodeParams, getActiveAsset,
} from './core.js';
import * as actions from './actions.js';

let initialized = false;
let dom = {};
let popoverEl = null;
let popoverState = null;
let mentionState = null;
let sendInFlight = false;
let syncTimer = null;
let canvasRefreshTimer = null;
let lastParamSig = '';
let lastTargetKey = '__init__';
let composing = false;
let refCountEl = null;
let resizeObserver = null;

/* ── 读取草稿与目标卡 ── */

function activeTargetNode() {
  if (!S.composerTargetId || !S.doc || !Array.isArray(S.doc.nodes)) return null;
  const id = String(S.composerTargetId);
  return S.doc.nodes.find((n) => n && String(n.id) === id) || null;
}

function draftKind() {
  return S.composerDraft && S.composerDraft.kind === 'video' ? 'video' : 'image';
}

function makeAssetLookup() {
  const map = new Map();
  const list = Array.isArray(S.allAssets) ? S.allAssets : [];
  for (const a of list) {
    if (a && a.id !== undefined && a.id !== null) map.set(String(a.id), a);
  }
  const nodes = Array.isArray(S.doc?.nodes) ? S.doc.nodes : [];
  for (const n of nodes) {
    for (const a of Array.isArray(n?.assets) ? n.assets : []) {
      if (!a || a.id === undefined || a.id === null) continue;
      const key = String(a.id);
      const old = map.get(key);
      if (!old || !old.kind) map.set(key, a);
    }
  }
  return map;
}

function ensureDraftShape() {
  if (!S.composerDraft || typeof S.composerDraft !== 'object') {
    S.composerDraft = {
      kind: 'image',
      prompt: '',
      refAssetIds: [],
      subjectIds: [],
      params: normalizeNodeParams({}, 'image'),
    };
  }
  const d = S.composerDraft;
  if (!Array.isArray(d.refAssetIds)) d.refAssetIds = [];
  if (!Array.isArray(d.subjectIds)) d.subjectIds = [];
  if (typeof d.prompt !== 'string') d.prompt = String(d.prompt ?? '');
  if (!d.params || typeof d.params !== 'object') d.params = {};
  d.kind = d.kind === 'video' ? 'video' : 'image';

  d.params = normalizeNodeParams(d.params, d.kind);
  if (!d.params.kind) d.params.kind = d.kind;
  const model = modelById(d.params.model) || defaultModelFor(d.kind);
  if (model && !qualitySupported(model)) d.params.quality = '';
  if (model && !model.supportsTransparent) d.params.transparent = false;
  if (d.kind === 'video') d.params.count = 1;
}

/* ── 模型能力读取（全部由 S.models 提供） ── */

function ratiosFor(model, kind) {
  if (model && Array.isArray(model.ratios) && model.ratios.length) return model.ratios.slice();
  return kind === 'video'
    ? ['auto', '21:9', '16:9', '4:3', '1:1', '3:4', '9:16']
    : ['auto', '21:9', '16:9', '3:2', '4:3', '1:1', '3:4', '2:3', '9:16', '9:21'];
}

function qualityOptionsFor(model) {
  if (!model) return [];
  const source = Array.isArray(model.qualityOptions) && model.qualityOptions.length
    ? model.qualityOptions
    : (Array.isArray(model.qualities) ? model.qualities : []);
  const out = [];
  for (const item of source) {
    let value = '';
    let label = '';
    if (item && typeof item === 'object') {
      value = String(item.value != null ? item.value : (item.label || '')).trim().toLowerCase();
      label = String(item.label != null ? item.label : value).trim();
    } else {
      value = String(item == null ? '' : item).trim().toLowerCase();
      label = String(item == null ? '' : item).trim();
    }
    if (!value) continue;
    if (out.some((o) => o.value === value)) continue;
    out.push({ value, label: label || value.toUpperCase() });
  }
  return out;
}

function qualitySupported(model) {
  if (!model) return false;
  const options = qualityOptionsFor(model);
  const declared = model.hasQualityParam !== undefined ? Boolean(model.hasQualityParam) : options.length > 0;
  return declared && options.length > 0;
}

function countsFor(model) {
  if (!model) return [1];
  const nums = [];
  for (const item of Array.isArray(model.counts) ? model.counts : []) {
    const n = Math.round(Number(item));
    if (Number.isInteger(n) && n >= 1 && n <= 8 && !nums.includes(n)) nums.push(n);
  }
  nums.sort((a, b) => a - b);
  if (!nums.length) {
    const max = Math.round(Number(model.maxCount) || 8);
    for (let i = 1; i <= clamp(max, 1, 8); i++) nums.push(i);
  }
  return nums.length ? nums : [1];
}

function durationRange(model) {
  const is2 = /2\.0/.test(String(model?.nativeModel || model?.id || ''));
  const contractMax = is2 ? 15 : 30;
  const raw = model && model.duration && typeof model.duration === 'object' ? model.duration : {};
  const min = 4;
  const layoutMax = Math.round(Number(raw.max) || contractMax);
  const max = Math.max(min, Math.min(contractMax, layoutMax));
  const defRaw = Number(raw.default) || 10;
  const def = Math.round(clamp(defRaw, min, max));
  return { min, max, default: def };
}

function ratioLabel(ratio) {
  const r = String(ratio || 'auto');
  return r === 'auto' ? '自动' : r;
}

function ratioBoxHtml(ratio, maxW, maxH) {
  const r = String(ratio || 'auto');
  if (r === 'auto') {
    return `<span class="hb-ratio-box auto" style="width:${maxW}px;height:${maxH}px"></span>`;
  }
  const parts = r.split(':').map(Number);
  let w = maxW;
  let h = maxH;
  if (parts.length === 2 && parts[0] > 0 && parts[1] > 0) {
    const scale = Math.min(maxW / parts[0], maxH / parts[1]);
    w = Math.max(5, Math.round(parts[0] * scale));
    h = Math.max(5, Math.round(parts[1] * scale));
  }
  return `<span class="hb-ratio-box" style="width:${w}px;height:${h}px"></span>`;
}

function paramSignature() {
  const d = S.composerDraft || {};
  const p = d.params || {};
  return JSON.stringify([
    d.kind, p.model, p.ratio, p.quality, p.count, p.duration, Boolean(p.transparent),
    Array.isArray(S.models) ? S.models.length : 0,
  ]);
}

function hasDraftContent() {
  const d = S.composerDraft || {};
  return Boolean(String(d.prompt || '').trim())
    || (Array.isArray(d.refAssetIds) && d.refAssetIds.length > 0)
    || (Array.isArray(d.subjectIds) && d.subjectIds.length > 0);
}

/* ── 参考素材汇总与来源标注 ── */

function getEffectiveRefs(lookup) {
  ensureDraftShape();
  const target = activeTargetNode();
  const draft = S.composerDraft;
  const eff = actions.collectEffectiveRefs(target, draft);
  const map = lookup || makeAssetLookup();
  const usable = [];
  for (const raw of eff.assetIds || []) {
    const id = String(raw || '');
    if (!id || usable.includes(id)) continue;
    usable.push(id);
  }
  const maxRefs = Math.max(1, Number(eff.maxRefs) || 30);
  const shown = usable.slice(0, maxRefs);
  const entries = shown.map((id, index) => ({
    index,
    refIndex: index,
    id,
    asset: map.get(id) || null,
  }));
  return {
    ...eff,
    assetIds: shown,
    allCount: Number(eff.allCount) || usable.length,
    maxRefs,
    entries,
  };
}


function buildRefEntries(eff) {
  const d = S.composerDraft;
  const target = eff.target;
  const manualSet = new Set((d.refAssetIds || []).map(String));
  const subjectIds = Array.from(new Set([
    ...(Array.isArray(d.subjectIds) ? d.subjectIds : []),
    ...(Array.isArray(target?.subjectIds) ? target.subjectIds : []),
  ].map(String)));
  const subjectById = new Map((Array.isArray(S.subjects) ? S.subjects : []).map((s) => [String(s.id), s]));
  const subjectAssetSource = new Map();
  for (const sid of subjectIds) {
    const subj = subjectById.get(sid);
    if (!subj) continue;
    for (const aid of Array.isArray(subj.assetIds) ? subj.assetIds : []) {
      const key = String(aid);
      if (!subjectAssetSource.has(key)) subjectAssetSource.set(key, subj);
    }
  }
  const upstreamByAsset = new Map();
  for (const info of Array.isArray(eff.upstreamInfo) ? eff.upstreamInfo : []) {
    const key = String(info?.asset?.id || '');
    if (key && !upstreamByAsset.has(key)) upstreamByAsset.set(key, info);
  }

  return eff.entries.map((entry) => {
    const id = entry.id;
    let sourceType = 'extra';
    let sourceLabel = plainText(entry.asset?.name || `参考 ${entry.index + 1}`);
    let removable = false;
    let removeKind = '';
    let removeId = '';
    let subject = null;
    let upstream = null;
    if (manualSet.has(id)) {
      sourceType = 'manual';
      sourceLabel = '手动';
      removable = true;
      removeKind = 'manual';
      removeId = id;
    } else if (subjectAssetSource.has(id)) {
      const subj = subjectAssetSource.get(id);
      sourceType = 'subject';
      sourceLabel = plainText(subj.name || '角色');
      removable = true;
      removeKind = 'subject';
      removeId = String(subj.id);
      subject = subj;
    } else if (upstreamByAsset.has(id)) {
      const info = upstreamByAsset.get(id);
      sourceType = 'upstream';
      sourceLabel = '连线';
      removable = true;
      removeKind = 'upstream';
      removeId = String(info?.node?.id || '');
      upstream = info;
    }
    return {
      ...entry,
      sourceType,
      sourceLabel,
      removable,
      removeKind,
      removeId,
      subject,
      upstream,
    };
  });
}

function renderRefHtml(entry, fl = null) {
  const asset = entry.asset;
  const label = plainText(entry.sourceLabel || '参考');
  const name = entry.sourceType === 'upstream' ? plainText(entry.upstream?.node?.title || '') : (asset ? plainText(asset.name || '') : '');
  const tips = [`图${entry.index + 1}（${label}）`, `写 @图${entry.index + 1} 引用这张`];
  if (name) tips.push(`来自「${name}」`);
  if (entry.removable) {
    tips.push(entry.removeKind === 'subject' ? '点右上角 × 去掉这个角色' : (entry.removeKind === 'upstream' ? '点右上角 × 移除参考并断开连线' : '点右上角 × 移除这个参考'));
  }
  const title = tips.join(' · ');

  let mediaHtml = `<span class="hb-ref-ph">${icon(asset?.kind === 'video' ? 'video' : (asset?.kind === 'audio' ? 'audio' : 'image'), 18)}</span>`;
  if (asset && asset.kind !== 'audio') {
    const isVideo = asset.kind === 'video';
    if (isVideo && !(asset.coverId || asset.previewId || asset.thumbUrl)) {
      const src = mediaUrl(asset);
      if (src) mediaHtml = `<video class="hb-ref-media" src="${esc(src)}" muted preload="metadata" playsinline></video>`;
    } else {
      const src = coverUrl(asset);
      if (src) mediaHtml = `<img class="hb-ref-media" src="${esc(src)}" alt="${esc(name || label)}" draggable="false" loading="lazy">`;
    }
  }
  const playHtml = asset && asset.kind === 'video'
    ? `<span class="hb-ref-play"><span>${icon('play', 11)}</span></span>`
    : '';
  const durationHtml = asset && asset.kind === 'video' && Number(asset.duration) > 0
    ? `<span class="hb-ref-dur">${esc(fmtDuration(asset.duration))}</span>`
    : '';
  const removeTitle = entry.removeKind === 'subject' ? '去掉这个角色' : (entry.removeKind === 'upstream' ? '移除参考并断开这条连线' : '移除这个参考');
  const removeHtml = entry.removable
    ? `<button type="button" class="hb-ref-x" data-ref-remove="${esc(entry.removeKind)}" data-ref-id="${esc(entry.removeId)}" title="${removeTitle}" aria-label="${removeTitle}">${icon('x', 11)}</button>`
    : '';
  const numHtml = entry.index >= 0 ? `<span class="hb-ref-num">图${entry.index + 1}</span>` : '';

  return `<div class="hb-ref ${entry.removable ? 'has-remove' : ''} ${asset && asset.kind === 'video' ? 'is-video' : ''} ${fl && fl.dim ? 'is-dim' : ''}" title="${esc(fl ? fl.tip : title)}">
    ${mediaHtml}${playHtml}${durationHtml}${numHtml}
    <span class="hb-ref-tag ${fl && !fl.dim ? 'is-fl' : ''}">${esc(fl ? fl.tag : label)}</span>
    ${removeHtml}
  </div>`;
}

function renderRefs() {
  if (!dom.refs) return;
  ensureDraftShape();
  const lookup = makeAssetLookup();
  const eff = getEffectiveRefs(lookup);
  const entries = buildRefEntries(eff);
  const flActive = draftKind() === 'video' && S.composerDraft?.params?.videoRefMode === 'first_last';
  let flImgCount = 0;
  const flById = new Map();
  if (flActive) {
    for (const entry of entries) {
      const k = entry.asset?.kind || 'image';
      if (k !== 'video' && k !== 'audio') {
        flImgCount += 1;
        if (flImgCount === 1) flById.set(entry.id, { tag: '首帧', dim: false, tip: `图${entry.index + 1} 作为首帧 · 首尾帧模式用这张图当第 0 秒画面` });
        else if (flImgCount === 2) flById.set(entry.id, { tag: '尾帧', dim: false, tip: `图${entry.index + 1} 作为尾帧 · 首尾帧模式用这张图当最后一帧` });
        else flById.set(entry.id, { tag: '略过', dim: true, tip: '首尾帧模式只带前 2 张图片，这张这次不参与生成（切回全能参考即可恢复）' });
      } else {
        flById.set(entry.id, { tag: '略过', dim: true, tip: '首尾帧模式不带视频或声音参考，切回全能参考即可恢复' });
      }
    }
  }

  dom.refs.innerHTML = entries.map((entry) => renderRefHtml(entry, flActive ? (flById.get(entry.id) || null) : null)).join('');
  const has = entries.length > 0;
  dom.refs.classList.toggle('hidden', !has);
  dom.refBar?.classList.toggle('is-empty', !has);

  if (refCountEl) {
    const maxRefs = Number(eff.maxRefs) || 0;
    const overflow = Math.max(0, (Number(eff.allCount) || 0) - maxRefs);
    if (has || overflow > 0) {
      refCountEl.classList.remove('hidden');
      if (flActive) {
        refCountEl.textContent = `首尾帧参考 ${Math.min(flImgCount, 2)}/2`;
        refCountEl.classList.toggle('warn', flImgCount === 0 || entries.length > flImgCount);
        refCountEl.title = flImgCount === 0 ? '首尾帧模式至少放 1 张图片当首帧' : '第 1 张图片作首帧、第 2 张作尾帧，标「略过」的参考本次不带';
      } else {
      refCountEl.textContent = overflow > 0
        ? `参考 ${entries.length}/${maxRefs} · 已忽略 ${overflow} 个`
        : `参考 ${entries.length}/${maxRefs}`;
      refCountEl.classList.toggle('warn', overflow > 0);
      refCountEl.title = overflow > 0
        ? `这个模型最多能放 ${maxRefs} 个参考，超出的 ${overflow} 个这次不参与生成`
        : `当前模型最多能放 ${maxRefs} 个参考，输入 @ 可以在提示词里引用某一号参考图`;
      }
    } else {
      refCountEl.classList.add('hidden');
      refCountEl.textContent = '';
      refCountEl.title = '';
      refCountEl.classList.remove('warn');
    }
  }
}

function removeReference(kind, id) {
  ensureDraftShape();
  const d = S.composerDraft;
  const rawId = String(id || '');
  if (!rawId) return;
  closeMention();
  if (kind === 'manual') {
    const before = d.refAssetIds.length;
    d.refAssetIds = d.refAssetIds.filter((x) => String(x) !== rawId);
    if (d.refAssetIds.length === before) return;
  } else if (kind === 'subject') {
    d.subjectIds = d.subjectIds.filter((x) => String(x) !== rawId);
    const target = activeTargetNode();
    if (target && Array.isArray(target.subjectIds) && target.subjectIds.some((x) => String(x) === rawId)) {
      const next = target.subjectIds.filter((x) => String(x) !== rawId);
      try { actions.updateNode(target.id, { subjectIds: next }, { history: false, silent: true }); } catch {}
    }
  } else if (kind === 'upstream') {
    const target = activeTargetNode();
    if (!target || !S.doc) return;
    const hitEdges = (S.doc.edges || []).filter((e) => e && e.from === rawId && e.to === target.id);
    if (!hitEdges.length) return;
    for (const e of hitEdges) actions.removeEdge(e.id);
    toast('已移除这个参考并断开连线', 'info', 2200);
  } else {
    return;
  }
  lastParamSig = '';
  refreshInternal();
}

/* ── 顶部提示与操作按钮 ── */

function updateTopButtons() {
  const target = activeTargetNode();
  if (dom.clearBtn) dom.clearBtn.classList.toggle('hidden', Boolean(target) || !hasDraftContent());
  if (dom.unbindBtn) dom.unbindBtn.classList.toggle('hidden', !target);
}

function renderTop() {
  const target = activeTargetNode();
  if (dom.hint) {
    if (target) {
      const title = plainText(target.title || '未命名卡片');
      dom.hint.textContent = `正在改：节点「${title}」 · 重抽会存为新版本，不覆盖旧图`;
    } else {
      dom.hint.textContent = '新建模式 · 生成后放在当前视野中间';
    }
  }
  updateTopButtons();
}

function blankDraft(kind) {
  const k = kind === 'video' ? 'video' : 'image';
  return {
    kind: k,
    prompt: '',
    refAssetIds: [],
    subjectIds: [],
    params: normalizeNodeParams({}, k),
  };
}

function detachAndClearDraft() {
  ensureDraftShape();
  const kind = draftKind();
  const hadTarget = Boolean(S.composerTargetId);
  flushBoundSync();
  if (syncTimer) { clearTimeout(syncTimer); syncTimer = null; }
  closePopover();
  closeMention();
  if (S.composerTargetId) {
    try { actions.switchComposerTarget(null, { keepDraft: false }); } catch {}
  }
  S.composerDraft = blankDraft(kind);
  try {
    if (hadTarget && S.sel && (S.sel.size || S.selEdge)) actions.clearSelection();
  } catch {}
  lastParamSig = '';
  lastTargetKey = '__new__';
  refreshInternal({ forceParams: true });
}

/* ── 参数芯片渲染 ── */

function renderParams() {
  if (!dom.params) return;
  ensureDraftShape();
  const d = S.composerDraft;
  const kind = draftKind();
  const params = normalizeNodeParams(d.params, kind);
  const model = modelById(params.model) || defaultModelFor(kind);

  if (!model) {
    dom.params.innerHTML = `<button type="button" class="hb-chip hb-pchip" data-hb-param="model" title="模型清单还在加载"><span class="hb-pchip-ic" data-tone="model">${icon('sparkles', 13)}</span><span class="hb-pchip-label">模型还在加载…</span><span class="hb-chip-caret">${icon('chevronDown', 11)}</span></button>`;
    lastParamSig = paramSignature();
    return;
  }

  const parts = [];
  const modelLabel = plainText(model.label || model.id);
  parts.push(`<button type="button" class="hb-chip hb-pchip" data-hb-param="model" title="切换模型：${esc(modelLabel)}" aria-haspopup="menu">
    <span class="hb-pchip-ic" data-tone="model">${icon('sparkles', 13)}</span>
    <span class="hb-pchip-label">${esc(modelLabel)}</span>
    <span class="hb-chip-caret">${icon('chevronDown', 11)}</span>
  </button>`);

  const ratio = params.ratio || 'auto';
  parts.push(`<button type="button" class="hb-chip hb-pchip" data-hb-param="ratio" title="画幅比例：${esc(ratioLabel(ratio))}" aria-haspopup="menu">
    <span class="hb-pchip-ic" data-tone="ratio">${icon('grid', 13)}</span>
    <span class="hb-pchip-label">${esc(ratioLabel(ratio))}</span>
    <span class="hb-chip-caret">${icon('chevronDown', 11)}</span>
  </button>`);

  if (qualitySupported(model)) {
    const options = qualityOptionsFor(model);
    const currentQ = String(params.quality || '').toLowerCase();
    const found = options.find((o) => o.value === currentQ) || options[0];
    const qLabel = found ? found.label : '清晰度';
    parts.push(`<button type="button" class="hb-chip hb-pchip" data-hb-param="quality" title="清晰度：${esc(plainText(qLabel))}" aria-haspopup="menu">
      <span class="hb-pchip-ic" data-tone="quality">${icon('layers', 13)}</span>
      <span class="hb-pchip-label">${esc(plainText(qLabel))}</span>
      <span class="hb-chip-caret">${icon('chevronDown', 11)}</span>
    </button>`);
  } else {
    parts.push(`<span class="hb-chip hb-pchip hb-pchip-auto" data-param-static="quality" aria-disabled="true" title="这个模型在创作页就是自动匹配清晰度，不用手选">
      <span class="hb-pchip-ic" data-tone="quality">${icon('layers', 13)}</span>
      <span class="hb-pchip-label">自动清晰度</span>
    </span>`);
  }

  if (kind === 'video') {
    parts.push(`<button type="button" class="hb-chip hb-pchip" data-hb-param="duration" title="视频时长：${Number(params.duration) || 10} 秒" aria-haspopup="menu">
      <span class="hb-pchip-ic" data-tone="duration">${icon('clock', 13)}</span>
      <span class="hb-pchip-label">${Number(params.duration) || 10} 秒</span>
      <span class="hb-chip-caret">${icon('chevronDown', 11)}</span>
    </button>`);
    const vRefMode = params.videoRefMode === 'first_last' ? 'first_last' : 'omni';
    parts.push(`<button type="button" class="hb-chip hb-pchip ${vRefMode === 'first_last' ? 'active' : ''}" data-hb-param="videoRefMode" title="视频参考模式：全能参考可混放多素材；首尾帧只用前 2 张图分别作首帧和尾帧" aria-haspopup="menu">
      <span class="hb-pchip-ic" data-tone="ratio">${icon('grid', 13)}</span>
      <span class="hb-pchip-label">${vRefMode === 'first_last' ? '首尾帧' : '全能参考'}</span>
      <span class="hb-chip-caret">${icon('chevronDown', 11)}</span>
    </button>`);
  } else {
    parts.push(`<button type="button" class="hb-chip hb-pchip" data-hb-param="count" title="一次生成几张：${Number(params.count) || 1} 张" aria-haspopup="menu">
      <span class="hb-pchip-ic" data-tone="count">${icon('image', 13)}</span>
      <span class="hb-pchip-label">${Number(params.count) || 1} 张</span>
      <span class="hb-chip-caret">${icon('chevronDown', 11)}</span>
    </button>`);
  }

  if (model.supportsTransparent) {
    const on = Boolean(params.transparent);
    parts.push(`<button type="button" class="hb-chip hb-pchip hb-pchip-switch ${on ? 'on' : ''}" data-hb-param="transparent" role="switch" aria-checked="${on}" title="${on ? '透明背景已打开，再点一下关闭' : '打开透明背景，只对图片生效'}">
      <span class="hb-pchip-ic" data-tone="switch">${icon('scan', 13)}</span>
      <span class="hb-pchip-label">透明底</span>
      <span class="hb-switch-track"><span class="hb-switch-dot"></span></span>
    </button>`);
  }

  dom.params.innerHTML = parts.join('');
  lastParamSig = paramSignature();
  if (popoverState && !dom.params.contains(popoverState.anchor)) closePopover();
}

/* ── 参数变更与同步 ── */

function closePopover() {
  if (popoverState && popoverState.anchor) {
    try {
      popoverState.anchor.classList.remove('active');
      popoverState.anchor.setAttribute('aria-expanded', 'false');
    } catch {}
  }
  popoverState = null;
  if (popoverEl) {
    popoverEl.className = 'hb-pop-card hb-dd hidden';
    popoverEl.innerHTML = '';
    popoverEl.removeAttribute('style');
    popoverEl.removeAttribute('aria-label');
  }
}

function applyParam(type, rawValue) {
  ensureDraftShape();
  const d = S.composerDraft;
  const kind = draftKind();
  if (type === 'ratio') d.params.ratio = String(rawValue || 'auto');
  else if (type === 'quality') d.params.quality = String(rawValue || '').toLowerCase();
  else if (type === 'duration') d.params.duration = Number(rawValue) || 10;
  else if (type === 'count') d.params.count = Number(rawValue) || 1;
  else if (type === 'transparent') d.params.transparent = Boolean(rawValue);
  else if (type === 'videoRefMode') d.params.videoRefMode = rawValue === 'first_last' ? 'first_last' : 'omni';
  else return;

  d.params = normalizeNodeParams(d.params, kind);
  const model = modelById(d.params.model) || defaultModelFor(kind);
  if (!qualitySupported(model)) d.params.quality = '';
  if (!model?.supportsTransparent) d.params.transparent = false;

  closePopover();
  renderParams();
  if (type === 'videoRefMode') renderRefs();
  updateSendState();
  scheduleBoundNodeSync(120);
}

function applyModel(modelId) {
  const model = modelById(modelId);
  if (!model) return;
  ensureDraftShape();
  const d = S.composerDraft;
  const target = activeTargetNode();
  const nextKind = model.kind === 'video' ? 'video' : 'image';
  const oldParams = normalizeNodeParams(d.params, d.kind);
  const supportsQ = qualitySupported(model);

  d.kind = nextKind;
  d.params = normalizeNodeParams({
    ...oldParams,
    model: model.id,
    kind: nextKind,
    quality: supportsQ ? oldParams.quality : '',
    transparent: model.supportsTransparent ? oldParams.transparent : false,
    count: nextKind === 'video' ? 1 : oldParams.count,
    duration: oldParams.duration,
    ratio: oldParams.ratio,
  }, nextKind);
  if (!supportsQ) d.params.quality = '';
  if (!model.supportsTransparent) d.params.transparent = false;
  if (nextKind === 'video') d.params.count = 1;
  d.params = normalizeNodeParams(d.params, nextKind);
  if (!supportsQ) d.params.quality = '';

  closePopover();
  closeMention();

  let updatedNodeDirectly = false;
  if (target && (target.kind === 'image' || target.kind === 'video' || target.kind === 'upload') && target.kind !== nextKind) {
    try {
      actions.updateNode(target.id, {
        kind: nextKind,
        prompt: String(d.prompt || '').slice(0, 8000),
        params: d.params,
        ratio: d.params.ratio,
        subjectIds: Array.isArray(d.subjectIds) ? d.subjectIds.map(String).slice(0, 6) : [],
      }, { history: true });
      updatedNodeDirectly = true;
    } catch {}
  }

  lastParamSig = '';
  renderTop();
  renderRefs();
  renderParams();
  updateSendState();
  if (updatedNodeDirectly) {
    if (syncTimer) { clearTimeout(syncTimer); syncTimer = null; }
  } else {
    scheduleBoundNodeSync(120);
  }
}

function toggleTransparent() {
  ensureDraftShape();
  const kind = draftKind();
  const model = modelById(S.composerDraft.params.model) || defaultModelFor(kind);
  if (!model || !model.supportsTransparent) return;
  applyParam('transparent', !S.composerDraft.params.transparent);
}

/* ── 浮层下拉与提及菜单 ── */

function positionPopover(anchor) {
  if (!popoverEl || popoverEl.classList.contains('hidden') || !anchor || !document.contains(anchor)) return;
  popoverEl.style.maxHeight = '';
  popoverEl.style.overflowY = '';
  const rect = anchor.getBoundingClientRect();
  const minL = 68;
  const minT = 76;
  const padR = 14;
  const padB = 12;
  const compBox = document.getElementById('composer');
  const compTop = compBox ? compBox.getBoundingClientRect().top : rect.top;
  const anchorTop = Math.min(rect.top, compTop);
  const w = popoverEl.offsetWidth || 280;
  let h = popoverEl.offsetHeight || 220;
  let placedBelow = false;

  let top = anchorTop - h - 10;
  if (top < minT) {
    const belowTop = rect.bottom + 10;
    if (belowTop + h <= window.innerHeight - padB) {
      top = belowTop;
      placedBelow = true;
    } else {
      const availH = Math.max(180, anchorTop - minT - 10);
      popoverEl.style.maxHeight = Math.round(availH) + 'px';
      popoverEl.style.overflowY = 'auto';
      h = Math.min(h, availH);
      top = Math.max(minT, anchorTop - h - 10);
    }
  }

  let left = rect.left + rect.width / 2 - w / 2;
  left = clamp(left, minL, Math.max(minL, window.innerWidth - w - padR));
  popoverEl.style.left = Math.round(left) + 'px';
  popoverEl.style.top = Math.round(top) + 'px';

  const realH = popoverEl.offsetHeight || h;
  const realW = popoverEl.offsetWidth || w;
  if (!placedBelow && parseFloat(popoverEl.style.top) + realH > anchorTop - 6) {
    popoverEl.style.top = Math.max(minT, Math.round(anchorTop - realH - 10)) + 'px';
  }
  if (parseFloat(popoverEl.style.top) + realH > window.innerHeight - padB) {
    popoverEl.style.top = Math.max(minT, Math.round(window.innerHeight - padB - realH)) + 'px';
  }
  if (parseFloat(popoverEl.style.left) + realW > window.innerWidth - 8) {
    popoverEl.style.left = Math.max(minL, Math.round(window.innerWidth - realW - 12)) + 'px';
  }
}

function modelItemHtml(m, currentId) {
  const on = String(m.id) === String(currentId);
  const isJimeng = m.provider === 'jimeng-cli' || String(m.id).startsWith('jimeng-cli:');
  const label = plainText(m.label || m.id || '模型');
  const rawNote = String(m.note || '').replace(/即梦画布\s*CLI/g, '即梦积分').replace(/画布\s*CLI/g, '积分');
  const note = isJimeng ? rawNote : plainText(rawNote);
  const tag = isJimeng
    ? '<span class="hb-dd-tag hb-dd-tag-jm">积分</span>'
    : (m.default ? '<span class="hb-dd-tag">默认</span>' : '');
  const offCls = isJimeng && m.available === false ? ' is-off' : '';
  return `<button type="button" class="hb-dd-item${offCls} ${on ? 'on' : ''}" data-dd-value="${esc(String(m.id))}" role="menuitemradio" aria-checked="${on}">
    <span class="hb-dd-main">
      <span class="hb-dd-name">${esc(label)}</span>
      ${note ? `<span class="hb-dd-note">${esc(note)}</span>` : ''}
    </span>
    <span class="hb-dd-side">${tag}${on ? `<span class="hb-dd-check">${icon('check', 15)}</span>` : ''}</span>
  </button>`;
}

function buildModelPopoverHtml() {
  const d = S.composerDraft;
  const currentId = String(d.params.model || '');
  const models = Array.isArray(S.models) ? S.models.filter((m) => m && m.id) : [];
  const isExternal = (m) => Boolean(m.external) || (m.provider && m.provider !== 'doubao');
  const isJimeng = (m) => m.provider === 'jimeng-cli' || String(m.id).startsWith('jimeng-cli:');
  const groups = [
    { label: '图片模型', list: models.filter((m) => m.kind === 'image' && !isExternal(m)) },
    { label: '视频模型', list: models.filter((m) => m.kind === 'video' && !isExternal(m)) },
    { label: '即梦一键生成（用即梦积分）', list: models.filter((m) => isExternal(m) && isJimeng(m)) },
    { label: '其他渠道', list: models.filter((m) => isExternal(m) && !isJimeng(m)) },
  ].filter((g) => g.list.length);
  if (!groups.length) return '<div class="hb-dd-empty">模型清单还在加载，稍等一下再点</div>';
  return groups.map((g) => `<div class="hb-dd-group">
    <div class="hb-dd-label">${esc(g.label)}</div>
    ${g.list.map((m) => modelItemHtml(m, currentId)).join('')}
  </div>`).join('');
}

function buildVideoRefModePopoverHtml() {
  const cur = S.composerDraft.params?.videoRefMode === 'first_last' ? 'first_last' : 'omni';
  const opts = [
    { v: 'omni', label: '全能参考', desc: '可混放多张图、视频、声音一起当参考' },
    { v: 'first_last', label: '首尾帧', desc: '第 1 张图作首帧、第 2 张作尾帧，只放 1 张就是单首帧' },
  ];
  const items = opts.map((o) => {
    const on = o.v === cur;
    return `<button type="button" class="hb-dd-item ${on ? 'on' : ''}" data-dd-value="${o.v}" role="menuitemradio" aria-checked="${on}">
      <span class="hb-dd-main"><span class="hb-dd-name">${esc(o.label)}</span><span style="display:block;font-size:11px;opacity:.68;margin-top:2px;line-height:1.4">${esc(o.desc)}</span></span>
      <span class="hb-dd-side">${on ? `<span class="hb-dd-check">${icon('check', 15)}</span>` : ''}</span>
    </button>`;
  }).join('');
  return `<div class="hb-dd-head"><span class="hb-dd-head-title">视频参考模式</span></div><div class="hb-dd-group">${items}</div>`;
}

function buildRatioPopoverHtml() {
  const kind = draftKind();
  const params = normalizeNodeParams(S.composerDraft.params, kind);
  const model = modelById(params.model) || defaultModelFor(kind);
  const ratios = ratiosFor(model, kind);
  const current = String(params.ratio || 'auto');
  const head = model ? `<span class="hb-dd-sub">${esc(plainText(model.label || model.id))}</span>` : '';
  const tiles = ratios.map((r) => {
    const on = String(r) === current;
    const label = ratioLabel(r);
    return `<button type="button" class="hb-ratio-tile ${on ? 'on' : ''}" data-dd-value="${esc(String(r))}" role="menuitemradio" aria-checked="${on}" title="${esc(label)}">
      ${ratioBoxHtml(r, 22, 22)}
      <span class="hb-ratio-name">${esc(label)}</span>
    </button>`;
  }).join('');
  return `<div class="hb-dd-head"><span class="hb-dd-head-title">画幅比例</span>${head}</div>
    <div class="hb-ratio-grid">${tiles}</div>`;
}

function buildQualityPopoverHtml() {
  const kind = draftKind();
  const params = normalizeNodeParams(S.composerDraft.params, kind);
  const model = modelById(params.model) || defaultModelFor(kind);
  const options = qualityOptionsFor(model);
  const current = String(params.quality || '').toLowerCase();
  const items = options.map((o) => {
    const on = o.value === current;
    return `<button type="button" class="hb-dd-item ${on ? 'on' : ''}" data-dd-value="${esc(o.value)}" role="menuitemradio" aria-checked="${on}">
      <span class="hb-dd-main"><span class="hb-dd-name">${esc(plainText(o.label || o.value.toUpperCase()))}</span></span>
      <span class="hb-dd-side">${on ? `<span class="hb-dd-check">${icon('check', 15)}</span>` : ''}</span>
    </button>`;
  }).join('');
  return `<div class="hb-dd-head"><span class="hb-dd-head-title">清晰度</span></div>
    <div class="hb-dd-group">${items || '<div class="hb-dd-empty">这个模型暂时没有更多清晰度可选</div>'}</div>`;
}

function buildCountPopoverHtml() {
  const kind = draftKind();
  const params = normalizeNodeParams(S.composerDraft.params, kind);
  const model = modelById(params.model) || defaultModelFor(kind);
  const counts = countsFor(model);
  const current = Number(params.count) || 1;
  const maxCount = counts[counts.length - 1] || 1;
  const tiles = counts.map((n) => {
    const on = Number(n) === Number(current);
    return `<button type="button" class="hb-count-tile ${on ? 'on' : ''}" data-dd-value="${n}" role="menuitemradio" aria-checked="${on}">${n} 张</button>`;
  }).join('');
  return `<div class="hb-dd-head"><span class="hb-dd-head-title">一次出几张</span><span class="hb-dd-sub">选几张就同时排几个任务</span></div>
    <div class="hb-count-grid">${tiles}</div>
    <div class="hb-dd-foot">出完后都放进这张卡里翻页看，旧图不会丢；这个模型一次最多出 ${maxCount} 张。</div>`;
}

function buildDurationPopoverHtml() {
  const kind = draftKind();
  const params = normalizeNodeParams(S.composerDraft.params, kind);
  const model = modelById(params.model) || defaultModelFor(kind);
  const range = durationRange(model);
  const value = Math.round(clamp(Number(params.duration) || range.default, range.min, range.max));
  const presets = [4, 5, 10, 15, 30].filter((sec) => sec >= range.min && sec <= range.max);
  const pct = range.max > range.min ? ((value - range.min) / (range.max - range.min)) * 100 : 0;
  const fill = `background:linear-gradient(90deg,var(--hb-blue) 0%,var(--hb-blue) ${pct.toFixed(1)}%,var(--border-2) ${pct.toFixed(1)}%,var(--border-2) 100%)`;
  const quick = presets.map((sec) => `<button type="button" class="hb-chip hb-dur-quick-btn ${sec === value ? 'on' : ''}" data-hb-dur-quick="${sec}">${sec}s</button>`).join('');
  return `<div class="hb-dur" data-dur-min="${range.min}" data-dur-max="${range.max}">
    <div class="hb-dur-top"><span class="hb-dur-label">视频时长</span><span class="hb-dur-val">${value} 秒</span></div>
    <input type="range" class="hb-dur-range" min="${range.min}" max="${range.max}" step="1" value="${value}" aria-label="视频时长（秒）" style="${esc(fill)}">
    <div class="hb-dur-scale"><span>${range.min} 秒</span><span>${range.max} 秒</span></div>
    <div class="hb-dur-quick">${quick}</div>
    <div class="hb-dur-hint">支持 ${range.min}~${range.max} 秒，拖滑块或点常用时长</div>
  </div>`;
}

function openPopover(type, anchor) {
  if (!popoverEl || !anchor) return;
  closePopover();
  closeMention();
  let html = '';
  if (type === 'model') html = buildModelPopoverHtml();
  else if (type === 'ratio') html = buildRatioPopoverHtml();
  else if (type === 'quality') html = buildQualityPopoverHtml();
  else if (type === 'count') html = buildCountPopoverHtml();
  else if (type === 'duration') html = buildDurationPopoverHtml();
  else if (type === 'videoRefMode') html = buildVideoRefModePopoverHtml();
  else return;

  popoverState = { type, anchor };
  popoverEl.className = `hb-pop-card hb-dd hb-dd-${type}`;
  popoverEl.innerHTML = html;
  popoverEl.setAttribute('aria-label', type === 'model' ? '选择模型' : type === 'ratio' ? '选择画幅比例' : type === 'quality' ? '选择清晰度' : type === 'videoRefMode' ? '视频参考模式' : type === 'count' ? '选择张数' : '选择视频时长');
  popoverEl.classList.remove('hidden');
  anchor.classList.add('active');
  anchor.setAttribute('aria-expanded', 'true');
  positionPopover(anchor);
}

function applyDurationSliderValue(value, fromInput) {
  ensureDraftShape();
  const d = S.composerDraft;
  const kind = draftKind();
  const model = modelById(d.params.model) || defaultModelFor(kind);
  const range = durationRange(model);
  const v = Math.round(clamp(Number(value) || range.default, range.min, range.max));
  d.params.duration = v;
  d.params = normalizeNodeParams(d.params, kind);
  const finalVal = Number(d.params.duration) || v;

  if (popoverEl && popoverState && popoverState.type === 'duration') {
    const valEl = popoverEl.querySelector('.hb-dur-val');
    if (valEl) valEl.textContent = `${finalVal} 秒`;
    const rangeEl = popoverEl.querySelector('.hb-dur-range');
    if (rangeEl) {
      rangeEl.value = String(finalVal);
      if (fromInput) {
        const pct = range.max > range.min ? ((finalVal - range.min) / (range.max - range.min)) * 100 : 0;
        rangeEl.style.background = `linear-gradient(90deg,var(--hb-blue) 0%,var(--hb-blue) ${pct.toFixed(1)}%,var(--border-2) ${pct.toFixed(1)}%,var(--border-2) 100%)`;
      }
    }
    for (const btn of Array.from(popoverEl.querySelectorAll('[data-hb-dur-quick]'))) {
      btn.classList.toggle('on', Number(btn.dataset.hbDurQuick) === finalVal);
    }
  }
  const chipLabel = dom.params?.querySelector('[data-hb-param="duration"] .hb-pchip-label');
  if (chipLabel) chipLabel.textContent = `${finalVal} 秒`;
  lastParamSig = paramSignature();
  updateSendState();
  scheduleBoundNodeSync(160);
}

function closeMention() {
  mentionState = null;
  if (dom.mention) {
    dom.mention.classList.add('hidden');
    dom.mention.innerHTML = '';
  }
}

function getMentionContext(el) {
  if (!el) return null;
  const value = String(el.value || '');
  const pos = typeof el.selectionStart === 'number' ? el.selectionStart : value.length;
  const before = value.slice(0, pos);
  const at = before.lastIndexOf('@');
  if (at < 0) return null;
  const seg = before.slice(at);
  if (/\s/.test(seg)) return null;
  if (seg.length > 24) return null;
  const prev = at > 0 ? before[at - 1] : '';
  if (prev && /[A-Za-z0-9_@]/.test(prev)) return null;
  return { start: at, end: pos, query: seg.slice(1) };
}

function mentionMatches(query, ...fields) {
  if (!query) return true;
  const q = String(query).toLowerCase();
  return fields.some((f) => String(f || '').toLowerCase().includes(q));
}

function buildMentionCandidates(query) {
  const q = String(query || '').trim();
  const items = [];
  const lookup = makeAssetLookup();
  const eff = getEffectiveRefs(lookup);
  const entries = buildRefEntries(eff);

  for (const entry of entries) {
    const label = `参考图 @图${entry.index + 1}`;
    const name = entry.asset ? plainText(entry.asset.name || '') : '';
    if (!mentionMatches(q, label, name, `@图${entry.index + 1}`)) continue;
    items.push({
      type: 'ref',
      insert: `@图${entry.index + 1}`,
      title: label,
      hint: `${entry.sourceLabel}${name ? ' · ' + name : ''}`,
      iconName: entry.asset?.kind === 'video' ? 'video' : (entry.asset?.kind === 'audio' ? 'audio' : 'image'),
      thumb: entry.asset && entry.asset.kind !== 'audio' ? coverUrl(entry.asset) : '',
    });
  }

  const target = eff.target;
  const nodes = Array.isArray(S.doc?.nodes) ? S.doc.nodes : [];
  for (const node of nodes) {
    if (!node || node.id === target?.id) continue;
    if (node.kind !== 'image' && node.kind !== 'video' && node.kind !== 'upload') continue;
    const asset = getActiveAsset(node);
    if (!asset || asset.kind === 'audio') continue;
    const title = plainText(node.title || '未命名卡片');
    const insert = `@${title}`;
    if (!mentionMatches(q, insert, title, '画布节点')) continue;
    items.push({
      type: 'node',
      nodeId: String(node.id),
      assetId: String(asset.id),
      insert,
      title: insert,
      hint: '画布卡片 · 带当前版本进参考',
      iconName: asset.kind === 'video' ? 'video' : 'image',
      thumb: coverUrl(asset),
    });
  }

  const subjects = Array.isArray(S.subjects) ? S.subjects : [];
  for (const subj of subjects) {
    if (!subj) continue;
    const name = plainText(subj.name || '主体');
    const insert = `@${name}`;
    const usable = (Array.isArray(subj.assetIds) ? subj.assetIds : []).map((aid) => lookup.get(String(aid))).filter((a) => a && a.kind !== 'audio').length;
    const count = usable || (Array.isArray(subj.assetIds) ? subj.assetIds.length : 0);
    const hint = `角色主体 · ${count} 张形象图`;
    if (!mentionMatches(q, insert, name, '角色主体')) continue;
    const cover = subj.coverId || (Array.isArray(subj.assetIds) ? subj.assetIds[0] : '');
    items.push({
      type: 'subject',
      subjectId: String(subj.id),
      insert,
      title: insert,
      hint,
      iconName: 'user',
      thumb: cover ? mediaUrl(cover) : '',
    });
  }

  return items.slice(0, 16);
}

function renderMentionMenu() {
  if (!dom.mention || !mentionState) return;
  const items = mentionState.items;
  dom.mention.innerHTML = items.map((it, idx) => {
    const on = idx === mentionState.index;
    const thumb = it.thumb
      ? `<img src="${esc(it.thumb)}" alt="" draggable="false">`
      : icon(it.iconName || 'image', 13);
    return `<button type="button" class="hb-mention-item ${on ? 'on' : ''}" data-mention-idx="${idx}" role="option" aria-selected="${on}">
      <span class="hb-mention-ic">${thumb}</span>
      <span class="hb-mention-name">${esc(it.title)}</span>
      <span class="hb-mention-hint">${esc(it.hint)}</span>
    </button>`;
  }).join('');
  dom.mention.classList.remove('hidden');

  const rect = dom.prompt.getBoundingClientRect();
  const mw = dom.mention.offsetWidth || 260;
  const mh = dom.mention.offsetHeight || Math.min(300, items.length * 34 + 12);
  let left = rect.left + 6;
  left = clamp(left, 12, Math.max(12, window.innerWidth - mw - 12));
  let top = rect.top - mh - 8;
  if (top < 12) top = rect.bottom + 8;
  if (top + mh > window.innerHeight - 12) top = Math.max(12, window.innerHeight - mh - 12);
  dom.mention.style.left = Math.round(left) + 'px';
  dom.mention.style.top = Math.round(top) + 'px';

  const active = dom.mention.querySelector('.hb-mention-item.on');
  if (active && typeof active.scrollIntoView === 'function') {
    try { active.scrollIntoView({ block: 'nearest' }); } catch {}
  }
}

function updateMentionFromCaret() {
  if (!dom.prompt) return;
  if (document.activeElement !== dom.prompt) { closeMention(); return; }
  const ctx = getMentionContext(dom.prompt);
  if (!ctx) { closeMention(); return; }
  const items = buildMentionCandidates(ctx.query);
  if (!items.length) { closeMention(); return; }
  let index = 0;
  if (mentionState && mentionState.start === ctx.start && mentionState.query === ctx.query && mentionState.items?.length) {
    index = Math.min(Number(mentionState.index) || 0, items.length - 1);
  }
  mentionState = { ...ctx, items, index };
  renderMentionMenu();
}

function pickMention(idx) {
  const st = mentionState;
  if (!st || !st.items || !st.items[idx] || !dom.prompt) return;
  const item = st.items[idx];
  ensureDraftShape();
  const d = S.composerDraft;
  let refsChanged = false;
  if (item.type === 'subject') {
    const sid = String(item.subjectId || '');
    if (sid && !d.subjectIds.includes(sid)) {
      d.subjectIds.push(sid);
      refsChanged = true;
    }
  } else if (item.type === 'node') {
    const id = String(item.assetId || '');
    if (id) {
      const eff = getEffectiveRefs();
      if (!eff.assetIds.includes(id) && !d.refAssetIds.some((x) => String(x) === id)) {
        d.refAssetIds.push(id);
        refsChanged = true;
      }
    }
  }
  const el = dom.prompt;
  const val = String(el.value || '');
  const start = Math.max(0, Number(st.start) || 0);
  const caret = typeof el.selectionStart === 'number' ? el.selectionStart : Number(st.end) || 0;
  const end = Math.min(val.length, Math.max(start, caret));
  const insertText = String(item.insert || item.title || '');
  const nextChar = val.slice(end, end + 1);
  const spacer = nextChar && /\s/.test(nextChar) ? '' : ' ';
  const inserted = insertText + spacer;
  const nextVal = (val.slice(0, start) + inserted + val.slice(end)).slice(0, 8000);
  d.prompt = nextVal;
  el.value = nextVal;
  const nextCaret = Math.min(nextVal.length, start + inserted.length);
  try { el.setSelectionRange(nextCaret, nextCaret); } catch {}
  closeMention();
  autoGrow();
  scheduleBoundNodeSync();
  if (refsChanged) {
    renderRefs();
    updateTopButtons();
  }
  updateSendState();
}

/* ── 提示词、发送状态与同步节点 ── */

function autoGrow() {
  if (!dom.prompt) return;
  const el = dom.prompt;
  el.style.height = 'auto';
  const raw = el.scrollHeight || 44;
  const h = Math.round(clamp(raw, 44, 132));
  el.style.height = h + 'px';
  el.style.overflowY = raw > 132 ? 'auto' : 'hidden';
}

function syncPromptValue() {
  if (!dom.prompt) return;
  const next = String(S.composerDraft?.prompt || '');
  if (dom.prompt.value !== next) dom.prompt.value = next;
}

function scheduleBoundNodeSync(delay = 420) {
  if (!activeTargetNode()) return;
  if (syncTimer) clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    syncTimer = null;
    flushBoundSync();
  }, Math.max(0, Number(delay) || 420));
}

function flushBoundSync() {
  if (syncTimer) { clearTimeout(syncTimer); syncTimer = null; }
  const node = activeTargetNode();
  if (!node) return;
  ensureDraftShape();
  const d = S.composerDraft;
  const patch = {
    prompt: String(d.prompt || '').slice(0, 8000),
    subjectIds: Array.isArray(d.subjectIds) ? d.subjectIds.map(String).slice(0, 6) : [],
  };
  if (node.kind === 'image' || node.kind === 'video' || node.kind === 'upload') {
    const p = normalizeNodeParams(d.params, d.kind);
    patch.params = p;
    patch.ratio = p.ratio;
  }
  // 草稿和节点本来一致就不写回，免得光标一离开输入框就把画布标成待保存
  const sameList = (a, b) => {
    const x = Array.isArray(a) ? a.map(String) : [];
    const y = Array.isArray(b) ? b.map(String) : [];
    return x.length === y.length && x.every((v, i) => v === y[i]);
  };
  const np = node.params || {};
  let changed = String(node.prompt || '') !== patch.prompt || !sameList(node.subjectIds, patch.subjectIds);
  if (patch.params) {
    const keys = ['model', 'ratio', 'quality', 'count', 'duration', 'transparent', 'videoRefMode'];
    changed = changed || String(node.ratio || '') !== String(patch.ratio || '')
      || keys.some((k) => String(np[k] ?? '') !== String(patch.params[k] ?? ''));
  }
  if (!changed) return;
  try { actions.updateNode(node.id, patch, { history: false, silent: true }); } catch {}
}

function costTextFor(kind) {
  const st = S.nativeStatus || {};
  if (st.mock) return '演示模式 · 不扣费';
  if (kind === 'video') {
    const eff = getEffectiveRefs();
    if ((eff.entries || []).some((e) => e.asset && e.asset.kind === 'audio')) return '走用量套餐扣点';
    const fc = st.freeCount;
    if (fc !== null && fc !== undefined && Number(fc) > 0) return `剩 ${Math.round(Number(fc))} 次免费视频`;
  }
  return '以豆包页面实际扣费为准';
}

function draftSendCheck() {
  const d = S.composerDraft;
  const kind = draftKind();
  const model = modelById(d.params?.model) || defaultModelFor(kind);
  const params = normalizeNodeParams(d.params || {}, kind);
  const prompt = String(d.prompt || '').trim();
  if (!prompt) return { ok: false, reason: '先写一句想要生成的画面提示词', params, model };
  if (!model) return { ok: false, reason: '模型清单还没加载好，稍等一下再试', params, model };
  if (model.kind && model.kind !== kind) {
    return { ok: false, reason: '当前模型和卡片类型对不上，请重新选一下模型', params, model };
  }
  if (kind === 'image') {
    const counts = countsFor(model);
    const rawCount = Math.round(Number(d.params?.count) || 1);
    if (params.count !== rawCount || !counts.includes(params.count)) {
      return { ok: false, reason: `这个模型一次最多出 ${params.count} 张，请重新选一下张数`, params, model };
    }
  }
  if (qualitySupported(model)) {
    const options = qualityOptionsFor(model);
    const q = String(params.quality || '').toLowerCase();
    if (!q || !options.some((o) => o.value === q)) {
      return { ok: false, reason: '这个清晰度选项当前不可用，请重新选一下', params, model };
    }
  }
  return { ok: true, reason: '', params, model };
}

function updateSendState() {
  if (!dom.send) return;
  ensureDraftShape();
  const d = S.composerDraft;
  const target = activeTargetNode();
  const check = draftSendCheck();
  const promptText = String(d.prompt || '').trim();
  const nodeBusy = Boolean(target && (target.status === 'queued' || target.status === 'running'));
  const busy = sendInFlight || nodeBusy;
  const disabled = busy || !promptText || !check.ok;

  dom.send.disabled = disabled;
  if (dom.jimeng) dom.jimeng.disabled = disabled;
  dom.send.classList.toggle('is-busy', busy);
  const stateKey = busy ? 'busy' : 'idle';
  if (dom.send.dataset.state !== stateKey) {
    dom.send.dataset.state = stateKey;
    dom.send.innerHTML = `${icon('send', 16)}<span>${busy ? '生成中…' : '生成'}</span>`;
  }
  dom.send.setAttribute('aria-label', busy ? '正在生成，稍等一下' : '生成');
  dom.send.title = busy
    ? '正在生成，稍等一下'
    : !promptText
      ? '先在输入框写一句想要的画面'
      : check.ok
        ? '点击后会先弹出确认卡，确认后才开始生成'
        : plainText(check.reason);

  if (dom.cost) {
    let text = '';
    let warn = false;
    if (busy) {
      const count = Number(check.params?.count) || 1;
      text = '正在出片，可以先去忙别的';
      if (draftKind() === 'image' && count > 1) text += ` · 这次出 ${count} 张，出完都是新版本`;
    } else if (!check.ok && promptText) {
      text = check.reason;
      warn = true;
    } else {
      text = costTextFor(draftKind());
    }
    dom.cost.textContent = plainText(text);
    dom.cost.title = plainText(S.nativeStatus?.message || text);
    dom.cost.classList.toggle('warn', warn);
  }
}

async function runGenerateWithConfirm(channel, e) {
  if (e) { e.preventDefault(); e.stopPropagation(); }
  if (sendInFlight) return;
  if (!S.doc) { toast('先打开一张画布再生成', 'bad'); return; }
  ensureDraftShape();
  const prompt = String(S.composerDraft.prompt || '').trim();
  if (!prompt) {
    toast('先写一句想要生成的画面提示词，再点生成', 'bad');
    focusPrompt();
    updateSendState();
    return;
  }
  const check = draftSendCheck();
  if (!check.ok) {
    toast(plainText(check.reason), 'bad');
    updateSendState();
    return;
  }
  const target = activeTargetNode();
  if (target && (target.status === 'queued' || target.status === 'running')) {
    updateSendState();
    return;
  }
  if (syncTimer) { clearTimeout(syncTimer); syncTimer = null; }
  // 新建模式下点生成：确认后会自动选中新卡片，草稿随之换成卡片自己的；取消时草稿也会被换走。
  // 先记下手动参考和角色，结束后发现丢了就补回草稿，用户不用重新挑一遍参考。
  const wasNewMode = !S.composerTargetId;
  const savedRefIds = wasNewMode && Array.isArray(S.composerDraft.refAssetIds) ? S.composerDraft.refAssetIds.slice() : [];
  const savedSubjectIds = wasNewMode && Array.isArray(S.composerDraft.subjectIds) ? S.composerDraft.subjectIds.slice() : [];
  sendInFlight = true;
  closePopover();
  closeMention();
  updateSendState();
  let result = null;
  try {
    result = await actions.requestGenerate(S.composerTargetId, { fromComposer: true, channel });
  } catch (err) {
    toast(plainText(err?.message || '提交生成没成功，稍后再试一次'), 'bad', 6000);
  } finally {
    if (wasNewMode && result && S.composerDraft) {
      const cur = S.composerDraft;
      let restored = false;
      if (!Array.isArray(cur.refAssetIds) || !cur.refAssetIds.length) {
        if (savedRefIds.length) { cur.refAssetIds = savedRefIds.slice(); restored = true; }
      }
      if (!Array.isArray(cur.subjectIds) || !cur.subjectIds.length) {
        if (savedSubjectIds.length) { cur.subjectIds = savedSubjectIds.slice(); restored = true; }
      }
      if (restored) {
        lastParamSig = '';
        refreshInternal();
      }
    }
    sendInFlight = false;
    updateSendState();
  }
}

function handleSend(e) {
  return runGenerateWithConfirm('native', e);
}

function handleJimengSend(e) {
  return runGenerateWithConfirm('jimeng', e);
}

function handlePromptInput(e) {
  if (!dom.prompt) return;
  ensureDraftShape();
  const value = String(dom.prompt.value || '');
  S.composerDraft.prompt = value.slice(0, 8000);
  if (value.length > 8000) dom.prompt.value = S.composerDraft.prompt;
  autoGrow();
  updateTopButtons();
  updateSendState();
  scheduleBoundNodeSync();
  const isComposing = Boolean((e && e.isComposing) || composing);
  if (isComposing) closeMention();
  else updateMentionFromCaret();
}

function focusPrompt() {
  if (!dom.prompt) return;
  try { dom.prompt.focus(); } catch {}
  const len = dom.prompt.value.length;
  try { dom.prompt.setSelectionRange(len, len); } catch {}
  autoGrow();
}

/* ── 对外方法 ── */

function refreshInternal(opts = {}) {
  if (!initialized || !dom.composer) return;
  ensureDraftShape();
  const target = activeTargetNode();
  const targetKey = target ? String(target.id) : '__new__';
  if (targetKey !== lastTargetKey) {
    lastTargetKey = targetKey;
    if (syncTimer) { clearTimeout(syncTimer); syncTimer = null; }
    closePopover();
    closeMention();
    lastParamSig = '';
  }
  syncPromptValue();
  renderTop();
  renderRefs();
  if (opts.forceParams || paramSignature() !== lastParamSig) renderParams();
  updateSendState();
  autoGrow();
}

function openForNode(nodeId) {
  const id = String(nodeId || '');
  const node = S.doc?.nodes?.find((n) => n && String(n.id) === id) || null;
  if (!node) {
    toast('没找到这张卡片', 'bad');
    return false;
  }
  if (node.kind !== 'image' && node.kind !== 'video' && node.kind !== 'upload') return false;
  if (!(S.sel && S.sel.size === 1 && S.sel.has(node.id))) {
    try { actions.selectNodes([node.id]); } catch {}
  }
  if (S.composerTargetId !== node.id) actions.switchComposerTarget(node.id);
  refreshInternal({ forceParams: true });
  focusPrompt();
  return true;
}

function addRefAsset(assetId) {
  const id = typeof assetId === 'object' && assetId ? String(assetId.id || '') : String(assetId || '');
  if (!id) return false;
  ensureDraftShape();
  const lookup = makeAssetLookup();
  const asset = lookup.get(id);
  if (asset && asset.kind === 'audio') {
    const tNode = activeTargetNode();
    const targetIsVideo = tNode ? tNode.kind === 'video' : (draftKind() === 'video' || modelById(S.composerDraft.params?.model)?.kind === 'video');
    if (!targetIsVideo) {
      toast('只有视频生成能加音频进参考，先点一张视频卡再添加', 'info', 3000);
      return false;
    }
  }
  if (!S.composerDraft.refAssetIds.some((x) => String(x) === id)) {
    S.composerDraft.refAssetIds.push(id);
  }
  lastParamSig = '';
  refreshInternal();
  const eff = getEffectiveRefs(lookup);
  if (eff.allCount > eff.maxRefs) {
    toast(`这个模型最多放 ${eff.maxRefs} 个参考，多出来的 ${eff.allCount - eff.maxRefs} 个先没算进去`, 'bad');
  }
  return true;
}

function addSubjectRef(subjectId) {
  const sid = typeof subjectId === 'object' && subjectId ? String(subjectId.id || '') : String(subjectId || '');
  if (!sid) return false;
  ensureDraftShape();
  const subjects = Array.isArray(S.subjects) ? S.subjects : [];
  if (subjects.length && !subjects.some((s) => String(s && s.id) === sid)) {
    toast('没找到这个角色主体', 'bad');
    return false;
  }
  if (!S.composerDraft.subjectIds.some((x) => String(x) === sid)) S.composerDraft.subjectIds.push(sid);
  lastParamSig = '';
  refreshInternal();
  return true;
}

const composerApi = {
  render() { refreshInternal({ forceParams: true }); },
  openForNode,
  focus() { focusPrompt(); },
  addRefAsset,
  addSubjectRef,
  refresh() { refreshInternal(); },
};
M.composer = composerApi;

/* ── 初始化与事件绑定 ── */

function scheduleCanvasRefresh(delay = 45) {
  if (canvasRefreshTimer) return;
  canvasRefreshTimer = setTimeout(() => {
    canvasRefreshTimer = null;
    refreshInternal();
  }, delay);
}

function onDocumentPointerDown(e) {
  const target = e.target;
  if (!target || typeof target.closest !== 'function') return;
  if (popoverState) {
    if (popoverEl && popoverEl.contains(target)) return;
    if (target.closest('[data-hb-param]')) return;
    closePopover();
  }
}

function onWindowKeydown(e) {
  if (!initialized) return;
  if (e.key === 'Escape') {
    if (popoverState) {
      e.preventDefault();
      e.stopPropagation();
      closePopover();
      return;
    }
    if (mentionState && dom.mention && !dom.mention.classList.contains('hidden')) {
      e.preventDefault();
      e.stopPropagation();
      closeMention();
      return;
    }
    return;
  }
  if (!mentionState || !dom.mention || dom.mention.classList.contains('hidden')) return;
  if (e.target !== dom.prompt) return;
  if (e.isComposing || composing) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    e.stopPropagation();
    const total = mentionState.items.length;
    if (!total) return;
    mentionState.index = (mentionState.index + (e.key === 'ArrowDown' ? 1 : -1) + total) % total;
    renderMentionMenu();
    return;
  }
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    e.stopPropagation();
    pickMention(mentionState.index);
    return;
  }
  if (e.key === 'Tab' && !e.shiftKey) {
    e.preventDefault();
    e.stopPropagation();
    pickMention(mentionState.index);
  }
}

function onWindowResize() {
  if (popoverState) closePopover();
  if (mentionState) closeMention();
  autoGrow();
}

function bindEvents() {
  if (dom.clearBtn) dom.clearBtn.addEventListener('click', (e) => { e.preventDefault(); detachAndClearDraft(); });
  if (dom.unbindBtn) dom.unbindBtn.addEventListener('click', (e) => { e.preventDefault(); detachAndClearDraft(); });
  if (dom.send) dom.send.addEventListener('click', handleSend);
  if (dom.jimeng) dom.jimeng.addEventListener('click', handleJimengSend);

  if (dom.refs) {
    dom.refs.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-ref-remove]');
      if (!btn) return;
      e.preventDefault();
      e.stopPropagation();
      removeReference(btn.dataset.refRemove, btn.dataset.refId);
    });
  }

  if (dom.params) {
    dom.params.addEventListener('click', (e) => {
      const chip = e.target.closest('[data-hb-param]');
      if (!chip) return;
      e.preventDefault();
      e.stopPropagation();
      const type = chip.dataset.hbParam;
      if (type === 'transparent') {
        toggleTransparent();
        return;
      }
      if (popoverState && popoverState.type === type && popoverState.anchor === chip) {
        closePopover();
        return;
      }
      openPopover(type, chip);
    });
  }

  if (popoverEl) {
    popoverEl.addEventListener('click', (e) => {
      if (!popoverState) return;
      const quick = e.target.closest('[data-hb-dur-quick]');
      if (quick) {
        e.preventDefault();
        e.stopPropagation();
        applyParam('duration', Number(quick.dataset.hbDurQuick));
        return;
      }
      const btn = e.target.closest('[data-dd-value]');
      if (!btn) return;
      e.preventDefault();
      e.stopPropagation();
      const value = btn.dataset.ddValue;
      const type = popoverState.type;
      if (type === 'model') {
        applyModel(value);
      } else if (type === 'ratio' || type === 'quality' || type === 'count' || type === 'videoRefMode') {
        applyParam(type, type === 'count' ? Number(value) : value);
      }
    });
    popoverEl.addEventListener('input', (e) => {
      if (popoverState?.type !== 'duration') return;
      const range = e.target.closest('.hb-dur-range');
      if (range) applyDurationSliderValue(range.value, true);
    });
    popoverEl.addEventListener('change', (e) => {
      if (popoverState?.type !== 'duration') return;
      const range = e.target.closest('.hb-dur-range');
      if (range) applyDurationSliderValue(range.value, false);
    });
  }

  if (dom.mention) {
    dom.mention.addEventListener('mousedown', (e) => e.preventDefault());
    dom.mention.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-mention-idx]');
      if (!btn) return;
      e.preventDefault();
      pickMention(Number(btn.dataset.mentionIdx));
    });
  }

  if (dom.prompt) {
    dom.prompt.addEventListener('input', handlePromptInput);
    dom.prompt.addEventListener('compositionstart', () => { composing = true; });
    dom.prompt.addEventListener('compositionend', (e) => { composing = false; handlePromptInput(e); });
    dom.prompt.addEventListener('click', () => updateMentionFromCaret());
    dom.prompt.addEventListener('keyup', (e) => {
      if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) updateMentionFromCaret();
    });
    dom.prompt.addEventListener('blur', () => {
      setTimeout(() => {
        if (mentionState && document.activeElement !== dom.prompt) closeMention();
      }, 140);
      flushBoundSync();
    });
  }

  document.addEventListener('pointerdown', onDocumentPointerDown, true);
  window.addEventListener('keydown', onWindowKeydown, true);
  window.addEventListener('resize', onWindowResize);
  if (typeof ResizeObserver === 'function' && !resizeObserver) {
    resizeObserver = new ResizeObserver(() => { autoGrow(); if (popoverState && popoverState.anchor) positionPopover(popoverState.anchor); });
    resizeObserver.observe(dom.composer);
  }

  bus.on(EV.MODELS_UPDATED, () => {
    lastParamSig = '';
    refreshInternal({ forceParams: true });
  });
  bus.on(EV.NATIVE_STATUS, () => updateSendState());
  bus.on(EV.TASKS_UPDATED, () => updateSendState());
  bus.on(EV.CANVAS_LOADED, () => {
    closePopover();
    closeMention();
    lastParamSig = '';
    lastTargetKey = '__init__';
    refreshInternal({ forceParams: true });
  });
  bus.on(EV.CANVAS_CHANGED, () => scheduleCanvasRefresh(45));
  bus.on(EV.SELECTION_CHANGED, () => scheduleCanvasRefresh(20));
  bus.on(EV.PANEL_CHANGED, () => {
    closePopover();
    closeMention();
  });
}

function ensureAuxElements() {
  if (dom.cost && dom.composer) {
    const topActions = dom.composer.querySelector('.hb-composer-top-actions');
    if (topActions && dom.cost.parentElement !== topActions) topActions.prepend(dom.cost);
  }
  if (!dom.refBar) return;
  refCountEl = $('#composerRefCount');
  if (!refCountEl) {
    refCountEl = document.createElement('span');
    refCountEl.id = 'composerRefCount';
    refCountEl.className = 'hb-ref-count hidden';
    dom.refBar.appendChild(refCountEl);
  }
  popoverEl = $('#composerPopover');
  if (!popoverEl) {
    popoverEl = document.createElement('div');
    popoverEl.id = 'composerPopover';
    popoverEl.className = 'hb-pop-card hb-dd hidden';
    popoverEl.setAttribute('role', 'menu');
    document.body.appendChild(popoverEl);
  }
}

function cacheDom() {
  dom = {
    composer: $('#composer'),
    topbar: $('#composerTopBar'),
    hint: $('#composerTargetHint'),
    clearBtn: $('#composerClearBtn'),
    unbindBtn: $('#composerUnbindBtn'),
    refBar: $('#composerRefBar'),
    refs: $('#composerRefs'),
    addRef: $('#composerAddRef'),
    prompt: $('#composerPrompt'),
    params: $('#composerParams'),
    cost: $('#composerCostHint'),
    send: $('#composerSend'),
    jimeng: $('#composerJimeng'),
    mention: $('#mentionMenu'),
  };
}

export function initComposer() {
  if (initialized) return M.composer;
  cacheDom();
  if (!dom.composer || !dom.prompt || !dom.params || !dom.send) {
    console.warn('[hb-composer] 生成坞元素不完整，跳过初始化');
    return M.composer;
  }
  initialized = true;
  ensureAuxElements();
  if (dom.mention) dom.mention.setAttribute('data-menu-trigger', '');
  if (dom.send) dom.send.dataset.state = '';
  bindEvents();
  refreshInternal({ forceParams: true });
  return M.composer;
}

export default initComposer;