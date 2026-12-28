// 妙搭审美皮肤控制器（只接管底场、玻璃档位、分段胶囊水滴透镜与光池水波纹，不接管画布交互）
import { M, $ } from './core.js';

const GLASS_KEY = 'hb_canvas_md_glass_v1';
const SKY_KEY = 'hb_canvas_md_sky_v1';
const GLASS_MODES = ['clear', 'prism', 'frost'];

function readSaved(key, allow, fallback) {
  try {
    const v = localStorage.getItem(key);
    if (v && allow.includes(v)) return v;
  } catch {}
  return fallback;
}

const isReducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;

/* ── 非破坏式分段胶囊增强：保留原按钮、原事件与 DOM 选中状态，只加滑块与水滴 ── */
class LiveSeg {
  constructor(host, { itemSelector = 'button', isActive, size = 'normal' } = {}) {
    this.host = host;
    this.itemSelector = itemSelector;
    this.activeFn = isActive || ((b) => b.classList.contains('on') || b.classList.contains('active') || b.getAttribute('aria-selected') === 'true');
    this.lensEnabled = !isReducedMotion();
    host.classList.add('seg', 'seg-live');
    if (size === 'mini') host.classList.add('seg-mini');

    this.thumb = document.createElement('span');
    this.thumb.className = 'seg-thumb';
    this.thumb.setAttribute('aria-hidden', 'true');
    this.thumb.style.opacity = '0';
    host.insertBefore(this.thumb, host.firstChild);

    this.lens = window.TravelLens.attachTravelLens({
      host,
      persistentSelection: true,
      getItems: () => this.items(),
      getStaticIndicator: () => this.thumb,
      isEnabled: () => this.lensEnabled && !isReducedMotion(),
    });

    this.lastRect = null;
    this.releaseTarget = null;
    this.ptrId = null;
    this.startX = 0;
    this.holding = false;
    this.holdTimer = 0;
    this.suppressTrustedClick = false;
    this.hoverEl = null;
    this.hoverLeaveTimer = 0;
    this.rafId = 0;
    this.disposed = false;

    this.bindEvents();
    this.ro = new ResizeObserver(() => this.scheduleSync(true));
    this.ro.observe(host);
    this.mo = new MutationObserver((muts) => {
      for (const m of muts) {
        if (m.target === this.thumb || m.target.closest?.('.travel-lens-canvas, .md-ripples')) continue;
        if (m.type === 'attributes' && m.target === this.host) continue;
        this.scheduleSync(false);
        return;
      }
    });
    this.mo.observe(host, {
      childList: true, subtree: true, attributes: true,
      attributeFilter: ['class', 'aria-selected', 'disabled'],
    });
    this.scheduleSync(true);
  }

  items() {
    if (!this.host.isConnected) return [];
    return Array.from(this.host.querySelectorAll(`:scope > ${this.itemSelector}`));
  }

  activeEl() {
    const list = this.items();
    return list.find((b) => this.activeFn(b)) || list[0] || null;
  }

  rectOf(el) { return { x: el.offsetLeft, y: el.offsetTop, w: el.offsetWidth, h: el.offsetHeight }; }

  scheduleSync(anchorOnly = false) {
    if (this.rafId) return;
    this.rafId = requestAnimationFrame(() => {
      this.rafId = 0;
      this.sync(anchorOnly);
    });
  }

  sync(anchorOnly) {
    if (this.disposed) return;
    if (!this.host.isConnected) { this.dispose(); return; }
    const el = this.activeEl();
    if (!el) return;
    const x = el.offsetLeft, y = el.offsetTop, w = el.offsetWidth, h = el.offsetHeight;
    if (w <= 0 || h <= 0) return;
    this.thumb.style.opacity = '1';
    const cur = { x, y, w, h };
    const prev = this.lastRect;
    const changed = prev && (Math.abs(prev.x - x) > 0.5 || Math.abs(prev.y - y) > 0.5 || Math.abs(prev.w - w) > 0.5 || Math.abs(prev.h - h) > 0.5);
    this.thumb.style.transform = `translate3d(${x}px, ${y}px, 0)`;
    this.thumb.style.width = `${w}px`;
    this.thumb.style.height = `${h}px`;
    this.lastRect = cur;
    if (!this.lens) return;
    this.lens.markDirty();
    if (anchorOnly || !prev || this.holding) { this.lens.anchor(cur); return; }
    if (this.releaseTarget && this.releaseTarget === el && this.lens.isActive()) {
      this.releaseTarget = null;
      return;
    }
    this.releaseTarget = null;
    if (changed && this.lensEnabled && !isReducedMotion()) {
      this.lens.travelTo(cur, prev);
    } else if (!this.hoverEl) {
      this.lens.anchor(cur);
    }
  }

