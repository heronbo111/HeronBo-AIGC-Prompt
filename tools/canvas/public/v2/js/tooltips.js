// 液态玻璃聚焦气泡（移植自映间 MARGIN / bilibili-margin 的 src/content/ui/tooltip.ts，MIT 协议，作者 jiuyang5354）
// 原版行为：21st Tooltip（wensity）——悬停 400ms 出现、离开后 450ms 内移到相邻控件秒切（Provider warm 窗口）、键盘 :focus-visible 聚焦即出、
// 可选 kbd 快捷键小键帽、自动接管原生 title 避免双提示。这里补上画布本地规则：竖轨右侧出泡、底栏上方出泡、菜单内不叠泡、拖拽画布不弹泡。
import { M } from './core.js';

const SHOW_DELAY = 400;
const WARM_WINDOW = 450;
const GAP = 8;
const EDGE_PAD = 8;

// 已核对真实快捷键绑定的按钮（main.js 键盘监听一致），不在清单里的绝不瞎编键帽
const KBD_RULES = [
  ['#btnUndo', 'Ctrl Z'],
  ['#btnRedo', 'Ctrl Shift Z'],
  ['#railSelect', 'V'],
  ['#railHand', 'H'],
  ['#nodeToolbar [data-action="delete"]', 'Delete'],
];

const SKIP_ANCESTOR_SEL = [
  '.hb-pop-card', '.hb-menu', '.hb-dd', '#ctxMenu', '#addMenu', '#mentionMenu',
  '#composerPopover', '.hb-jm-pop', '.hb-modal-backdrop [role="menu"]',
].join(',');

const HOVER_SEL = '[data-tip], button[aria-label], [role="button"][aria-label]';
const SKIP_TARGET_SEL = '[aria-expanded="true"], [data-selected], .hb-menu-item, .hb-dd-item, [role="menuitem"], [role="menuitemradio"], [role="option"]';

function isShortcutCombo(s) {
  const t = String(s || '').trim();
  if (!t) return false;
  return /^(?:(?:Ctrl|Shift|Alt|Cmd|Meta)\s*\+\s*)+(?:[A-Za-z0-9]|F\d{1,2}|Delete|Backspace|Enter|Esc|Escape|Space)$/.test(t)
    || /^[A-Za-z]$/.test(t);
}

function comboToKbd(s) {
  return String(s).split('+').map((x) => x.trim()).filter(Boolean)
    .map((k) => (k === 'Esc' ? 'Esc' : k)).join(' ');
}

