import { S, M, bus, EV, clamp, showMenu, hideMenus, nodeSizeForRatio } from './core.js';
import * as actions from './actions.js';

// 缩放范围、网格基础间距与交互阈值（阈值按屏幕像素换算成世界单位，各缩放档位手感一致）
const MIN_SCALE = 0.15;
const MAX_SCALE = 2.5;
const GRID_BASE = 22;
const DRAG_SLOP_PX = 3;
const MARQUEE_SLOP_PX = 4;
const GUIDE_TOL_SCREEN_PX = 5;

let _inited = false;
let spaceDown = false;
let active = null;
let suppressContextMenuUntil = 0;
let lastEdgeDeleteAt = 0;
let initialEdgesDrawn = false;
let hoverEdgeId = null;
let hasActiveFlow = false;
let flowRaf = 0;
let edgeSyncDeadline = 0;
let edgeSyncRaf = 0;
const edgeNodes = new Map();
const growTimers = new Map();
let miniGeo = null;
let miniRaf = 0;

const stageEl = () => document.getElementById('stage');
const vpEl = () => document.getElementById('viewport');
const worldEl = () => document.getElementById('world');
const edgesSvgEl = () => document.getElementById('edgesSvg');
const edgesGroupEl = () => document.getElementById('edgesGroup');
const tempWireEl = () => document.getElementById('tempWire');
const guidesEl = () => document.getElementById('guidesLayer');
const marqueeEl = () => document.getElementById('marqueeBox');
const nodesLayerEl = () => document.getElementById('nodesLayer');
const miniBoxEl = () => document.getElementById('minimapBox');
const miniCanvasEl = () => document.getElementById('minimapCanvas');

function isFiniteNum(v) {
  return Number.isFinite(Number(v));
}

function clampScale(s) {
  const n = Number(s);
  if (!Number.isFinite(n) || n <= 0) return S.view.scale || 1;
  return clamp(n, MIN_SCALE, MAX_SCALE);
}

function r2(n) {
  return Math.round(Number(n) * 100) / 100;
}

function findLiveNode(id) {
  const nodes = (S.doc && S.doc.nodes) || [];
  return nodes.find((n) => n.id === id) || null;
}

// ── 坐标换算与视口同步：统一约定 screen = world * scale + (x, y) ──

function screenToWorld(sx, sy) {
  const vp = vpEl();
  const rect = vp ? vp.getBoundingClientRect() : { left: 0, top: 0 };
  const sc = S.view.scale || 1;
  return {
    x: (Number(sx) - (rect.left || 0) - S.view.x) / sc,
    y: (Number(sy) - (rect.top || 0) - S.view.y) / sc,
  };
}

function worldToScreen(wx, wy) {
  const vp = vpEl();
  const rect = vp ? vp.getBoundingClientRect() : { left: 0, top: 0 };
  const sc = S.view.scale || 1;
  return {
    x: Number(wx) * sc + S.view.x + (rect.left || 0),
    y: Number(wy) * sc + S.view.y + (rect.top || 0),
  };
}

// 把当前视口应用到 #world 变换与 #stage 点阵背景（点距随缩放同步变化）
function gridPlaneEl() {
  return document.getElementById('gridPlane');
}

function applyViewToDom() {
  const world = worldEl();
  const stage = stageEl();
  const { x, y, scale } = S.view;
  const k = clampScale(scale);
  const tf = 'translate3d(' + x.toFixed(2) + 'px, ' + y.toFixed(2) + 'px, 0) scale(' + k.toFixed(5) + ')';
  if (world) {
    world.style.transformOrigin = '0 0';
    world.style.transform = tf;
  }
  const gp = gridPlaneEl();
  if (gp) {
    gp.style.transformOrigin = '0 0';
    gp.style.transform = tf;
  }
  const lbl = document.getElementById('zoomLabel');
  if (lbl) {
    const txt = Math.round(k * 100) + '%';
    if (lbl.textContent !== txt) lbl.textContent = txt;
  }
  if (stage) stage.dataset.zoom = String(Math.round(k * 100) / 100);
  scheduleMinimap();
}

function emitView() {
  emittingLocalView = true;
  try {
    bus.emit(EV.VIEW_CHANGED, { view: { ...S.view } });
  } finally {
    emittingLocalView = false;
  }
  scheduleMinimap();
}

let emittingLocalView = false;
let viewAnimRaf = 0;
let wheelZoomRaf = 0;
let wheelTargetScale = null;
let wheelAnchorX = 0;
let wheelAnchorY = 0;
let viewDirtyTimer = 0;

function isMacPlatform() {
  return /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');
}

function prefersReducedMotion() {
  return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
}

function scheduleViewDirty() {
  if (viewDirtyTimer) clearTimeout(viewDirtyTimer);
  viewDirtyTimer = setTimeout(() => {
    viewDirtyTimer = 0;
    if (S.doc) actions.markDirty();
  }, 360);
}

function cancelViewAnimations() {
  if (viewAnimRaf) { cancelAnimationFrame(viewAnimRaf); viewAnimRaf = 0; }
  if (wheelZoomRaf) { cancelAnimationFrame(wheelZoomRaf); wheelZoomRaf = 0; }
  wheelTargetScale = null;
}

function viewAnchorPoint() {
  const r = usableScreenRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
}

function viewForZoomAround(scale, clientX, clientY) {
  const ns = clampScale(scale);
  const before = screenToWorld(clientX, clientY);
  const vp = vpEl();
  const pr = vp ? vp.getBoundingClientRect() : { left: 0, top: 0 };
  return {
    scale: ns,
    x: (clientX - (pr.left || 0)) - before.x * ns,
    y: (clientY - (pr.top || 0)) - before.y * ns,
  };
}

function animateViewTo(target, duration = 230) {
  const to = {
    x: isFiniteNum(target.x) ? target.x : S.view.x,
    y: isFiniteNum(target.y) ? target.y : S.view.y,
    scale: clampScale(isFiniteNum(target.scale) ? target.scale : S.view.scale),
  };
  if (prefersReducedMotion() || duration <= 0) {
    setViewValues(to);
    return;
  }
  cancelViewAnimations();
  const from = { x: S.view.x, y: S.view.y, scale: S.view.scale };
  const t0 = performance.now();
  const ease = (t) => 1 - Math.pow(1 - t, 3);
  const step = (now) => {
    const t = Math.min(1, (now - t0) / duration);
    const e = ease(t);
    S.view.x = from.x + (to.x - from.x) * e;
    S.view.y = from.y + (to.y - from.y) * e;
    S.view.scale = from.scale + (to.scale - from.scale) * e;
    applyViewToDom();
    emitView();
    if (t < 1) viewAnimRaf = requestAnimationFrame(step);
    else { viewAnimRaf = 0; scheduleViewDirty(); }
  };
  viewAnimRaf = requestAnimationFrame(step);
}

function stepWheelZoom() {
  wheelZoomRaf = 0;
  const target = wheelTargetScale;
  if (target === null) return;
  const k = S.view.scale;
  const nextK = k + (target - k) * 0.3;
  const ratio = nextK / k;
  const pr = vpEl() ? vpEl().getBoundingClientRect() : { left: 0, top: 0 };
  const ax = wheelAnchorX - (pr.left || 0);
  const ay = wheelAnchorY - (pr.top || 0);
  S.view.x = ax - (ax - S.view.x) * ratio;
  S.view.y = ay - (ay - S.view.y) * ratio;
  S.view.scale = nextK;
  applyViewToDom();
  emitView();
  if (Math.abs(target - nextK) < 0.0005) {
    const exactRatio = target / nextK;
    S.view.x = ax - (ax - S.view.x) * exactRatio;
    S.view.y = ay - (ay - S.view.y) * exactRatio;
    S.view.scale = target;
    wheelTargetScale = null;
    applyViewToDom();
    emitView();
    scheduleViewDirty();
    return;
  }
  wheelZoomRaf = requestAnimationFrame(stepWheelZoom);
}

function queueWheelZoom(factor, cx, cy) {
  if (viewAnimRaf) { cancelAnimationFrame(viewAnimRaf); viewAnimRaf = 0; }
  const base = wheelTargetScale !== null ? wheelTargetScale : S.view.scale;
  wheelTargetScale = clampScale(base * factor);
  wheelAnchorX = cx;
  wheelAnchorY = cy;
  if (!wheelZoomRaf) wheelZoomRaf = requestAnimationFrame(stepWheelZoom);
}

function panByScreen(dxScreen, dyScreen) {
  cancelViewAnimations();
  S.view.x -= dxScreen;
  S.view.y -= dyScreen;
  applyViewToDom();
  emitView();
  scheduleViewDirty();
}

function setViewValues(next, { save = false } = {}) {
  const ns = next.scale !== undefined ? clampScale(next.scale) : clampScale(S.view.scale);
  const nx = isFiniteNum(next.x) ? Number(next.x) : S.view.x;
  const ny = isFiniteNum(next.y) ? Number(next.y) : S.view.y;
  cancelViewAnimations();
  S.view.x = nx;
  S.view.y = ny;
  S.view.scale = ns;
  applyViewToDom();
  emitView();
  if (save) scheduleViewDirty();
}

// 以指定屏幕锚点缩放，锚点下的世界坐标保持不动
let fitDoneOnce = false;

function usableScreenRect() {
  const st = stageEl();
  const sr = st ? st.getBoundingClientRect() : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
  const W = window.innerWidth || sr.width || 1440;
  const H = window.innerHeight || sr.height || 900;
  const vis = (el) => Boolean(el && !el.classList.contains('hidden') && getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().width > 0);

  let left = 76;
  let right = W - 20;
  const drawerL = document.getElementById('assetsDrawer');
  if (vis(drawerL) || S.leftOpen) {
    const dr = drawerL ? drawerL.getBoundingClientRect() : null;
    left = Math.max(left, dr && dr.width > 0 ? dr.right + 16 : 400);
  }
  const drawerR = document.getElementById('inspectorDrawer');
  const agentR = document.getElementById('agentPanel');
  if (vis(drawerR) || S.rightOpen) {
    const rr = drawerR ? drawerR.getBoundingClientRect() : null;
    right = Math.min(right, rr && rr.width > 0 ? rr.left - 16 : W - 344);
  }
  if (vis(agentR) || S.agentOpen) {
    const ar = agentR ? agentR.getBoundingClientRect() : null;
    right = Math.min(right, ar && ar.width > 0 ? ar.left - 16 : W - 392);
  }

  const topbar = document.getElementById('topbar') || document.querySelector('.hb-topbar');
  const tr = topbar ? topbar.getBoundingClientRect() : null;
  const top = tr && tr.height > 0 ? Math.max(56, tr.bottom + 12) : 64;
  const composer = document.getElementById('composer');
  const cr = composer ? composer.getBoundingClientRect() : null;
  const bottom = cr && cr.height > 0 && cr.top > H * 0.45 && !composer.classList.contains('hidden') ? Math.min(H - 20, cr.top - 16) : H - 210;

  if (right - left < 220) {
    const mid = (left + right) / 2;
    left = Math.max(8, mid - 110);
    right = Math.min(W - 8, mid + 110);
  }
  let t2 = top;
  let b2 = bottom;
  if (b2 - t2 < 180) {
    const mid = (t2 + b2) / 2;
    t2 = Math.max(8, mid - 90);
    b2 = Math.min(H - 8, mid + 90);
  }
  return { left, top: t2, right, bottom: b2, width: right - left, height: b2 - t2 };
}

function fitView(opts = {}) {
  const rect = usableScreenRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const nodes = (S.doc && Array.isArray(S.doc.nodes)) ? S.doc.nodes : [];
  if (!nodes.length) {
    fitDoneOnce = true;
    setViewValues({ x: Math.round(cx), y: Math.round(cy), scale: 1 }, { save: true });
    return;
  }
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const n of nodes) {
    const box = nodeWorldBox(n);
    minX = Math.min(minX, box.x);
    minY = Math.min(minY, box.y);
    maxX = Math.max(maxX, box.x + box.w);
    maxY = Math.max(maxY, box.y + box.h);
  }
  const bw = Math.max(1, maxX - minX);
  const bh = Math.max(1, maxY - minY);
  const pad = 48;
  const iw = Math.max(120, rect.width - pad * 2);
  const ih = Math.max(120, rect.height - pad * 2);
  const scale = clamp(Math.min(iw / bw, ih / bh), MIN_SCALE, Math.min(MAX_SCALE, 1.5));
  const x = Math.round(cx - (minX + bw / 2) * scale);
  const y = Math.round(cy - (minY + bh / 2) * scale);
  if (opts.smooth && fitDoneOnce) animateViewTo({ x, y, scale }, 260);
  else setViewValues({ x, y, scale }, { save: true });
  fitDoneOnce = true;
}