  snapThumbTo(el) {
    const t = this.thumb;
    t.style.transition = 'none';
    t.style.transform = `translate3d(${el.offsetLeft}px, ${el.offsetTop}px, 0)`;
    t.style.width = `${el.offsetWidth}px`;
    t.style.height = `${el.offsetHeight}px`;
    t.style.opacity = '1';
    this.lastRect = this.rectOf(el);
    requestAnimationFrame(() => { t.style.transition = ''; });
  }

  markPreview(target) {
    this.items().forEach((it) => {
      if (target && it === target) it.setAttribute('data-lens-preview', 'true');
      else it.removeAttribute('data-lens-preview');
    });
  }

  glideTo(el) {
    if (!this.lens || !this.lensEnabled || isReducedMotion()) return;
    this.lens.markDirty();
    const cur = this.rectOf(el);
    const prev = this.lastRect || cur;
    if (this.lens.travelTo(cur, prev)) {
      this.snapThumbTo(el);
    } else {
      this.lens.anchor(cur);
      this.snapThumbTo(el);
    }
  }

  clearHover() {
    clearTimeout(this.hoverLeaveTimer);
    this.hoverLeaveTimer = 0;
    this.hoverEl = null;
    this.markPreview(null);
  }

  resetHover() {
    this.hoverEl = null;
    this.markPreview(null);
    const el = this.activeEl();
    if (!el) return;
    if (this.lensEnabled && !isReducedMotion() && this.lens?.canRun()) this.glideTo(el);
    else this.scheduleSync(true);
  }

  dragPosition(clientX) {
    const rect = this.host.getBoundingClientRect();
    if (!rect.width) return null;
    const localX = ((clientX - rect.left) * this.host.offsetWidth) / rect.width - this.host.clientLeft;
    let nearest = null, min = Infinity, max = -Infinity, dist = Infinity;
    for (const item of this.items()) {
      const width = item.offsetWidth;
      if (!width) continue;
      const center = item.offsetLeft + width / 2;
      min = Math.min(min, center); max = Math.max(max, center);
      if (Math.abs(center - localX) < dist) { dist = Math.abs(center - localX); nearest = item; }
    }
    return nearest ? { nearest, center: Math.max(min, Math.min(max, localX)) } : null;
  }

  enterHold(clientX) {
    if (this.holding || !this.lens || !this.lens.canRun() || isReducedMotion()) return;
    const sel = this.activeEl();
    if (!sel || !this.lens.beginHold(this.rectOf(sel))) return;
    this.holding = true;
    const pos = this.dragPosition(clientX);
    if (pos) this.lens.dragTo(pos.center, pos.nearest.offsetWidth, pos.nearest.offsetTop, pos.nearest.offsetHeight);
    if (this.ptrId !== null) { try { this.host.setPointerCapture(this.ptrId); } catch {} }
  }

  finishHold(e, commit) {
    if (this.ptrId === null || e.pointerId !== this.ptrId) return;
    clearTimeout(this.holdTimer);
    this.holdTimer = 0;
    const wasHolding = this.holding;
    this.holding = false; this.ptrId = null;
    try { if (this.host.hasPointerCapture(e.pointerId)) this.host.releasePointerCapture(e.pointerId); } catch {}
    if (!wasHolding || !this.lens) return;
    this.suppressTrustedClick = true;
    setTimeout(() => { this.suppressTrustedClick = false; }, 180);
    const pos = this.dragPosition(e.clientX);
    const target = (commit && pos) ? pos.nearest : this.activeEl();
    if (target) {
      this.clearHover();
      const curRect = this.rectOf(target);
      if (commit && !this.activeFn(target)) {
        this.releaseTarget = target;
        this.lens.endHold(curRect);
        target.click();
      } else {
        this.lens.endHold(curRect);
        this.scheduleSync(true);
      }
    } else {
      this.lens.cancel();
      this.scheduleSync(true);
    }
  }

