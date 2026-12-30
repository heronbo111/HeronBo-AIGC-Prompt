/* HeronBo 画布 v2 总装入口：挂载模块、绑定全局控件与快捷键、启动数据加载 */
import { UiPrefs } from './ui-prefs.js';
import {
  S, M, bus, EV, $, $$, icon, esc, loadScriptlessIcons, toast, openModal, showMenu, hideMenus, plainText,
  api, mediaUrl,
} from './core.js';
import * as actions from './actions.js';

M.actions = actions;
let lastPointerClient = null;

function applyTheme(theme, manual = false) {
  const t = theme === 'dark' ? 'dark' : 'light';
  S.theme = t;
  document.documentElement.dataset.theme = t;
  if (manual) UiPrefs.set('theme', t);
  const btn = $('#btnTheme');
  if (btn) btn.innerHTML = icon(t === 'dark' ? 'sun' : 'moon', 16);
  try { M.miaodaDna?.refresh?.(); } catch {}
}

let _lastWbProjectKey = '';
let _followTimer = null;
let _followBusy = false;
let bootInitialReady = false;
let _cspOpen = false;
let _cspFilter = 'all';
let _cspQuery = '';

function wbVersionText(v) {
  const s = String(v || '').trim();
  return (!s || s === '默认版' || s === 'default') ? '' : s;
}

function wbContextKeyOf(ctx) {
  const project = String(ctx?.project || '').trim();
  const dir = String(ctx?.dir || '').trim();
  if (!project && !dir) return '';
  return (dir || project) + '|' + (wbVersionText(ctx?.version) || '');
}

function applyWorkbenchContext(data = {}) {
  const dirStr = String(data.dir || '');
  const dirName = dirStr ? (dirStr.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '') : '';
  S.workbenchContext = {
    project: String(data.project || '') || dirName,
    dir: dirStr,
    version: String(data.version || '默认版'),
    wbOrigin: String(data.wbOrigin || S.workbenchContext?.wbOrigin || ''),
    receivedAt: Date.now(),
  };
  renderWbChip();
  bus.emit('WB_CONTEXT_CHANGED', S.workbenchContext);
  scheduleFollowProject();
}

function renderWbChip() {
  let chip = $('#wbContextChip');
  const inWbFrame = (() => { try { return window.parent !== window; } catch { return true; } })();
  const boundName = String(S.doc?.projectName || '').trim();
  const hasBound = Boolean(String(S.doc?.projectId || '').trim() || boundName);
  const wbProj = String(S.workbenchContext?.project || '').trim();
  const show = Boolean(inWbFrame || wbProj || S.workbenchContext?.wbOrigin || hasBound);
  if (!show) { if (chip) chip.remove(); return; }

  if (!chip) {
    chip = document.createElement('div');
    chip.id = 'wbContextChip';
    chip.className = 'hb-wb-chip';
    chip.innerHTML = icon('folder', 14);
    const mainBtn = document.createElement('button');
    mainBtn.type = 'button';
    mainBtn.className = 'hb-wb-chip-main';
    mainBtn.title = '查看画布列表或修改项目关联';
    const txt = document.createElement('span');
    txt.className = 'hb-wb-chip-txt';
    mainBtn.appendChild(txt);
    mainBtn.addEventListener('click', (e) => { e.stopPropagation(); openCanvasSwitchPanel(true); });
    chip.appendChild(mainBtn);

    const quickBtn = document.createElement('button');
    quickBtn.type = 'button';
    quickBtn.id = 'btnQuickBindWb';
    quickBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!S.doc || !S.workbenchContext?.project) return;
      quickBtn.disabled = true;
      try { await actions.bindCanvasToProject(S.doc.id, S.workbenchContext); } catch (err) { toast(plainText(err.message || '关联没成功'), 'bad'); }
      finally { quickBtn.disabled = false; }
      renderWbChip();
    });
    chip.appendChild(quickBtn);

    const importBtn = document.createElement('button');
    importBtn.type = 'button';
    importBtn.id = 'btnImportToWb';
    importBtn.textContent = '收进项目';
    importBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      actions.importToWorkbench();
    });
    chip.appendChild(importBtn);
    document.body.appendChild(chip);
  }

  const verTxt = wbVersionText(S.doc?.version);
  const verSuffix = verTxt ? (' · ' + verTxt) : '';
  let label = '';
  let mismatch = false;
  if (hasBound) {
    const bName = boundName || '当前项目';
    mismatch = Boolean(wbProj && boundName && wbProj !== boundName);
    label = mismatch ? ('这张属于「' + bName + '」') : ('已关联：' + bName + verSuffix);
    chip.title = mismatch
      ? ('这张画布关联的是项目「' + bName + '」，工作台当前项目是「' + wbProj + '」。点这里可切换画布或改关联。')
      : ('这张画布已关联项目「' + bName + '」。点这里可切换画布或取消关联。');
  } else {
    label = wbProj ? '未关联项目' : '自由画布 · 未关联项目';
    chip.title = wbProj
      ? ('这张画布还没关联项目。点右边「关联」放进当前项目「' + wbProj + '」，或点文字切换别的画布。')
      : '这张画布还没关联项目（自由画布）。点这里查看画布列表。';
  }
  chip.dataset.mismatch = mismatch ? '1' : '0';
  const txt = chip.querySelector('.hb-wb-chip-txt');
  if (txt) txt.textContent = label;

  const quickBtn = $('#btnQuickBindWb');
  if (quickBtn) {
    const showQuick = Boolean(!hasBound && wbProj && S.doc);
    quickBtn.style.display = showQuick ? '' : 'none';
    if (showQuick) {
      quickBtn.textContent = '关联';
      quickBtn.title = '把当前这张画布关联到工作台项目「' + wbProj + '」';
    }
  }
  const importBtn = $('#btnImportToWb');
  if (importBtn) importBtn.title = wbProj ? ('把选中的图片/视频放进项目「' + wbProj + '」') : '把选中的图片/视频放进工作台项目（先在工作台选项目）';
}

function isCanvasSwitchOpen() {
  const pop = $('#canvasSwitchPop');
  return Boolean(pop && !pop.classList.contains('hidden'));
}

function closeCanvasSwitchPanel() {
  const pop = $('#canvasSwitchPop');
  if (pop) pop.classList.add('hidden');
  _cspOpen = false;
  $('#btnCanvasSwitch')?.classList.remove('active');
  $('#btnCanvasSwitch')?.setAttribute('aria-expanded', 'false');
}

function fmtRelTime(ts) {
  const t = Number(ts) || 0;
  if (!t) return '';
  const diff = Math.max(0, Date.now() - t);
  const m = Math.floor(diff / 60000);
  if (m < 1) return '刚刚';
  if (m < 60) return m + ' 分钟前';
  const h = Math.floor(m / 60);
  if (h < 24) return h + ' 小时前';
  const d = Math.floor(h / 24);
  if (d < 30) return d + ' 天前';
  const dt = new Date(t);
  return (dt.getMonth() + 1) + '月' + dt.getDate() + '日';
}