function focusNode(id, opts = {}) {
  const node = findLiveNode(id);
  if (!node) return false;
  const rect = usableScreenRect();
  const box = nodeWorldBox(node);
  let scale = opts.scale != null ? clampScale(opts.scale) : clampScale(S.view.scale);
  if (opts.scale == null && !opts.keepScale) {
    const fitScale = Math.min((rect.width - 80) / Math.max(1, box.w), (rect.height - 80) / Math.max(1, box.h));
    if (fitScale > 0) scale = clamp(Math.min(scale, Math.min(fitScale, 1.5)), MIN_SCALE, MAX_SCALE);
  }
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const x = Math.round(cx - (box.x + box.w / 2) * scale);
  const y = Math.round(cy - (box.y + box.h / 2) * scale);
  setViewValues({ x, y, scale }, { save: true });
  if (opts.select !== false) {
    const changed = S.selEdge !== null || S.sel.size !== 1 || !S.sel.has(id);
    S.sel = new Set([id]);
    S.selEdge = null;
    if (changed) bus.emit(EV.SELECTION_CHANGED, { ids: [id], edgeId: null });
  }
  renderEdges();
  return true;
}

function zoomAroundClientPoint(nextScale, ax, ay) {
  cancelViewAnimations();
  const t = viewForZoomAround(nextScale, ax, ay);
  S.view.x = t.x;
  S.view.y = t.y;
  S.view.scale = t.scale;
  applyViewToDom();
  emitView();
  scheduleViewDirty();
}

function zoomBy(factor) {
  const f = Number(factor);
  if (!Number.isFinite(f) || f <= 0) return;
  const c = viewAnchorPoint();
  animateViewTo(viewForZoomAround(clampScale(S.view.scale * f), c.x, c.y), 230);
}

function setZoom(s) {
  const c = viewAnchorPoint();
  animateViewTo(viewForZoomAround(clampScale(s), c.x, c.y), 240);
}

// ── 节点与端口几何：连线端点优先取端口 DOM 中心，转回世界坐标写入 #world 内的 SVG ──

function cssEscape(v) {
  const s = String(v);
  if (window.CSS && typeof window.CSS.escape === 'function') return window.CSS.escape(s);
  return s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function findNodeEl(id) {
  const layer = nodesLayerEl();
  if (!layer || id == null) return null;
  const direct = layer.querySelector(`[data-node-id="${cssEscape(id)}"]`);
  if (direct) return direct;
  const all = layer.querySelectorAll('.hb-node, [data-node-id]');
  for (const el of all) {
    const nid = el.dataset.nodeId || el.dataset.id;
    if (nid === id) return el;
  }
  return null;
}

function portCenterWorldFromEl(portEl) {
  const r = portEl.getBoundingClientRect();
  return screenToWorld(r.left + r.width / 2, r.top + r.height / 2);
}

function nodeWorldBox(node) {
  const el = findNodeEl(node.id);
  let w = Number(node.w) || 300;
  let h = Number(node.h) || 320;
  if (el) {
    const r = el.getBoundingClientRect();
    const sc = S.view.scale || 1;
    if (r.width > 0) w = r.width / sc;
    if (r.height > 0) h = r.height / sc;
  }
  return { x: Number(node.x) || 0, y: Number(node.y) || 0, w, h };
}

function portAnchorWorld(nodeId, dir) {
  const node = findLiveNode(nodeId);
  if (!node) return null;
  const el = findNodeEl(nodeId);
  if (el) {
    const ports = el.querySelectorAll('[data-port], .hb-port');
    for (const p of ports) {
      const pd = p.dataset.port || (p.classList.contains('in') ? 'in' : (p.classList.contains('out') ? 'out' : ''));
      if (pd === dir && p.isConnected) return portCenterWorldFromEl(p);
    }
  }
  const box = nodeWorldBox(node);
  const cy = box.y + box.h / 2;
  return dir === 'in' ? { x: box.x, y: cy } : { x: box.x + box.w, y: cy };
}

// 贝塞尔控制点：左到右走常规水平 S 曲线；目标在源左侧时温和回折，限制外扩避免甩出画布或绕出夸张大环
function bezierCtrl(x1, y1, x2, y2) {
  const dx = x2 - x1;
  if (dx >= 0) {
    const off = clamp(dx * 0.5, 40, 200);
    return { p1x: x1 + off, p1y: y1, p2x: x2 - off, p2y: y2 };
  }
  const off = clamp(Math.abs(dx) * 0.45, 64, 140);
  const my = (y1 + y2) / 2;
  return { p1x: x1 + off, p1y: my, p2x: x2 - off, p2y: my };
}

function bezierD(x1, y1, x2, y2) {
  const c = bezierCtrl(x1, y1, x2, y2);
  return `M ${r2(x1)} ${r2(y1)} C ${r2(c.p1x)} ${r2(c.p1y)}, ${r2(c.p2x)} ${r2(c.p2y)}, ${r2(x2)} ${r2(y2)}`;
}

// 取三次贝塞尔曲线上 t 处的点与单位切向，用来把箭头放在 t=0.72、中点删除钮放在线上没被卡片挡住的暴露位置
function bezierPointAt(x1, y1, x2, y2, t) {
  const c = bezierCtrl(x1, y1, x2, y2);
  const p0x = x1, p0y = y1, p1x = c.p1x, p1y = c.p1y, p2x = c.p2x, p2y = c.p2y, p3x = x2, p3y = y2;
  const mt = 1 - t;
  const bx = mt * mt * mt * p0x + 3 * mt * mt * t * p1x + 3 * mt * t * t * p2x + t * t * t * p3x;
  const by = mt * mt * mt * p0y + 3 * mt * mt * t * p1y + 3 * mt * t * t * p2y + t * t * t * p3y;
  const dx = 3 * mt * mt * (p1x - p0x) + 6 * mt * t * (p2x - p1x) + 3 * t * t * (p3x - p2x);
  const dy = 3 * mt * mt * (p1y - p0y) + 6 * mt * t * (p2y - p1y) + 3 * t * t * (p3y - p2y);
  const len = Math.hypot(dx, dy) || 1;
  return { x: bx, y: by, ux: dx / len, uy: dy / len };
}

function pickDelPoint(x1, y1, x2, y2, edgeId) {
  const ts = [0.5, 0.44, 0.56, 0.38, 0.62, 0.32, 0.68, 0.26, 0.74, 0.2, 0.8, 0.14, 0.86];
  const w = window.innerWidth || 1200, h = window.innerHeight || 800;
  const cardRects = [];
  if (S.doc && Array.isArray(S.doc.nodes)) {
    for (const n of S.doc.nodes) {
      const el = findNodeEl(n.id);
      if (el) cardRects.push(el.getBoundingClientRect());
    }
  }
  const inCards = (sx, sy) => cardRects.some((r) => sx > r.left - 6 && sx < r.right + 6 && sy > r.top - 6 && sy < r.bottom + 6);
  let fallback = null;
  for (const t of ts) {
    const pt = bezierPointAt(x1, y1, x2, y2, t);
    const s = worldToScreen(pt.x, pt.y);
    if (s.x < 60 || s.y < 60 || s.x > w - 60 || s.y > h - 160) continue;
    if (!fallback && !inCards(s.x, s.y)) fallback = pt;
    const el = document.elementFromPoint(s.x, s.y);
    if (el && (el.getAttribute('data-edge-id') === edgeId || (el.closest('.hb-edge-del') && el.closest('.hb-edge-del').getAttribute('data-edge-del-btn') === edgeId))) {
      return pt;
    }
  }
  return fallback || bezierPointAt(x1, y1, x2, y2, 0.5);
}

function isNodeActiveFlow(node) {
  if (!node) return false;
  if (node.status === 'running' || node.status === 'queued') return true;
  if (S.activeTasks && typeof S.activeTasks.forEach === 'function') {
    let hit = false;
    S.activeTasks.forEach((t) => {
      if (!t) return;
      if (t.nodeId === node.id && (t.status === 'queued' || t.status === 'running' || t.status === 'downloading')) hit = true;
    });
    return hit;
  }
  return false;
}

function removeEdgePair(pair) {
  if (!pair) return;
  if (pair.line) pair.line.remove();
  if (pair.hit) pair.hit.remove();
  if (pair.flow) pair.flow.remove();
  if (pair.arrow) pair.arrow.remove();
  if (pair.del) pair.del.remove();
}

function createEdgePair(id) {
  const ns = 'http://www.w3.org/2000/svg';
  const line = document.createElementNS(ns, 'path');
  line.setAttribute('class', 'hb-edge');
  line.setAttribute('data-edge-id', id);
  line.setAttribute('fill', 'none');
  line.setAttribute('stroke-linecap', 'round');
  line.style.pointerEvents = 'none';

  const flow = document.createElementNS(ns, 'path');
  flow.setAttribute('class', 'hb-edge-flow');
  flow.setAttribute('data-edge-flow-for', id);
  flow.setAttribute('fill', 'none');
  flow.setAttribute('stroke', '#009efa');
  flow.setAttribute('stroke-width', '2');
  flow.setAttribute('stroke-dasharray', '6 8');
  flow.setAttribute('stroke-linecap', 'round');
  flow.style.pointerEvents = 'none';
  flow.style.display = 'none';

  const arrow = document.createElementNS(ns, 'path');
  arrow.setAttribute('class', 'hb-edge-arrow');
  arrow.setAttribute('data-edge-arrow-for', id);
  arrow.setAttribute('fill', 'rgba(30, 58, 96, 0.48)');
  arrow.style.pointerEvents = 'none';

  const hit = document.createElementNS(ns, 'path');
  hit.setAttribute('class', 'hb-edge-hit');
  hit.setAttribute('data-edge-hit', '1');
  hit.setAttribute('data-edge-id', id);
  hit.setAttribute('fill', 'none');
  hit.setAttribute('stroke', 'transparent');
  hit.setAttribute('stroke-width', '20');
  hit.style.pointerEvents = 'stroke';
  hit.style.cursor = 'pointer';
  hit.addEventListener('pointerenter', () => {
    if (hoverEdgeId !== id) {
      hoverEdgeId = id;
      renderEdges();
    }
  });
  hit.addEventListener('pointerleave', () => {
    if (hoverEdgeId === id) {
      hoverEdgeId = null;
      renderEdges();
    }
  });

  const del = document.createElementNS(ns, 'g');
  del.setAttribute('class', 'hb-edge-del');
  del.setAttribute('data-edge-del-btn', id);
  del.style.pointerEvents = 'all';
  del.style.cursor = 'pointer';
  del.style.display = 'none';
  const delCircle = document.createElementNS(ns, 'circle');
  delCircle.setAttribute('r', '12');
  delCircle.setAttribute('fill', '#ffffff');
  delCircle.setAttribute('stroke', '#009efa');
  delCircle.setAttribute('stroke-width', '2');
  const delCross = document.createElementNS(ns, 'path');
  delCross.setAttribute('d', 'M-4.5 -4.5 L4.5 4.5 M4.5 -4.5 L-4.5 4.5');
  delCross.setAttribute('stroke', '#009efa');
  delCross.setAttribute('stroke-width', '2.2');
  delCross.setAttribute('stroke-linecap', 'round');
  delCross.setAttribute('fill', 'none');
  const delTitle = document.createElementNS(ns, 'title');
  delTitle.textContent = '断开这条连线';
  del.appendChild(delCircle);
  del.appendChild(delCross);
  del.appendChild(delTitle);
  del.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0) return;
    ev.preventDefault();
    ev.stopPropagation();
    lastEdgeDeleteAt = performance.now();
    actions.removeEdge(id);
  });
  del.addEventListener('click', (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    if (S.doc && S.doc.edges.some((x) => x.id === id)) {
      lastEdgeDeleteAt = performance.now();
      actions.removeEdge(id);
    }
  });
  del.addEventListener('mouseenter', () => { delCircle.setAttribute('fill', '#eaf6ff'); });
  del.addEventListener('mouseleave', () => { delCircle.setAttribute('fill', '#ffffff'); });

  const group = edgesGroupEl();
  group.appendChild(line);
  group.appendChild(flow);
  group.appendChild(arrow);
  group.appendChild(hit);
  group.appendChild(del);
  return { line, flow, arrow, hit, del };
}

