/* 节点工具弹窗、消除涂抹蒙版、扩图几何、分镜模板与主体库（只产 DOM，样式归 layout.css） */
import {
  S, M, bus, EV, api, toast, plainText, esc, icon, clamp,
  openModal, closeModal, closeAllModals, mediaUrl, coverUrl, modelById,
  getActiveAsset, nodeAssets, activeIndex,
} from './core.js';
import * as actions from './actions.js';

/* ── 工具清单与基础说明（大类严格 8 个，快速改图只是改图里的一个 Tab） ── */

export const TOOL_IDS = Object.freeze([
  'upscale_image', 'cutout', 'outpaint', 'erase', 'layer_split', 'edit_image', 'video_upscale', 'video_desub',
]);

export const TOOL_META = Object.freeze({
  upscale_image: {
    label: '图片变清晰', kind: 'image', modalClass: 'hb-tl-upscale', width: 520,
    summary: '把图片变清晰，放在右侧新卡片里，原图不动。',
    sub: '不用填参数，提交后先看确认卡，确认后才会开始处理',
  },
  cutout: {
    label: '抠图', kind: 'image', modalClass: 'hb-tl-cutout', width: 520,
    summary: '去掉图片背景留下主体，放在右侧新卡片里，原图不动。',
    sub: '自动把主体抠出来，结果放在右侧新卡片',
  },
  outpaint: {
    label: '扩图', kind: 'image', modalClass: 'hb-tl-outpaint', width: 720,
    summary: '往外多画一圈，主体大小不变。',
    sub: '填上下左右要往外扩的像素，原图不动，扩出的画面接在外围',
  },
  erase: {
    label: '消除', kind: 'image', modalClass: 'hb-tl-erase', width: 720,
    summary: '涂掉想去掉的东西，生成时会自动补好背景，原图不动。',
    sub: '在图上把不要的东西涂红，涂好后点提交再看确认卡',
  },
  layer_split: {
    label: '拆图层', kind: 'image', modalClass: 'hb-tl-split-layer', width: 520,
    summary: '把图片拆成多个图层，全部放进右侧结果卡的版本列表里，原图不动。',
    sub: '拆出的各个图层会一起放进结果卡的版本列表，方便翻看',
  },
  edit_image: {
    label: '改图', kind: 'image', modalClass: 'hb-tl-edit', width: 640,
    summary: '按你写的指令修改这张图片，放在右侧新卡片里，原图不动。',
    sub: '选一个改图方式，写清楚想怎么改，提交后再看一次确认卡',
  },
  video_upscale: {
    label: '视频变清晰', kind: 'video', modalClass: 'hb-tl-vup', width: 480,
    summary: '把视频提升到所选清晰度，放在右侧新卡片里，原视频不动。',
    sub: '选 1080P 或 4K，确认后再开始处理',
  },
  video_desub: {
    label: '视频去字幕', kind: 'video', modalClass: 'hb-tl-desub', width: 520,
    summary: '自动去掉画面里的硬字幕文字，放在右侧新卡片里，原视频不动。',
    sub: '自动识别并去掉画面里的字幕，原视频保持不动',
  },
});

const EDIT_TIERS = Object.freeze([
  { tool: 'edit_image', label: '精细改图', tip: '改动大、要保细节时选它' },
  { tool: 'fast_edit', label: '快速改图', tip: '小改动、想先看个大概时选它' },
]);

const EDIT_QUICK = Object.freeze([
  { label: '换个背景', text: '把背景换成明亮整洁的书房，人物和手里的产品保持不变' },
  { label: '提亮肤色', text: '自然提亮人物肤色和面部光线，不要过曝，保持五官不变' },
  { label: '改成漫画风', text: '改成清爽的手绘漫画风格，保留人物站位、服装配色和产品外观' },
  { label: '去掉杂物', text: '去掉背景里杂乱的路人和杂物，补成干净统一的背景' },
]);

const XIAOYAN_LOOK = '晓艳形象严格只用晓艳形象1三视图：奶油立领拉链外套、左胸红字「晓艳英语」、灰条纹内搭，禁止换成旧白衬衫或其他服装，红字不改';
const XIAOYAN_AUDIO = '晓艳口播台词锁晓艳参考音频1音色，不混用其他音色';
const DEMUYAN_LOOK = '德穆艳形象严格以「图片9」参考图为准，保持人物长相、发型和服装一致，不换成其他人';
const DEMUYAN_AUDIO = '德穆艳台词用德穆艳音色，不混用晓艳音色';

const PRODUCT_RULES = Object.freeze({
  cet: {
    key: 'cet', label: '四六级大礼盒', short: '四六级大礼盒',
    rule: '四六级为大礼盒，拍一发十、年终五折、叠券；按大礼盒整体口径讲，不拆开说成单卖',
    sizeCm: '礼盒宽约 32 厘米、高约 23 厘米',
    hold: '双手在胸前托住四六级大礼盒（十指扣住礼盒两侧边缘，礼盒不悬空、不变形、不放大）',
  },
  zsb: {
    key: 'zsb', label: '专升本礼盒', short: '专升本礼盒',
    rule: '专升本礼盒拍一发八，与阅读（封面26讲）、解题（封面27讲）分开单卖；口播按封面数字讲 26 讲、27 讲，不把阅读或解题说成礼盒附带的内容',
    sizeCm: '礼盒宽约 30 厘米、高约 22 厘米',
    hold: '双手托住专升本礼盒（双手扣住盒身两侧，礼盒不悬空、不变形）',
  },
  reading: {
    key: 'reading', label: '阅读单卖（26讲）', short: '专升本阅读（封面26讲）',
    rule: '阅读封面26讲，单独单卖，与礼盒、解题分开单卖；口播按封面数字讲 26 讲',
    sizeCm: '单本教材高约 26 厘米、宽约 18.5 厘米',
    hold: '单手持握一本专升本阅读书（手指托住书底展示封面，封面26讲保持原样不改字，书不悬空、不变大）',
  },
  method: {
    key: 'method', label: '解题单卖（27讲）', short: '专升本解题（封面27讲）',
    rule: '解题封面27讲，单独单卖，与礼盒、阅读分开单卖；口播按封面数字讲 27 讲',
    sizeCm: '单本教材高约 26 厘米、宽约 18.5 厘米',
    hold: '单手持握一本专升本解读书（手指托住书底展示封面，封面27讲保持原样不改字，书不悬空、不变大）',
  },
  kaoyan: {
    key: 'kaoyan', label: '考研三件套', short: '28考研三件套（三本书）',
    rule: '考研为28考研三件套三本书，一共三本书，三本书一起展示或逐本讲清，件数固定说三本',
    sizeCm: '每本高约 26 厘米、宽约 18.5 厘米，共三本',
    hold: '双手抱托 28考研三件套三本书（手指托住书底与书脊，三本书不悬空、不变大）',
  },
});

const PRODUCT_KEYS = Object.freeze(['cet', 'zsb', 'reading', 'method', 'kaoyan']);

const PRODUCT_LINES4 = Object.freeze({
  cet: [
    '四六级还在临时抱佛脚？看看晓艳这套四六级大礼盒，年终五折还能叠券！',
    '一个礼盒拍一发十，备考资料一次给你配齐，不用一本本去凑。',
    '重点难点拆开讲，跟着晓艳的节奏练，复习心里有底。',
    '年终五折再叠券，拍一发十到手，需要的同学趁活动安排上。',
  ],
  zsb: [
    '准备专升本的同学先别乱买资料，这套专升本礼盒今天讲明白。',
    '礼盒本身拍一发八，到手的东西你看得见。',
    '阅读封面 26 讲、解题封面 27 讲是分开单卖的，按封面数字来，和礼盒各算各的。',
    '礼盒拍一发八和阅读、解题单卖是两种买法，按需选，别拍错。',
  ],
  reading: [
    '专升本阅读总丢分的同学，看这本阅读单本。',
    '封面写的是 26 讲，口播就按 26 讲来，一讲一讲带你过方法。',
    '这本阅读是单独单卖，和礼盒、解题分开，不是礼盒里搭的。',
    '想把阅读短板补上的同学，认准封面 26 讲这本单拍。',
  ],
  method: [
    '专升本做题没思路，别急着刷套卷，先看这本解题。',
    '封面数字是 27 讲，口播也按 27 讲说，带你拆解题型套路。',
    '这本解题是单独单卖，和礼盒、阅读分开，不会混在一起。',
    '需要补解题方法的同学，认准封面 27 讲这一本。',
  ],
  kaoyan: [
    '28 考研英语怎么起步？先把 28 考研三件套认清楚。',
    '这一套一共三本书，不多不少就三本，各司其职。',
    '三本书按基础到真题的节奏搭配着用，别漏也别买重复。',
    '认准 28 考研三件套，三本书一次配齐，跟着节奏开始学。',
  ],
});

const PRODUCT_LINES3 = Object.freeze({
  cet: [
    '四六级还在临时抱佛脚？看看晓艳这套四六级大礼盒，年终五折还能叠券！',
    '礼盒拍一发十，备考资料一次配齐，重点难点跟着晓艳的节奏拆开练。',
    '年终五折再叠券，拍一发十到手，需要的同学趁活动安排上。',
  ],
  zsb: [
    '准备专升本的同学先别乱买资料，这套专升本礼盒今天讲明白。',
    '礼盒拍一发八；阅读封面 26 讲、解题封面 27 讲单独单卖，按封面数字讲，别和礼盒弄混。',
    '礼盒拍一发八和阅读、解题单卖是两种买法，按需选，别拍错。',
  ],
  reading: [
    '专升本阅读总丢分的同学，看这本阅读单本。',
    '封面是 26 讲就按 26 讲来讲，这本阅读单独单卖，和礼盒、解题分开。',
    '想把阅读短板补上的同学，认准封面 26 讲这本单拍。',
  ],
  method: [
    '专升本做题没思路，别急着刷套卷，先看这本解题。',
    '封面是 27 讲就按 27 讲说，这本解题单独单卖，和礼盒、阅读分开。',
    '需要补解题方法的同学，认准封面 27 讲这一本。',
  ],
  kaoyan: [
    '28 考研英语怎么起步？先把 28 考研三件套认清楚。',
    '这一套一共三本书，三本书搭配着用，不多不少就三本。',
    '认准 28 考研三件套，三本书一次配齐，跟着节奏开始学。',
  ],
});

/* ── 小工具函数 ── */

function makeEl(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined && text !== null) el.textContent = String(text);
  return el;
}

function makeBtn(label, cls, act, attrs = {}) {
  const b = makeEl('button', cls, label);
  b.type = 'button';
  if (act) b.dataset.act = act;
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null) continue;
    if (k.startsWith('data-')) b.setAttribute(k, String(v));
    else b.dataset[k] = String(v);
  }
  return b;
}

function stylePrimaryButton(btn) {
  if (!btn || btn.dataset.primaryStyled === '1') return;
  btn.dataset.primaryStyled = '1';
  btn.style.background = 'var(--hb-btn-bg)';
  btn.style.color = 'var(--hb-btn-ink)';
  btn.style.borderColor = 'transparent';
  btn.addEventListener('pointerenter', () => {
    if (!btn.disabled) btn.style.background = 'var(--hb-btn-bg-hover)';
  });
  btn.addEventListener('pointerleave', () => {
    btn.style.background = 'var(--hb-btn-bg)';
  });
}

function actionCall(name, ...args) {
  const fn = (M.actions && typeof M.actions[name] === 'function') ? M.actions[name] : actions[name];
  if (typeof fn !== 'function') return undefined;
  return fn(...args);
}

function runToolAction(payload) {
  return Promise.resolve(actionCall('runNodeTool', payload)).catch((err) => {
    safeToast(err?.message || '工具没能开始处理，稍后再点一次', 'bad');
    return null;
  });
}

function safeToast(msg, type = 'info', duration) {
  toast(plainText(String(msg || '')), type, duration);
}

function resolveNode(target) {
  if (target && typeof target === 'object' && target.id) {
    const found = (S.doc?.nodes || []).find((n) => n && n.id === target.id);
    return found || target;
  }
  const id = String(target || '').trim();
  if (id) return (S.doc?.nodes || []).find((n) => n && n.id === id) || null;
  const sel = Array.from(S.sel || []);
  if (sel.length) return (S.doc?.nodes || []).find((n) => n && n.id === sel[0]) || null;
  return null;
}

function collectKnownAssets() {
  const map = new Map();
  const push = (a) => {
    if (!a || !a.id) return;
    const id = String(a.id);
    if (!map.has(id) || (typeof a === 'object' && Object.keys(a).length > 1)) map.set(id, a);
  };
  (S.allAssets || []).forEach(push);
  for (const n of (S.doc?.nodes || [])) {
    for (const a of nodeAssets(n)) push(a);
  }
  return map;
}

function assetObjectById(id, knownMap) {
  const sid = String(id || '').trim();
  if (!sid) return null;
  const map = knownMap || collectKnownAssets();
  return map.get(sid) || { id: sid, kind: 'image' };
}

function resolveSourceAsset(node, assetId) {
  if (!node) return null;
  const arr = nodeAssets(node);
  const want = String(assetId || '').trim();
  if (want) {
    const inNode = arr.find((a) => String(a.id) === want);
    if (inNode) return inNode;
    const known = collectKnownAssets().get(want);
    if (known) return known;
  }
  return getActiveAsset(node);
}

function checkToolSource(tool, asset) {
  const meta = TOOL_META[tool];
  if (!meta) return { ok: false, error: '这个工具暂时不能用，换一个工具再试' };
  if (!asset) return { ok: false, error: '这张卡还没有素材，先放一张图片或一段视频再用这个工具' };
  const kind = asset.kind === 'video' ? 'video' : (asset.kind === 'audio' ? 'audio' : 'image');
  if (meta.kind === 'video' && kind !== 'video') {
    return { ok: false, error: `「${meta.label}」只能处理视频，当前选中的是${kind === 'image' ? '图片' : '音频'}，先切到视频版本再用` };
  }
  if (meta.kind === 'image' && kind !== 'image') {
    return { ok: false, error: `「${meta.label}」只能处理图片，当前选中的是${kind === 'video' ? '视频' : '音频'}，先切到图片版本再用` };
  }
  return { ok: true };
}

function canvasToBlob(canvas, type = 'image/png') {
  return new Promise((resolve, reject) => {
    try {
      if (typeof canvas.toBlob === 'function') {
        canvas.toBlob((b) => {
          if (b && b.size > 0) resolve(b);
          else reject(new Error('图片导出是空的，重新涂一次再试'));
        }, type);
        return;
      }
      const url = canvas.toDataURL(type);
      fetch(url).then((r) => r.blob()).then((b) => {
        if (b && b.size > 0) resolve(b);
        else reject(new Error('图片导出失败，重新涂一次再试'));
      }).catch(reject);
    } catch (err) {
      reject(err);
    }
  });
}

/* ── 纯几何计算（可单测，不碰 DOM 样式） ── */

export function computeContainRect(boxW, boxH, srcW, srcH) {
  const bw = Number(boxW) || 0;
  const bh = Number(boxH) || 0;
  const sw = Number(srcW) || 0;
  const sh = Number(srcH) || 0;
  if (bw <= 0 || bh <= 0 || sw <= 0 || sh <= 0) return { x: 0, y: 0, w: 0, h: 0, scale: 0 };
  const scale = Math.min(bw / sw, bh / sh);
  const w = sw * scale;
  const h = sh * scale;
  return { x: (bw - w) / 2, y: (bh - h) / 2, w, h, scale };
}

export function imagePointFromClient(clientX, clientY, rect, srcW, srcH) {
  const r = rect || {};
  const rw = Number(r.width) || 0;
  const rh = Number(r.height) || 0;
  if (rw <= 0 || rh <= 0 || !(srcW > 0) || !(srcH > 0)) return null;
  const fit = computeContainRect(rw, rh, srcW, srcH);
  const lx = Number(clientX) - (Number(r.left) || 0);
  const ly = Number(clientY) - (Number(r.top) || 0);
  const rawX = (lx - fit.x) / fit.scale;
  const rawY = (ly - fit.y) / fit.scale;
  const x = clamp(rawX, 0, srcW);
  const y = clamp(rawY, 0, srcH);
  return {
    x, y,
    nx: clamp(x / srcW, 0, 1),
    ny: clamp(y / srcH, 0, 1),
    inside: rawX >= 0 && rawX <= srcW && rawY >= 0 && rawY <= srcH,
  };
}

function rawExpandField(obj, keys) {
  for (const k of keys) {
    if (obj && obj[k] !== undefined && obj[k] !== null) return obj[k];
  }
  return 0;
}