export function initTooltips() {
  if (M.tooltips) return M.tooltips;

  let tip = document.getElementById('hbGlassTip');
  if (!tip) {
    tip = document.createElement('div');
    tip.id = 'hbGlassTip';
    tip.className = 'hb-tt';
    tip.setAttribute('role', 'tooltip');
    tip.setAttribute('aria-hidden', 'true');
    document.body.appendChild(tip);
  }
  M.miaodaDna?.refresh?.();

  const ac = new AbortController();
  const { signal } = ac;
  let timer = 0;
  let closedAt = 0;
  let cur = null;
  let pointerDown = false;
  let adoptedCount = 0;

  // 最近 60 条内部轨迹，排查悬停/聚焦问题时用 M.tooltips.trace() 读取，不显示在界面上
  const traceBuf = [];
  const trace = (op, info) => {
    traceBuf.push({ t: Math.round(performance.now()), op, ...(info || {}) });
    if (traceBuf.length > 60) traceBuf.shift();
  };

  function writeTip(el, raw, fromTitle) {
    let text = String(raw || '').trim();
    let parsedKbd = '';
    const m = text.match(/^(.*?)\s*[（(]([^（）()]{1,32})[）)]\s*$/);
    if (m && m[1].trim() && isShortcutCombo(m[2])) {
      text = m[1].trim();
      parsedKbd = comboToKbd(m[2]);
    }
    if (text) {
      el.setAttribute('data-tip', text);
      if (fromTitle) el.dataset.tipOwned = '1';
    } else if (el.dataset.tipOwned === '1' || fromTitle) {
      el.removeAttribute('data-tip');
      delete el.dataset.tipOwned;
    }
    if (parsedKbd) {
      if (!el.hasAttribute('data-kbd') || el.dataset.kbdOwned === '1') {
        el.setAttribute('data-kbd', parsedKbd);
        el.dataset.kbdOwned = '1';
      }
    } else if (el.dataset.kbdOwned === '1') {
      el.removeAttribute('data-kbd');
      delete el.dataset.kbdOwned;
    }
  }

  function adopt(el) {
    if (!el || el.nodeType !== 1 || el instanceof SVGElement) return;
    if (el.id === 'hbGlassTip' || el.closest?.('#hbGlassTip')) return;
    if (!el.hasAttribute('title')) return;
    const t = el.getAttribute('title');
    el.removeAttribute('title');
    writeTip(el, t, true);
    adoptedCount++;
  }

  document.querySelectorAll('[title]').forEach(adopt);

  const mo = new MutationObserver((ms) => {
    for (const m of ms) {
      if (m.type === 'attributes') {
        adopt(m.target);
      } else {
        m.addedNodes.forEach((n) => {
          if (!n || n.nodeType !== 1 || n.id === 'hbGlassTip') return;
          if (n.hasAttribute && n.hasAttribute('title')) adopt(n);
          if (n.querySelectorAll) n.querySelectorAll('[title]').forEach(adopt);
        });
      }
    }
  });
  mo.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['title'] });

  function tipTextOf(el) {
    if (el.dataset.tip) return String(el.dataset.tip).replace(/\s+/g, ' ').trim();
    const aria = String(el.getAttribute('aria-label') || '').trim();
    const ownText = String(el.innerText || '').replace(/\s+/g, ' ').trim();
    if (aria && !ownText && el.matches('button, [role="button"]')) return aria;
    return '';
  }

  function kbdTokens(el) {
    let raw = el.dataset.kbd || '';
    if (!raw) {
      for (const [sel, k] of KBD_RULES) {
        try { if (el.matches(sel)) { raw = k; break; } } catch {}
      }
    }
    return raw ? raw.split(/\s+/).filter(Boolean) : [];
  }

  function payload(el) {
    const bad = (reason) => { trace('skip', { reason }); return null; };
    if (!el || !el.isConnected) return bad('disconnected');
    if (el.id === 'hbGlassTip' || el.closest?.('#hbGlassTip')) return bad('self');
    if (el.closest(SKIP_ANCESTOR_SEL)) return bad('inMenu');
    if (el.matches(SKIP_TARGET_SEL)) return bad('menuOrExpanded');
    const text = tipTextOf(el);
    if (!text) return bad('emptyText');
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') return bad('notVisible');
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return bad('zeroSize');
    const kbd = kbdTokens(el);
    const ownText = String(el.innerText || '').replace(/\s+/g, ' ').trim();
    // 按钮自己已经把这句话明明白白写在脸上了就不再重复弹一遍；收折成纯图标（innerText 为空）时恢复弹出
    if (ownText && ownText === text && !kbd.length) return bad('sameLabel');
    return { text, kbd };
  }

  function hide() {
    trace('hide', { open: tip.hasAttribute('data-open'), timer: Boolean(timer) });
    clearTimeout(timer);
    timer = 0;
    if (tip.hasAttribute('data-open')) closedAt = performance.now();
    tip.removeAttribute('data-open');
    tip.removeAttribute('data-instant');
    tip.removeAttribute('data-flip');
    tip.setAttribute('aria-hidden', 'true');
    cur = null;
  }

  function show(el, instant = false) {
    const p = payload(el);
    if (!p) { hide(); return false; }
    const { text, kbd } = p;

    const wrap = document.createDocumentFragment();
    const span = document.createElement('span');
    span.className = 'hb-tt-text';
    span.textContent = text;
    wrap.appendChild(span);
    if (kbd.length) {
      const kw = document.createElement('span');
      kw.className = 'hb-tt-kbd';
      for (const k of kbd) {
        const ke = document.createElement('kbd');
        ke.textContent = k;
        kw.appendChild(ke);
      }
      wrap.appendChild(kw);
    }
    tip.replaceChildren(wrap);
    if (text.length > 32) tip.setAttribute('data-wrap', '');
    else tip.removeAttribute('data-wrap');

    // 先量未缩放的布局宽高（offsetWidth/Height 不受 scale 动画影响）
    tip.style.left = '0px';
    tip.style.top = '0px';
    tip.removeAttribute('data-side');
    const r = el.getBoundingClientRect();
    const tw = tip.offsetWidth || 80;
    const th = tip.offsetHeight || 30;
    const vw = window.innerWidth, vh = window.innerHeight;

    let side = 'bottom';
    if (el.closest('#leftRail')) {
      side = (r.right + GAP + tw + EDGE_PAD <= vw) ? 'right' : 'left';
    } else if (r.top > vh * 0.70) {
      // 底部生成坞 / 缩放坞 / 助手底栏：默认往上方冒，跟即梦一致，不挡底栏下沿
      const topCandidate = r.top - GAP - th;
      side = topCandidate >= EDGE_PAD ? 'top' : 'bottom';
    } else {
      const belowTop = r.bottom + GAP;
      const aboveTop = r.top - GAP - th;
      side = (belowTop + th > vh - EDGE_PAD && aboveTop >= EDGE_PAD) ? 'top' : 'bottom';
    }

    let left = 0, top = 0, ox = 50, oy = 0;
    const topbarBottom = document.querySelector('.hb-topbar')?.getBoundingClientRect().bottom || 0;
    if (side === 'left' || side === 'right') {
      left = side === 'right' ? r.right + GAP : r.left - GAP - tw;
      left = Math.max(EDGE_PAD, Math.min(vw - tw - EDGE_PAD, left));
      top = r.top + r.height / 2 - th / 2;
      top = Math.max(topbarBottom + 6, Math.min(vh - th - EDGE_PAD, top));
      ox = r.left + r.width / 2 - left;
      oy = r.top + r.height / 2 - top;
    } else {
      top = side === 'bottom' ? r.bottom + GAP : r.top - GAP - th;
      // 非顶栏元素向上翻时别钻进顶栏底下
      const minTop = el.closest('#topbar') ? EDGE_PAD : Math.max(EDGE_PAD, topbarBottom + 6);
      if (top < minTop && side === 'top' && r.bottom + GAP + th <= vh - EDGE_PAD) {
        side = 'bottom';
        top = r.bottom + GAP;
      }
      top = Math.max(minTop, Math.min(vh - th - EDGE_PAD, top));
      left = r.left + r.width / 2 - tw / 2;
      left = Math.max(EDGE_PAD, Math.min(Math.max(EDGE_PAD, vw - tw - EDGE_PAD), left));
      ox = r.left + r.width / 2 - left;
      oy = side === 'bottom' ? 0 : th;
    }

    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(top)}px`;
    tip.style.setProperty('--ox', `${ox.toFixed(1)}px`);
    tip.style.setProperty('--oy', `${oy.toFixed(1)}px`);
    tip.dataset.side = side;
    tip.toggleAttribute('data-flip', side === 'top');
    tip.toggleAttribute('data-instant', Boolean(instant));
    tip.setAttribute('aria-hidden', 'false');
    tip.setAttribute('data-open', '');
    cur = el;
    trace('show', { text, side, instant: Boolean(instant) });
    return true;
  }

  function onPointerOver(e) {
    trace('over', { pd: pointerDown, btns: e.buttons, pt: e.pointerType });
    if (e.pointerType === 'touch' || pointerDown || e.buttons) {
      if (pointerDown || e.buttons) hide();
      return;
    }
    const el = e.target?.closest?.(HOVER_SEL);
    if (el === cur) return;
    if (!el || !document.contains(el)) { hide(); return; }
    clearTimeout(timer);
    timer = 0;
    const warm = tip.hasAttribute('data-open') || performance.now() - closedAt < WARM_WINDOW;
    cur = el;
    trace('intent', { warm, tip: el.dataset.tip || el.getAttribute('aria-label') || '' });
    if (warm) {
      // 暖窗口内换按钮：只换内容与位置，不重走 400ms 等待
      if (!show(el, true)) cur = null;
    } else {
      tip.removeAttribute('data-open');
      timer = window.setTimeout(() => {
        timer = 0;
        trace('timerFire', { pd: pointerDown, curMatch: cur === el });
        if (!pointerDown && cur === el && el.isConnected) show(el, false);
      }, SHOW_DELAY);
    }
  }

  document.addEventListener('pointerover', onPointerOver, { passive: true, signal });
  document.documentElement.addEventListener('pointerleave', () => hide(), { passive: true, signal });
  document.addEventListener('pointerout', (e) => { if (!e.relatedTarget) hide(); }, { passive: true, signal });
  document.addEventListener('pointermove', (e) => { if (e.buttons !== 0) hide(); }, { passive: true, signal });
  document.addEventListener('pointerdown', () => { pointerDown = true; hide(); }, { capture: true, passive: true, signal });
  window.addEventListener('pointerup', () => { pointerDown = false; }, { capture: true, passive: true, signal });
  window.addEventListener('pointercancel', () => { pointerDown = false; hide(); }, { capture: true, passive: true, signal });

  document.addEventListener('focusin', (e) => {
    const el = e.target?.closest?.(HOVER_SEL);
    if (el && !pointerDown && el.matches(':focus-visible')) {
      cur = el;
      show(el, false);
    }
  }, { signal });
  document.addEventListener('focusout', () => hide(), { signal });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') hide(); }, { signal });
  window.addEventListener('scroll', () => hide(), { capture: true, passive: true, signal });
  window.addEventListener('blur', () => hide(), { signal });
  document.addEventListener('visibilitychange', () => { if (document.hidden) hide(); }, { signal });

  const api = {
    show: (target, instant = true) => {
      const el = typeof target === 'string' ? document.querySelector(target) : target;
      if (!el) return false;
      return show(el, instant);
    },
    hide,
    state: () => {
      const cs = getComputedStyle(tip);
      const r = tip.getBoundingClientRect();
      return {
        open: tip.hasAttribute('data-open'),
        instant: tip.hasAttribute('data-instant'),
        text: tip.querySelector('.hb-tt-text')?.textContent || '',
        kbd: Array.from(tip.querySelectorAll('kbd')).map((k) => k.textContent),
        side: tip.dataset.side || '',
        hasUrlFilter: cs.backdropFilter.includes('url('),
        backdropFilter: cs.backdropFilter,
        bg: cs.backgroundColor,
        color: cs.color,
        opacity: cs.opacity,
        transformOrigin: cs.transformOrigin,
        rect: { left: r.left, top: r.top, width: r.width, height: r.height },
      };
    },
    trace: () => traceBuf.slice(),
    clearTrace: () => { traceBuf.length = 0; },
    adoptedCount: () => adoptedCount,
    dispose: () => { hide(); ac.abort(); mo.disconnect(); tip.remove(); delete M.tooltips; },
  };
  M.tooltips = api;
  return api;
}