function renderEdges() {
  const group = edgesGroupEl();
  if (!group) return;
  const svg = edgesSvgEl();
  if (svg) svg.style.overflow = 'visible';

  if (!S.doc || !Array.isArray(S.doc.edges)) {
    for (const pair of edgeNodes.values()) removeEdgePair(pair);
    edgeNodes.clear();
    hasActiveFlow = false;
    return;
  }

  if (S.selEdge && !S.doc.edges.some((e) => e.id === S.selEdge)) S.selEdge = null;

  const alive = new Set();
  const newIds = [];
  const selEdgeId = S.selEdge || null;
  const dark = document.documentElement.dataset.theme === 'dark' || S.theme === 'dark';
  const baseStroke = dark ? 'var(--hb-wire, rgba(148, 190, 240, 0.36))' : 'var(--hb-wire, rgba(20, 42, 76, 0.28))';
  const hoverStroke = dark ? 'var(--hb-wire-strong, rgba(148, 190, 240, 0.68))' : 'var(--hb-wire-strong, rgba(20, 42, 76, 0.58))';
  let anyFlow = false;

  for (const e of S.doc.edges) {
    if (!e || !e.id) continue;
    const p1 = portAnchorWorld(e.from, 'out');
    const p2 = portAnchorWorld(e.to, 'in');
    if (!p1 || !p2) continue;
    alive.add(e.id);

    let pair = edgeNodes.get(e.id);
    if (!pair || !pair.line.isConnected || !pair.hit.isConnected || !pair.flow || !pair.flow.isConnected || !pair.arrow || !pair.del) {
      if (pair) removeEdgePair(pair);
      pair = createEdgePair(e.id);
      edgeNodes.set(e.id, pair);
      if (initialEdgesDrawn) newIds.push(e.id);
    }

    const d = bezierD(p1.x, p1.y, p2.x, p2.y);
    if (pair.line.getAttribute('d') !== d) pair.line.setAttribute('d', d);
    if (pair.hit.getAttribute('d') !== d) pair.hit.setAttribute('d', d);

    const isSel = selEdgeId === e.id;
    const isHov = !isSel && hoverEdgeId === e.id;
    const flow = !isSel && isNodeActiveFlow(findLiveNode(e.to));
    const cls = `hb-edge${isSel ? ' sel' : ''}${flow ? ' flow' : ''}`;
    const clsChanged = pair.line.getAttribute('class') !== cls;
    if (clsChanged) pair.line.setAttribute('class', cls);

    const wantStroke = isSel ? 'var(--hb-blue, #009efa)' : (isHov ? hoverStroke : baseStroke);
    const wantWidth = isSel ? '2.6' : (isHov ? '2' : '1.8');
    if (pair.line.getAttribute('stroke') !== wantStroke) pair.line.setAttribute('stroke', wantStroke);
    if (pair.line.getAttribute('stroke-width') !== wantWidth) pair.line.setAttribute('stroke-width', wantWidth);
    const wantGlow = isSel ? 'drop-shadow(0 0 6px rgba(0, 158, 250, 0.5))' : '';
    if (pair.line.style.filter !== wantGlow) pair.line.style.filter = wantGlow;

    const atArrow = bezierPointAt(p1.x, p1.y, p2.x, p2.y, 0.72);
    const tipX = atArrow.x + atArrow.ux * 7, tipY = atArrow.y + atArrow.uy * 7;
    const bx = atArrow.x - atArrow.ux * 5.5, by = atArrow.y - atArrow.uy * 5.5;
    const nx = -atArrow.uy * 6, ny = atArrow.ux * 6;
    const arrowD = `M ${r2(tipX)} ${r2(tipY)} L ${r2(bx + nx)} ${r2(by + ny)} L ${r2(bx - nx)} ${r2(by - ny)} Z`;
    if (pair.arrow.getAttribute('d') !== arrowD) pair.arrow.setAttribute('d', arrowD);
    const arrowColor = isSel ? '#009efa' : (isHov ? (dark ? '#94bef0' : '#2a5888') : (dark ? '#7fa4cf' : '#4d6a8c'));
    if (pair.arrow.getAttribute('fill') !== arrowColor) pair.arrow.setAttribute('fill', arrowColor);

    const mid = isSel ? pickDelPoint(p1.x, p1.y, p2.x, p2.y, e.id) : bezierPointAt(p1.x, p1.y, p2.x, p2.y, 0.5);
    pair.del.setAttribute('transform', `translate(${r2(mid.x)} ${r2(mid.y)})`);
    const delDisp = isSel ? '' : 'none';
    if (pair.del.style.display !== delDisp) pair.del.style.display = delDisp;

    // 若样式表已给 .hb-edge.flow 配了虚线，就不再叠第二条虚线，避免双线重叠
    if (flow && (clsChanged || pair.flowViaCss === undefined)) {
      const sd = getComputedStyle(pair.line).strokeDasharray;
      pair.flowViaCss = Boolean(sd && sd !== 'none');
    } else if (!flow) {
      pair.flowViaCss = undefined;
    }
    const showFlow = flow && !pair.flowViaCss;
    if (pair.flow) {
      if (pair.flow.getAttribute('d') !== d) pair.flow.setAttribute('d', d);
      const disp = showFlow ? '' : 'none';
      if (pair.flow.style.display !== disp) pair.flow.style.display = disp;
    }
    if (showFlow) anyFlow = true;
    if (isSel && group.lastElementChild !== pair.del) {
      group.appendChild(pair.line);
      if (pair.flow) group.appendChild(pair.flow);
      group.appendChild(pair.arrow);
      group.appendChild(pair.hit);
      group.appendChild(pair.del);
    }
  }

  hasActiveFlow = anyFlow;
  if (hasActiveFlow && !flowRaf) flowRaf = requestAnimationFrame(stepFlowLoop);

  for (const [id, pair] of edgeNodes) {
    if (!alive.has(id)) {
      removeEdgePair(pair);
      edgeNodes.delete(id);
    }
  }

  initialEdgesDrawn = true;
  for (const id of newIds) animateEdgeGrowth(id);
}

// 正在给下游生成节点喂参考的连线叠加一条蓝色流动虚线；没有这类连线时循环自动停止
function stepFlowLoop() {
  flowRaf = 0;
  if (!hasActiveFlow || !S.doc) return;
  const offset = r2(-((performance.now() % 1200) / 1200) * 28);
  for (const pair of edgeNodes.values()) {
    if (pair.flow && pair.flow.style.display !== 'none') pair.flow.style.strokeDashoffset = String(offset);
  }
  flowRaf = requestAnimationFrame(stepFlowLoop);
}

// 卡片选中上浮和拖拽归位带有弹性过渡，过渡窗口内逐帧同步连线端点，跑完自动停且全程只占一个动画帧循环
function scheduleEdgeSync(durationMs = 360) {
  edgeSyncDeadline = Math.max(edgeSyncDeadline, performance.now() + durationMs);
  if (edgeSyncRaf) return;
  const tick = () => {
    edgeSyncRaf = 0;
    renderEdges();
    if (active && active.type === 'wire') updateWirePreview(active.lastX, active.lastY);
    if (performance.now() < edgeSyncDeadline) edgeSyncRaf = requestAnimationFrame(tick);
  };
  edgeSyncRaf = requestAnimationFrame(tick);
}

function animateEdgeGrowth(id) {
  const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduce) return;
  const pair = edgeNodes.get(id);
  if (!pair || !pair.line.getTotalLength) return;
  try {
    const len = pair.line.getTotalLength();
    if (!len || !Number.isFinite(len)) return;
    pair.line.style.transition = 'none';
    pair.line.style.strokeDasharray = `${len}`;
    pair.line.style.strokeDashoffset = `${len}`;
    pair.line.getBoundingClientRect();
    pair.line.style.transition = 'stroke-dashoffset 260ms cubic-bezier(0.22, 1, 0.36, 1)';
    pair.line.style.strokeDashoffset = '0';
    if (growTimers.has(id)) clearTimeout(growTimers.get(id));
    growTimers.set(id, setTimeout(() => {
      growTimers.delete(id);
      const cur = edgeNodes.get(id);
      if (!cur) return;
      cur.line.style.transition = '';
      cur.line.style.strokeDasharray = '';
      cur.line.style.strokeDashoffset = '';
    }, 300));
  } catch { /* 长度计算不可用时保持静态显示 */ }
}

function syncNodeSelClasses() {
  const layer = nodesLayerEl();
  if (!layer) return;
  layer.querySelectorAll('[data-node-id], .hb-node').forEach((el) => {
    const id = el.dataset.nodeId || el.dataset.id;
    el.classList.toggle('sel', Boolean(id && S.sel && S.sel.has(id)));
  });
}

// ── 小地图：节点小色块 + 当前视口蓝框，点击或拖动小地图平移主视口 ──

function scheduleMinimap() {
  if (!S.showMinimap || miniRaf) return;
  miniRaf = requestAnimationFrame(() => {
    miniRaf = 0;
    drawMinimap();
  });
}

function drawMinimap() {
  const box = miniBoxEl();
  const canvas = miniCanvasEl();
  if (!box || !canvas) return;
  box.classList.toggle('hidden', !S.showMinimap);
  if (!S.showMinimap) return;

  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const dpr = Math.min(3, window.devicePixelRatio || 1);
  const cw = canvas.clientWidth > 0 ? canvas.clientWidth : 200;
  const ch = canvas.clientHeight > 0 ? canvas.clientHeight : 140;
  const targetW = Math.max(1, Math.round(cw * dpr));
  const targetH = Math.max(1, Math.round(ch * dpr));
  if (canvas.width !== targetW) canvas.width = targetW;
  if (canvas.height !== targetH) canvas.height = targetH;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cw, ch);

  const st = stageEl();
  const sr = st ? st.getBoundingClientRect() : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
  const tl = screenToWorld(sr.left, sr.top);
  const br = screenToWorld(sr.right, sr.bottom);
  let minX = tl.x, minY = tl.y, maxX = br.x, maxY = br.y;

  const nodes = (S.doc && S.doc.nodes) || [];
  for (const n of nodes) {
    const b = nodeWorldBox(n);
    minX = Math.min(minX, b.x);
    minY = Math.min(minY, b.y);
    maxX = Math.max(maxX, b.x + b.w);
    maxY = Math.max(maxY, b.y + b.h);
  }
  let spanW = Math.max(400, maxX - minX);
  let spanH = Math.max(300, maxY - minY);
  spanW *= 1.24;
  spanH *= 1.24;
  const k = Math.min(cw / spanW, ch / spanH);
  const baseWorldX = (minX + (maxX - minX) / 2) - (cw / k) / 2;
  const baseWorldY = (minY + (maxY - minY) / 2) - (ch / k) / 2;
  const toCanvasX = (wx) => (wx - baseWorldX) * k;
  const toCanvasY = (wy) => (wy - baseWorldY) * k;
  miniGeo = { k, baseWorldX, baseWorldY };

  const brand = (getComputedStyle(document.documentElement).getPropertyValue('--hb-blue') || '').trim() || '#009efa';
  for (const n of nodes) {
    const b = nodeWorldBox(n);
    const x = toCanvasX(b.x);
    const y = toCanvasY(b.y);
    const w = Math.max(3, b.w * k);
    const h = Math.max(3, b.h * k);
    if (n.kind === 'video') ctx.fillStyle = 'rgba(91, 123, 166, 0.88)';
    else if (n.kind === 'image' || n.kind === 'upload') ctx.fillStyle = 'rgba(0, 158, 250, 0.88)';
    else ctx.fillStyle = 'rgba(134, 149, 168, 0.88)';
    ctx.beginPath();
    if (typeof ctx.roundRect === 'function') ctx.roundRect(x, y, w, h, 2.5);
    else ctx.rect(x, y, w, h);
    ctx.fill();
    if (S.sel && S.sel.has(n.id)) {
      ctx.strokeStyle = brand;
      ctx.lineWidth = 1.4;
      ctx.stroke();
    }
  }

  const vx = toCanvasX(tl.x);
  const vy = toCanvasY(tl.y);
  const vw = Math.max(6, (br.x - tl.x) * k);
  const vh = Math.max(6, (br.y - tl.y) * k);
  ctx.fillStyle = 'rgba(0, 158, 250, 0.10)';
  ctx.fillRect(vx, vy, vw, vh);
  ctx.strokeStyle = brand;
  ctx.lineWidth = 1.5;
  ctx.strokeRect(vx, vy, vw, vh);
}

