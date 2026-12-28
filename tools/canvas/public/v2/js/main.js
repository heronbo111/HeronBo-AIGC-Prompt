/* HeronBo 画布 v2 总装入口：挂载模块、绑定全局控件与快捷键、启动数据加载 */
import { UiPrefs } from './ui-prefs.js';
import {
  S, M, bus, EV, $, $$, icon, loadScriptlessIcons, toast, openModal, showMenu, hideMenus, plainText,
} from './core.js';
import * as actions from './actions.js';

M.actions = actions;

function applyTheme(theme, manual = false) {
  const t = theme === 'dark' ? 'dark' : 'light';
  S.theme = t;
  document.documentElement.dataset.theme = t;
  if (manual) UiPrefs.set('theme', t);
  const btn = $('#btnTheme');
  if (btn) btn.innerHTML = icon(t === 'dark' ? 'sun' : 'moon', 16);
  try { M.miaodaDna?.refresh?.(); } catch {}
}

function applyWorkbenchContext(data = {}) {
  const dirStr = String(data.dir || '');
  const dirName = dirStr ? (dirStr.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '') : '';
  S.workbenchContext = {
    project: String(data.project || '') || dirName,
    dir: dirStr,
    version: String(data.version || '默认版'),
    wbOrigin: String(data.wbOrigin || S.workbenchContext?.wbOrigin || ''),
  };
  const leftBox = $('#brandGroup') || $('#topbar .hb-topbar-left') || $('#topbar');
  let chip = $('#wbContextChip');
  const inWbFrame = (() => { try { return window.parent !== window; } catch { return true; } })();
  const showWbChip = Boolean(S.workbenchContext.project || S.workbenchContext.wbOrigin || inWbFrame);
  if (showWbChip) {
    if (!chip) {
      chip = document.createElement('div');
      chip.id = 'wbContextChip';
      chip.className = 'hb-wb-chip';
      chip.innerHTML = icon('folder', 13) + '<span class="hb-wb-chip-txt"></span>';
    }
    if (chip.parentNode !== document.body) document.body.appendChild(chip);
    chip.querySelector('.hb-wb-chip-txt').textContent = S.workbenchContext.project
      ? ('项目：' + S.workbenchContext.project + (S.workbenchContext.version && S.workbenchContext.version !== '默认版' ? ' · ' + S.workbenchContext.version : ''))
      : '工作台 · 未选项目';
    let importBtn = $('#btnImportToWb');
    if (!importBtn) {
      importBtn = document.createElement('button');
      importBtn.type = 'button';
      importBtn.id = 'btnImportToWb';
      importBtn.textContent = '收进项目';
      importBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        actions.importToWorkbench();
      });
      chip.appendChild(importBtn);
    }
    chip.title = S.workbenchContext.project
      ? ('正在跟随工作台项目「' + S.workbenchContext.project + '」。在画布上选中图片或视频后点「收进项目」，就会直接放进这个项目。')
      : '画布还没收到工作台当前项目名。先去工作台左边选好项目，再回到画布选中图片或视频点「收进项目」。';
  } else if (chip) {
    chip.remove();
  }
  bus.emit('WB_CONTEXT_CHANGED', S.workbenchContext);
}
function renderSaveBadge(state) {
  const el = $('#saveStateBadge');
  if (!el) return;
  el.dataset.state = state;
  const map = {
    saved: '已保存', dirty: '有改动待保存', saving: '保存中…', error: '保存没成 · 点重试',
  };
  el.textContent = map[state] || '已保存';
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
  const add = $('#addMenu');
  return Boolean(add && !add.classList.contains('hidden') && getComputedStyle(add).display !== 'none');
}

