/**
 * 豆包创作页原生执行桥：通过本机调试通道在豆包页面后台直接调用内部服务。
 * 不点击界面、不弹窗、不抢焦点、不重启豆包；所有真实生成必须带 confirmed: true。
 */
'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');

const { findTool: findMediaTool } = require('./video_preview');
const FALLBACK_MODELS = require('./models_fallback.json');

const ENSURE_REQ_JS = `
if (!window.__hbReq || !window.__hbReq.c) {
  window.__hbReq = null;
  const arr = self['chunk_@flow-web/desktop'];
  if (Array.isArray(arr) && typeof arr.push === 'function') {
    try { arr.push([['hbp_' + Date.now()], {}, function (r) { if (r && r.c) window.__hbReq = r; }]); } catch (e) {}
  }
}
if (!window.__hbReq) throw new Error('HB_PAGE_LOADING: 豆包页面还在加载，请等几秒再试');

window.__hbMod = (() => {
  const refs = {};
  const safeFnStr = (f) => { try { return Function.prototype.toString.call(f); } catch (e) { return ''; } };
  const isObj = (v) => {
    if (!v || (typeof v !== 'object' && typeof v !== 'function')) return false;
    if (v === window || v === document || v === self) return false;
    try {
      const t = Object.prototype.toString.call(v);
      if (/Window|Document|Element|HTML/.test(t)) return false;
    } catch (e) {}
    return true;
  };
  const scanExports = (exp, test) => {
    if (!isObj(exp)) return null;
    const cands = [exp];
    try { if (exp.default && exp.default !== exp) cands.push(exp.default); } catch (e) {}
    for (const obj of cands) {
      if (!isObj(obj)) continue;
      let keys = [];
      try { keys = Object.keys(obj); } catch (e) { continue; }
      for (const k of keys) {
        try {
          const v = obj[k];
          if (!isObj(v)) continue;
          const hit = test(v, k);
          if (hit) return hit;
        } catch (e) {}
      }
    }
    return null;
  };
  const scanCache = (test) => {
    const r = window.__hbReq;
    const c = (r && r.c) || {};
    for (const id of Object.keys(c)) {
      const m = c[id];
      if (!m) continue;
      let exp = null;
      try { exp = m.exports; } catch (e) { continue; }
      const hit = scanExports(exp, test);
      if (hit) return hit;
    }
    return null;
  };
  const scanAndLoad = (keyword, test, maxTry) => {
    const r = window.__hbReq;
    const arr = self['chunk_@flow-web/desktop'];
    if (!Array.isArray(arr)) return null;
    const seen = {};
    const ids = [];
    for (let i = 0; i < arr.length; i++) {
      const it = arr[i];
      if (!Array.isArray(it) || !it[1] || typeof it[1] !== 'object') continue;
      const mods = it[1];
      for (const mid of Object.keys(mods)) {
        if (seen[mid]) continue;
        seen[mid] = true;
        if (r.c && r.c[mid]) continue;
        let s = '';
        try { s = safeFnStr(mods[mid]); } catch (e) {}
        if (s && s.indexOf(keyword) !== -1) ids.push(mid);
      }
    }
    const limit = Math.min(ids.length, maxTry || 10);
    for (let i = 0; i < limit; i++) {
      let exp = null;
      try { exp = r(ids[i]); } catch (e) { continue; }
      const hit = scanExports(exp, test);
      if (hit) return hit;
    }
    return null;
  };
  const cached = (key, resolver, validator) => {
    try { const v = refs[key]; if (v && validator(v)) return Promise.resolve(v); } catch (e) {}
    let out = null;
    try { out = resolver(); } catch (e) { out = null; }
    if (out === null || out === undefined) {
      return Promise.reject(new Error('豆包创作接口还没加载好，在豆包工作里打开一次「创作」页或等几秒后再点重试'));
    }
    refs[key] = out;
    return Promise.resolve(out);
  };
  const normUploadRes = (r) => {
    if (!r || typeof r !== 'object') return r;
    const ur = (r.uploadResult && typeof r.uploadResult === 'object') ? Object.assign({}, r.uploadResult) : {};
    const tp = (r.task && r.task.params) || {};
    if (!ur.Uri && !ur.uri) {
      const rd = (r.data && typeof r.data === 'object') ? r.data : {};
      const u = r.Uri || r.uri || r.ImageUri || tp.uri || r.fileKey || rd.Uri || rd.uri || rd.ImageUri || r.image?.uri || '';
      if (u) ur.Uri = u;
    }
    if (!ur.Vid && !ur.vid) {
      const v = r.Vid || r.vid || tp.vid || tp.Vid || '';
      if (v) ur.Vid = v;
    }
    return Object.assign({}, r, { uploadResult: ur });
  };

  return {
    creativity() {
      const test = (v) => (typeof v.GetCanvasWorkspace === 'function' ? v : null);
      return cached('creativity', () => scanCache(test) || scanAndLoad('creativityApiService', test, 10),
        (v) => typeof v.GetCanvasWorkspace === 'function');
    },
    videoInfo() {
      const test = (v) => (typeof v.QueryVideoGenInfo === 'function' ? v : null);
      return cached('videoInfo', () => scanCache(test) || scanAndLoad('QueryVideoGenInfo', test, 10),
        (v) => typeof v.QueryVideoGenInfo === 'function');
    },
    credit() {
      const test = (v) => (typeof v.AGWGetCreditNumAndOptionalTasks === 'function' ? v : null);
      return cached('credit', () => scanCache(test) || scanAndLoad('AGWGetCreditNumAndOptionalTasks', test, 8),
        (v) => typeof v.AGWGetCreditNumAndOptionalTasks === 'function');
    },
    async quota() {
      const test = (v) => (typeof v.AGWGetSubscriptionQuotaSummary === 'function' ? v : null);
      try {
        return await cached('quota', () => scanCache(test) || scanAndLoad('AGWGetSubscriptionQuotaSummary', test, 8),
          (v) => typeof v.AGWGetSubscriptionQuotaSummary === 'function');
      } catch (e) { return null; }
    },
    actionBar() {
      const test = (v) => (typeof v.AGWGetActionBarItemConf === 'function' ? v : null);
      return cached('actionBar', () => scanCache(test) || scanAndLoad('AGWGetActionBarItemConf', test, 8),
        (v) => typeof v.AGWGetActionBarItemConf === 'function');
    },
    resource() {
      return cached('resource', () =>
        scanCache((v, k) => (k === 'resourceApiService' && typeof v.GetFileURL === 'function' ? v : null))
        || scanCache((v) => (typeof v.GetFileURL === 'function' ? v : null))
        || scanAndLoad('GetFileURL', (v, k) => (k === 'resourceApiService' && typeof v.GetFileURL === 'function' ? v : null), 8),
      (v) => typeof v.GetFileURL === 'function');
    },
    async uploadSvc() {
      try { const s = refs.uploadSvc; if (s && typeof s.getUploader === 'function') return s; } catch (e) {}
      const arr = self['chunk_@flow-web/desktop'];
      if (!Array.isArray(arr)) throw new Error('上传服务还没准备好，稍等几秒再试');
      const iocIds = [];
      const seen = {};
      for (let i = 0; i < arr.length; i++) {
        const it = arr[i];
        if (!Array.isArray(it) || !it[1]) continue;
        for (const mid of Object.keys(it[1])) {
          if (seen[mid]) continue;
          seen[mid] = true;
          let src = '';
          try { src = safeFnStr(it[1][mid]); } catch (e) {}
          if (src.indexOf('chat-ioc-manager: cannot bind empty service') !== -1) iocIds.push(mid);
        }
      }
      for (const mid of iocIds) {
        let exp = null;
        try { exp = window.__hbReq(mid); } catch (e) { continue; }
        if (!exp) continue;
        let keys = [];
        try { keys = Object.keys(exp); } catch (e) { continue; }
        for (const k of keys) {
          try {
            const f = exp[k];
            if (typeof f !== 'function') continue;
            const fs = safeFnStr(f);
            if (!fs.startsWith('async') || fs.indexOf('.load()') === -1 || fs.length >= 300) continue;
            const svc = await f('attachmentUploadStoreService');
            if (svc && typeof svc.getUploader === 'function' && typeof svc.initUploader === 'function') {
              refs.uploadSvc = svc;
              return svc;
            }
          } catch (e) {}
        }
      }
      throw new Error('上传服务还没准备好，稍等几秒再试');
    },
    async uploadOpts() {
      const test = (v) => (v && typeof v === 'object' && v.resourcePrepareUploadParams && v.useResourcePrepareUpload !== undefined ? v : null);
      try {
        return await cached('uploadOpts', () => scanCache(test) || scanAndLoad('resourcePrepareUploadParams', test, 10),
          (v) => Boolean(v && v.resourcePrepareUploadParams));
      } catch (e) { return null; }
    },
    uploadFile(uploader, file) {
      return new Promise((resolve, reject) => {
        const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : { abort() {}, signal: undefined };
        let settled = false;
        const done = (ok, val) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          ok ? resolve(val) : reject(val);
        };
        const timer = setTimeout(() => {
          try { ctrl.abort(); } catch (e) {}
          done(false, new Error('文件上传超时，请检查网络后再试'));
        }, 240000);
        const cb = {
          progress() {},
          complete(r) {
            const norm = normUploadRes(r);
            const ur = (norm && norm.uploadResult) || (norm && norm.data && norm.data.uploadResult) || {};
            const hasId = Boolean(ur.Uri || ur.uri || ur.Vid || ur.vid || norm?.Uri || norm?.uri || norm?.vid);
            if (hasId) done(true, norm);
          },
          error(e) { done(false, e instanceof Error ? e : new Error((e && (e.message || (e.extra && e.extra.message))) || '文件上传失败')); },
        };
        const opts = {};
        if (ctrl.signal) opts.signal = ctrl.signal;
        let p = null;
        try { p = uploader.upload(file, cb, opts); } catch (e) { done(false, e); return; }
        if (!p || typeof p.then !== 'function') return;
        // 豆包 uploader.upload 的 Promise 会先返回任务编号字符串，真正结果走 complete 回调，不能被字符串抢先结束
        Promise.resolve(p).then(
          (r) => {
            if (r === null || r === undefined) { done(false, new Error('上传没有启动成功，请确认豆包已登录后再点重试')); return; }
            if (typeof r !== 'object') return;
            const norm = normUploadRes(r);
            const ur = (norm && norm.uploadResult) || (norm && norm.data && norm.data.uploadResult) || {};
            if (ur.Uri || ur.uri || ur.Vid || ur.vid) done(true, norm);
          },
          (e) => done(false, e)
        );
      });
    },
  };
})();
`;

const TOOL_DEFS = {
  upscale_image: { label: '图片变清晰', kind: 'image', canvasType: 5 },
  cutout: { label: '抠图去背景', kind: 'image', canvasType: 4 },
  outpaint: { label: '扩图', kind: 'image', canvasType: 6 },
  erase: { label: '消除', kind: 'image', canvasType: 7 },
  layer_split: { label: '拆图层', kind: 'image', canvasType: 2 },
  edit_image: { label: '指令改图', kind: 'image', canvasType: 11 },
  fast_edit: { label: '快速改图', kind: 'image', canvasType: 12 },
  video_upscale: { label: '视频变清晰', kind: 'video', canvasType: 51 },
  video_desub: { label: '视频去字幕', kind: 'video', canvasType: 52 },
};