export function computeOutpaint(srcW, srcH, expand = {}) {
  const w0 = Math.round(Number(srcW) || 0);
  const h0 = Math.round(Number(srcH) || 0);
  const raw = {
    top: rawExpandField(expand, ['top', 'expand_top']),
    right: rawExpandField(expand, ['right', 'expand_right']),
    bottom: rawExpandField(expand, ['bottom', 'expand_bottom']),
    left: rawExpandField(expand, ['left', 'expand_left']),
  };
  const out = { ok: false, error: '', expand_top: 0, expand_right: 0, expand_bottom: 0, expand_left: 0, target_width: w0, target_height: h0 };
  if (w0 <= 0 || h0 <= 0) {
    out.error = '没读到这张图的尺寸，重新上传这张图再扩图';
    return out;
  }
  const vals = {};
  for (const k of ['top', 'right', 'bottom', 'left']) {
    const v = raw[k];
    if (typeof v === 'string' && v.trim() === '') {
      out.error = '上下左右扩出的像素都要填数字，不扩的那一项填 0';
      return out;
    }
    const n = Number(v);
    if (!Number.isFinite(n) || !Number.isInteger(n)) {
      out.error = '上下左右扩出的像素要填整数，不能填小数或文字';
      return out;
    }
    if (n < 0) {
      out.error = '扩出的像素不能是负数，四个方向都填不小于 0 的数';
      return out;
    }
    vals[k] = n;
  }
  out.expand_top = vals.top;
  out.expand_right = vals.right;
  out.expand_bottom = vals.bottom;
  out.expand_left = vals.left;
  out.target_width = w0 + vals.left + vals.right;
  out.target_height = h0 + vals.top + vals.bottom;
  if (vals.top + vals.right + vals.bottom + vals.left <= 0) {
    out.error = '四个方向扩出的像素都是 0，至少一个方向填大于 0 的数';
    return out;
  }
  if (Math.max(vals.top, vals.right, vals.bottom, vals.left) > 8192
    || out.target_width > 16384 || out.target_height > 16384
    || out.target_width * out.target_height > 64 * 1024 * 1024) {
    out.error = '这次扩完的画面超出上限：单方向最多扩 8192 像素，新图单边最长 16384 像素，可以分两次扩';
    return out;
  }
  out.ok = true;
  return out;
}

function nonNegInt(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

export function outpaintForPreset(srcW, srcH, preset, current = {}) {
  const w0 = Math.max(1, Math.round(Number(srcW) || 1));
  const h0 = Math.max(1, Math.round(Number(srcH) || 1));
  const cur = {
    top: nonNegInt(current.top ?? current.expand_top),
    right: nonNegInt(current.right ?? current.expand_right),
    bottom: nonNegInt(current.bottom ?? current.expand_bottom),
    left: nonNegInt(current.left ?? current.expand_left),
  };
  const key = String(preset || '1:1');
  if (key === 'custom') return cur;
  if (key === 'lr25') {
    const dx = Math.max(8, Math.round(w0 * 0.25));
    return { ...cur, left: dx, right: dx };
  }
  if (key === 'tb20') {
    const dy = Math.max(8, Math.round(h0 * 0.2));
    return { ...cur, top: dy, bottom: dy };
  }
  if (key === 'all20') {
    return {
      top: Math.max(8, Math.round(h0 * 0.2)),
      bottom: Math.max(8, Math.round(h0 * 0.2)),
      left: Math.max(8, Math.round(w0 * 0.2)),
      right: Math.max(8, Math.round(w0 * 0.2)),
    };
  }
  const dirStepX = Math.max(8, Math.round(w0 * 0.1));
  const dirStepY = Math.max(8, Math.round(h0 * 0.1));
  if (key === 'left') return { ...cur, left: cur.left + dirStepX };
  if (key === 'right') return { ...cur, right: cur.right + dirStepX };
  if (key === 'top') return { ...cur, top: cur.top + dirStepY };
  if (key === 'bottom') return { ...cur, bottom: cur.bottom + dirStepY };
  if (key === 'all') return { top: cur.top + dirStepY, bottom: cur.bottom + dirStepY, left: cur.left + dirStepX, right: cur.right + dirStepX };

  const ratioKey = key === 'to9x16' ? '9:16' : (key === 'to16x9' ? '16:9' : key);
  const m = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(ratioKey);
  if (!m) return cur;
  const rw = Number(m[1]);
  const rh = Number(m[2]);
  let targetW = Math.max(w0, Math.round(h0 * rw / rh));
  let targetH = Math.max(h0, Math.round(targetW * rh / rw));
  targetW = Math.max(w0, Math.round(targetH * rw / rh));
  const dw = targetW - w0;
  const dh = targetH - h0;
  if (dw === 0 && dh === 0) {
    return {
      top: Math.max(8, Math.round(h0 * 0.2)),
      bottom: Math.max(8, Math.round(h0 * 0.2)),
      left: Math.max(8, Math.round(w0 * 0.2)),
      right: Math.max(8, Math.round(w0 * 0.2)),
    };
  }
  return {
    top: Math.floor(dh / 2),
    bottom: dh - Math.floor(dh / 2),
    left: Math.floor(dw / 2),
    right: dw - Math.floor(dw / 2),
  };
}

export function outpaintLayout(srcW, srcH, expand, boxW, boxH) {
  const sw = Math.max(1, Number(srcW) || 1);
  const sh = Math.max(1, Number(srcH) || 1);
  const left = nonNegInt(expand?.left ?? expand?.expand_left);
  const right = nonNegInt(expand?.right ?? expand?.expand_right);
  const top = nonNegInt(expand?.top ?? expand?.expand_top);
  const bottom = nonNegInt(expand?.bottom ?? expand?.expand_bottom);
  const targetWidth = sw + left + right;
  const targetHeight = sh + top + bottom;
  const bw = Math.max(40, Number(boxW) || 360);
  const bh = Math.max(40, Number(boxH) || 260);
  const pad = Math.max(10, Math.min(bw, bh) * 0.06);
  const scale = Math.min((bw - pad * 2) / targetWidth, (bh - pad * 2) / targetHeight);
  const ew = targetWidth * scale;
  const eh = targetHeight * scale;
  const ex = (bw - ew) / 2;
  const ey = (bh - eh) / 2;
  return {
    scale,
    targetWidth,
    targetHeight,
    expandBox: { left: ex, top: ey, width: ew, height: eh },
    origBox: {
      left: ex + left * scale,
      top: ey + top * scale,
      width: sw * scale,
      height: sh * scale,
    },
  };
}

/* ── 弹窗外壳统一处理 ── */

function closeOpenTlModals() {
  const cards = Array.from(document.querySelectorAll('.hb-tl-modal'));
  for (const c of cards) {
    const backdrop = c.closest('.hb-modal-backdrop');
    const id = c.modalId || backdrop?.dataset.modalId;
    if (id) closeModal(id);
    else if (c.closeModal) c.closeModal();
  }
}

function footerMarkup({ ghost = '先不用', primary = '提交', primaryAct = 'submit', extraHtml = '' } = {}) {
  return `<button type="button" class="hb-tl-btn-ghost hb-soft-btn" data-act="cancel">${esc(ghost)}</button>${extraHtml}<button type="button" class="hb-tl-btn-primary hb-primary-btn" style="background:var(--hb-btn-bg);color:var(--hb-btn-ink);border-color:transparent" data-act="${esc(primaryAct)}">${esc(primary)}</button>`;
}

function decorateShell(card, { note = '原图不动，结果放在右边新卡片里', footClass = '' } = {}) {
  card.querySelector('.hb-modal-head')?.classList.add('hb-tl-head');
  card.querySelector('.hb-modal-title')?.classList.add('hb-tl-title');
  card.querySelector('.hb-modal-subtitle')?.classList.add('hb-tl-sub');
  card.querySelector('.hb-modal-close')?.classList.add('hb-tl-close');
  const foot = card.querySelector('.hb-modal-foot');
  if (foot) {
    foot.classList.add('hb-tl-foot');
    if (footClass) foot.classList.add(footClass);
    if (note && !foot.querySelector('[data-role="foot-note"]')) {
      const span = makeEl('span', 'hb-tl-note', note);
      span.dataset.role = 'foot-note';
      foot.prepend(span);
    }
    foot.querySelectorAll('.hb-primary-btn, .hb-tl-btn-primary').forEach(stylePrimaryButton);
  }
}

function openTlModal(opts) {
  closeOpenTlModals();
  closeLightbox();
  const bodyEl = opts.bodyEl || makeEl('div', 'hb-tl-body');
  const card = openModal({
    id: opts.id || ('hb_tl_' + String(opts.cls || 'modal').replace(/\s+/g, '_')),
    className: `hb-tl-modal ${opts.cls || ''}`.trim(),
    title: plainText(opts.title || ''),
    subtitle: plainText(opts.subtitle || ''),
    width: opts.width || 640,
    footerHtml: opts.footerHtml !== undefined ? opts.footerHtml : footerMarkup({
      ghost: opts.ghostText || '先不用',
      primary: opts.primaryText || '提交',
      primaryAct: opts.primaryAct || 'submit',
      extraHtml: opts.extraFootHtml || '',
    }),
    bodyEl,
    onMount: (c) => {
      decorateShell(c, { note: opts.footNote !== undefined ? opts.footNote : '原图不动，结果放在右边新卡片里', footClass: opts.footClass || '' });
      if (opts.bindCancel !== false) {
        c.querySelectorAll('[data-act="cancel"]').forEach((b) => {
          b.addEventListener('click', () => closeModal(c.modalId));
        });
      }
      if (typeof opts.onMount === 'function') opts.onMount(c);
    },
    onClose: opts.onClose,
  });
  return card;
}

function buildMediaPreview(asset, className = 'hb-tl-img') {
  const box = makeEl('div', 'hb-tl-media');
  if (!asset) {
    box.appendChild(makeEl('div', 'hb-tl-note', '这张卡还没有素材，先放素材再处理'));
    return box;
  }
  if (asset.kind === 'video') {
    const v = makeEl('video', className);
    v.src = mediaUrl(asset);
    v.poster = coverUrl(asset) || '';
    v.controls = true;
    v.muted = true;
    v.playsInline = true;
    v.preload = 'metadata';
    box.appendChild(v);
  } else {
    const img = makeEl('img', className);
    img.alt = '';
    img.draggable = false;
    img.src = mediaUrl(asset);
    box.appendChild(img);
  }
  return box;
}

/* ── 消除弹窗：涂抹、撤销、清空，导出原图尺寸黑白蒙版 PNG ── */

function drawStrokePath(ctx, pts, lineWidth, srcW, srcH) {
  if (!pts.length) return;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.lineWidth = lineWidth;
  if (pts.length === 1) {
    ctx.beginPath();
    ctx.arc(pts[0].nx * srcW, pts[0].ny * srcH, Math.max(0.5, lineWidth / 2), 0, Math.PI * 2);
    ctx.fill();
    return;
  }
  ctx.beginPath();
  ctx.moveTo(pts[0].nx * srcW, pts[0].ny * srcH);
  for (let i = 1; i < pts.length; i += 1) ctx.lineTo(pts[i].nx * srcW, pts[i].ny * srcH);
  ctx.stroke();
}

function drawMaskSegment(ctx, fromPt, toPt, lineWidth, srcW, srcH, color) {
  if (!ctx) return;
  ctx.save();
  ctx.globalCompositeOperation = 'source-over';
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.lineWidth = lineWidth;
  if (!fromPt || (fromPt.nx === toPt.nx && fromPt.ny === toPt.ny)) {
    ctx.beginPath();
    ctx.arc(toPt.nx * srcW, toPt.ny * srcH, Math.max(0.5, lineWidth / 2), 0, Math.PI * 2);
    ctx.fill();
  } else {
    ctx.beginPath();
    ctx.moveTo(fromPt.nx * srcW, fromPt.ny * srcH);
    ctx.lineTo(toPt.nx * srcW, toPt.ny * srcH);
    ctx.stroke();
  }
  ctx.restore();
}

function drawOverlayStroke(ctx, pts, lineWidth, cssW, cssH, color, alpha) {
  if (!pts.length) return;
  ctx.save();
  ctx.globalCompositeOperation = 'source-over';
  ctx.globalAlpha = alpha;
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  drawStrokePath(ctx, pts, lineWidth, cssW, cssH);
  ctx.restore();
}

function openEraseModal(node, opts = {}) {
  const srcAsset = opts.asset || getActiveAsset(node);
  const check = checkToolSource('erase', srcAsset);
  if (!check.ok) { safeToast(check.error, 'bad'); return null; }

  let srcW = Math.round(Number(srcAsset.w) || 0) || 1024;
  let srcH = Math.round(Number(srcAsset.h) || 0) || 1024;
  let imgReady = false;
  let strokes = [];
  let mode = 'paint';
  let brushCss = 32;
  let drawing = false;
  let activeStroke = null;
  let cleaned = false;

  const body = makeEl('div', 'hb-tl-erase-body');
  const split = makeEl('div', 'hb-tl-split');
  const preview = makeEl('div', 'hb-tl-preview');
  const canvas = makeEl('canvas', 'hb-tl-canvas');
  canvas.style.touchAction = 'none';
  preview.appendChild(canvas);

  const side = makeEl('div', 'hb-tl-side');
  const brushField = makeEl('div', 'hb-tl-field');
  const brushHead = makeEl('div', 'hb-tl-label');
  const brushVal = makeEl('span', 'hb-tl-brush-val', `${brushCss}px`);
  brushVal.dataset.role = 'brush-val';
  brushHead.append(makeEl('span', '', '画笔大小'), brushVal);
  const brushSlider = makeEl('input', 'hb-tl-brush hb-tl-slider');
  brushSlider.type = 'range';
  brushSlider.min = '12';
  brushSlider.max = '80';
  brushSlider.step = '1';
  brushSlider.value = String(brushCss);
  brushSlider.dataset.field = 'brushSize';
  brushField.append(brushHead, brushSlider);

  const modeField = makeEl('div', 'hb-tl-field');
  modeField.appendChild(makeEl('div', 'hb-tl-label', '涂抹方式'));
  const modeQuick = makeEl('div', 'hb-tl-quick');
  const paintBtn = makeBtn('涂掉这块', 'hb-tl-chip on', 'mode-paint', { mode: 'paint' });
  const eraseBtn = makeBtn('涂错擦掉', 'hb-tl-chip', 'mode-erase', { mode: 'erase' });
  paintBtn.classList.add('hb-soft-btn');
  eraseBtn.classList.add('hb-soft-btn');
  modeQuick.append(paintBtn, eraseBtn);
  modeField.appendChild(modeQuick);

  const toolRow = makeEl('div', 'hb-tl-quick hb-tl-erase-actions');
  const undoBtn = makeBtn('撤销一笔', 'hb-tl-btn-ghost hb-soft-btn', 'undo');
  const clearBtn = makeBtn('清除重涂', 'hb-tl-btn-ghost hb-soft-btn', 'clear');
  toolRow.append(undoBtn, clearBtn);

  const statusNote = makeEl('div', 'hb-tl-note', '还没涂抹 · 蒙版会按原图尺寸导出');
  statusNote.dataset.role = 'mask-status';
  const tipNote = makeEl('div', 'hb-tl-note', '按住鼠标涂红要去掉的东西，涂错可点「涂错擦掉」；提交后先看确认卡，确认前不开始处理。');
  tipNote.style.background = 'var(--hb-blue-soft)';
  tipNote.style.borderRadius = '10px';
  tipNote.style.padding = '9px 11px';
  tipNote.style.color = 'var(--text-2)';
  side.append(brushField, modeField, toolRow, statusNote, tipNote);

  split.append(preview, side);
  body.appendChild(split);

  const maskCanvas = document.createElement('canvas');
  const imageEl = new Image();
  imageEl.crossOrigin = 'anonymous';
  imageEl.alt = '';
  imageEl.draggable = false;

  function rebuildMaskCanvas() {
    if (maskCanvas.width !== srcW || maskCanvas.height !== srcH) {
      maskCanvas.width = srcW;
      maskCanvas.height = srcH;
    }
    const mctx = maskCanvas.getContext('2d');
    if (!mctx) return;
    mctx.save();
    mctx.globalCompositeOperation = 'source-over';
    mctx.fillStyle = '#000000';
    mctx.fillRect(0, 0, srcW, srcH);
    for (const s of strokes) {
      const color = s.mode === 'erase' ? '#000000' : '#ffffff';
      mctx.strokeStyle = color;
      mctx.fillStyle = color;
      drawStrokePath(mctx, s.pts, Math.max(1, s.sizeRatio * srcW), srcW, srcH);
    }
    mctx.restore();
  }

  function paintVisible() {
    if (cleaned || !canvas.isConnected) return;
    const rect = canvas.getBoundingClientRect();
    const cssW = rect.width > 1 ? rect.width : 300;
    const cssH = rect.height > 1 ? rect.height : 300;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.save();
    ctx.setTransform(canvas.width / cssW, 0, 0, canvas.height / cssH, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);
    const fit = computeContainRect(cssW, cssH, srcW, srcH);
    if (imgReady && imageEl.naturalWidth > 0) ctx.drawImage(imageEl, fit.x, fit.y, fit.w, fit.h);
    for (const s of strokes) {
      const mapped = s.pts.map((pt) => ({ nx: (fit.x + pt.nx * fit.w) / cssW, ny: (fit.y + pt.ny * fit.h) / cssH }));
      drawOverlayStroke(ctx, mapped, Math.max(1, s.sizeRatio * fit.w), cssW, cssH, s.mode === 'erase' ? '#009efa' : '#ef4444', s.mode === 'erase' ? 0.55 : 0.48);
    }
    ctx.restore();
    canvas.dataset.srcWidth = String(srcW);
    canvas.dataset.srcHeight = String(srcH);
    canvas.dataset.strokes = String(strokes.length);
  }

  function layoutCanvas() {
    if (cleaned) return;
    const availW = Math.max(40, (preview.clientWidth || 380) - 4);
    const availH = Math.max(40, (preview.clientHeight || 390) - 4);
    const fitBox = computeContainRect(availW, availH, srcW, srcH);
    const cssW = Math.max(20, fitBox.w);
    const cssH = Math.max(20, fitBox.h);
    canvas.style.display = 'block';
    canvas.style.width = `${cssW.toFixed(2)}px`;
    canvas.style.height = `${cssH.toFixed(2)}px`;
    canvas.style.maxWidth = '100%';
    canvas.style.maxHeight = '100%';
    const dpr = clamp(Number(window.devicePixelRatio) || 1, 1, 4);
    const bw = Math.max(1, Math.round(cssW * dpr));
    const bh = Math.max(1, Math.round(cssH * dpr));
    if (canvas.width !== bw) canvas.width = bw;
    if (canvas.height !== bh) canvas.height = bh;
    canvas.dataset.dpr = String(dpr);
    paintVisible();
  }

  function updateStatus() {
    canvas.dataset.strokes = String(strokes.length);
    if (!strokes.length) {
      statusNote.textContent = `还没涂抹 · 蒙版按原图 ${srcW}×${srcH} 像素导出`;
    } else {
      statusNote.textContent = `已涂 ${strokes.length} 笔 · 蒙版按原图 ${srcW}×${srcH} 像素（黑色保留、白色消除）`;
    }
  }

  function pointFromEvent(e) {
    const rect = canvas.getBoundingClientRect();
    return imagePointFromClient(e.clientX, e.clientY, rect, srcW, srcH);
  }

  function addPointToActive(e) {
    if (!activeStroke || !maskCanvas.getContext('2d')) return;
    const p = pointFromEvent(e);
    if (!p) return;
    const pts = activeStroke.pts;
    const last = pts[pts.length - 1];
    if (last && Math.hypot((last.nx - p.nx) * srcW, (last.ny - p.ny) * srcH) < 0.4) return;
    const nextPt = { nx: p.nx, ny: p.ny };
    pts.push(nextPt);
    drawMaskSegment(maskCanvas.getContext('2d'), last, nextPt, Math.max(1, activeStroke.sizeRatio * srcW), srcW, srcH, activeStroke.mode === 'erase' ? '#000000' : '#ffffff');
  }

  function onPointerDown(e) {
    if (e.button !== undefined && e.button !== 0) return;
    const rect = canvas.getBoundingClientRect();
    const p = pointFromEvent(e);
    if (!p || !p.inside || rect.width <= 0 || rect.height <= 0) return;
    e.preventDefault();
    e.stopPropagation();
    const fit = computeContainRect(rect.width, rect.height, srcW, srcH);
    const sizeRatio = clamp(brushCss / Math.max(1, fit.w), 0.004, 0.25);
    const firstPt = { nx: p.nx, ny: p.ny };
    activeStroke = { mode, sizeRatio, pts: [firstPt] };
    strokes.push(activeStroke);
    drawing = true;
    try { if (canvas.setPointerCapture) canvas.setPointerCapture(e.pointerId); } catch {}
    drawMaskSegment(maskCanvas.getContext('2d'), null, firstPt, Math.max(1, sizeRatio * srcW), srcW, srcH, mode === 'erase' ? '#000000' : '#ffffff');
    paintVisible();
    updateStatus();
  }

  function onPointerMove(e) {
    if (!drawing || !activeStroke) return;
    e.preventDefault();
    const list = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : null;
    const events = list && list.length ? list : [e];
    for (const ev of events) addPointToActive(ev);
    paintVisible();
  }

  function endStroke(e) {
    if (!drawing) return;
    if (e && e.type === 'pointerup') addPointToActive(e);
    drawing = false;
    activeStroke = null;
    try { if (e && e.pointerId !== undefined && canvas.releasePointerCapture) canvas.releasePointerCapture(e.pointerId); } catch {}
    paintVisible();
    updateStatus();
  }

  function setMode(nextMode) {
    mode = nextMode === 'erase' ? 'erase' : 'paint';
    paintBtn.classList.toggle('on', mode === 'paint');
    eraseBtn.classList.toggle('on', mode === 'erase');
    paintBtn.setAttribute('aria-pressed', mode === 'paint' ? 'true' : 'false');
    eraseBtn.setAttribute('aria-pressed', mode === 'erase' ? 'true' : 'false');
  }

  brushSlider.addEventListener('input', () => {
    brushCss = clamp(Number(brushSlider.value) || 32, 12, 80);
    brushVal.textContent = `${Math.round(brushCss)}px`;
  });
  paintBtn.addEventListener('click', () => setMode('paint'));
  eraseBtn.addEventListener('click', () => setMode('erase'));
  undoBtn.addEventListener('click', () => {
    if (!strokes.length) { safeToast('现在还没有涂抹痕迹，不用撤销'); return; }
    strokes.pop();
    rebuildMaskCanvas();
    paintVisible();
    updateStatus();
  });
  clearBtn.addEventListener('click', () => {
    if (!strokes.length) { safeToast('现在是干净的，不用重涂'); return; }
    strokes = [];
    rebuildMaskCanvas();
    paintVisible();
    updateStatus();
    safeToast('已清空涂抹，可以重新涂了');
  });

  canvas.addEventListener('pointerdown', onPointerDown);
  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerup', endStroke);
  window.addEventListener('pointercancel', endStroke);

  imageEl.onload = () => {
    if (cleaned) return;
    imgReady = true;
    const nw = imageEl.naturalWidth;
    const nh = imageEl.naturalHeight;
    if (nw > 0 && nh > 0 && (nw !== srcW || nh !== srcH)) {
      srcW = nw;
      srcH = nh;
      rebuildMaskCanvas();
    }
    layoutCanvas();
    updateStatus();
  };
  imageEl.src = mediaUrl(srcAsset);

  const onWinResize = () => layoutCanvas();
  window.addEventListener('resize', onWinResize);

  const card = openTlModal({
    cls: 'hb-tl-erase',
    title: TOOL_META.erase.label,
    subtitle: TOOL_META.erase.sub,
    width: TOOL_META.erase.width,
    bodyEl: body,
    footNote: TOOL_META.erase.summary,
    onMount: (c) => {
      c.dataset.tool = 'erase';
      rebuildMaskCanvas();
      layoutCanvas();
      const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 16);
      raf(layoutCanvas);
      updateStatus();
      const submitBtn = c.querySelector('[data-act="submit"]');
      submitBtn?.addEventListener('click', async () => {
        if (submitBtn.dataset.busy === '1') return;
        if (!strokes.length) {
          safeToast('先在图上涂红要去掉的东西，再点提交', 'bad');
          statusNote.textContent = '还没涂到区域：按住鼠标在要消掉的东西上涂几笔再提交';
          return;
        }
        submitBtn.dataset.busy = '1';
        submitBtn.disabled = true;
        const oldText = submitBtn.textContent;
        submitBtn.textContent = '正在整理涂抹区域…';
        try {
          if (imgReady && imageEl.naturalWidth > 0 && (imageEl.naturalWidth !== srcW || imageEl.naturalHeight !== srcH)) {
            srcW = imageEl.naturalWidth;
            srcH = imageEl.naturalHeight;
          }
          rebuildMaskCanvas();
          const blob = await canvasToBlob(maskCanvas, 'image/png');
          const data = await api('/api/upload', {
            method: 'POST',
            body: blob,
            headers: {
              'Content-Type': 'image/png',
              'x-filename': encodeURIComponent('消除蒙版.png'),
              'x-width': String(srcW),
              'x-height': String(srcH),
            },
            timeoutMs: 120000,
          });
          const maskAsset = (data && data.asset) || data || {};
          const maskAssetId = String(maskAsset.id || '');
          if (!maskAssetId) throw new Error('蒙版上传没拿到编号，重新点一次提交试试');
          closeModal(c.modalId);
          await runToolAction({
            tool: 'erase',
            node,
            prompt: '',
            params: { maskAssetId, assetId: srcAsset.id },
          });
        } catch (err) {
          if (!c.isConnected) return;
          submitBtn.dataset.busy = '0';
          submitBtn.disabled = false;
          submitBtn.textContent = oldText;
          safeToast(err?.message || '蒙版没传上去，涂抹还在，稍后再点一次提交', 'bad', 6000);
        }
      });
    },
    onClose: () => {
      cleaned = true;
      drawing = false;
      activeStroke = null;
      window.removeEventListener('resize', onWinResize);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', endStroke);
      window.removeEventListener('pointercancel', endStroke);
      imageEl.onload = null;
    },
  });
  card.exportMaskBlob = () => { rebuildMaskCanvas(); return canvasToBlob(maskCanvas, 'image/png'); };
  card.getMaskInfo = () => ({
    width: srcW,
    height: srcH,
    strokes: strokes.length,
    points: strokes.map((s) => ({ mode: s.mode, sizeRatio: s.sizeRatio, count: s.pts.length, first: s.pts[0] || null, last: s.pts[s.pts.length - 1] || null })),
  });
  return card;
}