function bindTopbar() {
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
  bus.on(EV.SAVE_STATE, ({ state }) => renderSaveBadge(state));
  $('#saveStateBadge')?.addEventListener('click', () => {
    if (S.saveState === 'error' || S.saveState === 'dirty') actions.saveNow().then(() => toast('已经保存好了', 'ok')).catch((e) => toast(e.message, 'bad'));
  });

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
    if (!files.length) return;
    if (mode === 'ref') {
      const assets = await actions.uploadFiles(files, { createNodes: false });
      let added = 0;
      for (const a of assets) {
        if (a.kind === 'audio') continue;
        if (!S.composerDraft.refAssetIds.includes(a.id)) { S.composerDraft.refAssetIds.push(a.id); added++; }
        M.composer?.addRefAsset?.(a.id);
      }
      M.composer?.refresh?.();
      if (added) toast(`已加入 ${added} 个参考素材`);
    } else {
      const res = await actions.uploadFiles(files, { position: null });
      const cnt = Array.isArray(res) ? res.length : files.length;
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
      if (hasVisibleCanvasMenu()) { hideMenus(); return; }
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
      if (S.selEdge) {
        actions.removeEdge(S.selEdge);
        hideMenus();
        return;
      }
      if (S.sel.size) actions.removeNodes(Array.from(S.sel));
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

  window.addEventListener('paste', (e) => {
    if (isEditingTarget(e.target) || hasVisibleModalLayer()) return;
    const files = Array.from(e.clipboardData?.files || []);
    if (files.length) {
      e.preventDefault();
      actions.uploadFiles(files, {});
      return;
    }
    const pasted = typeof actions.pasteCopiedNodes === 'function' ? actions.pasteCopiedNodes() : null;
    if (pasted && pasted.length) e.preventDefault();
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
      actions.openProjectCanvas(d).catch((err) => toast(plainText(err.message || '打开项目画布没成功'), 'info'));
    }
  });
  const bootParams = new URLSearchParams(window.location.search);
  const initDir = bootParams.get('project') || bootParams.get('projectDir') || '';
  if (initDir || bootParams.get('projectName')) applyWorkbenchContext({ dir: initDir, project: bootParams.get('projectName') || '', version: bootParams.get('version') || '', wbOrigin: bootParams.get('wbOrigin') || '' });

  // 依次加载底座数据
  await Promise.allSettled([
    actions.loadModels({ force: true }),
    actions.refreshNativeStatus(),
    actions.refreshSubjects(),
    actions.refreshAssets(),
  ]);

  // 按约定顺序初始化 5 个业务模块（模块文件由 AITEAM 并行产出，单个异常不拖垮全局）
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
  for (const [name, path, fnName] of initSteps) {
    try {
      const mod = await import(path);
      if (typeof mod[fnName] === 'function') await mod[fnName]();
      else if (typeof mod.default === 'function') await mod.default();
      else if (M[name] && typeof M[name] === 'object') { /* 模块顶层已挂载 M[name] */ }
      else throw new Error(`${path} 既没有导出 ${fnName}() 也没有挂载 M.${name}`);
    } catch (err) {
      console.error(`[hb-init] ${name} 初始化失败`, err);
    }
  }

  loadScriptlessIcons();

  try {
    await actions.refreshCanvases();
  } catch (err) {
    toast('连不上画布后台服务，先确认画布窗口已经打开再刷新试试', 'bad', 8000);
  }

  // 选初始画布前先等服务端偏好（跨端口/内嵌 iframe 时靠它拿上次打开的画布与主题），最多等 1.5s
  await Promise.race([UiPrefs.ready, new Promise((r) => setTimeout(r, 1500))]);
  applyTheme(UiPrefs.get('theme', 'light') === 'dark' ? 'dark' : 'light', false);
  const params = new URLSearchParams(location.search);
  const wanted = params.get('canvas') || '';
  let opened = false;
  if (wanted && S.canvases.some((c) => c.id === wanted)) {
    try { await actions.openCanvas(wanted); opened = true; } catch {}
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

  updateEmptyVisibility();
  bus.emit(EV.MODELS_UPDATED, { models: S.models });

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