function isMockMode() {
  return process.env.HERONBO_NATIVE_MOCK === '1';
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const FAIL_CODE_NAMES = /^(COMMERCE_FAIL|REVIEW_FAIL|GENERATE_FAIL|COPYRIGHT_FAIL|PORTRAIT_FAIL|FAIL|FAILED|ERROR|UNKNOWN|UNKNOWN_ERROR|GENERATE_ERROR|TASK_FAILED|SUCCESS)$/i;

function cleanFailText(val) {
  if (val === undefined || val === null) return '';
  let s = typeof val === 'string' ? val : (typeof val === 'number' ? String(val) : '');
  s = s.trim();
  if (!s) return '';
  s = s.replace(/^(COMMERCE_FAIL|REVIEW_FAIL|GENERATE_FAIL|COPYRIGHT_FAIL|PORTRAIT_FAIL)\s*[:：]\s*/i, '').trim();
  return s;
}

function isGenericFailText(text) {
  const s = cleanFailText(text);
  if (!s) return true;
  if (FAIL_CODE_NAMES.test(s)) return true;
  if (/^error[:：]?\s*\d*$/i.test(s) || /^code[=:\s]+\d+$/i.test(s)) return true;
  const compact = s.replace(/[\s，。！!、：:（）()「」"'“”]/g, '');
  return /^(抱歉)?(本次|这次|该次)?(视频|图片|图像|内容|任务|作品|生成任务)?(生成|创作|处理|执行)?(失败|没成功|出错|异常)(了)?(请)?(稍等|稍后|等会儿)?(重试|再试|再试一次|再试下|尝试一下|刷新重试)?(一下|吧)?$/.test(compact)
    || /^(系统|服务|网络)(繁忙|异常|错误|开小差)(请)?(稍后再试|稍后重试|重试)?$/.test(compact)
    || /^(抱歉)?操作失败(请)?(稍后)?重试$/.test(compact);
}

function isReadableFailReason(s) {
  if (!s || s.length < 2 || isGenericFailText(s)) return false;
  if (/^https?:\/\//i.test(s)) return false;
  if (/^[A-Z0-9_:.\-]+$/.test(s) && !/[一-龥]/.test(s)) return false;
  const core = s.replace(/(生成|创作|处理|执行)?(失败|出错|没成功)(了)?/g, '').replace(/[\s，。！!、：:请稍后再试重换一二下]/g, '');
  if (core.length < 2 && !/版权|审核|敏感|肖像|额度|会员|超时|繁忙|参数|copyright|timeout/i.test(s)) return false;
  return true;
}

function trimFailSnippet(text, maxLen = 110) {
  let s = cleanFailText(text)
    .replace(/^(非常抱歉|抱歉|很遗憾)[，,]\s*/, '')
    .replace(/\s*\n+\s*/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!s) return '';
  if (s.length <= maxLen) return s;
  const cut = s.slice(0, maxLen);
  const lastStop = Math.max(cut.lastIndexOf('。'), cut.lastIndexOf('；'), cut.lastIndexOf('！'));
  if (lastStop >= 30) return cut.slice(0, lastStop + 1);
  return cut.slice(0, maxLen - 1) + '…';
}

function pickReplyFailureText(replyTexts) {
  if (!Array.isArray(replyTexts) || !replyTexts.length) return '';
  const candidates = [];
  for (const item of replyTexts) {
    const s = String(item || '').trim();
    if (!s || s.length < 8 || s.length > 600) continue;
    if (/正在思考|思考完成|正在生成|生成中|已为你生成|快来看|排队中|请稍候/.test(s) && !/失败|版权|审核|肖像|无法生成|未通过/.test(s)) continue;
    if (!/版权|著作权|侵权|审核|违规|敏感|肖像|分身|人脸|冒充|伪造|无法生成|不能生成|暂时无法|未通过|没通过|失败|更换素材|调整描述|未消耗|内容规范|安全限制|不适合|授权/.test(s)) continue;
    const parts = s.split(/(?<=[。！？!?；;])|\n+/).map((x) => x.trim()).filter(Boolean);
    let merged = '';
    for (const part of parts) {
      if (/版权|著作权|侵权|审核|违规|敏感|肖像|分身|人脸|冒充|伪造|无法生成|不能生成|暂时无法|未通过|没通过|失败|更换素材|调整描述|未消耗|内容规范|安全限制|授权/.test(part)) {
        merged += (merged && !/[。！？!?]$/.test(merged) ? '。' : '') + part;
      }
    }
    const finalText = trimFailSnippet(merged || s, 120);
    if (!finalText || isGenericFailText(finalText)) continue;
    let score = 0;
    if (/版权|著作权|copyright/.test(finalText)) score += 40;
    if (/肖像|分身|人脸/.test(finalText)) score += 30;
    if (/冒充|伪造/.test(finalText)) score += 25;
    if (/审核|未通过|没通过|违规/.test(finalText)) score += 20;
    if (/未消耗.*额度/.test(finalText)) score += 15;
    if (finalText.length >= 20) score += 10;
    candidates.push({ text: finalText, score });
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates.length ? candidates[0].text : '';
}

function describeGenerationFailure(input = {}, kind = 'video') {
  const kindLabel = kind === 'video' ? '视频' : '图片';
  const rawMsgs = [];
  for (const m of (Array.isArray(input.messages) ? input.messages : [])) {
    const s = cleanFailText(m);
    if (s && !rawMsgs.includes(s)) rawMsgs.push(s);
  }
  const replyHit = cleanFailText(input.replyPick || '') || pickReplyFailureText(input.replyTexts);
  const specifics = rawMsgs.filter(isReadableFailReason);
  specifics.sort((a, b) => Number(/[一-龥]/.test(b)) - Number(/[一-龥]/.test(a)));
  const pool = [];
  if (replyHit) pool.push(replyHit);
  for (const s of specifics) if (!pool.includes(s)) pool.push(s);

  const codes = (Array.isArray(input.codes) ? input.codes : []).map((c) => String(c).toUpperCase()).filter(Boolean);
  const allBlob = rawMsgs.concat(input.replyTexts || []).join(' ') + ' ' + codes.join(' ') + ' ' + replyHit;

  const findInPool = (re) => pool.find((s) => re.test(s)) || '';

  // 1. 版权限制：优先用上游/官方异步回复原话（保留「本次未消耗额度」等官方承诺）
  if (/版权|著作权|侵权|未经授权|未授权|copyright|知识产权/i.test(allBlob)) {
    const fromPool = findInPool(/版权|著作权|侵权|未经授权|未授权|copyright/i);
    if (fromPool) {
      let t = trimFailSnippet(fromPool, 120);
      if (!/换|调整|更换|修改/.test(t) && t.length < 85) t += ' 换个角色叫法、去掉知名 IP 名或换张参考图再试';
      return { category: 'copyright', text: t };
    }
    return { category: 'copyright', text: '可能涉及版权限制：提示词或参考图里有受保护的角色/形象，换角色叫法、去掉知名 IP 名或换张参考图再试' };
  }

  // 2. 真人肖像 / 分身认证
  if (/肖像|分身|人脸.{0,6}(认证|限制|审核|保护)|真人.{0,6}(认证|分身|审核)|未认证.{0,4}(脸|人|肖像)|portrait|replica/i.test(allBlob)) {
    const fromPool = findInPool(/肖像|分身|人脸|真人|portrait|replica/i);
    if (fromPool) return { category: 'portrait', text: trimFailSnippet(fromPool, 115) };
    return { category: 'portrait', text: '涉及真人肖像保护：参考图可能含没做分身认证的真人脸，去豆包认证分身或换非真人参考图' };
  }

  // 3. 冒充他人 / 伪造身份
  if (/冒充|伪造身份|误导他人|impersonation/i.test(allBlob)) {
    const fromPool = findInPool(/冒充|伪造|误导|impersonation/i);
    if (fromPool) return { category: 'impersonation', text: trimFailSnippet(fromPool, 115) };
    return { category: 'impersonation', text: '这段内容可能涉及冒充他人或伪造身份，豆包没让生成，换一下人物身份描述再试' };
  }

  // 4. 额度 / 会员 / 付费墙
  const commerceHit = input.paywall || codes.some((c) => c.includes('COMMERCE')) || codes.includes('1') || /余额不足|点数不足|额度不足|次数不足|会员|付费|开通|insufficient|quota|payment/i.test(allBlob);
  if (commerceHit) {
    const fromPool = findInPool(/额度|次数|会员|开通|付费|余额|点数|quota|insufficient/i);
    if (fromPool) return { category: 'commerce', text: trimFailSnippet(fromPool, 110) };
    return { category: 'commerce', text: '生成额度不够或当前模型要会员（这次没扣费），去豆包「我的」看额度或换个模型再试' };
  }

  // 5. 内容审核 / 违规（区分「有具体原文」和「只有审核码」）
  const reviewHit = codes.some((c) => c.includes('REVIEW')) || codes.includes('2') || /审核|违规|敏感|安全风险|内容规范|review|risk|audit/i.test(allBlob);
  if (reviewHit) {
    const fromPool = findInPool(/审核|违规|敏感|规范|风险|限制|安全|更换|调整|涉/i) || pool[0] || '';
    if (fromPool && !/^(内容)?审核(未|没)?通过$/.test(fromPool)) {
      let t = trimFailSnippet(fromPool, 110);
      if (t.length < 12 && !/换|改|调整/.test(t)) t += '，换张参考图或改下提示词再试';
      return { category: 'review', text: t };
    }
    return { category: 'review', text: '内容审核没通过，豆包没展开具体拦截点（常见是敏感词、冲突画面或参考图踩线）' };
  }

  // 6. 超时 / 繁忙 / 参数等明确具体原文：直接尊重上游说法
  if (pool.length) {
    return { category: 'upstream', text: trimFailSnippet(pool[0], 110) };
  }

  // 7. 上游确实只给了泛化失败提示：如实说明上游没给原因，绝不瞎编是版权
  if (input.taskFailed || codes.some((c) => c.includes('GENERATE') || c === '3' || c.includes('FAIL'))) {
    return {
      category: 'generic',
      text: `豆包只回了「生成失败」，没写具体原因（常见是版权角色、${kindLabel === '视频' ? '真人肖像' : '敏感画面'}或内容审核限制）`,
    };
  }
  return {
    category: 'generic',
    text: kind === 'video'
      ? '这次视频没生成出来，豆包没给具体原因（常见是版权角色、肖像或审核限制）'
      : '这次图片没生成出来，豆包没给具体原因（常见是提示词审核或参考图限制）',
  };
}

function humanizeError(err) {
  if (err && typeof err.userMessage === 'string' && err.userMessage.trim()) return err.userMessage.trim();
  const raw0 = String((err && err.message) || err || '出了点问题');
  const codeHint = String((err && err.code) || '').toUpperCase();
  const stripped = raw0.replace(/^(COMMERCE_FAIL|REVIEW_FAIL|GENERATE_FAIL|COPYRIGHT_FAIL|PORTRAIT_FAIL)\s*[:：]\s*/i, '').trim();
  if (raw0.includes('NEED_CONFIRM') || codeHint === 'NEED_CONFIRM') return '还没有确认，所以没提交生成';
  if (raw0.includes('NO_PAGE') || raw0.includes('ECONNREFUSED') || raw0.includes('fetch failed') || raw0.includes('WebSocket')) {
    return '没连上豆包工作，先打开豆包工作（保持普通聊天页开着），再点重试';
  }
  if (raw0.includes('11903')) return '画布刚才被别的操作更新了一下，正在自动重试';
  if (raw0.includes('TOO_MANY_REFS')) return raw0.replace(/^.*TOO_MANY_REFS[:：]?\s*/, '');

  if (codeHint.includes('COMMERCE') || raw0.includes('COMMERCE_FAIL') || raw0.includes('paywall') || /insufficient|余额不足|点数不足|会员/i.test(raw0)) {
    return describeGenerationFailure({ messages: [stripped], codes: ['COMMERCE_FAIL'], paywall: true }, 'video').text;
  }
  if (codeHint.includes('REVIEW') || raw0.includes('REVIEW_FAIL') || /review|审核/i.test(raw0)) {
    return describeGenerationFailure({ messages: [stripped], codes: ['REVIEW_FAIL'] }, 'video').text;
  }
  if (codeHint.includes('COPYRIGHT') || codeHint.includes('PORTRAIT')) {
    return describeGenerationFailure({ messages: [stripped], codes: [codeHint] }, 'video').text;
  }
  if (codeHint === 'GENERATE_FAIL' || raw0.includes('GENERATE_FAIL')) {
    return describeGenerationFailure({ messages: [stripped], codes: ['GENERATE_FAIL'] }, 'video').text;
  }
  if (isGenericFailText(stripped)) {
    return describeGenerationFailure({ messages: [stripped], codes: codeHint ? [codeHint] : [] }, 'video').text;
  }
  return stripped.length > 180 ? stripped.slice(0, 180) : stripped;
}function ratioToSize(ratio, base = 360) {
  const m = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(String(ratio || ''));
  if (!m) return { width: base, height: Math.round(base * 4 / 3) };
  const w = Number(m[1]);
  const h = Number(m[2]);
  if (!w || !h) return { width: base, height: Math.round(base * 4 / 3) };
  if (w >= h) return { width: base, height: Math.round(base * h / w) };
  return { width: Math.round(base * w / h), height: base };
}

class DoubaoNativeBridge {
  constructor(store, opts = {}) {
    this.store = store;
    this.opts = opts || {};
    this.ws = null;
    this.wsTargetUrl = '';
    this.wsConnecting = null;
    this.nextId = 1;
    this.pending = new Map();
    this.stateFile = path.join(store.dataDir, 'doubao-native-state.json');
    this.modelsCacheFile = path.join(store.dataDir, 'native-models-cache.json');
    this.state = this._readJsonSync(this.stateFile, {});
    this.modelsCache = { models: null, source: '', fetchedAt: 0 };
    this.uploaders = {};
    this.uploadCache = new Map();
    this.uploadSeq = 1;
    this.submitChain = Promise.resolve();
    this._statusCache = null;
    this._statusAt = 0;
    this._creditsCache = null;
    this._creditsAt = 0;
    this._onMockTask = null;
  }

  _readJsonSync(file, fallback) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
  }

  async _writeJsonAtomic(file, data) {
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp-' + process.pid;
    await fsp.writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
    await fsp.rename(tmp, file);
  }

  cdpPort() {
    return Number(process.env.HERONBO_CDP_PORT || (this.store.getConfig && this.store.getConfig().doubaoworkPort) || 9333) || 9333;
  }

  async findTarget() {
    const port = this.cdpPort();
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) throw Object.assign(new Error('NO_PAGE: 读取页面列表失败'), { code: 'NO_PAGE' });
    const list = await res.json();
    const pages = (Array.isArray(list) ? list : []).filter((t) => t && t.type === 'page' && t.webSocketDebuggerUrl);
    const chatPages = pages.filter((t) => String(t.url || '').includes('doubaowork-chat'));
    if (chatPages.length) {
      chatPages.sort((a, b) => Number(String(b.url).includes('/chat/')) - Number(String(a.url).includes('/chat/')));
      return chatPages[0];
    }
    const extPages = pages.filter((t) => String(t.url || '').startsWith('chrome-extension://') && !/background/i.test(String(t.url)));
    if (extPages.length) return extPages[0];
    const err = new Error('NO_PAGE: 没找到豆包工作的聊天页面');
    err.code = 'NO_PAGE';
    throw err;
  }

  closeWs() {
    const ws = this.ws;
    this.ws = null;
    this.wsTargetUrl = '';
    if (ws) { try { ws.close(); } catch {} }
    for (const [, item] of this.pending) {
      clearTimeout(item.timer);
      item.reject(new Error('连接已断开'));
    }
    this.pending.clear();
  }

  async ensureWs() {
    if (this.ws && this.ws.readyState === 1) return this.ws;
    if (this.wsConnecting) return this.wsConnecting;
    this.wsConnecting = (async () => {
      const target = await this.findTarget();
      const ws = new WebSocket(target.webSocketDebuggerUrl);
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('连接豆包页面超时')), 8000);
        ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
        ws.addEventListener('error', (ev) => { clearTimeout(timer); reject(new Error('连接豆包页面失败')); }, { once: true });
      });
      this.ws = ws;
      this.wsTargetUrl = target.id || target.url;
      ws.addEventListener('message', (ev) => {
        let msg;
        try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
        if (!msg || !msg.id) return;
        const item = this.pending.get(msg.id);
        if (!item) return;
        this.pending.delete(msg.id);
        clearTimeout(item.timer);
        if (msg.error) item.reject(new Error(msg.error.message || '调试命令失败'));
        else item.resolve(msg.result);
      });
      const onClose = () => {
        if (this.ws === ws) this.closeWs();
      };
      ws.addEventListener('close', onClose);
      ws.addEventListener('error', onClose);
      try { await this.send('Runtime.enable', {}, 8000); } catch {}
      return ws;
    })();
    try { return await this.wsConnecting; } finally { this.wsConnecting = null; }
  }

  send(method, params = {}, timeoutMs = 60000) {
    const ws = this.ws;
    if (!ws || ws.readyState !== 1) return Promise.reject(new Error('连接未就绪'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('等待豆包响应超时'));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  async evaluate(bodyJs, args = [], timeoutMs = 60000) {
    await this.ensureWs();
    const argJson = JSON.stringify(args).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
    const wrapped = `try {\n${bodyJs}\n} catch (__e) {\n  const __d = __e && __e.response && __e.response.data;\n  const __extra = __d ? (typeof __d === 'string' ? __d : JSON.stringify(__d)) : '';\n  const __msg = (__e && __e.message) ? __e.message : String(__e);\n  const __code = __e && __e.bizCode !== undefined && __e.bizCode !== null ? String(__e.bizCode) : (__e && __e.code !== undefined && __e.code !== null && /^\\d+$/.test(String(__e.code)) ? String(__e.code) : '');\n  const __full = (__msg + (__extra && !__msg.includes(__extra) ? ' | ' + __extra : '') + (__code ? ' [code=' + __code + ']' : '')).slice(0, 500);\n  throw new Error(__full || '页面请求失败');\n}`;
    const expression = `(async () => {\n${ENSURE_REQ_JS}\nconst __args = ${argJson};\n${wrapped}\n})()`;
    let resp;
    try {
      resp = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, timeoutMs);
    } catch (err) {
      if (/断开|未就绪|超时/.test(String(err.message || ''))) this.closeWs();
      throw err;
    }
    if (resp && resp.exceptionDetails) {
      const ex = resp.exceptionDetails;
      const desc = ex.exception && (ex.exception.description || ex.exception.value) || ex.text || '页面执行失败';
      const err = new Error(String(desc).split('\n')[0]);
      if (String(desc).includes('HB_PAGE_LOADING')) err.code = 'HB_PAGE_LOADING';
      throw err;
    }
    return resp && resp.result ? resp.result.value : undefined;
  }

  async status({ refreshModels = false } = {}) {
    if (!refreshModels && this._statusCache && Date.now() - this._statusAt < 8000) return this._statusCache;
    if (isMockMode()) {
      const modelsRes = await this.listModels({ force: false }).catch(() => ({ models: FALLBACK_MODELS, source: 'fallback' }));
      const out = {
        ok: true,
        state: 'ready',
        message: '演示模式：正在本机模拟出图和出片，不会扣豆包任何次数',
        mock: true,
        freeCount: 10,
        hasGeneratingTask: false,
        modelsSource: modelsRes.source || 'fallback',
        modelCount: (modelsRes.models || []).length,
        checkedAt: Date.now(),
      };
      this._statusCache = out;
      this._statusAt = Date.now();
      return out;
    }
    try {
      const info = await this.evaluate(`
        const svc = await window.__hbMod.creativity();
        let remain = null, hasGen = false;
        try {
          const vi = await window.__hbMod.videoInfo();
          const q = await vi.QueryVideoGenInfo({});
          const d = (q && q.data) ? q.data : q;
          if (d && d.remain_count !== undefined) remain = Number(d.remain_count);
          if (d && typeof d.has_generating_task === 'boolean') hasGen = d.has_generating_task;
        } catch (e) {}
        return { remain, hasGen, hasApi: Boolean(svc) };
      `, [], 15000);
      let modelsInfo = { models: this.modelsCache.models || FALLBACK_MODELS, source: this.modelsCache.models ? this.modelsCache.source : 'fallback' };
      if (refreshModels || !this.modelsCache.models || Date.now() - this.modelsCache.fetchedAt > 30 * 60 * 1000) {
        modelsInfo = await this.listModels({ force: refreshModels }).catch(() => ({ models: FALLBACK_MODELS, source: 'fallback' }));
      }
      const out = {
        ok: Boolean(info && info.hasApi),
        state: info && info.hasApi ? 'ready' : 'need_login',
        message: info && info.hasApi
          ? (info.remain !== null ? `已连上豆包，可以直接生成（免费视频次数还剩 ${info.remain} 次）` : '已连上豆包，可以直接生成')
          : '豆包服务还没准备好，等几秒刷新看看',
        mock: false,
        freeCount: info && info.remain !== null ? info.remain : null,
        hasGeneratingTask: Boolean(info && info.hasGen),
        modelsSource: modelsInfo.source || 'fallback',
        modelCount: (modelsInfo.models || []).length,
        checkedAt: Date.now(),
      };
      this._statusCache = out;
      this._statusAt = Date.now();
      return out;
    } catch (err) {
      const message = humanizeError(err);
      const out = {
        ok: false,
        state: 'offline',
        message,
        mock: false,
        freeCount: null,
        hasGeneratingTask: false,
        modelsSource: this.modelsCache.models ? this.modelsCache.source : 'fallback',
        modelCount: (this.modelsCache.models || FALLBACK_MODELS).length,
        checkedAt: Date.now(),
      };
      this._statusCache = out;
      this._statusAt = Date.now();
      return out;
    }
  }

  // 只读查询豆包账户的免费视频次数、个人积分余额与积分流水（后台调用，不点界面、不消耗任何额度）
  async queryCredits({ detail = false, fresh = false } = {}) {
    if (isMockMode()) {
      return {
        ok: true, mock: true, freeCount: 10, hasGeneratingTask: false,
        creditNum: 0, creditText: '积分', creditDesc: '积分可用于视频生成等功能',
        planLabel: '演示模式', enterprise: false, history: [], historyMore: false, checkedAt: Date.now(),
      };
    }
    if (!fresh && this._creditsCache && Date.now() - this._creditsAt < (detail ? 3000 : 8000)) {
      return { ...this._creditsCache, fromCache: true };
    }
    const info = await this.evaluate(String.raw`
      const out = {};
      const jobs = [];
      jobs.push((async () => {
        try {
          const vi = await window.__hbMod.videoInfo();
          const q = await vi.QueryVideoGenInfo({});
          out.video = (q && q.data) ? q.data : q;
        } catch (e) { out.videoErr = String(e && e.message || e).slice(0, 120); }
      })());
      jobs.push((async () => {
        try {
          const cp = await window.__hbMod.credit();
          if (cp && typeof cp.AGWGetCreditNumAndOptionalTasks === 'function') {
            const c = await cp.AGWGetCreditNumAndOptionalTasks({ need_tasks: false });
            out.credit = (c && c.data) ? c.data : c;
          }
          if (__args[0] && cp && typeof cp.AGWGetCreditUsageHistory === 'function') {
            try {
              const h = await cp.AGWGetCreditUsageHistory({ size: 15 });
              out.hist = (h && h.data) ? h.data : h;
            } catch (e) {}
          }
        } catch (e) { out.creditErr = String(e && e.message || e).slice(0, 120); }
      })());
      jobs.push((async () => {
        try {
          const qMod = await window.__hbMod.quota();
          if (qMod && typeof qMod.AGWGetSubscriptionQuotaSummary === 'function') {
            const s = await qMod.AGWGetSubscriptionQuotaSummary({ product_line: 'membership' });
            out.quota = (s && s.data) ? s.data : s;
          }
        } catch (e) {}
      })());
      await Promise.all(jobs);
      return out;
    `, [Boolean(detail)], 22000);

    const vd = (info && info.video) || {};
    const ci = (info && info.credit && info.credit.credit_info) || {};
    const qd = (info && info.quota) || {};
    const curSub = qd.current_subscription || {};
    const memberInfo = qd.member_info || {};
    const histData = (info && info.hist) || {};
    const rawItems = Array.isArray(histData.items) ? histData.items : [];
    const history = rawItems.slice(0, 15).map((it) => {
      if (!it || typeof it !== 'object') return { text: String(it || ''), amount: null, time: '' };
      const amount = it.credit_num ?? it.amount ?? it.credit_amount ?? it.change_num ?? it.num ?? it.value ?? null;
      const title = it.title || it.desc || it.name || it.reason || it.remark || it.biz_name || it.type_text || '积分变动';
      const ts = Number(it.create_time || it.created_at || it.time || 0);
      const time = ts > 0 ? new Date(ts > 1e12 ? ts : ts * 1000).toISOString() : '';
      return { title: String(title).slice(0, 60), amount: amount !== null ? Number(amount) : null, time };
    });

    const out = {
      ok: Boolean(vd && vd.remain_count !== undefined) || Boolean(info && info.credit),
      mock: false,
      freeCount: vd && vd.remain_count !== undefined ? Number(vd.remain_count) : null,
      hasGeneratingTask: Boolean(vd && vd.has_generating_task),
      betaUser: Boolean(vd && vd.is_beta_user),
      creditNum: ci.total_credit_num !== undefined && ci.total_credit_num !== null ? Number(ci.total_credit_num) : null,
      creditText: String(ci.credit_text || '积分'),
      creditDesc: String(ci.credit_desc_text || '积分可用于视频生成等功能'),
      planLabel: String((curSub.display && curSub.display.short_name) || '免费体验'),
      enterprise: Boolean(memberInfo.hasEnterpriseSubscription),
      history,
      historyMore: Boolean(histData.has_more),
      checkedAt: Date.now(),
    };
    this._creditsCache = out;
    this._creditsAt = Date.now();
    return out;
  }

  async listModels({ force = false } = {}) {
    if (!force && this.modelsCache.models && Date.now() - this.modelsCache.fetchedAt < 30 * 60 * 1000) {
      return { models: this.modelsCache.models, source: this.modelsCache.source || 'cache', fetchedAt: this.modelsCache.fetchedAt };
    }
    if (!force && !this.modelsCache.models) {
      const disk = this._readJsonSync(this.modelsCacheFile, null);
      if (disk && Array.isArray(disk.models) && disk.models.length === 11 && Date.now() - (disk.fetchedAt || 0) < 6 * 3600 * 1000) {
        this.modelsCache = { models: disk.models, source: 'cache', fetchedAt: disk.fetchedAt || Date.now() };
        if (isMockMode()) return { models: this.modelsCache.models, source: 'cache', fetchedAt: this.modelsCache.fetchedAt };
      }
    }
    if (isMockMode()) {
      if (!this.modelsCache.models) this.modelsCache = { models: FALLBACK_MODELS.map((m) => ({ ...m })), source: 'fallback', fetchedAt: Date.now() };
      return { models: this.modelsCache.models, source: this.modelsCache.source, fetchedAt: this.modelsCache.fetchedAt };
    }
    try {
      const parsed = await this.evaluate(`
        const M = await window.__hbMod.actionBar();
        const fn = M && M.AGWGetActionBarItemConf;
        if (typeof fn !== 'function') throw new Error('找不到模型菜单接口');
        const base = { language_code: 'zh-CN', bot_id: '7338286299411103781', biz_param: { client_scene: 'canvas' } };
        const IMG_ITEM_ID = '50880019755909634';
        const VID_ITEM_ID = '50880019755910146';
        const [imgRes, vidRes] = await Promise.all([
          fn({ ...base, item_ids: [IMG_ITEM_ID] }),
          fn({ ...base, item_ids: [VID_ITEM_ID] }),
        ]);
        function unwrap(r) { return (r && r.data && typeof r.data === 'object') ? r.data : r; }
        function deepParse(v) {
          let cur = v;
          for (let i = 0; i < 7; i++) {
            if (typeof cur !== 'string') return cur;
            const t = cur.trim();
            if (!t.startsWith('{') && !t.startsWith('[')) return cur;
            try { cur = JSON.parse(t); } catch (e) { return cur; }
          }
          return cur;
        }
        function parseSelector(s) {
          if (!s || typeof s !== 'object') return s;
          return { ...s, template: deepParse(s.template) };
        }
        function extract(res, expectedId) {
          const d = unwrap(res) || {};
          const il = d.item_list || {};
          const first = Array.isArray(il) ? (il.find(x => String(x.item_id) === expectedId) || il[0]) : (il[expectedId] || Object.values(il)[0]);
          if (!first || !first.instruction_conf) throw new Error('模型菜单返回为空: ' + expectedId);
          const itemList = first.instruction_conf.instruction_item_list || [];
          const root = deepParse(itemList[0] && itemList[0].template) || {};
          const sl = (root.selector_list || []).map(parseSelector).map(s => {
            if (!s || !s.template) return s;
            const t = { ...s.template };
            if (t.configs) {
              const configs = {};
              for (const [k, cfg] of Object.entries(t.configs)) {
                if (!cfg || typeof cfg !== 'object') continue;
                configs[k] = { ...cfg, selectors: Array.isArray(cfg.selectors) ? cfg.selectors.map(parseSelector) : [] };
              }
              t.configs = configs;
            }
            return { ...s, template: t };
          });
          return { name: first.name, selector_list: sl };
        }
        return { img: extract(imgRes, IMG_ITEM_ID), vid: extract(vidRes, VID_ITEM_ID) };
      `, [], 25000);
      const models = this._normalizeLiveMenu(parsed);
      if (!models || models.length < 5) throw new Error('解析出的模型数量异常');
      this.modelsCache = { models, source: 'live', fetchedAt: Date.now() };
      await this._writeJsonAtomic(this.modelsCacheFile, this.modelsCache).catch(() => {});
      return { models, source: 'live', fetchedAt: this.modelsCache.fetchedAt };
    } catch (err) {
      if (this.modelsCache.models) return { models: this.modelsCache.models, source: 'cache', fetchedAt: this.modelsCache.fetchedAt };
      const disk = this._readJsonSync(this.modelsCacheFile, null);
      if (disk && Array.isArray(disk.models) && disk.models.length) {
        this.modelsCache = { models: disk.models, source: 'cache', fetchedAt: disk.fetchedAt || Date.now() };
        return { models: this.modelsCache.models, source: 'cache', fetchedAt: this.modelsCache.fetchedAt };
      }
      return { models: FALLBACK_MODELS.map((m) => ({ ...m })), source: 'fallback', fetchedAt: Date.now() };
    }
  }

  _normalizeLiveMenu(parsed) {
    if (!parsed || !parsed.img || !parsed.vid) return null;
    const parseSide = (rawMenu, kind) => {
      const sl = Array.isArray(rawMenu.selector_list) ? rawMenu.selector_list : [];
      const mSel = sl.find((s) => s.template && Array.isArray(s.template.option_list) && s.template.option_list[0] && (s.template.option_list[0].extra?.actionbar_commerce_gate_id || s.template.option_list[0].option_key === 'Seedream 5.5' || s.template.option_list[0].option_key === 'seedance_v2.6'));
      const cSel = sl.find((s) => s.template && s.template.configs);
      if (!mSel) return [];
      const baseById = new Map(FALLBACK_MODELS.map((m) => [m.nativeModel, m]));
      const byLocalKey = new Map(FALLBACK_MODELS.map((m) => [m.nativeModel, m]));
      const configsList = cSel ? Object.values(cSel.template.configs || {}).filter(Boolean) : [];
      const out = [];
      for (const o of mSel.template.option_list) {
        const useModel = String(o.option_key || '');
        const base = baseById.get(useModel);
        if (!base) continue; // 只保留我们已映射好的 11 个正式模型，避免冒出无法提交的未知档位
        const cfg = configsList.find((c) => String(c.id) === useModel || c.title === o.display_text || c.title === o.option_key || c.title === base.label) || {};
        const sels = Array.isArray(cfg.selectors) ? cfg.selectors : [];
        const findSel = (labels) => sels.find((s) => {
          const label = (s.template && s.template.label) || '';
          const key = ((s.template && s.template.key) || '').toLowerCase();
          return labels.some((l) => label.includes(l) || key.includes(l.toLowerCase()));
        });
        const ratioSel = findSel(['比例', 'ratio']);
        const durSel = findSel(['时长', 'duration']);
        const qualSel = findSel(['清晰', '分辨率', 'resolution']);
        const ratios = ratioSel && Array.isArray(ratioSel.template.option_list) && ratioSel.template.option_list.length
          ? ratioSel.template.option_list.map((x) => { const k = String(x.option_key || ''); return /^\d+(\.\d+)?:\d+/.test(k) || k === 'auto' ? k : String(x.display_text || k); })
          : base.ratios.slice();
        let duration = base.duration ? { ...base.duration } : null;
        if (kind === 'video' && durSel) {
          const dt = durSel.template;
          if (dt.lower_bound != null || dt.upper_bound != null) {
            const lo = Number(dt.lower_bound) || (base.duration ? base.duration.min : 4);
            const hi = Number(dt.upper_bound) || (base.duration ? base.duration.max : 30);
            const defNum = Number(dt.default_selected_duration) || lo;
            duration = { min: Math.min(lo, hi), max: Math.max(lo, hi), default: Math.min(Math.max(lo, defNum), Math.max(lo, hi)) };
          } else if (Array.isArray(dt.option_list) && dt.option_list.length) {
            const nums = dt.option_list.map((x) => Number(String(x.option_key || x.display_text).replace(/s$/i, ''))).filter((n) => Number.isFinite(n) && n > 0);
            if (nums.length) {
              const idx = dt.default_selection_index || 0;
              const defNum = Number(String(dt.option_list[idx]?.option_key || '').replace(/s$/i, ''));
              duration = { min: Math.min(...nums), max: Math.max(...nums), default: Number.isFinite(defNum) && defNum > 0 ? defNum : Math.min(...nums) };
            }
          }
        }
        const qualities = qualSel && Array.isArray(qualSel.template.option_list)
          ? qualSel.template.option_list.map((x) => ({ value: String(x.option_key), label: String(x.display_text || x.option_key) }))
          : [];
        let defaultQuality = '';
        if (qualSel && qualities.length) {
          const dq = qualSel.template.option_list[qualSel.template.default_selection_index || 0] || qualSel.template.option_list[0];
          defaultQuality = String(dq.option_key);
        }
        out.push({
          ...base,
          label: String(o.display_text || base.label),
          ratios,
          duration,
          qualities,
          hasQualityParam: qualities.length > 0,
          defaultQuality: defaultQuality || base.defaultQuality || '',
          subsOnly: Boolean(o.extra && o.extra.subs_only_tag === 'enhanced'),
          refRuleText: (cfg.model_input_rule && cfg.model_input_rule.display_text) || base.refRuleText || '',
          liveExtra: o.extra || {},
        });
      }
      return out;
    };
    const imgs = parseSide(parsed.img, 'image');
    const vids = parseSide(parsed.vid, 'video');
    if (!imgs.length || !vids.length) return null;
    return [...imgs, ...vids];
  }

  async _resolveModelInfo(modelId, kind, quality) {
    const { models } = await this.listModels({ force: false }).catch(() => ({ models: FALLBACK_MODELS }));
    const list = (models && models.length ? models : FALLBACK_MODELS);
    const requested = String(modelId || '').trim();
    let m = list.find((item) => item.id === requested || item.model === requested || item.nativeModel === requested);
    if (!m && requested === 'seedream_4.0') m = list.find((item) => item.id === 'seedream_5.5');
    if (!m) m = list.find((item) => item.kind === (kind === 'video' ? 'video' : 'image') && item.default) || list.find((item) => item.kind === (kind === 'video' ? 'video' : 'image'));
    return m;
  }

  async _assetLocalInfo(assetId) {
    const asset = this.store.getAsset(assetId);
    if (!asset) throw new Error(`参考素材不存在（编号 ${String(assetId).slice(0, 8)}），请重新添加参考图`);
    const file = this.store.assetPath(asset);
    if (!fs.existsSync(file)) throw new Error('参考素材文件不在磁盘上了，请重新上传这张素材');
    const stat = await fsp.stat(file);
    const hash = crypto.createHash('sha256');
    hash.update(fs.readFileSync(file));
    const ext = String(path.extname(file) || '').toLowerCase();
    const mimeMap = {
      '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
      '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
      '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.flac': 'audio/flac', '.aac': 'audio/aac',
    };
    const kind = asset.kind === 'video' ? 'video' : (asset.kind === 'audio' ? 'audio' : 'image');
    const rawName = String(asset.name || path.basename(file) || '素材').trim();
    const fileName = path.extname(rawName) ? rawName : (path.basename(file) + (ext || (kind === 'audio' ? '.mp3' : '')));
    return {
      assetId,
      kind,
      file,
      size: stat.size,
      name: fileName,
      ext,
      mime: asset.mime || mimeMap[ext] || (kind === 'video' ? 'video/mp4' : (kind === 'audio' ? 'audio/mpeg' : 'image/png')),
      w: Number(asset.w) || 0,
      h: Number(asset.h) || 0,
      duration: Number(asset.duration) || 0,
      sha: hash.digest('hex'),
    };
  }

  async _ensureUploaderReady(kind) {
    if (this.uploaders[kind]) return true;
    await this.evaluate(`
      const kind = __args[0];
      const svc = await window.__hbMod.uploadSvc();
      if (!svc) throw new Error('上传服务还没准备好，稍等几秒再试');
      if (kind === 'video') {
        const mediaOpts = await window.__hbMod.uploadOpts();
        await svc.initUploader(mediaOpts ? { mediaUploaderOptions: mediaOpts } : {});
        const u = await svc.getUploader('video');
        if (!u) throw new Error('视频上传器初始化失败');
        window.__hbNativeUploaderVideo = u;
      } else {
        await svc.initUploader({});
        const u = await svc.getUploader('image');
        if (!u) throw new Error('图片上传器初始化失败');
        window.__hbNativeUploaderImage = u;
      }
      return true;
    `, [kind], 60000);
    this.uploaders[kind] = true;
    return true;
  }

  async _uploadLocalFile(info, maskAsset) {
    if (isMockMode()) {
      return {
        kind: info.kind === 'video' ? 'video' : 'image',
        uri: 'mock_uri_' + info.sha.slice(0, 16),
        url: '',
        vid: info.kind === 'video' ? 'mock_vid_' + info.sha.slice(0, 12) : '',
        width: info.w || 1080,
        height: info.h || 1920,
      };
    }
    const now = Date.now();
    const cached = this.uploadCache.get(info.sha);
    if (cached && now - cached.at < 25 * 60 * 1000) {
      if (cached.kind === 'video' || cached.url) return { ...cached };
    }
    const key = 'u' + (this.uploadSeq++) + '_' + crypto.randomBytes(4).toString('hex');
    const size = info.size;
    await this.evaluate(`
      const key = __args[0];
      const mime = __args[1];
      window['__hbFile_' + key] = { mime, chunks: [] };
      return true;
    `, [key, info.mime], 15000);

    const b64 = (await fsp.readFile(info.file)).toString('base64');
    const CHUNK = 384 * 1024;
    try {
      for (let off = 0; off < b64.length; off += CHUNK) {
        const slice = b64.slice(off, off + CHUNK);
        await this.evaluate(`
          const key = __args[0];
          const part = __args[1];
          const box = window['__hbFile_' + key];
          if (!box) throw new Error('上传分片临时区丢失');
          box.chunks.push(part);
          return true;
        `, [key, slice], 30000);
      }
      const uploaded = await this.evaluate(`
        const kind = __args[0];
        const key = __args[1];
        const name = __args[2];
        try {
          const box = window['__hbFile_' + key];
          if (!box) throw new Error('上传内容不存在');
          const b64 = box.chunks.join('');
          const bin = atob(b64);
          const len = bin.length;
          const u8 = new Uint8Array(len);
          const STEP = 0x8000;
          for (let i = 0; i < len; i += STEP) {
            const end = Math.min(len, i + STEP);
            for (let j = i; j < end; j++) u8[j] = bin.charCodeAt(j);
          }
          const file = new File([u8], name, { type: box.mime || 'application/octet-stream' });
          const svc = await window.__hbMod.uploadSvc();
          if (kind === 'video') {
            if (!window.__hbNativeUploaderVideo) {
              const mediaOpts = await window.__hbMod.uploadOpts();
              await svc.initUploader(mediaOpts ? { mediaUploaderOptions: mediaOpts } : {});
              window.__hbNativeUploaderVideo = await svc.getUploader('video');
            }
            const uploader = window.__hbNativeUploaderVideo;
            const res = await window.__hbMod.uploadFile(uploader, file);
            const ur = (res && res.uploadResult) || {};
            const vid = String(res?.Vid || res?.vid || ur.Vid || ur.vid || res?.data?.Vid || res?.data?.vid || '').trim();
            if (!vid) throw new Error('视频上传没有返回 vid');
            const meta = (res && (res.VideoMeta || res.video_meta || res.VideoInfo)) || ur;
            return {
              kind: 'video', vid, uri: '', url: '',
              width: Number(meta.Width || meta.width || 0),
              height: Number(meta.Height || meta.height || 0),
            };
          }

          if (!window.__hbNativeUploaderImage) {
            await svc.initUploader({});
            window.__hbNativeUploaderImage = await svc.getUploader('image');
          }
          const uploader = window.__hbNativeUploaderImage;
          const res = await window.__hbMod.uploadFile(uploader, file);
          const ur = (res && res.uploadResult) || (res && res.data && res.data.uploadResult) || {};
          const rd = (res && res.data) || {};
          const uri = String(ur.Uri || ur.ImageUri || res?.Uri || res?.ImageUri || res?.uri || res?.oid || rd.Uri || rd.uri || res?.image?.uri || '').trim();
          if (!uri) throw new Error('图片传上去了但没拿到图片地址，请点重试再传一次');
          let url = '';
          try {
            const rs = await window.__hbMod.resource();
            const r = await rs.GetFileURL({ uris: [uri], type: 'image', format: 'png', expire_second: 3600 });
            const d = (r && r.data) ? r.data : r;
            const list = (d && (d.file_urls || d.fileUrls)) || [];
            const first = list[0] || {};
            url = first.main_url || first.mainUrl || first.back_url || '';
          } catch (e) { url = ''; }
          return {
            kind: 'image', uri, url, vid: '',
            width: Number(ur.ImageWidth || res?.Width || res?.width || 0),
            height: Number(ur.ImageHeight || res?.Height || res?.height || 0),
          };
        } finally {
          delete window['__hbFile_' + key];
        }
      `, [info.kind, key, info.name], 180000);
      const out = {
        kind: uploaded.kind,
        uri: uploaded.uri || '',
        url: uploaded.url || '',
        vid: uploaded.vid || '',
        width: uploaded.width || info.w || 0,
        height: uploaded.height || info.h || 0,
      };
      this.uploadCache.set(info.sha, { ...out, at: Date.now() });
      return out;
    } catch (err) {
      await this.evaluate(`delete window['__hbFile_' + __args[0]]; return true;`, [key], 5000).catch(() => {});
      throw err;
    }
  }

  async uploadRefs(assetIds, { kind = 'image', maxImages = 30, maxVideos = 0, is2Series = false } = {}) {
    const ids = [];
    for (const raw of Array.isArray(assetIds) ? assetIds : []) {
      const id = String(raw || '').trim();
      if (id && !ids.includes(id)) ids.push(id);
    }
    const infos = [];
    for (const id of ids) {
      const info = await this._assetLocalInfo(id);
      if (info.kind === 'audio') continue;
      infos.push(info);
    }
    const imgCount = infos.filter((i) => i.kind === 'image').length;
    const vidCount = infos.filter((i) => i.kind === 'video').length;
    const imgLimit = is2Series ? 9 : maxImages;
    const vidLimit = is2Series ? 3 : maxVideos;
    if (imgCount > imgLimit) {
      const err = new Error(`TOO_MANY_REFS: 这个模型最多带 ${imgLimit} 张参考图，当前选了 ${imgCount} 张，先删掉几张再生成`);
      err.code = 'TOO_MANY_REFS';
      throw err;
    }
    if (vidCount > vidLimit) {
      const err = new Error(`TOO_MANY_REFS: 这个模型最多带 ${vidLimit} 段参考视频，当前选了 ${vidCount} 段`);
      err.code = 'TOO_MANY_REFS';
      throw err;
    }
    const out = [];
    for (const info of infos) {
      out.push(await this._uploadLocalFile(info));
    }
    return out;
  }

  async ensureContainer() {
    if (isMockMode()) {
      return {
        canvasWorkspaceId: this.state.canvasWorkspaceId || 'mock_cws_heronbo',
        conversationId: this.state.conversationId || 'mock_conv_heronbo',
      };
    }
    const wsId = this.state.canvasWorkspaceId;
    const convId = this.state.conversationId;
    if (wsId && convId) {
      const ok = await this.evaluate(`
        const svc = await window.__hbMod.creativity();
        try {
          const r = await svc.GetCanvasWorkspace({ req: { conversation_id: String(__args[1]), canvas_workspace_id: __args[0] } });
          if (r && r.code !== undefined && Number(r.code) !== 0) return false;
          const d = (r && r.data && typeof r.data === 'object') ? r.data : r;
          const snap = (d && d.snapshot) || d || {};
          if (snap && (snap.doc || snap.version !== undefined)) return true;
        } catch (e) {}
        return false;
      `, [wsId, convId], 20000).catch(() => false);
      if (ok) return { canvasWorkspaceId: wsId, conversationId: convId };
    }
    const created = await this.evaluate(`
      const svc = await window.__hbMod.creativity();
      const title = __args[0];
      const r = await svc.CreateCanvasWorkspace({
        req: { title, create_new_conversation: true }
      });
      if (r && r.code !== undefined && Number(r.code) !== 0) {
        throw new Error('创建画布容器被拒: ' + (r.msg || r.message || r.code));
      }
      const d = (r && r.data && typeof r.data === 'object') ? r.data : (r || {});
      const snap = d.snapshot || d;
      const ws = String(snap.canvas_workspace_id || snap.canvasWorkspaceId || '').trim();
      const conv = String(d.conversation_id || d.conversationId || '').trim();
      if (!ws) throw new Error('创建画布返回里没有画布编号');
      return { canvasWorkspaceId: ws, conversationId: conv };
    `, ['HeronBo 画布库'], 30000);
    this.state = {
      ...this.state,
      canvasWorkspaceId: created.canvasWorkspaceId,
      conversationId: created.conversationId || '',
      updatedAt: Date.now(),
    };
    await this._writeJsonAtomic(this.stateFile, this.state).catch(() => {});
    return { canvasWorkspaceId: this.state.canvasWorkspaceId, conversationId: this.state.conversationId };
  }

  _buildOperation(opts, model, refs) {
    const kind = opts.kind === 'video' ? 'video' : 'image';
    const tool = opts.tool ? String(opts.tool) : '';
    if (tool) return this._buildToolOperation(tool, opts, refs);
    if (kind === 'image') {
      const ratios = model.ratios && model.ratios.length ? model.ratios : FALLBACK_MODELS[0].ratios;
      const ratio = ratios.includes(opts.ratio) ? opts.ratio : (ratios.includes('auto') ? 'auto' : ratios[0]);
      const imageParam = { ratio };
      if (model.hasQualityParam && opts.quality) {
        imageParam.resolution = String(opts.quality).toLowerCase();
      }
      const operation = {
        canvas_type: 10,
        generate_type: 1,
        use_model: model.nativeModel,
        prompt: String(opts.prompt || ''),
        original_prompt: String(opts.prompt || ''),
        image_param: imageParam,
      };
      if (refs.length) {
        operation.attachments = refs.map((r, i) => ({
          attachment_type: 1,
          image: { uri: r.uri, width: r.width || 0, height: r.height || 0 },
          prompt_placeholder: `{{ref:${i + 1}}}`,
        }));
      }
      if (opts.transparent === true && model.supportsTransparent) {
        operation.extras = { transparent_mode: 'enable' };
      }
      return { operation, kind: 'image', triggerScene: 'infinite_canvas_image_generator' };
    }
    const ratios = model.ratios && model.ratios.length ? model.ratios : ['auto', '9:16', '16:9', '4:3', '1:1', '3:4', '21:9'];
    const ratio = ratios.includes(opts.ratio) ? opts.ratio : (ratios.includes('auto') ? 'auto' : ratios[0]);
    const minD = (model.duration && model.duration.min) || 4;
    const maxD = (model.duration && model.duration.max) || 30;
    const duration = Math.min(maxD, Math.max(minD, Math.round(Number(opts.duration) || model.duration?.default || 10)));
    const videoParam = { duration, ratio };
    if (model.hasQualityParam && opts.quality) {
      videoParam.target_resolution = String(opts.quality).toLowerCase();
    }
    const operation = {
      canvas_type: 50,
      generate_type: 1,
      use_model: model.nativeModel,
      prompt: String(opts.prompt || ''),
      original_prompt: String(opts.prompt || ''),
      video_param: videoParam,
    };
    if (refs.length) {
      operation.attachments = refs.map((r, i) => r.kind === 'video'
        ? { attachment_type: 2, video: { vid: r.vid }, prompt_placeholder: `{{ref:${i + 1}}}` }
        : { attachment_type: 1, image: { uri: r.uri, width: r.width || 0, height: r.height || 0 }, prompt_placeholder: `{{ref:${i + 1}}}` });
    }
    return { operation, kind: 'video', triggerScene: 'infinite_canvas_video_generator' };
  }

  _buildToolOperation(tool, opts, refs) {
    const def = TOOL_DEFS[tool];
    if (!def) throw new Error(`不认识的画布工具：${tool}`);
    const tp = opts.toolParams || {};
    const src = refs[0];
    if (!src) throw new Error('这个工具需要一张素材才能用');
    const originImage = {
      uri: src.uri || '',
      ...(src.width > 0 && src.height > 0 ? { width: src.width, height: src.height } : {}),
    };
    const kind = def.kind;
    let operation;
    if (tool === 'upscale_image') operation = { canvas_type: 5, generate_type: 1, origin_image: originImage };
    else if (tool === 'cutout') operation = { canvas_type: 4, generate_type: 1, origin_image: originImage };
    else if (tool === 'layer_split') operation = { canvas_type: 2, generate_type: 1, origin_image: originImage };
    else if (tool === 'outpaint') {
      const top = Math.max(0, Math.round(Number(tp.expand_top) || 0));
      const right = Math.max(0, Math.round(Number(tp.expand_right) || 0));
      const bottom = Math.max(0, Math.round(Number(tp.expand_bottom) || 0));
      const left = Math.max(0, Math.round(Number(tp.expand_left) || 0));
      const w = Number(src.width) || 1024;
      const h = Number(src.height) || 1024;
      const targetW = Math.round(Number(tp.target_width) || (w + left + right));
      const targetH = Math.round(Number(tp.target_height) || (h + top + bottom));
      if (!(top + right + bottom + left > 0)) throw new Error('扩图请至少设置一个方向的扩出尺寸');
      operation = { canvas_type: 6, generate_type: 1, origin_image: originImage, image_param: { expand_top: top, expand_right: right, expand_bottom: bottom, expand_left: left, target_width: targetW, target_height: targetH } };
    } else if (tool === 'erase') {
      const maskRef = tp.maskRef || null;
      if (!maskRef || !maskRef.uri) throw new Error('消除前请先涂抹要消除的区域');
      operation = { canvas_type: 7, generate_type: 1, origin_image: originImage, image_param: { mask: { uri: maskRef.uri, width: maskRef.width || src.width || 0, height: maskRef.height || src.height || 0 } } };
    } else if (tool === 'edit_image' || tool === 'fast_edit') {
      const prompt = String(opts.prompt || tp.prompt || '').trim();
      if (!prompt) throw new Error('先写一句要怎么改这张图');
      operation = { canvas_type: tool === 'fast_edit' ? 12 : 11, generate_type: 1, prompt, display_prompt: prompt, origin_image: originImage };
    } else if (tool === 'video_upscale') {
      const q = String(tp.quality || opts.quality || '1080p').toLowerCase();
      operation = { canvas_type: 51, generate_type: 1, attachments: [{ attachment_type: 2, video: { vid: src.vid } }], video_param: { duration: 0, ratio: '', target_resolution: q } };
    } else if (tool === 'video_desub') {
      operation = { canvas_type: 52, generate_type: 1, attachments: [{ attachment_type: 2, video: { vid: src.vid } }] };
    }
    const isVideoTool = tool === 'video_upscale' || tool === 'video_desub';
    let toolExtra = null;
    if (isVideoTool) {
      const sid = String(opts.sourceItemId || '').trim();
      const srcVid = String(src.vid || '').trim();
      const extra = {
        ...(sid ? { source_item_ids: [sid], source_item_version: String(opts.sourceItemVersion || 1) } : {}),
        ...(srcVid ? { vid: srcVid } : {}),
      };
      toolExtra = Object.keys(extra).length ? extra : null;
    }
    return {
      operation,
      kind: isVideoTool ? 'video' : 'image',
      itemType: kind === 'video' ? 2 : 1,
      triggerScene: isVideoTool ? 'infinite_canvas_video_post_process' : 'infinite_canvas_image_generator',
      toolExtra,
    };
  }

  async submit(opts = {}) {
    if (opts.confirmed !== true) {
      const err = new Error('NEED_CONFIRM: 生成前必须由用户确认');
      err.code = 'NEED_CONFIRM';
      throw err;
    }
    const kind = opts.kind === 'video' ? 'video' : (opts.tool && TOOL_DEFS[opts.tool] && TOOL_DEFS[opts.tool].kind === 'video' ? 'video' : 'image');
    const model = await this._resolveModelInfo(opts.modelId || opts.model, kind);
    if (isMockMode()) {
      const delayMs = kind === 'video' ? 7000 : 4500;
      return {
        mock: true,
        requestId: 'mock_' + crypto.randomBytes(8).toString('hex'),
        itemId: 'mock_item_' + crypto.randomBytes(6).toString('hex'),
        canvasWorkspaceId: 'mock_cws_heronbo',
        conversationId: 'mock_conv_heronbo',
        kind,
        tool: opts.tool || '',
        duration: opts.duration || 10,
        ratio: opts.ratio || '9:16',
        mockDelayMs: delayMs,
        startedAt: Date.now(),
      };
    }

    const is2Series = kind === 'video' && /2\.0/.test(String(model.nativeModel || ''));
    const maxImages = is2Series ? 9 : (kind === 'image' ? 10 : 30);
    const maxVideos = kind === 'video' ? (is2Series ? 3 : 10) : 0;
    const rawRefIds = Array.isArray(opts.refAssetIds) ? opts.refAssetIds.map((x) => String(x || '').trim()).filter(Boolean) : [];
    const maskId = String(opts.toolParams && opts.toolParams.maskAssetId || '').trim();
    const orderedRefs = opts.tool
      ? [
          ...(opts.sourceAssetId ? [String(opts.sourceAssetId)] : []),
          ...rawRefIds.filter((x) => x !== String(opts.sourceAssetId || '') && x !== maskId),
        ]
      : rawRefIds;
    const refIds = Array.from(new Set(orderedRefs)).slice(0, maxImages + maxVideos);
    const refs = await this.uploadRefs(refIds, { kind, maxImages, maxVideos, is2Series });

    if (opts.tool === 'erase' && opts.toolParams && opts.toolParams.maskAssetId) {
      const maskInfo = await this._assetLocalInfo(String(opts.toolParams.maskAssetId));
      const maskRef = await this._uploadLocalFile(maskInfo);
      opts = { ...opts, toolParams: { ...(opts.toolParams || {}), maskRef } };
    }
    // refs[0] 已在上面 refIds 排序阶段保证为源素材，无需重复上传 unshift

    let prompt = String(opts.prompt || '');
    prompt = prompt.replace(/@图\s*(\d{1,2})/g, (_, n) => `{{ref:${Number(n)}}}`).replace(/@(\d{1,2})号图/g, (_, n) => `{{ref:${Number(n)}}}`);
    if (Array.isArray(refs) && refs.length) {
      // 附件每张图都要在 prompt 里有对应占位符：没引用到的编号在末尾补一次，避免豆包把未引用附件再挂一遍参考
      const used = new Set();
      for (const m of prompt.matchAll(/\{\{ref:(\d+)\}\}/g)) used.add(Number(m[1]));
      const missing = [];
      for (let i = 1; i <= refs.length; i++) if (!used.has(i)) missing.push(`{{ref:${i}}}`);
      if (missing.length) prompt = prompt.trimEnd() + '\n参考图：' + missing.join('、');
    }

    const built = this._buildOperation({ ...opts, kind, prompt }, model, refs);
    const container = await this.ensureContainer();
    const requestId = crypto.randomUUID();
    const cbArgs = crypto.randomUUID();
    const itemId = 'itm_' + crypto.randomUUID().replace(/-/g, '');
    const assetId = 'as_' + crypto.randomUUID().replace(/-/g, '');
    const size = ratioToSize(opts.ratio, opts.width || 360);
    const isVideoItem = (built.itemType || (built.kind === 'video' ? 2 : 1)) === 2;
    const slotIdx = Number.isFinite(Number(opts.slotIndex)) ? Number(opts.slotIndex) : 0;

    const runSubmit = () => this._submitSerial(async () => {
      let lastErr = null;
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          const out = await this.evaluate(`
            const args = __args[0];
            const svc = await window.__hbMod.creativity();
            const wsId = args.wsId, convId = args.convId;
            const unwrap = (r) => {
              if (r && r.code !== undefined && r.code !== null && Number(r.code) !== 0) {
                const code = Number(r.code);
                const err = new Error(String(r.msg || r.message || r.error_msg || ('服务错误码 ' + code)));
                err.bizCode = code;
                throw err;
              }
              return (r && r.data && typeof r.data === 'object') ? r.data : (r || {});
            };
            const getVer = async () => {
              const gr = await svc.GetCanvasWorkspace({ req: { conversation_id: String(convId), canvas_workspace_id: wsId } });
              const gd = unwrap(gr);
              const snap = gd.snapshot || gd || {};
              const v = snap.version !== undefined ? snap.version : gd.version;
              if (v === undefined || v === null || v === '') throw new Error('没读到当前画布版本号');
              return v;
            };
            const isConflict = (e) => /11903/.test(String((e && e.message) || e)) || String((e && e.bizCode) || '') === '11903';

            const wsVer = await getVer();

            const now = Date.now();
            const posX = Number(args.x) + (Number(args.slotIndex) || 0) * (Number(args.width) + 40);
            const itemTypeNum = args.itemTypeNum;
            const targetItem = {
              id: args.itemId,
              type: itemTypeNum,
              title: args.title,
              brief: '',
              frame_id: '',
              transform: {
                x: posX,
                y: Number(args.y),
                width: Number(args.width),
                height: Number(args.height),
                rotation: 0,
                z_index: 1,
                flip_horizontal: false,
                flip_vertical: false,
              },
              status: 0,
              version: 1,
              created_by: 2,
              created_at: String(now),
              ext: {},
              asset: itemTypeNum === 2
                ? { asset_key: args.assetId, asset_short_url: '', type: 2, ext: {}, status: 1, video_info: { vid: '' } }
                : { asset_key: args.assetId, asset_short_url: '', type: 1, ext: {}, status: 1, image_info: { key: args.assetId, image_uri: '' } },
            };
            if (args.toolExtra) {
              targetItem.ext = { ...(targetItem.ext || {}), heronbo_tool: JSON.stringify(args.toolExtra) };
            }

            // 1. 先把占位卡片写进服务端画布文档（ADD_ITEM = 101）
            let applyRes = await svc.ApplyCanvasWorkspaceActions({
              req: {
                canvas_workspace_id: wsId,
                workspace_version: String(wsVer),
                actions: [{ type: 101, base_version: '0', target_item: targetItem }],
              },
            });
            if (applyRes && applyRes.code !== undefined && Number(applyRes.code) !== 0) {
              const c = Number(applyRes.code);
              const err = new Error('卡片落画布被拒: ' + (applyRes.msg || applyRes.message || c));
              err.bizCode = c;
              throw err;
            }
            const ad = (applyRes && applyRes.data && typeof applyRes.data === 'object') ? applyRes.data : applyRes;
            if (!ad || ad.is_success !== true) {
              const r0 = ad && Array.isArray(ad.results) ? ad.results[0] : null;
              const rcode = r0 && r0.result_code !== undefined ? Number(r0.result_code) : 0;
              const err = new Error('卡片落画布失败: ' + String((r0 && r0.result_msg) || (ad && ad.msg) || (ad && ad.code) || '未知原因'));
              if (rcode) err.bizCode = rcode;
              throw err;
            }
            const r0 = (Array.isArray(ad.results) && ad.results[0]) || {};
            if (r0.result_code !== undefined && Number(r0.result_code) !== 0) {
              throw new Error('卡片落画布单项失败: ' + String(r0.result_msg || r0.result_code));
            }
            const biding = (r0.result_item && typeof r0.result_item === 'object') ? r0.result_item : { ...targetItem };
            if (r0.current_version !== undefined && r0.current_version !== null) {
              biding.version = Number(r0.current_version);
            }
            biding.frame_id = biding.frame_id || '';
            if (args.toolExtra && args.toolExtra.vid) biding.vid = args.toolExtra.vid;

            // 2. 提交官方画布生成工具
            const wsVersionForExec = String(ad.workspace_version !== undefined ? ad.workspace_version : wsVer);
            const inner = {
              request_id: args.requestId,
              operation: args.operation,
              canvas_context: {
                trigger_scene: args.triggerScene,
                ...(convId ? { conversation_id: convId } : {}),
              },
            };
            const reqBody = {
              req: {
                canvas_workspace_id: wsId,
                biding_item: biding,
                execute_request: inner,
                callback_args: args.cbArgs,
                workspace_version: wsVersionForExec,
              },
            };
            const res = await svc.ExecCanvasWorkspaceTool(reqBody);
            if (res && res.code !== undefined && res.code !== null && Number(res.code) !== 0) {
              const c = Number(res.code);
              const err = new Error('ExecCanvasWorkspaceTool code=' + c + ' msg=' + (res.msg || res.message || ''));
              err.bizCode = c;
              throw err;
            }
            const data = (res && res.data && typeof res.data === 'object') ? res.data : (res || {});
            const ts = data.task_snapshot || data.taskSnapshot || null;
            const bi = data.binding_item || data.biding_item || data.item || null;
            const gt = (data.gen_task_info) || (bi && bi.asset && bi.asset.gen_task_info) || (ts && ts.gen_task_info) || {};
            const gcode = (gt.code !== undefined && gt.code !== null && gt.code !== '') ? Number(gt.code) : null;
            const cleanS = (v) => (typeof v === 'string' && v.trim()) ? v.trim() : '';
            const pushM = (arr, v) => { const s = cleanS(v); if (s && s.length < 600 && !arr.includes(s)) arr.push(s); };
            const messages = [];
            for (const obj of [gt, ts, data, (bi && bi.asset) || {}]) {
              if (!obj || typeof obj !== 'object') continue;
              for (const k of ['result_message', 'error_message', 'fail_reason', 'fail_msg', 'errorMessage', 'failMessage', 'reason']) pushM(messages, obj[k]);
            }
            for (const obj of [gt, ts, data]) {
              if (!obj || typeof obj !== 'object') continue;
              pushM(messages, obj.message);
              pushM(messages, obj.msg);
            }
            const miRaw = (ts && (ts.message_info || ts.messageInfo)) || (gt && (gt.message_info || gt.messageInfo)) || data.message_info || data.messageInfo || null;
            const messageInfo = miRaw && typeof miRaw === 'object' ? {
              conversation_id: String(miRaw.conversation_id || miRaw.conversationId || convId || ''),
              message_id: String(miRaw.message_id || miRaw.messageId || miRaw.id || ''),
            } : null;
            const codes = [];
            if (gcode !== null && Number.isFinite(gcode)) codes.push(String(gcode));
            if (gt.code !== undefined && gt.code !== null && gt.code !== '') codes.push(String(gt.code).toUpperCase());
            if (ts && ts.result_code !== undefined && ts.result_code !== null && ts.result_code !== '' && Number(ts.result_code) !== 0) codes.push(String(ts.result_code));
            const taskFailed = Boolean(ts && (Number(ts.task_status) === 4 || String(ts.task_status).toUpperCase() === 'FAILED' || String(ts.task_status).toUpperCase() === 'FAIL'));
            const paywallHit = Boolean(data.paywall || (ts && ts.paywall));

            let failCode = '';
            if (paywallHit || gcode === 1 || String(gt.code).toUpperCase() === 'COMMERCE_FAIL') failCode = 'COMMERCE_FAIL';
            else if (gcode === 2 || String(gt.code).toUpperCase() === 'REVIEW_FAIL') failCode = 'REVIEW_FAIL';
            else if (gcode === 3 || taskFailed || String(gt.code).toUpperCase() === 'GENERATE_FAIL') failCode = 'GENERATE_FAIL';

            const realItemId = String(
              (bi && bi.id) || (ts && (ts.item_id || ts.itemId)) || data.item_id || data.itemId || args.itemId
            );
            return {
              mock: false,
              ok: failCode ? false : true,
              failCode,
              failPayload: failCode ? {
                messages,
                codes: failCode && !codes.includes(failCode) ? [failCode, ...codes] : codes,
                paywall: paywallHit,
                taskFailed,
                messageInfo,
              } : null,
              requestId: args.requestId,
              itemId: realItemId,
              inputItemId: args.itemId,
              canvasWorkspaceId: wsId,
              conversationId: convId,
              kind: args.kind,
              tool: args.tool,
              messageInfo,
              taskSnapshot: ts,
              acceptedBindingItem: bi,
            };
          `, [{
            wsId: container.canvasWorkspaceId,
            convId: container.conversationId,
            itemId,
            assetId,
            requestId,
            cbArgs,
            itemTypeNum: isVideoItem ? 2 : 1,
            title: String(opts.title || opts.prompt || (isVideoItem ? '视频' : '图片')).slice(0, 60),
            x: Number(opts.x ?? 200) + (slotIdx > 0 ? 0 : 0),
            y: Number(opts.y ?? 200),
            width: Number(opts.width ?? size.width),
            height: Number(opts.height ?? size.height),
            slotIndex: attempt === 0 ? slotIdx : slotIdx + attempt,
            operation: built.operation,
            triggerScene: built.triggerScene,
            kind: built.kind,
            tool: opts.tool || '',
            toolExtra: built.toolExtra || null,
          }], 90000);
          if (out && out.ok === false) {
            const fp = out.failPayload || {};
            const kindName = (opts.kind || out.kind || 'video') === 'image' ? 'image' : 'video';
            throw await this._makeFailureError({
              messages: fp.messages || [],
              codes: fp.codes || [out.failCode || 'GENERATE_FAIL'],
              paywall: Boolean(fp.paywall),
              taskFailed: Boolean(fp.taskFailed),
              messageInfo: fp.messageInfo || out.messageInfo || null,
              conversationId: out.conversationId || container.conversationId || '',
            }, kindName);
          }
          return out;
        } catch (err) {
          lastErr = err;
          if (err && err.userMessage) throw err;
          const msg = String(err && err.message || err);
          if (/COMMERCE_FAIL|paywall/i.test(msg)) {
            throw await this._makeFailureError({ messages: [msg], codes: ['COMMERCE_FAIL'], paywall: true }, opts.kind || 'video');
          }
          if (/11903|version.*conflict|版本.*冲突/i.test(msg)) {
            await sleep(600 * (attempt + 1));
            continue;
          }
          throw err;
        }
      }
      throw lastErr || new Error('提交到豆包创作画布失败，请稍后再试');
    });

    return runSubmit();
  }

  _submitSerial(fn) {
    const next = this.submitChain.then(fn, fn);
    this.submitChain = next.then(() => {}, () => {});
    return next;
  }

  async _makeFailureError(rawInfo = {}, kind = 'video') {
    const messages = Array.isArray(rawInfo.messages) ? rawInfo.messages.filter(Boolean) : [];
    const codes = Array.isArray(rawInfo.codes) ? rawInfo.codes.map((c) => String(c)) : [];
    const paywall = Boolean(rawInfo.paywall);
    const taskFailed = Boolean(rawInfo.taskFailed);
    const isCancelled = typeof rawInfo.isCancelled === 'function' ? rawInfo.isCancelled : () => false;

    let desc = describeGenerationFailure({ messages, codes, paywall, taskFailed }, kind);
    const mi = rawInfo.messageInfo && typeof rawInfo.messageInfo === 'object' ? rawInfo.messageInfo : null;
    const mid = mi ? String(mi.message_id || mi.messageId || mi.id || '') : '';
    const convId = String((mi && (mi.conversation_id || mi.conversationId)) || rawInfo.conversationId || '');

    // 卡片字段只给了笼统失败提示时，去豆包异步回复消息里补拉官方解释（最多补两次，间隔 2.5 秒）
    const needMore = desc.category === 'generic' || desc.category === 'review';
    if (needMore && mid) {
      for (let i = 0; i < 2; i++) {
        if (isCancelled()) break;
        const replyTexts = await this._fetchAsyncReplyTexts(convId, mid).catch(() => []);
        if (Array.isArray(replyTexts) && replyTexts.length) {
          const picked = pickReplyFailureText(replyTexts);
          if (picked) {
            desc = describeGenerationFailure({ messages: [picked, ...messages], codes, paywall, taskFailed, replyTexts }, kind);
            break;
          }
        }
        if (i === 0) await sleep(2500);
      }
    }

    const err = new Error(desc.text);
    err.userMessage = desc.text;
    err.failCategory = desc.category;
    err.code = ({
      copyright: 'COPYRIGHT_FAIL',
      review: 'REVIEW_FAIL',
      commerce: 'COMMERCE_FAIL',
      portrait: 'PORTRAIT_FAIL',
      impersonation: 'REVIEW_FAIL',
    })[desc.category] || 'GENERATE_FAIL';
    return err;
  }

  async _fetchAsyncReplyTexts(convId, messageId) {
    const conv = String(convId || '').trim();
    const mid = String(messageId || '').trim();
    if (!mid) return [];
    const texts = await this.evaluate(`
      try {
        const targetMid = String(__args[1] || '');
        let convId = String(__args[0] || '');
        const c = (window.__hbReq && window.__hbReq.c) || {};
        let svc = null;
        for (const id of Object.keys(c)) {
          try {
            const exp = c[id] && c[id].exports;
            if (!exp || typeof exp !== 'object') continue;
            for (const k of Object.keys(exp)) {
              const cand = exp[k];
              if (cand && typeof cand === 'object' && typeof cand.request === 'function' && typeof cand.genBaseURL === 'function') { svc = cand; break; }
            }
            if (svc) break;
          } catch (e) {}
        }
        if (!svc) return [];

        const out = [];
        const pullFromMsg = (m) => {
          if (!m || typeof m !== 'object') return;
          let blocks = [];
          try { blocks = typeof m.content === 'string' ? JSON.parse(m.content) : m.content; } catch (e) {}
          if (!Array.isArray(blocks)) return;
          for (const b of blocks) {
            if (!b || typeof b !== 'object') continue;
            if (b.block_type !== undefined && Number(b.block_type) !== 10000) continue;
            const cands = [b.content_v2, b.content];
            for (const raw of cands) {
              if (!raw) continue;
              if (typeof raw === 'string') {
                try {
                  const o = JSON.parse(raw);
                  const t = o && (o.text || (o.text_block && o.text_block.text));
                  if (typeof t === 'string' && t.trim()) { if (!out.includes(t.trim())) out.push(t.trim()); break; }
                } catch (e) {
                  const t = raw.trim();
                  if (t.length >= 8 && t.indexOf('{') !== 0 && !out.includes(t)) { out.push(t); break; }
                }
              } else if (typeof raw === 'object') {
                const t = raw.text || (raw.text_block && raw.text_block.text);
                if (typeof t === 'string' && t.trim() && !out.includes(t.trim())) { out.push(t.trim()); break; }
              }
            }
          }
        };
        const pushMsgs = (arr) => { if (Array.isArray(arr)) for (const m of arr) pushFromMsg(m); };

        if (convId && typeof svc.LatestMessageList === 'function') {
          try {
            const lr = await svc.LatestMessageList({ request_list: [{ conversation_id: convId, batch_size: 30 }] });
            const ld = (lr && lr.data) ? lr.data : lr;
            const mm = (ld && ld.message_map) || {};
            const rm = (ld && ld.regen_map) || {};
            const pool = [];
            const pushTo = (dst, arr) => { if (Array.isArray(arr)) dst.push(...arr); };
            for (const k of Object.keys(mm)) pushTo(pool, mm[k]);
            for (const k of Object.keys(rm)) {
              const v = rm[k];
              if (Array.isArray(v)) {
                for (const item of v) { if (Array.isArray(item)) pool.push(...item); else pool.push(item); }
              } else pool.push(v);
            }
            const matched = pool.filter((m) => m && (String(m.message_id || '') === targetMid || String(m.reply_id || '') === targetMid));
            for (const m of matched) pullFromMsg(m);
            if (!out.length && matched.length) {
              const rids = new Set(matched.map((m) => String(m.reply_id || '')).filter((x) => x && x !== '0'));
              for (const m of pool) if (m && rids.has(String(m.reply_id || ''))) pullFromMsg(m);
            }
          } catch (e) {}
        }

        if (!out.length) {
          const bodies = [];
          if (convId) bodies.push({ message_id: targetMid, conversation_id: convId });
          try {
            const r = await svc.request({ url: svc.genBaseURL('/alice/message/get_reply'), method: 'POST', data: bodies[0] || { message_id: targetMid } });
            const rd = (r && r.data) ? r.data : r;
            pushMsgs(rd && rd.message_list);
            const regen = (rd && rd.regen_list) || [];
            if (Array.isArray(regen)) {
              for (const g of regen) {
                if (Array.isArray(g)) pushMsgs(g);
                else if (g && typeof g === 'object') { for (const k of Object.keys(g)) pushMsgs(g[k]); }
              }
            }
          } catch (e) {}
        }
        return out.slice(0, 20);
      } catch (e) {
        return [];
      }
    `, [conv, mid], 12000).catch(() => []);
    return Array.isArray(texts) ? texts : [];
  }
  async waitResult(submitResult, opts = {}) {
    const kind = opts.kind || submitResult.kind || 'image';
    const timeoutMs = Number(opts.timeoutMs) || (kind === 'video' ? 25 * 60 * 1000 : 8 * 60 * 1000);
    const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};
    const isCancelled = typeof opts.isCancelled === 'function' ? opts.isCancelled : () => false;

    if (submitResult.mock || isMockMode()) {
      const total = submitResult.mockDelayMs || (kind === 'video' ? 7000 : 4500);
      const start = submitResult.startedAt || Date.now();
      const startTime = Math.max(start, Date.now() - total + 100);
      while (true) {
        if (isCancelled()) {
          const err = new Error('已取消这次生成');
          err.code = 'CANCELLED';
          throw err;
        }
        const elapsed = Date.now() - startTime;
        const p = Math.min(92, Math.round(elapsed / total * 90));
        onProgress(p, p < 20 ? '任务排队中，马上开始' : p < 85 ? '豆包正在画，稍等一下' : '快好了，正在收尾');
        if (elapsed >= total) break;
        await sleep(500);
      }
      if (kind === 'video') {
        const sz = this._mockPair(opts.ratio || submitResult.ratio || '9:16');
        const buf = await this._makeMockVideo({ ...opts, ratio: opts.ratio || submitResult.ratio || '9:16' });
        const isPng = buf && buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50;
        return {
          downloads: [{
            buffer: buf,
            mime: isPng ? 'image/png' : 'video/mp4',
            kind: isPng ? 'image' : 'video',
            width: sz.w,
            height: sz.h,
            duration: Number(opts.duration || submitResult.duration || 5) || 5,
          }],
          message: isPng ? '演示画面已生成（演示模式，没有消耗次数）' : '演示视频已生成（演示模式，没有消耗次数）',
        };
      }
      const ratioStr = opts.ratio || submitResult.ratio || '9:16';
      if (opts.multiResult) {
        const baseSz = this._mockPair(ratioStr);
        const downloads = [];
        for (let i = 0; i < 3; i++) {
          const w = baseSz.w + i * 4;
          const h = baseSz.h;
          const seedStr = ratioStr + ':layer:' + i + ':' + (submitResult.requestId || '') + ':' + crypto.randomBytes(4).toString('hex');
          const buf = buildSolidPng(w, h, [randSeedByte(seedStr, 1), randSeedByte(seedStr, 2), randSeedByte(seedStr, 3)]);
          downloads.push({ buffer: buf, mime: 'image/png', kind: 'image', width: w, height: h });
        }
        return { downloads, message: '演示拆图层已生成 3 个图层（演示模式，没有消耗次数）' };
      }
      const sz = this._mockPair(ratioStr);
      const png = this._makeMockPng(ratioStr);
      return { downloads: [{ buffer: png, mime: 'image/png', kind: 'image', width: sz.w, height: sz.h }], message: '演示图片已生成（演示模式，没有消耗次数）' };
    }

    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      if (isCancelled()) {
        const err = new Error('已取消这次生成');
        err.code = 'CANCELLED';
        throw err;
      }
      const elapsedSec = Math.round((Date.now() - started) / 1000);
      const state = await this._readItemAsset(submitResult, opts).catch((err) => ({ status: 'poll_error', error: err.message }));
      if (state.status === 'success') {
        onProgress(96, '已经出好了，正在存到本地画布');
        if (opts.multiResult && Array.isArray(state.successItems) && state.successItems.length) {
          return await this._collectManyDownloads(state.successItems, kind, opts);
        }
        return await this._collectDownloads(state.item || state, kind, opts);
      }
      if (state.status === 'fail' || state.status === 'offline') {
        const fi = state.failInfo || {};
        const code = String(state.code || '').toUpperCase();
        const messages = Array.isArray(fi.messages) ? fi.messages.slice() : [];
        if (state.message && !messages.includes(String(state.message))) messages.push(String(state.message));
        if (state.status === 'offline') messages.push('审核下架 offline');
        const codes = Array.isArray(fi.codes) ? fi.codes.slice() : [];
        if (code && !codes.map((c) => String(c).toUpperCase()).includes(code)) codes.push(code);
        const failErr = await this._makeFailureError({
          messages,
          codes,
          paywall: Boolean(state.paywall || fi.paywall),
          taskFailed: Boolean(fi.taskFailed),
          messageInfo: fi.messageInfo || submitResult.messageInfo || null,
          conversationId: submitResult.conversationId || '',
          isCancelled,
        }, kind);
        throw failErr;
      }
      const fakeProg = kind === 'video' ? Math.min(90, 5 + Math.round(elapsedSec / 12)) : Math.min(90, 8 + Math.round(elapsedSec / 2.5));
      const text = state.status === 'init' || state.status === 'queued'
        ? '在豆包那边排队中，不用守着，好了会自动收回来'
        : (kind === 'video' ? `豆包正在生成视频（已等 ${Math.floor(elapsedSec / 60)}分${elapsedSec % 60}秒）` : `豆包正在出图（已等 ${elapsedSec} 秒）`);
      onProgress(fakeProg, text);
      await sleep(5000);
    }
    const err = new Error('等了很久还没出结果，去豆包创作页看看是不是还在排队；这次没有在本地扣额外次数');
    err.code = 'TIMEOUT';
    throw err;
  }

  async _readItemAsset(submitResult, opts = {}) {
    return this.evaluate(`
      const svc = await window.__hbMod.creativity();
      const wsId = __args[0], convId = __args[1], itemId = __args[2], inputItemId = __args[3], reqId = __args[4], multiResult = __args[5] === true;
      const r = await svc.GetCanvasWorkspace({ req: { conversation_id: String(convId), canvas_workspace_id: wsId } });
      const d = (r && r.data && typeof r.data === 'object') ? r.data : r;
      const doc = d.doc || (d.snapshot && d.snapshot.doc) || {};
      const buckets = [];
      if (Array.isArray(doc.items)) buckets.push(doc.items);
      else if (doc.items && typeof doc.items === 'object') buckets.push(Object.values(doc.items));
      if (doc.frames && typeof doc.frames === 'object') {
        for (const f of Object.values(doc.frames)) {
          if (f && Array.isArray(f.items)) buckets.push(f.items);
          else if (f && f.items && typeof f.items === 'object') buckets.push(Object.values(f.items));
        }
      }
      if (Array.isArray(d.items)) buckets.push(d.items);
      const allItems = [];
      const seenIds = new Set();
      for (const arr of buckets) {
        for (const it of arr) {
          if (!it || typeof it !== 'object') continue;
          const k = String(it.id || '');
          if (k && seenIds.has(k)) continue;
          if (k) seenIds.add(k);
          allItems.push(it);
        }
      }
      let found = null;
      for (const it of allItems) {
        if (it.id === itemId || (inputItemId && it.id === inputItemId)) { found = it; break; }
      }
      if (!found) {
        for (const it of allItems) {
          const gt0 = (it.asset && (it.asset.gen_task_info || it.asset.task_info)) || it.gen_task_info || it.task_info || {};
          const ts0 = it.task_snapshot || {};
          if (reqId && (gt0.request_id === reqId || gt0.requestId === reqId || it.request_id === reqId || ts0.request_id === reqId)) { found = it; break; }
        }
      }
      if (!found) return { status: 'waiting' };

      const pushStr = (arr, v) => {
        if (typeof v === 'string' && v.trim()) {
          const s = v.trim();
          if (s.length < 600 && !arr.includes(s)) arr.push(s);
        }
      };
      const collectObjMsgs = (obj, out, keys) => {
        if (!obj || typeof obj !== 'object') return;
        for (const k of keys) pushStr(out, obj[k]);
        for (const ek of ['extras', 'extra', 'ext']) {
          const ex = obj[ek];
          if (!ex) continue;
          let exo = ex;
          if (typeof ex === 'string') {
            if (ex.trim().indexOf('{') !== 0) continue;
            try { exo = JSON.parse(ex); } catch (e) { continue; }
          }
          if (exo && typeof exo === 'object') {
            for (const k of ['result_message', 'error_message', 'fail_reason', 'fail_msg', 'reason', 'error_msg', 'msg', 'message']) pushStr(out, exo[k]);
          }
        }
      };
      const hasRealMedia = (it, a, kindIsVideo) => {
        const vi = a.video_info || a.videoInfo || a.video || {};
        const vid = String(it.vid || a.vid || vi.vid || vi.video_id || '').trim();
        if (kindIsVideo || it.type === 2 || a.type === 2) {
          return Boolean(vid || vi.download_url || vi.play_url || vi.main_url || vi.url || a.download_url || a.play_url);
        }
        const ii = a.image_info || a.imageInfo || a.image || {};
        const key = String(ii.image_uri || ii.key || '').trim();
        return Boolean(key || a.uri || a.url || a.download_url || ii.image_ori || ii.image_ori_raw || ii.image_preview || ii.image_thumb);
      };
      const messageInfoOf = (it, a, gt, ts) => {
        const mi = (gt && (gt.message_info || gt.messageInfo)) || (ts && (ts.message_info || ts.messageInfo)) || a.message_info || it.message_info || null;
        if (!mi || typeof mi !== 'object') return null;
        const mid = String(mi.message_id || mi.messageId || mi.id || '');
        if (!mid) return null;
        return { conversation_id: String(mi.conversation_id || mi.conversationId || ''), message_id: mid };
      };

      const statusOf = (it) => {
        const a = it.asset || {};
        const gt = a.gen_task_info || a.task_info || it.gen_task_info || it.task_info || {};
        const ts = it.task_snapshot || it.taskSnapshot || {};
        const rawCode = (gt.code !== undefined && gt.code !== null && gt.code !== '') ? Number(gt.code) : NaN;
        let code = '';
        if (Number.isFinite(rawCode)) {
          code = ({ 0: 'SUCCESS', 1: 'COMMERCE_FAIL', 2: 'REVIEW_FAIL', 3: 'GENERATE_FAIL' })[rawCode] || String(rawCode);
        } else if (gt.code) {
          code = String(gt.code).toUpperCase();
        }

        const rawA = (a.status !== undefined && a.status !== null && a.status !== '') ? a.status : null;
        const isOffline = rawA === 'offline' || (rawA !== null && rawA !== '' && Number(rawA) === 4 && rawA !== true);
        let st = 'running';
        if (rawA !== null) {
          const n = Number(rawA);
          if (rawA === 'success' || n === 2) st = 'success';
          else if (rawA === 'fail' || rawA === 'failed' || n === 3) st = 'fail';
          else if (isOffline) st = 'fail';
          else if (rawA === 'reviewing' || n === 5) st = 'running';
          else if (rawA === 'generating' || n === 1) st = 'running';
          else if (rawA === 'init' || n === 0) st = 'init';
          else st = String(rawA);
        }

        const taskStRaw = ts.task_status !== undefined ? ts.task_status : ts.taskStatus;
        const taskSt = Number(taskStRaw);
        const taskStStr = String(taskStRaw || '').toUpperCase();
        const taskFailed = taskSt === 4 || taskStStr === 'FAILED' || taskStStr === 'FAIL' || taskStStr === 'ERROR';
        const tsResultCode = (ts.result_code !== undefined && ts.result_code !== null && ts.result_code !== '') ? Number(ts.result_code) : 0;

        const msgs = [];
        // 先收「原因型字段」，再收普通 message 字段，避免笼统的 message 盖住具体 result_message
        for (const obj of [gt, ts, a, it]) collectObjMsgs(obj, msgs, ['result_message', 'error_message', 'fail_reason', 'fail_msg', 'errorMessage', 'failMessage', 'reason']);
        for (const obj of [gt, ts, a, it]) {
          if (!obj || typeof obj !== 'object') continue;
          pushStr(msgs, obj.message);
          pushStr(msgs, obj.msg);
        }

        const codes = [];
        if (Number.isFinite(rawCode)) codes.push(String(rawCode));
        if (gt.code !== undefined && gt.code !== null && gt.code !== '') codes.push(String(gt.code).toUpperCase());
        if (Number.isFinite(tsResultCode) && tsResultCode !== 0) codes.push(String(tsResultCode));
        if (code && !codes.includes(code)) codes.push(code);
        if (isOffline && code !== 'COMMERCE_FAIL' && code !== 'REVIEW_FAIL') codes.push('REVIEW_FAIL');

        const kindIsVideo = (it.type === 2 || a.type === 2 || Boolean(a.video_info || a.videoInfo));
        const mediaOk = hasRealMedia(it, a, kindIsVideo);

        // 失败后隔几分钟服务端可能把 task_snapshot 清掉、只留下 asset_key 为 task: 且无下载地址的空占位卡；明确还在跑的不算。
        const taskStillRunning = taskSt === 1 || taskSt === 5 || taskStStr === 'RUNNING' || taskStStr === 'QUEUED' || taskStStr === 'PENDING' || rawA === 'generating' || rawA === 'reviewing';
        const staleTaskAsset = !mediaOk && String(a.asset_key || a.assetKey || '').indexOf('task:') === 0 && !taskStillRunning;
        if (code === 'COMMERCE_FAIL' || code === 'REVIEW_FAIL' || code === 'GENERATE_FAIL' || (Number.isFinite(rawCode) && rawCode !== 0) || taskFailed || (Number.isFinite(tsResultCode) && tsResultCode !== 0) || isOffline || st === 'fail' || staleTaskAsset) {
          st = 'fail';
        } else if (mediaOk && (rawA === 'success' || Number(rawA) === 2 || taskSt === 3 || code === 'SUCCESS')) {
          st = 'success';
        } else if (st === 'init') {
          st = 'waiting';
        } else {
          st = 'running';
        }

        const paywall = Boolean(ts.paywall || gt.paywall || a.paywall);
        const failInfo = {
          messages: msgs,
          codes: codes.filter((c) => c !== 'SUCCESS' && c !== '0'),
          paywall,
          taskFailed,
          messageInfo: messageInfoOf(it, a, gt, ts),
        };
        return { st, code, gt, a, paywall, message: msgs[0] || '', failInfo };
      };
      const toWrap = (it) => ({
        id: it.id,
        asset: it.asset || {},
        status: it.status,
        vid: it.vid || (it.asset && it.asset.vid) || (it.asset && it.asset.video_info && it.asset.video_info.vid) || '',
      });

      if (!multiResult) {
        const info = statusOf(found);
        return {
          status: info.st || 'waiting',
          code: info.code,
          paywall: Boolean(info.paywall),
          message: info.message || '',
          failInfo: info.failInfo || null,
          item: toWrap(found),
        };
      }

      // 拆图层等多产物模式：找出与本单绑定的所有关联项（同 request_id、指向占位卡 id、或父/组 id 指向主项）
      const parentIds = new Set([String(found.id || ''), String(inputItemId || ''), String(itemId || '')].filter(Boolean));
      const groupKeys = ['parent_id', 'parentId', 'group_id', 'groupId', 'frame_id', 'frameId', 'biding_item_id', 'bidingItemId', 'origin_item_id', 'originItemId', 'bind_item_id', 'bindItemId'];
      const related = [];
      const relatedSeen = new Set();
      const pushRel = (it) => {
        if (!it || typeof it !== 'object' || !it.id) return;
        const k = String(it.id);
        if (relatedSeen.has(k)) return;
        relatedSeen.add(k);
        related.push(it);
      };
      for (const it of allItems) {
        const gt = it.gen_task_info || it.task_info || {};
        let hit = false;
        if (it.id === found.id || (inputItemId && it.id === inputItemId)) hit = true;
        if (!hit && reqId && (gt.request_id === reqId || gt.requestId === reqId || it.request_id === reqId || it.parent_request_id === reqId)) hit = true;
        if (!hit) {
          for (const gk of groupKeys) {
            const v = it[gk] !== undefined ? it[gk] : (it.payload && it.payload[gk]);
            if (v && parentIds.has(String(v))) { hit = true; break; }
          }
        }
        if (hit) pushRel(it);
      }
      // 兼容主项本身带 children / child_ids / layer_items 子项列表的情况
      const childLists = [found.children, found.child_ids, found.layer_items, found.items];
      for (const cl of childLists) {
        if (Array.isArray(cl)) {
          for (const c of cl) {
            const cid = typeof c === 'string' ? c : (c && c.id);
            const hit = allItems.find((x) => x && String(x.id) === String(cid || '')) || (c && typeof c === 'object' && c.asset ? c : null);
            if (hit) pushRel(hit);
          }
        }
      }

      // 若找到了独立于占位卡/主项本身的子图层项，只收这些子图层（避免把占位卡上的合并预览图重复算成第 N+1 张）；
      // 只有没有任何独立子项时，才退回收主项自身（兼容直接更新主项返回单张/组合图的情况）。
      const placeholderIds = new Set([String(inputItemId || ''), String(itemId || '')].filter(Boolean));
      const explicitChildIds = new Set();
      for (const cl of childLists) {
        if (Array.isArray(cl)) {
          for (const c of cl) {
            const cid = typeof c === 'string' ? c : (c && c.id);
            if (cid) explicitChildIds.add(String(cid));
          }
        }
      }
      const childOnly = related.filter((it) => !placeholderIds.has(String(it.id)) || explicitChildIds.has(String(it.id)));
      const evalItems = childOnly.length ? childOnly : [found];
      const infos = evalItems.map((it) => ({ it, info: statusOf(it) }));
      const hasUsableAsset = (it, st) => {
        if (st !== 'success') return true;
        const a = it.asset || {};
        return Boolean(a.uri || a.url || a.image_info || a.imageInfo || a.image || a.video_info || a.videoInfo || a.download_url || (it.vid || a.vid));
      };
      const stillRunning = infos.some((x) => !['success', 'fail', 'offline'].includes(x.info.st));
      const successList = infos.filter((x) => x.info.st === 'success' && hasUsableAsset(x.it, x.info.st)).map((x) => toWrap(x.it));
      const anyPaywall = infos.some((x) => Boolean((x.it.task_snapshot && x.it.task_snapshot.paywall) || x.info.gt.paywall));

      if (stillRunning) {
        return {
          status: successList.length ? 'running' : 'running',
          code: '',
          paywall: false,
          message: '图层还在逐个出（已好 ' + successList.length + '/' + evalItems.length + '）',
          item: toWrap(found),
        };
      }
      if (successList.length) {
        return {
          status: 'success',
          code: 'SUCCESS',
          paywall: false,
          message: successList.length < evalItems.length ? ('已收回 ' + successList.length + ' 个图层（另有 ' + (evalItems.length - successList.length) + ' 个未成功）') : '图层全部出好',
          item: successList[0],
          successItems: successList,
        };
      }
      const firstFail = infos.find((x) => x.info.st === 'fail') || infos.find((x) => x.info.code && x.info.code !== 'SUCCESS') || infos[0];
      const mergedMsgs = [];
      for (const x of infos) {
        if (x.info.st === 'fail' && x.info.failInfo) for (const m of x.info.failInfo.messages) if (!mergedMsgs.includes(m)) mergedMsgs.push(m);
      }
      if (!mergedMsgs.length && firstFail && firstFail.info.message) mergedMsgs.push(firstFail.info.message);
      const mergedCodes = (firstFail && firstFail.info.failInfo) ? firstFail.info.failInfo.codes : (firstFail ? [firstFail.info.code] : []);
      return {
        status: anyPaywall || (firstFail && firstFail.info.st === 'fail') ? 'fail' : (firstFail ? firstFail.info.st : 'fail'),
        code: firstFail ? (firstFail.info.code || 'GENERATE_FAIL') : 'GENERATE_FAIL',
        paywall: anyPaywall || Boolean(firstFail && firstFail.info.paywall),
        message: String(mergedMsgs[0] || '这次没生成出来，豆包没给具体原因'),
        failInfo: {
          messages: mergedMsgs,
          codes: mergedCodes,
          paywall: Boolean(anyPaywall || (firstFail && firstFail.info.paywall)),
          taskFailed: Boolean(firstFail && firstFail.info.failInfo && firstFail.info.failInfo.taskFailed),
          messageInfo: (firstFail && firstFail.info.failInfo && firstFail.info.failInfo.messageInfo) || null,
        },
        item: toWrap(firstFail ? firstFail.it : found),
      };
    `, [submitResult.canvasWorkspaceId, submitResult.conversationId, submitResult.itemId, submitResult.inputItemId || '', submitResult.requestId, opts.multiResult === true], 30000);
  }

  async _collectManyDownloads(items, kind, opts = {}) {
    const downloads = [];
    const seenUrls = new Set();
    const seenVids = new Set();
    let lastErr = null;
    for (const it of (Array.isArray(items) ? items : [])) {
      if (!it || typeof it !== 'object') continue;
      const vidKey = String(it.vid || '').trim();
      if (vidKey && seenVids.has(vidKey)) continue;
      try {
        const one = await this._collectDownloads(it, kind, opts);
        for (const d of (one.downloads || [])) {
          if (!d) continue;
          const u = String(d.url || '').trim();
          if (u && seenUrls.has(u)) continue;
          if (u) seenUrls.add(u);
          if (vidKey) seenVids.add(vidKey);
          downloads.push(d);
        }
      } catch (e) {
        lastErr = e;
      }
    }
    if (!downloads.length) throw lastErr || new Error('图层出好了但没拿到图片地址，去豆包画布里看一下');
    const partialNote = downloads.length < (items ? items.length : 0) ? '（有图层地址没取到，已在豆包画布保留）' : '';
    return { downloads, message: (downloads.length > 1 ? ('已收齐 ' + downloads.length + ' 个图层') : '生成完成') + partialNote };
  }

  async _collectDownloads(itemWrap, kind, opts = {}) {
    const asset = itemWrap.asset || {};
    const item = itemWrap;
    const downloads = [];
    if (kind === 'video') {
      const vid = String(item.vid || (asset.video_info && asset.video_info.vid) || asset.vid || '').trim();
      let url = '';
      let watermarkFallback = false;
      if (vid || asset.uri) {
        url = await this._getWithoutWatermark({ uri: asset.uri || '', vid }).catch(() => '');
      }
      if (!url) {
        const vi = asset.video_info || asset.videoInfo || asset.video || {};
        url = vi.download_url || vi.play_url || vi.main_url || vi.url || asset.download_url || asset.play_url || asset.url || '';
        watermarkFallback = Boolean(url);
      }
      if (!url) throw new Error('出片了但没拿到视频地址，去豆包画布里手动下载一下');
      downloads.push({ url, kind: 'video', mime: 'video/mp4', vid, width: Number(asset.w || 0), height: Number(asset.h || 0), duration: Number(opts.duration || 0), watermarkFallback });
    } else {
      const ii = asset.image_info || asset.imageInfo || asset.image || {};
      const imgObjs = [ii.image_ori, ii.imageOri, ii.origin, ii.image_large, ii.imageLarge, ii.image_preview, ii.imagePreview, ii.image_thumb].filter(Boolean);
      let url = '';
      let pick = null;
      for (const cand of imgObjs) {
        const u = cand && (cand.url || (Array.isArray(cand.urls) ? cand.urls[0] : '') || cand.main_url);
        if (u) { url = u; pick = cand; break; }
      }
      const imgUri = asset.uri || ii.image_uri || ii.key || '';
      if (!url && imgUri) {
        url = await this._refreshImageUrl(imgUri).catch(() => '');
      }
      if (!url) {
        url = asset.url || asset.download_url || '';
      }
      if (!url) throw new Error('出图了但没拿到图片地址，去豆包画布里看一下');
      downloads.push({
        url,
        kind: 'image',
        mime: 'image/png',
        width: Number(pick?.width || asset.w || 0),
        height: Number(pick?.height || asset.h || 0),
      });
    }
    return { downloads, message: downloads[0]?.watermarkFallback ? '已出片（未拿到无水印直链，用的是普通地址）' : '生成完成' };
  }

  async _refreshImageUrl(uri) {
    return this.evaluate(`
      const rs = await window.__hbMod.resource();
      const r = await rs.GetFileURL({ uris: [__args[0]], type: 'image', format: 'png', expire_second: 3600 });
      const d = (r && r.data) ? r.data : r;
      const first = ((d && (d.file_urls || d.fileUrls)) || [])[0] || {};
      return first.main_url || first.back_url || '';
    `, [uri], 20000);
  }

  async _getWithoutWatermark({ uri, vid }) {
    return this.evaluate(`
      const svc = await window.__hbMod.creativity();
      const uri = __args[0] || '';
      const vid = __args[1] || '';
      const body = {};
      if (uri) { body.uri = [uri]; body.uri_format_map = { [uri]: 'mp4' }; }
      if (vid) body.vid = [vid];
      if (!body.uri && !body.vid) return '';
      try {
        if (typeof svc.GetResourceWithoutWatermark === 'function') {
          const r = await svc.GetResourceWithoutWatermark(body);
          const d = (r && r.data) ? r.data : r;
          if (d && d.without_watermark !== false) {
            for (const group of [d.download_video, d.preview_video]) {
              if (!group || typeof group !== 'object') continue;
              const keys = (vid && group[vid]) ? [vid, ...Object.keys(group).filter((k) => k !== vid)] : Object.keys(group);
              for (const k of keys) {
                const it = group[k] || {};
                const cand = typeof it.download_url === 'string' ? it.download_url.trim() : '';
                if (cand && /^https?:\/\//.test(cand) && !/lr=video_gen_watermark/i.test(cand)) return cand;
              }
            }
          }
        }
      } catch (e) {}
      return '';
    `, [uri, vid], 25000);
  }

  _mockPair(ratio) {
    const sizeMap = {
      '21:9': [960, 412], '16:9': [960, 540], '3:2': [960, 640], '4:3': [800, 600],
      '1:1': [800, 800], '3:4': [600, 800], '2:3': [640, 960], '9:16': [540, 960],
    };
    const pair = sizeMap[String(ratio || '9:16')] || [800, 800];
    return { w: pair[0], h: pair[1] };
  }

  _makeMockPng(ratio) {
    // 按所选比例算宽高，并混入每次随机的颜色盐，保证多张演示图内容不同、素材 id 不互相覆盖
    const { w, h } = this._mockPair(ratio);
    const salt = crypto.randomBytes(6).toString('hex');
    const key = String(ratio || '9:16') + ':' + salt;
    return buildSolidPng(w, h, [randSeedByte(key, 1), randSeedByte(key, 2), randSeedByte(key, 3)]);
  }

  async _makeMockVideo(opts) {
    const ffmpeg = findMediaTool('ffmpeg');
    const { w, h } = this._mockPair(opts.ratio);
    if (!ffmpeg) {
      // 没有本地转码器时兜底生成 PNG 字节流，外层会按真实文件头标成图片保存
      return this._makeMockPng(opts.ratio || '9:16');
    }
    const dur = Math.min(6, Math.max(2, Number(opts.duration) || 4));
    const outFile = path.join(this.store.dataDir, `.mock-video-${crypto.randomBytes(5).toString('hex')}.mp4`);
    await fsp.mkdir(this.store.dataDir, { recursive: true });
    try {
      await new Promise((resolve, reject) => {
        execFile(ffmpeg, ['-y', '-f', 'lavfi', '-i', `testsrc=duration=${dur}:size=${w}x${h}:rate=24`, '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', outFile], { windowsHide: true, timeout: 30000 }, (err) => {
          if (err) reject(err); else resolve();
        });
      });
      const buf = await fsp.readFile(outFile);
      return buf;
    } catch {
      return this._makeMockPng(opts.ratio || '9:16');
    } finally {
      await fsp.unlink(outFile).catch(() => {});
    }
  }
}