/* ── 扩图弹窗 ── */

function openOutpaintModal(node, opts = {}) {
  const srcAsset = opts.asset || getActiveAsset(node);
  const check = checkToolSource('outpaint', srcAsset);
  if (!check.ok) { safeToast(check.error, 'bad'); return null; }

  let srcW = Math.max(1, Math.round(Number(srcAsset.w) || 0) || 1024);
  let srcH = Math.max(1, Math.round(Number(srcAsset.h) || 0) || 1024);
  let activePreset = '1:1';
  const initial = outpaintForPreset(srcW, srcH, '1:1');

  const body = makeEl('div', 'hb-tl-outpaint-body');
  const split = makeEl('div', 'hb-tl-split');
  const preview = makeEl('div', 'hb-tl-preview');
  preview.style.position = 'relative';
  const expandBox = makeEl('div', 'hb-tl-op-expand');
  expandBox.style.position = 'absolute';
  expandBox.dataset.role = 'expand-box';
  const origBox = makeEl('div', 'hb-tl-op-box');
  origBox.style.position = 'absolute';
  origBox.dataset.role = 'orig-box';
  const img = makeEl('img', 'hb-tl-op-img');
  img.alt = '';
  img.draggable = false;
  img.style.display = 'block';
  img.style.width = '100%';
  img.style.height = '100%';
  img.src = mediaUrl(srcAsset);
  origBox.appendChild(img);
  preview.append(expandBox, origBox);

  const side = makeEl('div', 'hb-tl-side');
  const grid = makeEl('div', 'hb-tl-outpaint-nums');
  const dirs = [
    ['left', '左'],
    ['right', '右'],
    ['top', '上'],
    ['bottom', '下'],
  ];
  const inputs = {};
  for (const [key, label] of dirs) {
    const field = makeEl('div', 'hb-tl-field');
    field.appendChild(makeEl('label', 'hb-tl-label', `${label}扩出（像素）`));
    const inp = makeEl('input', 'hb-tl-input hb-tl-op-num hb-input');
    inp.type = 'number';
    inp.min = '0';
    inp.step = '8';
    inp.value = String(initial[key]);
    inp.dataset.dir = key;
    inputs[key] = inp;
    field.appendChild(inp);
    grid.appendChild(field);
  }

  const quickField = makeEl('div', 'hb-tl-field');
  quickField.appendChild(makeEl('div', 'hb-tl-label', '快捷扩法'));
  const quickRow = makeEl('div', 'hb-tl-quick');
  const quickItems = [
    ['lr25', '左右各扩 25%'],
    ['to9x16', '扩成 9:16'],
    ['tb20', '上下扩 20%'],
    ['all20', '四周扩 20%'],
    ['to16x9', '改成 16:9'],
  ];
  const quickBtns = [];
  for (const [k, label] of quickItems) {
    const b = makeBtn(label, 'hb-tl-chip', 'outpaint-quick', { quick: k });
    quickBtns.push(b);
    quickRow.appendChild(b);
  }
  quickField.appendChild(quickRow);

  const ratioField = makeEl('div', 'hb-tl-field');
  ratioField.appendChild(makeEl('div', 'hb-tl-label', '目标比例（1:1 默认）'));
  const ratioRow = makeEl('div', 'hb-tl-quick');
  const ratioKeys = ['1:1', '9:16', '16:9', '4:3', '3:4', 'custom'];
  const ratioBtns = new Map();
  for (const rk of ratioKeys) {
    const b = makeBtn(rk === 'custom' ? '自定义' : rk, `hb-tl-chip${rk === '1:1' ? ' on' : ''}`, 'outpaint-ratio', { ratio: rk });
    ratioBtns.set(rk, b);
    ratioRow.appendChild(b);
  }
  ratioField.appendChild(ratioRow);

  const dirField = makeEl('div', 'hb-tl-field');
  dirField.appendChild(makeEl('div', 'hb-tl-label', '单方向多扩一点'));
  const dirRow = makeEl('div', 'hb-tl-quick');
  const dirItems = [['left', '向左扩'], ['right', '向右扩'], ['top', '向上扩'], ['bottom', '向下扩'], ['all', '四边扩']];
  for (const [k, label] of dirItems) {
    dirRow.appendChild(makeBtn(label, 'hb-tl-chip', 'outpaint-dir', { dirAdd: k }));
  }
  dirField.appendChild(dirRow);

  side.style.maxHeight = 'none';
  const note = makeEl('div', 'hb-tl-note', '蓝色实线框是原图，虚线框是扩完的新图范围；往外多画一圈，主体大小不变');
  const sizeLine = makeEl('div', 'hb-tl-note hb-tl-outpaint-size');
  sizeLine.dataset.role = 'outpaint-size';
  const errLine = makeEl('div', 'hb-tl-note hb-tl-outpaint-error');
  errLine.dataset.role = 'outpaint-error';
  errLine.style.display = 'none';
  side.append(grid, sizeLine, errLine, ratioField, quickField, dirField, note);
  split.append(preview, side);
  body.appendChild(split);

  function readRawExpand() {
    return {
      top: inputs.top.value,
      right: inputs.right.value,
      bottom: inputs.bottom.value,
      left: inputs.left.value,
    };
  }

  function currentExpandObj() {
    return { top: nonNegInt(inputs.top.value), right: nonNegInt(inputs.right.value), bottom: nonNegInt(inputs.bottom.value), left: nonNegInt(inputs.left.value) };
  }

  function applyExpandObj(ex) {
    inputs.top.value = String(ex.top);
    inputs.right.value = String(ex.right);
    inputs.bottom.value = String(ex.bottom);
    inputs.left.value = String(ex.left);
    refreshGeom();
  }

  function setActivePreset(key) {
    activePreset = key;
    body.dataset.preset = key;
    ratioBtns.forEach((btn, rk) => btn.classList.toggle('on', rk === key));
  }

  function refreshGeom() {
    const res = computeOutpaint(srcW, srcH, readRawExpand());
    const ex = currentExpandObj();
    const pw = preview.clientWidth || 360;
    const ph = preview.clientHeight || 280;
    const lay = outpaintLayout(srcW, srcH, ex, pw, ph);
    const applyBox = (el, b) => {
      el.style.left = `${b.left.toFixed(2)}px`;
      el.style.top = `${b.top.toFixed(2)}px`;
      el.style.width = `${Math.max(1, b.width).toFixed(2)}px`;
      el.style.height = `${Math.max(1, b.height).toFixed(2)}px`;
    };
    applyBox(expandBox, lay.expandBox);
    applyBox(origBox, lay.origBox);
    sizeLine.textContent = `扩完尺寸：${lay.targetWidth} × ${lay.targetHeight}（原图 ${srcW} × ${srcH}）`;
    sizeLine.dataset.targetWidth = String(lay.targetWidth);
    sizeLine.dataset.targetHeight = String(lay.targetHeight);
    sizeLine.dataset.size = `${lay.targetWidth}x${lay.targetHeight}`;
    expandBox.dataset.targetWidth = String(lay.targetWidth);
    expandBox.dataset.targetHeight = String(lay.targetHeight);
    origBox.dataset.srcWidth = String(srcW);
    origBox.dataset.srcHeight = String(srcH);
    errLine.textContent = res.ok ? '' : res.error;
    errLine.style.display = res.ok ? 'none' : '';
    const submitBtn = preview.closest('.hb-tl-modal')?.querySelector('[data-act="submit"]');
    if (submitBtn) {
      submitBtn.dataset.valid = res.ok ? 'true' : 'false';
      submitBtn.setAttribute('aria-disabled', res.ok ? 'false' : 'true');
    }
    body.dataset.valid = res.ok ? 'true' : 'false';
    return res;
  }

  let manualEdited = false;
  img.addEventListener('load', () => {
    const nw = img.naturalWidth;
    const nh = img.naturalHeight;
    if (nw > 0 && nh > 0 && (nw !== srcW || nh !== srcH)) {
      srcW = nw;
      srcH = nh;
      if (!manualEdited) applyExpandObj(outpaintForPreset(srcW, srcH, activePreset === 'custom' ? '1:1' : activePreset, currentExpandObj()));
      else refreshGeom();
    } else {
      refreshGeom();
    }
  });

  for (const inp of Object.values(inputs)) {
    inp.addEventListener('input', () => { manualEdited = true; setActivePreset('custom'); });
    inp.addEventListener('change', refreshGeom);
    inp.addEventListener('input', refreshGeom);
  }
  for (const [k, b] of ratioBtns) {
    b.addEventListener('click', () => {
      setActivePreset(k);
      applyExpandObj(outpaintForPreset(srcW, srcH, k, currentExpandObj()));
    });
  }
  for (const b of quickBtns) {
    b.addEventListener('click', () => {
      const k = b.dataset.quick || '';
      setActivePreset(k === 'lr25' || k === 'all20' ? 'custom' : k === 'to9x16' ? '9:16' : '16:9');
      applyExpandObj(outpaintForPreset(srcW, srcH, k, currentExpandObj()));
    });
  }
  dirRow.querySelectorAll('[data-dir-add]').forEach((b) => {
    b.addEventListener('click', () => {
      setActivePreset('custom');
      applyExpandObj(outpaintForPreset(srcW, srcH, b.dataset.dirAdd, currentExpandObj()));
    });
  });

  let cleanupOutpaintResize = null;
  const card = openTlModal({
    cls: 'hb-tl-outpaint',
    title: TOOL_META.outpaint.label,
    subtitle: TOOL_META.outpaint.sub,
    width: TOOL_META.outpaint.width,
    bodyEl: body,
    footNote: TOOL_META.outpaint.summary,
    onMount: (c) => {
      c.dataset.tool = 'outpaint';
      c.dataset.preset = '1:1';
      body.dataset.preset = '1:1';
      setActivePreset('1:1');
      if (preview.clientHeight < 40) preview.style.height = '320px';
      refreshGeom();
      const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 16);
      raf(refreshGeom);
      const onResize = () => refreshGeom();
      window.addEventListener('resize', onResize);
      cleanupOutpaintResize = () => window.removeEventListener('resize', onResize);
      c.querySelector('[data-act="submit"]')?.addEventListener('click', async () => {
        const res = refreshGeom();
        if (!res.ok) {
          safeToast(res.error, 'bad');
          return;
        }
        closeModal(c.modalId);
        await runToolAction({
          tool: 'outpaint',
          node,
          prompt: '',
          params: {
            assetId: srcAsset.id,
            expand_top: res.expand_top,
            expand_right: res.expand_right,
            expand_bottom: res.expand_bottom,
            expand_left: res.expand_left,
            target_width: res.target_width,
            target_height: res.target_height,
          },
        });
      });
    },
    onClose: () => {
      if (cleanupOutpaintResize) cleanupOutpaintResize();
    },
  });
  card.getOutpaintParams = () => computeOutpaint(srcW, srcH, readRawExpand());
  return card;
}