function miniPointToWorld(e) {
  if (!miniGeo) return null;
  const canvas = miniCanvasEl();
  const box = miniBoxEl();
  const el = canvas || box;
  if (!el) return null;
  const r = el.getBoundingClientRect();
  if (!r.width || !r.height) return null;
  const cw = canvas ? (canvas.clientWidth || r.width) : r.width;
  const ch = canvas ? (canvas.clientHeight || r.height) : r.height;
  const px = ((e.clientX - r.left) / r.width) * cw;
  const py = ((e.clientY - r.top) / r.height) * ch;
  return {
    x: (px / miniGeo.k) + miniGeo.baseWorldX,
    y: (py / miniGeo.k) + miniGeo.baseWorldY,
  };
}

function onMinimapPointerDown(e) {
  e.stopPropagation();
  if (e.button !== 0 || isModalOpen()) return;
  blurActiveEditable();
  e.preventDefault();
  drawMinimap();
  const wp = miniPointToWorld(e);
  if (!wp) return;
  centerViewOnWorldPoint(wp.x, wp.y);
  active = { type: 'minimap', pointerId: e.pointerId, captured: false };
  active.captured = captureStagePointer(e.pointerId);
  drawMinimap();
}

function centerViewOnWorldPoint(wx, wy) {
  const vp = vpEl();
  const pr = vp ? vp.getBoundingClientRect() : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
  const sc = S.view.scale || 1;
  S.view.x = (pr.left || 0) + pr.width / 2 - wx * sc;
  S.view.y = (pr.top || 0) + pr.height / 2 - wy * sc;
  applyViewToDom();
  emitView();
}

// ── 交互保护：输入框、弹窗、浮层菜单里绝不拖画布 ──

function isEditingTarget(t) {
  if (!t || !(t instanceof Element)) return false;
  return Boolean(t.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]')) || Boolean(t.isContentEditable);
}

function blurActiveEditable() {
  const ae = document.activeElement;
  if (ae && ae !== document.body && ae !== document.documentElement && isEditingTarget(ae)) {
    try { ae.blur(); } catch { /* 输入框已被移除时忽略 */ }
  }
}

function hasVisibleOverlay(selector) {
  for (const el of document.querySelectorAll(selector)) {
    if (!el.classList.contains('hidden') && getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().height > 0) return true;
  }
  return false;
}

function isModalOpen() {
  return hasVisibleOverlay('.hb-modal-backdrop, .hb-tl-backdrop, .hb-cmp, .hb-lightbox');
}

function isOverlayTarget(t) {
  if (!t || !(t instanceof Element)) return false;
  return Boolean(t.closest('.hb-modal-backdrop, .hb-tl-backdrop, .hb-pop-card, .hb-dd, .hb-menu, #ctxMenu, #addMenu, #mentionMenu, .hb-side-drawer, #assetsDrawer, #inspectorDrawer, #agentPanel, .hb-agent-panel, .hb-node-toolbar, #nodeToolbar, #composer, #canvasDock, #minimapBox, .hb-minimap, #topbar, #leftRail, .hb-cmp, .hb-lightbox, [role="dialog"]'));
}

function updatePanCursor(grabbing = false) {
  const vp = vpEl();
  if (!vp) return;
  if (grabbing) vp.style.cursor = 'grabbing';
  else if (spaceDown || S.tool === 'hand') vp.style.cursor = 'grab';
  else vp.style.cursor = 'default';
}

function captureStagePointer(pointerId) {
  const st = stageEl();
  if (!st || pointerId == null) return false;
  try {
    st.setPointerCapture(pointerId);
    return Boolean(st.hasPointerCapture && st.hasPointerCapture(pointerId));
  } catch {
    return false;
  }
}

function releaseStagePointer(pointerId) {
  const st = stageEl();
  if (!st || pointerId == null) return;
  try {
    if (st.hasPointerCapture && st.hasPointerCapture(pointerId)) st.releasePointerCapture(pointerId);
  } catch { /* 指针已释放 */ }
}

function clearGuides() {
  const g = guidesEl();
  if (g) g.innerHTML = '';
}

function drawGuides(lines) {
  const g = guidesEl();
  if (!g) return;
  g.innerHTML = '';
  const st = stageEl();
  const sr = st ? st.getBoundingClientRect() : { left: 0, top: 0 };
  for (const ln of lines) {
    const div = document.createElement('div');
    if (ln.axis === 'x') {
      div.className = 'hb-guide-line-v';
      div.style.left = `${r2(worldToScreen(ln.pos, 0).x - (sr.left || 0))}px`;
    } else {
      div.className = 'hb-guide-line-h';
      div.style.top = `${r2(worldToScreen(0, ln.pos).y - (sr.top || 0))}px`;
    }
    g.appendChild(div);
  }
}

let lastRejectKey = '';
let wireTipEl = null;
let wireTipTimer = null;

function clearOneDropTarget(el) {
  if (!el) return;
  el.classList.remove('drop-target', 'hb-drop-bad', 'hb-drop-flip', 'hb-shake-once');
  el.querySelectorAll('.hb-port.port-drop-bad, .hb-port.port-drop-ok').forEach((p) => {
    p.classList.remove('port-drop-bad', 'port-drop-ok');
  });
  el.style.outline = el.dataset.hbPrevOutline || '';
  el.style.outlineOffset = el.dataset.hbPrevOutlineOffset || '';
  delete el.dataset.hbDrop;
  delete el.dataset.hbDropMode;
  delete el.dataset.hbPrevOutline;
  delete el.dataset.hbPrevOutlineOffset;
}

function clearWireVisual() {
  const tw = tempWireEl();
  if (tw) {
    tw.setAttribute('d', '');
    tw.classList.add('hidden');
    tw.classList.remove('hb-temp-wire-bad');
  }
  clearDropTarget();
}

function clearDropTarget() {
  document.querySelectorAll('[data-hb-drop="1"]').forEach((el) => clearOneDropTarget(el));
  document.querySelectorAll('.hb-port.port-drop-bad, .hb-port.port-drop-ok').forEach((p) => {
    p.classList.remove('port-drop-bad', 'port-drop-ok');
  });
  lastRejectKey = '';
}

function setDropTarget(el, status = 'ok', rejectKey = '', portDir = '') {
  document.querySelectorAll('[data-hb-drop="1"]').forEach((old) => {
    if (old !== el) clearOneDropTarget(old);
  });
  if (!el) {
    lastRejectKey = '';
    return;
  }
  if (!el.dataset.hbDrop) {
    el.dataset.hbPrevOutline = el.style.outline || '';
    el.dataset.hbPrevOutlineOffset = el.style.outlineOffset || '';
    el.dataset.hbDrop = '1';
  }
  el.dataset.hbDropMode = status;
  el.classList.toggle('drop-target', status !== 'bad');
  el.classList.toggle('hb-drop-bad', status === 'bad');
  el.classList.toggle('hb-drop-flip', status === 'flip');
  el.style.outline = status === 'bad'
    ? '2px solid var(--bad, #ef4444)'
    : (status === 'flip' ? '2px solid #7c3aed' : '2px solid var(--hb-blue, #009efa)');
  el.style.outlineOffset = '2px';

  const wantIn = portDir !== 'in';
  const port = el.querySelector(wantIn ? '[data-port="in"]' : '[data-port="out"]') || el.querySelector('.hb-port');
  if (port) {
    port.classList.toggle('port-drop-bad', status === 'bad');
    port.classList.toggle('port-drop-ok', status !== 'bad');
  }

  if (status === 'bad') {
    const key = String(rejectKey || el.id || 'bad');
    if (key !== lastRejectKey) {
      el.classList.remove('hb-shake-once');
      void el.offsetWidth;
      el.classList.add('hb-shake-once');
      lastRejectKey = key;
    }
  } else {
    lastRejectKey = '';
  }
}

function ensureWireTip() {
  if (wireTipEl && wireTipEl.isConnected) return wireTipEl;
  wireTipEl = document.createElement('div');
  wireTipEl.id = 'hbWireTip';
  wireTipEl.className = 'hb-wire-tip hidden';
  wireTipEl.setAttribute('aria-hidden', 'true');
  wireTipEl.innerHTML = '<div class="hb-wire-tip-ic"></div><div class="hb-wire-tip-main"><div class="hb-wire-tip-title"></div><div class="hb-wire-tip-sub"></div></div>';
  document.body.appendChild(wireTipEl);
  return wireTipEl;
}

function showWireTip(state, clientX, clientY) {
  if (!state || !state.title) { hideWireTip(); return; }
  if (wireTipTimer) { clearTimeout(wireTipTimer); wireTipTimer = null; }
  const el = ensureWireTip();
  el.classList.remove('hb-wire-tip-shake', 'hb-wire-tip-fadeout', 'is-bad', 'is-ok', 'is-flip', 'is-info');
  el.classList.add('is-' + (state.tone || 'info'));
  const ic = el.querySelector('.hb-wire-tip-ic');
  const tEl = el.querySelector('.hb-wire-tip-title');
  const sEl = el.querySelector('.hb-wire-tip-sub');
  if (ic) ic.textContent = state.tone === 'bad' ? '!' : (state.tone === 'ok' ? '✓' : (state.tone === 'flip' ? '↔' : '+'));
  if (tEl) tEl.textContent = state.title;
  if (sEl) {
    sEl.textContent = state.sub || '';
    sEl.classList.toggle('hidden', !state.sub);
  }
  el.style.visibility = 'hidden';
  el.classList.remove('hidden');
  const w = el.offsetWidth || 220;
  const h = el.offsetHeight || 48;
  const vw = window.innerWidth || document.documentElement.clientWidth || 1200;
  const vh = window.innerHeight || document.documentElement.clientHeight || 800;
  let left = clientX + 20;
  let top = clientY + 20;
  if (left + w > vw - 10) left = clientX - w - 18;
  if (top + h > vh - 10) top = clientY - h - 16;
  left = Math.max(8, Math.min(left, vw - w - 8));
  top = Math.max(8, Math.min(top, vh - h - 8));
  el.style.left = Math.round(left) + 'px';
  el.style.top = Math.round(top) + 'px';
  el.style.visibility = 'visible';
}

function hideWireTip() {
  if (wireTipTimer) { clearTimeout(wireTipTimer); wireTipTimer = null; }
  if (!wireTipEl) return;
  wireTipEl.classList.remove('hb-wire-tip-shake', 'hb-wire-tip-fadeout');
  wireTipEl.classList.add('hidden');
}

function dismissWireTipWithAnim() {
  if (!wireTipEl || wireTipEl.classList.contains('hidden')) { hideWireTip(); return; }
  if (wireTipTimer) { clearTimeout(wireTipTimer); wireTipTimer = null; }
  const el = wireTipEl;
  el.classList.remove('hb-wire-tip-shake', 'hb-wire-tip-fadeout');
  void el.offsetWidth;
  el.classList.add('hb-wire-tip-shake');
  wireTipTimer = setTimeout(() => {
    if (!wireTipEl || !wireTipEl.isConnected) return;
    wireTipEl.classList.add('hb-wire-tip-fadeout');
    wireTipTimer = setTimeout(() => hideWireTip(), 300);
  }, 650);
}