function ensureCanvasSwitchDom() {
  let pop = $('#canvasSwitchPop');
  if (pop) return pop;
  pop = document.createElement('div');
  pop.id = 'canvasSwitchPop';
  pop.className = 'hb-canvas-pop hidden';
  pop.setAttribute('role', 'dialog');
  pop.setAttribute('aria-label', '画布列表与项目关联');
  pop.innerHTML = `
    <div class="hb-csp-head"><span>画布与项目</span><span class="hb-csp-head-sub" id="cspCountHint"></span></div>
    <div class="hb-csp-proj-slot"><div id="cspProjWrap"></div></div>
    <div class="hb-csp-mid">
      <div class="hb-csp-tabs" id="cspTabs"></div>
      <input id="cspSearch" class="hb-csp-input hb-csp-search-full" type="text" placeholder="搜画布名或项目名">
      <div class="hb-csp-list" id="cspList"></div>
    </div>
    <div class="hb-csp-foot-new">
      <label class="hb-csp-check" id="cspNewBindWrap" style="display:none">
        <input type="checkbox" id="cspNewBind" checked><span id="cspNewBindLabel"></span>
      </label>
      <div class="hb-csp-newrow">
        <input id="cspNewTitle" class="hb-csp-input" type="text" maxlength="60" placeholder="新画布名字（留空自动起名）">
        <button type="button" class="hb-csp-btn primary" id="cspBtnCreate">${icon('plus', 14)} 新建</button>
      </div>
    </div>`;

  pop.addEventListener('pointerdown', (e) => e.stopPropagation());
  pop.addEventListener('error', (e) => {
    const m = e.target;
    if (!m || (m.tagName !== 'IMG' && m.tagName !== 'VIDEO')) return;
    const thumbBox = m.closest('.hb-csp-thumb');
    if (thumbBox) thumbBox.innerHTML = icon('layers', 17);
  }, true);
  pop.addEventListener('click', async (e) => {
    const tabBtn = e.target.closest('[data-csp-tab]');
    if (tabBtn) { _cspFilter = tabBtn.dataset.cspTab; renderCanvasSwitchPanel(); return; }
    if (e.target.closest('#cspBtnCreate')) { await createCanvasFromPanel(); return; }
    const actBtn = e.target.closest('[data-csp-act]');
    if (actBtn) {
      e.stopPropagation();
      const act = actBtn.dataset.cspAct;
      const row = actBtn.closest('[data-csp-id]');
      const id = row ? row.dataset.cspId : (S.doc && S.doc.id);
      try {
        if (act === 'open' && id) {
          closeCanvasSwitchPanel();
          if (!S.doc || S.doc.id !== id) await actions.openCanvas(id);
          return;
        }
        if (act === 'rename' && id) {
          const item = (S.canvases || []).find((c) => c.id === id);
          const curTitle = (S.doc && S.doc.id === id && S.doc.title) || (item && item.title) || '';
          const next = await promptCanvasRename(curTitle);
          if (next && next !== curTitle) {
            await actions.renameCanvas(next, id);
            toast('名字改好了', 'ok', 1800);
          }
          if (isCanvasSwitchOpen()) renderCanvasSwitchPanel();
          return;
        }
        if (act === 'dup' && id) {
          closeCanvasSwitchPanel();
          await actions.duplicateCanvas(id);
          return;
        }
        if (act === 'del' && id) {
          const done = await actions.deleteCanvas(id);
          if (done && isCanvasSwitchOpen()) renderCanvasSwitchPanel();
          return;
        }
        if (act === 'bind-wb' && S.doc) {
          const res = await actions.bindCanvasToProject(S.doc.id, S.workbenchContext);
          if (res && res.ok) UiPrefs.set('followProject', true);
          if (isCanvasSwitchOpen()) renderCanvasSwitchPanel();
          return;
        }
        if (act === 'goto-wb-canvas') {
          closeCanvasSwitchPanel();
          await actions.openProjectCanvas(S.workbenchContext, { focusActive: false });
          return;
        }
        if (act === 'unbind' && S.doc) {
          await actions.unbindCanvasProject(S.doc.id);
          UiPrefs.set('followProject', false);
          if (isCanvasSwitchOpen()) renderCanvasSwitchPanel();
          return;
        }
      } catch (err) {
        toast(plainText((err && err.message) || '操作没成功'), 'bad');
      }
      return;
    }
  });

  pop.addEventListener('change', (e) => {
    if (e.target && e.target.id === 'cspFollow') {
      UiPrefs.set('followProject', Boolean(e.target.checked));
      renderCanvasSwitchPanel();
    }
  });
  pop.addEventListener('input', (e) => {
    if (e.target && e.target.id === 'cspSearch') {
      _cspQuery = e.target.value || '';
      renderCspListOnly();
    }
  });
  pop.addEventListener('keydown', (e) => {
    if (e.target && e.target.id === 'cspNewTitle' && e.key === 'Enter') {
      e.preventDefault();
      createCanvasFromPanel().catch((err) => toast(plainText(err.message || '新建没成功'), 'bad'));
    }
  });

  document.addEventListener('pointerdown', (e) => {
    if (!isCanvasSwitchOpen()) return;
    if (e.target.closest('#canvasSwitchPop') || e.target.closest('#btnCanvasSwitch') || e.target.closest('#wbContextChip')) return;
    closeCanvasSwitchPanel();
  }, true);
  window.addEventListener('resize', () => { if (isCanvasSwitchOpen()) closeCanvasSwitchPanel(); });

  document.body.appendChild(pop);
  return pop;
}

function openCanvasSwitchPanel(focusProject = false) {
  const pop = ensureCanvasSwitchDom();
  const willOpen = pop.classList.contains('hidden');
  if (!willOpen && !focusProject) { closeCanvasSwitchPanel(); return; }
  closeMenusOtherThanSwitch();
  pop.classList.remove('hidden');
  _cspOpen = true;
  $('#btnCanvasSwitch')?.classList.add('active');
  $('#btnCanvasSwitch')?.setAttribute('aria-expanded', 'true');
  positionCanvasSwitchPop();
  actions.refreshCanvases().catch(() => {}).finally(() => {
    if (isCanvasSwitchOpen()) renderCanvasSwitchPanel();
  });
  renderCanvasSwitchPanel();
  if (!focusProject) setTimeout(() => { $('#cspSearch')?.focus(); }, 30);
}

function closeMenusOtherThanSwitch() {
  const ctx = $('#ctxMenu');
  if (ctx) ctx.innerHTML = '';
  $('#addMenu')?.classList.add('hidden');
  $('#mentionMenu')?.classList.add('hidden');
}

function positionCanvasSwitchPop() {
  const pop = $('#canvasSwitchPop');
  const anchor = $('#btnCanvasSwitch') || $('#topbar');
  if (!pop || !anchor) return;
  const r = anchor.getBoundingClientRect();
  const top = $('#topbar') ? ($('#topbar').getBoundingClientRect().bottom + 8) : (r.bottom + 8);
  const w = Math.min(412, window.innerWidth - 24);
  let left = Math.round(r.left);
  if (left + w > window.innerWidth - 12) left = Math.max(12, window.innerWidth - w - 12);
  pop.style.top = Math.max(12, Math.round(top)) + 'px';
  pop.style.left = Math.max(12, left) + 'px';
}

function renderCspProjCard() {
  const wrap = $('#cspProjWrap');
  if (!wrap) return;
  const doc = S.doc;
  const boundName = String(doc?.projectName || '').trim();
  const hasBound = Boolean(String(doc?.projectId || '').trim() || boundName);
  const wbProj = String(S.workbenchContext?.project || '').trim();
  const follow = UiPrefs.get('followProject', true) !== false;
  const verTxt = wbVersionText(doc?.version);
  const curMatchesWb = hasBound && wbProj && (boundName === wbProj || !boundName);

  const lines = [];
  if (doc) {
    lines.push(hasBound
      ? '当前画布已关联：<b>' + esc(boundName || '当前项目') + '</b>' + (verTxt ? ' · ' + esc(verTxt) : '')
      : '当前画布：<b>未关联项目</b>（自由画布，不会被自动切走）');
  }
  lines.push(wbProj
    ? '工作台当前项目：<b>' + esc(wbProj) + '</b>'
    : '工作台当前还没选项目（在工作台左侧选好项目后，画布可自动跟着切）');

  const acts = [];
  if (wbProj && (!hasBound || !curMatchesWb)) {
    acts.push('<button type="button" class="hb-csp-btn primary" data-csp-act="bind-wb">关联当前画布到「' + esc(wbProj) + '」</button>');
    acts.push('<button type="button" class="hb-csp-btn" data-csp-act="goto-wb-canvas">切到该项目的画布</button>');
  } else if (hasBound) {
    acts.push('<button type="button" class="hb-csp-btn" data-csp-act="unbind">取消关联（变自由画布）</button>');
  } else if (!wbProj) {
    acts.push('<span style="font-size:11.5px;color:var(--md-ink3,var(--text-3))">去工作台左边点选一个项目，再回来点「关联」</span>');
  }

  wrap.innerHTML = `
    <div class="hb-csp-projcard">
      <div class="hb-csp-proj-top">
        <span>项目关联</span>
        <label class="hb-csp-switch" title="工作台切换项目时，自动切到该项目对应的画布"><input type="checkbox" id="cspFollow" ${follow ? 'checked' : ''}>跟随工作台项目</label>
      </div>
      ${lines.map((l) => `<div class="hb-csp-proj-line">${l}</div>`).join('')}
      ${acts.length ? `<div class="hb-csp-proj-actions">${acts.join('')}</div>` : ''}
    </div>`;

  const newBindWrap = $('#cspNewBindWrap');
  const newBindLabel = $('#cspNewBindLabel');
  if (newBindWrap && newBindLabel) {
    newBindWrap.style.display = wbProj ? '' : 'none';
    newBindLabel.textContent = '新建的画布关联到当前项目「' + wbProj + '」';
  }
}