/* ── 指令改图弹窗：精细改图（默认） + 快速改图两个 Tab ── */

function openEditModal(node, opts = {}) {
  const srcAsset = opts.asset || getActiveAsset(node);
  const check = checkToolSource('edit_image', srcAsset);
  if (!check.ok) { safeToast(check.error, 'bad'); return null; }

  const initialTier = (opts.tier || opts.tool) === 'fast_edit' ? 'fast_edit' : 'edit_image';
  let tier = initialTier;

  const body = makeEl('div', 'hb-tl-edit-body');
  const preview = makeEl('div', 'hb-tl-preview');
  preview.appendChild(buildMediaPreview(srcAsset, 'hb-tl-img'));

  const tierBox = makeEl('div', 'hb-tl-tier');
  tierBox.setAttribute('role', 'tablist');
  tierBox.setAttribute('aria-label', '改图方式');
  const tierBtns = new Map();
  for (const t of EDIT_TIERS) {
    const b = makeBtn(t.label, `hb-tl-tier-opt${t.tool === initialTier ? ' on' : ''}`, 'edit-tier', { tier: t.tool, tool: t.tool });
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', t.tool === initialTier ? 'true' : 'false');
    b.title = t.tip;
    tierBtns.set(t.tool, b);
    tierBox.appendChild(b);
  }

  const tipNote = makeEl('div', 'hb-tl-note', EDIT_TIERS.find((t) => t.tool === tier)?.tip || '');
  tipNote.dataset.role = 'tier-tip';

  const textField = makeEl('div', 'hb-tl-field');
  textField.appendChild(makeEl('label', 'hb-tl-label', '想怎么改这张图'));
  const ta = makeEl('textarea', 'hb-tl-textarea hb-textarea');
  ta.rows = 4;
  ta.placeholder = '想怎么改？比如：把背景换成明亮的书房，保留晓艳的外套和红字';
  ta.dataset.field = 'prompt';
  if (typeof opts.prompt === 'string' && opts.prompt) ta.value = opts.prompt;
  textField.appendChild(ta);

  const chipField = makeEl('div', 'hb-tl-field');
  chipField.appendChild(makeEl('div', 'hb-tl-label', '常用改法（点一下加到要求里）'));
  const chipRow = makeEl('div', 'hb-tl-quick hb-tl-chips');
  for (const item of EDIT_QUICK) {
    const chip = makeBtn(item.label, 'hb-tl-chip', 'edit-chip', { chip: item.label });
    chip.addEventListener('click', () => {
      const cur = ta.value.trim();
      ta.value = cur ? `${cur}，${item.text}` : item.text;
      chipRow.querySelectorAll('.hb-tl-chip').forEach((el) => el.classList.remove('on'));
      chip.classList.add('on');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.focus();
    });
    chipRow.appendChild(chip);
  }
  chipField.appendChild(chipRow);

  body.append(preview, tierBox, tipNote, textField, chipField);

  function setTier(next) {
    tier = next === 'fast_edit' ? 'fast_edit' : 'edit_image';
    tierBtns.forEach((b, k) => {
      b.classList.toggle('on', k === tier);
      b.setAttribute('aria-selected', k === tier ? 'true' : 'false');
    });
    tipNote.textContent = EDIT_TIERS.find((t) => t.tool === tier)?.tip || '';
    body.dataset.tool = tier;
    const modalCard = body.closest('.hb-tl-modal');
    if (modalCard) modalCard.dataset.tool = tier;
  }

  tierBtns.forEach((b, k) => b.addEventListener('click', () => setTier(k)));

  const card = openTlModal({
    cls: 'hb-tl-edit',
    title: TOOL_META.edit_image.label,
    subtitle: TOOL_META.edit_image.sub,
    width: TOOL_META.edit_image.width,
    bodyEl: body,
    footNote: TOOL_META.edit_image.summary,
    onMount: (c) => {
      setTier(tier);
      c.querySelector('[data-act="submit"]')?.addEventListener('click', () => {
        const prompt = ta.value.trim();
        if (!prompt) {
          safeToast('先写一句想怎么改这张图，再点提交', 'bad');
          ta.focus();
          return;
        }
        if (prompt.length > 8000) {
          safeToast('改图要求太长了，精简到 8000 字以内再试', 'bad');
          ta.focus();
          return;
        }
        const tool = tier === 'fast_edit' ? 'fast_edit' : 'edit_image';
        c.dataset.tool = tool;
        closeModal(c.modalId);
        runToolAction({
          tool,
          node,
          prompt,
          params: { assetId: srcAsset.id },
        });
      });
    },
  });
  card.getTier = () => tier;
  card.setTier = (next) => setTier(next);
  return card;
}

/* ── 视频变清晰弹窗 ── */

function openVideoUpscaleModal(node, opts = {}) {
  const srcAsset = opts.asset || getActiveAsset(node);
  const check = checkToolSource('video_upscale', srcAsset);
  if (!check.ok) { safeToast(check.error, 'bad'); return null; }

  let quality = opts.quality === '4k' ? '4k' : '1080p';
  const body = makeEl('div', 'hb-tl-vup-body');
  const preview = makeEl('div', 'hb-tl-preview');
  preview.style.height = '220px';
  preview.appendChild(buildMediaPreview(srcAsset, 'hb-tl-img'));

  const qField = makeEl('div', 'hb-tl-field');
  qField.appendChild(makeEl('div', 'hb-tl-label', '目标清晰度'));
  const qBox = makeEl('div', 'hb-tl-quality');
  qBox.setAttribute('role', 'radiogroup');
  qBox.setAttribute('aria-label', '目标清晰度');
  const opt1080 = makeBtn('1080P', `hb-tl-chip hb-tl-quality-opt${quality === '1080p' ? ' on' : ''}`, 'vup-quality', { quality: '1080p' });
  const opt4k = makeBtn('4K', `hb-tl-chip hb-tl-quality-opt${quality === '4k' ? ' on' : ''}`, 'vup-quality', { quality: '4k' });
  opt1080.setAttribute('role', 'radio');
  opt4k.setAttribute('role', 'radio');
  qBox.append(opt1080, opt4k);
  qField.appendChild(qBox);

  const note = makeEl('div', 'hb-tl-note');
  note.dataset.role = 'vup-note';
  body.append(preview, qField, note);

  function refresh() {
    opt1080.classList.toggle('on', quality === '1080p');
    opt4k.classList.toggle('on', quality === '4k');
    opt1080.setAttribute('aria-checked', quality === '1080p' ? 'true' : 'false');
    opt4k.setAttribute('aria-checked', quality === '4k' ? 'true' : 'false');
    body.dataset.quality = quality;
    const modalCard = body.closest('.hb-tl-modal');
    if (modalCard) modalCard.dataset.quality = quality;
    note.textContent = quality === '4k'
      ? '4K 比较久，而且可能需要会员，豆包拒绝时会直接提示不扣费。'
      : '1080P 日常看就挺清楚，原视频不会被动。';
  }
  opt1080.addEventListener('click', () => { quality = '1080p'; refresh(); });
  opt4k.addEventListener('click', () => { quality = '4k'; refresh(); });

  const card = openTlModal({
    cls: 'hb-tl-vup',
    title: TOOL_META.video_upscale.label,
    subtitle: TOOL_META.video_upscale.sub,
    width: TOOL_META.video_upscale.width,
    bodyEl: body,
    footNote: TOOL_META.video_upscale.summary,
    onMount: (c) => {
      c.dataset.tool = 'video_upscale';
      refresh();
      c.querySelector('[data-act="submit"]')?.addEventListener('click', () => {
        closeModal(c.modalId);
        runToolAction({
          tool: 'video_upscale',
          node,
          prompt: '',
          params: { quality, assetId: srcAsset.id },
        });
      });
    },
  });
  card.getQuality = () => quality;
  return card;
}

/* ── 四个无额外参数工具：统一先弹窗收集源素材版本，再点提交走 actions.runNodeTool ── */

function openSimpleToolModal(tool, node, opts = {}) {
  const meta = TOOL_META[tool];
  if (!meta) {
    safeToast('这个工具暂时不能用，选一个支持的工具再试', 'bad');
    return null;
  }
  let srcAsset = opts.asset || getActiveAsset(node);
  const initialCheck = checkToolSource(tool, srcAsset);
  if (!initialCheck.ok) {
    safeToast(initialCheck.error, 'bad');
    return null;
  }
  const body = makeEl('div', 'hb-tl-simple-body');
  const split = makeEl('div', 'hb-tl-split hb-tl-side-wrap');
  const preview = makeEl('div', 'hb-tl-preview');
  preview.style.height = '240px';
  const side = makeEl('div', 'hb-tl-side');
  side.style.maxHeight = 'none';

  const renderPreview = () => {
    preview.textContent = '';
    preview.appendChild(buildMediaPreview(srcAsset, 'hb-tl-img'));
  };
  renderPreview();

  const sameKindAssets = nodeAssets(node).filter((a) => a && (meta.kind === 'video' ? a.kind === 'video' : a.kind !== 'video' && a.kind !== 'audio'));
  if (sameKindAssets.length > 1) {
    const sel = makeEl('select', 'hb-tl-input hb-input');
    sel.dataset.field = 'sourceVersion';
    sameKindAssets.forEach((a, idx) => {
      const dim = a.w && a.h ? `（${a.w}×${a.h}）` : '';
      const o = makeEl('option', '', `第 ${idx + 1} 版${String(a.id) === String(getActiveAsset(node)?.id) ? ' · 当前' : ''}${dim}`);
      o.value = String(a.id);
      sel.appendChild(o);
    });
    sel.value = String(srcAsset.id);
    sel.addEventListener('change', () => {
      srcAsset = sameKindAssets.find((a) => String(a.id) === sel.value) || srcAsset;
      renderPreview();
    });
    const verField = makeEl('div', 'hb-tl-field');
    verField.append(makeEl('div', 'hb-tl-label', '处理哪一版素材'), sel);
    side.appendChild(verField);
  }

  const labelEl = makeEl('div', 'hb-tl-label', meta.label);
  const sumBox = makeEl('div', 'hb-tl-outpaint-size', meta.summary);
  sumBox.dataset.role = 'simple-summary';
  const noteEl = makeEl('div', 'hb-tl-note', '点「提交」后会先弹一次确认卡，你确认后才开始处理，旧素材不删。');
  side.append(labelEl, sumBox, noteEl);
  split.append(preview, side);
  body.appendChild(split);

  const card = openTlModal({
    cls: meta.modalClass,
    title: meta.label,
    subtitle: meta.sub,
    width: meta.width || 520,
    bodyEl: body,
    footNote: meta.summary,
    onMount: (c) => {
      c.dataset.tool = tool;
      c.querySelector('[data-act="submit"]')?.addEventListener('click', async () => {
        const check = checkToolSource(tool, srcAsset);
        if (!check.ok || !srcAsset || !srcAsset.id) {
          safeToast(check.error || '先选一张可用的素材', 'bad');
          return;
        }
        closeModal(c.modalId);
        await runToolAction({
          tool,
          node,
          prompt: '',
          params: { assetId: srcAsset.id },
        });
      });
    },
  });
  card.getSelectedAssetId = () => (srcAsset ? String(srcAsset.id) : '');
  return card;
}

const TOOL_ALIASES = Object.freeze({
  图片变清晰: 'upscale_image',
  变清晰: 'upscale_image',
  抠图: 'cutout',
  抠图去背景: 'cutout',
  扩图: 'outpaint',
  消除: 'erase',
  消除杂物: 'erase',
  拆图层: 'layer_split',
  改图: 'edit_image',
  指令改图: 'edit_image',
  精细改图: 'edit_image',
  快速改图: 'fast_edit',
  视频去字幕: 'video_desub',
  去字幕: 'video_desub',
  视频变清晰: 'video_upscale',
});

function normalizeToolKey(raw) {
  const s = String(raw || '').trim();
  if (TOOL_IDS.includes(s) || s === 'fast_edit') return s;
  return TOOL_ALIASES[s] || '';
}

export function openTool(toolOrOpts, target, opts) {
  let tool = '';
  let nodeTarget = target;
  let options = {};
  if (typeof toolOrOpts === 'string') {
    tool = toolOrOpts;
    options = { ...(opts && typeof opts === 'object' ? opts : {}) };
    if (target && typeof target === 'object' && !target.id && (target.node || target.nodeId || target.assetId)) {
      options = { ...target, ...options };
      nodeTarget = target.node || target.nodeId || target;
    }
  } else if (toolOrOpts && typeof toolOrOpts === 'object') {
    if (typeof target === 'string' && (normalizeToolKey(target) || target === 'fast_edit') && toolOrOpts.id) {
      nodeTarget = toolOrOpts;
      tool = target;
      options = { ...(opts || {}) };
    } else {
      options = { ...toolOrOpts, ...(opts && typeof opts === 'object' ? opts : {}) };
      tool = String(options.tool || options.action || '');
      nodeTarget = options.node || options.nodeId || target || null;
    }
  }
  const rawTool = String(tool || '').trim();
  tool = normalizeToolKey(rawTool);
  if (!tool) {
    safeToast('这个工具暂时不能用，选一个支持的工具再试', 'bad');
    return null;
  }
  if (rawTool === 'fast_edit' || rawTool === '快速改图') options = { tier: 'fast_edit', ...options };
  const node = resolveNode(nodeTarget);
  if (!node) {
    safeToast('先选中要处理的卡片再使用这个工具', 'bad');
    return null;
  }
  const asset = resolveSourceAsset(node, options.assetId || options.extra?.assetId);
  switch (tool) {
    case 'outpaint': return openOutpaintModal(node, { ...options, asset });
    case 'erase': return openEraseModal(node, { ...options, asset });
    case 'edit_image': return openEditModal(node, { ...options, asset, tier: options.tier || 'edit_image' });
    case 'fast_edit': return openEditModal(node, { ...options, asset, tier: options.tier || 'fast_edit' });
    case 'video_upscale': return openVideoUpscaleModal(node, { ...options, asset });
    default: return openSimpleToolModal(tool, node, { ...options, asset });
  }
}

/* ── 重新生成、图生视频、下载、预览、收进工作台 ── */

function runRegenerate(node) {
  actions.selectNodes([node.id]);
  if (M.composer && typeof M.composer.openForNode === 'function') M.composer.openForNode(node.id);
  else if (typeof actions.switchComposerTarget === 'function') actions.switchComposerTarget(node.id);
  if (M.composer && typeof M.composer.focus === 'function') M.composer.focus();
  safeToast('提示词和参数已放回底部输入框，改好后点生成再确认');
}

function videoRatioFor(node, asset) {
  const r = String(node?.ratio || '');
  if (['9:16', '16:9', '1:1', '4:3', '3:4', '21:9'].includes(r)) return r;
  const w = Number(asset?.w) || Number(node?.w) || 0;
  const h = Number(asset?.h) || Number(node?.h) || 0;
  if (w > 0 && h > 0) {
    const k = w / h;
    if (k >= 1.25) return '16:9';
    if (k <= 0.8) return '9:16';
    return '1:1';
  }
  return '9:16';
}

function genVideoFromImage(node, srcAsset) {
  const asset = srcAsset || getActiveAsset(node);
  if (!asset || asset.kind === 'video' || asset.kind === 'audio') {
    safeToast('「生视频」要用一张图片来转，这张不是图片素材', 'bad');
    return null;
  }
  if (!S.doc) {
    safeToast('先打开一张画布再放视频卡', 'bad');
    return null;
  }
  const ratio = videoRatioFor(node, asset);
  const x = Math.round((Number(node.x) || 0) + (Number(node.w) || 300) + 60);
  const y = Math.round(Number(node.y) || 0);
  const title = `${String(node.title || '图片').replace(/ · 图生视频$/, '')} · 图生视频`.slice(0, 60);
  const prompt = String(node.prompt || '').trim()
    || '以参考图画面为起点，人物自然开口讲解，动作幅度小、镜头稳定，保持人物服装与产品真实尺寸不变';
  const videoNode = actions.addNode('video', {
    title,
    x,
    y,
    w: 300,
    ratio,
    prompt,
    params: { model: 'seedance_2.5', ratio, duration: 10, count: 1 },
    status: 'idle',
    statusText: '待确认生成',
    select: false,
    history: false,
  });
  if (!videoNode) {
    safeToast('视频卡没建成功，刷新后再试', 'bad');
    return null;
  }
  actions.addEdge(node.id, videoNode.id);
  actions.selectNodes([videoNode.id]);
  if (M.composer && typeof M.composer.openForNode === 'function') M.composer.openForNode(videoNode.id);
  if (M.composer && typeof M.composer.focus === 'function') M.composer.focus();
  if (M.viewport && typeof M.viewport.focusNode === 'function') M.viewport.focusNode(videoNode.id, { keepScale: true });
  actions.saveNow?.().catch(() => {});
  safeToast('已放好视频卡并接上这张图片作参考，检查提示词后点生成', 'ok');
  return videoNode;
}