  bindEvents() {
    const h = this.host;
    this.ac = new AbortController();
    const sig = { signal: this.ac.signal };
    h.addEventListener('click', (e) => {
      if (this.suppressTrustedClick && e.isTrusted) {
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }
      setTimeout(() => this.scheduleSync(false), 0);
      setTimeout(() => this.scheduleSync(false), 60);
    }, sig);
    h.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || !e.isPrimary || !this.lens || !this.lens.canRun() || isReducedMotion()) return;
      const target = e.target.closest('button');
      if (!target || target.parentElement !== h || target.disabled) return;
      this.clearHover();
      this.lens.markDirty();
      clearTimeout(this.holdTimer);
      this.ptrId = e.pointerId;
      this.startX = e.clientX;
      this.holding = false;
      this.holdTimer = setTimeout(() => {
        this.holdTimer = 0;
        if (this.ptrId === e.pointerId && !this.holding) this.enterHold(this.startX);
      }, 115);
    }, sig);
    h.addEventListener('pointermove', (e) => {
      if (this.ptrId === null || e.pointerId !== this.ptrId) return;
      if (!this.holding) {
        if (Math.abs(e.clientX - this.startX) > 6) {
          clearTimeout(this.holdTimer); this.holdTimer = 0;
          this.enterHold(e.clientX);
        }
        return;
      }
      const pos = this.dragPosition(e.clientX);
      if (pos && this.lens) this.lens.dragTo(pos.center, pos.nearest.offsetWidth, pos.nearest.offsetTop, pos.nearest.offsetHeight);
    }, sig);
    h.addEventListener('pointerover', (e) => {
      if (this.ptrId !== null || e.pointerType === 'touch' || isReducedMotion()) return;
      const btn = e.target.closest('button');
      if (!btn || btn.parentElement !== h || btn.disabled) return;
      clearTimeout(this.hoverLeaveTimer); this.hoverLeaveTimer = 0;
      if (btn === this.hoverEl) return;
      if (!this.lensEnabled || !this.lens?.canRun()) return;
      this.hoverEl = btn;
      this.markPreview(btn);
      this.glideTo(btn);
    }, sig);
    h.addEventListener('pointerleave', () => {
      if (this.ptrId !== null) return;
      clearTimeout(this.hoverLeaveTimer);
      this.hoverLeaveTimer = setTimeout(() => {
        this.hoverLeaveTimer = 0;
        if (this.ptrId === null && this.hoverEl) this.resetHover();
      }, 120);
    }, sig);
    h.addEventListener('pointerup', (e) => this.finishHold(e, true), sig);
    h.addEventListener('pointercancel', (e) => this.finishHold(e, false), sig);
    h.addEventListener('keydown', (e) => {
      // 只在标签页栏接管左右方向键，避免误跳流程步骤或时长选项
      if (h.getAttribute('role') !== 'tablist') return;
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      const list = this.items();
      const idx = list.indexOf(this.activeEl());
      if (idx < 0 || list.length < 2) return;
      e.preventDefault();
      const ni = e.key === 'ArrowRight' ? (idx + 1) % list.length : (idx - 1 + list.length) % list.length;
      list[ni].click();
    }, sig);
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    clearTimeout(this.holdTimer);
    clearTimeout(this.hoverLeaveTimer);
    cancelAnimationFrame(this.rafId);
    try { this.ro?.disconnect(); } catch {}
    try { this.mo?.disconnect(); } catch {}
    try { this.lens?.dispose?.(); } catch {}
    try { this.ac?.abort(); } catch {}
    try { this.thumb?.remove(); } catch {}
  }
}

/* ── 光池与水波纹（只加视觉节点，不改事件默认行为） ── */
const FX_SEL = [
  '.hb-pchip', '.hb-soft-btn', '.hb-rail-btn', '.hb-icon-btn', '.hb-composer-send', '.hb-composer-jimeng',
  '#agentPanel .hb-jm-chip', '#agentPanel .hb-jm-tool-btn', '.hb-dd-item', '.hb-menu-item', '.hb-add-item',
].join(',');