const _cspThumbCache = new Map();
let _cspThumbJob = 0;

function cspThumbMarkup(t) {
  if (!t || !t.src) return icon('layers', 17);
  if (t.kind === 'video') return `<video src="${esc(t.src)}" muted playsinline preload="metadata"></video>`;
  return `<img src="${esc(t.src)}" loading="lazy" draggable="false" alt="">`;
}

function cspCoverFromDoc(doc) {
  const nodes = Array.isArray(doc?.nodes) ? doc.nodes : [];
  for (const n of nodes) {
    for (const a of n.assets || []) {
      if (a && a.id && a.kind !== 'video' && a.kind !== 'audio') return { kind: 'img', src: mediaUrl(a.id) };
    }
  }
  for (const n of nodes) {
    for (const a of n.assets || []) {
      if (a && a.kind === 'video' && (a.coverId || a.previewId)) return { kind: 'img', src: mediaUrl(a.coverId || a.previewId) };
    }
  }
  for (const n of nodes) {
    for (const a of n.assets || []) {
      if (a && a.id && a.kind === 'video') return { kind: 'video', src: mediaUrl(a.id) };
    }
  }
  for (const n of nodes) {
    if (n && n.kind === 'image' && n.activeAssetId) return { kind: 'img', src: mediaUrl(n.activeAssetId) };
  }
  return null;
}

function applyCspThumbToRow(id, updatedAt, t) {
  if (!t || !isCanvasSwitchOpen()) return;
  const listEl = $('#cspList');
  if (!listEl) return;
  const row = Array.from(listEl.querySelectorAll('[data-csp-id]')).find((r) => r.dataset.cspId === id);
  if (!row || String(row.dataset.updated || '') !== String(updatedAt || '')) return;
  const box = row.querySelector('.hb-csp-thumb');
  if (box) box.innerHTML = cspThumbMarkup(t);
}

async function hydrateCspThumbs(items) {
  const job = ++_cspThumbJob;
  const pending = items.filter((c) => c && c.id && !c.cover && Number(c.nodeCount) > 0).slice(0, 12);
  for (const c of pending) {
    const key = `${c.id}@${c.updatedAt || 0}`;
    if (_cspThumbCache.has(key)) {
      applyCspThumbToRow(c.id, c.updatedAt, _cspThumbCache.get(key));
      continue;
    }
    try {
      const res = await api('/api/canvases/' + encodeURIComponent(c.id));
      const t = cspCoverFromDoc(res && (res.canvas || res));
      _cspThumbCache.set(key, t);
      if (job !== _cspThumbJob) continue;
      applyCspThumbToRow(c.id, c.updatedAt, t);
    } catch {
      _cspThumbCache.set(key, null);
    }
  }
}

function renderCspListOnly() {
  const listEl = $('#cspList');
  if (!listEl) return;
  const curId = S.doc?.id || '';
  const q = _cspQuery.trim().toLowerCase();
  const wbProj = String(S.workbenchContext?.project || '').trim();
  let items = Array.isArray(S.canvases) ? S.canvases.slice() : [];
  if (_cspFilter === 'project' && wbProj) {
    items = items.filter((c) => (c.projectName && c.projectName === wbProj) || (c.title && (c.title === wbProj || c.title.startsWith(wbProj + ' ·'))));
  }
  if (q) {
    items = items.filter((c) => String(c.title || '').toLowerCase().includes(q) || String(c.projectName || '').toLowerCase().includes(q));
  }
  const hint = $('#cspCountHint');
  if (hint) hint.textContent = '共 ' + (S.canvases || []).length + ' 张';

  if (!items.length) {
    listEl.innerHTML = '<div class="hb-csp-empty">' + (q ? '没找到名字里带「' + esc(_cspQuery.trim()) + '」的画布' : '这一栏还没有画布，下方输入名字点「新建」就能建一张') + '</div>';
    return;
  }
  listEl.innerHTML = items.map((c) => {
    const pname = String(c.projectName || '').trim();
    const tag = pname
      ? '<span class="hb-csp-tag" title="所属项目：' + esc(pname) + '">' + esc(pname) + '</span>'
      : '<span class="hb-csp-tag free">自由画布</span>';
    const thumb = cspThumbMarkup(c.cover ? { kind: 'img', src: mediaUrl(c.cover) } : null);
    return `<div class="hb-csp-item${c.id === curId ? ' cur' : ''}" data-csp-id="${esc(c.id)}" data-updated="${esc(String(c.updatedAt || 0))}" data-csp-row="1">
      <div class="hb-csp-thumb" data-csp-act="open">${thumb}</div>
      <div class="hb-csp-item-main" data-csp-act="open" style="cursor:pointer">
        <div class="hb-csp-item-title"><span class="hb-csp-item-name">${esc(c.title || '未命名画布')}</span>${c.id === curId ? '<span class="hb-csp-cur-pill">当前</span>' : ''}</div>
        <div class="hb-csp-item-sub">${tag}<span>${Number(c.nodeCount) || 0} 个节点 · ${esc(fmtRelTime(c.updatedAt))}</span></div>
      </div>
      <div class="hb-csp-item-acts">
        <button type="button" class="hb-csp-iconbtn" data-csp-act="rename" title="重命名这张画布">${icon('edit', 14)}</button>
        <button type="button" class="hb-csp-iconbtn" data-csp-act="dup" title="复制一张副本">${icon('copy', 14)}</button>
        <button type="button" class="hb-csp-iconbtn danger" data-csp-act="del" title="删掉这张画布">${icon('trash', 14)}</button>
      </div>
    </div>`;
  }).join('');
  hydrateCspThumbs(items);
}

function renderCanvasSwitchPanel() {
  if (!isCanvasSwitchOpen()) return;
  renderCspProjCard();
  const tabs = $('#cspTabs');
  if (tabs) {
    const wbProj = String(S.workbenchContext?.project || '').trim();
    if (!wbProj && _cspFilter === 'project') _cspFilter = 'all';
    tabs.innerHTML = `<button type="button" class="hb-csp-tab ${_cspFilter === 'all' ? 'active' : ''}" data-csp-tab="all">全部画布</button>`
      + (wbProj ? `<button type="button" class="hb-csp-tab ${_cspFilter === 'project' ? 'active' : ''}" data-csp-tab="project">当前项目</button>` : '');
  }
  renderCspListOnly();
}

async function createCanvasFromPanel() {
  const input = $('#cspNewTitle');
  const bindCb = $('#cspNewBind');
  let title = String(input?.value || '').trim().slice(0, 60);
  const wbProj = String(S.workbenchContext?.project || '').trim();
  const doBind = Boolean(bindCb && bindCb.checked && wbProj);
  if (!title) title = doBind ? (wbProj + ' 新画布') : '未命名画布';
  let meta = {};
  if (doBind) {
    const info = await actions.resolveProjectInfo(S.workbenchContext);
    meta = { projectId: info.projectId, projectName: info.projectName, version: info.version };
  }
  if (input) input.value = '';
  closeCanvasSwitchPanel();
  await actions.createCanvas(title, meta);
  toast('已新建画布', 'ok', 2000);
}

function promptCanvasRename(curTitle) {
  return new Promise((resolve) => {
    const wrap = document.createElement('div');
    wrap.innerHTML = `<label class="hb-csp-field-label" for="cspRenameInput">画布名称</label><input id="cspRenameInput" class="hb-csp-input" type="text" maxlength="60" style="width:100%;height:38px;box-sizing:border-box">`;
    let done = false;
    const finish = (val) => { if (!done) { done = true; resolve(val); } };
    const card = openModal({
      title: '重命名画布',
      width: 420,
      bodyEl: wrap,
      footerHtml: `<button type="button" class="hb-soft-btn" data-close-modal style="height:36px;padding:0 18px">取消</button><button type="button" class="hb-primary-btn" id="cspRenameOk">保存名字</button>`,
      onMount: (el) => {
        const inp = el.querySelector('#cspRenameInput');
        if (inp) {
          inp.value = curTitle || '';
          setTimeout(() => { inp.focus(); inp.select(); }, 40);
          inp.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              const v = String(inp.value || '').trim();
              finish(v || null);
              card.closeModal();
            }
          });
        }
        el.querySelector('#cspRenameOk')?.addEventListener('click', () => {
          const v = String(inp?.value || '').trim();
          finish(v || null);
          card.closeModal();
        });
      },
      onClose: () => finish(null),
    });
  });
}

