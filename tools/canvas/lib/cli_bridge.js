/**
 * 豆包官方 CLI 桥（doubao.exe）。
 *
 * 和 vendor/doubao_cdp.mjs 的区别：
 *   - CDP 桥是"在客户端页面里替他点按钮"，依赖 9333 调试端口和客户端在场；
 *   - 这里是"直接开一个终端 agent 干活"，独立进程、不占调试端口、可并发。
 *
 * 所以生成链路默认走这里，CDP 留作兜底（客户端在、要真 2K、要本地参考图直读时用）。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const CLI_CANDIDATES = [
  process.env.HERONBO_DOUBAO_CLI,
  // 安装包自带运行件（优先用配套的这份）：_internal 画布往上 6 级到安装根，散装画布往上 4 级，开发目录往上 2 级
  path.join(__dirname, '..', '..', '..', '..', '..', '..', 'runtime', 'doubao_cli', 'app', 'current', 'doubao.exe'),
  path.join(__dirname, '..', '..', '..', '..', 'runtime', 'doubao_cli', 'app', 'current', 'doubao.exe'),
  path.join(__dirname, '..', '..', 'runtime', 'doubao_cli', 'app', 'current', 'doubao.exe'),
  process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'doubao_cli', 'app', 'current', 'doubao.exe'),
  process.env.USERPROFILE && path.join(process.env.USERPROFILE, 'AppData', 'Local', 'doubao_cli', 'app', 'current', 'doubao.exe'),
  (() => { try { return path.join(os.userInfo().homedir, 'AppData', 'Local', 'doubao_cli', 'app', 'current', 'doubao.exe'); } catch { return ''; } })(),
].filter(Boolean);

function resolveCliExe() {
  for (const candidate of CLI_CANDIDATES) {
    try {
      if (candidate && fs.existsSync(candidate)) return candidate;
    } catch { /* ignore */ }
  }
  return '';
}

const RATIO_TEXT = {
  '1:1': '1:1 方形',
  '3:4': '3:4 竖版',
  '4:3': '4:3 横版',
  '9:16': '9:16 竖屏',
  '16:9': '16:9 横屏',
  '2:3': '2:3 竖版',
  '3:2': '3:2 横版',
  '21:9': '21:9 宽幅',
};

/**
 * CLI 是 agent，不是无脑 API，所以指令要写得像交给同事的活儿：
 * 说清做什么、用什么参数、参考图在哪、结果怎么交回来。
 */
function buildPrompt(task, refFiles) {
  const isVideo = task.kind === 'video';
  const lines = [];

  lines.push(isVideo
    ? '请用豆包的视频生成工具完成下面这一件事，不要解释过程，不要额外发挥。'
    : '请用豆包的生图工具完成下面这一件事，不要解释过程，不要额外发挥。');

  lines.push('');
  lines.push(`内容要求：${task.prompt || '（未填写，请按比例生成一张通用图片）'}`);

  const ratio = RATIO_TEXT[task.ratio] || task.ratio || '1:1 方形';
  lines.push(`画面比例：${ratio}`);

  if (isVideo) {
    lines.push(`时长：${Number(task.duration) || 5} 秒`);
  } else {
    lines.push(`数量：${Number(task.count) || 1} 张`);
  }

  if (task.quality) {
    lines.push(isVideo
      ? `清晰度：${task.quality}（硬性要求：1080P 指 1920×1080，不要拿 1280×720 充数；如果当前模型或档位只能出 720P，必须在交付时明说，不要含糊带过）`
      : `清晰度：${task.quality}`);
  }
  if (task.model) lines.push(`模型：${task.model}`);

  if (refFiles.length) {
    lines.push('');
    lines.push('参考图（本机文件，请先上传取到 URL，再作为参考图传入；不要凭空描述它们的内容）：');
    for (const file of refFiles) lines.push(`- ${file}`);
  }

  lines.push('');
  lines.push('约束：不要用本机工具改图、补分辨率、换尺寸、重绘或另存副本；只交付生图/生视频工具给你的原图。');
  lines.push('');
  lines.push('交付方式：生成完成后，把每个结果的完整链接单独占一行输出，格式严格为');
  lines.push('RESULT_URL: https://...');
  lines.push('不要用 Markdown 链接，不要加序号，不要额外文字。');
  if (isVideo) {
    lines.push('链接之外再补一行实际参数，格式为');
    lines.push('ACTUAL: 宽x高, 时长秒数（按生成结果的真实参数填，不要照抄我的要求）');
  }

  return lines.join('\n');
}