function attachFx(el) {
  if (!el || el.dataset.mdFx === '1') return;
  el.dataset.mdFx = '1';
  const cs = getComputedStyle(el);
  if (cs.position === 'static') el.classList.add('md-fx-static');
  el.classList.add('md-fx');
  const wrap = document.createElement('span');
  wrap.className = 'md-ripples';
  wrap.setAttribute('aria-hidden', 'true');
  const glow = document.createElement('span');
  glow.className = 'md-glow';
  wrap.appendChild(glow);
  el.insertBefore(wrap, el.firstChild);
  el.addEventListener('pointermove', (e) => {
    if (e.pointerType === 'touch') return;
    const r = el.getBoundingClientRect();
    glow.style.transform = `translate3d(${e.clientX - r.left - 110}px, ${e.clientY - r.top - 110}px, 0)`;
    glow.style.opacity = '1';
  }, { passive: true });
  el.addEventListener('pointerleave', () => { glow.style.opacity = '0'; }, { passive: true });
  el.addEventListener('pointerdown', (e) => {
    if (isReducedMotion() || e.button !== 0) return;
    if (e.target.closest('.seg-live') || e.target.closest('input, textarea')) return;
    const r = el.getBoundingClientRect();
    if (r.width < 6 || r.height < 6) return;
    const x = e.clientX - r.left, y = e.clientY - r.top;
    const d = Math.round(Math.hypot(Math.max(x, r.width - x), Math.max(y, r.height - y)) * 2.1);
    const rr = document.createElement('span');
    rr.className = 'md-ripple';
    rr.style.setProperty('--rr', `${d}px`);
    rr.style.left = `${x}px`;
    rr.style.top = `${y}px`;
    wrap.appendChild(rr);
    while (wrap.querySelectorAll('.md-ripple').length > 4) wrap.querySelector('.md-ripple')?.remove();
    const clean = () => rr.remove();
    rr.addEventListener('animationend', clean, { once: true });
    setTimeout(clean, 750);
  }, { passive: true });
}