function playWireRetract(d) {
  const tw = tempWireEl();
  if (!tw || !tw.parentNode || !d) return;
  const NS = 'http://www.w3.org/2000/svg';
  const ghost = document.createElementNS(NS, 'path');
  ghost.setAttribute('class', 'hb-temp-wire-retract');
  ghost.setAttribute('d', d);
  ghost.setAttribute('fill', 'none');
  ghost.setAttribute('pathLength', '1');
  ghost.setAttribute('data-wire-retract', '1');
  tw.parentNode.insertBefore(ghost, tw.nextSibling);
  setTimeout(() => { if (ghost.parentNode) ghost.remove(); }, 480);
}

function bounceRejectNode(el) {
  if (!el || !el.isConnected) return;
  el.classList.remove('hb-drop-reject-bounce');
  void el.offsetWidth;
  el.classList.add('hb-drop-reject-bounce');
  setTimeout(() => { el.classList.remove('hb-drop-reject-bounce'); }, 450);
}

function computeWirePathD(g, targetId, clientX, clientY) {
  const pFixed = portAnchorWorld(g.fromId, g.portDir) || g.startWorld;
  if (g.portDir === 'out') {
    let p2 = screenToWorld(clientX, clientY);
    if (targetId) p2 = portAnchorWorld(targetId, 'in') || p2;
    return bezierD(pFixed.x, pFixed.y, p2.x, p2.y);
  }
  let p1 = screenToWorld(clientX, clientY);
  if (targetId) p1 = portAnchorWorld(targetId, 'out') || p1;
  return bezierD(p1.x, p1.y, pFixed.x, pFixed.y);
}

function probeWireAt(clientX, clientY, gOverride = null) {
  const g = gOverride || active;
  const out = { kind: 'idle', targetId: null, targetEl: null, verdict: null };
  if (!g || g.type !== 'wire') return out;
  const movedDist = Math.hypot(clientX - g.startClientX, clientY - g.startClientY);
  if (movedDist > 28) {
    const srcEl = findNodeEl(g.fromId);
    if (srcEl) {
      const r = srcEl.getBoundingClientRect();
      if (clientX >= r.left + 10 && clientX <= r.right - 10 && clientY >= r.top + 10 && clientY <= r.bottom - 10) {
        out.kind = 'self';
        out.targetEl = srcEl;
        out.verdict = actions.checkEdgeConnect(g.fromId, g.fromId);
        return out;
      }
    }
  }
  const drop = findWireTarget(clientX, clientY, g.fromId);
  const targetId = drop ? drop.targetId : null;
  if (!targetId) {
    out.kind = movedDist > MARQUEE_SLOP_PX ? 'blank_moved' : 'idle';
    return out;
  }
  out.kind = 'target';
  out.targetId = targetId;
  out.targetEl = drop.targetEl || findNodeEl(targetId);
  const from = g.portDir === 'out' ? g.fromId : targetId;
  const to = g.portDir === 'out' ? targetId : g.fromId;
  out.verdict = actions.checkEdgeConnect(from, to, { autoFlip: true });
  return out;
}

// ── 手势开启 ──

function beginPan(e) {
  blurActiveEditable();
  active = {
    type: 'pan',
    pointerId: e.pointerId,
    startX: e.clientX,
    startY: e.clientY,
    origX: S.view.x,
    origY: S.view.y,
    button: e.button,
    moved: false,
    captured: false,
  };
  active.captured = captureStagePointer(e.pointerId);
  updatePanCursor(true);
  e.preventDefault();
}

function updateMarqueeBox(cx, cy) {
  const x0 = Math.min(active.startX, cx);
  const y0 = Math.min(active.startY, cy);
  const w = Math.abs(cx - active.startX);
  const h = Math.abs(cy - active.startY);
  if (w >= MARQUEE_SLOP_PX || h >= MARQUEE_SLOP_PX) active.moved = true;
  const st = stageEl();
  const sr = st ? st.getBoundingClientRect() : { left: 0, top: 0 };
  const box = marqueeEl();
  if (box) {
    box.style.left = `${x0 - (sr.left || 0)}px`;
    box.style.top = `${y0 - (sr.top || 0)}px`;
    box.style.width = `${w}px`;
    box.style.height = `${h}px`;
    box.classList.remove('hidden');
  }
  return { left: x0, top: y0, right: x0 + w, bottom: y0 + h };
}

function beginMarquee(e) {
  blurActiveEditable();
  active = {
    type: 'marquee',
    pointerId: e.pointerId,
    startX: e.clientX,
    startY: e.clientY,
    curX: e.clientX,
    curY: e.clientY,
    prevSel: new Set(S.sel || []),
    additive: Boolean(e.shiftKey || e.ctrlKey || e.metaKey),
    moved: false,
    captured: false,
  };
  active.captured = captureStagePointer(e.pointerId);
  updateMarqueeBox(e.clientX, e.clientY);
  e.preventDefault();
}

function nodesInScreenRect(r) {
  const ids = [];
  for (const n of (S.doc && S.doc.nodes) || []) {
    const el = findNodeEl(n.id);
    let b;
    if (el) {
      const rr = el.getBoundingClientRect();
      b = { left: rr.left, top: rr.top, right: rr.right, bottom: rr.bottom };
    } else {
      const w0 = worldToScreen(n.x, n.y);
      const w1 = worldToScreen(n.x + (n.w || 300), n.y + (n.h || 320));
      b = { left: w0.x, top: w0.y, right: w1.x, bottom: w1.y };
    }
    if (b.right >= r.left && b.left <= r.right && b.bottom >= r.top && b.top <= r.bottom) ids.push(n.id);
  }
  return ids;
}

function previewMarqueeSel() {
  const r = updateMarqueeBox(active.curX, active.curY);
  const hits = active.moved ? nodesInScreenRect(r) : [];
  const show = active.additive ? new Set([...active.prevSel, ...hits]) : new Set(hits);
  const layer = nodesLayerEl();
  if (!layer) return;
  layer.querySelectorAll('[data-node-id], .hb-node').forEach((el) => {
    const id = el.dataset.nodeId || el.dataset.id;
    el.classList.toggle('sel', Boolean(id && show.has(id)));
  });
}

// 拖动或改宽前记录原始坐标与尺寸快照，结束时把旧快照写入一次撤销栈
function snapshotItems(nodeIds) {
  const out = [];
  for (const id of nodeIds) {
    const node = findLiveNode(id);
    if (!node) continue;
    const el = findNodeEl(id);
    const r = el ? el.getBoundingClientRect() : null;
    const sc = S.view.scale || 1;
    const boxH = r && r.height > 0 ? r.height / sc : (Number(node.h) || 320);
    out.push({
      id,
      origX: Number(node.x) || 0,
      origY: Number(node.y) || 0,
      origW: Number(node.w) || 300,
      origH: Number(node.h) || 320,
      boxH,
      el,
      prevTransform: el ? el.style.transform : '',
      prevLeft: el ? el.style.left : '',
      prevTop: el ? el.style.top : '',
      prevWidth: el ? el.style.width : '',
      prevTransition: el ? el.style.transition : '',
      prevZIndex: el ? el.style.zIndex : '',
      usesLeftTop: Boolean(el && el.style.left !== '' && el.style.transform === ''),
    });
  }
  return out;
}

function setItemPositionDom(it, x, y, w) {
  if (!it.el || !it.el.isConnected) return;
  if (it.usesLeftTop) {
    it.el.style.left = `${x}px`;
    it.el.style.top = `${y}px`;
  } else {
    it.el.style.transform = `translate(${x}px, ${y}px)`;
  }
  if (w !== undefined) it.el.style.width = `${w}px`;
}

function restoreItemDomExact(item) {
  if (!item.el || !item.el.isConnected) return;
  item.el.style.transform = item.prevTransform;
  item.el.style.left = item.prevLeft;
  item.el.style.top = item.prevTop;
  item.el.style.width = item.prevWidth;
}

// 对齐参考线与吸附：比较移动包围盒左/中/右、上/中/下与其他未拖动节点的同类线
function computeAlignment(items, dxW, dyW) {
  const moveIds = new Set(items.map((it) => it.id));
  const sc = S.view.scale || 1;
  const tol = GUIDE_TOL_SCREEN_PX / sc;

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const it of items) {
    const w = it.origW;
    minX = Math.min(minX, it.origX);
    minY = Math.min(minY, it.origY);
    maxX = Math.max(maxX, it.origX + w);
    maxY = Math.max(maxY, it.origY + it.boxH);
  }
  const mxLines = [minX + dxW, (minX + maxX) / 2 + dxW, maxX + dxW];
  const myLines = [minY + dyW, (minY + maxY) / 2 + dyW, maxY + dyW];

  const refXs = [];
  const refYs = [];
  for (const n of (S.doc && S.doc.nodes) || []) {
    if (moveIds.has(n.id)) continue;
    const box = nodeWorldBox(n);
    if (box.x + box.w < minX + dxW - 1200 || box.x > maxX + dxW + 1200) continue;
    if (box.y + box.h < minY + dyW - 1200 || box.y > maxY + dyW + 1200) continue;
    refXs.push(box.x, box.x + box.w / 2, box.x + box.w);
    refYs.push(box.y, box.y + box.h / 2, box.y + box.h);
  }

  let bestX = null;
  for (const ml of mxLines) {
    for (const rl of refXs) {
      const d = Math.abs(rl - ml);
      if (d <= tol && (!bestX || d < bestX.d)) bestX = { delta: rl - ml, pos: rl, d };
    }
  }
  let bestY = null;
  for (const ml of myLines) {
    for (const rl of refYs) {
      const d = Math.abs(rl - ml);
      if (d <= tol && (!bestY || d < bestY.d)) bestY = { delta: rl - ml, pos: rl, d };
    }
  }

  const snapOn = S.snap !== false;
  return {
    dx: dxW + (bestX && snapOn ? bestX.delta : 0),
    dy: dyW + (bestY && snapOn ? bestY.delta : 0),
    guides: [
      ...(bestX ? [{ axis: 'x', pos: bestX.pos }] : []),
      ...(bestY ? [{ axis: 'y', pos: bestY.pos }] : []),
    ],
  };
}

function pushPositionsToHistory(items, finalVals) {
  for (const it of items) {
    const node = findLiveNode(it.id);
    if (!node) continue;
    node.x = it.origX;
    node.y = it.origY;
    node.w = it.origW;
    node.h = it.origH;
  }
  actions.pushHistory();
  for (const it of items) {
    const node = findLiveNode(it.id);
    const fv = finalVals.get(it.id);
    if (!node || !fv) continue;
    node.x = fv.x;
    node.y = fv.y;
    node.w = fv.w;
    node.h = fv.h;
  }
}

function emitNodesChanged(ids) {
  renderEdges();
  bus.emit(EV.CANVAS_CHANGED, { structural: false, nodeIds: ids });
  renderEdges();
  scheduleMinimap();
  scheduleEdgeSync();
}

function commitSelection(nextSet) {
  const nextArr = Array.from(nextSet).sort();
  const curArr = Array.from(S.sel || []).sort();
  const same = nextArr.length === curArr.length && nextArr.every((v, i) => v === curArr[i]);
  const hadEdgeSel = Boolean(S.selEdge);
  S.sel = nextSet;
  S.selEdge = null;
  syncNodeSelClasses();
  renderEdges();
  if (!same || hadEdgeSel) bus.emit(EV.SELECTION_CHANGED, { ids: Array.from(S.sel), edgeId: null });
}

// ── 拉线（连接圆点拖拽） ──

function beginWire(e, node, portEl) {
  blurActiveEditable();
  const dirRaw = portEl.dataset.port || (portEl.classList.contains('in') ? 'in' : 'out');
  const portDir = dirRaw === 'in' ? 'in' : 'out';
  const p0 = portAnchorWorld(node.id, portDir);
  if (!p0) return;
  active = {
    type: 'wire',
    pointerId: e.pointerId,
    fromId: node.id,
    portDir,
    startClientX: e.clientX,
    startClientY: e.clientY,
    startWorld: p0,
    moved: false,
    targetId: null,
    lastX: e.clientX,
    lastY: e.clientY,
    captured: false,
  };
  active.captured = captureStagePointer(e.pointerId);
  updateWirePreview(e.clientX, e.clientY);
  e.preventDefault();
  e.stopPropagation();
}