/** 从 CLI 的流式输出里捞结果链接。短链形如 https://aka.doubaocdn.com/s/xxxx */
function extractUrls(text) {
  const seen = new Set();
  const marked = /RESULT_URL:\s*(https:\/\/[^\s<>"'）)]+)/g;
  let m;
  while ((m = marked.exec(text)) !== null) seen.add(m[1].trim());
  const loose = /https:\/\/aka\.doubaocdn\.com\/s\/[A-Za-z0-9_-]+/g;
  while ((m = loose.exec(text)) !== null) seen.add(m[0]);
  const generic = /https:\/\/(?:aka\.doubaocdn\.com|lf-flow-web-cdn\.doubao\.com)\/[^\s<>"'）)]+/g;
  while ((m = generic.exec(text)) !== null) seen.add(m[0]);
  // 2026-11-23 加：豆包在回复里贴成品是 Markdown 的 [Image](…) / [Video](…)，
  // 域名是 *-flow-imagex-sign.byteimg.com，之前这几种一条都认不出来。
  const md = /\[(?:Image|Video|图片|视频)\]\(\s*(https:\/\/[^\s)]+)\s*\)/g;
  while ((m = md.exec(text)) !== null) seen.add(m[1].trim());
  const imgx = /https:\/\/[A-Za-z0-9.-]*flow-imagex-sign\.byteimg\.com\/[^\s<>"'）)\]]+/g;
  while ((m = imgx.exec(text)) !== null) seen.add(m[0]);
  return [...seen];
}

/**
 * 同一张成品它往往既给直链又给短链，全收会重复落两份。
 * 有直链就用直链（省一次跳转），一张直链都没有才退回用短链。
 */
function pickUrls(urls) {
  const direct = urls.filter((u) => /flow-imagex-sign\.byteimg\.com/.test(u));
  const short = urls.filter((u) => /aka\.doubaocdn\.com\/s\//.test(u));
  const other = urls.filter((u) => !direct.includes(u) && !short.includes(u));
  return direct.length ? [...direct, ...other] : [...short, ...other];
}

/**
 * 把一个会话的历史导出来，取最后一条回复的正文。
 * CLI 的回答不走 stdout（2026-11-23 实测），只能这样捞。
 */
function exportSession(exe, sid, timeoutMs = 90000, tailCount = 2) {
  return new Promise((resolve) => {
    let out = '';
    let done = false;
    const finish = (payload) => {
      if (done) return;
      done = true;
      resolve(payload);
    };
    let child;
    try {
      child = spawn(exe, ['--export', String(sid)], {
        windowsHide: true,
        env: { ...process.env, NO_COLOR: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      return finish({ ok: false, text: '', error: error.message });
    }
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } finish({ ok: false, text: out }); }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', () => { /* 导出时的日志不用 */ });
    child.on('close', () => {
      clearTimeout(timer);
      // 输出前面会混 [cli-chat] 的日志行，只认第一对括号里的那段 JSON
      const a = out.indexOf('[');
      const b = out.lastIndexOf(']');
      const body = (a >= 0 && b > a) ? out.slice(a, b + 1) : out;
      try {
        const rows = JSON.parse(body);
        // 取最后几条：新建会话就一条；老会话取两条也够把成品直链带出来（最后一条常常只剩短链）。
        const count = Math.max(1, Number(tailCount) || 2);
        const tail = Array.isArray(rows) && rows.length ? rows.slice(-count) : [];
        const text = tail.map((r) => String((r && (r.response || r.query)) || '')).filter(Boolean).join('\n\n');
        finish({ ok: Boolean(text.trim()), text });
      } catch {
        finish({ ok: false, text: out });
      }
    });
    child.on('error', (error) => { clearTimeout(timer); finish({ ok: false, text: '', error: error.message }); });
  });
}

/**
 * 导出一个会话，但保留结构化条目（不拼接）。
 * 兜底抓取靠它：页面抓不到时，豆包那一轮的回复一定躺在会话里，按「最后一条」取就行。
 */
function exportRows(exe, sid, timeoutMs = 90000) {
  return new Promise((resolve) => {
    let out = '';
    let done = false;
    const finish = (payload) => {
      if (done) return;
      done = true;
      resolve(payload);
    };
    let child;
    try {
      child = spawn(exe, ['--export', String(sid)], {
        windowsHide: true,
        env: { ...process.env, NO_COLOR: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      return finish({ ok: false, rows: [], error: error.message });
    }
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      finish({ ok: false, rows: [], error: 'timeout' });
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', () => { /* 导出时的日志不用 */ });
    child.on('close', () => {
      clearTimeout(timer);
      const a = out.indexOf('[');
      const b = out.lastIndexOf(']');
      const body = (a >= 0 && b > a) ? out.slice(a, b + 1) : out;
      try {
        const rows = JSON.parse(body);
        finish({ ok: Array.isArray(rows), rows: Array.isArray(rows) ? rows : [] });
      } catch (error) {
        finish({ ok: false, rows: [], error: error.message });
      }
    });
    child.on('error', (error) => { clearTimeout(timer); finish({ ok: false, rows: [], error: error.message }); });
  });
}

/**
 * 跑一次 CLI。返回 { ok, urls, text, stdout, stderr, reason }。
 * 不抛异常——调用方根据 ok 决定后续，避免一个生成失败把整条队列打挂。
 *
 * 2026-11-23 实测修正（这条路之前一直是废的，三处都错了）：
 *   1. `-C` 必须写在 `-p` 前面，写后面直接报「invalid_arguments」；
 *   2. 它的回答根本不走 stdout，而是落进它自己开的那段会话——只能 `--export` 捞；
 *   3. 它跑完不自己退出，得我们收尾（先导出，再掐进程）。
 */
/** 命令行有时不返链接、直接把成品写在工作目录里。翻一遍这次跑完之后新出现的图片/视频。 */
const MEDIA_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.mp4', '.mov', '.webm', '.gif']);
function scanNewFiles(dir, sinceTs) {
  const found = [];
  const walk = (d) => {
    let list = [];
    try { list = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const ent of list) {
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) {
        if (ent.name === 'node_modules' || ent.name === '.git') continue;
        walk(full);
        continue;
      }
      if (!MEDIA_EXT.has(path.extname(ent.name).toLowerCase())) continue;
      try {
        const st = fs.statSync(full);
        if (st.size > 1024 && st.mtimeMs >= sinceTs - 3000) found.push({ path: full, size: st.size, mtime: st.mtimeMs });
      } catch { /* ignore */ }
    }
  };
  walk(dir);
  found.sort((a, b) => a.mtime - b.mtime);
  return found;
}

/** 拼命令行参数；单独拿出来方便自测，顺序按豆包 CLI 的规矩：-C 在前，-p 紧跟提示词。 */
function cliArgs({ workDir, prompt, model = '', effort = '', resumeSessionId = '' }) {
  const args = ['-C', workDir];
  if (resumeSessionId) args.push('--resume', String(resumeSessionId));
  args.push('-p', prompt);
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  args.push(
    '--permission-mode', 'always_allow',
    // 逐行 JSON：能看到它开没开、在调什么工具、什么时候出结果，进度条靠这个走。
    '--output-format', 'stream-json',
  );
  return args;
}

function runCli({
  prompt,
  workDir,
  timeoutMs = 480000,
  model = '',
  effort = '',
  resumeSessionId = '',
  latestOnly = false,
  onLog = () => {},
  onEvent = () => {},
  onStage = () => {},
  env = process.env,
}) {
  const exe = resolveCliExe();
  if (!exe) return Promise.resolve({ ok: false, reason: 'cli_not_found', urls: [], text: '', stdout: '', stderr: '' });

  try { fs.mkdirSync(workDir, { recursive: true }); } catch { /* ignore */ }

  return new Promise((resolve) => {
    let stderr = '';
    let conversationId = resumeSessionId ? String(resumeSessionId) : '';
    let replyText = '';
    const startedAt = Date.now();
    let collecting = false;
    let resolved = false;
    let child = null;
    let timer = null;

    const settle = (payload) => {
      if (resolved) return;
      resolved = true;
      clearTimeout(timer);
      resolve(payload);
    };

    // 收尾：先把这一轮的会话导出来（回答都在这儿），再掐进程。
    const collect = async (reason) => {
      if (collecting) return;
      collecting = true;
      // 它全程的状态事件都走 stderr，落一份盘上，出问题能直接翻。
      try { fs.writeFileSync(path.join(workDir, 'stderr.log'), stderr, 'utf8'); } catch { /* ignore */ }
      let text = '';
      let exportError = '';
      if (conversationId) {
        // 它提交完就退，回答是异步落库的：刚退那会儿经常还导不到，等几秒再试
        for (let i = 0; i < 6; i++) {
          const ex = await exportSession(exe, conversationId, 90000, latestOnly ? 1 : 2);
          if (ex.ok && (ex.text || '').trim()) { text = ex.text; exportError = ''; break; }
          exportError = ex.ok ? '会话里还没内容' : (ex.error || '导出会话失败');
          await new Promise((r) => setTimeout(r, 1500));
        }
      }
      if (!text.trim() && replyText.trim()) text = replyText;
      const urls = pickUrls(extractUrls(text));
      // 它常把成品直接落在工作目录里。链接被 CDN 限流时（514），这是唯一拿得到的成品。
      // 有链接就不用本地文件，免得它自己补分辨率、补白板的那份顶掉原图。
      const files = urls.length ? [] : scanNewFiles(workDir, startedAt);
      try { child && child.kill(); } catch { /* ignore */ }
      const ok = urls.length > 0 || files.length > 0;
      settle({
        ok,
        reason: ok ? 'ok' : (conversationId ? 'no_url' : reason),
        urls,
        files,
        text,
        sessionId: conversationId,
        code: null,
        stdout: '',
        stderr: stderr.slice(-4000),
        exportError,
      });
    };

    timer = setTimeout(() => { collect('timeout'); }, timeoutMs);

    try {
      child = spawn(exe, cliArgs({ workDir, prompt, model, effort, resumeSessionId }), {
        cwd: workDir,
        windowsHide: true,
        env: { ...env, NO_COLOR: '1' },
        // stdin 接到空设备：给它一个能一直等输入的句柄，它就永远不退
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      settle({ ok: false, reason: 'spawn_failed', urls: [], text: '', stdout: '', stderr: '', error: error.message });
      return;
    }

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    // 逐行吃掉 JSON 事件：谁在跑、在调什么工具、出没出结果，都从这儿报出去。
    let lineBuf = '';
    const eatLine = (line) => {
      const raw = line.trim();
      if (!raw || raw[0] !== '{') return;
      let evt = null;
      try { evt = JSON.parse(raw); } catch { return; }
      if (!evt || typeof evt.type !== 'string') return;
      if (evt.type === 'system' && evt.session_id && !conversationId) {
        conversationId = String(evt.session_id);
        onStage('init', '已连上豆包');
        return;
      }
      if (evt.type === 'stream_event') {
        const d = evt.event && evt.event.delta;
        if (d && d.type === 'text_delta' && d.text) replyText += d.text;
        onStage('writing', '豆包在回应');
        return;
      }
      if (evt.type === 'assistant') {
        for (const block of (evt.message && evt.message.content) || []) {
          if (!block || typeof block.type !== 'string') continue;
          if (block.type === 'text' && block.text) replyText += block.text;
          if (block.type === 'tool_use') onStage('tool', String(block.name || ''));
        }
        return;
      }
      if (evt.type === 'result') onStage('result', '已出结果');
    };

    child.stdout.on('data', (chunk) => {
      onLog(chunk);
      lineBuf += chunk;
      if (lineBuf.length > 8 * 1024 * 1024) lineBuf = lineBuf.slice(-2 * 1024 * 1024);
      let nl = lineBuf.indexOf('\n');
      while (nl >= 0) {
        eatLine(lineBuf.slice(0, nl));
        lineBuf = lineBuf.slice(nl + 1);
        nl = lineBuf.indexOf('\n');
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      onEvent(chunk);
      if (stderr.length > 1024 * 1024) stderr = stderr.slice(-512 * 1024);
      if (!conversationId) {
        // 它开一场就报一行：{"type":"session","session_id":"38455964790853122"}
        const cid = stderr.match(/"session_id":"(\d{10,})"/) || stderr.match(/"conversation_id":"(\d{10,})"/);
        if (cid) conversationId = cid[1];
      }
      // 它自己说「这一轮结束了」就收工，别干等到超时
      if (!collecting && /"eventName":"im_stream_closed"/.test(chunk) && /"is_finish":true/.test(chunk)) {
        setTimeout(() => { collect('stream_closed'); }, 1200);   // 给导出留一点落库时间
      }
    });
    child.on('error', (error) => settle({ ok: false, reason: 'child_error', urls: [], text: '', stdout: '', stderr: stderr.slice(-2000), error: error.message }));
    child.on('close', (code) => {
      // 正常是 stream_closed 先收尾；万一它自己退了，这里兜一层
      if (!collecting) collect(code === 0 ? 'exit' : 'exit_nonzero');
    });
  });
}

/** 下载 CLI 返回的短链。豆包 CDN 短链是公开可取的，失败就把错误交给调用方。
 *  2026-11-23 实踩：不给超时，偶尔会一直挂着（任务卡在「取回中」十几分钟），
 *  所以这里 30 秒还拿不到字节就主动断。 */
async function downloadUrl(url, timeoutMs = 30000) {
  const controller = new AbortController();
  const timer = setTimeout(() => { try { controller.abort(); } catch { /* ignore */ } }, timeoutMs);
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      signal: controller.signal,
      headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) HeronBoWorkbench' },
    });
    if (!res.ok) throw new Error(`下载失败 HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    const mime = String(res.headers.get('content-type') || '').split(';')[0].trim();
    return { buffer: buf, mime };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  resolveCliExe,
  buildPrompt,
  extractUrls,
  pickUrls,
  exportSession,
  exportRows,
  cliArgs,
  runCli,
  downloadUrl,
  RATIO_TEXT,
};