function scheduleFollowProject() {
  if (_followTimer) clearTimeout(_followTimer);
  _followTimer = setTimeout(() => { _followTimer = null; followWorkbenchProject(); }, 380);
}

async function followWorkbenchProject() {
  if (!bootInitialReady) return;
  if (!UiPrefs.get('followProject', true)) return;
  const ctx = S.workbenchContext || {};
  const wbProj = String(ctx.project || '').trim();
  const key = wbContextKeyOf(ctx);
  if (!wbProj || !key || key === _lastWbProjectKey) return;
  if (_followBusy) { scheduleFollowProject(); return; }
  _lastWbProjectKey = key;
  _followBusy = true;
  try {
    await actions.openProjectCanvas({ project: wbProj, dir: ctx.dir || '', version: ctx.version || '' }, { focusActive: false });
    toast('已跟随工作台切到项目「' + wbProj + '」的画布', 'info', 2400);
  } catch (err) {
    console.warn('跟随工作台项目切换画布没成功', err);
  } finally {
    _followBusy = false;
  }
  renderWbChip();
}

function renderNativePill(st) {
  const pill = $('#nativeStatusPill');
  if (!pill) return;
  const txt = $('.hb-native-text', pill) || pill.querySelector('span:last-child');
  const label = st.mock
    ? '演示模式 · 不扣费'
    : st.ok
      ? (st.freeCount !== null && st.freeCount !== undefined ? `已连豆包 · 免费视频剩 ${st.freeCount}` : '已连豆包 · 可直接生成')
      : (st.state === 'checking' ? '正在连接豆包…' : '没连上豆包 · 点我重试');
  if (txt) txt.textContent = label;
  pill.dataset.state = st.mock ? 'mock' : (st.ok ? 'ok' : 'bad');
  pill.title = st.message || label;
}

function syncPanelDom(preferred = {}) {
  const entries = [
    { key: 'leftOpen', el: '#assetsDrawer', btn: '#btnAssetsPanel', cls: 'hb-left-open' },
    { key: 'rightOpen', el: '#inspectorDrawer', btn: '#btnInspectorPanel', cls: 'hb-right-open' },
    { key: 'agentOpen', el: '#agentPanel', btn: '#btnAgent', cls: 'hb-agent-open' },
  ];
  for (const item of entries) {
    const el = $(item.el);
    if (preferred && typeof preferred[item.key] === 'boolean') {
      S[item.key] = preferred[item.key];
      if (el) el.classList.toggle('hidden', !S[item.key]);
    } else {
      S[item.key] = el ? !el.classList.contains('hidden') : Boolean(S[item.key]);
    }
    document.body.classList.toggle(item.cls, Boolean(S[item.key]));
    $(item.btn)?.classList.toggle('active', Boolean(S[item.key]));
  }
}

function toggleLeftDrawer(force) {
  S.leftOpen = force !== undefined ? Boolean(force) : !S.leftOpen;
  syncPanelDom({ leftOpen: S.leftOpen });
  bus.emit(EV.PANEL_CHANGED, { leftOpen: S.leftOpen, rightOpen: S.rightOpen, assetsTab: S.assetsTab, agentOpen: S.agentOpen });
  if (S.leftOpen) M.panels?.renderAssets?.();
}

function toggleRightDrawer(force) {
  S.rightOpen = force !== undefined ? Boolean(force) : !S.rightOpen;
  syncPanelDom({ rightOpen: S.rightOpen });
  bus.emit(EV.PANEL_CHANGED, { leftOpen: S.leftOpen, rightOpen: S.rightOpen, assetsTab: S.assetsTab, agentOpen: S.agentOpen });
  if (S.rightOpen) {
    M.panels?.renderInspector?.();
    M.panels?.renderTasks?.();
  }
}

function setTool(tool, savePref = true) {
  S.tool = tool === 'hand' ? 'hand' : 'select';
  $('#railSelect')?.classList.toggle('active', S.tool === 'select');
  $('#railHand')?.classList.toggle('active', S.tool === 'hand');
  const vp = $('#viewport');
  if (vp) vp.style.cursor = S.tool === 'hand' ? 'grab' : 'default';
  if (savePref) UiPrefs.set('tool', S.tool);
}

function triggerFilePick(mode = 'canvas') {
  const input = $('#fileInput');
  if (!input) return;
  input.dataset.mode = mode;
  input.value = '';
  input.click();
}

function renderEmptyTemplates() {
  const box = $('#emptyTemplates');
  if (!box || box.dataset.ready === '1') return;
  box.dataset.ready = '1';
  const cards = [
    { key: 'oral', iconName: 'film', title: '通用口播分镜流', desc: '人物参考 + 产品图 → Seedream 5.5 分镜 → Seedance 2.5 出片' },
    { key: 'i2v', iconName: 'video', title: '图生视频流转', desc: '上传一张图拉出视频节点，连线即参考' },
    { key: 'ab', iconName: 'layers', title: '多版本抽卡对比', desc: '同一句提示词并排跑出多张，挑最满意的那一版' },
  ];
  box.innerHTML = cards.map((c) => `
    <button type="button" class="hb-template-card" data-kit="${c.key}">
      <span class="hb-template-ic">${icon(c.iconName, 20)}</span>
      <span class="hb-template-txt"><strong>${c.title}</strong><small>${c.desc}</small></span>
      <span class="hb-template-arrow">${icon('chevronRight', 16)}</span>
    </button>`).join('') + `
    <button type="button" class="hb-template-card" data-blank="1">
      <span class="hb-template-ic">${icon('plus', 20)}</span>
      <span class="hb-template-txt"><strong>先建一张空白图卡</strong><small>自己在下方输入框写提示词，想加再连</small></span>
      <span class="hb-template-arrow">${icon('chevronRight', 16)}</span>
    </button>`;
  box.addEventListener('click', (e) => {
    const kitBtn = e.target.closest('[data-kit]');
    if (kitBtn) {
      const k = kitBtn.dataset.kit;
      if (M.tools?.openStoryboardKit) M.tools.openStoryboardKit({ preset: k });
      else M.tools?.openStoryboardKit?.();
      return;
    }
    if (e.target.closest('[data-blank]')) {
      actions.addNode('image', { title: '新图片' });
    }
  });
}

function updateEmptyVisibility() {
  const el = $('#emptyState');
  if (!el) return;
  const hasNodes = Boolean(S.doc && S.doc.nodes && S.doc.nodes.length > 0);
  el.classList.toggle('hidden', hasNodes);
}

function isEditingTarget(target) {
  if (!target) return false;
  const tag = String(target.tagName || '').toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable === true;
}

// 判断弹窗、灯箱或对比浮层是否还开着（口径与 viewport.js 的 isModalOpen 保持一致）
function hasVisibleModalLayer() {
  const nodes = document.querySelectorAll('.hb-modal-backdrop, .hb-tl-backdrop, .hb-cmp, .hb-lightbox');
  for (const el of nodes) {
    if (!el.classList.contains('hidden') && getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().height > 0) return true;
  }
  return false;
}

function hasVisibleCanvasMenu() {
  const ctx = $('#ctxMenu');
  if (ctx && ctx.children.length > 0) return true;
  if (isCanvasSwitchOpen()) return true;
  const add = $('#addMenu');
  return Boolean(add && !add.classList.contains('hidden') && getComputedStyle(add).display !== 'none');
}

