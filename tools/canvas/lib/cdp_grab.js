const path = require('node:path');

/**
 * 直接从豆包工作客户端里抓"某段会话最新生成的那张图/那条视频"。
 *
 * 为什么不用桥接的 attachSessionByTarget：那条路径在"不是自己开的标签页"上
 * 经常读不到内容（连接能建、eval 却拿不到消息）。这里用最笨但可靠的方式：
 * 自己连 CDP、自己读 DOM、自己在 Node 侧下载。
 */
function cdpEval(wsUrl, expression, timeoutMs = 8000) {
  const dbg = (...args) => { if (process.env.CDP_GRAB_DEBUG) console.error('[eval]', ...args); };
  return new Promise((resolve) => {
    let ws;
    const t0 = Date.now();
    try {
      ws = new WebSocket(wsUrl);
    } catch (e) {
      dbg('ctor-fail', String(e && e.message || e));
      resolve(null);
      return;
    }
    const timer = setTimeout(() => {
      try { ws.close(); } catch { /* ignore */ }
      dbg('timeout', Date.now() - t0, 'ms');
      resolve(null);
    }, timeoutMs);
    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { returnByValue: true, awaitPromise: true, expression } }));
    });
    ws.addEventListener('message', (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (msg.id !== 1) return;
      clearTimeout(timer);
      try { ws.close(); } catch { /* ignore */ }
      if (msg.result && msg.result.exceptionDetails) {
        dbg('exception', JSON.stringify(msg.result.exceptionDetails).slice(0, 300));
      }
      dbg('ok', Date.now() - t0, 'ms', 'type=', msg.result && msg.result.result ? msg.result.result.type : 'none');
      resolve(msg.result && msg.result.result ? msg.result.result.value : null);
    });
    ws.addEventListener('error', (e) => {
      clearTimeout(timer);
      dbg('ws-error', String(e && e.message || e));
      resolve(null);
    });
  });
}

const MEDIA_EXPR = `(() => {
  const deep = (root, out) => { try { for (const el of root.querySelectorAll('*')) { out.push(el); if (el.shadowRoot) deep(el.shadowRoot, out); } } catch (e) {} return out; };
  const all = deep(document.body, []);
  const imgs = [];
  const vids = [];
  // 豆包聊天里真正的图片/视频消息都挂在 mdbox_image / image-wrapper 容器上（实测 2048×2048 生成图带这两个类）。
  // 只按 naturalWidth 筛会把头像、设备图标、壁纸、安装器截图一起抓进来，历史上出过「存成 .png 其实是网页」。
  const inMsgBubble = (el) => {
    let node = el;
    for (let i = 0; i < 8 && node; i += 1) {
      const cls = String(node.className || '');
      if (/mdbox_image|image-wrapper|container-MzuYIN|image-Q7dBqW/i.test(cls)) return true;
      node = node.parentElement;
    }
    return false;
  };
  // 豆包给成品的地址带签名（?x-signature=…），同一条消息每次渲染签名都可能变。
  // 光比完整地址会把"同一张旧图"当成新图（2026-11-23 假成功就是这么来的），
  // 所以另给一个只取路径的稳定 key：path 里那串 hash 才是这张图真正的身份。
  const stableKey = (src) => { try { return new URL(src).pathname; } catch (e) { return src; } };
  for (const el of all) {
    if (el.tagName === 'IMG') {
      const src = el.currentSrc || el.src || '';
      const w = el.naturalWidth || 0;
      const h = el.naturalHeight || 0;
      if (!src || !/^https?:/.test(src)) continue;
      if (!inMsgBubble(el)) continue;
      if (/avatar|emoji|icon|logo/i.test(src) || src.indexOf('static/image/') >= 0) continue;
      if (w >= 256) imgs.push({ src, w, h, key: stableKey(src) });
    } else if (el.tagName === 'VIDEO') {
      const src = el.currentSrc || el.src || '';
      if (src && /^(blob:|https?:)/.test(src)) vids.push({ src, w: el.videoWidth || 0, h: el.videoHeight || 0, duration: el.duration || 0, key: stableKey(src) });
    }
  }
  const uniq = (arr) => { const m = new Map(); for (const x of arr) { const k = x.key || x.src; if (k && !m.has(k)) m.set(k, x); } return [...m.values()]; };
  return { images: uniq(imgs), videos: uniq(vids), href: location.href };
})()`;