function downloadAssetForNode(node, asset) {
  const a0 = asset || getActiveAsset(node);
  if (!a0) {
    safeToast('这张卡还没有素材可以下载', 'bad');
    return false;
  }
  const a = document.createElement('a');
  a.href = mediaUrl(a0);
  const base = String(node?.title || a0.name || '素材').replace(/\.[a-z0-9]{2,5}$/i, '').replace(/[\\/:*?"<>|]/g, '_').slice(0, 48) || '素材';
  const ext = a0.kind === 'video' ? 'mp4' : (String(a0.mime || '').includes('jpeg') ? 'jpg' : (String(a0.name || '').match(/\.(png|jpe?g|webp)$/i)?.[1] || 'png'));
  a.download = `${base}_${a0.id.slice(0, 6)}.${ext}`;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  safeToast('已开始下载当前版本素材', 'ok');
  return true;
}

function runToWorkbench(node, asset) {
  const target = asset?.id && asset.id !== node.id ? asset.id : node.id;
  try {
    const res = actionCall('importToWorkbench', target);
    if (res && typeof res.catch === 'function') {
      res.catch((err) => safeToast(err?.message || '发到工作台没成功，稍后再试', 'bad'));
    }
  } catch (err) {
    safeToast(err?.message || '发到工作台没成功，稍后再试', 'bad');
  }
}

/* ── 全屏灯箱（沿用 node.css 的灯箱类，不另写样式） ── */

let lightboxState = null;

function closeLightbox() {
  if (!lightboxState) return;
  const st = lightboxState;
  lightboxState = null;
  window.removeEventListener('keydown', st.onKey, true);
  if (st.root) {
    st.root.querySelectorAll('video').forEach((v) => { try { v.pause(); } catch {} });
    st.root.remove();
  }
}

function openLightbox(nodeOrId, opts = {}) {
  const node = resolveNode(nodeOrId);
  const assets = nodeAssets(node);
  if (!node || !assets.length) {
    safeToast('这张卡还没有素材可以预览');
    return null;
  }
  if (opts && typeof opts !== 'object') opts = { assetId: opts };
  closeLightbox();

  const wantId = String(opts.assetId || '').trim();
  let idx = wantId ? assets.findIndex((a) => a.id === wantId) : activeIndex(node);
  if (idx < 0) idx = 0;

  const root = makeEl('div', 'hb-lightbox hb-tl-lightbox');
  root.dataset.nodrag = 'true';
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-label', '全屏看素材');

  const top = makeEl('div', 'hb-lightbox-top');
  const title = makeEl('span', 'hb-lightbox-title', plainText(node.title || '素材预览'));
  const sub = makeEl('span', 'hb-lightbox-sub');
  sub.dataset.role = 'lightbox-sub';
  const sp = makeEl('span', 'hb-lightbox-sp');
  const useBtn = makeEl('button', 'hb-lightbox-btn', '设为当前版');
  useBtn.type = 'button';
  useBtn.dataset.lb = 'use';
  const dlBtn = makeEl('button', 'hb-lightbox-btn', '下载');
  dlBtn.type = 'button';
  dlBtn.dataset.lb = 'download';
  const closeBtn = makeEl('button', 'hb-lightbox-btn', '关闭');
  closeBtn.type = 'button';
  closeBtn.dataset.lb = 'close';
  top.append(title, sub, sp, useBtn, dlBtn, closeBtn);

  const body = makeEl('div', 'hb-lightbox-body');
  root.append(top, body);

  const step = (dir) => {
    const live = (S.doc?.nodes || []).find((n) => n.id === node.id) || node;
    const list = nodeAssets(live);
    if (list.length < 2) return;
    idx = (idx + dir + list.length) % list.length;
    render();
  };

  const render = () => {
    const live = (S.doc?.nodes || []).find((n) => n.id === node.id) || node;
    const list = nodeAssets(live);
    if (!list.length) { closeLightbox(); return; }
    idx = ((idx % list.length) + list.length) % list.length;
    const cur = list[idx];
    sub.textContent = `第 ${list.length - idx} 版 / 共 ${list.length} 版`;
    body.querySelectorAll('video').forEach((v) => { try { v.pause(); } catch {} });
    body.textContent = '';
    if (cur.kind === 'video') {
      const v = makeEl('video', 'hb-tl-lightbox-media');
      v.src = mediaUrl(cur);
      v.poster = coverUrl(cur) || '';
      v.controls = true;
      v.playsInline = true;
      body.appendChild(v);
    } else {
      const im = makeEl('img', 'hb-tl-lightbox-media');
      im.src = mediaUrl(cur);
      im.alt = '';
      im.draggable = false;
      body.appendChild(im);
    }
    const isCurrent = cur.id === live.activeAssetId;
    useBtn.disabled = isCurrent;
    useBtn.textContent = isCurrent ? '当前就是这一版' : '设为当前版';

    body.parentElement.querySelectorAll('.hb-lightbox-nav').forEach((el) => el.remove());
    if (list.length > 1) {
      const prev = makeBtn('', `hb-lightbox-nav prev`, '', { lb: 'prev' });
      prev.innerHTML = icon('chevronLeft', 20);
      prev.setAttribute('aria-label', '上一版');
      const next = makeBtn('', `hb-lightbox-nav next`, '', { lb: 'next' });
      next.innerHTML = icon('chevronRight', 20);
      next.setAttribute('aria-label', '下一版');
      root.append(prev, next);
    }
  };

  const onKey = (e) => {
    if (!lightboxState || lightboxState.root !== root) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeLightbox();
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      e.stopPropagation();
      step(-1);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      e.stopPropagation();
      step(1);
    }
  };

  root.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-lb]');
    if (btn) {
      const act = btn.dataset.lb;
      const live = (S.doc?.nodes || []).find((n) => n.id === node.id) || node;
      const list = nodeAssets(live);
      if (act === 'close') closeLightbox();
      else if (act === 'prev') step(-1);
      else if (act === 'next') step(1);
      else if (act === 'download') downloadAssetForNode(live, list[idx]);
      else if (act === 'use' && list[idx]) {
        actions.setActiveAsset(live.id, list[idx].id);
        render();
        safeToast('已切到这一版，其他版本都还在');
      }
      return;
    }
    if (e.target === root || e.target === body) closeLightbox();
  });

  document.body.appendChild(root);
  window.addEventListener('keydown', onKey, true);
  lightboxState = { root, onKey };
  render();
  return root;
}

/* ── 分镜模板与主体素材查找（只找真实存在的素材，绝不编造素材编号） ── */

function normalizeProductKey(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (PRODUCT_RULES[s]) return s;
  if (/阅读/.test(s) && /26/.test(s)) return 'reading';
  if (/解题/.test(s) && /27/.test(s)) return 'method';
  if (/考研/.test(s)) return 'kaoyan';
  if (/阅读/.test(s)) return 'reading';
  if (/解题/.test(s)) return 'method';
  if (/专升本|zsb/i.test(s)) return 'zsb';
  if (/四六级|cet/i.test(s)) return 'cet';
  return '';
}

function normalizeKitPreset(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'oral' || s === 'generic' || s === 'oral_generic' || s === '通用') return 'oral';
  if (s === 'xiaoyan' || s === 'xy' || s === '晓艳') return 'xiaoyan';
  if (s === 'demuyan' || s === 'dmy' || s === '德穆艳') return 'demuyan';
  if (s === 'kaoyan' || s === 'ky' || s === '考研') return 'kaoyan';
  if (s === 'i2v' || s === 'i2v_flow') return 'i2v';
  if (s === 'ab' || s === 'compare' || s === 'ab_test') return 'ab';
  return 'oral';
}

function defaultProductForPreset(preset) {
  if (preset === 'oral') return 'custom';
  if (preset === 'demuyan') return 'zsb';
  if (preset === 'kaoyan') return 'kaoyan';
  return 'cet';
}

function personLookForPreset(preset) {
  return preset === 'demuyan' ? { key: 'demuyan', name: '德穆艳', look: DEMUYAN_LOOK, audio: DEMUYAN_AUDIO } : { key: 'xiaoyan', name: '晓艳', look: XIAOYAN_LOOK, audio: XIAOYAN_AUDIO };
}

function findSubjectByKeyword(keyword) {
  const list = (Array.isArray(S.subjects) ? S.subjects : []).filter((s) => s && s.id);
  const kw = String(keyword || '');
  if (/晓艳/.test(kw)) {
    return list.find((s) => String(s.name || '').trim() === '晓艳形象1三视图')
      || list.find((s) => /晓艳/.test(s.name || '') && /三视图/.test(s.name || '') && !/旧|白衬衫/.test(s.name || ''))
      || list.find((s) => /晓艳/.test(s.name || '') && !/旧|白衬衫/.test(s.name || ''))
      || null;
  }
  if (/德穆艳/.test(kw)) {
    return list.find((s) => /德穆艳/.test(s.name || '') && /图片\s*9/.test(s.name || ''))
      || list.find((s) => /德穆艳/.test(s.name || ''))
      || null;
  }
  return list.find((s) => String(s.name || '').includes(kw)) || null;
}

function findExistingRefNode(kind) {
  const nodes = S.doc?.nodes || [];
  let softMatch = null;
  for (const n of nodes) {
    const imgs = nodeAssets(n).filter((a) => a && a.kind !== 'video' && a.kind !== 'audio');
    if (!imgs.length) continue;
    const t = String(n.title || '');
    if (kind === 'person:xiaoyan') {
      if (/旧|白衬衫/.test(t) && n.id !== 'node_jhbhw5ffjc') continue;
      if (t.trim() === '晓艳形象1三视图' || t.trim() === '角色主体：晓艳形象1三视图') return n;
      if (n.id === 'node_jhbhw5ffjc' || (/晓艳/.test(t) && /三视图/.test(t))) softMatch = softMatch || n;
    } else if (kind === 'person:demuyan') {
      if (/德穆艳/.test(t) && /图片\s*9/.test(t)) return n;
      if (/德穆艳/.test(t)) softMatch = softMatch || n;
    } else if (kind.startsWith('product:')) {
      const pKey = kind.slice('product:'.length);
      const p = PRODUCT_RULES[pKey] || PRODUCT_RULES.cet;
      if (pKey === 'cet' && /四六级/.test(t) && /礼盒/.test(t)) return n;
      if (pKey === 'zsb' && /专升本/.test(t) && /礼盒/.test(t)) return n;
      if (pKey === 'reading' && /阅读/.test(t) && /26/.test(t)) return n;
      if (pKey === 'method' && /解题/.test(t) && /27/.test(t)) return n;
      if (pKey === 'kaoyan' && /考研/.test(t)) return n;
      if (!['cet', 'zsb', 'reading', 'method', 'kaoyan'].includes(pKey) && t.includes(p.short)) return n;
    }
  }
  return softMatch;
}

function subjectImageAssetObjs(subj, knownMap) {
  if (!subj || !Array.isArray(subj.assetIds)) return [];
  const out = [];
  for (const id of subj.assetIds) {
    const obj = assetObjectById(id, knownMap);
    if (obj && obj.kind !== 'audio') out.push(obj);
  }
  return out.slice(0, 6);
}

function shotPositionText(index, name) {
  return `${name}固定在画面左侧三分之一处（偏左站立、身体微侧朝镜头，画面右侧留出空间），主手稳稳持握产品放在身前中央偏左`;
}

function buildShotPrompt({ person, product, index, total, narration, extra }) {
  const hold = product.hold;
  let first;
  if (index === 0) {
    first = `第 1 镜为同场景总基准，只画第 0 秒起幅：站位写死为${shotPositionText(index, person.name)}，景别为中近景（腰以上入画），产品真实尺寸为${product.sizeCm}，手指持握写死为（${hold}）。`;
  } else {
    first = `承接前分镜（参考图1就是前一镜分镜），站位承接前一镜分镜不变：${shotPositionText(index, person.name)}，景别保持中近景（腰以上入画），产品真实尺寸保持${product.sizeCm}不变，手指持握位置与姿势承接前分镜不变（${hold}），本图只画第 0 秒起幅。`;
  }
  const actionsList = [
    '主手稳稳托住产品不动，微笑着看向镜头开场，表情自然亲切',
    '主手保持握位不动，另一只手轻点礼盒或书本示意卖点，产品角度不变',
    '身体微向前倾一点，主手托稳产品不移动，眼神认真看镜头',
    '主手保持原持握姿势不变，点头微笑看向镜头，神态自然自信',
  ];
  const pose = actionsList[index % actionsList.length];
  return [
    first,
    `人物设定：${person.look}。`,
    `动作与表情（只画第 0 秒起幅，不画运动过程，不改左右站位与主手位置）：${pose}。`,
    `产品与口径：${product.short}，产品外观与包装参考产品实拍图，封面文字保持原样不乱改。`,
    '场景与光线：明亮干净的室内书房直播间，自然光配柔和补光，背景简洁不抢主体，少量天空蓝点缀。',
    `本镜口播文案（给视频配音用，不要把整段文字写进画面）：${narration}。`,
    `分镜说明：共 ${total} 镜的第 ${index + 1} 镜；${product.rule}。`,
    extra ? `补充画面要求：${extra}` : '',
  ].filter(Boolean).join('\n');
}

function buildVideoPrompt({ person, product, index, duration, narration }) {
  return [
    `Seedance 2.5 图生视频，第 ${index + 1} 镜，时长 ${duration} 秒，竖屏 9:16。`,
    '以参考图 1（本镜分镜首帧）为第 0 秒起幅，镜头轻微缓慢推进不摇晃，人物做自然小幅讲解手势与口型变化，不跑跳、不大幅转身。',
    `形象保持：${person.look}；产品保持：${product.short}真实尺寸与手指持握不变，不悬空不变形。`,
    `口播台词：「${narration}」。`,
    `音色要求：${person.audio}。`,
  ].join('\n');
}

const ORAL_GENERIC_LINES4 = Object.freeze([
  '开场用一个大家都有共鸣的问题打招呼，自然引出今天要讲的内容',
  '把第一个核心看点讲清楚，配合手势指向身前的产品',
  '再讲一个细节亮点或使用场景，语气真诚不夸张',
  '最后简单总结好处，给观众一个现在了解的理由',
]);
const ORAL_GENERIC_LINES3 = Object.freeze([
  '开场用一个大家都有共鸣的问题打招呼，自然引出今天要讲的内容',
  '把核心看点和使用场景讲清楚，配合手势展示产品细节',
  '最后简单总结好处，给观众一个现在了解的理由',
]);

function defaultShotsLines(productKey, shots) {
  const arr = shots === 3 ? PRODUCT_LINES3[productKey] : PRODUCT_LINES4[productKey];
  return (arr || PRODUCT_LINES4.cet).slice();
}