export function initMiaodaDna() {
  if (M.miaodaDna) return M.miaodaDna;
  if (!window.TravelLens) throw new Error('travel-lens.bundle.js 没加载上，水滴透镜缺引擎');

  const de = document.documentElement;
  const body = document.body;
  body.classList.add('kora-shell');

  const state = {
    glass: readSaved(GLASS_KEY, GLASS_MODES, (window.__HB_UIPREFS_CACHE__?.glass) || 'clear'),
    sky: readSaved(SKY_KEY, ['aurora', 'pure'], (window.__HB_UIPREFS_CACHE__?.sky) || 'aurora'),
  };
  const segs = [];
  window.__allSegRegistry = segs;

  function syncTheme() {
    const t = de.dataset.theme === 'dark' ? 'dark' : 'light';
    body.dataset.theme = t;
  }
  function applyGlass(mode, savePref = true) {
    if (!GLASS_MODES.includes(mode)) return state.glass;
    state.glass = mode;
    try { localStorage.setItem(GLASS_KEY, mode); } catch {}
    if (savePref) { try { window.__HB_UIPREFS__?.set('glass', mode); } catch {} }
    de.dataset.mdGlass = mode;
    body.dataset.glass = mode;
    body.querySelectorAll('#mdGlassSeg > button[data-md-glass]').forEach((b) => {
      const on = b.dataset.mdGlass === mode;
      b.classList.toggle('on', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    segs.forEach((s) => { if (s.host.id === 'mdGlassSeg') s.scheduleSync(false); });
    return state.glass;
  }
  function applySky(sky, savePref = true) {
    if (sky !== 'aurora' && sky !== 'pure') return state.sky;
    state.sky = sky;
    try { localStorage.setItem(SKY_KEY, sky); } catch {}
    if (savePref) { try { window.__HB_UIPREFS__?.set('sky', sky); } catch {} }
    de.dataset.mdSky = sky;
    const btn = document.getElementById('btnMdSky');
    if (btn) {
      btn.textContent = sky === 'aurora' ? '极光底' : '纯净底';
      btn.classList.toggle('on', sky === 'aurora');
    }
    return state.sky;
  }

  // 顶栏插入玻璃档位分段与底场按钮（放在右侧操作组开头，把中间位置留给撤销重做与整理画布）
  const rightBox = document.querySelector('.hb-topbar-right');
  const anchorRight = document.getElementById('btnAssetsPanel') || null;
  let glassSegEl = document.getElementById('mdGlassSeg');
  if (!glassSegEl) {
    glassSegEl = document.createElement('div');
    glassSegEl.id = 'mdGlassSeg';
    glassSegEl.className = 'seg seg-mini';
    glassSegEl.setAttribute('role', 'group');
    glassSegEl.setAttribute('aria-label', '玻璃手感');
    glassSegEl.title = '玻璃手感：滑过试看水滴折射，点一下切换';
    glassSegEl.innerHTML = GLASS_MODES.map((m) => {
      const label = m === 'clear' ? '极清' : (m === 'prism' ? '棱镜' : '柔雾');
      return `<button type="button" data-md-glass="${m}" role="tab">${label}</button>`;
    }).join('');
    glassSegEl.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-md-glass]');
      if (b) applyGlass(b.dataset.mdGlass);
    });
    if (rightBox) rightBox.insertBefore(glassSegEl, anchorRight);
    else body.appendChild(glassSegEl);
  }
  if (!document.getElementById('btnMdSky')) {
    const b = document.createElement('button');
    b.type = 'button';
    b.id = 'btnMdSky';
    b.className = 'hb-soft-btn';
    b.title = '切换画布底场：极光底好看，纯净底方便看片';
    b.addEventListener('click', () => applySky(state.sky === 'aurora' ? 'pure' : 'aurora'));
    if (rightBox) rightBox.insertBefore(b, glassSegEl ? glassSegEl.nextSibling : anchorRight);
    else body.appendChild(b);
  }

  syncTheme();
  applyGlass(state.glass, false);
  applySky(state.sky, false);

  const themeMo = new MutationObserver(syncTheme);
  themeMo.observe(de, { attributes: true, attributeFilter: ['data-theme'] });

  function bindSeg(host, opts) {
    if (!host || host.dataset.mdSegBound === '1') return;
    host.dataset.mdSegBound = '1';
    segs.push(new LiveSeg(host, opts));
  }

  function scanSegments() {
    bindSeg(document.getElementById('mdGlassSeg'), {
      size: 'mini',
      isActive: (b) => b.dataset.mdGlass === state.glass,
    });
    bindSeg(document.getElementById('assetsTabs'), {
      itemSelector: 'button',
      isActive: (b) => b.classList.contains('active') || b.getAttribute('aria-selected') === 'true',
    });
    document.querySelectorAll('.hb-dur-quick').forEach((el) => {
      bindSeg(el, { size: 'mini', isActive: (b) => b.classList.contains('on') });
    });
    document.querySelectorAll('.hb-jm-ap-kind-seg').forEach((el) => {
      bindSeg(el, { size: 'mini', isActive: (b) => b.classList.contains('on') });
    });
  }

  function scanFx() {
    document.querySelectorAll(FX_SEL).forEach((el) => attachFx(el));
  }

  scanSegments();
  scanFx();
  requestAnimationFrame(() => { scanSegments(); scanFx(); segs.forEach((s) => s.scheduleSync(true)); });
  if (document.fonts?.ready) document.fonts.ready.then(() => segs.forEach((s) => s.scheduleSync(true))).catch(() => {});

  // 静态 position 的元素补 relative 让光池包裹层对齐（只处理小按钮，绝不动面板定位）
  const styleTag = document.createElement('style');
  styleTag.textContent = '.md-fx-static { position: relative !important; }';
  document.head.appendChild(styleTag);

  let timer = 0;
  const mo = new MutationObserver(() => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = 0;
      for (let i = segs.length - 1; i >= 0; i--) if (segs[i].disposed) segs.splice(i, 1);
      scanSegments();
      scanFx();
    }, 80);
  });
  mo.observe(body, { childList: true, subtree: true });

  const api = {
    setMode: (m, save) => applyGlass(m, save !== false),
    getMode: () => state.glass,
    setSky: (s, save) => applySky(s, save !== false),
    getSky: () => state.sky,
    refresh: () => { syncTheme(); scanSegments(); scanFx(); segs.forEach((s) => s.scheduleSync(true)); },
    segs,
  };
  M.miaodaDna = api;
  return api;
}