function bindTopbar() {
  const swBtn = $('#btnCanvasSwitch');
  if (swBtn) {
    swBtn.innerHTML = icon('layers', 14) + '<span>画布</span>' + icon('chevronDown', 13);
    swBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openCanvasSwitchPanel(false);
    });
  }
  bus.on(EV.CANVAS_META_CHANGED, () => {
    renderWbChip();
    if (isCanvasSwitchOpen()) renderCanvasSwitchPanel();
  });
  bus.on(EV.CANVAS_LOADED, () => {
    renderWbChip();
    if (isCanvasSwitchOpen()) renderCanvasSwitchPanel();
  });
  const titleInput = $('#canvasTitleInput');
  if (titleInput) {
    titleInput.value = S.doc?.title || 'HeronBo 画布';
    const commitTitle = () => {
      const v = titleInput.value.trim();
      if (!S.doc) return;
      if (v && v !== S.doc.title) actions.renameCanvas(v).catch((e) => toast(e.message, 'bad'));
      else titleInput.value = S.doc.title;
    };
    titleInput.addEventListener('change', commitTitle);
    titleInput.addEventListener('blur', commitTitle);
    titleInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); titleInput.blur(); }
      if (e.key === 'Escape') { titleInput.value = S.doc?.title || ''; titleInput.blur(); }
    });
  }

  bus.on(EV.CANVAS_LOADED, () => {
    if (titleInput && document.activeElement !== titleInput) titleInput.value = S.doc?.title || '';
    updateEmptyVisibility();
  });
  const syncHistoryDisabled = () => {
    const u = $('#btnUndo'); const r = $('#btnRedo');
    if (u) u.disabled = !(S.history && S.history.length);
    if (r) r.disabled = !(S.future && S.future.length);
  };
  bus.on(EV.CANVAS_CHANGED, () => { updateEmptyVisibility(); syncHistoryDisabled(); });
  bus.on(EV.CANVAS_LOADED, syncHistoryDisabled);

  renderNativePill(S.nativeStatus || {});
  bus.on(EV.NATIVE_STATUS, (st) => renderNativePill(st || S.nativeStatus));
  $('#nativeStatusPill')?.addEventListener('click', async () => {
    const pill = $('#nativeStatusPill');
    if (pill) pill.classList.add('busy');
    const st = await actions.refreshNativeStatus({ refreshModels: true });
    await actions.loadModels({ force: true }).catch(() => {});
    if (pill) pill.classList.remove('busy');
    toast(st.message || (st.ok ? '已连上豆包' : '还没连上豆包'), st.ok || st.mock ? 'ok' : 'bad');
  });

  $('#btnUndo')?.addEventListener('click', () => actions.undo());
  $('#btnRedo')?.addEventListener('click', () => actions.redo());
  $('#btnAutoLayout')?.addEventListener('click', () => actions.autoLayout());

  $('#btnAssetsPanel')?.addEventListener('click', () => toggleLeftDrawer());
  $('#btnInspectorPanel')?.addEventListener('click', () => toggleRightDrawer());
  $('#btnAgent')?.addEventListener('click', () => actions.openAgentPanel(!S.agentOpen));
  $('#btnChatFloat')?.addEventListener('click', () => actions.openAgentPanel(!S.agentOpen));
  bus.on(EV.PANEL_CHANGED, (p) => {
    syncPanelDom(p || {});
  });

  applyTheme(S.theme || 'light');
  $('#btnTheme')?.addEventListener('click', () => applyTheme(S.theme === 'dark' ? 'light' : 'dark', true));

  $('#btnHelp')?.addEventListener('click', () => {
    if (M.panels?.openHelp) { M.panels.openHelp(); return; }
    openModal({
      id: 'hbHelpModal',
      title: '画布怎么用',
      subtitle: '常用操作都在这了',
      width: 520,
      bodyHtml: `<div style="display:grid;grid-template-columns:1fr auto;gap:9px 18px;font-size:12.5px">
        <span>移动画布</span><b>滚轮上下移 / Shift+滚轮左右移</b>
        <span>拖动画布</span><b>按住空格、右键或鼠标中键拖动</b>
        <span>缩放视野</span><b>Ctrl+滚轮 / 触控板捏合</b>
        <span>框选多张卡</span><b>在空白处按住左键拖</b>
        <span>连参考线</span><b>拖卡片右侧圆点到另一张卡</b>
        <span>切换多版本</span><b>点卡片上的 ‹ ›</b>
        <span>新建节点菜单</span><b>双击空白处 / 点左侧 +</b>
        <span>撤销 / 重做</span><b>Ctrl+Z / Ctrl+Shift+Z</b>
        <span>复制选中卡片</span><b>Ctrl+D</b>
        <span>删除选中卡片或连线</span><b>Delete</b>
        <span>保存</span><b>Ctrl+S（平时会自动保存）</b>
      </div>`,
      footerHtml: `<button type="button" class="hb-primary-btn" data-close-modal>知道了</button>`,
    });
  });

  $('#assetsClose')?.addEventListener('click', () => toggleLeftDrawer(false));
  $('#inspectorClose')?.addEventListener('click', () => toggleRightDrawer(false));
}

function bindDock() {
  $('#zoomOut')?.addEventListener('click', () => {
    if (M.viewport?.zoomBy) M.viewport.zoomBy(1 / 1.2);
    else if (M.viewport?.setZoom) M.viewport.setZoom(S.view.scale / 1.2);
  });
  $('#zoomIn')?.addEventListener('click', () => {
    if (M.viewport?.zoomBy) M.viewport.zoomBy(1.2);
    else if (M.viewport?.setZoom) M.viewport.setZoom(S.view.scale * 1.2);
  });
  $('#zoomLabel')?.addEventListener('click', () => M.viewport?.setZoom?.(1));
  $('#fitViewBtn')?.addEventListener('click', () => M.viewport?.fitView?.());
  const syncDockPrefsUi = () => {
    $('#snapToggle')?.classList.toggle('active', Boolean(S.snap));
    $('#minimapToggle')?.classList.toggle('active', Boolean(S.showMinimap));
    $('#minimapBox')?.classList.toggle('hidden', !S.showMinimap);
  };
  S.snap = Boolean(UiPrefs.get('snap', S.snap !== false));
  S.showMinimap = Boolean(UiPrefs.get('minimap', Boolean(S.showMinimap)));
  syncDockPrefsUi();
  $('#snapToggle')?.addEventListener('click', () => {
    S.snap = !S.snap;
    syncDockPrefsUi();
    UiPrefs.set('snap', S.snap);
    toast(S.snap ? '已打开对齐吸附' : '已关闭对齐吸附');
  });
  $('#minimapToggle')?.addEventListener('click', () => {
    S.showMinimap = !S.showMinimap;
    syncDockPrefsUi();
    UiPrefs.set('minimap', S.showMinimap);
    M.viewport?.drawMinimap?.();
    toast(S.showMinimap ? '已显示小地图' : '已隐藏小地图');
  });
  bus.on(EV.VIEW_CHANGED, ({ view }) => {
    const lbl = $('#zoomLabel');
    if (lbl && view) { const t = Math.round(view.scale * 100) + '%'; if (lbl.textContent !== t) lbl.textContent = t; }
  });
  bus.on(EV.CANVAS_CHANGED, () => { if (S.showMinimap) M.viewport?.drawMinimap?.(); });
}