export function buildTemplateSpec(rawPreset = 'oral', rawOpts = {}) {
  const opts = rawOpts || {};
  const preset = normalizeKitPreset(rawPreset);
  const knownMap = collectKnownAssets();
  const nodes = [];
  const edges = [];

  if (preset === 'i2v') {
    const ratio = ['9:16', '16:9', '1:1', '4:3', '3:4'].includes(opts.ratio) ? opts.ratio : '9:16';
    const duration = Math.round(clamp(Number(opts.duration) || 10, 4, 30));
    const imagePrompt = String(opts.imagePrompt || opts.prompt || '').trim()
      || '明亮干净的书房场景，人物在画面左侧自然站立，产品放在身前桌上，光线柔和，画面稳定，竖屏构图';
    const videoPrompt = String(opts.videoPrompt || '').trim()
      || '以参考图画面为第 0 秒起幅，人物自然开口讲解并做轻微手势，镜头缓慢推进不摇晃，保持人物服装和产品真实尺寸不变，画面干净稳定。';
    let srcId = '';
    if (opts.fromNodeId || opts.nodeId) {
      const fromNode = (S.doc?.nodes || []).find((n) => n.id === String(opts.fromNodeId || opts.nodeId));
      if (fromNode && getActiveAsset(fromNode)) srcId = fromNode.id;
    }
    if (!srcId) {
      const sel = Array.from(S.sel || []);
      for (const id of sel) {
        const n = (S.doc?.nodes || []).find((x) => x.id === id);
        const a = n ? getActiveAsset(n) : null;
        if (n && a && a.kind !== 'video' && a.kind !== 'audio') { srcId = n.id; break; }
      }
    }
    if (!srcId) {
      nodes.push({
        key: 'i2v_img', kind: 'image', title: '首帧图片 · Seedream 5.5', x: 0, y: 0, w: 300, ratio,
        prompt: imagePrompt, params: { model: 'seedream_5.5', ratio, count: 1 },
        status: 'idle', statusText: '待确认生成',
      });
      srcId = 'i2v_img';
    }
    nodes.push({
      key: 'i2v_video', kind: 'video', title: '图生视频 · Seedance 2.5', x: 420, y: 0, w: 300, ratio,
      prompt: videoPrompt, params: { model: 'seedance_2.5', ratio, duration, count: 1 },
      status: 'idle', statusText: '待确认生成',
    });
    edges.push({ from: srcId, to: 'i2v_video' });
    return { preset, label: '图生视频流转', nodes, edges, submitted: 0 };
  }

  if (preset === 'ab') {
    const ratio = ['9:16', '16:9', '1:1', '4:3', '3:4'].includes(opts.ratio) ? opts.ratio : '9:16';
    let modelA = String(opts.modelA || 'seedream_5.5');
    let modelB = String(opts.modelB || 'seedream_5.0_pro');
    const mAInfo = modelById(modelA);
    const mBInfo = modelById(modelB);
    if (mAInfo && mAInfo.kind && mAInfo.kind !== 'image') modelA = 'seedream_5.5';
    if (mBInfo && mBInfo.kind && mBInfo.kind !== 'image') modelB = 'seedream_5.0_pro';
    let count = Math.round(Number(opts.count) || Number(opts.abCount) || 2);
    if (![1, 2, 3, 4, 6, 8].includes(count)) count = count >= 4 ? 4 : (count >= 2 ? 2 : 1);
    const maxOf = (m) => {
      const info = modelById(m);
      const nums = Array.isArray(info?.counts) ? info.counts.map(Number).filter((n) => n >= 1) : [1, 2, 3, 4, 5, 6, 7, 8];
      return nums.length ? Math.max(...nums) : 8;
    };
    count = Math.max(1, Math.min(count, maxOf(modelA), maxOf(modelB)));
    const pA = String(opts.promptA || '').trim()
      || '晓艳形象参考三视图：奶油立领拉链外套、左胸红字「晓艳英语」、灰条纹内搭；中近景站在画面左侧三分之一处，双手托住四六级大礼盒（拍一发十、年终五折、叠券），礼盒保持产品真实尺寸、手指扣住边缘不悬空，只画第 0 秒起幅，明亮直播间背景。';
    const pB = String(opts.promptB || '').trim()
      || `${pA}\nB 组差异：构图更紧凑、光线更通透，礼盒在画面里占比更醒目，卖点氛围更强。`;
    nodes.push({ key: 'ab_prompt', kind: 'text', title: 'A/B 共用提示词基准', text: pA, x: 0, y: 100, w: 280 });
    nodes.push({
      key: 'ab_a', kind: 'image', title: `A 组 · ${modelById(modelA)?.label || 'Seedream 5.5'}`, x: 400, y: 0, w: 300, ratio,
      prompt: pA, params: { model: modelA, ratio, count },
      status: 'idle', statusText: '待确认生成',
    });
    nodes.push({
      key: 'ab_b', kind: 'image', title: `B 组 · ${modelById(modelB)?.label || modelB}`, x: 780, y: 0, w: 300, ratio,
      prompt: pB, params: { model: modelB, ratio, count },
      status: 'idle', statusText: '待确认生成',
    });
    edges.push({ from: 'ab_prompt', to: 'ab_a' }, { from: 'ab_prompt', to: 'ab_b' });
    return { preset, label: '多版本抽卡对比', nodes, edges, submitted: 0 };
  }

  // 口播分镜流：oral 用自定义人物与产品，其余沿用固定口径预设
  const isOral = preset === 'oral';
  const person = isOral ? {
    key: 'oral',
    name: String(opts.personName || '').trim() || '主讲人',
    look: String(opts.personLook || '').trim() || '人物形象、发型与服装以人物参考图为准，全程保持一致不改样',
    audio: String(opts.audioDesc || '').trim() || '口播音色自然清晰，语速适中，贴合人物身份',
  } : personLookForPreset(preset === 'demuyan' ? 'demuyan' : 'xiaoyan');
  const defaultProd = defaultProductForPreset(preset);
  let productKey = PRODUCT_RULES[normalizeProductKey(opts.product)] ? normalizeProductKey(opts.product) : defaultProd;
  let product = PRODUCT_RULES[productKey];
  if (isOral) {
    productKey = 'custom';
    const pName = String(opts.productName || '').trim() || '产品';
    product = {
      key: 'custom',
      label: '自定义产品',
      short: pName,
      sizeCm: '与产品实拍图一致的原始尺寸比例（不放大、不缩小、不变形）',
      hold: '手指自然托稳或拿住产品边缘，不悬空、不穿模、不挡住关键文字',
      rule: String(opts.productRule || '').trim() || '产品外观、包装与封面文字以产品参考图为准，保持真实比例与原样文字',
    };
  }
  const shots = Number(opts.shots || opts.shotCount) === 3 ? 3 : 4;
  const duration = Math.round(clamp(Number(opts.duration) || 10, 4, 30));
  const extra = String(opts.extraPrompt || '').trim();
  const lines = isOral
    ? (shots === 3 ? ORAL_GENERIC_LINES3 : ORAL_GENERIC_LINES4).slice()
    : defaultShotsLines(productKey, shots);
  if (Array.isArray(opts.lines) && opts.lines.length) {
    for (let i = 0; i < shots; i += 1) {
      const v = String(opts.lines[i] || '').trim();
      if (v) lines[i] = v;
    }
  } else if (typeof opts.linesText === 'string') {
    const arr = opts.linesText.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    for (let i = 0; i < shots; i += 1) if (arr[i]) lines[i] = arr[i];
  }
  const ratio = ['9:16', '16:9', '1:1', '4:3', '3:4'].includes(opts.ratio) ? opts.ratio : '9:16';
  const productRule = String(opts.productRule || '').trim() || product.rule;

  let personRefId = '';
  const existPerson = isOral ? null : findExistingRefNode(`person:${person.key}`);
  if (existPerson) {
    personRefId = existPerson.id;
  } else {
    const matchedSubj = isOral ? null : findSubjectByKeyword(person.name);
    const realAssets = isOral ? [] : subjectImageAssetObjs(matchedSubj, knownMap);
    nodes.push({
      key: 'ref_person', kind: 'image',
      title: isOral ? (person.name === '主讲人' ? '人物参考图' : `人物参考图 · ${person.name}`) : (person.key === 'xiaoyan' ? '晓艳形象1三视图' : '德穆艳（图片9）'),
      x: 0, y: 0, w: 300, ratio: '1:1',
      prompt: person.look,
      assets: realAssets,
      activeAssetId: realAssets[0]?.id || '',
      status: realAssets.length ? 'done' : 'idle',
      statusText: isOral ? '把你的人物三视图或定妆照放进这张卡' : (realAssets.length ? '参考图已就位' : (person.key === 'xiaoyan' ? '把晓艳形象1三视图放进这张卡' : '把图片9放进这张卡')),
    });
    personRefId = 'ref_person';
  }

  let productRefId = '';
  const existProduct = isOral ? null : findExistingRefNode(`product:${productKey}`);
  if (existProduct) {
    productRefId = existProduct.id;
  } else {
    nodes.push({
      key: 'ref_product', kind: 'image', title: isOral ? `产品参考图 · ${product.short}` : `产品图：${product.short}`,
      x: 0, y: 560, w: 300, ratio: '1:1',
      prompt: productRule,
      assets: [],
      status: 'idle',
      statusText: '把产品实拍图放进这张卡',
    });
    productRefId = 'ref_product';
  }

  nodes.push({
    key: 'copy_note', kind: 'text', title: '文案与产品口径',
    x: 0, y: 1120, w: 300,
    text: [
      `【产品口径】${productRule}`,
      `【人物口径】${person.look}`,
      '【每镜口播文案】',
      ...lines.map((l, i) => `第${i + 1}镜：${l}`),
      `【音色口径】${person.audio}`,
      '【分镜规则】分镜图用 Seedream 5.5；第 1 镜为总基准，后一镜第一参考接前一镜分镜，首句写站位、景别、产品真实尺寸与持握承接，只画第 0 秒起幅；视频用 Seedance 2.5。',
    ].join('\n'),
  });

  for (let i = 0; i < shots; i += 1) {
    const k = i + 1;
    nodes.push({
      key: `frame:${k}`,
      kind: 'image',
      title: `第${k}镜分镜 · ${person.name}`,
      x: 420 + i * 360, y: 0, w: 300, ratio,
      prompt: buildShotPrompt({ person, product, index: i, total: shots, narration: lines[i], extra }),
      params: { model: 'seedream_5.5', ratio, count: 1 },
      status: 'idle',
      statusText: '待确认生成',
    });
    nodes.push({
      key: `video:${k}`,
      kind: 'video',
      title: `第${k}镜视频 · Seedance 2.5`,
      x: 420 + i * 360, y: 600, w: 300, ratio,
      prompt: buildVideoPrompt({ person, product, index: i, duration, narration: lines[i] }).replace('竖屏 9:16', `${ratio} 画幅`),
      params: { model: 'seedance_2.5', ratio, duration, count: 1 },
      status: 'idle',
      statusText: '待确认生成',
    });
  }

  // 边的先后就是参考优先级：第 1 镜先接人物与产品，后面每一镜第一参考只接前一镜分镜
  edges.push({ from: personRefId, to: 'frame:1' });
  if (productRefId !== personRefId) edges.push({ from: productRefId, to: 'frame:1' });
  for (let k = 2; k <= shots; k += 1) {
    edges.push({ from: `frame:${k - 1}`, to: `frame:${k}` });
  }
  for (let k = 1; k <= shots; k += 1) {
    edges.push({ from: `frame:${k}`, to: `video:${k}` });
  }

  const label = preset === 'oral' ? '通用口播分镜流' : (preset === 'demuyan' ? '德穆艳口播分镜流' : (preset === 'kaoyan' ? '考研三件套讲解流' : '晓艳口播分镜流'));
  return { preset, label, productKey, shots, nodes, edges, submitted: 0 };
}

export async function insertStoryboardTemplate(presetOrOpts = {}, maybeOpts = {}) {
  const opts = typeof presetOrOpts === 'string'
    ? { ...(maybeOpts || {}), preset: presetOrOpts }
    : { ...(presetOrOpts || {}) };
  if (!S.doc) {
    safeToast('先打开一张画布再铺模板', 'bad');
    return { ok: false, nodes: [], submitted: 0 };
  }
  const spec = buildTemplateSpec(opts.preset || 'oral', opts);
  let added = [];
  if (typeof actionCall('applyTemplate') === 'function') {
    added = await actionCall('applyTemplate', spec.nodes, spec.edges);
  } else {
    const keyMap = new Map();
    for (const raw of spec.nodes) {
      const n = actionCall('addNode', raw.kind || 'image', { ...raw, id: undefined, select: false, history: false });
      if (n) {
        keyMap.set(String(raw.key), n.id);
        added.push(n);
      }
    }
    for (const e of spec.edges) {
      const from = keyMap.get(String(e.from)) || String(e.from);
      const to = keyMap.get(String(e.to)) || String(e.to);
      if (from && to) actionCall('addEdge', from, to);
    }
  }
  safeToast(`已铺好「${spec.label}」骨架，只建了卡片和连线，没有发起生成`, 'ok', 4200);
  return { ok: true, preset: spec.preset, nodes: added || [], count: (added || []).length, submitted: 0 };
}

/* ── 分镜模板选择弹窗 ── */

const KIT_CARDS = Object.freeze([
  { preset: 'oral', title: '通用口播分镜流', desc: '自定义人物与产品参考\n定妆照/三视图 + Seedream 5.5 + Seedance 2.5', icon: 'user' },
  { preset: 'demuyan', title: '德穆艳口播分镜流', desc: '专升本礼盒拍一发八\n阅读 26 讲、解题 27 讲分开单卖', icon: 'user' },
  { preset: 'kaoyan', title: '考研三件套讲解流', desc: '28考研三件套三本书\n三本书尺寸与持握写清楚', icon: 'folder' },
  { preset: 'ab', title: '多版本抽卡对比', desc: 'A/B 两组模型并排抽卡\n张数写纯数字，横评不覆盖旧片', icon: 'grid' },
  { preset: 'i2v', title: '图生视频流转', desc: '参考图直接接视频节点\nSeedance 2.5 横向一条链', icon: 'video' },
]);

function estimateKitNodeCount(preset, shots, prodKey) {
  if (preset === 'ab') return 3;
  if (preset === 'i2v') return 2;
  if (preset === 'oral') return 3 + shots * 2;
  let refNew = 0;
  const pKey = preset === 'demuyan' ? 'demuyan' : 'xiaoyan';
  if (!findExistingRefNode(`person:${pKey}`)) refNew += 1;
  if (!findExistingRefNode(`product:${prodKey || defaultProductForPreset(preset)}`)) refNew += 1;
  return refNew + 1 + shots * 2;
}