// 落点节点：优先鼠标正下方卡片，外扩 10px 吸附附近节点，始终排除拉线起点节点自身
function findWireTarget(clientX, clientY, excludeId) {
  const nodes = (S.doc && S.doc.nodes) || [];
  const inWindow = clientX >= 0 && clientY >= 0 && clientX <= window.innerWidth && clientY <= window.innerHeight;
  let hoverPort = null;
  if (inWindow && typeof document.elementFromPoint === 'function') {
    const hitEl = document.elementFromPoint(clientX, clientY);
    if (hitEl) {
      const pe = hitEl.closest('[data-port], .hb-port');
      if (pe) hoverPort = pe;
      const hoverNodeEl = hitEl.closest('[data-node-id], .hb-node');
      if (hoverNodeEl) {
        const hid = hoverNodeEl.dataset.nodeId || hoverNodeEl.dataset.id;
        if (hid && hid !== excludeId && nodes.some((n) => n.id === hid)) {
          return { targetId: hid, targetEl: hoverNodeEl, hoverPort };
        }
      }
    }
  }

  const expand = 10;
  let best = null;
  for (const n of nodes) {
    if (n.id === excludeId) continue;
    const el = findNodeEl(n.id);
    let rect;
    if (el) {
      const r = el.getBoundingClientRect();
      rect = { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
    } else {
      const a = worldToScreen(n.x, n.y);
      const b = worldToScreen(n.x + (n.w || 300), n.y + (n.h || 320));
      rect = { left: Math.min(a.x, b.x), top: Math.min(a.y, b.y), right: Math.max(a.x, b.x), bottom: Math.max(a.y, b.y) };
    }
    if (clientX >= rect.left - expand && clientX <= rect.right + expand && clientY >= rect.top - expand && clientY <= rect.bottom + expand) {
      const d = Math.hypot(clientX - (rect.left + rect.right) / 2, clientY - (rect.top + rect.bottom) / 2);
      if (!best || d < best.d) best = { targetId: n.id, targetEl: el, hoverPort: null, d };
    }
  }
  return best;
}

function updateWirePreview(clientX, clientY) {
  if (!active || active.type !== 'wire') return;
  if (Math.hypot(clientX - active.startClientX, clientY - active.startClientY) > MARQUEE_SLOP_PX) active.moved = true;

  const probe = probeWireAt(clientX, clientY, active);
  active.targetId = probe.targetId;
  active.probe = probe;

  const d = computeWirePathD(active, probe.targetId, clientX, clientY);
  active.lastD = d;

  let status = null;
  let rejectKey = '';
  let tipState = null;
  if (probe.kind === 'self') {
    status = 'bad';
    rejectKey = 'self:' + active.fromId;
    tipState = { tone: 'bad', title: '不能连给自己', sub: '把线拉到另一张卡片上' };
  } else if (probe.kind === 'target' && probe.verdict) {
    if (!probe.verdict.ok) {
      status = 'bad';
      rejectKey = probe.targetId + ':' + (probe.verdict.code || 'bad');
      tipState = { tone: 'bad', title: probe.verdict.title, sub: probe.verdict.sub };
    } else if (probe.verdict.flipped) {
      status = 'flip';
      tipState = { tone: 'flip', title: probe.verdict.title, sub: probe.verdict.sub };
    } else {
      status = 'ok';
      tipState = { tone: 'ok', title: probe.verdict.title, sub: probe.verdict.sub || '' };
    }
  } else if (probe.kind === 'blank_moved') {
    tipState = { tone: 'info', title: '松手在空白处：新建节点并连上', sub: '' };
  }

  if (status) setDropTarget(probe.targetEl || null, status, rejectKey, active.portDir);
  else setDropTarget(null);

  const tw = tempWireEl();
  if (tw) {
    tw.setAttribute('d', d);
    tw.classList.remove('hidden');
    tw.classList.toggle('hb-temp-wire-bad', status === 'bad');
  }

  if (active.moved && tipState) showWireTip(tipState, clientX, clientY);
  else hideWireTip();
}

function openAddMenuAt(sx, sy, worldPos, wireCtx = null) {
  S.railWorldPos = worldPos;
  if (M.panels && typeof M.panels.openAddMenu === 'function') {
    M.panels.openAddMenu(sx, sy, worldPos, wireCtx);
    return;
  }
  const spawn = (kind) => {
    const n = actions.addNode(kind, { position: worldPos });
    if (n && n.id && wireCtx && wireCtx.connectNodeId) {
      const otherId = String(wireCtx.connectNodeId);
      const fromId = wireCtx.portDir === 'in' ? n.id : otherId;
      const toId = wireCtx.portDir === 'in' ? otherId : n.id;
      actions.addEdge(fromId, toId, { autoFlip: true });
    }
  };
  showMenu({ x: sx, y: sy, width: 0, height: 0 }, [
    { label: '图片节点', icon: 'image', onClick: () => spawn('image') },
    { label: '视频节点', icon: 'video', onClick: () => spawn('video') },
    { label: '文本便签', icon: 'plus', onClick: () => spawn('text') },
  ]);
}

// ── 统一收尾：cancelled=true 时拖动回滚、连线不建、参考线与临时线全部清空 ──

function finishActive(e = null, cancelled = false) {
  if (!active) return;
  const g = active;
  active = null;
  releaseStagePointer(g.pointerId);
  const st = stageEl();
  if (st) st.style.cursor = '';

  if (g.type === 'pan') {
    if (cancelled) {
      setViewValues({ x: g.origX, y: g.origY }, { save: false });
    } else if (g.moved && S.doc) {
      actions.markDirty();
    }
    if (g.button === 2 && (g.moved || cancelled)) {
      suppressContextMenuUntil = performance.now() + 700;
    }
    updatePanCursor(false);
    if (!cancelled && g.button === 2 && !g.moved && g.deferredContextMenu) {
      const dc = g.deferredContextMenu;
      const target = (dc.target && dc.target.isConnected) ? dc.target : document.elementFromPoint(dc.x, dc.y);
      if (target) {
        target.dispatchEvent(new MouseEvent('contextmenu', {
          bubbles: true, cancelable: true, view: window,
          clientX: dc.x, clientY: dc.y, button: 2,
        }));
      }
    }
    return;
  }

  if (g.type === 'marquee') {
    const box = marqueeEl();
    if (box) box.classList.add('hidden');
    if (cancelled) {
      syncNodeSelClasses();
      return;
    }
    const cx = e ? e.clientX : g.curX;
    const cy = e ? e.clientY : g.curY;
    if (!g.moved && Math.hypot(cx - g.startX, cy - g.startY) < MARQUEE_SLOP_PX) {
      if (!g.additive) actions.clearSelection();
      else syncNodeSelClasses();
      return;
    }
    const r = {
      left: Math.min(g.startX, cx),
      top: Math.min(g.startY, cy),
      right: Math.max(g.startX, cx),
      bottom: Math.max(g.startY, cy),
    };
    const hits = nodesInScreenRect(r);
    const next = g.additive ? new Set([...g.prevSel, ...hits]) : new Set(hits);
    S.sel = next;
    S.selEdge = null;
    syncNodeSelClasses();
    renderEdges();
    bus.emit(EV.SELECTION_CHANGED, { ids: Array.from(next), edgeId: null });
    return;
  }

  if (g.type === 'minimap') {
    if (!cancelled && S.doc) actions.markDirty();
    return;
  }

  if (g.type === 'wire') {
    const cx = e ? e.clientX : g.lastX;
    const cy = e ? e.clientY : g.lastY;
    const isClickOnly = Math.hypot(cx - g.startClientX, cy - g.startClientY) < MARQUEE_SLOP_PX && !g.moved;
    const probe = !cancelled && !isClickOnly ? probeWireAt(cx, cy, g) : null;
    clearWireVisual();
    if (cancelled) {
      hideWireTip();
      return;
    }
    if (isClickOnly) {
      hideWireTip();
      if (g.portDir === 'out' && g.fromId) {
        const srcNode = findLiveNode(g.fromId);
        const wpos = screenToWorld(cx, cy);
        const spawnWorld = srcNode
          ? { x: (Number(srcNode.x) || 0) + (Number(srcNode.w) || 320) + 80, y: Number(srcNode.y) || (wpos.y - 24) }
          : wpos;
        openAddMenuAt(cx, cy, spawnWorld, { connectNodeId: g.fromId, portDir: 'out' });
      }
      return;
    }
    if (!probe) {
      hideWireTip();
      return;
    }
    if (probe.kind === 'target' && probe.targetId && probe.verdict && probe.verdict.ok) {
      hideWireTip();
      const edge = actions.addEdge(probe.verdict.fromId, probe.verdict.toId, { autoFlip: true });
      if (edge) {
        if (M.composer && typeof M.composer.refresh === 'function') M.composer.refresh();
        renderEdges();
      }
      return;
    }
    if (probe.kind === 'self' || probe.kind === 'target') {
      const retractD = probe.kind === 'self'
        ? computeWirePathD(g, null, cx, cy)
        : computeWirePathD(g, probe.targetId, cx, cy);
      playWireRetract(retractD || g.lastD || '');
      bounceRejectNode(probe.targetEl);
      dismissWireTipWithAnim();
      return;
    }
    hideWireTip();
    const wp = screenToWorld(cx, cy);
    openAddMenuAt(cx, cy, wp, { connectNodeId: g.fromId, portDir: g.portDir });
    return;
  }

  if (g.type === 'drag') {
    clearGuides();
    for (const it of g.items) {
      if (it.el && it.el.isConnected) {
        it.el.classList.remove('dragging');
        it.el.style.transition = cancelled ? 'none' : it.prevTransition;
        it.el.style.zIndex = it.prevZIndex;
      }
    }
    const ids = g.items.map((it) => it.id);
    if (cancelled) {
      // 卡片渲染器缓存坐标与旧值相等时会跳过重写样式，这里直接写回 DOM 保证卡片视觉位置同步回滚
      for (const it of g.items) {
        const node = findLiveNode(it.id);
        if (node) {
          node.x = it.origX;
          node.y = it.origY;
          node.w = it.origW;
          node.h = it.origH;
        }
        setItemPositionDom(it, it.origX, it.origY, it.origW);
      }
      emitNodesChanged(ids);
      for (const it of g.items) {
        setItemPositionDom(it, it.origX, it.origY, it.origW);
      }
      syncNodeSelClasses();
      scheduleEdgeSync(360);
      requestAnimationFrame(() => {
        for (const it of g.items) {
          if (it.el && it.el.isConnected) it.el.style.transition = it.prevTransition || '';
        }
      });
      return;
    }
    if (g.moved && g.movedPos) {
      pushPositionsToHistory(g.items, g.movedPos);
      for (const it of g.items) {
        const node = findLiveNode(it.id);
        if (node) setItemPositionDom(it, node.x, node.y);
      }
      actions.markDirty();
      emitNodesChanged(ids);
      return;
    }
    for (const it of g.items) restoreItemDomExact(it);
    if (g.toggleOffId && S.sel.has(g.toggleOffId)) {
      const next = new Set(S.sel);
      next.delete(g.toggleOffId);
      commitSelection(next);
    } else if (g.collapseId && S.sel.size > 1 && !g.hadMultiModifier) {
      commitSelection(new Set([g.collapseId]));
    } else {
      syncNodeSelClasses();
    }
    return;
  }

  if (g.type === 'resize') {
    if (g.el && g.el.isConnected) {
      g.el.classList.remove('dragging');
      g.el.style.transition = cancelled ? 'none' : g.prevTransition;
    }
    if (cancelled) {
      const node = findLiveNode(g.nodeId);
      if (node) { node.w = g.origW; node.h = g.origH; }
      restoreItemDomExact(g);
      setItemPositionDom(g, g.origX, g.origY, g.origW);
      emitNodesChanged([g.nodeId]);
      restoreItemDomExact(g);
      setItemPositionDom(g, g.origX, g.origY, g.origW);
      scheduleEdgeSync(360);
      requestAnimationFrame(() => {
        if (g.el && g.el.isConnected) g.el.style.transition = g.prevTransition || '';
      });
      return;
    }
    if (g.movedSize) {
      const finalVals = new Map([[g.nodeId, { x: g.origX, y: g.origY, w: g.movedSize.w, h: g.movedSize.h }]]);
      pushPositionsToHistory([g], finalVals);
      const node = findLiveNode(g.nodeId);
      if (node) setItemPositionDom(g, node.x, node.y, node.w);
      actions.markDirty();
      emitNodesChanged([g.nodeId]);
    } else {
      restoreItemDomExact(g);
    }
  }
}

// ── 指针移动分发 ──

function onWindowPointerMove(e) {
  if (!active || e.pointerId !== active.pointerId) return;

  // 鼠标在窗口外松开导致 pointerup 漏发时，按键掩码会归零，这里立刻取消收尾防止卡住后续操作
  if (e.pointerType === 'mouse' && e.buttons === 0) {
    finishActive(null, true);
    return;
  }

  if (active.type === 'pan') {
    const dx = e.clientX - active.startX;
    const dy = e.clientY - active.startY;
    if (Math.hypot(dx, dy) > 2) active.moved = true;
    S.view.x = active.origX + dx;
    S.view.y = active.origY + dy;
    applyViewToDom();
    emitView();
    e.preventDefault();
    return;
  }

  if (active.type === 'marquee') {
    active.curX = e.clientX;
    active.curY = e.clientY;
    previewMarqueeSel();
    e.preventDefault();
    return;
  }

  if (active.type === 'minimap') {
    const wp = miniPointToWorld(e);
    if (wp) {
      centerViewOnWorldPoint(wp.x, wp.y);
      drawMinimap();
    }
    e.preventDefault();
    return;
  }

  if (active.type === 'wire') {
    active.lastX = e.clientX;
    active.lastY = e.clientY;
    updateWirePreview(e.clientX, e.clientY);
    e.preventDefault();
    return;
  }

  if (active.type === 'drag') {
    const dxS = e.clientX - active.startX;
    const dyS = e.clientY - active.startY;
    if (!active.moved && Math.hypot(dxS, dyS) < DRAG_SLOP_PX) return;
    if (!active.moved) {
      // 真正开始拖动后再捕获指针，未拖动的单击/双击仍落在原节点元素上（标题改名、规格聚焦、放大预览不受影响）
      active.captured = captureStagePointer(active.pointerId);
      for (const it of active.items) {
        if (it.el && it.el.isConnected) {
          it.el.classList.add('dragging');
          it.el.style.transition = 'none';
          it.el.style.zIndex = '40';
        }
      }
      active.moved = true;
    }
    const sc = S.view.scale || 1;
    const align = computeAlignment(active.items, dxS / sc, dyS / sc);
    drawGuides(align.guides);
    const finalMap = new Map();
    for (const it of active.items) {
      const nx = Math.round(it.origX + align.dx);
      const ny = Math.round(it.origY + align.dy);
      const node = findLiveNode(it.id);
      if (node) { node.x = nx; node.y = ny; }
      setItemPositionDom(it, nx, ny);
      finalMap.set(it.id, { x: nx, y: ny, w: node ? node.w : it.origW, h: node ? node.h : it.origH });
    }
    active.movedPos = finalMap;
    renderEdges();
    scheduleMinimap();
    e.preventDefault();
    return;
  }

  if (active.type === 'resize') {
    const sc = S.view.scale || 1;
    const dxW = (e.clientX - active.startX) / sc;
    const nw = Math.round(clamp(active.origW + dxW, 220, 560));
    let nh;
    if (active.node.kind === 'audio') {
      nh = 216;
    } else if (active.node.kind === 'text') {
      nh = Math.round(clamp((active.origH * nw) / Math.max(1, active.origW), 160, 900));
    } else {
      const sz = nodeSizeForRatio(active.node.ratio || 'auto', nw, active.node.kind);
      nh = Math.round(clamp(sz.h, 160, 900));
    }
    active.node.w = nw;
    active.node.h = nh;
    if (active.el && active.el.isConnected) {
      active.el.classList.add('dragging');
      active.el.style.transition = 'none';
      active.el.style.width = `${nw}px`;
    }
    if (nw !== active.origW || nh !== active.origH) active.movedSize = { w: nw, h: nh };
    renderEdges();
    scheduleMinimap();
    e.preventDefault();
  }
}

function onWindowPointerUp(e) {
  if (!active || (e.pointerId !== undefined && e.pointerId !== active.pointerId)) return;
  finishActive(e, false);
}

function onWindowPointerCancel(e) {
  if (!active || (e.pointerId !== undefined && e.pointerId !== active.pointerId)) return;
  finishActive(e, true);
}

// pointerup 在目标或文档层被拦截时，window 捕获阶段的 mouseup 兜底收尾，保证不卡在手势中
function onWindowMouseUpCapture(e) {
  if (!active) return;
  if (active.pointerId != null && e.pointerId != null && e.pointerId !== active.pointerId) return;
  finishActive(e, false);
}

// 正常松手会先清空 active 再释放捕获；只有拖拽中途捕获意外丢失才回滚收尾
function onWindowLostPointerCapture(e) {
  if (!active || e.pointerId !== active.pointerId || !active.captured) return;
  active.captured = false;
  finishActive(e, true);
}

// ── 指针按下入口 ──

function onStagePointerDown(e) {
  if (active) return;
  if (isModalOpen()) return;
  const delBtn = e.target instanceof Element ? e.target.closest('[data-edge-del-btn]') : null;
  if (delBtn) {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const eid = delBtn.getAttribute('data-edge-del-btn');
    if (eid) {
      lastEdgeDeleteAt = performance.now();
      actions.removeEdge(eid);
    }
    return;
  }
  if (isOverlayTarget(e.target) || isEditingTarget(e.target)) return;
  const nodeEl = e.target.closest('[data-node-id], .hb-node');
  const isPanMode = spaceDown || S.tool === 'hand' || e.button === 1 || e.button === 2;

  if (isPanMode) {
    if (e.button !== 0 && e.button !== 1 && e.button !== 2) return;
    blurActiveEditable();
    e.preventDefault();
    e.stopPropagation();
    beginPan(e);
    return;
  }

  if (e.button !== 0 || nodeEl) return; // 节点左键拖拽交给 #nodesLayer 委托

  const edgeHit = e.target.closest('[data-edge-id], [data-edge-hit]');
  if (edgeHit && edgeHit.id !== 'tempWire') {
    const edgeId = edgeHit.dataset.edgeId;
    if (!edgeId || !S.doc || !S.doc.edges.some((x) => x.id === edgeId)) return;
    blurActiveEditable();
    e.preventDefault();
    e.stopPropagation();
    S.selEdge = edgeId;
    S.sel = new Set();
    syncNodeSelClasses();
    renderEdges();
    bus.emit(EV.SELECTION_CHANGED, { ids: [], edgeId });
    return;
  }

  if (e.target.closest('#emptyTemplates, #emptyState button, #emptyState .hb-template-card')) return;
  beginMarquee(e);
}

function onNodesPointerDown(e) {
  if (active) return;
  if (isModalOpen() || isOverlayTarget(e.target)) return;
  // 中键、右键、空格按住或抓手工具交给 #stage 平移
  if (e.button !== 0 || spaceDown || S.tool === 'hand') return;

  const hitNodeEl = e.target.closest('[data-node-id], .hb-node');
  if (!hitNodeEl) return;
  const nodeId = hitNodeEl.dataset.nodeId || hitNodeEl.dataset.id;
  const node = findLiveNode(nodeId);
  if (!node) return;

  const portEl = e.target.closest('[data-port], .hb-port');
  if (portEl && hitNodeEl.contains(portEl)) {
    blurActiveEditable();
    beginWire(e, node, portEl);
    return;
  }

  const handleEl = e.target.closest('[data-resize-handle], .hb-node-resize');
  if (handleEl && hitNodeEl.contains(handleEl)) {
    blurActiveEditable();
    e.preventDefault();
    e.stopPropagation();
    const items = snapshotItems([node.id]);
    const it = items[0];
    if (!it) return;
    active = {
      type: 'resize',
      pointerId: e.pointerId,
      nodeId: node.id,
      node,
      el: it.el,
      startX: e.clientX,
      startY: e.clientY,
      origW: Number(node.w) || 300,
      origH: Number(node.h) || 320,
      origX: it.origX,
      origY: it.origY,
      prevTransition: it.prevTransition,
      prevTransform: it.prevTransform,
      prevLeft: it.prevLeft,
      prevTop: it.prevTop,
      prevWidth: it.prevWidth,
      usesLeftTop: it.usesLeftTop,
      movedSize: null,
      captured: false,
    };
    active.captured = captureStagePointer(e.pointerId);
    return;
  }

  if (isEditingTarget(e.target)) return;

  // 点卡片上的非输入区域就收起底部或右侧输入框光标，避免按退格还在删字
  blurActiveEditable();

  const multi = Boolean(e.shiftKey || e.ctrlKey || e.metaKey);
  const ctrlOrMeta = Boolean(e.ctrlKey || e.metaKey);
  const wasSel = S.sel.has(node.id);
  let nextSel = new Set(S.sel);
  let changedSel = false;

  if (!wasSel) {
    if (multi) nextSel.add(node.id);
    else nextSel = new Set([node.id]);
    changedSel = true;
  }

  // 点按钮、版本切换、工具标签或播放器时选中这张卡但不拖它，之后按退格删的就是这张卡
  if (e.target.closest('[data-nodrag], button, a, label') || e.target.closest('video[controls]')) {
    if (changedSel || S.selEdge) {
      S.sel = nextSel;
      S.selEdge = null;
      syncNodeSelClasses();
      renderEdges();
      bus.emit(EV.SELECTION_CHANGED, { ids: Array.from(S.sel), edgeId: null });
    }
    return;
  }

  e.preventDefault();

  const dragIds = changedSel ? Array.from(nextSel) : Array.from(S.sel);
  const items = snapshotItems(dragIds.length ? dragIds : [node.id]);
  if (changedSel || S.selEdge) {
    S.sel = nextSel;
    S.selEdge = null;
    syncNodeSelClasses();
    renderEdges();
    bus.emit(EV.SELECTION_CHANGED, { ids: Array.from(S.sel), edgeId: null });
  }

  active = {
    type: 'drag',
    pointerId: e.pointerId,
    startX: e.clientX,
    startY: e.clientY,
    items,
    moved: false,
    movedPos: null,
    collapseId: wasSel && S.sel.size > 1 ? node.id : null,
    toggleOffId: wasSel && ctrlOrMeta ? node.id : null,
    hadMultiModifier: multi,
    captured: false,
  };
}

function onStageWheel(e) {
  if (isModalOpen() || isOverlayTarget(e.target)) return;
  e.preventDefault();
  e.stopPropagation();
  if (typeof hideMenus === 'function') hideMenus();
  if (typeof suppressViewUntil !== 'undefined' && Date.now() < suppressViewUntil) return;

  const unit = e.deltaMode === 1 ? 28 : (e.deltaMode === 2 ? (window.innerHeight || 800) : 1);
  const dx = (e.deltaX || 0) * unit;
  const dy = (e.deltaY || 0) * unit;
  const cx = e.clientX;
  const cy = e.clientY;

  if (e.ctrlKey || e.metaKey) {
    cancelViewAnimations();
    const pinchUnit = e.deltaMode === 1 ? 0.05 : 0.0022;
    const clampedDy = Math.max(-240, Math.min(240, dy));
    const factor = Math.pow(2, -clampedDy * pinchUnit);
    if (e.deltaMode === 0 && (Math.abs(dy) < 40 || !Number.isInteger(dy))) {
      zoomAroundClientPoint(clampScale(S.view.scale * factor), cx, cy);
    } else {
      queueWheelZoom(factor, cx, cy);
    }
    return;
  }

  let px = dx;
  let py = dy;
  if (e.shiftKey && Math.abs(px) < 0.01) { px = py; py = 0; }
  const clampStep = (v) => Math.max(-480, Math.min(480, v));
  panByScreen(clampStep(px), clampStep(py));
}

function onStageDblClick(e) {
  if (performance.now() - lastEdgeDeleteAt < 450) return;
  if (isModalOpen() || isOverlayTarget(e.target) || isEditingTarget(e.target)) return;
  if (e.target.closest('[data-node-id], [data-edge-id], [data-edge-del-btn], [data-nodrag], button, input, textarea, select, #emptyTemplates, .hb-template-card')) return;
  e.preventDefault();
  const wp = screenToWorld(e.clientX, e.clientY);
  openAddMenuAt(e.clientX, e.clientY, wp);
}

// window 捕获阶段先于 #nodesLayer 的右键菜单处理：右键平移后不再弹出节点菜单或浏览器菜单，普通节点右键照常出菜单
function openCanvasContextMenu(cx, cy, rawTarget) {
  if (isModalOpen()) return;
  const target = rawTarget instanceof Element ? rawTarget : document.elementFromPoint(cx, cy);

  const card = target ? target.closest('.hb-node, [data-node-id]') : null;
  if (card) {
    const id = card.dataset.nodeId || card.getAttribute('data-node-id');
    const node = findLiveNode(id);
    if (node) {
      if (!S.sel.has(node.id)) {
        S.sel = new Set([node.id]);
        S.selEdge = null;
        syncNodeSelClasses();
        bus.emit(EV.SELECTION_CHANGED, { ids: [node.id] });
      }
      if (M.nodes && typeof M.nodes.openNodeMenu === 'function') {
        M.nodes.openNodeMenu(node, cx, cy);
      }
      return;
    }
  }

  const edgeHit = target ? target.closest('[data-edge-id], path[data-edge-hit]') : null;
  if (edgeHit && S.doc && Array.isArray(S.doc.edges)) {
    const rawEid = edgeHit.dataset.edgeId || edgeHit.getAttribute('data-edge-hit');
    const hitEdge = rawEid && S.doc.edges.find((ed) => ed.id === rawEid);
    if (hitEdge) {
      S.selEdge = hitEdge.id;
      renderEdges();
      bus.emit(EV.SELECTION_CHANGED, { ids: Array.from(S.sel || []) });
      showMenu({ x: cx, y: cy, width: 0, height: 0, point: true }, [
        { section: '连线操作' },
        {
          label: '反转方向',
          hint: '改成右边那张给左边这张当参考',
          icon: 'refresh',
          onClick: () => { actions.reverseEdge(hitEdge.id); },
        },
        {
          label: '断开这条连线',
          hint: '两边的卡片都保留，不再互传参考',
          icon: 'trash',
          danger: true,
          shortcut: 'Delete',
          onClick: () => { actions.removeEdge(hitEdge.id); },
        },
        { sep: true },
        { label: '看全所有节点', icon: 'fit', shortcut: 'F', onClick: () => fitView() },
      ], { context: true });
      return;
    }
  }

  if (target && target.closest('#composer, .hb-side-drawer, #agentPanel, #topbar, #leftRail, #canvasDock, .hb-pop-card, #addMenu, #modalRoot')) return;

  const wp = screenToWorld(cx, cy);
  const wx = Math.round(wp.x - 160);
  const wy = Math.round(wp.y - 24);
  const isDark = document.documentElement.dataset.theme !== 'light';
  showMenu({ x: cx, y: cy, width: 0, height: 0, point: true }, [
    { section: '在这里新建' },
    {
      label: '图片节点',
      hint: '写一句提示词就能出图',
      icon: 'image',
      accent: 's1',
      onClick: () => { actions.addNode('image', { x: wx, y: wy }); },
    },
    {
      label: '视频节点',
      hint: '写提示词出片，也能接上一张图当首帧',
      icon: 'video',
      accent: 's2',
      onClick: () => { actions.addNode('video', { x: wx, y: wy }); },
    },
    {
      label: '文本便签',
      hint: '记提示词、文案或备注',
      icon: 'text',
      accent: 's3',
      shortcut: 'T',
      onClick: () => { actions.addNode('text', { x: wx, y: wy, title: '提示词便签', text: '' }); },
    },
    { sep: true },
    {
      label: '上传素材到这里',
      hint: '图片、视频、音频都行',
      icon: 'upload',
      accent: 's4',
      onClick: () => {
        S.railWorldPos = { x: wx, y: wy };
        const input = document.getElementById('fileInput');
        if (input) { input.dataset.mode = 'canvas'; input.value = ''; input.click(); }
      },
    },
    {
      label: '分镜模板与常用套件',
      hint: '一键铺好整套节点流，不扣费',
      icon: 'grid',
      accent: 's5',
      onClick: () => {
        if (M.panels && typeof M.panels.openAddMenu === 'function') M.panels.openAddMenu(cx, cy, wp);
      },
    },
    { sep: true },
    {
      label: '整理画布',
      hint: '把所有卡片自动排整齐',
      icon: 'grid',
      onClick: () => document.getElementById('btnAutoLayout')?.click(),
    },
    { label: '看全所有节点', icon: 'fit', shortcut: 'F', onClick: () => fitView() },
    { label: '回到 100% 大小', icon: 'search', onClick: () => M.viewport?.setZoom(1) },
    { sep: true },
    {
      label: isDark ? '切换成浅色外观' : '切换成深色外观',
      icon: isDark ? 'sun' : 'moon',
      onClick: () => document.getElementById('btnTheme')?.click(),
    },
  ], { context: true });
}

function onWindowContextMenuCapture(e) {
  if (active && active.type === 'pan' && active.button === 2) {
    e.preventDefault();
    e.stopPropagation();
    if (!active.moved) active.deferredContextMenu = { x: e.clientX, y: e.clientY, target: e.target };
    return;
  }
  if (suppressContextMenuUntil && performance.now() < suppressContextMenuUntil) {
    suppressContextMenuUntil = 0;
    e.preventDefault();
    e.stopPropagation();
    return;
  }
  suppressContextMenuUntil = 0;

  if (isEditingTarget(e.target) || isModalOpen()) return;

  if (e.target instanceof Element && e.target.closest('#ctxMenu')) {
    e.preventDefault();
    e.stopPropagation();
    hideMenus();
    openCanvasContextMenu(e.clientX, e.clientY, null);
    return;
  }

  e.preventDefault();
  e.stopPropagation();
  openCanvasContextMenu(e.clientX, e.clientY, e.target);
}

function onKeyDown(e) {
  if (e.key === 'Escape' && active) {
    e.preventDefault();
    e.stopPropagation();
    finishActive(null, true);
    return;
  }
  if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.repeat && !isEditingTarget(e.target) && !isModalOpen()) {
    if (e.keyCode === 76 || e.code === 'KeyL' || (e.key || '').toLowerCase() === 'l') {
      e.preventDefault();
      actions.connectSelectedNodes('chain');
      return;
    }
  }
  if (!e.ctrlKey && !e.metaKey && !e.altKey && !e.repeat && !isEditingTarget(e.target) && !isModalOpen() && !e.isComposing && e.keyCode !== 229) {
    const inUi = e.target instanceof Element && e.target.closest('#topbar, #leftRail, #canvasDock, #composer, .hb-side-drawer, .hb-pop-card, #agentPanel, #ctxMenu');
    if (!inUi) {
      const key = (e.key || '').toLowerCase();
      if (key === 'f') { e.preventDefault(); fitView(); return; }
      if (key === 't') { e.preventDefault(); actions.addNode('text', { title: '提示词便签', text: '' }); return; }
    }
  }
  if (e.key === ' ' || e.code === 'Space') {
    if (isEditingTarget(e.target) || isModalOpen() || isOverlayTarget(e.target) || e.isComposing || e.keyCode === 229) return;
    const t = e.target;
    if (t instanceof Element && t.closest('button, [role="button"], a, [data-nodrag]')) return;
    spaceDown = true;
    e.preventDefault();
    if (!active) updatePanCursor(false);
    return;
  }
}