function bindRail() {
  $('#railAdd')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const r = e.currentTarget.getBoundingClientRect();
    if (M.panels?.toggleAddMenu) {
      M.panels.toggleAddMenu(r.right + 10, r.top, null);
    } else {
      const menu = $('#addMenu');
      const isOpen = menu && !menu.classList.contains('hidden');
      if (isOpen) M.panels?.closeAddMenu?.();
      else M.panels?.openAddMenu?.(r.right + 10, r.top, null);
    }
  });
  $('#railSelect')?.addEventListener('click', () => { setTool('select'); toast('当前：选择工具（点选、框选卡片）', 'info', 1800); });
  $('#railHand')?.addEventListener('click', () => { setTool('hand'); toast('当前：抓手工具（拖动空白处移动画布，滚轮缩放）', 'info', 2000); });
  $('#railUpload')?.addEventListener('click', () => {
    S.railWorldPos = null;
    toast('请选择要上传的图片、视频或音频，上传后会放在画面空白处', 'info', 2600);
    triggerFilePick('canvas');
  });
  $('#railText')?.addEventListener('click', () => {
    S.railWorldPos = null;
    const n = actions.addNode('text', { text: '', title: '提示词便签' });
    if (n) {
      toast('已新建便签，直接输入文字即可', 'info', 2400);
      setTimeout(() => {
        const card = document.querySelector('[data-node-id="' + n.id + '"]') || document.querySelector('.hb-node.selected, .hb-node.is-selected');
        const ta = card?.querySelector('textarea, [contenteditable="true"]');
        if (ta) ta.focus?.();
      }, 120);
    }
  });
  $('#railSubjects')?.addEventListener('click', () => {
    if (M.tools?.openSubjectModal) M.tools.openSubjectModal();
    else { S.assetsTab = 'subjects'; toggleLeftDrawer(true); }
  });
  $('#railStoryboard')?.addEventListener('click', () => {
    S.railWorldPos = null;
    if (M.agent?.prefill) {
      M.agent.prefill('帮我把这段口播文案拆成 4 镜分镜：每镜写清景别、左右站位和产品持握，先出 Seedream 5.5 首帧再串 Seedance 2.5 出片。文案是：', { clearRefs: true });
      const inp = $('#agentInput');
      if (inp) {
        inp.style.color = 'var(--text-1)';
        setTimeout(() => { try { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); } catch {} }, 80);
      }
      $('#railStoryboard')?.classList.add('active');
      toast('分镜拆解需求已放进右侧 AI 助手，补上文案后发送即可', 'info', 3200);
    } else {
      actions.openAgentPanel(true);
      toast('把口播文案粘贴进右侧 AI 助手，让它帮你拆成镜头卡片', 'info', 3000);
    }
  });
  $('#railKit')?.addEventListener('click', () => {
    if (M.tools?.openStoryboardKit) M.tools.openStoryboardKit();
    else toast('模板面板正在加载，稍等再点一下');
  });
}

function bindComposerShellButtons() {
  $('#composerAddRef')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const r = e.currentTarget.getBoundingClientRect();
    showMenu({ x: r.left, y: r.top - 8, width: r.width, height: 0 }, [
      {
        label: '从素材库里挑',
        hint: '打开左侧素材面板，点图片旁的「+参考」',
        icon: 'folder',
        onClick: () => {
          S.assetsTab = 'all';
          $('#assetsTabs [data-tab="all"]')?.click();
          toggleLeftDrawer(true);
          toast('在左侧点素材右上角的「+参考」就能加进底部参考栏');
        },
      },
      {
        label: '从电脑里上传参考图/视频',
        hint: '上传后直接放进参考栏，不单独摆到画布上',
        icon: 'upload',
        onClick: () => triggerFilePick('ref'),
      },
    ]);
    // 位置修正到按钮上方
    const pop = $('#ctxMenu .hb-pop-card');
    if (pop) {
      const ph = pop.offsetHeight;
      pop.style.top = Math.max(12, r.top - ph - 8) + 'px';
      pop.style.left = Math.min(window.innerWidth - pop.offsetWidth - 12, Math.max(12, r.left)) + 'px';
    }
  });

  $('#fileInput')?.addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    const mode = e.target.dataset.mode || 'canvas';
    const wireFrom = e.target.dataset.wireFrom || '';
    const wireDir = e.target.dataset.wireDir || 'out';
    delete e.target.dataset.wireFrom;
    delete e.target.dataset.wireDir;
    if (!files.length) return;
    if (mode === 'ref') {
      const assets = await actions.uploadFiles(files, { createNodes: false });
      let added = 0;
      for (const a of (assets || [])) {
        if (!a || !a.id) continue;
        if (a.kind === 'audio') {
          if (M.composer?.addRefAsset?.(a.id)) added++;
          continue;
        }
        if (!S.composerDraft.refAssetIds.includes(a.id)) { S.composerDraft.refAssetIds.push(a.id); added++; }
        M.composer?.addRefAsset?.(a.id);
      }
      M.composer?.refresh?.();
      if (added) toast(`已加入 ${added} 个参考素材`);
    } else {
      const res = await actions.uploadFiles(files, { position: S.railWorldPos || null });
      const cnt = Array.isArray(res) ? res.length : files.length;
      if (wireFrom && Array.isArray(res)) {
        let linked = 0;
        for (const n of res) {
          if (!n || !n.id) continue;
          const fromId = wireDir === 'in' ? n.id : wireFrom;
          const toId = wireDir === 'in' ? wireFrom : n.id;
          if (actions.addEdge(fromId, toId, { autoFlip: true })) linked++;
        }
        if (linked) M.composer?.refresh?.();
      }
      toast('已上传 ' + cnt + ' 个素材到画布空白处', 'info', 2600);
      S.railWorldPos = null;
    }
  });
}

function bindKeyboardAndDrop() {
  // 方向键连续微移在 600ms 内合并成一步历史，避免每按一下就攒一条撤销记录
  let lastNudgeAt = 0;

  window.addEventListener('keydown', (e) => {
    // 中文输入法正在组词时，按键先交给输入法处理
    if (e.isComposing || e.keyCode === 229) return;

    const mod = e.ctrlKey || e.metaKey;
    const editing = isEditingTarget(e.target);

    // 弹窗、大图灯箱或对比浮层开着时，不改动背后的画布
    if (hasVisibleModalLayer()) return;

    if (e.key === 'Escape') {
      if (e.defaultPrevented) return;
      if (editing) {
        // 输入框里按 Esc 只退出光标，保留已选中的卡片，接着按退格就能删卡
        e.preventDefault();
        if (e.target && typeof e.target.blur === 'function') e.target.blur();
        return;
      }
      if (hasVisibleCanvasMenu()) { closeCanvasSwitchPanel(); hideMenus(); return; }
      actions.clearSelection();
      hideMenus();
      return;
    }

    if (mod && e.key.toLowerCase() === 's') {
      e.preventDefault();
      actions.saveNow().then(() => toast('已保存', 'ok')).catch((err) => toast(plainText(err.message), 'bad'));
      return;
    }
    if (editing) return;

    // 菜单开着时只放行删除键（删选中项并收起菜单），其它画布快捷键不穿透
    if (isCanvasSwitchOpen()) return;
    if (hasVisibleCanvasMenu() && e.key !== 'Backspace' && e.key !== 'Delete') return;

    if (mod && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (e.shiftKey) actions.redo(); else actions.undo();
      return;
    }
    if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); actions.redo(); return; }
    if (mod && e.key.toLowerCase() === 'd') {
      e.preventDefault();
      if (S.sel.size) actions.duplicateNodes(Array.from(S.sel));
      return;
    }
    if (mod && e.key.toLowerCase() === 'a') {
      e.preventDefault();
      if (S.doc) actions.selectNodes(S.doc.nodes.map((n) => n.id));
      return;
    }
    if (mod && e.key.toLowerCase() === 'c') {
      if (S.sel.size) {
        e.preventDefault();
        actions.copySelectedNodes();
      }
      return;
    }
    if (e.key.startsWith('Arrow') && S.sel.size && !mod) {
      e.preventDefault();
      const step = e.shiftKey ? 24 : 4;
      const dx = e.key === 'ArrowLeft' ? -step : (e.key === 'ArrowRight' ? step : 0);
      const dy = e.key === 'ArrowUp' ? -step : (e.key === 'ArrowDown' ? step : 0);
      const now = Date.now();
      actions.nudgeSelected(dx, dy, { recordHistory: now - lastNudgeAt > 600 });
      lastNudgeAt = now;
      return;
    }
    if (e.key === 'Delete' || e.key === 'Backspace') {
      // 非输入状态下始终拦掉退格默认行为，避免老内核浏览器把退格当成后退上一页
      e.preventDefault();
      e.stopPropagation();
      if (S.selEdge) actions.removeEdge(S.selEdge);
      else if (S.sel.size) actions.removeNodes(Array.from(S.sel));
      hideMenus();
      return;
    }
    if (!mod && !e.repeat && !e.altKey) {
      if (e.key === 'v' || e.key === 'V') setTool('select');
      if (e.key === 'h' || e.key === 'H') setTool('hand');
    }
  });

  const stage = $('#stage');
  if (stage) {
    stage.addEventListener('dragover', (e) => {
      if (!e.dataTransfer) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      stage.style.outline = '2px dashed var(--hb-blue)';
      stage.style.outlineOffset = '-10px';
    });
    stage.addEventListener('dragleave', (e) => {
      if (e.relatedTarget && stage.contains(e.relatedTarget)) return;
      stage.style.outline = '';
    });
    stage.addEventListener('drop', async (e) => {
      e.preventDefault();
      stage.style.outline = '';
      const files = Array.from(e.dataTransfer?.files || []);
      if (!files.length) return;
      const wp = M.viewport?.screenToWorld ? M.viewport.screenToWorld(e.clientX, e.clientY) : { x: 0, y: 0 };
      await actions.uploadFiles(files, { position: { x: Math.round(wp.x - 150), y: Math.round(wp.y - 100) } });
    });
  }

  window.addEventListener('pointermove', (e) => { lastPointerClient = { x: e.clientX, y: e.clientY }; }, { passive: true });

  window.addEventListener('paste', (e) => {
    if (isEditingTarget(e.target) || hasVisibleModalLayer()) return;
    const files = Array.from(e.clipboardData?.files || []);
    if (files.length) {
      e.preventDefault();
      actions.uploadFiles(files, {});
      return;
    }
    const text = e.clipboardData?.getData('text/plain') || '';
    let position = null;
    if (lastPointerClient) {
      const over = document.elementFromPoint(lastPointerClient.x, lastPointerClient.y);
      if (over && !over.closest('#composer, #addMenu, .hb-menu, .hb-modal, .hb-dd-pop')) {
        position = M.viewport?.screenToWorld ? M.viewport.screenToWorld(lastPointerClient.x, lastPointerClient.y) : null;
      }
    }
    const pasted = typeof actions.pasteFromClipboard === 'function' ? actions.pasteFromClipboard(text, { position }) : null;
    if (pasted && pasted.kind !== 'none') e.preventDefault();
  });
}