export function openStoryboardKit(rawOpts = {}) {
  const opts = (typeof rawOpts === 'string' ? { preset: rawOpts } : { ...(rawOpts || {}) });
  if (opts.autoApply === true || opts.apply === true || opts.insert === true) return insertStoryboardTemplate(opts);

  const initPreset = normalizeKitPreset(opts.preset || 'oral');
  const state = {
    preset: initPreset,
    product: initPreset === 'oral' ? 'custom' : (normalizeProductKey(opts.product) || defaultProductForPreset(initPreset)),
    shots: Number(opts.shots || opts.shotCount) === 3 ? 3 : 4,
    duration: Math.round(clamp(Number(opts.duration) || 10, 4, 30)),
    ratio: ['9:16', '16:9', '1:1', '4:3', '3:4'].includes(opts.ratio) ? opts.ratio : '9:16',
    modelA: 'seedream_5.5',
    modelB: 'seedream_5.0_pro',
    abCount: 2,
    personName: String(opts.personName || '主讲人'),
    productName: String(opts.productName || '产品'),
    personLook: String(opts.personLook || ''),
    audioDesc: String(opts.audioDesc || ''),
  };

  const body = makeEl('div', 'hb-tl-kit-body');
  const grid = makeEl('div', 'hb-tl-kit-grid');
  const editor = makeEl('div', 'hb-tl-kit-editor');

  const cardEls = new Map();
  for (const c of KIT_CARDS) {
    const btn = makeBtn('', `hb-tl-kit-card${c.preset === state.preset ? ' on' : ''}`, 'kit-card', { preset: c.preset });
    const ic = makeEl('span', 'hb-tl-kit-icon');
    ic.innerHTML = icon(c.icon, 22);
    const textWrap = makeEl('span', 'hb-tl-kit-card-text');
    const title = makeEl('span', 'hb-tl-kit-title', c.title);
    const desc = makeEl('span', 'hb-tl-kit-desc', c.desc.replace(/\n/g, '；'));
    textWrap.append(title, desc);
    const countBadge = makeEl('span', 'hb-tl-badge', '');
    countBadge.dataset.role = 'kit-count';
    btn.append(ic, textWrap, countBadge);
    btn.addEventListener('click', () => {
      if (state.preset === c.preset) return;
      state.preset = c.preset;
      state.product = defaultProductForPreset(c.preset);
      renderKitEditor();
      syncKitCards();
    });
    cardEls.set(c.preset, btn);
    grid.appendChild(btn);
  }

  body.append(grid, editor);

  function syncKitCards() {
    cardEls.forEach((el, k) => {
      el.classList.toggle('on', k === state.preset);
      el.setAttribute('aria-pressed', k === state.preset ? 'true' : 'false');
      const b = el.querySelector('[data-role="kit-count"]');
      const shotsForCard = k === state.preset ? state.shots : 4;
      const prodForCard = k === state.preset ? state.product : defaultProductForPreset(k);
      const n = estimateKitNodeCount(k, shotsForCard, prodForCard);
      if (b) b.textContent = `${n} 个节点`;
    });
    const card = grid.closest('.hb-tl-modal');
    if (card) card.dataset.preset = state.preset;
    body.dataset.preset = state.preset;
  }

  function makeChipGroup(items, currentVal, onPick, keyAttr) {
    const row = makeEl('div', 'hb-tl-quick');
    for (const it of items) {
      const val = typeof it === 'object' ? it.value : it;
      const label = typeof it === 'object' ? it.label : String(it);
      const b = makeBtn(label, `hb-tl-chip${String(val) === String(currentVal) ? ' on' : ''}`, 'kit-chip', { [keyAttr]: val });
      b.addEventListener('click', () => {
        row.querySelectorAll('.hb-tl-chip').forEach((x) => x.classList.remove('on'));
        b.classList.add('on');
        onPick(val);
      });
      row.appendChild(b);
    }
    return row;
  }

  function fieldWrap(labelText, control, full) {
    const isFull = full === true || (full !== false && (control.tagName === 'TEXTAREA' || control.tagName === 'SELECT'));
    const f = makeEl('div', `hb-tl-field${isFull ? ' hb-tl-field-full' : ''}`);
    if (labelText) f.appendChild(makeEl('div', 'hb-tl-label', labelText));
    f.appendChild(control);
    return f;
  }

  function renderKitEditor() {
    editor.textContent = '';
    editor.dataset.preset = state.preset;

    if (state.preset === 'i2v') {
      editor.appendChild(fieldWrap('画面比例', makeChipGroup(['9:16', '16:9', '1:1', '4:3', '3:4'], state.ratio, (v) => { state.ratio = String(v); }, 'ratio')));
      editor.appendChild(fieldWrap('视频时长（秒，4~30）', makeChipGroup([4, 5, 10, 15, 20, 30].map((d) => ({ value: d, label: `${d} 秒` })), state.duration, (v) => { state.duration = Number(v); }, 'duration')));
      const imgTa = makeEl('textarea', 'hb-tl-textarea hb-textarea');
      imgTa.rows = 3;
      imgTa.dataset.field = 'i2vImagePrompt';
      imgTa.value = String(opts.imagePrompt || '明亮干净的书房场景，人物在画面左侧自然站立，产品放在身前桌上，光线柔和，画面稳定，竖屏构图');
      editor.appendChild(fieldWrap('首帧画面提示词（没有现成图片时先生首帧，可改）', imgTa));

      const vTa = makeEl('textarea', 'hb-tl-textarea hb-textarea');
      vTa.rows = 3;
      vTa.dataset.field = 'i2vVideoPrompt';
      vTa.value = String(opts.videoPrompt || '以参考图画面为第 0 秒起幅，人物自然开口讲解并做轻微手势，镜头缓慢推进不摇晃，保持人物服装和产品真实尺寸不变，画面干净稳定。');
      editor.appendChild(fieldWrap('视频运动提示词（可改）', vTa));
      editor.appendChild(makeEl('div', 'hb-tl-note', '画布上已选中图片卡时会直接拿它当参考图，没选就铺一张首帧图卡；模型 Seedance 2.5，铺好不自动跑'));
      syncKitCards();
      return;
    }

    if (state.preset === 'ab') {
      const pATa = makeEl('textarea', 'hb-tl-textarea hb-textarea');
      pATa.rows = 3;
      pATa.dataset.field = 'promptA';
      pATa.value = String(opts.promptA || '晓艳形象参考三视图：奶油立领拉链外套、左胸红字「晓艳英语」、灰条纹内搭；中近景站在画面左侧三分之一处，双手托住四六级大礼盒（拍一发十、年终五折、叠券），礼盒保持产品真实尺寸、手指扣住边缘不悬空，只画第 0 秒起幅，明亮直播间背景。');
      editor.appendChild(fieldWrap('A 组提示词（可改）', pATa));

      const pBTa = makeEl('textarea', 'hb-tl-textarea hb-textarea');
      pBTa.rows = 2;
      pBTa.dataset.field = 'promptB';
      pBTa.value = pATa.value;
      editor.appendChild(fieldWrap('B 组提示词（可单独改，默认先和 A 组一样好对照）', pBTa));

      const modelOpts = [
        { value: 'seedream_5.5', label: 'Seedream 5.5' },
        { value: 'seedream_5.0_pro', label: 'Seedream 5.0 Pro' },
        { value: 'seedream_5.0_flash', label: 'Seedream 5.0 Flash' },
        { value: 'seedream_4.5', label: 'Seedream 4.5' },
      ];
      editor.appendChild(fieldWrap('A 组模型', makeChipGroup(modelOpts, state.modelA, (v) => { state.modelA = String(v); }, 'modelA')));
      editor.appendChild(fieldWrap('B 组模型', makeChipGroup(modelOpts, state.modelB, (v) => { state.modelB = String(v); }, 'modelB')));
      editor.appendChild(fieldWrap('每组张数（每版独立累积不丢旧片）', makeChipGroup([1, 2, 4].map((n) => ({ value: n, label: `${n} 张` })), state.abCount, (v) => { state.abCount = Number(v); }, 'abCount')));
      editor.appendChild(fieldWrap('画面比例', makeChipGroup(['9:16', '1:1', '16:9'], state.ratio, (v) => { state.ratio = String(v); }, 'ratio')));
      syncKitCards();
      return;
    }

    if (state.preset === 'oral') {
      const mkInput = (field, val, ph) => {
        const inp = makeEl('input', 'hb-tl-input');
        inp.type = 'text';
        inp.dataset.field = field;
        inp.value = String(val || '');
        inp.placeholder = ph || '';
        return inp;
      };
      editor.appendChild(fieldWrap('主讲人称呼（只写进提示词，不锁具体人物）', mkInput('personName', state.personName, '比如：主讲人、店长、主播'), true));
      editor.appendChild(fieldWrap('人物服装与形象说明（可留空，默认跟随人物参考图）', mkInput('personLook', state.personLook, '比如：米色针织衫、齐肩短发，全程与参考图一致'), true));
      editor.appendChild(fieldWrap('产品名称（写进各镜提示词）', mkInput('productName', state.productName, '比如：英语单词书、保湿面霜、保温杯'), true));

      const gpRule = makeEl('textarea', 'hb-tl-textarea hb-textarea');
      gpRule.rows = 3;
      gpRule.dataset.field = 'productRule';
      gpRule.value = String(opts.productRule || '产品外观、包装与封面文字以产品参考图为准，保持真实比例与原样文字');
      editor.appendChild(fieldWrap('产品与口径说明（可改）', gpRule));

      editor.appendChild(fieldWrap('镜头数', makeChipGroup([
        { value: 3, label: '3 镜' },
        { value: 4, label: '4 镜' },
      ], state.shots, (v) => {
        state.shots = Number(v) === 3 ? 3 : 4;
        const sTa = editor.querySelector('[data-field="shotLines"]');
        if (sTa) sTa.value = (state.shots === 3 ? ORAL_GENERIC_LINES3 : ORAL_GENERIC_LINES4).join('\n');
        syncKitCards();
      }, 'shots'), false));

      editor.appendChild(fieldWrap('视频时长（Seedance 2.5，秒）', makeChipGroup([
        { value: 5, label: '5 秒' },
        { value: 10, label: '10 秒' },
        { value: 15, label: '15 秒' },
        { value: 20, label: '20 秒' },
        { value: 30, label: '30 秒' },
      ], state.duration, (v) => { state.duration = Number(v); }, 'duration'), false));

      const gLines = makeEl('textarea', 'hb-tl-textarea hb-textarea');
      gLines.rows = 6;
      gLines.dataset.field = 'shotLines';
      gLines.value = (Array.isArray(opts.lines) && opts.lines.length ? opts.lines : (state.shots === 3 ? ORAL_GENERIC_LINES3 : ORAL_GENERIC_LINES4)).join('\n');
      editor.appendChild(fieldWrap('每行一镜的口播文案（可改）', gLines));

      const gExtra = makeEl('textarea', 'hb-tl-textarea hb-textarea');
      gExtra.rows = 2;
      gExtra.dataset.field = 'extraPrompt';
      gExtra.value = String(opts.extraPrompt || '');
      gExtra.placeholder = '比如：背景换成书房书架、桌上多一盏暖色台灯（可留空）';
      editor.appendChild(fieldWrap('补充画面要求（可留空）', gExtra));

      editor.appendChild(fieldWrap('口播声线要求（只写声线，不绑定参考音色）', mkInput('audioDesc', state.audioDesc || '口播音色自然清晰，语速适中，贴合人物身份', '比如：声音清亮亲切，语速稍快'), true));

      editor.appendChild(makeEl('div', 'hb-tl-note hb-tl-field-full', '把人物三视图/定妆照放进「人物参考图」卡，产品实拍图放进「产品参考图」卡；分镜图用 Seedream 5.5（第 1 镜总基准、后镜接前镜），视频用 Seedance 2.5'));
      syncKitCards();
      return;
    }

    // 德穆艳 / 考研口播分镜流共用产品口径、镜数、口播文案、补充要求
    const prodRow = makeChipGroup(PRODUCT_KEYS.map((k) => ({ value: k, label: PRODUCT_RULES[k].label })), state.product, (v) => {
      state.product = String(v);
      const rTa = editor.querySelector('[data-field="productRule"]');
      const sTa = editor.querySelector('[data-field="shotLines"]');
      if (rTa) rTa.value = PRODUCT_RULES[state.product].rule;
      if (sTa) sTa.value = defaultShotsLines(state.product, state.shots).join('\n');
    }, 'product');
    editor.appendChild(fieldWrap('产品口径（四六级 / 专升本 / 考研都能选）', prodRow, true));

    const pRule = makeEl('textarea', 'hb-tl-textarea hb-textarea');
    pRule.rows = 3;
    pRule.dataset.field = 'productRule';
    pRule.value = PRODUCT_RULES[state.product].rule;
    editor.appendChild(fieldWrap('产品口径说明（可改）', pRule));

    editor.appendChild(fieldWrap('镜头数', makeChipGroup([
      { value: 3, label: '3 镜' },
      { value: 4, label: '4 镜' },
    ], state.shots, (v) => {
      state.shots = Number(v) === 3 ? 3 : 4;
      const sTa = editor.querySelector('[data-field="shotLines"]');
      if (sTa) sTa.value = defaultShotsLines(state.product, state.shots).join('\n');
      syncKitCards();
    }, 'shots'), false));

    editor.appendChild(fieldWrap('视频时长（Seedance 2.5，秒）', makeChipGroup([
      { value: 5, label: '5 秒' },
      { value: 10, label: '10 秒' },
      { value: 15, label: '15 秒' },
      { value: 20, label: '20 秒' },
      { value: 30, label: '30 秒' },
    ], state.duration, (v) => { state.duration = Number(v); }, 'duration'), false));

    const linesTa = makeEl('textarea', 'hb-tl-textarea hb-textarea');
    linesTa.rows = 7;
    linesTa.dataset.field = 'shotLines';
    linesTa.value = (Array.isArray(opts.lines) && opts.lines.length ? opts.lines : defaultShotsLines(state.product, state.shots)).join('\n');
    editor.appendChild(fieldWrap('每行一镜的口播文案（可改）', linesTa));

    const extraTa = makeEl('textarea', 'hb-tl-textarea hb-textarea');
    extraTa.rows = 3;
    extraTa.dataset.field = 'extraPrompt';
    extraTa.value = String(opts.extraPrompt || '');
    extraTa.placeholder = '比如：背景换成书房书架、桌上多一盏暖色台灯（可留空）';
    editor.appendChild(fieldWrap('补充画面要求（可留空）', extraTa));

    const look = personLookForPreset(state.preset).look;
    const ruleNote = makeEl('div', 'hb-tl-note hb-tl-field-full', `${look}；分镜图 Seedream 5.5，第 1 镜做同场景基准，后一镜第一参考接前一镜分镜，首句写站位、景别、产品真实尺寸与持握承接，只画第 0 秒起幅；视频 Seedance 2.5`);
    editor.appendChild(ruleNote);
    syncKitCards();
  }

  renderKitEditor();

  const collectForm = () => {
    const out = {
      preset: state.preset,
      product: state.product,
      shots: state.shots,
      duration: state.duration,
      ratio: state.ratio,
      modelA: state.modelA,
      modelB: state.modelB,
      count: state.abCount,
    };
    const q = (sel) => editor.querySelector(sel)?.value;
    if (editor.querySelector('[data-field="productRule"]')) out.productRule = q('[data-field="productRule"]');
    if (editor.querySelector('[data-field="shotLines"]')) out.linesText = q('[data-field="shotLines"]');
    if (editor.querySelector('[data-field="extraPrompt"]')) out.extraPrompt = q('[data-field="extraPrompt"]');
    if (editor.querySelector('[data-field="i2vImagePrompt"]')) out.imagePrompt = q('[data-field="i2vImagePrompt"]');
    if (editor.querySelector('[data-field="i2vVideoPrompt"]')) out.videoPrompt = q('[data-field="i2vVideoPrompt"]');
    if (editor.querySelector('[data-field="promptA"]')) out.promptA = q('[data-field="promptA"]');
    if (editor.querySelector('[data-field="promptB"]')) out.promptB = q('[data-field="promptB"]');
    if (editor.querySelector('[data-field="personName"]')) out.personName = q('[data-field="personName"]');
    if (editor.querySelector('[data-field="personLook"]')) out.personLook = q('[data-field="personLook"]');
    if (editor.querySelector('[data-field="productName"]')) out.productName = q('[data-field="productName"]');
    if (editor.querySelector('[data-field="audioDesc"]')) out.audioDesc = q('[data-field="audioDesc"]');
    return out;
  };

  const card = openTlModal({
    cls: 'hb-tl-kit',
    title: '分镜模板套件',
    subtitle: '选一套口径铺到画布上，只铺节点，不扣费',
    width: 760,
    bodyEl: body,
    primaryText: '铺到画布上',
    primaryAct: 'apply-kit',
    footClass: 'hb-tl-kit-foot',
    footNote: '只铺卡片和连线，不会扣费；人物图和产品图直接放进参考卡即可',
    onMount: (c) => {
      c.dataset.preset = state.preset;
      c.querySelector('[data-act="apply-kit"]')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        if (btn.dataset.busy === '1') return;
        btn.dataset.busy = '1';
        try {
          const res = await insertStoryboardTemplate(collectForm());
          if (res && res.ok !== false && c.isConnected) closeModal(c.modalId);
        } catch (err) {
          safeToast(err?.message || '模板铺到画布没成功，再点一次试试', 'bad');
        } finally {
          btn.dataset.busy = '0';
        }
      });
    },
  });
  card.collectKitOptions = collectForm;
  card.applyKit = () => insertStoryboardTemplate(collectForm());
  return card;
}

/* ── 主体库弹窗 ── */

function mosaicNode(assetIds, knownMap) {
  const box = makeEl('div', 'hb-tl-subject-mosaic');
  const ids = (assetIds || []).slice(0, 4);
  if (!ids.length) {
    const empty = makeEl('span', 'hb-tl-mosaic-empty', '待放图');
    empty.style.gridColumn = '1 / -1';
    empty.style.textAlign = 'center';
    empty.style.fontSize = '10px';
    box.appendChild(empty);
    return box;
  }
  for (const id of ids) {
    const im = makeEl('img', 'hb-tl-mosaic-cell');
    im.src = mediaUrl(id);
    im.alt = '';
    im.loading = 'lazy';
    box.appendChild(im);
  }
  return box;
}

function findBuiltinSubjectSeed(kind) {
  const isXy = kind === 'xiaoyan';
  const kw = isXy ? '晓艳' : '德穆艳';
  const saved = findSubjectByKeyword(kw);
  const existNode = findExistingRefNode(isXy ? 'person:xiaoyan' : 'person:demuyan');
  const fallbackIds = existNode
    ? nodeAssets(existNode).filter((a) => a && a.kind !== 'audio').map((a) => String(a.id)).slice(0, 6)
    : [];
  return {
    key: `preset:${kind}`,
    savedId: saved ? String(saved.id) : '',
    role: kind,
    name: saved?.name || (isXy ? '晓艳形象1三视图' : '德穆艳（图片9）'),
    note: saved?.note || (isXy ? '奶油立领拉链外套、左胸红字「晓艳英语」、灰条纹内搭（严格用三视图）' : '德穆艳形象以「图片9」参考图为准'),
    assetIds: saved?.assetIds?.length ? saved.assetIds.map(String).slice(0, 6) : fallbackIds,
    audioId: saved?.audioId ? String(saved.audioId) : '',
    isBuiltin: true,
  };
}

function subjectSeedFromRecord(s) {
  return {
    key: `subj:${s.id}`,
    savedId: String(s.id || ''),
    role: '',
    name: String(s.name || '未命名主体'),
    note: String(s.note || ''),
    assetIds: Array.isArray(s.assetIds) ? s.assetIds.map(String).slice(0, 6) : [],
    audioId: String(s.audioId || ''),
    isBuiltin: false,
  };
}

