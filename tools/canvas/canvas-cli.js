#!/usr/bin/env node
/**
 * 画布命令行：给豆包 CLI、工作台 Agent 或手写脚本用。
 * 它只跟本机画布服务打交道，令牌自己从画布首页读，不用手动填。
 *
 * 用法：node canvas-cli.js <命令> [参数] [选项]
 * 输出：默认一行 JSON，方便程序接；--pretty 输出带缩进。
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_URL = process.env.CANVAS_URL || `http://127.0.0.1:${process.env.PORT || 9190}`;

const OP_HELP = [
  '可用操作（写到 ops 数组里，最多 12 个）：',
  '  {"op":"node.add","kind":"image|video|text","title":"标题","prompt":"提示词","text":"文本节点正文","ratio":"16:9","model":"模型id","quality":"2K","count":1,"duration":5,"from":["上游节点id"],"x":0,"y":0}',
  '  {"op":"node.set","id":"节点id","title":"新标题","prompt":"新提示词","text":"新文本","ratio":"9:16","model":"模型id","quality":"720P","count":1,"duration":5,"x":0,"y":0}',
  '  {"op":"node.remove","id":"节点id"}',
  '  {"op":"edge.add","from":"上游节点id","to":"下游节点id"}',
  '  {"op":"edge.remove","id":"连线id"} 或 {"op":"edge.remove","from":"上游id","to":"下游id"}',
  '  {"op":"asset.attach","id":"节点id","assetId":"素材id（可只写前12位）","replace":true}',
  '  {"op":"asset.process","id":"节点id","action":"extract_audio|mute_video|trim_video|trim_audio|crop_ratio|extract_frame","assetId":"素材id（可选）","start":0,"end":5,"time":1,"ratio":"9:16"}（直接处理素材，另存成右边新节点）',
  '  {"op":"node.run","id":"节点id"}（只有加了 --allow-run 才会真提交生成，会消耗额度）',
  '',
  '常用示例：',
  '  node canvas-cli.js list',
  '  node canvas-cli.js show c123456789',
  '  node canvas-cli.js models',
  '  node canvas-cli.js ops c123456789 "[{\\"op\\":\\"node.add\\",\\"kind\\":\\"image\\",\\"title\\":\\"首帧\\",\\"prompt\\":\\"雨夜街头\\",\\"ratio\\":\\"16:9\\"}]"',
  '  node canvas-cli.js ops c123456789 ops.json --allow-run',
  '  node canvas-cli.js act c123456789 "建一个首帧节点，参考主图，模型换 Seedream 5.5"',
  '  node canvas-cli.js wait c123456789 --timeout 300',
  '  node canvas-cli.js upload D:\\素材\\主图.png',
  '  node canvas-cli.js history c123456789',
  '  node canvas-cli.js clear-chat c123456789',
  '',
  '全局选项：--url 画布地址（默认环境变量 CANVAS_URL 或 http://127.0.0.1:9190）；--token 画布令牌（默认自动读取）；--pretty 缩进输出。',
].join('\n');

const COMMAND_HELP = [
  '画布命令行',
  '用法：node canvas-cli.js <命令> [参数] [选项]',
  '',
  '命令：',
  '  list                              列出所有画布',
  '  show <canvasId>                   看整张画布（节点、连线、素材、视口）',
  '  meta <canvasId>                   看画布修改时间和是否在生成',
  '  new <标题>                        新建一张画布',
  '  models                            看可用图片/视频模型和渠道',
  '  history <canvasId>                看这张画布的 AI 对话记录',
  '  clear-chat <canvasId>             清空这张画布的 AI 对话记录',
  '  ops <canvasId> <JSON|@文件|->     直接执行画布操作（不经过模型）',
  '  act <canvasId> <目标>             让画布里的 AI 理解一句话并动手',
  '  wait <canvasId>                   等这张画布上的生成任务跑完',
  '  upload <文件>                     上传素材到素材库',
  '  schema                            用 JSON 输出操作格式说明',
  '',
  '选项：',
  '  --allow-run                       ops / act 时允许提交生成（会消耗额度）',
  '  --rounds <1-4>                    act 最多来回几轮，默认 2',
  '  --timeout <秒>                    wait 最多等多久，默认 300',
  '  --interval <毫秒>                 wait 轮询间隔，默认 1500',
  '  --url <地址>                      画布服务地址',
  '  --token <令牌>                    画布令牌，不填会自动读',
  '  --pretty                          输出带缩进的 JSON',
  '',
  OP_HELP,
].join('\n');

function parseArgs(argv) {
  const opts = { url: DEFAULT_URL, token: '', pretty: false, allowRun: false, rounds: 2, timeout: 300, interval: 1500, help: false };
  const pos = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--pretty') { opts.pretty = true; continue; }
    if (arg === '--allow-run') { opts.allowRun = true; continue; }
    if (arg === '-h' || arg === '--help') { opts.help = true; continue; }
    if (arg.startsWith('--url=')) { opts.url = arg.slice(6); continue; }
    if (arg === '--url') { opts.url = argv[++i] || opts.url; continue; }
    if (arg.startsWith('--token=')) { opts.token = arg.slice(8); continue; }
    if (arg === '--token') { opts.token = argv[++i] || ''; continue; }
    if (arg.startsWith('--rounds=')) { opts.rounds = Number(arg.slice(9)) || 2; continue; }
    if (arg === '--rounds') { opts.rounds = Number(argv[++i]) || 2; continue; }
    if (arg.startsWith('--timeout=')) { opts.timeout = Number(arg.slice(10)) || 300; continue; }
    if (arg === '--timeout') { opts.timeout = Number(argv[++i]) || 300; continue; }
    if (arg.startsWith('--interval=')) { opts.interval = Number(arg.slice(11)) || 1500; continue; }
    if (arg === '--interval') { opts.interval = Number(argv[++i]) || 1500; continue; }
    pos.push(arg);
  }
  opts.url = String(opts.url || DEFAULT_URL).replace(/\/+$/, '');
  return { opts, pos };
}

async function readToken(base, given) {
  if (given) return given;
  if (process.env.CANVAS_TOKEN) return process.env.CANVAS_TOKEN;
  let res;
  try {
    res = await fetch(`${base}/`, { headers: { accept: 'text/html' } });
  } catch (error) {
    throw new Error(`连不上画布服务（${base}）：先确认画布已经打开，或加 --url 指定地址`);
  }
  if (!res.ok) throw new Error(`画布服务返回 HTTP ${res.status}：检查 --url 是否正确`);
  const html = await res.text();
  const match = html.match(/__CANVAS_TOKEN__\s*=\s*['"]([a-f0-9]+)['"]/);
  if (!match) throw new Error('画布首页里没找到令牌，确认这个地址是 HeronBo 画布');
  return match[1];
}

function makeClient(opts, token) {
  const request = async (method, pathname, body, extraHeaders = {}) => {
    const headers = { 'x-canvas-token': token, ...extraHeaders };
    let payload;
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    let res;
    try {
      res = await fetch(`${opts.url}${pathname}`, { method, headers, body: payload });
    } catch (error) {
      throw new Error(`连不上画布服务（${opts.url}）：${error.message}`);
    }
    const text = await res.text();
    let data;
    try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
    if (!res.ok || (data && data.ok === false && data.error)) {
      const error = new Error((data && (data.error || data.message)) || `HTTP ${res.status}`);
      error.data = data;
      error.status = res.status;
      throw error;
    }
    return data;
  };
  return {
    get: (pathname) => request('GET', pathname),
    post: (pathname, body) => request('POST', pathname, body),
    put: (pathname, body) => request('PUT', pathname, body),
    upload: async (pathname, buffer, headers) => {
      let res;
      try {
        res = await fetch(`${opts.url}${pathname}`, {
          method: 'POST',
          headers: { 'x-canvas-token': token, ...headers },
          body: buffer,
        });
      } catch (error) {
        throw new Error(`连不上画布服务（${opts.url}）：${error.message}`);
      }
      const text = await res.text();
      let data;
      try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
      if (!res.ok || (data && data.error)) throw new Error((data && data.error) || `HTTP ${res.status}`);
      return data;
    },
  };
}

function parseOpsArg(raw) {
  let text = String(raw || '').trim();
  if (!text) throw new Error('缺少 ops：传 JSON 字符串、@文件 或 - 从标准输入读');
  if (text === '-') {
    text = fs.readFileSync(0, 'utf8').trim();
  } else if (text.startsWith('@')) {
    const file = text.slice(1);
    text = fs.readFileSync(file, 'utf8').trim();
  } else if (fs.existsSync(text) && fs.statSync(text).isFile()) {
    text = fs.readFileSync(text, 'utf8').trim();
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error('ops 不是合法的 JSON：' + error.message);
  }
}

function mimeOf(file) {
  const ext = path.extname(file).toLowerCase();
  return {
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
    '.gif': 'image/gif', '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
    '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4',
  }[ext] || 'application/octet-stream';
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const { opts, pos } = parseArgs(process.argv.slice(2));
  const cmd = String(pos[0] || '').toLowerCase();
  if (opts.help || !cmd || cmd === 'help') {
    process.stdout.write(COMMAND_HELP + '\n');
    return;
  }
  const out = (value) => {
    process.stdout.write(JSON.stringify(value, null, opts.pretty ? 2 : 0) + '\n');
  };
  if (cmd === 'schema') {
    out({
      ok: true,
      ops: [
        'node.add', 'node.set', 'node.delete', 'node.remove', 'node.duplicate', 'node.move', 'node.layout',
        'edge.connect', 'edge.add', 'edge.disconnect', 'edge.remove',
        'node.asset', 'asset.attach', 'op.media', 'asset.process', 'node.tool', 'node.run',
      ],
      maxOps: 12,
      guide: OP_HELP.split('\n'),
    });
    return;
  }
  const token = await readToken(opts.url, opts.token);
  const client = makeClient(opts, token);

  if (cmd === 'list') {
    const data = await client.get('/api/canvases');
    out({ ok: true, canvases: data.canvases || [] });
    return;
  }

  if (cmd === 'show') {
    if (!pos[1]) throw new Error('缺少画布 id：node canvas-cli.js show <canvasId>');
    const data = await client.get('/api/canvases/' + encodeURIComponent(pos[1]));
    out({ ok: true, canvas: data.canvas });
    return;
  }

  if (cmd === 'meta') {
    if (!pos[1]) throw new Error('缺少画布 id：node canvas-cli.js meta <canvasId>');
    const data = await client.get('/api/canvases/' + encodeURIComponent(pos[1]) + '/meta');
    out(data);
    return;
  }

  if (cmd === 'new') {
    const title = pos.slice(1).join(' ') || '未命名画布';
    const data = await client.post('/api/canvases', { title });
    out({ ok: true, canvas: data.canvas });
    return;
  }

  if (cmd === 'models') {
    const data = await client.get('/api/models');
    out({ ok: true, models: data.models || [], providers: data.providers || [] });
    return;
  }

  if (cmd === 'history') {
    if (!pos[1]) throw new Error('缺少画布 id：node canvas-cli.js history <canvasId>');
    const data = await client.get('/api/agent/history?canvasId=' + encodeURIComponent(pos[1]));
    out({ ok: true, ...data });
    return;
  }

  if (cmd === 'clear-chat') {
    if (!pos[1]) throw new Error('缺少画布 id：node canvas-cli.js clear-chat <canvasId>');
    const data = await client.post('/api/agent/history/clear', { canvasId: pos[1] });
    out({ ok: true, ...data });
    return;
  }

  if (cmd === 'ops') {
    if (!pos[1]) throw new Error('缺少画布 id：node canvas-cli.js ops <canvasId> <ops JSON>');
    const ops = parseOpsArg(pos[2]);
    const data = await client.post('/api/agent/ops', { canvasId: pos[1], ops, allowRun: opts.allowRun });
    out(data);
    return;
  }

  if (cmd === 'act') {
    if (!pos[1]) throw new Error('缺少画布 id：node canvas-cli.js act <canvasId> <目标>');
    const goal = pos.slice(2).join(' ').trim();
    if (!goal) throw new Error('缺少目标：node canvas-cli.js act <canvasId> "要它做什么"');
    const data = await client.post('/api/agent/act', {
      canvasId: pos[1],
      goal,
      maxRounds: Math.min(4, Math.max(1, Number(opts.rounds) || 2)),
      allowRun: opts.allowRun,
    });
    out(data);
    return;
  }

  if (cmd === 'wait') {
    if (!pos[1]) throw new Error('缺少画布 id：node canvas-cli.js wait <canvasId>');
    const started = Date.now();
    const limit = Math.max(1, Number(opts.timeout) || 300) * 1000;
    const gap = Math.max(300, Number(opts.interval) || 1500);
    let lastKey = '';
    while (true) {
      const data = await client.get('/api/canvases/' + encodeURIComponent(pos[1]));
      const canvas = data.canvas;
      if (!canvas) throw new Error('画布不存在');
      const active = (canvas.nodes || []).filter((node) => ['queued', 'running', 'downloading', 'submitting'].includes(node.status));
      const key = active.map((node) => node.id + ':' + node.status).join(',');
      if (key && key !== lastKey) {
        lastKey = key;
        process.stderr.write(`还在跑 ${active.length} 个节点：${active.map((node) => node.title + '（' + (node.statusText || node.status) + '）').join('、')}\n`);
      }
      if (!active.length) {
        const nodes = (canvas.nodes || []).map((node) => ({
          id: node.id, title: node.title, kind: node.kind, status: node.status || 'idle',
          statusText: node.statusText || '', assets: (node.assets || []).length,
        }));
        out({ ok: true, complete: true, waitedMs: Date.now() - started, nodes, canvas });
        return;
      }
      if (Date.now() - started > limit) {
        const error = new Error(`等了 ${Math.round(limit / 1000)} 秒还没跑完，还有 ${active.length} 个节点在生成`);
        error.data = { active: active.map((node) => ({ id: node.id, title: node.title, status: node.status, statusText: node.statusText || '' })) };
        throw error;
      }
      await sleep(gap);
    }
  }

  if (cmd === 'upload') {
    if (!pos[1]) throw new Error('缺少文件：node canvas-cli.js upload <文件路径>');
    const file = path.resolve(pos[1]);
    if (!fs.existsSync(file)) throw new Error('文件不存在：' + file);
    const buffer = fs.readFileSync(file);
    const data = await client.upload('/api/upload', buffer, {
      'content-type': mimeOf(file),
      'x-filename': encodeURIComponent(path.basename(file)),
    });
    out({ ok: true, asset: data.asset });
    return;
  }

  throw new Error(`不认识命令「${cmd}」：运行 node canvas-cli.js --help 看用法`);
}

main().catch((error) => {
  const payload = { ok: false, error: error.message || String(error) };
  if (error.data) payload.data = error.data;
  process.stdout.write(JSON.stringify(payload, null, process.argv.includes('--pretty') ? 2 : 0) + '\n');
  process.exitCode = 1;
});