function initGlassMotion() {
  if (window.__hbGlassMotionInit) return;
  window.__hbGlassMotionInit = true;
  const mq = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };

  const GLOW_SEL = '.hb-topbar, .hb-left-rail, .hb-side-drawer, .hb-canvas-dock, .hb-composer, .hb-agent-panel, #nodeToolbar, .hb-node, .hb-template-card';
  let glowEl = null;
  let px = 0;
  let py = 0;
  let rafId = 0;

  const flushGlow = () => {
    rafId = 0;
    if (!glowEl || !glowEl.isConnected) { glowEl = null; return; }
    const r = glowEl.getBoundingClientRect();
    if (!r.width || !r.height) return;
    glowEl.style.setProperty('--mx', (px - r.left).toFixed(1) + 'px');
    glowEl.style.setProperty('--my', (py - r.top).toFixed(1) + 'px');
  };

  const setGlowTarget = (next) => {
    if (next === glowEl) return;
    if (glowEl && glowEl.style) glowEl.style.setProperty('--glow', '0');
    glowEl = next || null;
    if (glowEl) glowEl.style.setProperty('--glow', '1');
  };

  document.addEventListener('pointermove', (e) => {
    if (mq.matches || e.pointerType === 'touch') {
      if (glowEl) setGlowTarget(null);
      return;
    }
    const t = e.target && typeof e.target.closest === 'function' ? e.target.closest(GLOW_SEL) : null;
    setGlowTarget(t);
    px = e.clientX;
    py = e.clientY;
    if (glowEl && !rafId) rafId = requestAnimationFrame(flushGlow);
  }, { passive: true });

  document.addEventListener('pointerout', (e) => {
    if (!e.relatedTarget && glowEl) setGlowTarget(null);
  }, { passive: true });
  window.addEventListener('blur', () => { if (glowEl) setGlowTarget(null); });

  const RIPPLE_SEL = 'button, [role="button"], .hb-chip, .hb-pchip, .hb-menu-item, .hb-dd-item, .hb-template-card, .hb-asset-card';
  document.addEventListener('pointerdown', (e) => {
    if (mq.matches || e.button !== 0 || document.hidden) return;
    const t = e.target && typeof e.target.closest === 'function' ? e.target.closest(RIPPLE_SEL) : null;
    if (!t || t.disabled || t.getAttribute('aria-disabled') === 'true') return;
    const layer = document.getElementById('hbFxLayer');
    if (!layer) return;
    while (layer.childElementCount >= 5) {
      const first = layer.firstElementChild;
      if (!first) break;
      first.remove();
    }
    const rip = document.createElement('span');
    rip.className = 'hb-fx-ripple';
    rip.setAttribute('aria-hidden', 'true');
    rip.style.left = e.clientX + 'px';
    rip.style.top = e.clientY + 'px';
    const drop = () => { if (rip.parentNode) rip.parentNode.removeChild(rip); };
    rip.addEventListener('animationend', drop, { once: true });
    layer.appendChild(rip);
    setTimeout(drop, 900);
  }, { passive: true });
}