async function listPages(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`);
  const list = await res.json();
  return (Array.isArray(list) ? list : []).filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
}

function pickPages(pages, sid) {
  return sid
    ? pages.filter((p) => String(p.url || '').indexOf('chat/' + sid) >= 0)
    : pages.filter((p) => /chat\/\d+/.test(String(p.url || '')));
}

/**
 * 生成前先拍一张"基线"：把当前所有会话页里已有的媒体 src 记下来。
 * 之后只要出现基线里没有的 src，就是这次新生成的，跟会话 id 是否已知无关。
 */
async function baselineSrcs({ port = 9333, sid = '' } = {}) {
  const pages = pickPages(await listPages(port), sid);
  const seen = new Set();
  for (const page of pages) {
    const state = await cdpEval(page.webSocketDebuggerUrl, MEDIA_EXPR).catch(() => null);
    if (!state) continue;
    for (const item of [...(state.images || []), ...(state.videos || [])]) if (item.key || item.src) seen.add(item.key || item.src);
  }
  return seen;
}

/**
 * 按文件头判断真实类型。豆包 CDN 对没有 cookie/referer 的请求可能回一张 HTML 错误页，
 * 只看 HTTP 200 会把 HTML 当图片存进 media/ 里（实测出现过 3 个 181156 字节的 .png 其实是网页）。
 */
function sniffBufferKind(buffer) {
  if (!buffer || buffer.length < 12) return '';
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'image/png';
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38) return 'image/gif';
  if (buffer.slice(0, 4).toString('latin1') === 'RIFF' && buffer.slice(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (buffer.slice(4, 8).toString('latin1') === 'ftyp') return 'video/mp4';
  if (buffer.slice(0, 3).toString('latin1') === 'ID3') return 'audio/mpeg';
  if (buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) return 'video/webm';
  if (buffer[0] === 0xff && (buffer[1] & 0xf0) === 0xf0) return 'audio/aac';
  return '';
}

/**
 * 豆包 CDN 的图带签名且校验登录态：Node 直接 fetch 返回 403 HTML（历史上就是这些 181156 字节的假 .png）。
 * 正确做法是在页面里 fetch（自动带上 cookie / referer），把字节 base64 回传。
 * 分块转 base64 避免 String.fromCharCode(...大数组) 爆栈。
 */
function mediaDataExpr(src) {
  const safe = JSON.stringify(String(src));
  return `(async () => {
  try {
    const res = await fetch(${safe}, { credentials: 'include' });
    if (!res.ok) return { ok: false, status: res.status };
    const mime = String(res.headers.get('content-type') || '');
    const buf = await (await res.blob()).arrayBuffer();
    const bytes = new Uint8Array(buf);
    let bin = '';
    const step = 8192;
    for (let i = 0; i < bytes.length; i += step) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
    return { ok: true, mime, b64: btoa(bin), size: bytes.length };
  } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
})()`;
}

async function grabLatest({ port = 9333, sid = '', kind = 'image', exclude = null } = {}) {
  const dbg = (...args) => { if (process.env.CDP_GRAB_DEBUG) console.error('[grab]', ...args); };
  const pages = pickPages(await listPages(port), sid);
  dbg('pages=' + pages.length, pages.map((p) => p.url).join(' | '));
  const found = [];
  for (const page of pages) {
    const state = await cdpEval(page.webSocketDebuggerUrl, MEDIA_EXPR).catch(() => null);
    dbg('state?', !!state, 'images=' + (state && state.images ? state.images.length : 'null'));
    if (!state) continue;
    const raw = (kind === 'video' ? state.videos : state.images) || [];
    const list = exclude ? raw.filter((item) => (item.key || item.src) && !exclude.has(item.key || item.src)) : raw;
    dbg('after exclude=' + list.length);
    if (list.length) found.push({ page, list, href: state.href || '' });
  }
  dbg('found=' + found.length);
  if (!found.length) return [];
  // 同一段会话可能开了多个标签页：取图片最多的那一页（渲染最完整）。
  found.sort((a, b) => b.list.length - a.list.length);
  const list = found[0].list.slice(-4);
  const chatSid = (String(found[0].page.url || '').match(/chat\/(\d+)/) || [])[1] || '';
  const out = [];
  for (const item of list) {
    try {
      // 先试页面内取（带登录态）；拿不到再退回 Node 直连。
      const viaPage = await cdpEval(found[0].page.webSocketDebuggerUrl, mediaDataExpr(item.src), 25000).catch(() => null);
      let buffer = null;
      let headerMime = '';
      if (viaPage && viaPage.ok && viaPage.b64) {
        buffer = Buffer.from(viaPage.b64, 'base64');
        headerMime = String(viaPage.mime || '').split(';')[0].trim().toLowerCase();
      } else {
        const res = await fetch(item.src);
        if (!res.ok) continue;
        buffer = Buffer.from(await res.arrayBuffer());
        headerMime = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      }
      const sniffed = sniffBufferKind(buffer);
      // 没有真实文件头的一律丢掉：宁缺，也不能把网页当图片塞进画布。
      if (!sniffed) continue;
      if (kind === 'video' && !sniffed.startsWith('video/')) continue;
      if (kind === 'image' && !sniffed.startsWith('image/')) continue;
      const mime = sniffed || headerMime || (kind === 'video' ? 'video/mp4' : 'image/png');
      out.push({ buffer, mime, w: item.w || 0, h: item.h || 0, duration: item.duration || 0, url: item.src, chatSid });
    } catch { /* 单张失败跳过 */ }
  }
  return out;
}

module.exports = { grabLatest, baselineSrcs, listPages };