function randSeedByte(str, salt) {
  let h = 2166136261 ^ salt;
  for (let i = 0; i < String(str).length; i++) h = (h ^ String(str).charCodeAt(i)) * 16777619;
  return Math.abs(h) % 200;
}

let _crcTable = null;
function crc32(buf) {
  if (!_crcTable) {
    _crcTable = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      _crcTable[n] = c;
    }
  }
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = _crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function zlibDeflateRaw(storeBytes) {
  // 无压缩 zlib 流：2 字节头 + 若干 stored block + adler32
  const adler = (buf) => {
    let a = 1, b = 0;
    for (let i = 0; i < buf.length; i++) { a = (a + buf[i]) % 65521; b = (b + a) % 65521; }
    return ((b << 16) | a) >>> 0;
  };
  const blocks = [];
  blocks.push(Buffer.from([0x78, 0x01]));
  const MAX = 65535;
  for (let off = 0; off < storeBytes.length; off += MAX) {
    const end = Math.min(storeBytes.length, off + MAX);
    const len = end - off;
    const isLast = end === storeBytes.length ? 1 : 0;
    const hdr = Buffer.alloc(5);
    hdr[0] = isLast;
    hdr.writeUInt16LE(len, 1);
    hdr.writeUInt16LE(0xffff - len, 3);
    blocks.push(hdr, storeBytes.subarray(off, end));
  }
  const ad = Buffer.alloc(4);
  ad.writeUInt32BE(adler(storeBytes), 0);
  blocks.push(ad);
  return Buffer.concat(blocks);
}

function buildSolidPng(w, h, rgb) {
  const rowBytes = w * 3 + 1;
  const raw = Buffer.alloc(rowBytes * h);
  for (let y = 0; y < h; y++) {
    const ro = y * rowBytes;
    raw[ro] = 0;
    for (let x = 0; x < w; x++) {
      const po = ro + 1 + x * 3;
      const band = (Math.floor(y / 48) % 2 === 0) ? 0 : 18;
      raw[po] = Math.min(255, Math.max(0, (rgb[0] + band) % 256));
      raw[po + 1] = Math.min(255, Math.max(0, (rgb[1] + band - y / 12) % 256));
      raw[po + 2] = 250;
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td), 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlibDeflateRaw(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

let _singleton = null;
function getNativeBridge(store) {
  if (!_singleton) _singleton = new DoubaoNativeBridge(store);
  return _singleton;
}

module.exports = {
  DoubaoNativeBridge,
  getNativeBridge,
  TOOL_DEFS,
  FALLBACK_MODELS,
  humanizeError,
  describeGenerationFailure,
  isGenericFailText,
  pickReplyFailureText,
};