export function openSubjectModal(rawOpts = {}) {
  const opts = typeof rawOpts === 'string' ? { preset: rawOpts } : { ...(rawOpts || {}) };
  let items = [];
  let selectedKey = '';
  let draft = null;
  let knownMap = collectKnownAssets();
  let deleteArmed = false;
  let deleteTimer = null;

  const body = makeEl('div', 'hb-tl-subject-body');
  const split = makeEl('div', 'hb-tl-split');
  const leftCol = makeEl('div', 'hb-tl-subject-list');
  const listBox = makeEl('div', 'hb-tl-subject-items');
  const newBtn = makeBtn('新建主体', 'hb-tl-btn-ghost hb-soft-btn hb-tl-new-subject', 'new-subject');
  leftCol.append(listBox, newBtn);

  const rightCol = makeEl('div', 'hb-tl-subject-form');
  split.append(leftCol, rightCol);
  body.appendChild(split);

  function buildItems() {
    const subs = Array.isArray(S.subjects) ? S.subjects : [];
    const xy = findBuiltinSubjectSeed('xiaoyan');
    const dmy = findBuiltinSubjectSeed('demuyan');
    const usedIds = new Set([xy.savedId, dmy.savedId].filter(Boolean));
    const out = [xy, dmy];
    for (const s of subs) {
      if (!s || !s.id || usedIds.has(String(s.id))) continue;
      out.push(subjectSeedFromRecord(s));
    }
    return out;
  }

  function renderList() {
    listBox.textContent = '';
    for (const it of items) {
      const row = makeBtn('', `hb-tl-subject-item${it.key === selectedKey ? ' on' : ''}`, 'pick-subject', { subjectKey: it.key });
      if (it.savedId) row.dataset.subjectId = it.savedId;
      row.dataset.roleKey = it.role || '';
      const mosaic = mosaicNode(it.assetIds, knownMap);
      const info = makeEl('div', 'hb-tl-subject-item-info');
      info.appendChild(makeEl('span', 'hb-tl-subject-name', it.name));
      const meta = `${it.assetIds.length} 张参考图${it.audioId ? ' · 已绑参考音频' : ''}`;
      info.appendChild(makeEl('small', 'hb-tl-subject-meta', meta));
      if (it.note) info.appendChild(makeEl('small', 'hb-tl-subject-desc', it.note));
      row.append(mosaic, info);
      row.addEventListener('click', () => selectItem(it.key));
      listBox.appendChild(row);
    }
  }

  function syncDraftFromForm() {
    if (!draft || !rightCol.isConnected) return;
    const n = rightCol.querySelector('[data-field="subjName"]');
    const t = rightCol.querySelector('[data-field="subjNote"]');
    const a = rightCol.querySelector('[data-field="subjAudio"]');
    if (n) draft.name = n.value;
    if (t) draft.note = t.value;
    if (a) draft.audioId = a.value || '';
  }

  function renderForm(keepFormValues = false) {
    if (!draft) return;
    if (keepFormValues) syncDraftFromForm();
    deleteArmed = false;
    rightCol.textContent = '';

    const nameInp = makeEl('input', 'hb-tl-input hb-input');
    nameInp.type = 'text';
    nameInp.maxLength = 40;
    nameInp.dataset.field = 'subjName';
    nameInp.value = draft.name;
    nameInp.addEventListener('input', () => { draft.name = nameInp.value; draft.dirty = true; });
    rightCol.appendChild(fieldBlock('主体名字', nameInp));

    const noteTa = makeEl('textarea', 'hb-tl-textarea hb-textarea');
    noteTa.rows = 3;
    noteTa.dataset.field = 'subjNote';
    noteTa.value = draft.note || '';
    noteTa.placeholder = '比如：米白立领针织外套、深灰直筒裤、齐肩短发';
    noteTa.addEventListener('input', () => { draft.note = noteTa.value; draft.dirty = true; });
    rightCol.appendChild(fieldBlock('形象与服装特征（可改）', noteTa));

    const dropZone = makeEl('div', 'hb-tl-drop hb-tl-field-full', '把三视图或参考图拖进来，或点一下选文件');
    dropZone.style.background = 'var(--hb-blue-soft)';
    dropZone.style.border = '1.5px dashed rgba(0, 158, 250, 0.42)';
    dropZone.style.borderRadius = '12px';
    dropZone.style.padding = '10px 12px';
    dropZone.style.fontSize = '12px';
    dropZone.style.textAlign = 'center';
    dropZone.style.color = 'var(--hb-blue-text)';
    dropZone.style.cursor = 'pointer';
    dropZone.dataset.role = 'subj-drop';
    dropZone.setAttribute('role', 'button');
    dropZone.tabIndex = 0;
    const fileInp = makeEl('input', 'hb-tl-file hidden');
    fileInp.type = 'file';
    fileInp.accept = 'image/*';
    fileInp.multiple = true;
    fileInp.dataset.field = 'subjFile';
    rightCol.append(dropZone, fileInp);

    const doUploadFiles = async (files) => {
      const list = Array.from(files || []).filter(Boolean);
      if (!list.length) return;
      try {
        const assets = await actions.uploadFiles(list, { createNodes: false });
        const ids = (assets || []).map((a) => a && a.id).filter(Boolean).map(String);
        if (!ids.length) { safeToast('这几张图没传成功，换一张再试', 'bad'); return; }
        const next = draft.assetIds.slice();
        for (const id of ids) if (!next.includes(id) && next.length < 6) next.push(id);
        draft.assetIds = next;
        knownMap = collectKnownAssets();
        renderForm(true);
        renderList();
        safeToast(`已加进 ${ids.length} 张参考图，记得点「存进主体库」`, 'ok');
      } catch (err) {
        safeToast(err?.message || '图片上传没成功，再试一次', 'bad');
      }
    };

    dropZone.addEventListener('click', () => fileInp.click());
    dropZone.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInp.click(); }
    });
    fileInp.addEventListener('change', () => doUploadFiles(fileInp.files));
    dropZone.addEventListener('dragover', (e) => { e.preventDefault(); });
    dropZone.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      doUploadFiles(e.dataTransfer?.files);
    });

    // 已选参考图缩略图与移除按钮
    const thumbs = makeEl('div', 'hb-tl-subject-thumbs');
    if (draft.assetIds.length) {
      for (const id of draft.assetIds) {
        const cell = makeEl('div', 'hb-tl-thumb');
        cell.dataset.assetId = id;
        const im = makeEl('img', 'hb-tl-thumb-img');
        im.src = mediaUrl(id);
        im.alt = '';
        const rm = makeBtn('×', 'hb-tl-chip hb-tl-thumb-rm', 'remove-asset', { assetId: id });
        rm.setAttribute('data-remove-asset', id);
        rm.setAttribute('aria-label', '移除这张参考图');
        rm.addEventListener('click', () => {
          draft.assetIds = draft.assetIds.filter((x) => x !== id);
          renderForm(true);
          renderList();
        });
        cell.append(im, rm);
        thumbs.appendChild(cell);
      }
    } else {
      thumbs.appendChild(makeEl('span', 'hb-tl-note', '还没选参考图，可以从下面挑画布上的图，或拖三视图进来'));
    }
    rightCol.appendChild(fieldBlock(`已选参考图（${draft.assetIds.length}/6 张）`, thumbs));

    // 从画布或素材库真实图片里挑参考图
    const picker = makeEl('div', 'hb-tl-asset-pick');
    const candidates = [];
    const seen = new Set();
    for (const a of knownMap.values()) {
      if (!a || !a.id || a.kind === 'video' || a.kind === 'audio') continue;
      const id = String(a.id);
      if (seen.has(id)) continue;
      seen.add(id);
      candidates.push(a);
    }
    for (const a of candidates.slice(0, 12)) {
      const b = makeBtn('', `hb-tl-chip hb-tl-pick-chip${draft.assetIds.includes(String(a.id)) ? ' on' : ''}`, 'add-asset', { assetId: String(a.id) });
      b.setAttribute('data-add-asset', String(a.id));
      const im = makeEl('img', 'hb-tl-pick-img');
      im.src = mediaUrl(a);
      im.alt = '';
      b.append(im, makeEl('span', '', draft.assetIds.includes(String(a.id)) ? '已选' : '+ 加'));
      b.addEventListener('click', () => {
        const id = String(a.id);
        if (draft.assetIds.includes(id)) {
          draft.assetIds = draft.assetIds.filter((x) => x !== id);
        } else {
          if (draft.assetIds.length >= 6) { safeToast('一个主体最多放 6 张参考图，先去掉一张再加', 'bad'); return; }
          draft.assetIds.push(id);
        }
        renderForm(true);
        renderList();
      });
      picker.appendChild(b);
    }
    if (candidates.length) {
      rightCol.appendChild(fieldBlock('点一下就能加 / 减画布或素材库里的图片', picker));
    }

    // 参考音频（只列真实音频素材）
    const audioSel = makeEl('select', 'hb-tl-input hb-input');
    audioSel.dataset.field = 'subjAudio';
    const noneOpt = makeEl('option', '', '不绑参考音频');
    noneOpt.value = '';
    audioSel.appendChild(noneOpt);
    const audios = [];
    for (const a of (S.allAssets || [])) if (a && a.kind === 'audio' && a.id) audios.push(a);
    for (const n of (S.doc?.nodes || [])) {
      for (const a of nodeAssets(n)) if (a && a.kind === 'audio' && a.id && !audios.some((x) => x.id === a.id)) audios.push(a);
    }
    for (const a of audios.slice(0, 30)) {
      const o = makeEl('option', '', String(a.name || `音频 ${a.id.slice(0, 6)}`));
      o.value = String(a.id);
      audioSel.appendChild(o);
    }
    audioSel.value = draft.audioId || '';
    if (audioSel.value !== (draft.audioId || '')) audioSel.value = '';
    audioSel.addEventListener('change', () => { draft.audioId = audioSel.value || ''; draft.dirty = true; renderList(); });
    rightCol.appendChild(fieldBlock('参考音频（可选，不参与直接生视频）', audioSel));

    const applyRow = makeEl('div', 'hb-tl-quick');
    if (draft.savedId) {
      const delBtn = makeBtn('删除主体', 'hb-tl-btn-ghost hb-soft-btn', 'delete-subject');
      delBtn.addEventListener('click', async () => {
        if (!deleteArmed) {
          deleteArmed = true;
          delBtn.textContent = '再点一次确认删除';
          clearTimeout(deleteTimer);
          deleteTimer = setTimeout(() => { deleteArmed = false; delBtn.textContent = '删除主体'; }, 3000);
          return;
        }
        clearTimeout(deleteTimer);
        try {
          await api('/api/subjects/' + encodeURIComponent(draft.savedId), { method: 'DELETE' });
          await refreshSubjectsLocal();
          bus.emit(EV.CANVAS_CHANGED, { structural: false });
          safeToast('主体已删掉，参考图本身还留在素材库里');
          selectItem(buildItems()[0]?.key || '');
        } catch (err) {
          safeToast(err?.message || '删除没成功，稍后再试', 'bad');
        }
      });
      applyRow.appendChild(delBtn);
    }
    rightCol.appendChild(applyRow);
    rightCol.appendChild(makeEl('div', 'hb-tl-note hb-tl-subject-tip', '同一主体保持参考图与服装描述一致；参考音频用于锁定出镜人声线，具体配音可在出片后用配音工具处理'));
  }

  function fieldBlock(labelText, control) {
    const f = makeEl('div', 'hb-tl-field');
    if (labelText) f.appendChild(makeEl('div', 'hb-tl-label', labelText));
    f.appendChild(control);
    return f;
  }

  function highlightList() {
    listBox.querySelectorAll('.hb-tl-subject-item').forEach((el) => {
      const on = el.dataset.subjectKey === selectedKey;
      el.classList.toggle('on', on);
      el.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }

  function selectItem(key) {
    items = buildItems();
    const found = items.find((it) => it.key === key) || items[0] || null;
    if (!found) return;
    selectedKey = found.key;
    draft = { ...found, assetIds: found.assetIds.slice() };
    if (listBox.children.length !== items.length) renderList();
    else highlightList();
    renderForm();
  }

  async function refreshSubjectsLocal() {
    try {
      await actions.refreshSubjects();
    } catch {
      try {
        const data = await api('/api/subjects');
        S.subjects = Array.isArray(data?.subjects) ? data.subjects : S.subjects;
      } catch {}
    }
    items = buildItems();
  }

  newBtn.addEventListener('click', () => {
    selectedKey = '__new__';
    draft = {
      key: '__new__', savedId: '', role: '', name: '', note: '', assetIds: [], audioId: '', isBuiltin: false,
    };
    renderList();
    renderForm();
    setTimeout(() => rightCol.querySelector('[data-field="subjName"]')?.focus(), 30);
  });

  const saveFootHtml = `<button type="button" class="hb-soft-btn hb-tl-btn-ghost" data-act="save-subject">存进主体库</button>`;
  const card = openTlModal({
    cls: 'hb-tl-subject',
    title: '主体库',
    subtitle: '挑选已有主体或自建人物主体，保存后可在分镜流里一键引用；本窗口不会发起生成',
    width: 640,
    bodyEl: body,
    primaryText: '放到画布',
    primaryAct: 'apply-subject',
    extraFootHtml: saveFootHtml,
    footNote: '「放到画布」直接上画布并加入底部参考，「存进主体库」只保存在本机',
    onMount: (c) => {
      c.dataset.modalType = 'subject';
      items = buildItems();
      const wantPreset = String(opts.preset || '').toLowerCase();
      const wantSubjId = String(opts.subjectId || '');
      const firstKey = wantPreset === 'xiaoyan' ? 'preset:xiaoyan'
        : (wantPreset === 'demuyan' || wantPreset === 'demuyan9' ? 'preset:demuyan'
          : (wantSubjId ? `subj:${wantSubjId}` : items[0]?.key));
      selectItem(firstKey);

      actions.refreshSubjects?.().then(() => {
        if (c.isConnected && !draft?.dirty) {
          items = buildItems();
          renderList();
        }
      }).catch(() => {});
      actions.refreshAssets?.().then(() => {
        if (c.isConnected) {
          knownMap = collectKnownAssets();
          renderList();
          if (!draft?.dirty) renderForm(true);
        }
      }).catch(() => {});

      c.querySelector('[data-act="apply-subject"]')?.addEventListener('click', () => {
        applySubjectToCanvas();
      });

      c.querySelector('[data-act="save-subject"]')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        if (btn.dataset.busy === '1' || !draft) return;
        const name = String(rightCol.querySelector('[data-field="subjName"]')?.value || '').trim();
        const note = String(rightCol.querySelector('[data-field="subjNote"]')?.value || '').trim();
        if (!name) {
          safeToast('先给主体起个名字再保存', 'bad');
          rightCol.querySelector('[data-field="subjName"]')?.focus();
          return;
        }
        draft.name = name;
        draft.note = note;
        draft.audioId = rightCol.querySelector('[data-field="subjAudio"]')?.value || '';
        btn.dataset.busy = '1';
        const oldText = btn.textContent;
        btn.textContent = '正在保存…';
        try {
          const bodyPayload = {
            name: draft.name.slice(0, 40),
            note: draft.note.slice(0, 200),
            assetIds: draft.assetIds.slice(0, 6),
            audioId: draft.audioId,
          };
          let saved = null;
          if (draft.savedId) {
            const res = await api('/api/subjects/' + encodeURIComponent(draft.savedId), { method: 'PATCH', body: bodyPayload });
            saved = res?.subject || null;
          } else {
            const res = await api('/api/subjects', { method: 'POST', body: { ...bodyPayload, draft: bodyPayload.assetIds.length === 0 } });
            saved = res?.subject || null;
          }
          if (!saved || !saved.id) throw new Error('主体保存没成功，再点一次试试');
          await refreshSubjectsLocal();
          bus.emit(EV.CANVAS_CHANGED, { structural: false });
          selectItem(`subj:${saved.id}`);
          safeToast('主体已存进主体库', 'ok');
        } catch (err) {
          safeToast(err?.message || '主体保存没成功，稍后再试', 'bad', 6000);
        } finally {
          btn.dataset.busy = '0';
          btn.textContent = oldText;
        }
      });
    },
    onClose: () => { clearTimeout(deleteTimer); },
  });

  async function applySubjectToCanvas() {
    if (!draft) return;
    const nameInp = rightCol.querySelector('[data-field="subjName"]');
    const noteTa = rightCol.querySelector('[data-field="subjNote"]');
    const name = String(nameInp?.value || draft.name || '主体').trim() || '主体';
    const note = String(noteTa?.value || draft.note || '').trim();
    const ids = draft.assetIds.slice(0, 6);
    for (const id of ids) {
      try { M.composer?.addRefAsset?.(id); } catch {}
    }
    if (draft.savedId) {
      try { M.composer?.addSubjectRef?.(draft.savedId); } catch {}
    }
    if (S.doc) {
      const assets = ids.map((id) => assetObjectById(id, knownMap));
      const centerWorld = M.viewport?.screenToWorld
        ? M.viewport.screenToWorld(window.innerWidth / 2, window.innerHeight / 2)
        : { x: 260, y: 300 };
      actions.addNode({
        kind: 'subject',
        title: name.slice(0, 60),
        x: Math.round((centerWorld.x || 260) - 150),
        y: Math.round((centerWorld.y || 300) - 210),
        w: 300,
        h: 420,
        subjectId: draft.savedId || '',
        subjectIds: draft.savedId ? [draft.savedId] : [],
        assets,
        activeAssetId: ids[0] || '',
        prompt: note,
        text: note,
        status: 'idle',
        statusText: assets.length ? '主体参考' : '待补参考图',
      });
      actions.saveNow?.().catch(() => {});
    }
    bus.emit(EV.CANVAS_CHANGED, { structural: false });
    safeToast('已把主体加进底部参考并放上画布，没有发起生成', 'ok');
  }

  card.getSubjectDraft = () => (draft ? { ...draft, assetIds: draft.assetIds.slice() } : null);
  card.applyToCanvas = applySubjectToCanvas;
  return card;
}

/* ── TOOLBAR_ACTION 分发 ── */

function onToolbarAction(payload = {}) {
  const extra = payload.extra || {};
  const rawAction = String(payload.action || payload.tool || '').trim();
  const action = normalizeToolKey(rawAction) || rawAction;
  if (!action) return;
  const node = resolveNode(payload.node || payload.nodeId || extra.nodeId);
  if (!node) {
    safeToast('先选中一张卡片再操作');
    return;
  }
  const asset = resolveSourceAsset(node, payload.assetId || extra.assetId);

  if (TOOL_IDS.includes(action)) {
    if (action === 'edit_image') openTool('edit_image', node, { asset, tier: 'edit_image' });
    else openTool(action, node, { asset });
    return;
  }

  switch (action) {
    case 'fast_edit':
      openTool('fast_edit', node, { asset, tier: 'fast_edit' });
      break;
    case 'regenerate':
      runRegenerate(node);
      break;
    case 'gen_video_from_image':
      genVideoFromImage(node, asset);
      break;
    case 'download':
      downloadAssetForNode(node, asset);
      break;
    case 'preview':
      openLightbox(node, { assetId: asset?.id });
      break;
    case 'to_workbench':
      runToWorkbench(node, asset);
      break;
    default:
      break;
  }
}

/* ── 挂载 M.tools 与初始化（顶层挂载 + initTools 双兼容，幂等不重复绑事件） ── */

const toolsApi = {
  TOOL_IDS,
  TOOL_META,
  openTool,
  openStoryboardKit,
  openSubjectModal,
  openTemplateModal(opts) { return openStoryboardKit(opts); },
  insertStoryboardTemplate,
  insertTemplate: insertStoryboardTemplate,
  buildTemplateSpec,
  buildTemplate: buildTemplateSpec,
  openLightbox,
  closeLightbox,
  closeActiveModal() {
    closeOpenTlModals();
    closeLightbox();
    closeAllModals();
  },
};

let bound = false;
function bindOnce() {
  M.tools = toolsApi;
  if (!M.actions) M.actions = actions;
  if (bound) return;
  bound = true;
  bus.on(EV.TOOLBAR_ACTION, onToolbarAction);
  bus.on(EV.CANVAS_LOADED, () => {
    closeOpenTlModals();
    closeLightbox();
  });
}

bindOnce();

export function initTools() {
  bindOnce();
  return M.tools;
}

export default initTools;
