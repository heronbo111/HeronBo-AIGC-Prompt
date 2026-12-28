/**
 * 画布 AI 对话记录：按画布存一份，刷新页面或重启服务后还能接着聊。
 * 只存用户说的话、助手回的那句人话和 CLI 会话号；内部操作细节不塞进来。
 */
const path = require('node:path');
const { readJson, writeJsonAtomic } = require('./json-file');

const MAX_MESSAGES = 80;
const MAX_CHARS = 3000;

function cleanCanvasId(id) {
  const value = String(id || '');
  return /^[a-z0-9-]{6,40}$/i.test(value) ? value : '';
}

function trimText(text) {
  const value = String(text || '').trim();
  return value.length > MAX_CHARS ? value.slice(0, MAX_CHARS) + '…' : value;
}

class AgentChatStore {
  constructor(dataDir) {
    this.dir = path.join(dataDir, 'agent-chats');
    this.cache = new Map();
    this.writeQueue = new Map();
  }

  fileOf(canvasId) {
    const id = cleanCanvasId(canvasId);
    return id ? path.join(this.dir, `${id}.json`) : '';
  }

  async load(canvasId) {
    const id = cleanCanvasId(canvasId);
    if (!id) return { canvasId: '', messages: [], sessionId: '', updatedAt: 0 };
    if (this.cache.has(id)) return this.cache.get(id);
    const file = this.fileOf(id);
    const raw = file ? await readJson(file, null) : null;
    const data = {
      canvasId: id,
      messages: Array.isArray(raw && raw.messages) ? raw.messages.filter((item) => item && item.role && item.content) : [],
      sessionId: String((raw && raw.sessionId) || ''),
      updatedAt: Number((raw && raw.updatedAt) || 0),
    };
    if (data.messages.length > MAX_MESSAGES) data.messages = data.messages.slice(-MAX_MESSAGES);
    this.cache.set(id, data);
    return data;
  }

  async save(data) {
    const id = cleanCanvasId(data && data.canvasId);
    if (!id) return;
    const prev = this.writeQueue.get(id) || Promise.resolve();
    const job = prev.catch(() => {}).then(() => writeJsonAtomic(this.fileOf(id), data, { pretty: true }));
    this.writeQueue.set(id, job);
    try { await job; } finally {
      if (this.writeQueue.get(id) === job) this.writeQueue.delete(id);
    }
  }

  async history(canvasId, limit = 60) {
    const data = await this.load(canvasId);
    const n = Math.max(1, Math.min(MAX_MESSAGES, Number(limit) || 60));
    return data.messages.slice(-n).map((item) => ({ role: item.role, content: item.content, at: item.at || 0 }));
  }

  async sessionId(canvasId) {
    const data = await this.load(canvasId);
    return data.sessionId || '';
  }

  async setSession(canvasId, sessionId) {
    const id = cleanCanvasId(canvasId);
    if (!id) return '';
    const data = await this.load(id);
    const next = String(sessionId || '').trim();
    if (!next || data.sessionId === next) return data.sessionId || '';
    data.sessionId = next;
    data.updatedAt = Date.now();
    await this.save(data);
    return next;
  }

  async appendTurn(canvasId, userText, assistantText) {
    const id = cleanCanvasId(canvasId);
    if (!id) return [];
    const cleanUser = trimText(userText);
    const cleanReply = trimText(assistantText);
    if (!cleanUser && !cleanReply) return [];
    const data = await this.load(id);
    const now = Date.now();
    if (cleanUser) data.messages.push({ role: 'user', content: cleanUser, at: now });
    if (cleanReply) data.messages.push({ role: 'assistant', content: cleanReply, at: now + 1 });
    if (data.messages.length > MAX_MESSAGES) data.messages = data.messages.slice(-MAX_MESSAGES);
    data.updatedAt = now;
    await this.save(data);
    return data.messages;
  }

  async clear(canvasId) {
    const id = cleanCanvasId(canvasId);
    if (!id) return false;
    const data = await this.load(id);
    data.messages = [];
    data.sessionId = '';
    data.updatedAt = Date.now();
    await this.save(data);
    return true;
  }
}

module.exports = { AgentChatStore, cleanCanvasId };