async function boot() {
  S.theme = UiPrefs.get('theme', 'light') === 'dark' ? 'dark' : 'light';
  loadScriptlessIcons();
  applyTheme(S.theme);
  bindTopbar();
  bindDock();
  bindRail();
  bindComposerShellButtons();
  bindKeyboardAndDrop();
  initGlassMotion();
  renderEmptyTemplates();

  window.addEventListener('message', (e) => {
    if (e.origin && e.origin !== window.location.origin) return;
    const d = e.data || {};
    if (d && d.type === 'hb:canvas-context') applyWorkbenchContext(d);
    if (d && d.type === 'hb:goto-project-canvas') {
      applyWorkbenchContext(d);
      _lastWbProjectKey = wbContextKeyOf(S.workbenchContext);
      actions.openProjectCanvas(d, { focusActive: true }).catch((err) => toast(plainText(err.message || '打开项目画布没成功'), 'info'));
    }
  });
  const bootParams = new URLSearchParams(window.location.search);
  const initDir = bootParams.get('project') || bootParams.get('projectDir') || '';
  if (initDir || bootParams.get('projectName')) applyWorkbenchContext({ dir: initDir, project: bootParams.get('projectName') || '', version: bootParams.get('version') || '', wbOrigin: bootParams.get('wbOrigin') || '' });

  // 按约定顺序初始化业务模块：先并行拉取全部代码，再按顺序执行 init（单个异常不拖垮全局）
  const initSteps = [
    ['viewport', './viewport.js', 'initViewport'],
    ['nodes', './nodes.js', 'initNodes'],
    ['composer', './composer.js', 'initComposer'],
    ['tools', './tools.js', 'initTools'],
    ['panels', './panels.js', 'initPanels'],
    ['agent', './agent.js', 'initAgent'],
    ['miaodaDna', './miaoda-dna.js', 'initMiaodaDna'],
    ['tooltips', './tooltips.js', 'initTooltips'],
  ];
  const loadedMods = await Promise.all(initSteps.map(async ([name, path, fnName]) => {
    try { return { name, path, fnName, mod: await import(path) }; }
    catch (err) { console.error(`[hb-init] ${name} 代码加载失败`, err); return null; }
  }));
  for (const item of loadedMods) {
    if (!item) continue;
    const { name, path, fnName, mod } = item;
    try {
      if (typeof mod[fnName] === 'function') await mod[fnName]();
      else if (typeof mod.default === 'function') await mod.default();
      else if (M[name] && typeof M[name] === 'object') { /* 模块顶层已挂载 M[name] */ }
      else throw new Error(`${path} 既没有导出 ${fnName}() 也没有挂载 M.${name}`);
    } catch (err) {
      console.error(`[hb-init] ${name} 初始化失败`, err);
    }
  }

  loadScriptlessIcons();

  // 模型、连接状态、角色和素材库放后台并行拉：不再挡着首屏画布渲染，回来各自用事件刷新界面
  Promise.allSettled([
    actions.loadModels({ force: false }),
    actions.refreshNativeStatus(),
    actions.refreshSubjects(),
    actions.refreshAssets(),
  ]);

  try {
    await actions.refreshCanvases();
  } catch (err) {
    toast('连不上画布后台服务，先确认画布窗口已经打开再刷新试试', 'bad', 8000);
  }

  // 本地已有缓存偏好先直接用，服务端偏好最多只等 220ms，不拖首屏
  await Promise.race([UiPrefs.ready, new Promise((r) => setTimeout(r, 220))]);
  applyTheme(UiPrefs.get('theme', 'light') === 'dark' ? 'dark' : 'light', false);
  const params = new URLSearchParams(location.search);
  const wanted = params.get('canvas') || '';
  const inFrameBoot = (() => { try { return window.parent !== window; } catch { return true; } })();
  if (!wanted && inFrameBoot && !(S.workbenchContext?.receivedAt)) {
    const beforeAt = Number(S.workbenchContext?.receivedAt) || 0;
    try { window.parent.postMessage({ type: 'hb:canvas-context-request' }, window.location.origin); } catch {}
    await new Promise((resolve) => {
      const t0 = Date.now();
      const tick = () => {
        if ((Number(S.workbenchContext?.receivedAt) || 0) > beforeAt || Date.now() - t0 >= 150) return resolve();
        setTimeout(tick, 15);
      };
      tick();
    });
  }
  let opened = false;
  if (wanted && S.canvases.some((c) => c.id === wanted)) {
    try { await actions.openCanvas(wanted); opened = true; } catch {}
  }
  if (!opened && UiPrefs.get('followProject', true) && String(S.workbenchContext?.project || '').trim() && wbContextKeyOf(S.workbenchContext)) {
    _lastWbProjectKey = wbContextKeyOf(S.workbenchContext);
    try {
      await actions.openProjectCanvas(S.workbenchContext, { focusActive: false });
      opened = true;
    } catch {}
  }
  if (!opened && S.canvases.length) {
    const lastId = String(UiPrefs.get('lastCanvasId', '') || '');
    const targetId = lastId && S.canvases.some((c) => c.id === lastId) ? lastId : S.canvases[0].id;
    try { await actions.openCanvas(targetId); opened = true; } catch {}
  }
  if (!opened) {
    try {
      await actions.createCanvas('我的第一张画布');
      opened = true;
    } catch (err) {
      toast(plainText(err.message || '新建画布没成功'), 'bad', 6000);
    }
  }

  bootInitialReady = true;
  updateEmptyVisibility();
  if (S.models?.length) bus.emit(EV.MODELS_UPDATED, { models: S.models });

  // 每 25 秒轻量查一次豆包连接状态和免费次数；每 5 分钟刷一次实时模型菜单
  setInterval(() => { actions.refreshNativeStatus().catch(() => {}); }, 25000);
  setInterval(() => { actions.loadModels({ force: true }).catch(() => {}); }, 300000);

  // 内嵌在工作台里时，主动要一次当前项目上下文，不等定时轮询
  const askWorkbenchContext = () => {
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ type: 'hb:canvas-context-request' }, window.location.origin);
      }
    } catch {}
  };
  askWorkbenchContext();
  setTimeout(askWorkbenchContext, 800);
  bus.on(EV.CANVAS_LOADED, () => setTimeout(askWorkbenchContext, 120));

  if (!M.layout) M.layout = { toggleLeft: toggleLeftDrawer, toggleRight: toggleRightDrawer, toggleAgent: (v) => actions.openAgentPanel(v), sync: syncPanelDom };

  // 视野位置记忆：用户缩放/拖动画布后自动记下，下次打开这张画布回到原位
  // restoringPrefs 期间（启动恢复未完成前）不写回偏好，防止初始化动作把默认状态当用户选择覆盖掉记忆
  let restoringPrefs = true;
  let viewTimer = null;
  bus.on(EV.VIEW_CHANGED, () => {
    if (restoringPrefs || !S.doc?.id) return;
    clearTimeout(viewTimer);
    viewTimer = setTimeout(() => {
      if (restoringPrefs || !S.doc?.id || !S.view) return;
      const views = { ...(UiPrefs.get('views', {}) || {}) };
      views[S.doc.id] = { x: Math.round(S.view.x), y: Math.round(S.view.y), scale: Number(Number(S.view.scale).toFixed(4)) };
      UiPrefs.set('views', views);
    }, 450);
  });
  bus.on(EV.CANVAS_LOADED, ({ doc } = {}) => {
    if (!restoringPrefs && doc?.id) UiPrefs.set('lastCanvasId', doc.id);
  });

  // 面板开关与页签记忆：统一监听 PANEL_CHANGED 并同步左侧分镜按钮高亮
  const persistPanelState = () => {
    if ($('#railStoryboard')) $('#railStoryboard').classList.toggle('active', Boolean(S.agentOpen));
    if (restoringPrefs) return;
    UiPrefs.set('leftOpen', Boolean(S.leftOpen));
    UiPrefs.set('rightOpen', Boolean(S.rightOpen));
    UiPrefs.set('agentOpen', Boolean(S.agentOpen));
    if (S.assetsTab) UiPrefs.set('assetsTab', S.assetsTab);
  };
  bus.on(EV.PANEL_CHANGED, persistPanelState);

  // 主题已在打开初始画布前按合并后的偏好应用过一次，这里保持幂等
  applyTheme(UiPrefs.get('theme', 'light') === 'dark' ? 'dark' : 'light', false);
  setTool(UiPrefs.get('tool', 'select') === 'hand' ? 'hand' : 'select', false);
  S.snap = Boolean(UiPrefs.get('snap', S.snap));
  S.showMinimap = Boolean(UiPrefs.get('minimap', S.showMinimap));
  $('#snapToggle')?.classList.toggle('active', S.snap);
  $('#minimapToggle')?.classList.toggle('active', S.showMinimap);
  $('#minimapBox')?.classList.toggle('hidden', !S.showMinimap);

  const prefGlass = UiPrefs.get('glass', M.miaodaDna?.getMode?.() || 'clear');
  if (['clear', 'prism', 'frost'].includes(prefGlass)) M.miaodaDna?.setMode?.(prefGlass, false);
  const prefSky = UiPrefs.get('sky', M.miaodaDna?.getSky?.() || 'aurora');
  if (['aurora', 'pure'].includes(prefSky)) M.miaodaDna?.setSky?.(prefSky, false);

  const prefComp = UiPrefs.get('composer', null);
  if (prefComp && typeof prefComp === 'object') {
    if (typeof prefComp.kind === 'string' && prefComp.kind) S.composerDraft.kind = prefComp.kind;
    if (prefComp.params && typeof prefComp.params === 'object') {
      S.composerDraft.params = { ...(S.composerDraft.params || {}), ...prefComp.params };
    }
    M.composer?.refresh?.();
  }
  let lastCompKey = JSON.stringify({ kind: S.composerDraft.kind, params: S.composerDraft.params });
  setInterval(() => {
    if (restoringPrefs) return;
    const k = JSON.stringify({ kind: S.composerDraft.kind, params: S.composerDraft.params });
    if (k !== lastCompKey) { lastCompKey = k; UiPrefs.set('composer', { kind: S.composerDraft.kind, params: S.composerDraft.params }); }
  }, 1200);

  // 恢复期间把要用的偏好一次性读进局部变量，避免后续 toggle 触发事件改写
  const wantLeft = Boolean(UiPrefs.get('leftOpen', false));
  const wantRight = Boolean(UiPrefs.get('rightOpen', false));
  const wantAgent = Boolean(UiPrefs.get('agentOpen', false));
  const wantTab = String(UiPrefs.get('assetsTab', '') || '');

  syncPanelDom({ leftOpen: false, rightOpen: false, agentOpen: false });
  $('#railStoryboard')?.classList.toggle('active', false);

  // 初始画布打开完成后，恢复面板开关与页签（此时模块和当前画布上下文都已就绪）
  setTimeout(() => {
    try {
      if (wantLeft) toggleLeftDrawer(true);
      if (wantRight) toggleRightDrawer(true);
      if (wantAgent) actions.openAgentPanel(true);
      if (['canvas', 'all', 'subjects'].includes(wantTab) && wantTab !== S.assetsTab) {
        const tabBtn = document.querySelector('#assetsTabs button[data-tab="' + wantTab + '"]');
        if (tabBtn) tabBtn.click();
      }
      $('#railStoryboard')?.classList.toggle('active', Boolean(S.agentOpen));
      M.viewport?.drawMinimap?.();
    } catch (e) { console.warn('恢复面板偏好跳过异常', e); }
    setTimeout(() => {
      restoringPrefs = false;
      if (S.doc?.id) UiPrefs.set('lastCanvasId', S.doc.id);
    }, 120);
  }, 0);

  window.__HB_CANVAS__ = { S, M, bus, EV, actions, UiPrefs };
}

boot();