function onKeyUp(e) {
  if ((e.key === ' ' || e.code === 'Space') && spaceDown) {
    spaceDown = false;
    if (!active) updatePanCursor(false);
  }
}

function onWindowBlur() {
  spaceDown = false;
  if (active) finishActive(null, true);
  updatePanCursor(false);
}

function onViewChangedHandler(payload) {
  if (emittingLocalView) return;
  const v = (payload && payload.view) ? payload.view : S.view;
  S.view.scale = clampScale(v.scale);
  if (isFiniteNum(v.x)) S.view.x = Number(v.x);
  if (isFiniteNum(v.y)) S.view.y = Number(v.y);
  cancelViewAnimations();
  applyViewToDom();
  scheduleMinimap();
}

export function initViewport() {
  M.viewport = viewportApi;
  if (_inited) {
    applyViewToDom();
    renderEdges();
    drawMinimap();
    return;
  }
  _inited = true;

  const st = stageEl();
  const nl = nodesLayerEl();
  const miniBox = miniBoxEl();

  if (st) {
    st.addEventListener('pointerdown', onStagePointerDown);
    st.addEventListener('wheel', onStageWheel, { passive: false });
    st.addEventListener('dblclick', onStageDblClick);
  }
  if (nl) {
    nl.addEventListener('pointerdown', onNodesPointerDown);
    // 悬停上浮或样式过渡期间卡片位移不走数据事件，这里触发一段时间内的逐帧连线同步
    const onNodeHoverMove = () => { if (S.doc) scheduleEdgeSync(480); };
    nl.addEventListener('pointerover', onNodeHoverMove);
    nl.addEventListener('pointerout', onNodeHoverMove);
    nl.addEventListener('transitionrun', onNodeHoverMove);
    nl.addEventListener('transitionend', () => { if (S.doc) scheduleEdgeSync(80); });
  }
  if (miniBox) miniBox.addEventListener('pointerdown', onMinimapPointerDown);

  window.addEventListener('pointermove', onWindowPointerMove, { passive: false });
  window.addEventListener('pointerup', onWindowPointerUp, true);
  window.addEventListener('pointercancel', onWindowPointerCancel, true);
  window.addEventListener('mouseup', onWindowMouseUpCapture, true);
  window.addEventListener('lostpointercapture', onWindowLostPointerCapture, true);
  window.addEventListener('contextmenu', onWindowContextMenuCapture, true);
  window.addEventListener('blur', onWindowBlur);
  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('keyup', onKeyUp, true);
  window.addEventListener('resize', () => {
    applyViewToDom();
    renderEdges();
    drawMinimap();
    bus.emit(EV.VIEW_CHANGED, { view: { ...S.view } });
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'hidden') return;
    spaceDown = false;
    if (active) finishActive(null, true);
    updatePanCursor(false);
  });

  bus.on(EV.VIEW_CHANGED, onViewChangedHandler);
  bus.on(EV.CANVAS_LOADED, () => {
    spaceDown = false;
    initialEdgesDrawn = false;
    applyViewToDom();
    syncNodeSelClasses();
    renderEdges();
    drawMinimap();
    scheduleEdgeSync();
  });
  bus.on(EV.CANVAS_CHANGED, () => {
    if (S.selEdge && S.doc && !S.doc.edges.some((e) => e.id === S.selEdge)) S.selEdge = null;
    renderEdges();
    scheduleMinimap();
    scheduleEdgeSync();
  });
  bus.on(EV.SELECTION_CHANGED, () => {
    syncNodeSelClasses();
    renderEdges();
    drawMinimap();
    scheduleEdgeSync(480);
  });
  bus.on(EV.TASKS_UPDATED, () => { if (S.doc) renderEdges(); });
  bus.on(EV.PANEL_CHANGED, () => { renderEdges(); drawMinimap(); });

  if (typeof MutationObserver === 'function') {
    new MutationObserver(() => { renderEdges(); drawMinimap(); }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  }

  applyViewToDom();
  renderEdges();
  drawMinimap();
}

const viewportApi = {
  fitView,
  focusNode,
  zoomBy,
  setZoom,
  screenToWorld,
  worldToScreen,
  renderEdges,
  drawMinimap,
};

M.viewport = viewportApi;
