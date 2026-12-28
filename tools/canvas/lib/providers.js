/**
 * 外部模型渠道执行器（OpenAI 兼容形状）。
 *
 * 只做两件事：按渠道配置把请求发出去、把返回里的成品链接/图片数据拎出来。
 * 存素材、回写节点还是 tasks.js 的活，这里不碰画布。
 */
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');

const SIZE_BY_RATIO = {
  '1:1': [1024, 1024],
  '4:3': [1152, 864],
  '3:4': [864, 1152],
  '16:9': [1280, 720],
  '9:16': [720, 1280],
  '21:9': [1680, 720],
  '2:3': [832, 1248],
  '3:2': [1248, 832],
};

const MIME_BY_EXT = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.gif': 'image/gif', '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4',
};

function round8(value) {
  return Math.max(64, Math.round(value / 8) * 8);
}

/** 比例 + 清晰度换算成像素尺寸；最长边不超过 4096。 */
function sizeFor(ratio, quality) {
  const base = SIZE_BY_RATIO[ratio] || SIZE_BY_RATIO['1:1'];
  const factor = quality === '4K' ? 4 : quality === '2K' ? 2 : 1;
  let w = base[0] * factor;
  let h = base[1] * factor;
  const longest = Math.max(w, h);
  if (longest > 4096) {
    const scale = 4096 / longest;
    w *= scale;
    h *= scale;
  }
  return `${round8(w)}x${round8(h)}`;
}

async function fileToDataUrl(file) {
  const buffer = await fsp.readFile(file);
  const mime = MIME_BY_EXT[path.extname(file).toLowerCase()] || 'application/octet-stream';
  return `data:${mime};base64,${buffer.toString('base64')}`;
}

function outputUrl(entry) {
  if (!entry) return '';
  if (typeof entry === 'string') return /^https?:\/\//i.test(entry) ? entry : '';
  if (typeof entry !== 'object') return '';
  if (typeof entry.url === 'string' && entry.url) return entry.url;
  if (typeof entry.video_url === 'string' && entry.video_url) return entry.video_url;
  if (typeof entry.image_url === 'string') return entry.image_url;
  if (entry.image_url && typeof entry.image_url.url === 'string') return entry.image_url.url;
  return '';
}

function outputBase64(entry) {
  if (!entry || typeof entry !== 'object') return '';
  const raw = entry.b64_json || entry.base64 || entry.b64 || '';
  return typeof raw === 'string' ? raw : '';
}

/** 把各家代理五花八门的返回摊平成 [{ url, b64, mime }]，拿不到就返回空数组。 */
function pickOutputs(data) {
  const out = [];
  const push = (entry) => {
    if (!entry) return;
    const url = outputUrl(entry);
    const b64 = outputBase64(entry);
    if (!url && !b64) return;
    out.push({ url, b64, mime: String((entry && entry.mime) || '') });
  };
  if (Array.isArray(data)) data.forEach(push);
  else if (data && typeof data === 'object') {
    if (Array.isArray(data.data)) data.data.forEach(push);
    if (Array.isArray(data.images)) data.images.forEach(push);
    if (Array.isArray(data.videos)) data.videos.forEach(push);
    if (Array.isArray(data.output)) data.output.forEach(push);
    push(data.result);
    push(data);
  }
  return out;
}

async function downloadBuffer(url, timeoutMs = 180000) {
  let response;
  try {
    response = await fetch(url, {
      headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) HeronBoWorkbench' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const isTimeout = error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    throw new Error(isTimeout ? '下载渠道成品超时' : `下载渠道成品失败：${error.message}`);
  }
  if (!response.ok) throw new Error(`下载渠道成品失败（HTTP ${response.status}）`);
  const buffer = Buffer.from(await response.arrayBuffer());
  if (!buffer.length) throw new Error('渠道成品是空文件');
  const mime = String(response.headers.get('content-type') || '').split(';')[0].trim();
  return { buffer, mime };
}

class ExternalProvider {
  constructor(provider) {
    this.provider = provider;
    this.kind = 'external';
    this.baseUrl = provider.baseUrl;
  }

  headers(extra = {}) {
    const headers = { ...extra };
    if (this.provider.apiKey) headers.Authorization = `Bearer ${this.provider.apiKey}`;
    return headers;
  }

  async postJson(pathname, body, timeoutMs) {
    const url = this.baseUrl + pathname;
    const label = this.provider.label || this.provider.id;
    let response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const isTimeout = error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      const cause = error && error.cause && (error.cause.code || error.cause.message);
      throw new Error(isTimeout
        ? `外部渠道「${label}」超时（${Math.round(timeoutMs / 1000)} 秒没返回）`
        : `外部渠道「${label}」连不上：${cause || error.message}`);
    }
    const text = await response.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { /* 非 JSON */ }
    if (!response.ok) {
      const detail = data && (
        data.detail
        || (data.error && (data.error.message || data.error.type))
        || data.message
        || data.error
      );
      throw new Error(`外部渠道「${label}」返回 ${response.status}：${detail ? String(detail).slice(0, 300) : (text.slice(0, 300) || '无详细信息')}`);
    }
    if (!data) throw new Error(`外部渠道「${label}」返回了无法解析的内容（不是 JSON）`);
    return data;
  }

  /** 图片：POST <imagePath>，返回 [{url,b64,mime}]。 */
  async generateImage({ model, prompt, ratio = '1:1', quality = '', count = 1, refFiles = [] }) {
    const body = {
      model,
      prompt,
      n: Math.max(1, Math.min(4, Number(count) || 1)),
      response_format: 'url',
    };
    const size = sizeFor(ratio, quality);
    if (size) body.size = size;
    if (refFiles.length) {
      body.image = await Promise.all(refFiles.slice(0, 6).map(fileToDataUrl));
    }
    const data = await this.postJson(this.provider.imagePath, body, 240000);
    return pickOutputs(data);
  }

  /** 视频：POST <videoPath>，只认同步返回成品链接的渠道；返回 [{url,b64,mime}]。 */
  async generateVideo({ model, prompt, ratio = '9:16', quality = '', duration = 5, refFiles = [] }) {
    const body = {
      model,
      prompt,
      duration: Number(duration) || 5,
      ratio,
    };
    if (quality) body.quality = quality;
    if (refFiles.length) {
      body.image = await Promise.all(refFiles.slice(0, 1).map(fileToDataUrl));
    }
    const data = await this.postJson(this.provider.videoPath, body, 600000);
    const outputs = pickOutputs(data);
    if (!outputs.length) {
      throw new Error(`外部渠道「${this.provider.label || this.provider.id}」没返回成品链接（只支持同步返回链接的渠道，异步任务号那种接不了）`);
    }
    return outputs;
  }
}

module.exports = { ExternalProvider, pickOutputs, sizeFor, downloadBuffer, fileToDataUrl };