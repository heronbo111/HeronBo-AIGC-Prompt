#!/usr/bin/env node
/**
 * 豆包工作（DoubaoWork 桌面端）CDP 桥 —— 让工作台能"叫豆包干活"
 *
 * 为什么是 CDP 而不是 CLI（2026-09-23 实测）：
 *   豆包 / 豆包工作都**没有命令行**（只有 Electron 桌面端：`E:\DoubaoWork\app\DoubaoWork.exe`，
 *   Chrome/147）。但它是 Chromium，**带 `--remote-debugging-port` 起就能被 CDP 接管**——
 *   本机实测 `--remote-debugging-port=9333` 起得来（`/json/version` 正常返回 protocol 1.3）。
 *   同一套路本机早有用例：gpt-image-bridge 用 CDP 驱动 Edge 操作 ChatGPT 网页。
 *
 * 干活链路：
 *   ① 连上 `doubaowork://doubaowork-chat/chat` 这个页面
 *   ② 找到输入框（自动发现 textarea / contenteditable，取"可见 + 靠下 + 最大"那个）
 *   ③ `Input.insertText` 灌入 prompt → 回车（不行再点发送按钮），用"界面上多出一条我说的话"确认发出
 *   ④ **结果从界面读**（⚠️ 2026-09-23 实测更正）：这一版豆包工作**不往
 *      `trajectory.jsonl` 写 assistant 行**（只写用户那条），所以答复只能从聊天区 DOM 取——
 *      `[data-testid="receive_message"]` 的最后一条，出现"消耗 N 点"或连续数秒不再变长＝写完了。
 *      轨迹文件仍读，但只当辅助（有些版本/模式下它会写工具调用）。
 *
 * ⚠️ 前提与边界：
 *   · 豆包工作**必须用调试端口启动**才能被接管；已经在跑（没有端口）时，本脚本会**自动安排**
 *     带端口重启那一套（2026-10-09 改：以前只报错让用户自己弄，结果兜底又另起一套实例、
 *     桌面上两个豆包）。`--no-launch` 时不动它，只报"连不上"。
 *     只有显式 `restart --yes` 才是"现在就关"；自动路径走的也是同一条 WMI 守场员。
 *   · 这套是"代操作企业客户端"，发消息＝真在用它干活；工作台侧应把它当一次正式调用对待。
 *
 * 用法：
 *   node doubao_cdp.mjs status                         # 客户端在不在、CDP 通不通、会话目录在哪
 *   node doubao_cdp.mjs probe                          # 列 CDP 目标 + 输入框候选（一次调参用）
 *   node doubao_cdp.mjs launch                         # 带调试端口起客户端（已在跑则报错）
 *   node doubao_cdp.mjs ask --prompt-file p.txt        # 干活：发这条 prompt，把答复打到 stdout
 *   node doubao_cdp.mjs ask --prompt "你好" --idle 8 --timeout 600
 *   node doubao_cdp.mjs restart --yes                  # 温和关掉再用调试端口起（会打断他当前会话）
 *
 * 选项：
 *   --exe <path>       DoubaoWork.exe（默认自动找 E:\ / F:\ / Program Files）
 *   --port <n>         CDP 端口（默认 9333；环境变量 HERONBO_DOUBAO_PORT）
 *   --sessions <dir>   会话根目录（默认按 LOCALAPPDATA 推；环境变量 HERONBO_DOUBAO_SESSIONS）
 *   --idle <sec>       静默多少秒算"答完了"（默认 8）
 *   --timeout <sec>    总超时（默认 600，与工作台默认一致）
 *   --no-launch        没连上也不许自己起客户端、也不许重启它
 *
 * 退出码：0 成功 ｜ 2 参数/环境不对 ｜ 3 没能拿到调试端口（已自动安排重启但没等到）｜ 4 超时 ｜ 5 输入框没找到
 */
import { spawn as _spawn, execSync as _execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

// ── 黑窗修复（v0.5.5，2026-10-07）────────────────────────────────────────────
// score-tool.exe 是 GUI 子系统进程（无控制台），它经 node 调任何控制台程序时
// Windows 必然新建控制台窗口＝用户看到的「频繁弹黑窗」。本文件 7 处
// execSync/spawn（reg query / powershell / tasklist / taskkill / ping / spawn 豆包）
// 原先都没设 windowsHide（Node 默认 false），且 doubaoRunning()、注册表探测这类
// 调用会被反复触发——这正是「频繁」的来源。这里做统一封装：默认强制
// windowsHide:true（调用方可显式覆盖），新增调用点天然安全，不必逐个记得补。
const HIDE = { windowsHide: true };
const execSync = (cmd, opt = {}) => _execSync(cmd, { ...HIDE, ...opt });
const spawn = (exe, args, opt = {}) => _spawn(exe, args, { ...HIDE, ...opt });

// ⚠️ 本文件是 **ESM**（.mjs），模块作用域里**没有 __dirname**。2026-09-30 新机搭桥卡死就是这个：
// 豆包工作装在固定候选表之外的位置时，`EXE` 解析会落到 cfgDoubaoworkExe()，它一碰 __dirname
// 就抛 `ReferenceError: __dirname is not defined in ES module scope`——**整个模块崩掉**，
// 连 status / 搭桥验证都跑不起来（本机没暴露：E:\DoubaoWork\app\ 命中固定候选，短路了）。
// ESM 里取本文件所在目录用 fileURLToPath(import.meta.url)。
const HERE = path.dirname(fileURLToPath(import.meta.url));

const argv = process.argv.slice(2);
const action = argv[0] && !argv[0].startsWith('--') ? argv[0] : 'status';
const opt = (n, d = null) => {
  const i = argv.indexOf('--' + n);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d;
};
const has = (n) => argv.includes('--' + n);
const log = (...a) => console.error(...a);          // 进度一律走 stderr（工作台把 `· ` 行当动作流）
const step = (...a) => log('· ' + a.map((x) => String(x)).join(' '));

const PORT_ENV = opt('port', process.env.HERONBO_DOUBAO_PORT || '');
let PORT = Number(PORT_ENV || 9333);            // 可能在 ensureAttached 里被改成别的空闲口
const PORT_RANGE = 12;                           // 往后再试这么多个口（别的机器上 9333 可能被占）
const STATE_FILE = process.env.HERONBO_CDP_STATE || path.join(os.tmpdir(), 'heronbo_canvas_cdp.json');
// 2026-11-15 加：node 起的子进程 PATH 不一定带 System32（HOME 实测 powershell 直接报
// "not recognized as an internal or external command"）。拿不到 powershell，就会让
// 「抓运行实例 / 抓数据目录 / 重启守场员」三条路全部静默失败——一律改用绝对路径。
const PS_EXE = (() => {
  const cands = [
    path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  ];
  for (const p of cands) { try { if (fs.existsSync(p)) return '"' + p + '"'; } catch { /* ignore */ } }
  return 'powershell';
})();
const IDLE = Number(opt('idle', 8));
const TIMEOUT = Number(opt('timeout', 600));
const NO_LAUNCH = has('no-launch');
const PROMPT_FILE = opt('prompt-file');
const PROMPT = opt('prompt');
// 视频生成（action=video）相关参数
const VSTAGE = opt('stage', 'prepare');
const VIMAGE = opt('image');
const VIMAGES = (() => {   // --image 可重复：除首帧外的参考图（如广告牌牌面）也一并带给豆包（2026-10-07）
  const out = [];
  for (let i = 0; i < argv.length - 1; i++) {
    if (argv[i] === '--image' && argv[i + 1] && !argv[i + 1].startsWith('--')) out.push(argv[i + 1]);
  }
  return out.length ? out : (VIMAGE ? [VIMAGE] : []);
})();
const VVISIBLE = has('visible');   // 非豆包通道：跳转豆包工作界面（可见新窗口），由用户在界面手动确认
const VAUDIO = opt('audio');
const VVIDEO = opt('video');
const VMODEL = opt('model');
const VRATIO = opt('ratio');
const VDURATION = opt('duration');
const VMATCHB64 = opt('match-b64');
const VMATCH = VMATCHB64 ? Buffer.from(VMATCHB64, 'base64').toString('utf8') : opt('match');          // collect 用：按提示词片段定位是哪个会话
const VQUALITY = opt('quality');            // 1K / 2K / 4K：写进生成指令，让豆包按这个清晰度出
const VCOUNT = Number(opt('count')) || 1;   // 图片一次要几张
const VSID = opt('sid');
const VOUT = opt('out');
const VKIND = opt('kind', 'image');       // media 动作：image | video
const VSESSION = String(opt('session') || '').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 64);

// 固定候选表**只作最后的兜底**（2026-10-06 降级）：它只覆盖 E:\ / F:\ / Program Files 这些
// 老位置，新机装在 D:\DoubaoWork 这类自由位置全落空 → 搭桥死环。真找法按 EXE 的解析顺序：
//   --exe / 环境变量 > 本机配置 local.json > **运行中进程的路径** > 注册表 > 全盘扫描 > 本表
const EXE_CANDIDATES = [
  'E:\\DoubaoWork\\app\\DoubaoWork.exe',
  'F:\\DoubaoWork\\app\\DoubaoWork.exe',
  path.join(process.env['ProgramFiles'] || 'C:\\Program Files', 'DoubaoWork', 'app', 'DoubaoWork.exe'),
  path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'DoubaoWork', 'app', 'DoubaoWork.exe'),
  path.join(os.homedir(), 'AppData', 'Local', 'DoubaoWork', 'app', 'DoubaoWork.exe'),
  path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'DoubaoWork', 'DoubaoWork.exe'),
  path.join(os.homedir(), 'AppData', 'Roaming', 'DoubaoWork', 'app', 'DoubaoWork.exe'),
];

// 本机配置：agent_bridge.local.json 的 "doubaowork" 字段（exe 完整路径）。
// 2026-09-30 加：新机豆包工作装在自由位置时固定候选全会落空 → 死环（启动器找不到它，
// 豆包又不能重启自己）。豆包自己知道装在哪，让它把路径写进 local.json 即可破环。
// 2026-10-06 升级：**解析顺序改为配置优先于固定候选**（agent 写的路径最准，别让
// 过时的候选表把它压住），并且桥自己找到 exe 后会自动写回这里（自愈，下次秒查）。
const CFG_FILES = (() => {
  const la = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return [
    path.join(HERE, 'agent_bridge.local.json'),
    path.join(HERE, 'dist', 'agent_bridge.local.json'),   // 打包后 exe 旁（cfg_dir 的真身）
    path.join(la, 'HeronBoScoreTool', 'agent_bridge.local.json'),
  ];
})();

function cfgDoubaoworkExe() {
  for (const p of CFG_FILES) {
    try {
      const j = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (j && typeof j.doubaowork === 'string' && j.doubaowork.trim()) return j.doubaowork.trim();
    } catch {}
  }
  return null;
}

function cfgWriteDoubaowork(exePath) {
  // 写到**已经存在**的那个配置文件里（保留 agent 选择等其它字段）；都不存在时按
  // dist 目录在不在挑一处——exe 旁优先（工作台更新换位不会动它旁边的配置）。
  let target = CFG_FILES.find((p) => { try { return fs.existsSync(p); } catch { return false; } });
  if (!target) {
    const distDir = path.join(HERE, 'dist');
    target = (fs.existsSync(distDir))
      ? path.join(distDir, 'agent_bridge.local.json')
      : CFG_FILES[CFG_FILES.length - 1];
  }
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    let j = {};
    try { j = JSON.parse(fs.readFileSync(target, 'utf8')) || {}; } catch {}
    j.doubaowork = exePath;
    fs.writeFileSync(target, JSON.stringify(j, null, 2), 'utf8');
    return target;
  } catch { return null; }
}

// 注册表兜底：官方卸载键的 DisplayIcon 通常就是 exe 完整路径（安装位置自由时的防线之一）
function findExeViaRegistry() {
  const keys = [
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  ];
  for (const k of keys) {
    let out = '';
    try {
      out = execSync(`reg query "${k}" /s /v DisplayIcon`,
                     { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch { continue; }
    for (const line of String(out).split(/\r?\n/)) {
      const m = line.match(/REG_SZ\s+"?(.+DoubaoWork\.exe)/i);
      if (!m) continue;
      const p = m[1].trim().replace(/,0\s*$/, '').replace(/^"|"$/g, '');
      try { if (fs.existsSync(p)) return p; } catch {}
    }
  }
  return null;
}

// 2026-10-06 加：**问正在跑的进程**——豆包开着的时候这是最诚实的一手
//（绿色版没注册表键、装在自由盘固定候选也不认，但进程的 Path 一定是真的）。
function findExeViaProcess() {
  try {
    const out = execSync(
      PS_EXE + ' -NoProfile -Command "(Get-Process DoubaoWork -ErrorAction SilentlyContinue | Select-Object -First 1).Path"',
      { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'] });
    const p = String(out).trim();
    return (p && /\.exe$/i.test(p)) ? p : null;
  } catch { return null; }
}

// 2026-10-06 加：**扫盘**（对齐 v0.5.1 找工作台的做法）：每个固定盘先试根目录两形态，
// 再下探一层目录找 DoubaoWork\app\DoubaoWork.exe——覆盖 D:\DoubaoWork、D:\xxx\DoubaoWork
// 这类自由安装；再深的交给注册表/配置/进程路径，不做全盘递归（太慢）。
function findExeViaDiskScan() {
  let drives = [];
  try {
    const out = execSync(
      PS_EXE + ' -NoProfile -Command "Get-PSDrive -PSProvider FileSystem | ForEach-Object { $_.Root }"',
      { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'] });
    for (const line of String(out).split(/\r?\n/)) {
      const d = line.trim();
      if (/^[A-Za-z]:\\$/.test(d)) drives.push(d);
    }
  } catch {}
  if (!drives.length) drives = ['C:\\', 'D:\\', 'E:\\', 'F:\\'];
  const tails = ['DoubaoWork\\app\\DoubaoWork.exe', 'DoubaoWork\\DoubaoWork.exe'];
  const hit = (p) => { try { return fs.existsSync(p) ? p : null; } catch { return null; } };
  for (const root of drives) {
    for (const t of tails) { const p = hit(path.join(root, t)); if (p) return p; }
    let level1 = [];
    try {
      level1 = fs.readdirSync(root, { withFileTypes: true })
        .filter((d) => d.isDirectory()).map((d) => d.name);
    } catch {}
    for (const dir of level1) {
      for (const t of tails) { const p = hit(path.join(root, dir, t)); if (p) return p; }
    }
  }
  return null;
}

// 2026-11-15 加：**拉起时沿用运行实例的数据目录**。豆包的数据目录决定登录态、历史会话和
// 项目目录；不带 --user-data-dir 会起出另一个默认目录（%LOCALAPPDATA%\DoubaoWork\User Data），
// 用户看到的就是「豆包变未登录、历史全没了」。HOME 的实例用的是
// D:\doubaowork-bundle\data\user-data，跟默认目录不是一个，必须原样抄过来。
function findUserDataDir() {
  try {
    const out = execSync(
      PS_EXE + " -NoProfile -Command \"Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'DoubaoWork.exe' -and $_.CommandLine -match '--user-data-dir' } | Select-Object -First 1 -ExpandProperty CommandLine\"",
      { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'] });
    const m = String(out).match(/--user-data-dir=(?:"([^"]+)"|(\S+))/);
    const p = (m && (m[1] || m[2]) || '').trim();
    return p || null;
  } catch { return null; }
}

let EXE_FROM = '';
const EXE = (function resolveExe() {
  const chain = [
    ['--exe 参数', () => opt('exe')],
    ['环境变量 HERONBO_DOUBAO_EXE', () => process.env.HERONBO_DOUBAO_EXE],
    ['本机配置 agent_bridge.local.json', () => cfgDoubaoworkExe()],
    ['正在运行的豆包进程', findExeViaProcess],
    ['注册表卸载键', findExeViaRegistry],
    ['本机扫盘', findExeViaDiskScan],
    ['固定候选路径', () => EXE_CANDIDATES.find((p) => { try { return fs.existsSync(p); } catch { return false; } })],
  ];
  for (const [label, fn] of chain) {
    try {
      const p = fn();
      if (p && fs.existsSync(p)) { EXE_FROM = label; return p; }
    } catch {}
  }
  EXE_FROM = '没找到';
  return null;
})();

// 自愈：靠"进程路径/注册表/扫盘"这些**慢手**找到的路径，顺手写回 local.json，
// 下次启动直接命中配置，不再每次付一遍探测开销（也免去 agent 手工写配置那一步）。
if (EXE && ['正在运行的豆包进程', '注册表卸载键', '本机扫盘'].includes(EXE_FROM)) {
  const wrote = cfgWriteDoubaowork(EXE);
  if (wrote) log('· 已把豆包路径写进 ' + wrote + '（下次直接用，不再重新找）');
}

const SESS_REL = ['.doubaowork', 'agent_mode', 'workspace', '.sessions'];

function sessionsRoot() {
  const env = opt('sessions') || process.env.HERONBO_DOUBAO_SESSIONS;
  if (env) return env;
  const la = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const ud = path.join(la, 'DoubaoWork', 'User Data');
  const cands = [];
  // **每个 profile 目录都试一遍**（换机/企业版/多开时它不一定叫 Default）
  try {
    for (const d of fs.readdirSync(ud)) cands.push(path.join(ud, d, ...SESS_REL));
  } catch {}
  cands.push(path.join(ud, 'Default', ...SESS_REL));
  const live = cands.filter((c) => { try { return fs.existsSync(c); } catch { return false; } });
  // ⚠️ 不能"取第一个存在的"：目录按字母序 Default 在前，但**真正在用的往往是 Profile 2**
  // （2026-09-23 实测：Default 里躺着 9 月 2 日的旧会话，新会话全在 Profile 2 → 取答复永远取空）。
  // 判定标准＝哪个 profile 的轨迹文件最新。
  let best = '', bestMs = -1;
  for (const c of live) {
    const t = newestTrajectoryIn(c);
    if (t && t.mtimeMs > bestMs) { bestMs = t.mtimeMs; best = c; }
  }
  return best || live[0] || cands[cands.length - 1];
}
/** 给定会话 id，找出哪个 profile 下真有它（用于"当前这段对话"精确定位） */
function sessionDirFor(sid) {
  if (!sid) return null;
  const la = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const ud = path.join(la, 'DoubaoWork', 'User Data');
  const cands = [];
  try { for (const d of fs.readdirSync(ud)) cands.push(path.join(ud, d, ...SESS_REL, String(sid))); } catch {}
  for (const c of cands) { try { if (fs.existsSync(c)) return c; } catch {} }
  return null;
}
let SESSIONS = sessionsRoot();

// ---------- 基础工具 ----------
function getJson(p) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: PORT, path: p, timeout: 4000 }, (res) => {
      let b = '';
      res.on('data', (c) => { b += c; });
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch { resolve(null); } });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}
const cdpReady = async () => !!(await getJson('/json/version'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function doubaoRunning() {
  try {
    const out = execSync('tasklist /FI "IMAGENAME eq DoubaoWork.exe" /FO CSV /NH',
                         { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return /DoubaoWork\.exe/i.test(out);
  } catch { return false; }
}

/** 极简 CDP 客户端：直接连"页面"那条 WebSocket（不做 session 路由，够用且少一层错）。 */
class Cdp {
  constructor(wsUrl) { this.wsUrl = wsUrl; this.id = 0; this.waiting = new Map(); this.ws = null; }
  connect() {
    return new Promise((resolve, reject) => {
      const WS = globalThis.WebSocket;
      if (typeof WS === 'undefined') {
        reject(new Error('这个 node 没有全局 WebSocket（要 Node ≥21；或装 ws 模块）'));
        return;
      }
      const ws = new WS(this.wsUrl);
      const t = setTimeout(() => { try { ws.close(); } catch {} ; reject(new Error('连 CDP 超时')); }, 8000);
      ws.onopen = () => { clearTimeout(t); this.ws = ws; resolve(); };
      ws.onerror = (e) => { clearTimeout(t); reject(new Error('CDP 连接失败：' + (e && e.message ? e.message : 'error'))); };
      ws.onmessage = (ev) => {
        let m; try { m = JSON.parse(ev.data); } catch { return; }
        if (m.id && this.waiting.has(m.id)) {
          const { res, rej } = this.waiting.get(m.id);
          this.waiting.delete(m.id);
          m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result);
          return;
        }
        // 2026-11-11：事件回调（Network.responseReceived 等）——以前只认 id，事件全丢
        if (m.method && this.listeners && this.listeners.has(m.method)) {
          for (const fn of this.listeners.get(m.method)) { try { fn(m.params); } catch {} }
        }
      };
    });
  }
  on(method, fn) {
    if (!this.listeners) this.listeners = new Map();
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }

  send(method, params = {}, timeoutMs = 15000) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.waiting.delete(id); reject(new Error(method + ' 超时')); }, timeoutMs);
      this.waiting.set(id, {
        res: (r) => { clearTimeout(t); resolve(r); },
        rej: (e) => { clearTimeout(t); reject(e); },
      });
      try { this.ws.send(JSON.stringify({ id, method, params })); }
      catch (e) { clearTimeout(t); reject(e); }
    });
  }
  async evalJs(expr, timeoutMs = 15000) {
    const r = await this.send('Runtime.evaluate',
      { expression: expr, returnByValue: true, awaitPromise: true }, timeoutMs);
    if (r && r.exceptionDetails) {
      const edd = r.exceptionDetails;
      const descr = (edd.exception && edd.exception.description) || edd.text || JSON.stringify(edd);
      throw new Error('页面脚本报错：' + String(descr).slice(0, 700) + ' || @line' + edd.lineNumber + ' col' + edd.columnNumber);
    }
    return r && r.result ? r.result.value : undefined;
  }
  close() { try { this.ws && this.ws.close(); } catch {} }
}

// ---------- 输入框自动发现 ----------
const FIND_COMPOSER = `(() => {
  const vis = (el) => { const r = el.getBoundingClientRect();
    return r.width > 60 && r.height > 16 && r.bottom > 0 && r.top < innerHeight; };
  const all = [...document.querySelectorAll('textarea, [contenteditable]:not([contenteditable="false"]), [role="textbox"]')];
  const cands = all.filter(vis).map((el) => {
    const r = el.getBoundingClientRect();
    return { tag: el.tagName.toLowerCase(), cls: String(el.className).slice(0, 80),
             ph: el.getAttribute('placeholder') || '', x: Math.round(r.x), y: Math.round(r.y),
             w: Math.round(r.width), h: Math.round(r.height), area: Math.round(r.width * r.height) };
  }).sort((a, b) => (b.y + b.h) - (a.y + a.h) || b.area - a.area);
  return cands.slice(0, 6);
})()`;
const FOCUS_COMPOSER = `(() => {
  const vis = (el) => { const r = el.getBoundingClientRect();
    return r.width > 60 && r.height > 16 && r.bottom > 0 && r.top < innerHeight; };
  const all = [...document.querySelectorAll('textarea, [contenteditable]:not([contenteditable="false"]), [role="textbox"]')].filter(vis);
  if (!all.length) return null;
  all.sort((a, b) => { const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
    return (rb.y + rb.height) - (ra.y + ra.height) || (rb.width * rb.height) - (ra.width * ra.height); });
  const el = all[0]; el.focus();
  return { tag: el.tagName.toLowerCase(), cls: String(el.className).slice(0, 80),
           len: (el.value !== undefined ? el.value : el.innerText || '').length };
})()`;
const COMPOSER_TEXT = `(() => {
  const vis = (el) => { const r = el.getBoundingClientRect();
    return r.width > 60 && r.height > 16 && r.bottom > 0 && r.top < innerHeight; };
  const all = [...document.querySelectorAll('textarea, [contenteditable]:not([contenteditable="false"]), [role="textbox"]')].filter(vis);
  if (!all.length) return '';
  all.sort((a, b) => { const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
    return (rb.y + rb.height) - (ra.y + ra.height); });
  const el = all[0];
  return String(el.value !== undefined ? el.value : el.innerText || '');
})()`;
// 2026-09-28 新版豆包工作发送按钮：[data-testid="chat_input_send_button"]（右下角圆形 ↑，
// 无文字标签）。优先点它；找不到再退回"发送/send"文字匹配。返回 {ok,how}。
const CLICK_SEND = `(() => {
  const r = (el) => el.getBoundingClientRect();
  const usable = (b) => { const bb = r(b); return !b.disabled && bb.width >= 20 && bb.height >= 20; };
  const t = document.querySelector('[data-testid="chat_input_send_button"]');
  if (t && usable(t)) { t.click(); return { ok: true, how: 'testid' }; }
  const bs = [...document.querySelectorAll('button, [role="button"], div')].filter((b) => {
    const x = (b.getAttribute('aria-label') || b.getAttribute('title') || b.innerText || '');
    const c = String(b.className || '');
    return /发送|submit|send/i.test(x + ' ' + c) && usable(b);
  });
  if (!bs.length) return { ok: false };
  bs[bs.length - 1].click();
  return { ok: true, how: 'text' };
})()`;

// 填字：直接走 tiptap EditorView（view.dispatch），让 ProseMirror state 正确更新——
// 只往 DOM 塞文字（insertText/innerText）时 state 不更新，发送按钮不会出现、也发不出去。
// 用法：FILL_VIA_EDITOR + '(' + JSON.stringify(text) + ')'
const FILL_VIA_EDITOR = `(text => {
  const r = (el) => el.getBoundingClientRect();
  const vis = (el) => { const b = r(el); return b.width > 60 && b.height > 16 && b.bottom > 0 && b.top < innerHeight; };
  const eds = [...document.querySelectorAll('textarea,[contenteditable]:not([contenteditable="false"]),[role="textbox"]')].filter(vis);
  eds.sort((a, b) => r(b).bottom - r(a).bottom);
  const ed = eds[0]; if (!ed) return { ok: false, why: 'no editor' };
  const E = ed.editor;
  if (!E || !E.view) return { ok: false, why: 'no tiptap editor' };
  const view = E.view;
  const raw = String(text).replace(/\\r\\n/g, '\\n');
  for (let k = 0; k < 3; k++) {
    try { view.focus();
      if (E.chain && E.commands && E.commands.insertContent) {
        // 官方 API、传纯字符串让 tiptap 自己建节点（手动构造 doc/HTML 会在 React 渲染期报错）
        E.chain().focus().clearContent({ emit: false }).insertContent(raw).run();
      } else {
        // 兜底：手动 dispatch（换行退化为空格，保证能发出）
        const schema = view.state.schema, flat = raw.replace(/\\n/g, ' ');
        view.dispatch(view.state.tr.replaceWith(0, view.state.doc.content.size,
          schema.nodes.doc.create(null, schema.nodes.paragraph.create(null, schema.text(flat))).content));
      }
      const len = view.state.doc.textContent.length;
      if (len > 0) return { ok: true, len };
    } catch (e) { if (k === 2) return { ok: false, why: String((e && e.message) || e).slice(0, 90) }; }
  }
  return { ok: false, why: 'empty after fill' };
})`;

/** 聊天区快照：消息条数 + 最后一条问答 + "它写完了没"。
 *  ⚠️ 这一版豆包工作**不往 trajectory.jsonl 写 assistant 行**（只写用户那条），
 *  所以答复只能从界面读——2026-09-23 实测确认（界面上有"好。"，文件里没有）。 */
const MSG_STATE = `(() => {
  const rows = (sel) => [...document.querySelectorAll(sel)];
  const txt = (el) => {
    const c = el.querySelector('[data-testid="message_text_content"]') || el;
    return String(c.innerText || '').trim();
  };
  const sends = rows('[data-testid="send_message"]');
  const recvs = rows('[data-testid="receive_message"]');
  const lastRecvEl = recvs.length ? recvs[recvs.length - 1] : null;
  const bar = lastRecvEl ? String(lastRecvEl.innerText || '') : '';
  // 运行中最可靠信号：输入区“中断”按钮(chat_input_local_break_button)在思考/工具调用/输出全程都在，
  // 任务真正结束才消失。文字正则在“工具调用间隙、无思考提示”时会漏，故以该按钮为准。
  const running = !!document.querySelector('[data-testid="chat_input_local_break_button"]');
  return {
    sends: sends.length,
    recvs: recvs.length,
    lastSend: sends.length ? txt(sends[sends.length - 1]) : '',
    lastRecv: lastRecvEl ? txt(lastRecvEl) : '',
    fullRecv: bar,
    done: /消耗\\s*[\\d.]+\\s*点/.test(bar),
    running,
    busy: running || /停止生成|生成中|正在生成|思考中|正在思考|请稍候|高峰期|优先通道|排队|正在准备|加载中/.test(bar),
  };
})()`;
const PAGE_SID = `(() => { const m = location.href.match(/chat\\/(\\d+)/); return m ? m[1] : ''; })()`;

// 定位左侧"新工作任务"应点击的坐标（文字SPAN→closest语义按钮→否则整行祖先）
const FIND_NEW_TARGET = `(() => {
  const r = (el) => el.getBoundingClientRect();
  let span = null;
  [...document.querySelectorAll('*')].forEach((e) => {
    if ((e.innerText || '').trim() === '新工作任务' && r(e).width > 30 && !span) span = e;
  });
  if (!span) return null;
  let el = span.closest('button,a,[role="button"]');
  if (!el) { let p = span;
    for (let i = 0; i < 4; i++) { p = p.parentElement; if (!p) break;
      if (r(p).width > 120 && r(p).height >= 30 && r(p).height < 70) { el = p; break; } } }
  el = el || span;
  const b = r(el);
  return { cx: Math.round(b.x + b.width / 2), cy: Math.round(b.y + b.height / 2),
           w: Math.round(b.width), h: Math.round(b.height) };
})()`;

// 当前是否"空白新会话"：URL 无 sid 且输入框无文字
const IS_FRESH = `(() => {
  const r = (el) => el.getBoundingClientRect();
  const vis = (el) => { const b = r(el); return b.width > 60 && b.height > 16; };
  const sidM = location.href.match(/chat\\/(\\d+)/);
  const eds = [...document.querySelectorAll('textarea,[contenteditable]:not([contenteditable="false"]),[role="textbox"]')].filter(vis);
  eds.sort((a, b) => r(b).bottom - r(a).bottom);
  const ed = eds[0];
  const t = ed ? String(ed.value !== undefined ? ed.value : ed.innerText || '') : '';
  return { sid: sidM ? sidM[1] : '', text: t, fresh: !sidM && !t.trim() };
})()`;

// 后台静默新建空白会话：页面内 JS 点击「新工作任务」并轮询进入空白页（不抢焦、不依赖真实鼠标）
const NEW_CHAT_JS = `(async () => {
  const r = (el) => el.getBoundingClientRect();
  const isFresh = () => {
    const sidM = location.href.match(/chat\\/(\\d+)/);
    const ed = document.querySelector('[data-testid="chat_input_input"]');
    const t = ed ? String(ed.innerText || '') : '';
    return !sidM && !t.trim();
  };
  if (isFresh()) return { ok: true, already: true };
  let span = null;
  [...document.querySelectorAll('*')].forEach((e) => {
    if ((e.innerText || '').trim() === '新工作任务' && r(e).width > 30 && !span) span = e;
  });
  if (!span) return { ok: false, why: 'no entry' };
  let el = span.closest('button,a,[role="button"]');
  if (!el) { let p = span;
    for (let i = 0; i < 4; i++) { p = p.parentElement; if (!p) break;
      if (r(p).width > 120 && r(p).height >= 30 && r(p).height < 70) { el = p; break; } } }
  el = el || span;
  el.click();
  for (let i = 0; i < 24; i++) {
    await new Promise((rr) => setTimeout(rr, 300));
    if (isFresh()) return { ok: true, i };
  }
  const b = r(el);
  return { ok: false, why: 'not fresh after js click', cx: Math.round(b.x + b.width / 2), cy: Math.round(b.y + b.height / 2) };
})()`;

// 后台静默发送：页面内轮询等发送按钮启用再 JS 点击（不抢焦）；testid 优先，文字兜底
const CLICK_SEND_WAIT = `(async () => {
  const r = (el) => el.getBoundingClientRect();
  for (let i = 0; i < 24; i++) {
    const t = document.querySelector('[data-testid="chat_input_send_button"]');
    if (t && !t.disabled && r(t).width >= 20) { t.click(); return { ok: true, how: 'testid', i }; }
    await new Promise((rr) => setTimeout(rr, 250));
  }
  const usable = (b) => { const bb = r(b); return !b.disabled && bb.width >= 20 && bb.height >= 20; };
  const bs = [...document.querySelectorAll('button,[role="button"],div')].filter((b) => {
    const x = b.getAttribute('aria-label') || b.getAttribute('title') || b.innerText || '';
    return /发送|submit|send/i.test(x + ' ' + String(b.className || '')) && usable(b);
  });
  if (bs.length) { bs[bs.length - 1].click(); return { ok: true, how: 'text' }; }
  return { ok: false };
})()`;

// ── 2026-10-21（用户同事真机反馈）：**填不进去也照样点发送 = 把输入框里的残留内容发出去**。
// 现场：新版豆包输入框上 tiptap 写入失败、insertText 也进不去，老代码仍点「发送」→
// 对话里反复出现「同一段主提示词」，而真正的视频指令一次都没进对话（prepare 干等超时）。
// 三条对策：①填之前先清空；②填完**读回校验**（必须含本次内容的独特片段），不通过绝不发；
// ③发送后校验（sends 增加 / 输入框清空 / 忙碌出现），仍没发出就立刻报错。
const CLEAR_EDITOR = `(() => {
  const vis = (el) => { const r = el.getBoundingClientRect();
    return r.width > 60 && r.height > 16 && r.bottom > 0 && r.top < innerHeight; };
  const all = [...document.querySelectorAll('textarea, [contenteditable]:not([contenteditable="false"]), [role="textbox"]')].filter(vis);
  if (!all.length) return { ok: false, why: 'no editor' };
  all.sort((a, b) => { const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
    return (rb.y + rb.height) - (ra.y + ra.height); });
  const el = all[0];
  try {
    const E = el.editor;
    if (E && E.commands && E.commands.clearContent) { E.chain().focus().clearContent({ emit: false }).run(); }
    if (el.value !== undefined) { el.value = ''; } else { el.innerText = ''; }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return { ok: true, left: String(el.value !== undefined ? el.value : el.innerText || '').length };
  } catch (e) { return { ok: false, why: String((e && e.message) || e).slice(0, 80) }; }
})()`;

// 只读诊断快照：关键 testid 的数量、输入框文本、可见按钮（新界面改版时一眼看出是哪个选择器变了）
const DIAG_UI = `(() => {
  const ids = {};
  for (const k of ['send_message', 'receive_message', 'message_text_content',
                   'chat_input_send_button', 'chat_input_local_break_button']) {
    ids[k] = document.querySelectorAll('[data-testid="' + k + '"]').length;
  }
  const vis = (el) => { const r = el.getBoundingClientRect();
    return r.width > 60 && r.height > 16 && r.bottom > 0 && r.top < innerHeight; };
  const eds = [...document.querySelectorAll('textarea, [contenteditable]:not([contenteditable="false"]), [role="textbox"]')].filter(vis);
  const ed = eds[0] || null;
  const btns = [...document.querySelectorAll('button, [role="button"]')]
    .filter((b) => { const r = b.getBoundingClientRect(); return r.width > 10 && r.height > 10; })
    .slice(0, 40)
    .map((b) => ({ t: String(b.innerText || b.getAttribute('aria-label') || b.title || '').trim().slice(0, 24),
                   tid: b.getAttribute('data-testid') || '' }));
  const sb = document.querySelector('[data-testid="chat_input_send_button"]');
  const sbr = sb ? sb.getBoundingClientRect() : null;
  return { url: location.href, title: document.title, testids: ids,
           sendBtn: sb ? { disabled: !!sb.disabled, w: Math.round(sbr.width), h: Math.round(sbr.height) } : null,
           editor: ed ? { text: String(ed.value !== undefined ? ed.value : ed.innerText || '').slice(0, 400) } : null,
           buttons: btns };
})()`;

/** 失败现场落盘：ui.json（选择器/输入框文本/按钮清单）+ page.png（截图）。
 *  存 %TEMP%\heronbo_diag\<tag>-<时间>\，调用方把路径写进错误信息——用户截图之外还有原始数据。 */
async function dumpDiag(c, tag) {
  const dir = path.join(os.tmpdir(), 'heronbo_diag',
    tag + '-' + new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19));
  try {
    fs.mkdirSync(dir, { recursive: true });
    try { const ui = await c.evalJs(DIAG_UI); if (ui) fs.writeFileSync(path.join(dir, 'ui.json'), JSON.stringify(ui, null, 2), 'utf8'); } catch {}
    try {
      const shot = await c.send('Page.captureScreenshot', { format: 'png' }, 20000);
      if (shot && shot.data) fs.writeFileSync(path.join(dir, 'page.png'), Buffer.from(shot.data, 'base64'));
    } catch {}
    return dir;
  } catch { return ''; }
}

async function pickChatTarget() {
  const list = await getJson('/json/list');
  if (!Array.isArray(list)) return null;
  const pages = list.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  const chat = pages.find((t) => /doubaowork-chat|doubaowork-launcher\/chat/i.test(t.url || ''))
            || pages.find((t) => String(t.title || '').includes('豆包工作'))
            || pages[0];
  return chat || null;
}

// 所有"聊天页"target（含空白 chat 与带 sid 的会话；可能不止一个窗口）
async function listChatTargets() {
  const list = await getJson('/json/list');
  if (!Array.isArray(list)) return [];
  return list.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl
    && /(doubaowork-chat\/chat|doubaowork-launcher\/chat|\/chat($|\/))/i.test(t.url || ''));
}
// 连接一个 target 并返回 cdp（已 Runtime.enable）
async function attachTarget(t) {
  const c = new Cdp(t.webSocketDebuggerUrl);
  await c.connect();
  await c.send('Runtime.enable');
  return c;
}
const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
/** 气泡里的文本是不是本次这段 prompt（界面会折叠长文/规范化空白，不能只比前 10 字死等）。
 *  2026-10-09 加：原判据「lastSend.includes(marker.slice(0,10))」在长 prompt 被折叠成
 *  「前 N 字…」时永不命中，于是「豆包明明答完了，工作台报没能发出去」。逐级放宽。 */
function samePosted(marker, lastSend) {
  const m = norm(marker), s = norm(lastSend);
  if (!m || !s) return false;
  for (const n of [12, 8, 6]) if (s.includes(m.slice(0, n))) return true;
  const head = m.slice(0, 8), tail = m.slice(-8);
  if (head && tail && s.includes(head) && s.includes(tail)) return true;   // 中间被省略号折叠
  return false;
}
/** 发送后定位"真正承载本次消息"的 target：扫描所有聊天页，lastSend 含 prompt 指纹即命中。
 *  无论新会话是同窗口路由还是另开窗口都能锁定。返回 {cdp(保持连接,调用方关),sid,state}；找不到 null。
 *  2026-10-09 放宽：长 prompt 被界面折叠时前缀不一定对得上，故「lastSend 换了」或「已经有回复」也算命中。 */
async function locateSentTarget(marker, waitMs = 22000) {
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    const targets = await listChatTargets();
    for (const t of targets) {
      let c;
      try { c = await attachTarget(t); } catch { continue; }
      let state = null, sid = '';
      try {
        state = await c.evalJs(MSG_STATE);
        sid = String(await c.evalJs(PAGE_SID) || '');
      } catch { c.close(); continue; }
      if (state && samePosted(marker, state.lastSend)) return { cdp: c, sid, state: state || {} };
      c.close();
    }
    await sleep(700);
  }
  return null;
}
/** 在**后台标签页**打开空白会话（独立 target/webContents，不弹窗、不抢焦点）：与其他会话隔离，
 *  别的会话提前回消息也不会把它导航/顶掉。返回已连接的 cdp（含 .targetId）。
 *  Electron 默认会节流/挂起后台页面（点击发送零请求），这里用「焦点模拟 + 强制 active」对抗，
 *  另由 launchApp 的抗节流启动开关双保险。 */
async function createIsolatedChat(opts = {}) {
  const asWindow = !!(opts && opts.asWindow);
  const silent = !!(opts && opts.silent);
  const ver = await getJson('/json/version');
  if (!ver || !ver.webSocketDebuggerUrl) throw new Error('拿不到 browser 级 CDP 连接');
  const b = new Cdp(ver.webSocketDebuggerUrl);
  await b.connect();
  let newId = '';
  try {
    newId = asWindow
      ? (await b.send('Target.createTarget',
          { url: 'doubaowork://doubaowork-chat/chat', newWindow: true }, 15000)).targetId
      : await createBackgroundTab(b, 'doubaowork://doubaowork-chat/chat');
  } finally { b.close(); }
  if (!newId) throw new Error('Target.createTarget 没返回 targetId');
  let t = null;
  for (let i = 0; i < 30; i++) {
    await sleep(400);
    const list = await getJson('/json/list');
    t = (list || []).find((x) => (x.targetId || x.id) === newId && x.webSocketDebuggerUrl);
    if (t) break;
  }
  if (!t) throw new Error('新建的会话页没出现在 target 列表');
  const cdp = new Cdp(t.webSocketDebuggerUrl);
  await cdp.connect();
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable').catch(() => {});
  // 无论窗口/标签：模拟焦点 + 强制 active，后台/最小化下不被节流、tiptap 可聚焦、DOM click 可发送
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  await cdp.send('Page.setWebLifecycleState', { state: 'active' }).catch(() => {});
  if (asWindow && !silent) {
    // 非静默：置前获得真实焦点
    await cdp.send('Page.bringToFront').catch(() => {});
  }
  if (asWindow && silent) {
    // 静默：不置前。**不再挪到屏外**（2026-11-15 改）：离屏窗口 Windows 判不可见 → 页面被冻结
    // （HOME 实测输入框 45 秒渲染不出来、消息发不出去），用户从任务栏也点不回来。
    // 最小化不碰（2026-09-29 实测最小化会冻结）；最大化、全屏、普通窗口也一律不动 windowState
    // （设 normal 会把最大化/全屏打回普通窗口），只有窗口真处于异常形态时才归位。
    for (let i = 0; i < 8; i++) {
      try {
        const w = await cdp.send('Browser.getWindowForTarget', { targetId: newId });
        const ws = w && w.bounds && w.bounds.windowState;
        if (!ws || ws === 'minimized' || ws === 'normal' || ws === 'maximized' || ws === 'fullscreen') break;
        await cdp.send('Browser.setWindowBounds',
          { windowId: w.windowId, bounds: { windowState: 'normal' } });
        break;
      } catch { await sleep(250); }
    }
  }
  // 等输入框**真正渲染**：FOCUS_COMPOSER 非空。不能用 IS_FRESH——无编辑器时它会误报 fresh。
  // ⚠️ 2026-11-14 HOME 真机：开了 18 个豆包进程的机器上，新建的后台标签要 20 秒以上才把
  // tiptap 渲染出来（原来只等 12 秒，直接判「豆包没有可用的窗口」，看着像程序坏了）。
  // 改成最多等 45 秒，中途（第 10/20/30 次）各 bringToFront 一次帮它从 occluded 里醒过来。
  let ready = false;
  for (let i = 0; i < 90; i++) {
    const c = await cdp.evalJs(FOCUS_COMPOSER).catch(() => null);
    if (c) { ready = true; break; }
    if (i === 10 || i === 20 || i === 30) await cdp.send('Page.bringToFront').catch(() => {});
    await sleep(500);
  }
  if (!ready) throw new Error('后台会话输入框没渲染出来（已等 45 秒，这台机器上豆包开页太慢）');
  // 再充分等待，让网络/IPC/鉴权等初始化全部完成（否则点击发送会被吞、按钮卡 disabled）。
  await sleep(2500);
  cdp.targetId = newId;
  return cdp;
}
/** 关闭指定会话窗口（Target.closeTarget） */
async function closeTarget(targetId) {
  if (!targetId) return;
  const ver = await getJson('/json/version');
  if (!ver || !ver.webSocketDebuggerUrl) return;
  const b = new Cdp(ver.webSocketDebuggerUrl);
  await b.connect();
  try { await b.send('Target.closeTarget', { targetId }, 8000); } catch {}
  finally { b.close(); }
}

// ========== 视频生成（普通对话，三档可选；prepare / confirm / cancel） ==========
// 上传附件：直接对隐藏 input[type=file] 用 DOM.setFileInputFiles（绕过系统文件选择框）
async function uploadAttachments(cdp, files) {
  await cdp.send('DOM.enable').catch(() => {});
  for (const f of files.map((x) => path.resolve(x))) {
    let nodeId = 0;
    try {
      const s = await cdp.send('DOM.performSearch', { query: 'input[type="file"]' }, 10000);
      if (s && s.resultCount > 0) {
        const r = await cdp.send('DOM.getSearchResults',
          { searchId: s.searchId, fromIndex: 0, toIndex: 1 });
        nodeId = r.nodeIds[0];
      }
    } catch {}
    if (!nodeId) throw new Error('没找到文件上传 input[type=file]');
    await cdp.send('DOM.setFileInputFiles', { files: [f], nodeId }, 20000);
    step('已选择上传：' + path.basename(f));
    await sleep(2800);                          // 等上传完成 / 缩略图出现
  }
}
// 从台词里挑出"必须注音"的词：阿拉伯数字、字母数字混写、常见缩写。
// 为什么自动挑而不是写死：2026-09-30 用户打回——台词"28 考研"被读成"二十八考研"，
// 原因是我们只把"四六级/580"写死在指令里，**新台词的易错词根本没进去**。
// rules 第 15/258 条本来就要求"易错词逐个注音"，这里把它接成默认动作（rules 72）。
// 注意：这四个正则只配 .test() 用，**不能带 /g**——/g 的 lastIndex 会在多次
// pronFor() 调用间残留，第二次起 test() 从上次的匹配点之后找 → 时灵时不灵
// （2026-09-30 复审 ZCode 提交 fa09b2d 时抓出来的静默 bug）。
const PRON_HINTS = [
  [/\d+\s*考研/, '「28 考研」这类"数字+考研"必须按**逐位读法**念：28 读 èr-shí-bā（2028 的 28），不是"二十八"'],
  [/\d+\s*级/, '「四六级」读 sì-liù-jí，绝不读成"四立级/四留级"'],
  [/\d{2,}/, '多位数按**逐位**读（如 580 读 wǔ-bā-líng），不读"五百八十"'],
  [/[A-Za-z]{2,}/, '英文缩写/字母按**字母拼读**（如 CET-4 读 C-E-T-four），不臆造中文谐音'],
];
/** 从提示词正文里抠出「台词改成：」那一句（工作台与 skill 的输出口径一致） */
function extractSpokenLine(prompt) {
  const m = String(prompt || '').match(/台词改成[：:]\s*([^\n]+)/);
  return m ? m[1].trim() : '';
}
/** 台词里有数字/缩写就返回注音要求，没有就返回 ''（不给豆包塞无关读音指令） */
function pronFor(prompt) {
  const line = extractSpokenLine(prompt);
  if (!line) return '';
  const hits = [];
  for (const [re, note] of PRON_HINTS) {
    if (re.test(line) && !hits.includes(note)) hits.push(note);
  }
  return hits.join('；');
}

// 构造视频请求（路径2：图生接口无音频位 → 给本地路径；时长在模型单次上限内就走单段，超上限才分段；prepare 只回计划、不生成）
function buildVideoRequest(o) {
  const L = [];
  // 单段阈值 = 模型单次上限（2026-10-10 用户裁定：8s 的活被强切 3 段是错的——上限内一律
  // 单段一次生成（音频驱动，口型天然同步）；分段只留给超上限的，例如 25s 用 2.0 Fast 上限 15s
  // → 分段，25s 用 2.5 上限 30s → 单段，35s 超所有上限 → 分段）。
  // 与 wb_video.py 的 MODEL_LIMIT 表（"Seedance 2.5":(5,30) / "2.0":(4,15)）保持同口径。
  const m = String(o.model || '');
  const capSec = /2\.5/.test(m) ? 30 : 15;      // seedance 2.5 = 30s，其它（2.0 fast 等）按 15s
  const shortJob = Number(o.duration) <= capSec;
  const imgs = (o.images && o.images.length ? o.images : (o.image ? [o.image] : []));
  const formName = o.video ? '视频参考' : (imgs.length ? '图生' : '文生');
  const lockSrc = o.video
    ? '先读取参考视频，锁定人物外观、服装、场景与镜头，并参考其口型、动作与眼神节奏'
    : (imgs.length ? '先读取首帧图锁定人物外观' : '');
  const segStart = o.video ? '参考视频对应片段（抽其首帧并参考运动/口型）'
    : (imgs.length ? '首帧图' : '提示词');
  // 2026-10-12 修（实测：豆包把生成请求当成了"出提示词任务"）：豆包工作的 agent 模式加载着本 skill，
  // 而 skill 的生成平台只记即梦/小云雀（不含豆包）且写明"只产出提示词、不代提交"——于是它回了一份
  // "本机未装即梦 CLI，要代提交需先征得你同意"的方案（用户 10-12 弹窗实测）。每条指令开头先用一段
  // 「任务性质声明」覆盖技能规则，并点名禁用即梦/CLI/外部平台转交。
  L.push('【任务性质声明 · 优先于你已加载的任何技能或规则】');
  L.push('- 这是一次**直接生成成片**的执行任务，不是"写提示词/出方案"的任务：提示词正文已经写好并在下面给出，'
    + '你不需要写提示词，也不需要查阅或引用任何技能文档。');
  L.push('- 成片由**你自己内置的图片 / 视频 / 声音能力**完成——你就是这次任务的执行器；'
    + '不确定该用哪个功能，就用你平时生成图片/视频、做配音的那套内置能力。');
  L.push('- 你加载的技能里下列规则**一律不适用**（本条覆盖）：只产出提示词文字、不代提交生成、'
    + '应改用即梦/小云雀等外部平台或它们的命令行工具（如 dreamina）、按技能里的平台限额表换平台。'
    + '不要安装或调用任何外部平台的命令行工具，也不要把任务转交给它们。');
  L.push('- 计划与交付里不要出现"即梦""CLI""转交外部平台"这类内容。');
  L.push('');
  L.push('我要做一条【' + formName + '·口播带货】视频。素材你直接读本地文件即可，我不需要在对话里上传附件。'
    + (shortJob
      ? '总时长 ' + o.duration + ' 秒，在 ' + o.model + ' 单次生成上限内——**整条一次生成**（画面、口播、口型同步一条出，不要拆成画面/配音两步，更不要分段）。'
      : '总时长 ' + o.duration + ' 秒，超出 ' + o.model + ' 单次生成上限——请按“分段生成、最后合成一条成片”的流水线执行。'));
  L.push('');
  L.push('【本地素材（请直接用绝对路径读取）】');
  if (o.video) L.push('- 参考视频（人物形象/动作/口型节奏/场景的示范，静音；务必识别为“视频参考”，不要当成文生）：' + o.video);
  if (imgs.length) L.push('- 首帧/形象参考图：' + imgs[0]);
  imgs.slice(1).forEach((p2, i) => {   // 其余参考图：每张都给路径并点名要读（2026-10-07：之前只传首帧，图片2 牌面进不了请求）
    const b2 = path.basename(p2).replace(/\.[a-z0-9]+$/i, '');
    const m2 = b2.match(/^图片\d+_(?:[^_]+)_(.+)$/) || b2.match(/^图片\d+_(.+)$/);
    const role = m2 ? m2[1].replace(/_/g, '·') : '';
    L.push('- 参考图' + (i + 2) + (role ? '（' + role + '）' : '') + '：' + p2
      + ' —— 也务必读取；画面涉及它的内容时严格以它为准');
  });
  if (o.audio) L.push('- 音色参考（只克隆声线与说话状态，不要念它原本内容）：' + o.audio);
  L.push('');
  L.push('【独立执行参数（以此为准）】');
  L.push('- 生成模型：' + o.model);
  L.push('- 画面比例：' + o.ratio);
  L.push('- 成片总时长：约 ' + o.duration + ' 秒（带货快口播；'
    + (shortJob ? '一次性生成，不切分' : '分段画面与配音都对齐到该总时长') + '）');
  L.push('- 形式：' + (o.video
      ? '视频参考：以参考视频锁定人物外观与口型/动作节奏，按新台词生成画面（不是文生）'
      : (imgs.length ? '图生，一次生成整条画面' : '文生，一次生成整条画面')));
  L.push('');
  L.push('【确认后请按此执行】');
  if (shortJob) {
    L.push('1. ' + lockSrc + '；**整条一次性生成**（' + o.duration + ' 秒在单次上限内，不要分段、不要把画面与配音拆成两步）：以'
      + segStart + '为起点，画面、口播、口型同步一条出；保证人物、服装、场景、光线一致，并满足提示词中的动作、眼神与口型要求。');
    L.push('2. 生成完直接交付那条成片。');
  } else {
    L.push('1. ' + lockSrc + '；按台词语气拐点把画面分成 2-3 段（每段 4-8 秒、贴合口播、含余量且合计不超过总时长；具体切点、每段秒数与对应台词分句请在确认清单里给出时间轴）。逐段生成画面：第1段以' + segStart + '为起点，后续每段以上一段末尾姿态/画面衔接，保证人物、服装、场景、光线一致，并满足提示词中该段对应的动作、眼神与口型要求。');
    L.push('2. 用音色参考 + 台词全文生成与画面等长的配音（可按同一切点分段生成再拼接），带货快口播语速，读音准确'
      + (o.pron ? ('（本条台词的读音要求：' + o.pron + '）') : '') + '。');
    L.push('3. 把配音与画面逐段对齐口型和节奏，合成【一条】' + o.ratio + '、约 ' + o.duration + ' 秒的成片'
      + '：段间承接自然、无跳切/黑帧，响度统一；无字幕、水印、Logo，无 BGM。');
    L.push('4. 交付口径：**不要输出自检/质检报告**（分辨率、帧率、LUFS 响度、口型逐项核对那类都省掉），'
      + '也不要把中间分段画面单独发我；全部合成完只发最终成片'
      + '。上传/转码等服务偶发异常自己重试一次即可，不要停下来写解释。');
  }
  L.push('');
  L.push('【现在停在计划阶段，不要生成、不消耗额度】请只回一份“执行计划确认清单”：'
    + (shortJob ? '单段任务，清单写一行即可（输入、规格、预计消耗）。' : ''));
  if (!shortJob) {
    L.push('- 分段时间轴：每段起止秒、对应台词分句、画面动作要点；');
    L.push('- 每段输入（参考视频/首帧/上一帧）与配音方式；合成方式与最终规格（模型/比例/总时长）；');
  }
  L.push('- 预计消耗（按企业套餐点数口径估算，不用“积分”）：合计多少点、重试余量建议。');
  L.push('等我明确回复“确认”后再开始执行。');
  L.push('');
  L.push('【回话纪律（重要，直接影响成片质量）】');
  L.push('- 清单里**只写这份任务真正要执行的内容**：'
    + (shortJob ? '输入、规格、预计消耗。' : '时间轴、分段输入、配音方式、合成方式、最终规格、预计消耗。'));
  L.push('- **不要复述本指令里的约束与说明文字**（例如“不要分段”“一次性生成”“无字幕水印”“以你给的…为准”、'
    + '“不要走即梦 / 不装 CLI”这类）——它们是执行要求，不是要交付的内容，写进清单只是噪音。'
    + '本次台词用不到的要求，直接不提。');
  L.push('- 不要输出质检/自检结论，也不要解释你怎么理解任务。');
  L.push('');
  L.push('——以下是可移植的视频提示词正文（已含画幅与“按台词估算时长”的依据，请原样遵循，不要删改其中的时长/画幅依据）——');
  L.push('（这份正文是最终下发给视频模型的指令：不要改动、不要加注释、不要在前后附加任何说明文字。）');
  L.push(o.prompt);
  return L.join('\n');
}
// 按 sid 找已存在的会话 target 并连接（后台、抗节流）
async function attachSessionBySid(sid, waitMs = 15000, opts = {}) {
  const dl = Date.now() + waitMs;
  while (Date.now() < dl) {
    const list = await getJson('/json/list');
    const t = (list || []).find((x) => x.type === 'page'
      && (x.url || '').includes('/chat/' + sid) && x.webSocketDebuggerUrl);
    if (t) {
      const c = new Cdp(t.webSocketDebuggerUrl);
      await c.connect();
      await c.send('Runtime.enable');
      await c.send('Page.enable').catch(() => {});
      if (!(opts && opts.silent)) await c.send('Page.bringToFront').catch(() => {});
      await c.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
      await c.send('Page.setWebLifecycleState', { state: 'active' }).catch(() => {});
      c.targetId = t.targetId || t.id;
      return c;
    }
    await sleep(700);
  }
  return null;
}
// 按 targetId 复用已存在的视频会话（静默、不置前；找不到返回 null）
async function attachSessionByTarget(targetId) {
  if (!targetId) return null;
  const list = await getJson('/json/list');
  const t = (list || []).find((x) => (x.targetId || x.id) === targetId && x.webSocketDebuggerUrl);
  if (!t) return null;
  const cdp = new Cdp(t.webSocketDebuggerUrl);
  await cdp.connect();
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable').catch(() => {});
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  await cdp.send('Page.setWebLifecycleState', { state: 'active' }).catch(() => {});
  cdp.targetId = t.targetId || t.id;
  return cdp;
}

/* ---------- 「窗口没了」兜底（2026-10-08 修 `-32000 no browser is open`） ----------
 *  症状：工作台报「豆包桥返回码 1」，细节是
 *    {"code":-32000,"message":"Failed to open new tab - no browser is open"}
 *  条件（实测）：豆包**进程活着**（tasklist 有 15 个 DoubaoWork.exe，但 MainWindowHandle 全为 0）、
 *  CDP 端口也通（/json/version 正常），**但没有一个浏览器窗口**——用户把最后一个窗口关掉后，
 *  Electron 仍留着后台进程。此时任何 `Target.createTarget{newWindow:false}` 都会被 Chromium 拒，
 *  因为后台标签必须挂到一个已存在的窗口上。所以 `doubaoRunning()`/`cdpReady()` 全绿也照样炸。
 *  判据用 `Browser.getWindowForTarget` 是否成功——实测它与 background 标签的可用性完全同步：
 *  有关闭所有带窗页面 → 逐 target 探测全 FAIL，同时 background 标签报 -32000（一字不差复现）；
 *  用 newWindow:true 立一个窗口 → 探测立刻成功，background 标签立刻恢复 OK。 */
async function windowedPages(b) {
  const list = await getJson('/json/list');
  const out = [];
  for (const x of (list || [])) {
    if (x.type !== 'page' || !x.webSocketDebuggerUrl) continue;
    const tid = x.targetId || x.id;
    try {
      const w = await b.send('Browser.getWindowForTarget', { targetId: tid }, 5000);
      if (w && w.windowId !== undefined) out.push({ targetId: tid, windowId: w.windowId, url: x.url || '' });
    } catch { /* 这个 page 不在窗口里，继续试下一个 */ }
  }
  return out;
}
/** 保证"有一个窗口能挂标签"。已有窗口直接复用（绝不重复开窗——实测反复恢复会堆窗）；
 *  一个都没有时才用 newWindow:true 立一个（`url` 直接用调用方想要的地址，这样那个页面本身
 *  就是我们要的会话，不必再开第二个标签），并等它真正可挂标签。 */
async function ensureBrowserWindow(b, opts = {}) {
  const want = opts.url || 'doubaowork://doubaowork-chat/chat';
  const hit = await windowedPages(b);
  if (hit.length) {
    // 优先复用我们上一次恢复出来的窗口（没有标记就取第一个）
    const mine = opts.preferTargetId ? hit.find((x) => x.targetId === opts.preferTargetId) : null;
    return { ok: true, created: false, windowId: (mine || hit[0]).windowId, targetId: (mine || hit[0]).targetId };
  }
  step('豆包窗口被关掉了（进程还在、调试端口也通，只是没有窗口能放标签）——我重新开一个');
  let newId = '';
  try {
    const r = await b.send('Target.createTarget', { url: want, newWindow: true }, 20000);
    newId = r.targetId;
  } catch (e) {
    return { ok: false, why: '开豆包窗口失败：' + ((e && e.message) || e) };
  }
  for (let i = 0; i < 40; i++) {
    await sleep(400);
    const w = await windowedPages(b);
    if (w.length) {
      const mine = w.find((x) => x.targetId === newId);
      const win = mine || w[0];
      // 2026-11-09：窗口一出现就挪到屏外，别等 16 秒轮询完才收——
      // 那段时间用户在任务栏能看到新窗闪一下。
      await parkWindowOffscreen(b, win.windowId);
      return { ok: true, created: true, windowId: win.windowId,
               targetId: win.targetId, openedTargetId: newId, openedUrl: want };
    }
  }
  return { ok: false, why: '开出来的豆包窗口没出现（newWindow:true 返回了 ' + newId + '，但读不到窗口）' };
}
/** 保证窗口留在屏幕上可见、不最小化，但**绝不改变最大化/全屏形态、绝不挪屏外**。
 *  只纠异常窗口态：normal / maximized / fullscreen / minimized 都原样保留。
 *  （设 windowState:'normal' 会把最大化或 F11 全屏的窗口直接取消成全屏以外的普通小窗。） */
async function parkWindowOffscreen(b, windowId) {
  if (windowId === undefined) return;
  for (let i = 0; i < 8; i++) {
    try {
      const r = await b.send('Browser.getWindowBounds', { windowId });
      const ws = r && r.bounds && r.bounds.windowState;
      if (!ws || ws === 'normal' || ws === 'maximized' || ws === 'fullscreen' || ws === 'minimized') return;
      await b.send('Browser.setWindowBounds',
        { windowId, bounds: { windowState: 'normal' } });
      return;
    } catch { await sleep(250); }
  }
}
/** 把 background 标签从 -32000 里救回来：先补窗口，再重试一次。
 *  补窗口时直接把目标 url 作为**新窗口的首页**——这样那个页面本身就是我们要的会话，
 *  不用再往新窗口里塞第二个标签（少一次导航、也少一个标签页）。 */
async function createBackgroundTab(b, url) {
  const mkTab = () => b.send('Target.createTarget', { url, newWindow: false, background: true }, 15000);
  try {
    const r = await mkTab();
    if (r && r.targetId) return r.targetId;
  } catch (e) {
    const msg = (e && e.message) || '';
    if (!/no browser is open|-32000/.test(msg)) throw e;
    step('后台标签被拒（' + msg.slice(0, 80) + '）——补一个窗口后重试');
  }
  const w = await ensureBrowserWindow(b, { url });
  if (!w.ok) throw new Error(w.why);
  await parkWindowOffscreen(b, w.windowId);
  if (w.created && w.openedTargetId && w.openedUrl === url) return w.openedTargetId;   // 新窗口首页就是它
  const r = await mkTab();
  if (!r || !r.targetId) throw new Error('补窗口后重试仍拿不到 targetId');
  return r.targetId;
}

// 按 sid **重开**一段历史对话——固定会话的关键拼图（2026-10-02 实测）：
// App 重启 / 会话窗口被关后，target 必然失效；doubaowork:// 协议支持带 /chat/<sid> 直接定位，
// Target.createTarget(background 标签) 就能把**同一段对话**原样拉回来，不再新建、侧栏不再堆积。
// ⚠️ 2026-10-10 真机实证：deep link 标签关不掉（Target.closeTarget / Page.close / window.close()
// 三种关法全部无效、豆包 Electron 层防关闭）——所以**绝不能无脑重开**：先查已有同 sid 标签，
// 活着直接 attach，一扇都没有才 createBackgroundTab。否则每次 restart 都会堆一个关不掉的重复标签。
async function openSessionBySid(sid) {
  if (!sid) return null;
  // 已有同 sid 标签在 → 直接复用（不重开、不堆积）
  const alive = await attachSessionBySid(sid, 1500, { silent: true }).catch(() => null);
  if (alive) return alive;
  const ver = await getJson('/json/version');
  if (!ver || !ver.webSocketDebuggerUrl) return null;
  const b = new Cdp(ver.webSocketDebuggerUrl);
  let newId = '';
  try {
    await b.connect();
    newId = await createBackgroundTab(b, 'doubaowork://doubaowork-chat/chat/' + sid);
  } catch { return null; } finally { try { b.close(); } catch {} }
  if (!newId) return null;
  for (let i = 0; i < 30; i++) {
    await sleep(400);
    const c = await attachSessionByTarget(newId).catch(() => null);
    if (c) return c;
  }
  return null;
}

// 同 sid 标签去重（2026-10-10 用户裁定做）：历史重开/会话回收各留一份标签，豆包左侧
// 列表里同一对话堆好几个。真机实证 doubaowork:// deep link 标签**关不掉**（Target.closeTarget /
// Page.close / window.close() 三种关法全部无效），所以这里只对**非 deep link** 的重复标签
// （普通 http(s) 或无 sid 深链的 chat 页）尝试关闭；关不掉的随缘，堆积的根治在
// openSessionBySid 先查已有再重开（从源头不产生重复）。
async function dedupeSidTabs(c, sid) {
  if (!c || !/^\d+$/.test(String(sid || ''))) return;
  try {
    const list = await getJson('/json/list');
    const twins = (list || []).filter((t) => t.type === 'page' && t.webSocketDebuggerUrl
      && String(t.targetId || t.id) !== String(c.targetId)
      && new RegExp('/chat/' + sid + '($|\\?)').test(t.url || ''));
    if (!twins.length) return;
    const ver = await getJson('/json/version');
    let closed = 0;
    for (const t of twins) {
      // 只尝试关「非 doubaowork://」的重复页——deep link 页原生层持有，关不掉，跳过免得刷日志
      if (/^doubaowork:\/\//i.test(t.url || '')) continue;
      try {
        const b = new Cdp(t.webSocketDebuggerUrl);
        await b.connect();
        await b.send('Page.close').catch(() => {});
        try { b.close(); } catch {}
        closed++;
      } catch {}
    }
    if (closed) step('同一会话的重复标签页已清理（' + closed + ' 个）');
  } catch { /* 去重失败不影响主流程 */ }
}

/* 统一获取固定会话（kind: 'ask' 出提示词 / 'video' 视频）。
   五级回退，目标都是**回到同一段对话**而不是开新的：
   ① state 里锁定的 target 还活着 → 直接用（最快）
   ② 会话正以标签页开着 → 按 sid 找回
   ③ 都不在 → **按 sid 重开历史会话**（后台标签，不弹窗）——跨重启的连续性靠这一级
   ④ 回收同类旧会话（没记过 sid 时的兜底；找到顺手把 sid 也记下）
   ⑤ 实在没有才新建隐藏离屏窗（sid 要等第一句话发出去才有，由调用方回填 state） */
/** 复用**Already 渲染好的空白会话页**（2026-11-14 HOME 真机加的兜底）。
 *  现场：豆包里已经开着几个「新会话」空白页（输入框早就渲染好了），可自动化仍去
 *  Target.createTarget 新建后台标签 —— 慢机器上要 20 秒以上才渲染，超时后就报
 *  「豆包没有可用的窗口，新建会话失败」，用户读起来像豆包被搞坏了。
 *  先挑现成空白页（url 精确 `doubaowork://doubaowork-chat/chat`、无 sid）逐个试聚焦，
 *  能聚焦就用；都不行才走新建。只聚焦，不发送，空白页当场就能用。 */
async function reuseBlankChat() {
  const list = await getJson('/json/list');
  const blanks = (list || []).filter((x) => x.type === 'page' && x.webSocketDebuggerUrl
    && /^doubaowork:\/\/doubaowork-chat\/chat(?:[?#]|$)/.test(x.url || ''));
  for (const t of blanks.reverse()) {          // 列表顺序≈创建顺序，越靠后越"干净"
    const c = await attachSessionByTarget(t.targetId || t.id).catch(() => null);
    if (!c) continue;
    const foc = await c.evalJs(FOCUS_COMPOSER).catch(() => null);
    if (foc) { step('复用现成的空白会话页（不新建）'); return c; }
    try { c.close(); } catch { /* 关不掉就放着 */ }
  }
  return null;
}

async function acquireSession(kind, opts = {}) {
  const prefix = opts.session || VSESSION || '';
  // 同一个画布固定同一段会话：Agent 和生图/生视频共用 sessionSid。
  const keyT = prefix ? prefix + ':sessionTarget' : (kind === 'video' ? 'videoTarget' : 'askTarget');
  const keyS = prefix ? prefix + ':sessionSid' : (kind === 'video' ? 'videoSid' : 'askSid');
  const st0 = stateRead();
  let skipRecycle = false;
  // 2026-11-15 修串台（用户实测：左侧看不到新会话、任务跑到用户自己正聊的那个对话里，一轮冤枉十几分钟）。
  // 病根：第①级复用 state 里锁定的 askTarget/askSid，但这两个值来历从没校验过——历史上锁成了
  // 用户的主对话（实测 askSid = 用户当前会话 id），于是工作台把 1388 字的识别任务直接塞进用户聊天窗口，
  // 用户在那边问"是不是卡住了"，工作台的答复抓到的却是用户自己的回复，两边互相排队。
  // 会话归属事后无法分辨，所以只认**工作台自己建的**：没打过 askOwned 标记的一律不认，重新开一段。
  if (!prefix && kind === 'ask' && !st0.askOwned && (st0[keyT] || st0[keyS])) {
    step('锁定的会话来历不明（可能是用户自己的对话），改开一段工作台专用的');
    delete st0[keyT];
    delete st0[keyS];
    skipRecycle = true;          // 也别去"按标题回收"别人的对话，直接新建一段干净会话
    const clean = stateRead();
    clean.askTarget = '';
    clean.askSid = '';
    stateWrite(clean);
  }
  if (st0[keyT]) {
    const c = await attachSessionByTarget(st0[keyT]).catch(() => null);
    if (c) { dedupeSidTabs(c, st0[keyS]); return c; }
  }
  if (st0[keyS]) {
    const c = await attachSessionBySid(st0[keyS], 4000, { silent: true }).catch(() => null);
    if (c) { stateWrite(Object.assign(stateRead(), { [keyT]: c.targetId })); dedupeSidTabs(c, st0[keyS]); return c; }
  }
  if (st0[keyS]) {
    const c = await openSessionBySid(st0[keyS]).catch(() => null);
    if (c) { stateWrite(Object.assign(stateRead(), { [keyT]: c.targetId })); dedupeSidTabs(c, st0[keyS]); return c; }
  }
  // 指定了画布会话（--session）时，首次必须新建一段干净会话；
  // 不能按标题回收别人的对话，否则两个画布会串台。
  if (!prefix && !skipRecycle) {
    const list = await getJson('/json/list');
    const RE_KW = kind === 'video'
      ? /视频参考|执行计划|口播|视频/
      : /提示词|口播|视频|参考|prompt/i;
    // 只回收自动化产生的正式 chat 会话：排除主对话（标题「开发与调试」）、排除空白/非 chat 页
    const cands = (list || []).filter((x) => x.type === 'page' && x.webSocketDebuggerUrl
      && /doubaowork-chat\/chat\/\d+/.test(x.url || '')
      && !/开发与调试/.test(x.title || '')
      && RE_KW.test(x.title || ''));
    if (cands.length) {
      const t = cands[cands.length - 1];     // 列表顺序≈创建顺序，取最近一个
      const tid = t.targetId || t.id;
      const c = await attachSessionByTarget(tid).catch(() => null);
      if (c) {
        const m = String(t.url || '').match(/chat\/(\d+)/);
        const patch = { [keyT]: tid };
        if (m) patch[keyS] = m[1];           // 顺手把 sid 也记住，下次重启就能按 sid 重开
        stateWrite(Object.assign(stateRead(), patch));
        return c;
      }
    }
  }
  // ④b 现成空白页兜底：新建后台标签在慢机器上要等 20 秒以上，已有空白页则是现成的。
  // ⚠️ 2026-11-14 HOME 实测：这台机器上的"空白页"是新任务欢迎页，在里面点发送会被吞
  // （按钮闪一下 disabled 又恢复、消息一条没进对话、输入框文字还留着）。默认不走复用，
  // 需要排障时设 HB_CDP_REUSE_BLANK=1 再打开。
  if (!prefix && process.env.HB_CDP_REUSE_BLANK === '1') {
    const blank = await reuseBlankChat().catch(() => null);
    if (blank) { stateWrite(Object.assign(stateRead(), { [keyT]: blank.targetId })); return blank; }
  }
  // ⑤ 实在没有才新建。⚠️ 2026-10-08 用户裁定（"生视频和出提示词必须在同一台电脑"）：
  // 一律开**主窗里的后台标签页**（newWindow:false），不再开独立 OS 窗——独立窗会让
  // 豆包变成多窗多会话，原工作台窗口的 CDP 连接偶发被挤崩、用户也找不到窗。
  // visible=true（非豆包通道跳转手动确认）时才允许可见窗。
  let c;
  try {
    c = await createIsolatedChat({
      asWindow: !!opts.visible,
      silent: !opts.visible,
    });
  } catch (e) {
    // 别把 Chromium 的英文原文（-32000 no browser is open）丢给用户——那读起来像"程序崩了"，
    // 其实只是豆包窗口被关了。补窗口的兜底已在 createBackgroundTab 里做过，走到这里说明真开不出来。
    const m = (e && e.message) || String(e);
    throw new Error('豆包没有可用的窗口，新建会话失败（已尝试重新开窗）。'
      + '可以手动点开一次豆包工作，然后重试。原始报错：' + m.slice(0, 200));
  }
  stateWrite(Object.assign(stateRead(), { [keyT]: c.targetId }));
  return c;
}

// 最后一条回复里的视频状态
const VIDEO_STATE = `(() => {
  const recvs = [...document.querySelectorAll('[data-testid="receive_message"]')];
  const last = recvs[recvs.length - 1];
  const running = !!document.querySelector('[data-testid="chat_input_local_break_button"]');
  if (!last) return { has: false, running };
  const v = last.querySelector('video');
  const text = (last.querySelector('[data-testid="message_text_content"]') || last).innerText.trim();
  if (v) return { has: true, src: v.currentSrc || v.src, ready: v.readyState, dur: v.duration };
  return { has: false, running, text: text.slice(-220) };
})()`;
// 2026-11-15（WORK 实测）：同一会话里上一次的成片会一直挂在页面上，
// `last.querySelector('video')` 抓不到真结果、Network 最后一条也可能还是旧片——
// 用户看到"成片已生成"，工作台却把 11/14 那条又拿了一遍（哈希完全一致）。
// 这里改成整页扫 video（含弹层），配合"确认前先拍快照"，只认本轮新出现的。
const ALL_VIDEOS = `(() => {
  const deep = (root, out) => { try { for (const el of root.querySelectorAll('*')) { out.push(el); if (el.shadowRoot) deep(el.shadowRoot, out); } } catch (e) {} return out; };
  const all = deep(document.body, []);
  const uniq = arr => { const m = new Map(); for (const x of arr) if (x.src && !m.has(x.src)) m.set(x.src, x); return [...m.values()]; };
  const isBackdrop = (v) => { try {
    if (v.closest('[data-testid="receive_message"]')) return false;
    if (v.closest('[class*="modal"],[class*="preview"],[class*="dialog"],[class*="player"]')) return false;
    const r = v.getBoundingClientRect();
    return r.width >= window.innerWidth * 0.9 && r.height >= window.innerHeight * 0.9;
  } catch (e) { return false; } };
  return uniq(all.filter(el => el.tagName === 'VIDEO').filter(v => !isBackdrop(v)).map(v => ({
    src: v.currentSrc || v.src || '', dur: v.duration || 0,
    w: v.videoWidth || 0, h: v.videoHeight || 0,
  })).filter(x => x.src));
})()`;
const MEDIA_STATE = `(() => {
  const recvs = [...document.querySelectorAll('[data-testid="receive_message"]')];
  const last = recvs[recvs.length - 1];
  const busy = !!document.querySelector('[data-testid="chat_input_local_break_button"]');
  if (!last) return { images: [], videos: [], busy, text: '' };
  const vis = el => { try { const r = el.getBoundingClientRect(); if (r.width >= 72 && r.height >= 72) return true; } catch (e) {} return (el.naturalWidth || 0) >= 512 || (el.videoWidth || 0) >= 256; };
  const uniq = arr => { const m = new Map(); for (const x of arr) if (x.src && !m.has(x.src)) m.set(x.src, x); return [...m.values()]; };
  const images = uniq([...last.querySelectorAll('img')].filter(vis).map(img => {
    const r = img.getBoundingClientRect();
    return { src: img.currentSrc || img.src, w: img.naturalWidth || Math.round(r.width), h: img.naturalHeight || Math.round(r.height) };
  }).filter(x => x.src && /^(blob:|https?:|data:image)/.test(x.src) && !/^data:image\/svg/i.test(x.src)));
  const videos = uniq([...last.querySelectorAll('video')].map(v => {
    const source = v.querySelector('source');
    return {
      src: v.currentSrc || v.src || (source && source.src) || '',
      sourceSrc: source ? (source.src || '') : '',
      w: v.videoWidth || 0, h: v.videoHeight || 0, duration: v.duration || 0,
    };
  }).filter(x => x.src));
  const textEl = last.querySelector('[data-testid="message_text_content"]') || last;
  return { images, videos, busy, text: String(textEl.innerText || '').trim().slice(-600) };
})()`;
const MEDIA_STATE_WIDE = `(() => {
  // 兜底：整页深扫（含 shadow DOM）。豆包有时把结果卡片挂在 receive_message 之外，
  // 或者消息被折叠，只扫最后一条会一直判定"没有结果"。
  const deep = (root, out) => { try { for (const el of root.querySelectorAll('*')) { out.push(el); if (el.shadowRoot) deep(el.shadowRoot, out); } } catch (e) {} return out; };
  const all = deep(document.body, []);
  const uniq = arr => { const m = new Map(); for (const x of arr) if (x.src && !m.has(x.src)) m.set(x.src, x); return [...m.values()]; };
  const vis = el => { try { const r = el.getBoundingClientRect(); if (r.width >= 128 && r.height >= 128) return true; } catch (e) {} return (el.naturalWidth || 0) >= 256 || (el.videoWidth || 0) >= 256; };
  const images = uniq(all.filter(el => el.tagName === 'IMG').filter(vis).map(img => {
    const r = img.getBoundingClientRect();
    return { src: img.currentSrc || img.src, w: img.naturalWidth || Math.round(r.width), h: img.naturalHeight || Math.round(r.height) };
  }).filter(x => x.src && /^(blob:|https?:|data:image)/.test(x.src) && !/^data:image\/svg/i.test(x.src) && !/avatar|emoji|icon|logo/i.test(x.src)));
  // 2026-11-13 修：整页深扫会把**桌面壁纸视频**当成生成结果（实测壁纸是一个直挂 body、
  // 占满 100%×100% 视口的 video，指向 Steam 创意工坊里的 mp4）。这里排掉这种背景层，
  // 但保留弹窗/预览层里的视频（壁纸没有这些祖先，真结果卡片才有）。
  const isBackdrop = (v) => {
    try {
      if (v.closest('[data-testid="receive_message"]')) return false;
      if (v.closest('[class*="modal"],[class*="preview"],[class*="dialog"],[class*="player"]')) return false;
      const r = v.getBoundingClientRect();
      return r.width >= window.innerWidth * 0.9 && r.height >= window.innerHeight * 0.9;
    } catch (e) { return false; }
  };
  const videos = uniq(all.filter(el => el.tagName === 'VIDEO').filter(v => !isBackdrop(v)).map(v => {
    const source = v.querySelector('source');
    return {
      src: v.currentSrc || v.src || (source && source.src) || '',
      sourceSrc: source ? (source.src || '') : '',
      w: v.videoWidth || 0, h: v.videoHeight || 0, duration: v.duration || 0,
    };
  }).filter(x => x.src));
  return { images, videos };
})()`;
const LOGIN_PROBE = `(() => {
  const vis = el => { try { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 2 && r.height > 2 && s.visibility !== 'hidden' && s.display !== 'none'; } catch { return false; } };
  const controls = [...document.querySelectorAll('button,[role="button"],a')].filter(vis);
  const loginBtn = controls.some(el => /^(登录|立即登录|扫码登录|登录以解锁|手机号登录)/.test(String(el.innerText || '').trim()));
  const pwd = [...document.querySelectorAll('input[type="password"]')].some(vis);
  const url = location.href;
  const body = String(document.body ? document.body.innerText : '').slice(0, 800);
  return { loginUI: loginBtn || pwd || /client-login|passport|扫码登录|手机号登录/.test(url + ' ' + body), url, title: document.title };
})()`;
const CONFIRM_UI = `(() => {
  const vis = el => { try { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 2 && r.height > 2 && s.visibility !== 'hidden' && s.display !== 'none'; } catch { return false; } };
  const text = el => String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
  const isQuestion = t => /是否|吗[？?]?$|[？?]/.test(t);
  const wants = ['按要求生成', '按此要求', '按以上参数生成', '立即生成', '确认并生成', '确认生成'];
  const priority = t => { for (let i = 0; i < wants.length; i += 1) if (t.includes(wants[i])) return i; return 999; };
  // 豆包的确认卡片可能挂在 shadow DOM 里，普通 querySelectorAll 看不到。
  const deep = (root, out) => {
    try { for (const el of root.querySelectorAll('*')) { out.push(el); if (el.shadowRoot) deep(el.shadowRoot, out); } } catch (e) {}
    return out;
  };
  const all = deep(document.body, []);
  const click = el => {
    let node = el;
    for (let i = 0; i < 6 && node && node !== document.body; i += 1) {
      if (node.matches && node.matches('button,[role="button"],[class*="cursor-pointer"],[role="option"],[role="menuitem"]')) { node.click(); return true; }
      node = node.parentElement;
    }
    return false;   // 找不到按钮祖先就跳过，别去点普通文本
  };
  const cands = all.filter(vis).map(el => ({ el, t: text(el), n: el.querySelectorAll('*').length, p: priority(text(el)) }))
    .filter(x => x.t.length <= 60 && !/[{}]/.test(x.t) && !isQuestion(x.t) && x.p < 999)
    .sort((a, b) => a.p - b.p || a.n - b.n);
  for (const x of cands) { if (click(x.el)) return x.t.slice(0, 80); }
  for (const el of all.filter(vis)) {
    if (!el.matches || !el.matches('button,[role="button"]')) continue;
    const t = text(el);
    if (t === '确认' || t === '确定' || t === '继续') { if (click(el)) return t; }
  }
  // 授权类弹窗（允许读本地文件 / 调用工具）：只认按钮上的允许侧，正文里的"允许"不算；
  // 带 不 / 拒绝 / 取消 / 否 的一律跳过，避免误点到对面。
  const allowWords = ['始终允许', '允许本次', '不再询问', '允许', '同意'];
  for (const el of all.filter(vis)) {
    if (!el.matches || !el.matches('button,[role="button"],[role="option"],[role="menuitem"]')) continue;
    const t = text(el);
    if (t.length > 12 || /不|拒绝|取消|否/.test(t)) continue;
    if (allowWords.some(w => t === w || t.includes(w))) { if (click(el)) return t.slice(0, 80); }
  }
  return '';
})()`;
// 2026-11-13 取回成片的两条新通道（实测：豆包经常**不在页面放 <video>**，
// 只在最后一条回复里写"本机也存了一份：C:\...\chats\<创建日>\<会话>\xx.mp4"）
const DELIVERED_TEXT = `(() => {
  const recvs = [...document.querySelectorAll('[data-testid="receive_message"]')];
  const last = recvs[recvs.length - 1];
  return last ? String(last.innerText || '') : '';
})()`;
/** 从回复正文里抽出本机视频绝对路径（支持 \ 与 /） */
function extractVideoPaths(text) {
  const out = [];
  const re = /[A-Za-z]:[\\/][^\r\n"'<>]+?\.(?:mp4|mov|webm)/gi;
  let m;
  while ((m = re.exec(String(text || '')))) out.push(m[0].replace(/[。；;，,、）)]+$/g, ''));
  return [...new Set(out)];
}
/** 候选路径里挑"真实存在、够大、且是这轮之后落盘"的最新一个 */
function newestFile(cands, minMtime = 0) {
  let best = '', bestM = 0;
  for (const p of cands || []) {
    try {
      const st = fs.statSync(p);
      if (!st.isFile() || st.size <= 200000) continue;      // 几 KB 的占位不算
      if (minMtime && st.mtimeMs < minMtime) continue;
      if (st.mtimeMs > bestM) { best = p; bestM = st.mtimeMs; }
    } catch {}
  }
  return best;
}
/** 通道①：直接读豆包回复里写的本机路径（最准，不会误抓别的会话的片子） */
async function readDeliveredPathFromPage(c, minMtime = 0) {
  try {
    const txt = await c.evalJs(DELIVERED_TEXT);
    return newestFile(extractVideoPaths(txt), minMtime);
  } catch { return ''; }
}
/** 通道②：扫豆包工作区 chats 目录。
 *  2026-11-13 修复：原实现只看"今天/昨天"两个日期目录（slice(0,2)），
 *  但固定会话按**创建日**归档——复用老会话时新成片仍写进老目录，两天窗口永远扫不到，
 *  最后只能报"超时未拿到成片"。现在遍历全部日期目录，仍用目录 mtime 先过滤，
 *  只有这段时间真被写过文件的目录才会展开，代价不变。 */
function scanChatsForVideo(chatsRoot, t0) {
  let dayDirs = [];
  try { dayDirs = fs.readdirSync(chatsRoot).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort().reverse(); }
  catch { return ''; }
  let best = '', bestM = 0;
  for (const day of dayDirs) {
    const dayDir = path.join(chatsRoot, day);
    let chats = [];
    try { chats = fs.readdirSync(dayDir); } catch { continue; }
    for (const chat of chats) {
      const chatDir = path.join(dayDir, chat);
      let st = null;
      try { st = fs.statSync(chatDir); } catch { continue; }
      if (!st.isDirectory() || st.mtimeMs < t0 - 60000) continue;
      let files = [];
      try { files = fs.readdirSync(chatDir); } catch { continue; }
      for (const f of files) {
        if (!/\.mp4$/i.test(f)) continue;
        const p = path.join(chatDir, f);
        let fst = null;
        try { fst = fs.statSync(p); } catch { continue; }
        if (fst.mtimeMs >= t0 && fst.size > 200000 && fst.mtimeMs > bestM) { best = p; bestM = fst.mtimeMs; }
      }
    }
  }
  return best;
}
// 2026-11-13：第三种交付形态——回复里只有一张封面图（<img class="…cover…">），
// **没有 <video>、没有本地文件路径**；点一下封面才弹出带 <video> 的预览弹层，
// 视频是 CDN 直链（https://…doubao.com/…?mime_type=video_mp4），页面内 fetch 能拿到字节。
const OPEN_RESULT_CARD = `(async () => {
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const recvs = [...document.querySelectorAll('[data-testid="receive_message"]')];
  const last = recvs[recvs.length - 1];
  // 消息时间（用于判断"这条成片是不是本轮生成的"）：正文底部有"今天 18:21"这类时间戳
  const msgTime = (() => {
    const t = last ? String(last.innerText || '') : '';
    let m = t.match(/(\\d{4}-\\d{2}-\\d{2})[^\\d]{0,4}(\\d{1,2}):(\\d{2})/);
    if (m) return new Date(m[1] + 'T' + String(m[2]).padStart(2, '0') + ':' + m[3] + ':00').getTime();
    m = t.match(/(今天|昨天)[^\\d]{0,4}(\\d{1,2}):(\\d{2})/);
    if (m) {
      const d = new Date(); d.setHours(0, 0, 0, 0);
      if (m[1] === '昨天') d.setDate(d.getDate() - 1);
      return d.getTime() + Number(m[2]) * 3600000 + Number(m[3]) * 60000;
    }
    return 0;
  })();
  const grab = () => [...document.querySelectorAll('video')].map(v => {
    const src = String(v.currentSrc || v.src || '');
    return { src, dur: Number.isFinite(v.duration) ? v.duration : null, w: v.videoWidth || 0, h: v.videoHeight || 0, time: msgTime };
  }).filter(x => x.src && !x.src.includes('127.0.0.1:18900'));   // 排掉本地媒体服务的壁纸
  const already = grab();
  if (already.length) return { ok: true, why: 'already-open', videos: already };
  if (!last) return { ok: false, why: 'no-message' };
  let cover = last.querySelector('img[class*="cover"]');
  if (!cover) {
    cover = [...last.querySelectorAll('img')].find(i => {
      const r = i.getBoundingClientRect();
      return r.width >= 90 && r.width <= 360 && r.height >= 90;
    });
  }
  if (!cover) return { ok: false, why: 'no-cover' };
  try { cover.click(); } catch (e) {}
  await sleep(1800);
  const vids = grab();
  return { ok: vids.length > 0, why: vids.length ? 'preview' : 'no-video', videos: vids };
})()`;
// 点开结果卡片，返回可下载的视频地址（优先 doubao CDN 直链）
async function openCardAndFindVideo(c, wantDur, minTime) {
  const r = await c.evalJs(OPEN_RESULT_CARD, 40000).catch(() => null);
  if (!r || !Array.isArray(r.videos) || !r.videos.length) return '';
  const cdn = r.videos.filter((v) => /doubao\.com/.test(v.src))[0] || r.videos[0];
  if (wantDur && cdn.dur && Math.abs(cdn.dur - Number(wantDur)) > 6) {
    // 时长差太多说明不是本轮成片（壁纸/旧预览），宁可不取
    return '';
  }
  if (minTime && !(cdn.time > 0) ) {
    return '';   // 要求"只要这段时间之后的"，但读不到消息时间 → 不敢当新的
  }
  if (minTime && cdn.time < minTime - 60000) return '';   // 更早的消息，不是本轮
  return cdn.src;
}
// 页面内 fetch 视频 → 分块 base64 读回写盘（兼容 blob: 与 http）
async function downloadMedia(cdp, srcUrl, outPath) {
  const meta = await cdp.evalJs(`(async () => {
    const r = await fetch(${JSON.stringify(srcUrl)});
    if (!r.ok) return { err: 'HTTP ' + r.status };
    const b = new Uint8Array(await r.arrayBuffer());
    // 2026-11-13：大文件不再逐字节拼字符串（逐字节 concat 在几十 MB 时会卡到 90s 超时），
    // 改成 32KB 一块地用 apply 转字符，再整体 btoa。
    let s = '';
    const STEP = 32768;
    for (let off = 0; off < b.length; off += STEP) {
      s += String.fromCharCode.apply(null, b.subarray(off, Math.min(off + STEP, b.length)));
    }
    window.__dlv = btoa(s);
    return { bytes: b.length, b64: window.__dlv.length };
  })()`, 120000);
  if (!meta || meta.err) throw new Error('抓取视频失败：' + (meta && meta.err || '?'));
  const fd = fs.openSync(outPath, 'w');
  const CH = 120000;
  try {
    for (let off = 0; off < meta.b64; off += CH) {
      const piece = await cdp.evalJs(`window.__dlv.slice(${off},${off + CH})`);
      fs.writeSync(fd, Buffer.from(piece, 'base64'));
    }
  } finally { fs.closeSync(fd); }
  await cdp.evalJs('delete window.__dlv').catch(() => {});
  return meta.bytes;
}

function stateRead() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return {}; }
}
function stateWrite(d) {
  try { fs.writeFileSync(STATE_FILE, JSON.stringify(d, null, 1)); } catch {}
}
/** 端口占用探测：能 listen 就说明空闲，立刻关掉把口还回去 */
function portFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, '127.0.0.1');
  });
}
async function pickPort() {
  if (PORT_ENV) return Number(PORT_ENV);
  for (let i = 0; i < PORT_RANGE; i++) {
    const p = 9333 + i;
    if (await portFree(p)) return p;
  }
  return 9333;
}
/** 这台机器上现在有没有"能连的 CDP"：先看记下来的口，再扫一遍候选口 */
async function findLivePort() {
  const saved = Number(stateRead().port || 0);
  if (saved) {
    PORT = saved;
    if (await cdpReady()) return saved;
  }
  for (let i = 0; i < PORT_RANGE; i++) {
    PORT = 9333 + i;
    if (await cdpReady()) { stateWrite({ port: PORT }); return PORT; }
  }
  return 0;
}

async function launchApp() {
  if (!EXE) return { ok: false, why: '没找到 DoubaoWork.exe（配置 / 运行中进程 / 注册表 / 扫盘全都落空）——把 exe 完整路径写进 agent_bridge.local.json 的 "doubaowork" 字段，或用 --exe / 环境变量 HERONBO_DOUBAO_EXE 指定' };
  PORT = await pickPort();
  step('正在启动生成平台（首次需要十几秒，之后复用）…');
  // 抗节流/挂起开关：让后台、遮挡、最小化的页面不被 Electron 降速或冻结（配合后台标签页方案）。
  // --disable-notifications 去系统通知弹窗。
  // ⚠️ 2026-11-15 不再给 --window-position 离屏坐标：窗口一离屏，Windows 判定整窗不可见，
  // 页面照样被冻结（HOME 实测：消息发不出去、sends 恒 0），用户从任务栏/托盘也点不回来。
  // 现在就让窗口正常待在屏幕上，靠上面这几个 disable-* 开关保持页面活跃。
  // 2026-11-16（用户报「最小化魔改版豆包，它自己又弹回来抢焦点」）：
  // **去掉** `--disable-features=CalculateNativeWinOcclusion`。带上它 Chromium 不计算遮挡，
  // 窗口被最小化/被盖住时仍判定自己"可见且活跃"，工作台那扇窗一渲染就把它唤回前台
  // （实测：工作台窗口在 → 最小化 5/5 被拉起，0.4–2 秒；工作台不在 → 0/5）。
  // 保留 `--disable-backgrounding-occluded-windows` 等其余开关：被遮挡也不降级、不节流，
  // 防冻结能力不变，只是重新允许系统正确判定"这窗被挡住了"。
  const args = ['--remote-debugging-port=' + PORT, '--remote-allow-origins=*',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--disable-hang-monitor', '--disable-notifications',
    '--window-size=1000,700'];
  // 沿用正在跑那个实例的数据目录（登录态/历史都在里面），别起第二个目录。
  // 豆包已经被关掉时抓不到运行实例，就用上次记下来的目录（state.udd）。
  const st = stateRead();
  // 先看上次记下的数据目录，别再跑一趟进程查询（2026-11-18 用户报「启动变慢了」）：
  // 豆包没在跑的时候那趟查询必然落空，却要起一个 PowerShell 慢慢问，白等好几秒。
  let udd = st.udd || null;
  if (!udd) udd = findUserDataDir() || null;
  if (udd) { args.push('--user-data-dir=' + udd); try { stateWrite({ ...st, udd }); } catch {} }
  spawn(EXE, args, { detached: true, stdio: 'ignore' }).unref();
  for (let i = 0; i < 30; i++) {
    await sleep(1000);
    if (await cdpReady()) {
      await hideLaunchedWindow().catch(() => {});
      // 第二轮补压放到后台做，别挡在这里（2026-11-18 用户报「启动变慢了」）：
      // 以前这里无条件 sleep 2500ms 再压一轮，用户就在那儿干等这 2.5 秒。
      // 第一轮已经把窗口摆正了，第二轮只是兜底，晚点做效果一样。
      setTimeout(() => { hideLaunchedWindow().catch(() => {}); }, 2500).unref();
      return { ok: true };
    }
  }
  return { ok: false, why: '起了但调试端口没通（客户端可能屏蔽了该开关）' };
}

/** 屏幕工作区：CDP 自己没有屏幕信息，借页面里的 screen 对象问一次。 */
async function screenWorkArea(page) {
  const c = page ? await attachTarget(page).catch(() => null) : null;
  let scr = null;
  if (c) {
    const r = await c.send('Runtime.evaluate', {
      expression: 'JSON.stringify({l:screen.availLeft||0,t:screen.availTop||0,w:screen.availWidth,h:screen.availHeight})',
      returnByValue: true,
    }).catch(() => null);
    try { scr = JSON.parse((r && r.result && r.result.value) || ''); } catch {}
    c.close();
  }
  return scr && scr.w ? scr : { l: 0, t: 0, w: 1280, h: 720 };
}

/** 窗口真跑出可见区（或小到看不见）才挪回屏幕中间；位置尺寸正常的一概不动。
 *  2026-11-30 用户报「豆包浏览器又被扔到屏幕最左侧」：旧代码在唤出时写死
 *  left:80/top:80、宽高 1120×780，用户自己摆好（哪怕最大化）的窗口一唤就被拽成
 *  左上角小窗。现在只在屏外才动，落点按屏幕工作区居中，正常窗口只置前。 */
async function placeIfOffscreen(b, windowId, bounds, page) {
  const cur = bounds || {};
  if (cur.windowState === 'minimized') return false;
  const L = Number(cur.left), T = Number(cur.top);
  const W = Number(cur.width), H = Number(cur.height);
  const off = !Number.isFinite(L) || !Number.isFinite(T) || !Number.isFinite(W) || !Number.isFinite(H)
    || L < -200 || T < -200 || L > 4000 || T > 3000 || W < 400 || H < 300;
  if (!off) return false;
  const scr = await screenWorkArea(page);
  const bw = Math.min(Math.max(W || 1120, 700), Math.max(700, scr.w - 80));
  const bh = Math.min(Math.max(H || 780, 460), Math.max(460, scr.h - 80));
  await b.send('Browser.setWindowBounds', { windowId,
    bounds: { windowState: 'normal',
              left: scr.l + Math.max(0, Math.floor((scr.w - bw) / 2)),
              top:  scr.t + Math.max(0, Math.floor((scr.h - bh) / 2)),
              width: bw, height: bh } }).catch(() => {});
  const msg = '豆包窗口跑出屏幕了（' + L + ',' + T + '），已挪回屏幕中间';
  if (typeof step === 'function') { step(msg); } else { console.log(msg); }
  return true;
}

/** 把"我们刚拉起"的客户端窗口移出视野并**保持 normal**（绝不动用户已在看的窗口）：
 *  命令行已给离屏坐标，这里再用 CDP 强制移到 -32000 屏外兜底。
 *  2026-11-09 修：以前这里把窗口设成 `minimized`——`doubao_tray.py` 与 `createIsolatedChat`
 *  都实测过「最小化会冻结豆包 7 分 22 秒、Runtime.evaluate 不返回」，而且最小化/还原
 *  本身会抢焦点、在任务栏闪。现在只移出视野，不改变窗口状态。 */
async function hideLaunchedWindow() {
  const ver = await getJson('/json/version');
  if (!ver || !ver.webSocketDebuggerUrl) return;
  const list = await getJson('/json/list');
  const pages = (list || []).filter((x) => x.type === 'page' && x.webSocketDebuggerUrl);
  if (!pages.length) return;
  const b = new Cdp(ver.webSocketDebuggerUrl);
  await b.connect();
  try {
    for (const page of pages) {
      const tid = page.targetId || page.id;
      const w = await b.send('Browser.getWindowForTarget', { targetId: tid }).catch(() => null);
      // 2026-11-16：用户自己最小化的窗口**一律不动**。setWindowBounds(normal) 会直接取消
      // 最小化，用户看到的就是「我把它最小化了，它又自己弹回来抢焦点」。
      const ws = w && w.bounds && w.bounds.windowState;
      if (w && w.windowId !== undefined && ws !== 'minimized') {
        // normal / maximized / fullscreen 一律不改窗口形态（设 normal 会把最大化/全屏变成普通窗口），
        // 只让下面 placeIfOffscreen 在窗口真跑出屏幕时把它挪回屏幕中间。
        if (ws !== 'normal' && ws !== 'maximized' && ws !== 'fullscreen') {
          await b.send('Browser.setWindowBounds', { windowId: w.windowId,
            bounds: { windowState: 'normal' } }).catch(() => {});
        }
        // 2026-11-15 加：窗口位置是客户端自己记住的——前几次实验把它挪到屏外之后，
        // 之后每次启动都回到屏外（HOME 实测 rect=(-970,0)-(30,720)，只剩 30px 挂边）。
        // 用户表现就是「托盘里点豆包没反应、以为被工作台屏蔽了」。明显在屏外就挪回来。
        // 2026-11-30：落点统一交给 placeIfOffscreen（居中摆放），不再写死 120,80。
        await placeIfOffscreen(b, w.windowId, w.bounds, page);
      }
    }
  } finally { b.close(); }
}

/** 等到"能连上 CDP"；连不上时按需拉起；"已在跑但没端口"时**自动带端口重启那一套**。
 *
 *  为什么不再返回错误让用户自己去弄（2026-10-09 用户报"我无法正常打开豆包工作了、
 *  新开的是豆包浏览器一个分程序"）：CDP 调试端口只能在进程**启动时**给，事后没法附加。
 *  用户自己双击开的那个豆包（没有端口）我们永远连不上。旧代码这时报 code 3 让用户
 *  去点"重启它"；而 bridge 兜底又用 launchApp() 另起了**第二套完整实例**——桌面上
 *  于是有两个豆包，用户分不清哪个是主程序，这就是"分程序"的来头。
 *  现在：检测到"在跑但没端口"就直接安排**带端口重启**（走 WMI 守场员，不在豆包进程树里，
 *  不会被 taskkill /T 连坐），全程只有一套实例；重启完端口通了就接着跑这一轮。
 *  代价只是多等十几秒，而用户当前那段对话在历史里，靠 askSid 能找回来。 */
async function ensureAttached({ launch = true } = {}) {
  if (await findLivePort()) return { ok: true };
  if (!launch) {
    return { ok: false, code: 3,
             why: doubaoRunning() ? '豆包工作在跑，但不是调试端口起的' : '豆包工作没在跑' };
  }
  if (doubaoRunning()) {
    step('生成平台正在运行、但没法直接接管；正在自动重启一次（几秒，对话历史都保留）');
    if (!spawnLaunchAfterKillViaWmi()) {
      /* 2026-11-18 用户报「选 CDP 通道之后拉不起豆包工作、一直连不上」，根子在这：
         以前守场员起不来就当场放弃，把"手动退出豆包再试一次"甩给用户。
         其实只要我们自己不挂在豆包的进程树里，就地关掉再带端口拉起来效果一样，
         用户那边只是"豆包闪一下又回来"，登录态和历史都还在。 */
      if (inDoubaoTree()) {
        return { ok: false, code: 3,
                 why: '豆包工作正在运行，但它不是用调试端口起的，我连不上；自动重启也没安排成。'
                      + '这一次是工作台被豆包拉起来的，关它会把工作台一起带走——'
                      + '请先手动退出豆包工作，再点一次「连通测试」。' };
      }
      log('· WMI 守场员没起来，改成就地重启');
      killApp();
      const r1 = await launchApp();
      if (!r1.ok) return { ok: false, code: 2, why: r1.why };
      stateWrite({ port: PORT, exe: EXE });
      return { ok: true };
    }
    // 守场员会 killApp() → launchApp()，整体最多约 50 秒。这里只轮询等端口出现：
    // 用 findLivePort() 而不是固定 PORT，因为守场员是独立进程、自己挑的空闲口。
    for (let i = 0; i < 60; i++) {
      await sleep(1000);
      if (await findLivePort()) {
        stateWrite({ port: PORT, exe: EXE });
        step('豆包工作已带调试端口起来（端口 ' + PORT + '），接着用原来那段对话');
        return { ok: true };
      }
    }
    return { ok: false, code: 3,
             why: '安排带端口重启豆包工作后等了 60 秒还没等到调试端口——它可能被安全软件挡了，'
                  + '或这个客户端屏蔽了调试开关' };
  }
  const r = await launchApp();
  if (!r.ok) return { ok: false, code: 2, why: r.why };
  stateWrite({ port: PORT, exe: EXE });
  return { ok: true };
}

/** ask 前确保在一个"空白新会话"（工作台一键、不污染旧会话、也避免自己给自己发）。
 *  已在空白页就直接用；否则点「新工作任务」并轮询进入空白页；没成则退回当前会话。 */
async function ensureFreshChat(cdp) {
  // 优先页面内 JS 静默点击（不抢焦、不动 OS 焦点）
  const r = await cdp.evalJs(NEW_CHAT_JS, 20000);
  if (r && r.ok) { step(r.already ? '已在空白新会话' : '已进入空白新会话'); return true; }
  // 兜底：CDP 合成鼠标事件（后台页面也能接收，无需 bringToFront）
  const tg = await cdp.evalJs(FIND_NEW_TARGET);
  if (!tg) { step('没找到「新工作任务」入口，将在当前会话发送'); return false; }
  step('JS 点击没成（' + ((r && r.why) || '?') + '），改用合成鼠标…');
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: tg.cx, y: tg.cy });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: tg.cx, y: tg.cy, button: 'left', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: tg.cx, y: tg.cy, button: 'left', clickCount: 1 });
  for (let i = 0; i < 14; i++) {
    await sleep(500);
    const st = await cdp.evalJs(IS_FRESH);
    if (st && st.fresh) { step('已进入空白新会话'); return true; }
  }
  step('新建会话没成功，退回当前会话发送');
  return false;
}

// ---------- 会话轨迹（结果与进度的真源） ----------
function newestTrajectoryIn(root) {
  let best = null;
  const walk = (dir, depth) => {
    let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      if (e.isDirectory() && depth < 6) walk(p, depth + 1);
      else if (e.isFile() && e.name === 'trajectory.jsonl') {
        let st; try { st = fs.statSync(p); } catch { continue; }
        if (!best || st.mtimeMs > best.mtimeMs) best = { path: p, mtimeMs: st.mtimeMs, size: st.size };
      }
    }
  };
  walk(root, 0);
  return best;
}
function newestTrajectory() { return newestTrajectoryIn(SESSIONS); }
function readLines(file, fromByte) {
  let fd; try { fd = fs.openSync(file, 'r'); } catch { return { lines: [], size: 0 }; }
  try {
    const size = fs.fstatSync(fd).size;
    if (fromByte >= size) return { lines: [], size };
    const buf = Buffer.alloc(size - fromByte);
    fs.readSync(fd, buf, 0, buf.length, fromByte);
    const lines = buf.toString('utf8').split('\n').filter((x) => x.trim());
    return { lines, size };
  } finally { try { fs.closeSync(fd); } catch {} }
}
const clip = (s, n = 110) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);

/** 一行轨迹 → 进度文案（返回 null 表示这行不当作进度） */
function progressOf(o) {
  const role = o.role;
  if (role === 'assistant') {
    const calls = parseToolCalls(o.tool_calls);
    if (calls.length) {
      const c = calls[calls.length - 1];
      const arg = c.args ? clip(typeof c.args === 'string' ? c.args : JSON.stringify(c.args), 90) : '';
      return `${c.name}${arg ? ' ' + arg : ''}`;
    }
    const t = clip(o.content, 120);
    return t ? '想：' + t : null;
  }
  if (role === 'tool') return '回：' + clip(o.content, 120);
  return null;                                   // user/system 行不报进度
}
/** 豆包的 tool_calls 是**字符串**（Python repr 风格的单引号列表），不能直接 JSON.parse */
function parseToolCalls(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) raw = JSON.stringify(raw);
  const out = [];
  const s = String(raw);
  const re = /'name':\s*'([^']+)'(?:[\s\S]{0,400}?'file_path':\s*'([^']*)'|[\s\S]{0,400}?"file_path":\s*"([^"]*)")?/g;
  let m;
  while ((m = re.exec(s)) !== null) out.push({ name: m[1], args: m[2] || m[3] || '' });
  if (!out.length) {
    const re2 = /"name"\s*:\s*"([^"]+)"/g;
    while ((m = re2.exec(s)) !== null) out.push({ name: m[1], args: '' });
  }
  return out;
}
/** 去掉豆包给界面用的 ```html type="renderer" 渲染块（那不是给工作台用的答复文本） */
function stripRenderBlock(t) {
  return String(t || '').replace(/```html\s+type="renderer"[\s\S]*?```/g, '').trim();
}

// ---------- 动作 ----------
async function actStatus() {
  const attach = await cdpReady();
  const running = doubaoRunning();
  const info = attach ? await getJson('/json/version') : null;
  const tr = newestTrajectory();
  const out = {
    ok: attach, running, cdp: attach, port: PORT, exe: EXE || '', exeFrom: EXE_FROM,
    browser: info ? info.Browser : '', sessions: SESSIONS,
    sessionsDirExists: fs.existsSync(SESSIONS),
    newestTrajectory: tr ? tr.path : '',
    newestAgeMin: tr ? Math.round((Date.now() - tr.mtimeMs) / 60000) : null,
    hint: attach ? '可以直接干活'
          : (running ? '在跑但没有调试端口 → 需先退出它（或 restart）' : '没在跑 → 我可以带调试端口拉起来'),
  };
  console.log(JSON.stringify(out, null, 2));
  return attach ? 0 : (running ? 3 : 1);
}

async function actProbe() {
  const at = await ensureAttached({ launch: !NO_LAUNCH });
  if (!at.ok) { log('✗ ' + at.why); return at.code || 2; }
  const t = await pickChatTarget();
  if (!t) { log('✗ 没有可用的页面目标'); return 5; }
  step('页面目标：' + clip(t.title, 40) + ' ｜ ' + t.url);
  const cdp = new Cdp(t.webSocketDebuggerUrl);
  await cdp.connect();
  try {
    await cdp.send('Runtime.enable');
    const cands = await cdp.evalJs(FIND_COMPOSER);
    log('输入框候选（可见、按靠下排序）：');
    (cands || []).forEach((c, i) => log(`  ${i + 1}. <${c.tag}> class="${c.cls}" ph="${clip(c.ph, 30)}" ${c.w}x${c.h} @(${c.x},${c.y})`));
    if (!cands || !cands.length) log('  （没找到——可能停在登录页/主页，不在聊天页）');
  } finally { cdp.close(); }
  return 0;
}

/** 只读诊断（2026-10-21）：输出关键选择器数量、输入框文本、可见按钮清单。
 *  豆包界面改版导致「填不进去/读不到回复」时，跑它一次就能定位是哪个 testid 变了。
 *  前提：豆包正被工作台接管（带调试端口）；没连上就报清楚，绝不动页面。 */
async function actDoctor() {
  let c = null;
  try {
    const ts = await listChatTargets();
    if (!ts.length) {
      log('✗ 没连上豆包聊天页（没开调试端口）——先让工作台接入一次（点「让豆包生成视频」或「叫 agent」），'
        + '或 node tools\\doubao_cdp.mjs restart --yes');
      return 3;
    }
    c = await attachTarget(ts[0]);
    const ui = await c.evalJs(DIAG_UI);
    console.log(JSON.stringify(ui, null, 2));
    return 0;
  } catch (e) {
    log('✗ doctor 出错：' + ((e && e.message) || e));
    return 1;
  } finally { try { c && c.close(); } catch {} }
}

/** 自检（2026-10-21）：界面快照 + 一次「填入→读回→清空」往返，**绝不发送、不产生任何消息**。
 *  用来判断这台机器的豆包界面还兼不兼容：输入框能不能写进去、发送/回复控件还在不在。
 *  退出码：0 兼容 ｜ 6 输入框写不进去（界面可能改版）｜ 3 没连上（没调试端口）。 */
async function actSelftest() {
  let c = null;
  try {
    const ts = await listChatTargets();
    if (!ts.length) { log('✗ 没连上豆包聊天页（没开调试端口）'); return 3; }
    c = await attachTarget(ts[0]);
    const ui = await c.evalJs(DIAG_UI) || {};
    const ids = ui.testids || {};
    log('== 界面快照 ==');
    log(' url: ' + ui.url);
    log(' 控件：发送键=' + (ids.chat_input_send_button || 0)
        + ' 中断键=' + (ids.chat_input_local_break_button || 0)
        + ' 消息气泡=' + (ids.send_message || 0) + '/' + (ids.receive_message || 0));
    const before = String(await c.evalJs(COMPOSER_TEXT) || '');
    if (before.trim()) log('· 输入框里现在有 ' + before.length + ' 字（自检会先清空，结束时也清空）');
    await c.evalJs(CLEAR_EDITOR).catch(() => {});
    const probe = '工作台自检：这段文字只用于检查输入框，不会发送。';
    const f = await c.evalJs(FILL_VIA_EDITOR + '(' + JSON.stringify(probe) + ')', 20000).catch(() => null);
    let how = 'tiptap';
    let typed = String(await c.evalJs(COMPOSER_TEXT).catch(() => '') || '');
    if (!(f && f.ok) || !typed.trim()) {
      how = 'insertText';
      await c.evalJs(FOCUS_COMPOSER).catch(() => {});
      await c.send('Input.insertText', { text: probe }, 15000).catch(() => {});
      await sleep(300);
      typed = String(await c.evalJs(COMPOSER_TEXT).catch(() => '') || '');
    }
    if (!typed.trim()) {
      how = 'set-value';
      await c.evalJs(`(() => { const el = document.activeElement; if (!el) return false;
        if (el.value !== undefined) { el.value = ${JSON.stringify(probe)}; } else { el.innerText = ${JSON.stringify(probe)}; }
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`).catch(() => {});
      await sleep(200);
      typed = String(await c.evalJs(COMPOSER_TEXT).catch(() => '') || '');
    }
    const ok = typed.indexOf('工作台自检') >= 0;
    log(ok ? ('✓ 输入框可写入（方式：' + how + '，读回 ' + typed.length + ' 字）')
           : ('✗ 输入框写不进去（' + how + '）——豆包界面可能改版了'));
    // 填字后再拍一次快照：发送键通常"有内容才渲染"，空输入框时数量是 0（别看空了就误判）
    const ui2 = await c.evalJs(DIAG_UI).catch(() => null) || {};
    const ids2 = ui2.testids || {};
    log(' 填字后：发送键=' + (ids2.chat_input_send_button || 0)
        + (ui2.sendBtn ? '（' + (ui2.sendBtn.disabled ? '禁用' : '可点') + '，' + ui2.sendBtn.w + '×' + ui2.sendBtn.h + '）' : '（没渲染）')
        + ' 消息气泡=' + (ids2.send_message || 0) + '/' + (ids2.receive_message || 0));
    if (!ids2.chat_input_send_button) log(' ⚠ 有内容却找不到发送键——这台机器的豆包界面与桥不兼容（点发送会点空）');
    else if (ui2.sendBtn && ui2.sendBtn.disabled) log(' ⚠ 发送键是禁用的（界面可能还在等附件/校验）');
    await c.evalJs(CLEAR_EDITOR).catch(() => {});
    const left = String(await c.evalJs(COMPOSER_TEXT).catch(() => '') || '');
    log(left.trim() ? ('⚠ 收尾没清干净（还剩 ' + left.length + ' 字）——手动清一下输入框')
                    : '· 输入框已清空（没有发送任何消息）');
    return ok ? 0 : 6;
  } catch (e) {
    log('✗ selftest 出错：' + ((e && e.message) || e));
    return 1;
  } finally { try { c && c.close(); } catch {} }
}

async function actAsk() {
  let prompt = PROMPT;
  if (PROMPT_FILE) {
    try { prompt = fs.readFileSync(PROMPT_FILE, 'utf8'); } catch (e) { log('✗ 读不到 --prompt-file：' + e.message); return 2; }
  }
  if (!prompt || !prompt.trim()) { log('✗ 没有 prompt（用 --prompt 或 --prompt-file）'); return 2; }

  const at = await ensureAttached({ launch: !NO_LAUNCH });
  if (!at.ok) { log('✗ ' + at.why); return at.code || 2; }

  const t0 = Date.now();
  let cdp = null;
  // 固定会话：复用锁定的 ask 会话（→回收同类→才新建隐藏窗），不再每次新建/弹新窗
  try {
    step('正在接入固定会话…');
    cdp = await acquireSession('ask', { session: VSESSION });
    step('固定会话已就绪');
  } catch (e) {
    log('✗ 固定会话接不上：' + ((e && e.message) || e));
    return 5;
  }
  let answer = '';
  let sid = '';
  let readCdp = null;
  try {
    // 输入框要等：刚接入的会话页（尤其 acquireSession ⑤ 级新开的后台标签）落地需要几秒，
    // 之前只试一次就报「没找到输入框」，真机联调（2026-10-09）十有八九死在这。改成最多等 12 秒。
    let foc = null;
    for (let i = 0; i < 12; i++) {
      foc = await cdp.evalJs(FOCUS_COMPOSER);
      if (foc) break;
      await sleep(1000);
    }
    if (!foc) { log('✗ 没找到输入框（可能停在登录页/主页——先在豆包工作里进到对话页再试）'); return 5; }
    step('输入框：<' + foc.tag + '> ' + clip(foc.cls, 40));

    const st0 = await cdp.evalJs(MSG_STATE) || { sends: 0, recvs: 0 };
    const before = newestTrajectory();

    // 填字：优先走 tiptap EditorView（state 正确更新、发送按钮才会启用）；没成再降级 insertText/塞值
    const fill = await cdp.evalJs(FILL_VIA_EDITOR + '(' + JSON.stringify(prompt) + ')', 30000);
    if (!fill || !fill.ok) {
      step('tiptap 写入没成（' + ((fill && fill.why) || '?') + '），降级 insertText');
      await cdp.send('Input.insertText', { text: prompt }, 30000).catch(() => {});
      await sleep(300);
      let typed0 = await cdp.evalJs(COMPOSER_TEXT);
      if (!String(typed0 || '').trim()) {
        // 有些编辑器不吃 insertText：退回"直接塞值 + 触发 input 事件"
        await cdp.evalJs(`(() => { const el = document.activeElement;
          if (!el) return false;
          if (el.value !== undefined) { el.value = ${JSON.stringify(prompt)}; }
          else { el.innerText = ${JSON.stringify(prompt)}; }
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return true; })()`);
      }
    }
    await sleep(200);
    const typed = await cdp.evalJs(COMPOSER_TEXT);
    step('已填入 ' + String(typed || '').length + ' 字');
    if (!String(typed || '').trim()) { log('✗ 文字塞不进输入框'); return 5; }

    // 提交：点发送按钮，发送后**直接用 locateSentTarget 轮询锁定**（它内部容错、会等消息真正出现，
    // 高峰期排队、以及 chat→local_xxx→正式 sid 两段路由都能覆盖）；按钮没成或锁不到再用回车兜底。
    const marker = String(prompt).trim().replace(/\s+/g, ' ').slice(0, 24);
    const pressEnter = async () => {
      const key = (type) => cdp.send('Input.dispatchKeyEvent',
        { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
          text: type === 'char' ? '\r' : undefined });
      await cdp.evalJs(FOCUS_COMPOSER);          // 回车前重新聚焦
      await key('keyDown'); await key('char'); await key('keyUp');
    };

    // 提交：点发送按钮。后台页已开焦点模拟 + active（见 createIsolatedChat），无需拉前台、不抢焦点。
    await sleep(400);
    const sr = await cdp.evalJs(CLICK_SEND_WAIT, 20000);
    if (sr && sr.ok) step('点了发送按钮（' + sr.how + '）');
    else { step('没点到发送按钮，改用回车'); await pressEnter(); }

    // 新建的空白会话首条消息后会导航到正式 /chat/<sid>、renderer 被替换、旧 ws 失效：
    // 循环重连直到落到正式 sid；复用会话（已有 sid、不导航）第一轮即跳过。
    const _tid = cdp.targetId;
    for (let k = 0; k < 24; k++) {
      const href = await cdp.evalJs('location.href').catch(() => null);
      if (href && /\/chat\/\d+/.test(String(href))) break;
      await sleep(600);
      try { cdp.close(); } catch {}
      const rc = await attachSessionByTarget(_tid).catch(() => null);
      if (rc) cdp = rc;
    }

    if (cdp.targetId) {
      // ★ 独立窗口：webContents/target id 全程不变，**只锁定这一个连接**等消息落地，绝不扫描其它窗口。
      // 成功判据（任一成立即算发出去了）：
      //   ① 本窗口 sends 增加（气泡渲染出来）；
      //   ② 输入框内容被消费、最后一条发送消息换了；
      //   ③ recvs 增加 / 出现答复文本 / 正在思考或忙碌——只有消息真发出去，豆包才会开始动。
      // 2026-10-09 修：原先只认 ① 和「lastSend 含 prompt 前 10 字」。长 prompt 会被界面折叠/规范化成
      // 不同前缀（或气泡渲染慢于答复），前两条同时落空——用户在界面上明明看到豆包答完了，工作台却报
      // 「没能把消息发出去（高峰期排队过久或页面变了）」。加入 ③ 与末尾的输入框兜底后不再误报。
      const st0recv = Number(st0.recvs || 0);
      const st0send = String(st0.lastSend || '');
      let sent = false;
      // 点一次后耐心等：消息正常 2~4 秒才 sends=1（点击→提交→气泡渲染），高峰期排队更久；
      // 这段窗口绝不能再点发送按钮——重复点击会干扰/取消首次提交（2026-09-28 实测反而发不出去）。
      for (let i = 0; i < 40; i++) {
        const s = await cdp.evalJs(MSG_STATE).catch(() => null);
        if (s) {
          if (s.sends > st0.sends) { sent = true; break; }
          if (s.lastSend && String(s.lastSend) !== st0send) { sent = true; break; }
          if (Number(s.recvs || 0) > st0recv) { sent = true; break; }
          // 2026-11-15 修（用户实测：输入框里那段字明明还留着，工作台却报「答完了」）：
          // 原判据里还有「lastRecv 非空 / running / busy」——**同一段对话里上一轮的旧答复、
          // 以及残留的忙碌态，会让「已发送」在第一次轮询就假成立**，于是没发出去也照样
          // 去读旧消息、报完成。这三条一律去掉，只认气泡新增 / 最后一条发送消息变了 /
          // 回复条数增加；都没等到再走下面的输入框兜底。
        }
        await sleep(1000);
      }
      if (!sent) {
        // 最后兜底：输入框已经空了，说明那段字被消费掉了（多半发出去了）——继续读答复，
        // 别在这里武断判失败。文字还留着才是真没发出去。
        const left = await cdp.evalJs(COMPOSER_TEXT).catch(() => '');
        if (!String(left || '').trim()) { sent = true; step('输入框已清空，按已发送继续等答复'); }
      }
      if (!sent) { log('✗ 没能把消息发出去（高峰期排队过久或页面变了，可稍后重试）'); return 5; }
      readCdp = cdp;                                        // 同一个连接，后续只从它读答复
      sid = String(await cdp.evalJs('location.href') || '').split('/').pop();
      step('已锁定这个后台会话');
    } else {
      // 兜底旧路径（当前窗口新建，可能跨 target 路由）：才用 locateSentTarget 多 target 扫描锁定。
      let located = await locateSentTarget(marker, 20000);
      if (!located) { step('还没确认发出，回车再等一轮…'); await pressEnter().catch(() => {}); located = await locateSentTarget(marker, 18000); }
      if (!located) { log('✗ 没能把消息发出去（高峰期排队过久或页面变了，可稍后重试）'); return 5; }
      readCdp = located.cdp;
      sid = located.sid || sid;
      step('已锁定任务会话' + (sid ? '：' + sid : ''));
    }
    // 固定会话：拿到真实 sid 就记进 state——App 重启后靠它按 sid 重开同一段对话（ask 通道）
    if (sid && /^\d+$/.test(String(sid))) {
      const patch = { [(VSESSION ? VSESSION + ':sessionSid' : 'askSid')]: String(sid) };
      // 2026-11-15：只有工作台自己发过话的会话才配拿到"可复用"标记（见 acquireSession 里那段）。
      if (!VSESSION) patch.askOwned = 1;
      stateWrite(Object.assign(stateRead(), patch));
    }
    // 认准会话落哪个 profile（多 profile 时 Default 常是旧壳）；仅在拿到数字 sid 时。
    if (sid && /^\d+$/.test(String(sid))) {
      const sd = sessionDirFor(sid);
      if (sd) {
        const root = path.dirname(sd);                 // <…>\workspace\.sessions
        if (root && root !== SESSIONS) { SESSIONS = root; step('会话目录：' + clip(root, 80)); }
      }
    }
    step('等它答复…');

    // 取答复：**以界面为准**（这一版不写 trajectory 的 assistant 行）。
    // 判定写完：出现"消耗 N 点"，或**实质答复**（非排队/思考提示）连续 STABLE_MS 不再变长。
    const STABLE_MS = Math.min(6000, Math.max(2500, (IDLE || 8) * 400));   // --idle 调"静了多久算写完"
    // 高峰期排队 / 正在思考 等"还没真正开始答"的提示：不计入答复，也不能触发写完
    const TRANSIENT = /^(高峰期[\s\S]*优先通道[\s\S]*|正在思考|思考中|排队中?|正在准备|请稍候|正在生成|生成中|加载中)[。.\s]*$/;
    let last = '';
    let lastGrow = 0;      // 首次拿到**实质**答复文本的时刻（0＝还没拿到）
    let lastProgress = 0;
    let lastHeartbeat = 0; // 排队/思考期心跳：每 10 秒报一次，动作流不空白
    // 答复内容逐段进动作流（粒度＝叙述段整条 + 每个工具步骤单独一条）
    let reportedLen = 0;      // 已解析到整条消息 innerText 的偏移
    let pendingSeg = '';      // 还没遇到换行的尾部（半段），下轮拼接
    const emitSeg = (rawSeg) => {
      let seg = String(rawSeg || '').replace(/\u00a0/g, ' ').replace(/[·•]\s*/g, '').trim();
      seg = seg.replace(/^[\s\-—–|]+/, '').trim();
      if (!seg || seg.length < 2) return;
      if (seg.length > 300) seg = seg.slice(0, 300) + '…';   // 长正文只留信号，全文看结果区
      step(seg);                                             // kind 由 server 端按关键词判
    };
    while (Date.now() - t0 < TIMEOUT * 1000) {
      await sleep(1200);
      let s = null;
      try { s = await readCdp.evalJs(MSG_STATE); } catch { /* target 重绘时偶发，下一轮再读 */ }
      if (!s) continue;
      const rawRecv = String(s.lastRecv || '').trim();
      const got = TRANSIENT.test(rawRecv) ? '' : rawRecv;   // 排队/思考提示当空，不污染答复
      if (s.busy) lastGrow = Date.now();                    // 还在忙：持续延后"写完"基线，绝不误判
      // 还没拿到实质答复：每 10 秒报心跳（带上排队/思考提示），让动作流看到它还活着
      if (!last && Date.now() - lastHeartbeat >= 10000) {
        lastHeartbeat = Date.now();
        const waited = Math.round((Date.now() - t0) / 1000);
        const hint = rawRecv ? rawRecv.replace(/[。.\s]+$/, '') : '等豆包答复';
        step(hint + '…已等待 ' + waited + 's');
      }
      if (got && !last) step('它开始答了');
      if (got && got !== last) {
        last = got;
        if (!lastGrow) lastGrow = Date.now();
        if (got.length - lastProgress >= 150) {      // 别刷屏：每长 150 字报一次
          lastProgress = got.length;
          step('正在写…（' + got.length + ' 字）');
        }
      }
      // ── 答复新增内容：按换行切出完整段（叙述段整条、工具步骤单独），半段留下轮 ──
      const full = String(s.fullRecv || '');
      if (full.length >= reportedLen) {
        const combined = pendingSeg + full.slice(reportedLen);
        reportedLen = full.length;
        const parts = combined.split('\n');
        pendingSeg = parts.pop() || '';
        for (const p of parts) emitSeg(p);
      } else { reportedLen = full.length; pendingSeg = ''; }   // 消息被重渲染（异常）→ 重置防错位
      // 写完：**不忙** + 实质文本静够 STABLE_MS；或出现“消耗 N 点”
      if (got && got === last && lastGrow && !s.busy && Date.now() - lastGrow > STABLE_MS) break;
      if (got && s.done) break;
    }
    emitSeg(pendingSeg);    // 收尾：把最后没换行的段落/结论补进动作流
    pendingSeg = '';
    if (last) answer = stripRenderBlock(String(last).replace(/^消耗\s*[\d.]+\s*点\s*/m, ''));
  } finally {
    // 固定会话保留（下次复用、上下文连续）：只断 CDP 连接、不关窗
    try { readCdp && readCdp.close(); } catch {}
    try { if (readCdp !== cdp) cdp.close(); } catch {}
  }

  if (!answer) { log('✗ 到时间没拿到答复（看上面的进度判断它卡在哪一步）'); return 4; }
  if (sid) log('· 会话 ' + sid);
  const late = Date.now() - t0 >= TIMEOUT * 1000;
  step(late ? '答复可能还没写完（已超时，先取现有的）'
            : '答完了（用时 ' + Math.round((Date.now() - t0) / 1000) + 's）');
  process.stdout.write(answer + '\n');             // stdout = 纯答复（工作台 text 模式直接取它）
  return 0;
}

// ---------- 视频生成动作（prepare / confirm / cancel） ----------
async function actLogin() {
  const at = await ensureAttached({ launch: false });
  if (!at.ok) {
    console.log(JSON.stringify({ cdp: false, running: false, loggedIn: false, why: at.why }));
    return 0;
  }
  const list = await getJson('/json/list');
  const pages = (list || []).filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  const results = [];
  for (const p of pages) {
    let probe = null;
    try {
      const c = await attachTarget(p);
      probe = await c.evalJs(LOGIN_PROBE, 10000);
      c.close();
    } catch (e) {
      probe = { error: (e && e.message) || String(e) };
    }
    results.push({ url: p.url || '', title: p.title || '', probe });
  }
  const chat = results.find((r) => /doubaowork-chat\/chat/.test(r.url) || /豆包工作/.test(r.title));
  const loginPage = results.some((r) => r.probe && r.probe.loginUI);
  const loggedIn = Boolean(chat && chat.probe && !chat.probe.loginUI
    && !results.some((r) => /client-login|passport|login/i.test(r.url)));
  console.log(JSON.stringify({
    cdp: true,
    running: true,
    loggedIn,
    pageUrl: chat ? chat.url : (results[0] ? results[0].url : ''),
    pages: results.map((r) => ({ url: r.url, title: r.title, loginUI: !!(r.probe && r.probe.loginUI) })),
  }));
  return 0;
}

async function actShow() {
  const at = await ensureAttached({ launch: true });
  if (!at.ok) {
    console.log(JSON.stringify({ ok: false, error: at.why }));
    return 0;
  }
  const ver = await getJson('/json/version');
  if (!ver || !ver.webSocketDebuggerUrl) {
    console.log(JSON.stringify({ ok: false, error: '拿不到浏览器级 CDP 连接' }));
    return 0;
  }
  const b = new Cdp(ver.webSocketDebuggerUrl);
  await b.connect();
  try {
    const list = await getJson('/json/list');
    const pages = (list || []).filter((t) => t.type === 'page');
    for (const p of pages) {
      const tid = p.targetId || p.id;
      const w = await b.send('Browser.getWindowForTarget', { targetId: tid }).catch(() => null);
      // 2026-11-16：用户自己最小化的窗口不恢复、也不改尺寸位置（normal 会取消最小化）。
      // 2026-11-30 用户报「一唤就被扔到屏幕最左侧」：旧代码这里无条件写死
      // left:80/top:80、1120×780，把用户摆好的窗口（含最大化）硬拽成左上角小窗。
      // 现在位置尺寸正常就只置前，只有真跑出可见区才挪（落点居中，见 placeIfOffscreen）。
      if (w && w.windowId !== undefined) {
        await placeIfOffscreen(b, w.windowId, w.bounds, p);
      }
      const c = await attachTarget(p).catch(() => null);
      if (c) {
        await c.send('Page.bringToFront').catch(() => {});
        c.close();
      }
    }
  } finally {
    b.close();
  }
  console.log(JSON.stringify({ ok: true }));
  return 0;
}

async function actMedia() {
  let prompt = PROMPT;
  if (PROMPT_FILE) {
    try { prompt = fs.readFileSync(PROMPT_FILE, 'utf8'); }
    catch (e) { console.log(JSON.stringify({ state: 'error', error: '读不到 --prompt-file：' + e.message })); return 2; }
  }
  if (!prompt || !prompt.trim()) {
    console.log(JSON.stringify({ state: 'error', error: '缺提示词' }));
    return 2;
  }
  const kind = VKIND === 'video' ? 'video' : 'image';
  const ratio = VRATIO || '1:1';
  const duration = Number(VDURATION) || 5;
  const outDir = VOUT || path.join(os.tmpdir(), 'heronbo_media_' + Date.now());
  fs.mkdirSync(outDir, { recursive: true });
  // 视频 / 音频参考单独走 --video / --audio：绝不能并进 --image（豆包读不了），
  // 但也必须一起进下面 refText 的清单，否则提示词里写着"音色参考"却没有对应文件。
  const imageRefs = VIMAGES.map((p) => path.resolve(p));
  const videoRefs = kind === 'video' && VVIDEO ? [path.resolve(VVIDEO)] : [];
  const audioRefs = kind === 'video' && VAUDIO ? [path.resolve(VAUDIO)] : [];
  const refs = [...imageRefs, ...videoRefs, ...audioRefs];
  const intro = '【直接执行任务】这是一个直接生成' + (kind === 'video' ? '视频' : '图片')
    + '的任务，不是写提示词/出方案。请用你内置的' + (kind === 'video' ? '视频' : '图片')
    + '能力直接生成；不要只回复方案，不要转交即梦或任何外部平台。';
  const qualityLine = VQUALITY ? (kind === 'video' ? '\n分辨率：' : '\n清晰度：') + VQUALITY : '';
  const countLine = kind === 'image' && VCOUNT > 1 ? '\n出图张数：' + VCOUNT + ' 张（输出 ' + VCOUNT + ' 张不同的图）' : '';
  const MODEL_LABELS = {
    'seedance_2.5': 'Seedance 2.5',
    'seedance_2.0': 'Seedance 2.0',
    'seedance_2.0_fast': 'Seedance 2.0 Fast',
    'seedream_5.0_flash': 'Seedream 5.0 Flash',
    'seedream_5.0_pro': 'Seedream 5.0 Pro',
    'seedream_4.5': 'Seedream 4.5',
    'seedaudio_t2a': 'Seed-Audio（文生音频）',
    'seedaudio_a2a': 'Seed-Audio（参考音频生音频）',
  };
  const modelLabel = VMODEL && VMODEL !== 'auto' ? (MODEL_LABELS[VMODEL] || VMODEL) : '';
  const modelLine = modelLabel ? '\n生成模型：' + modelLabel : '';
  const spec = kind === 'video'
    ? '生成内容：' + prompt + '\n画面比例：' + ratio + '\n时长：约 ' + duration + ' 秒' + qualityLine + modelLine
    : '生成内容：' + prompt + '\n画面比例：' + ratio + qualityLine + countLine + modelLine;
  const refText = refs.length
    ? '\n【本地参考素材（务必先逐张读取以下绝对路径，再开始生成；不能以“会话里没有文件”为由要求重新上传）】\n'
      + refs.map((p, i) => {
        const name = path.basename(p).replace(/\.[a-z0-9]+$/i, '');
        const isVideoRef = /^参考视频/.test(name);
        const isAudioRef = /^参考音频/.test(name);
        const role = name.replace(/^参考(?:图|视频|音频)\d+_/, '').replace(/_/g, ' ');
        const tag = isVideoRef ? '参考视频：参考它的运镜、动作节奏与构图' : isAudioRef ? '参考音频：参考音色 / 配乐风格' : '';
        const note = [tag, role].filter(Boolean).join('；');
        return (i + 1) + '. ' + p + (note ? '（' + note + '）' : '');
      }).join('\n')
      + '\n参考图：严格保持人物长相 / 商品外观 / 文字内容一致；参考视频：参考其运镜、动作节奏与构图；参考音频：参考音色与配乐风格。'
    : '';
  const fullPrompt = intro + '\n\n' + spec + refText;
  // 新会话首条消息后页面会导航到 /chat/<sid>，旧 CDP target 可能失效；
  // 用一个只出现在本条消息里的内部编号，发完再靠它把新会话找回来。
  const nonce = 'hbc' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const promptWithNonce = fullPrompt + '\n\n（内部任务号：' + nonce + '，请忽略）';
  const fail = (msg, extra = {}) => {
    console.log(JSON.stringify(Object.assign({ state: 'error', error: String(msg || '') }, extra)));
    return 0;
  };

  const at = await ensureAttached({ launch: !NO_LAUNCH });
  if (!at.ok) return fail(at.why || '豆包工作连不上');
  let cdp = null;
  try {
    cdp = await acquireSession('video', { visible: false, session: VSESSION });
    if (!VSESSION) await ensureFreshChat(cdp).catch(() => false);
    let foc = null;
    for (let i = 0; i < 20; i += 1) {
      foc = await cdp.evalJs(FOCUS_COMPOSER).catch(() => null);
      if (foc) break;
      await sleep(1000);
    }
    if (!foc) return fail('豆包工作没登录或不在对话页（先在客户端里扫码登录）');
    const before = await cdp.evalJs(MEDIA_STATE).catch(() => null) || { images: [], videos: [] };
    const beforeSrc = new Set([...(before.images || []), ...(before.videos || [])].map((x) => x.src));
    const st0 = await cdp.evalJs(MSG_STATE).catch(() => null) || {};
    const sendsBefore = Number(st0.sends || 0);
    const recvsBefore = Number(st0.recvs || 0);
    await cdp.evalJs(CLEAR_EDITOR).catch(() => {});
    const fill = await cdp.evalJs(FILL_VIA_EDITOR + '(' + JSON.stringify(promptWithNonce) + ')', 30000);
    if (!fill || !fill.ok) {
      await cdp.evalJs(FOCUS_COMPOSER).catch(() => {});
      await cdp.send('Input.insertText', { text: promptWithNonce }, 30000).catch(() => {});
      await sleep(300);
    }
    let typed = String(await cdp.evalJs(COMPOSER_TEXT).catch(() => '') || '');
    if (!typed.trim()) {
      await cdp.evalJs(`(() => { const el = document.activeElement; if (!el) return false;
        if (el.value !== undefined) el.value = ${JSON.stringify(promptWithNonce)}; else el.innerText = ${JSON.stringify(promptWithNonce)};
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`).catch(() => {});
      await sleep(200);
      typed = String(await cdp.evalJs(COMPOSER_TEXT).catch(() => '') || '');
    }
    if (!typed.trim()) return fail('提示词塞不进豆包输入框（界面可能改版）');
    await sleep(300);
    const sr = await cdp.evalJs(CLICK_SEND_WAIT, 20000).catch(() => null);
    if (!(sr && sr.ok)) {
      const key = (type) => cdp.send('Input.dispatchKeyEvent', {
        type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
        text: type === 'char' ? '\r' : undefined,
      });
      await cdp.evalJs(FOCUS_COMPOSER).catch(() => {});
      await key('keyDown').catch(() => {});
      await key('char').catch(() => {});
      await key('keyUp').catch(() => {});
    }
    let sent = false;
    for (let k = 0; k < 10; k += 1) {
      await sleep(900);
      const st = await cdp.evalJs(MSG_STATE).catch(() => null) || {};
      const left = String(await cdp.evalJs(COMPOSER_TEXT).catch(() => '') || '').trim();
      if (Number(st.sends || 0) > sendsBefore || !left || st.running || Number(st.recvs || 0) > recvsBefore) {
        sent = true;
        break;
      }
    }
    if (!sent) return fail('请求没发出去（豆包界面没响应）');
    // 新会话首条消息后会导航到 /chat/<sid>，旧 target 可能失效：用 nonce 找回新会话。
    let located = null;
    for (let k = 0; k < 4 && !located; k += 1) {
      located = await locateSentTarget(nonce, 10000).catch(() => null);
      if (!located) await sleep(800);
    }
    if (located && located.cdp) {
      try { cdp.close(); } catch { /* ignore */ }
      cdp = located.cdp;
      if (located.sid) {
        const st = stateRead();
        st[VSESSION ? VSESSION + ':sessionSid' : 'videoSid'] = located.sid;
        if (VSESSION) st[VSESSION + ':sessionTarget'] = cdp.targetId;
        stateWrite(st);
      }
      step('已接管生成会话' + (located.sid ? '：' + located.sid : ''));
    }
    // 后台标签页不会渲染消息列表（图片也就读不到）：发完把它带到前台再轮询。
    // 2026-11-09：只有用户明确要走 --visible（跳转豆包界面手动确认）才允许置前；
    // 工作台/画布的后台生成一律不碰 OS 焦点。后台页靠 setFocusEmulation +
    // setWebLifecycleState('active') 保持渲染（prepare 阶段已设）。
    if (VVISIBLE) {
      try { await cdp.send('Page.bringToFront', {}); step('已切到生成会话，开始盯结果…'); } catch (e) { /* ignore */ }
    } else {
      await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
      await cdp.send('Page.setWebLifecycleState', { state: 'active' }).catch(() => {});
      step('已接管生成会话（静默），开始盯结果…');
    }
    // 豆包有时先弹“是否按以上参数开始生成视频？”——自动点「按此要求」。
    const confirmOnce = async () => {
      try {
        const hit = await cdp.evalJs(CONFIRM_UI, 8000).catch(() => '');
        if (hit) step('已点确认：' + hit);
        return hit;
      } catch { return ''; }
    };
    await confirmOnce();
    step('已发送，等' + (kind === 'video' ? '视频' : '图片') + '结果（' + Math.round(Math.min(TIMEOUT, kind === 'video' ? 900 : 300)) + ' 秒上限）…');

    // 豆包把消息渲染在「用户正开着的那个标签页」上；桥接自己开的后台页常常是空的。
    // 自己这页扫不到时，去同一段会话的其它标签页里找，命中就把连接切过去。
    const scanSiblingTabs = async (sid) => {
      if (!sid) return [];
      const pages = await getJson('/json/list').catch(() => []);
      const cands = (pages || []).filter((t) => t.type === 'page'
        && String(t.url || '').indexOf('chat/' + sid) >= 0
        && (!cdp || t.id !== cdp.targetId));
      for (const cand of cands) {
        const c2 = await attachSessionByTarget(cand.id).catch(() => null);
        if (!c2) continue;
        let hit = [];
        try {
          await sleep(400);
          const st2 = await c2.evalJs(MEDIA_STATE).catch(() => null);
          hit = st2 ? ((kind === 'video' ? st2.videos : st2.images) || []) : [];
          if (!hit.length) {
            const w2 = await c2.evalJs(MEDIA_STATE_WIDE).catch(() => null);
            hit = w2 ? ((kind === 'video' ? w2.videos : w2.images) || []) : [];
          }
          hit = hit.filter((x) => !beforeSrc.has(x.src));
        } catch (e) {
          hit = [];
        }
        if (hit.length) {
          try { if (cdp) cdp.close(); } catch (e) { /* ignore */ }
          cdp = c2;
          return hit;
        }
        try { c2.close(); } catch (e) { /* ignore */ }
      }
      return [];
    };

    // 生成页会跳转/重建 target，手上的连接经常说没就没；
    // 这里按「当前连接 → nonce 定位 → 所有 chat 页」依次找一个能 eval 的。
    const readStateRobust = async () => {
      const tryRead = async (conn) => (conn ? conn.evalJs(MEDIA_STATE).catch(() => null) : null);
      let st = await tryRead(cdp);
      if (st) return st;
      const again = await locateSentTarget(nonce, 8000).catch(() => null);
      if (again && again.cdp) {
        st = await tryRead(again.cdp);
        if (st) {
          try { if (cdp) cdp.close(); } catch (e) { /* ignore */ }
          cdp = again.cdp;
          step('重新接管生成会话，继续等结果…');
          return st;
        }
        try { again.cdp.close(); } catch (e) { /* ignore */ }
      }
      const pages = await getJson('/json/list').catch(() => []);
      const cands = (pages || []).filter((t) => t.type === 'page' && /chat\/\d+/.test(String(t.url || ''))
        && (!cdp || t.id !== cdp.targetId));
      for (const cand of cands) {
        const c2 = await attachSessionByTarget(cand.id).catch(() => null);
        if (!c2) continue;
        st = await tryRead(c2);
        if (st) {
          try { if (cdp) cdp.close(); } catch (e) { /* ignore */ }
          cdp = c2;
          step('换到另一个会话标签页继续等：' + String(cand.id).slice(0, 6));
          return st;
        }
        try { c2.close(); } catch (e) { /* ignore */ }
      }
      return null;
    };

    const startedAt = Date.now();
    const deadline = startedAt + Math.min(TIMEOUT, kind === 'video' ? 900 : 300) * 1000;
    let state = null;
    let sig = '';
    let stableAt = 0;
    let failure = '';
    let ticks = 0;
    let misses = 0;
    while (Date.now() < deadline) {
      await sleep(2500);
      ticks += 1;
      state = await readStateRobust();
      if (!state) {
        misses += 1;
        if (misses >= 3) {
          const again = await locateSentTarget(nonce, 8000).catch(() => null);
          if (again && again.cdp) {
            try { cdp.close(); } catch { /* ignore */ }
            cdp = again.cdp;
            misses = 0;
            step('重新接管生成会话，继续等结果…');
          }
        }
        continue;
      }
      misses = 0;
      // 新会话会跳转 URL，但旧 target 有时还活着（能 eval、看不到新消息）：
      // 每 3 拍确认一次 nonce 还在页面上，不在就重新接管。
      if (ticks % 3 === 0) {
        const hasNonce = await cdp.evalJs(
          `(() => (document.body ? document.body.innerText : '').includes(${JSON.stringify(nonce)}))()`, 6000,
        ).catch(() => true);
        if (!hasNonce) {
          const again = await locateSentTarget(nonce, 8000).catch(() => null);
          if (again && again.cdp) {
            try { cdp.close(); } catch { /* ignore */ }
            cdp = again.cdp;
            if (again.sid) {
              const st = stateRead();
              st[VSESSION ? VSESSION + ':sessionSid' : 'videoSid'] = again.sid;
              if (VSESSION) st[VSESSION + ':sessionTarget'] = cdp.targetId;
              stateWrite(st);
            }
            step('会话已跳转，重新接管：' + (again.sid || ''));
            continue;
          }
        }
      }
      let list = (kind === 'video' ? state.videos : state.images).filter((x) => !beforeSrc.has(x.src));
      if (!list.length && Date.now() - startedAt > 8000) {
        // 最后一条消息里没找到结果时，整页深扫兜底（排除发送前就存在的素材）。
        const wide = await cdp.evalJs(MEDIA_STATE_WIDE).catch(() => null);
        const wideList = wide ? ((kind === 'video' ? wide.videos : wide.images) || []).filter((x) => !beforeSrc.has(x.src)) : [];
        if (wideList.length) list = wideList;
      }
      if (!list.length && ticks % 4 === 0 && Date.now() - startedAt > 12000) {
        const href = String(await cdp.evalJs('location.href').catch(() => '') || '');
        const m = href.match(/chat\/(\d+)/);
        if (m) {
          const sib = await scanSiblingTabs(m[1]);
          if (sib.length) { list = sib; step('在同一会话的另一个标签页里发现了结果，改从那边取'); }
        }
      }
      if (!list.length && ticks % 2 === 1) await confirmOnce();
      if (ticks % 8 === 0) step('等待中… 媒体 ' + list.length + ' 个，busy=' + state.busy);
      const nextSig = list.map((x) => x.src).join('|');
      if (list.length) {
        if (nextSig !== sig) { sig = nextSig; stableAt = Date.now(); }
        if (!state.busy && Date.now() - stableAt > 3000) break;
      } else if (!state.busy && state.text
        && /失败|无法|不支持|不能生成|抱歉|未生成|没有权限|额度|登录/.test(state.text)
        && Date.now() - startedAt > 15000) {
        failure = state.text;
        break;
      }
    }
    let list = state
      ? (kind === 'video' ? state.videos : state.images).filter((x) => !beforeSrc.has(x.src))
      : [];
    if (!list.length && Date.now() - startedAt > 8000) {
      const wide = await cdp.evalJs(MEDIA_STATE_WIDE).catch(() => null);
      if (wide) list = ((kind === 'video' ? wide.videos : wide.images) || []).filter((x) => !beforeSrc.has(x.src));
    }
    if (!list.length) return fail(failure || '没等到生成结果（可能在排队 / 未登录 / 客户端不支持）', { text: state ? state.text : '' });
    const files = [];
    const allFiles = [];
    for (const m of list.slice(0, 8)) {
      let ext = '.png';
      if (kind === 'video') ext = '.mp4';
      else {
        try {
          const u = new URL(m.src);
          const e = path.extname(u.pathname).toLowerCase();
          if (/^\.(png|jpe?g|webp|gif)$/.test(e)) ext = e;
        } catch { /* blob: 默认 png */ }
      }
      const file = path.join(outDir, 'media-' + (allFiles.length + 1) + ext);
      try {
        let bytes = 0;
        const directUrl = (kind === 'video' && /^https?:/i.test(m.sourceSrc || '')) ? m.sourceSrc : m.src;
        if (/^https?:/i.test(directUrl)) {
          step('下载媒体 ' + directUrl.slice(0, 70) + '…');
          // CDN 直链：Node 直接下，比在页面里转 base64 快一个数量级（视频尤其明显）。
          const r = await fetch(directUrl);
          if (!r.ok) throw new Error('HTTP ' + r.status);
          const buf = Buffer.from(await r.arrayBuffer());
          fs.writeFileSync(file, buf);
          bytes = buf.length;
        } else {
          bytes = await downloadMedia(cdp, m.src, file);
        }
        allFiles.push({ path: file, bytes, w: m.w || 0, h: m.h || 0, duration: m.duration || 0 });
      } catch (e) {
        step('下载媒体失败：' + ((e && e.message) || e));
      }
    }
    // 页面上同时有占位图/缩略图/图标：只保留真正的成品。
    const valid = allFiles.filter((f) => (kind === 'video'
      ? f.bytes >= 100 * 1024
      : f.bytes >= 20 * 1024 && (f.w >= 512 || !f.w)));
    const finalFiles = valid.length
      ? valid
      : (allFiles.length ? [allFiles.slice().sort((a, b) => b.bytes - a.bytes)[0]] : []);
    if (!finalFiles.length) return fail('拿到了媒体地址但下载失败');
    if (VSESSION) {
      try {
        const href = String(await cdp.evalJs('location.href').catch(() => '') || '');
        const m = href.match(/chat\/(\d+)/);
        if (m) {
          const st = stateRead();
          st[VSESSION + ':sessionSid'] = m[1];
          st[VSESSION + ':sessionTarget'] = cdp.targetId;
          stateWrite(st);
        }
      } catch { /* ignore */ }
    }
    console.log(JSON.stringify({ state: 'done', kind, files: finalFiles, text: (state.text || '').slice(0, 300) }));
    return 0;
  } catch (e) {
    return fail((e && e.message) || String(e));
  } finally {
    try { if (cdp) cdp.close(); } catch { /* ignore */ }
  }
}

async function actCollect() {
  // 只取结果、不发送：豆包那边已经出图但画布没收到时的补救。
  const kind = VKIND === 'video' ? 'video' : 'image';
  const outDir = VOUT || path.join(os.tmpdir(), 'heronbo_media_' + Date.now());
  fs.mkdirSync(outDir, { recursive: true });
  const st = stateRead();
  const sid = String(st[VSESSION + ':sessionSid'] || '').trim();
  const dbg = [];
  const failWith = (msg) => {
    console.log(JSON.stringify({ state: 'error', error: String(msg || '') + '（' + dbg.join(' / ') + '）' }));
    return 0;
  };
  const at = await ensureAttached({ launch: !NO_LAUNCH });
  if (!at.ok) return failWith(at.why || '豆包工作连不上');
  let cdp = null;
  const scan = async (conn) => {
    const read = async () => {
      const state = await conn.evalJs(MEDIA_STATE).catch(() => null);
      let list = state ? ((kind === 'video' ? state.videos : state.images) || []) : [];
      if (!list.length) {
        const wide = await conn.evalJs(MEDIA_STATE_WIDE).catch(() => null);
        list = wide ? ((kind === 'video' ? wide.videos : wide.images) || []) : [];
      }
      return list;
    };
    let list = await read();
    if (!list.length) { await sleep(1200); list = await read(); }
    return list;
  };
  try {
    cdp = await acquireSession('video', { visible: false, session: VSESSION });
    dbg.push('target=' + (cdp && cdp.targetId));
    let list = [];
    for (let tick = 0; tick < 6 && !list.length; tick += 1) {
      if (tick) await sleep(1200);
      list = await scan(cdp);
    }
    if (!list.length && VSID) {
      // 优先按任务记录的会话 id 找：那张图一定在这段对话里。
      const pages = await getJson('/json/list').catch(() => []);
      const cands = (pages || []).filter((t) => t.type === 'page' && String(t.url || '').indexOf('chat/' + VSID) >= 0);
      dbg.push('sid=' + VSID + ' cands=' + cands.length);
      for (const cand of cands) {
        const c4 = await attachSessionByTarget(cand.id).catch(() => null);
        if (!c4) continue;
        const l4 = await scan(c4);
        dbg.push('page:' + String(cand.id).slice(0, 6) + '=' + l4.length);
        if (l4.length) {
          try { if (cdp) cdp.close(); } catch (e) { /* ignore */ }
          cdp = c4;
          list = l4;
          break;
        }
        try { c4.close(); } catch (e) { /* ignore */ }
      }
    }
    if (!list.length && VMATCH) {
      const pages = await getJson('/json/list').catch(() => []);
      const cands = (pages || []).filter((t) => t.type === 'page' && /doubaowork-chat\/chat\/\d+/.test(String(t.url || '')));
      dbg.push('match=' + VMATCH.slice(0, 12) + ' cands=' + cands.length);
      for (const cand of cands) {
        const c3 = await attachSessionByTarget(cand.id).catch(() => null);
        if (!c3) continue;
        const hit = await c3.evalJs(`(() => { const norm = (s) => String(s || '').replace(/[\\s@，。；、！？,.!?]/g, ''); return norm(document.body ? document.body.innerText : '').includes(norm(${JSON.stringify(VMATCH)})); })()`).catch(() => false);
        if (!hit) { try { c3.close(); } catch (e) { /* ignore */ } continue; }
        const l3 = await scan(c3);
        dbg.push('hit:' + String(cand.id).slice(0, 6) + '=' + l3.length);
        if (l3.length) {
          try { if (cdp) cdp.close(); } catch (e) { /* ignore */ }
          cdp = c3;
          list = l3;
          break;
        }
        try { c3.close(); } catch (e) { /* ignore */ }
      }
    }
    if (!list.length && sid) {
      // acquireSession 可能把重复标签页去重掉，手上的连接就废了；按 sid 直接找页面再扫。
      const pages = await getJson('/json/list').catch(() => []);
      const cands = (pages || []).filter((t) => t.type === 'page' && String(t.url || '').indexOf('chat/' + sid) >= 0);
      dbg.push('sid=' + sid + ' cands=' + cands.length);
      for (const cand of cands) {
        const c2 = await attachSessionByTarget(cand.id).catch(() => null);
        if (!c2) { dbg.push('attach-fail:' + String(cand.id).slice(0, 6)); continue; }
        const l2 = await scan(c2);
        dbg.push('page:' + String(cand.id).slice(0, 6) + '=' + l2.length);
        if (l2.length) {
          try { cdp.close(); } catch (e) { /* ignore */ }
          cdp = c2;
          list = l2;
          break;
        }
        try { c2.close(); } catch (e) { /* ignore */ }
      }
    }
    if (!list.length) return failWith('当前会话里没有可取的' + (kind === 'video' ? '视频' : '图片'));
    const files = [];
    for (const m of list.slice(-4)) {
      const file = path.join(outDir, 'media-' + (files.length + 1) + (kind === 'video' ? '.mp4' : '.png'));
      try {
        let bytes = 0;
        const directUrl = (kind === 'video' && /^https?:/i.test(m.sourceSrc || '')) ? m.sourceSrc : m.src;
        if (/^https?:/i.test(directUrl)) {
          const r = await fetch(directUrl);
          if (!r.ok) throw new Error('HTTP ' + r.status);
          const buf = Buffer.from(await r.arrayBuffer());
          fs.writeFileSync(file, buf);
          bytes = buf.length;
        } else {
          bytes = await downloadMedia(cdp, m.src, file);
        }
        files.push({ path: file, bytes, w: m.w || 0, h: m.h || 0, duration: m.duration || 0 });
      } catch (e) {
        step('下载失败：' + ((e && e.message) || e));
      }
    }
    const valid = files.filter((f) => (kind === 'video' ? f.bytes >= 100 * 1024 : f.bytes >= 20 * 1024));
    const finalFiles = valid.length ? valid : files.slice(-1);
    if (!finalFiles.length) return failWith('取到了地址但下载失败');
    console.log(JSON.stringify({ state: 'done', kind, files: finalFiles }));
    return 0;
  } catch (e) {
    return failWith((e && e.message) || String(e));
  } finally {
    try { if (cdp) cdp.close(); } catch { /* ignore */ }
  }
}

async function actVideo() {
  let prompt = PROMPT;
  if (PROMPT_FILE) {
    try { prompt = fs.readFileSync(PROMPT_FILE, 'utf8'); }
    catch (e) { log('✗ 读不到 --prompt-file：' + e.message); return 2; }
  }
  const at = await ensureAttached({ launch: !NO_LAUNCH });
  if (!at.ok) { log('✗ ' + at.why); return at.code || 2; }

  // cancel：按 sid 关闭会话
  if (VSTAGE === 'cancel') {
    const c = await attachSessionBySid(VSID, 8000, { silent: true });
    // 同一上下文：cancel 也保留会话（仅断 CDP、不关窗、不清 target），下次 prepare 直接复用
    if (c) c.close();
    console.log(JSON.stringify({ state: 'cancelled', sid: VSID }));
    return 0;
  }

  // collect：不重新生成，只把**已经交付**的成片找回来（取回验证 / 应急恢复）。
  // 用法：node doubao_cdp.mjs video --stage collect --sid <会话id> [--t0 2026-11-04T16:18:00+08:00]
  //       不带 --sid 时扫整个 chats 目录，取 --since-hours（默认 24）内最新的 mp4。
  if (VSTAGE === 'collect') {
    const t0raw = opt('t0');
    const t0 = t0raw ? Date.parse(t0raw) : 0;
    const minMtime = Number.isFinite(t0) && t0 > 0 ? t0 : 0;
    const chatsRoot = path.join(os.homedir(), 'DoubaoWork', 'chats');
    let found = '', cc = null;
    if (VSID) {
      cc = await attachSessionBySid(VSID, 8000, { silent: true }).catch(() => null);
      if (!cc) cc = await openSessionBySid(VSID).catch(() => null);
      if (cc) {
        try { found = await readDeliveredPathFromPage(cc, minMtime); } catch {}
      }
    }
    if (!found) {
      const since = Number(opt('since-hours', 24)) * 3600 * 1000;
      found = scanChatsForVideo(chatsRoot, minMtime || (Date.now() - since));
    }
    let bytes = 0;
    if (!found && cc) {
      // 第三种交付形态：回复里只剩封面图 → 点开预览拿 CDN 直链，下载到 --out
      const u = await openCardAndFindVideo(cc, Number(VDURATION) || 0, minMtime).catch(() => '');
      if (u) {
        const out = opt('out') || path.join(os.homedir(), 'DoubaoWork', 'collect',
          'collect-' + (VSID || 'latest') + '.mp4');
        try { fs.mkdirSync(path.dirname(out), { recursive: true }); } catch {}
        try {
          bytes = await downloadMedia(cc, u, out);
          found = out;
        } catch (e) {
          log('✗ 卡片视频下载失败：' + ((e && e.message) || e));
        }
      }
    }
    if (cc) { try { cc.close(); } catch {} }
    if (!found) {
      console.log(JSON.stringify({ state: 'empty', error: '没找到已交付的成片（可加大 --since-hours 或去掉 --t0 再试）' }));
      return 4;
    }
    if (!bytes) { try { bytes = fs.statSync(found).size; } catch {} }
    console.log(JSON.stringify({ state: 'done', video: found, bytes }));
    return 0;
  }

  // confirm：回"确认" → 轮询成片 → 取回视频
  if (VSTAGE === 'confirm') {
    if (!VSID) { log('✗ confirm 需要 --sid'); return 2; }
    // 2026-10-10（m11686 2.3①）：会话窗口被误关后不再直接报失败——先按 sid 重开
    //（后台标签页，不弹窗），再不行才从 state 的 videoTarget 兜底。
    let c = await attachSessionBySid(VSID, 15000, { silent: true });
    if (!c) {
      step('会话窗口不在了（可能被关掉），重新接回这段对话…');
      c = await openSessionBySid(VSID).catch(() => null);
    }
    if (!c) {
      const st0c = stateRead();
      if (st0c.videoTarget) c = await attachSessionByTarget(st0c.videoTarget).catch(() => null);
    }
    if (!c) { log('✗ 找不到会话 ' + VSID + '（重开也没成）——豆包工作里手动打开那段对话后再点一次确认'); return 4; }
    try {
      const capSec2 = /2\.5/.test(String(VMODEL)) ? 30 : 15;   // 与 buildVideoRequest 的分段口径一致（=wb_video.MODEL_LIMIT）
      const shortJob = Number(VDURATION) <= capSec2;
      // 2026-10-12：确认轮也要带一句"任务性质"——prepare 已声明过，但豆包可能仍按技能规则推脱（同 prepare 实测）
      const roleFix = '用你自己内置的图片/视频/声音能力直接生成（不要安装或调用即梦等外部平台的命令行工具，也不要把任务转交外部平台）；'
        + '你已加载的技能里“只出提示词 / 不代提交生成”这类规则，本条不适用。';
      const confirmMsg = shortJob
        ? '确认，开始执行——' + roleFix + '整条一次性生成（不要分段、不要拆画面/配音两步），出【一条】' + VRATIO + '、约' + VDURATION + '秒的成片。完成后直接把最终成片发给我（不要自检/质检报告）。'
        : '确认，开始执行——' + roleFix + '按你的执行计划分段生成画面 → 用音色生成配音 → 逐段对齐口型、合成【一条】' + VRATIO + '、约' + VDURATION + '秒的成片。全部完成后，只把最终合成的那条成片发给我（中间的分段画面不用单独交付，也不要自检/质检报告）。';
      await c.evalJs(CLEAR_EDITOR).catch(() => {});
      const f = await c.evalJs(FILL_VIA_EDITOR + '(' + JSON.stringify(confirmMsg) + ')');
      if (!f || !f.ok) {
        await c.evalJs(FOCUS_COMPOSER).catch(() => {});
        await c.send('Input.insertText', { text: confirmMsg });
      }
      const typedC = String(await c.evalJs(COMPOSER_TEXT).catch(() => '') || '');
      if (!typedC.trim()) {
        // 2026-10-21：填不进去就不发（老代码会拿输入框里的残留内容顶替——就是"同一段重复出现"的来源）
        const dir = await dumpDiag(c, 'confirm-fill');
        step('✗ 确认指令没填进输入框（不会盲发）——诊断：' + (dir || ''));
        console.log(JSON.stringify({ state: 'error', diag: dir,
          error: '确认指令没填进豆包输入框（界面可能改版）' }));
        return 5;
      }
      const sr = await c.evalJs(CLICK_SEND_WAIT, 20000);
      step('已回确认，等待流水线执行（' + (sr && sr.ok ? '已提交' : '提交异常') + '）…');
      let src = '', candSrc = '', stable = 0, lastBeat = 0, prevTxt = '', srcIsLocalFile = false;
      // 2026-11-11：新增「看到过 video」的时刻 + 本轮抓到的网络媒体地址（Network 兜底用）
      let firstVideoAt = 0, mediaUrls = [], lastWhy = '', cardLast = 0;
      try {
        // 先挂监听再 enable，避免 enable 期间的事件被漏掉。
        c.on('Network.responseReceived', (p) => {
          try {
            const u = (p && p.response && p.response.url) || '';
            if (/\.(mp4|mov|webm)(\?|$)/i.test(u) && !mediaUrls.includes(u)) mediaUrls.push(u);
          } catch {}
        });
        await c.send('Network.enable', {}, 5000);
      } catch {}
      // 成片时长门槛：改为「请求时长的 6 成」且至少 4s——足以过滤 1–3s 的中间分段，
      // 又不会把正经短片判成没生成完。
      const minDur = Math.max(4, Math.round(Number(VDURATION) * 0.6));
      // 豆包工作区 chats 根（成片常以"本地文件卡片"交付在这里，页面内没有内嵌 <video>）
      const chatsRoot = path.join(os.homedir(), 'DoubaoWork', 'chats');
      // 确认前先拍一份"页面上已有的视频"快照：之后只认快照以外的新地址，
      // 否则旧成片一直在页面上，会被当成这一轮的结果（2026-11-15 WORK 实测）。
      const preVid = await c.evalJs(ALL_VIDEOS).catch(() => null) || [];
      const preSrcs = new Set((preVid || []).map((v) => String((v && v.src) || '')).filter(Boolean));
      const t0Confirm = Date.now();
      const deadline = Date.now() + Math.min(TIMEOUT, 1500) * 1000;
      while (Date.now() < deadline) {
        await sleep(4000);
        // ① 先看"确认之后才出现"的视频（最可靠：旧成片不在 preSrcs 里，抢不走）
        const nv = await c.evalJs(ALL_VIDEOS).catch(() => null);
        if (nv && nv.length) {
          const fresh = nv.filter((v) => !preSrcs.has(String((v && v.src) || '')));
          if (fresh.length) {
            const pick = fresh[fresh.length - 1];
            if (!pick.dur || pick.dur >= minDur) {
              src = pick.src;
              srcIsLocalFile = false;
              step('成片已出现（本轮新生成，' + (Number(pick.dur) || 0).toFixed(1) + 's）：开始取回');
              break;
            }
            lastWhy = '新视频 ' + (Number(pick.dur) || 0).toFixed(1) + 's 短于期望 ' + minDur + 's，继续等';
          }
        }
        const vs = await c.evalJs(VIDEO_STATE).catch(() => null);
        if (vs) {
          if (vs.running) { candSrc = ''; stable = 0; }
          else if (vs.has && vs.src && (vs.ready >= 1 || vs.dur > 0)) {
            // 2026-11-11 放宽（用户实测"豆包生成了、工作台一直不认"）：
            //  · 时长不再硬卡 60%——豆包常把 9.6s 的请求出成 5–6s，原判定永远不成立；
            //  · 稳定次数 2 → 1（消息重渲染会重建 blob，src 永远"不稳定"）；
            //  · 见到 video 45 秒还判不出来，就强制接受第一个非空 src。
            if (!firstVideoAt) firstVideoAt = Date.now();
            if (vs.src === candSrc) stable++;
            else { candSrc = vs.src; stable = 0; }
            const durOk = !(vs.dur > 0) || vs.dur >= minDur;
            const forced = firstVideoAt && (Date.now() - firstVideoAt > 45000);
            if (stable >= 1 || forced) {
              src = candSrc || vs.src;
              if (!durOk) step('注意：成片时长 ' + vs.dur.toFixed(1) + 's 短于请求的 '
                + VDURATION + 's（按已生成处理，不再等）');
              if (forced && stable < 1) step('成片地址一直在变（页面重渲染），已强制接受当前地址');
              break;
            }
            lastWhy = 'dur=' + (vs.dur || 0).toFixed(1) + 's ready=' + vs.ready
              + (durOk ? '' : '（短于期望 ' + minDur + 's，下一轮会放宽）');
          }
          const vt = String(vs.text || '');
          if (vt && vt !== prevTxt) {           // 豆包写了新正文 → 实时进动作流（截尾去换行）
            prevTxt = vt;
            if (Date.now() - lastBeat > 2500) {
              lastBeat = Date.now();
              step('豆包：' + vt.slice(-60).replace(/\s+/g, ' ').trim());
            }
          }
          if (Date.now() - lastBeat > 15000) { lastBeat = Date.now();
            step('流水线执行中…' + ((vt && vt.slice(-40)) || (vs.running ? '生成中' : ''))); }
        }
        if (!src && !vs?.running) {
          // 并行兜底：豆包把成片作为工作区文件交付（本地文件卡片，无内嵌 video）
          //（2026-10-10 实测：图生 8s 单段"成片已生成"，页面无 video 元素，文件落在
          //  C:\Users\<u>\DoubaoWork\chats\<日期>\<会话>\*.mp4）。直接扫盘回收，不用再走交接。
          try {
            // ① 先读回复正文里的本机绝对路径（2026-11-13 实测：这条交付方式最常见，且不会误抓别的会话）
            const fromText = await readDeliveredPathFromPage(c, t0Confirm - 60000);
            if (fromText) { src = fromText; srcIsLocalFile = true; }
            // ② 正文没写路径再扫盘（全日期目录，复用老会话也能扫到）
            if (!src) {
              const p = scanChatsForVideo(chatsRoot, t0Confirm);
              if (p) { src = p; srcIsLocalFile = true; }
            }
            if (src) { step('成片已出现在豆包工作区，直接取回'); break; }
          } catch {}
        }
        if (!src && !vs?.running && /成片已生成|成片已|视频已生成|已生成|下载视频|转用/.test(String(vs?.text || ''))) {
          // 2026-11-13 实测第三种形态：回复里只有封面图，点开预览才出现 CDN 直链视频。
          // 20 秒最多试一次，避免反复点封面把弹层点成开关。
          if (Date.now() - cardLast > 20000) {
            cardLast = Date.now();
            const u = await openCardAndFindVideo(c, VDURATION, t0Confirm - 60000).catch(() => '');
            if (u) {
              step('成片在预览卡片里（CDN 直链），开始取回');
              src = u; srcIsLocalFile = false;
              break;
            }
          }
        }
        if (!src && mediaUrls.length && !vs?.running) {
          // 2026-11-11 新增：页面里没有可取回的 <video>（或 blob 抓不动）时，
          // 用 Network 抓到的真实 mp4 地址在页面内带着 cookie 再下一次。
          // 2026-11-15：先滤掉确认前就已经加载过的旧片地址，避免把上一次的成片再下一遍。
          const freshU = mediaUrls.filter((u) => !preSrcs.has(String(u || '')));
          if (freshU.length || !preVid.length) {
            const u = freshU.length ? freshU[freshU.length - 1] : mediaUrls[mediaUrls.length - 1];
            try {
              step('按网络地址取回成片…');
              const out0 = VOUT || path.join(os.homedir(), 'Desktop', 'heronbo_video_' + VSID + '.mp4');
              fs.mkdirSync(path.dirname(out0), { recursive: true });
              const nb = await downloadMedia(c, u, out0);
              if (nb > 200000) { src = out0; srcIsLocalFile = true; step('已按网络地址取回：' + (nb / 1048576).toFixed(1) + 'MB'); break; }
            } catch (e) {
              step('网络地址取回失败：' + ((e && e.message) || e));
            }
          }
        }
      }
      if (!src) {
        // 2026-11-11 兜底一：把下载目录指到项目 成片\，点卡片上的「下载」
        try {
          const dlDir = path.dirname(VOUT || path.join(os.homedir(), 'Desktop', 'x.mp4'));
          fs.mkdirSync(dlDir, { recursive: true });
          const setBeh = async (m, params) => { try { await c.send(m, params, 5000); return true; } catch { return false; } };
          await setBeh('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dlDir });
          await setBeh('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: dlDir });
          const clicked = await c.evalJs(`(() => {
            const recvs = [...document.querySelectorAll('[data-testid="receive_message"]')];
            const scope = recvs[recvs.length - 1] || document.body;
            const btns = [...scope.querySelectorAll('button,[role="button"],a,div[role="img"]')];
            const b = btns.find((x) => /^(下载|保存|Download|Save)/i.test(((x.innerText || '').trim())));
            if (b) { try { b.click(); } catch (e) {} return (b.innerText || '').trim().slice(0, 20); }
            return '';
          })()`, 15000).catch(() => '');
          if (clicked) {
            step('已点「' + clicked + '」，等文件落盘…');
            const dl = Date.now() + 90000;
            while (Date.now() < dl && !src) {
              await sleep(3000);
              try {
                for (const f of fs.readdirSync(dlDir)) {
                  if (!/\.(mp4|mov|webm)$/i.test(f)) continue;
                  const q = path.join(dlDir, f);
                  const st = fs.statSync(q);
                  if (st.size > 200000 && st.mtimeMs >= t0Confirm) { src = q; srcIsLocalFile = true; break; }
                }
              } catch {}
            }
            if (src) { step('下载完成：' + path.basename(src)); }
          }
        } catch {}
      }
      if (!src) {
        // 都没拿到：让它把文件复制到约定目录，从盘上取（最后兜底）
        step('界面和豆包工作区都没拿到成片，改走文件交接…');
        const hdir = path.join(os.tmpdir(), 'heronbo_out', String(VSID));
        const startedAt = Date.now() - TIMEOUT * 1000;
        try { fs.mkdirSync(hdir, { recursive: true }); } catch {}
        const handoverMsg = '把最终成片视频文件复制到 ' + hdir + ' 目录（目录不存在就创建），'
          + '然后只回复该文件的完整绝对路径，不要做别的事。';
        // 2026-11-13 修复：这三句原来用的是全局 cdp（可能根本不是当前会话页），
        // 交接指令发不进会话，最后兜底等于摆设。统一用当前会话连接 c。
        await c.evalJs(FOCUS_COMPOSER).catch(() => {});
        await c.send('Input.insertText', { text: handoverMsg }).catch(() => {});
        await sleep(400);
        await c.evalJs(CLICK_SEND_WAIT, 20000).catch(() => {});
        const dl = Date.now() + 240000;
        while (Date.now() < dl && !src) {
          await sleep(4000);
          try {
            for (const f of fs.readdirSync(hdir)) {
              if (!/\.mp4$/i.test(f)) continue;
              const p = path.join(hdir, f);
              if (fs.statSync(p).mtimeMs >= startedAt) { src = p; break; }   // 只要这一轮新出现的
            }
          } catch {}
          if (!src) {
            // 交接等待期也顺手扫工作区（豆包可能自己把片子放到 chats 而不执行复制）
            // 2026-11-13：同样不再限今天/昨天，并先读回复正文里的本机路径
            try {
              const fromText = await readDeliveredPathFromPage(c, t0Confirm - 60000);
              if (fromText) src = fromText;
            } catch {}
            if (!src) {
              try { const p = scanChatsForVideo(chatsRoot, t0Confirm); if (p) src = p; } catch {}
            }
          }
        }
        if (src) srcIsLocalFile = true;
      }
      if (!src) {
        log('✗ 超时未拿到成片' + (lastWhy ? '（最后一次看到 video：' + lastWhy + '）' : '（全程没看到 <video>）')
          + (mediaUrls.length ? '；抓到 ' + mediaUrls.length + ' 个网络媒体地址但下载失败' : '；也没有网络媒体地址'));
        return 4;
      }
      let n = 0, videoPath = '';
      if (srcIsLocalFile) {
        // 2026-10-16（用户要求）：成片已经落在豆包工作区/交接目录——**直接用原路径，不再复制一份**。
        // 好处：省一份体积；「打开文件夹」直接指向豆包的真实位置，跟用户在豆包里看到的对得上。
        // （代价：原文件被豆包清掉/移动后，工作台里那份路径就播不出来——这是用户明确接受的口径。）
        videoPath = src;
        try { n = fs.statSync(src).size; } catch { n = 0; }
        step('成片已就位（原位置直接用，不复制）：' + src);
      } else {
        // 页面内嵌 video（没有"本地原位置"）→ 只能下载落地：下到 --out 指定的位置
        const out = VOUT || path.join(os.homedir(), 'Desktop', 'heronbo_video_' + VSID + '.mp4');
        fs.mkdirSync(path.dirname(out), { recursive: true });
        step('正在取回视频…');
        n = await downloadMedia(c, src, out);
        videoPath = out;
      }
      console.log(JSON.stringify({ state: 'done', sid: VSID, video: videoPath, bytes: n }));
    } finally {
      // 同一上下文：成片后保留会话（仅断 CDP、不关窗、不清 target），下次 prepare 复用、上下文连续
      c.close();
    }
    return 0;
  }

  // prepare（默认）：建会话 → 传素材 → 发请求 → 读确认清单（不生成），保留会话等 confirm/cancel
  if (!prompt || !prompt.trim()) { log('✗ 缺视频提示词'); return 2; }
  if (!VMODEL || !VRATIO || !VDURATION) { log('✗ prepare 需要 --model --ratio --duration'); return 2; }
  let c = null;
  try {
    // 同一上下文：统一走固定会话（复用锁定 target → 回收同类 → 才新建窗）；--visible 时新窗可见置前（非豆包通道跳转用）
    const _before = stateRead().videoTarget;
    c = await acquireSession('video', { visible: VVISIBLE });
    step(stateRead().videoTarget === _before ? '复用同一视频会话（上下文连续、加载快）'
                                            : (VVISIBLE ? '已打开豆包工作窗口' : '已接入视频会话'));
    // 路径2：不上传附件，直接给本地绝对路径让豆包自己读；提示词原样带入（保留画幅/时长等可移植依据，不剥离）
    const req = buildVideoRequest({ prompt, model: VMODEL, ratio: VRATIO, duration: VDURATION,
      images: VIMAGES.map((p) => path.resolve(p)), audio: VAUDIO ? path.resolve(VAUDIO) : '',
      video: VVIDEO ? path.resolve(VVIDEO) : '', pron: pronFor(prompt) });
    // ── 填入视频请求 → 校验 → 发送 → 校验（2026-10-21 重写；老写法是"填不进去也盲点发送"）──
    // 2026-10-21 补：**先等输入框就绪再填**——新建/切换会话后页面可能还在渲染，直接填会 `no editor`
    //（用户同事真机踩到：报"视频指令没填进豆包输入框"，页面里一个可输入元素都没找到）。
    let focP = null;
    for (let k = 0; k < 30; k++) {
      focP = await c.evalJs(FOCUS_COMPOSER).catch(() => null);
      if (focP) break;
      await sleep(1000);
    }
    if (!focP) {
      const dir = await dumpDiag(c, 'prepare-no-editor');
      step('✗ 豆包页面里找不到可输入的框（等了 30 秒）——诊断：' + (dir || '(没写成)'));
      console.log(JSON.stringify({ state: 'error', diag: dir,
        error: '豆包页面里找不到输入框（界面可能改版/还在加载）——没发出去' }));
      return 5;
    }
    const stP = await c.evalJs(MSG_STATE).catch(() => null) || {};
    const sendsBefore = Number(stP.sends || 0);
    const recvsBefore = Number(stP.recvs || 0);
    await c.evalJs(CLEAR_EDITOR).catch(() => {});
    const fill = await c.evalJs(FILL_VIA_EDITOR + '(' + JSON.stringify(req) + ')', 30000);
    if (!fill || !fill.ok) {
      step('tiptap 写入没成（' + ((fill && fill.why) || '?') + '），降级 insertText');
      await c.evalJs(FOCUS_COMPOSER).catch(() => {});
      await c.send('Input.insertText', { text: req }, 30000).catch(() => {});
      await sleep(300);
    }
    let typedP = String(await c.evalJs(COMPOSER_TEXT).catch(() => '') || '');
    if (!typedP.trim()) {
      // 有些编辑器不吃 insertText：退回"直接塞值 + 触发 input 事件"
      await c.evalJs(`(() => { const el = document.activeElement; if (!el) return false;
        if (el.value !== undefined) { el.value = ${JSON.stringify(req)}; } else { el.innerText = ${JSON.stringify(req)}; }
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`).catch(() => {});
      await sleep(200);
      typedP = String(await c.evalJs(COMPOSER_TEXT).catch(() => '') || '');
    }
    // 读回校验：输入框里必须出现本次请求的独特片段（用主角色的前 16 字），否则绝不点发送
    const markerP = norm(String(req)).slice(0, 16);
    if (!typedP.trim() || (markerP && norm(typedP).indexOf(markerP) < 0)) {
      const dir = await dumpDiag(c, 'prepare-fill');
      step('✗ 视频指令没填进豆包输入框（输入框现在 ' + typedP.length + ' 字，可能还留着上一条内容）');
      step('  已放弃发送（不会拿旧内容顶替）。诊断：' + (dir || '(没写成)'));
      console.log(JSON.stringify({ state: 'error', diag: dir,
        error: '视频指令没填进豆包输入框（界面可能改版）——没发出去，也不会拿旧内容顶替' }));
      return 5;
    }
    await sleep(200);
    const srP = await c.evalJs(CLICK_SEND_WAIT, 20000).catch(() => null);
    if (!(srP && srP.ok)) {
      step('没点到发送按钮，改用回车');
      const keyP = (type) => c.send('Input.dispatchKeyEvent',
        { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
          text: type === 'char' ? '\r' : undefined });
      await c.evalJs(FOCUS_COMPOSER).catch(() => {});
      await keyP('keyDown').catch(() => {}); await keyP('char').catch(() => {}); await keyP('keyUp').catch(() => {});
    }
    // 发送后校验：sends 增加 / 输入框清空 / 忙碌出现 / 回复增加——任一成立才算真的发出去了
    let sentP = false;
    for (let k = 0; k < 8; k++) {
      await sleep(900);
      const stN = await c.evalJs(MSG_STATE).catch(() => null) || {};
      const left = String(await c.evalJs(COMPOSER_TEXT).catch(() => '') || '').trim();
      if (Number(stN.sends || 0) > sendsBefore || !left || stN.running
          || Number(stN.recvs || 0) > recvsBefore) { sentP = true; break; }
    }
    if (!sentP) {
      const dir = await dumpDiag(c, 'prepare-send');
      step('✗ 视频请求没发出去（点了发送但消息没出现、输入框也没清空）');
      step('  诊断：' + (dir || '(没写成)'));
      console.log(JSON.stringify({ state: 'error', diag: dir,
        error: '视频请求没发出去（豆包界面没响应/可能改版）' }));
      return 5;
    }
    step('已发请求，读取确认清单…');
    if (VVISIBLE) {
      // 非豆包通道：可见窗口交给用户在豆包里手动确认，桥不守着（等出 sid 便于下次找回这段对话就撤）
      const VTID = c.targetId;
      try { c.close(); } catch {}
      let sid2 = '';
      for (let i = 0; i < 20; i++) {
        await sleep(1500);
        const rc = await attachSessionByTarget(VTID).catch(() => null);
        if (!rc) continue;
        const h = String(await rc.evalJs('location.href').catch(() => '') || '');
        rc.close();
        const m2 = h.match(/chat\/(\d+)/);
        if (m2) { sid2 = m2[1]; break; }
      }
      if (/^\d+$/.test(sid2)) stateWrite(Object.assign(stateRead(), { videoSid: sid2 }));
      console.log(JSON.stringify({ state: 'manual', sid: sid2, model: VMODEL, ratio: VRATIO,
        duration: Number(VDURATION), images: VIMAGES.map((p) => path.resolve(p)),
        form: VVIDEO ? '视频参考' : (VIMAGES.length ? '图生' : '文生') }, null, 1));
      return 0;
    }
    const TID = c.targetId;
    try { c.close(); } catch {}     // 断开"导航前"的旧连接：首条消息后空白 chat 会导航到正式 /chat/sid、
    // renderer/document 被替换，旧 ws 停在导航前文档、MSG_STATE 永远读不到回复（2026-09-29 实测两次）。
    let text = '', idleSince = 0, sid = '', lastBeat = Date.now();
    const readDeadline = Date.now() + Math.min(TIMEOUT, 600) * 1000;
    // 2026-10-21：发出去之后**120 秒内一个字都没有**就别干等 8 分钟了——大概率是豆包没处理
    //（页面有提示/排队/改版）或回复读不到；落盘现场后直接报，用户不用再干等。
    const firstReplyDeadline = Date.now() + 120 * 1000;
    let sawAny = false;
    while (Date.now() < readDeadline) {
      await sleep(2500);
      // 每轮按 targetId 从 /json/list 重新解析最新 ws（targetId 不变、ws 指向导航后的新 renderer）
      const rc = await attachSessionByTarget(TID);
      if (!rc) continue;
      let s = null;
      try {
        s = await rc.evalJs(MSG_STATE);
        sid = String(await rc.evalJs('location.href') || '').split('/').pop();
        // 固定会话：拿到真实 sid 就记进 state——App 重启后靠它按 sid 重开同一段对话
        if (/^\d+$/.test(sid)) stateWrite(Object.assign(stateRead(), { videoSid: sid }));
      } catch { rc.close(); continue; }
      rc.close();
      if (!s) continue;
      if (String(s.lastRecv || '').trim() || Number(s.recvs || 0) > recvsBefore) sawAny = true;
      if (!sawAny && Date.now() > firstReplyDeadline) {
        let rc2 = null;
        try { rc2 = await attachSessionByTarget(TID); } catch {}
        const dir = rc2 ? await dumpDiag(rc2, 'prepare-noreply') : '';
        try { rc2 && rc2.close(); } catch {}
        step('✗ 豆包 120 秒内没有任何回复（消息可能没被处理：页面有提示/排队，或回复读不到）');
        step('  诊断：' + (dir || '(没写成)'));
        console.log(JSON.stringify({ state: 'error', diag: dir,
          error: '豆包 120 秒内没有回复（不是网络问题的话，多半是页面有提示或界面改版）' }));
        return 5;
      }
      const t = String(s.lastRecv || '').trim();
      // 无论是否在跑，都持续保留最新可见正文（running 期间也更新，避免临近超时抓空）
      if (t && t !== text) {
        text = t;
        // 实时反馈：豆包每写出一段新正文就报一次（2026-10-07：之前 prepare 全程只有一句"已发请求"，面板像死机）
        const tail = (text.split('\n').filter((x) => x.trim()).pop() || '').trim();
        if (tail && Date.now() - lastBeat > 2500) {
          lastBeat = Date.now();
          step('豆包：' + tail.slice(0, 80));
        }
      }
      if (s.running) { idleSince = 0; continue; }
      // running 持续消失 6 秒（抗工具调用间隙）→ 真正结束
      if (!idleSince) idleSince = Date.now();
      if (Date.now() - idleSince >= 6000) break;
    }
    // 清掉末尾可能残留的单行状态提示
    text = (text.replace(/\n[^\n]*(正在思考|思考中|正在执行|执行代码|生成中|正在生成|读取中|分析中|排队|请稍候|加载中)[^\n]*$/, '').trim() || text);
    const out = { state: 'await_confirm', sid, confirmText: text,
      model: VMODEL, ratio: VRATIO, duration: Number(VDURATION),
      image: VIMAGES.length ? path.resolve(VIMAGES[0]) : '',
      images: VIMAGES.map((p) => path.resolve(p)),
      audio: VAUDIO ? path.resolve(VAUDIO) : '',
      video: VVIDEO ? path.resolve(VVIDEO) : '',
      form: VVIDEO ? '视频参考' : (VIMAGE ? '图生' : '文生') };
    try { c.close(); } catch {}         // 仅断开 CDP，保留会话 target，等 confirm/cancel
    const jsonOut = JSON.stringify(out, null, 1);
    if (opt('result-file')) { try { fs.writeFileSync(opt('result-file'), jsonOut, 'utf8'); } catch (e) { log('写结果文件失败：' + e.message); } }
    process.stdout.write(jsonOut + '\n');
    return 0;
  } catch (e) {
    log('✗ prepare 出错：' + ((e && e.message) || e));
    try { if (c && c.targetId) await closeTarget(c.targetId); } catch {}
    c && c.close();
    return 1;
  }
}

function killApp() {
  // ⚠️ 必须 **/F 强制 + 等到进程数归零**：只发关闭请求时单实例锁还在，
  // 再拉起来的新进程会被合并到旧实例上 → 调试端口根本不会开（2026-09-23 实测踩到）。
  step('正在结束豆包工作（对话历史都在，只是进程重启）');
  try { execSync('taskkill /IM DoubaoWork.exe /F /T', { stdio: 'ignore' }); } catch {}
  for (let i = 0; i < 20; i++) {
    if (!doubaoRunning()) return true;
    execSync('cmd /c ping -n 2 127.0.0.1 >nul', { stdio: 'ignore' });
  }
  return !doubaoRunning();
}

/** 重启的"守场员"：**换爹之后再动手**（2026-10-06 修"关掉自己好几次、一次都没自己回来"）。
 *
 *  为什么必须这样：这份脚本经常是被豆包工作**自己**拉起来的 agent 跑的——
 *  `taskkill /IM DoubaoWork.exe /F /T` 按进程树连坐，把"正在跑脚本的那个豆包"一起带走，
 *  脚本死在半路，后面的 launchApp 永远执行不到 → 用户只能每次手动开豆包。
 *  修法：用 WMI（Win32_Process.Create）起一个**爹是 WmiPrvSE 的独立小进程**，
 *  它不在豆包的进程树里，taskkill 连坐不到；由它执行 launch-after-kill：
 *  等豆包退干净 → 带调试端口拉起。谁调的 restart 都安全（终端/工作台/豆包自己）。 */
function spawnLaunchAfterKillViaWmi() {
  const node = process.execPath;
  const self = fs.realpathSync(process.argv[1] || '');
  // 守场员整段命令用 powershell -EncodedCommand（base64 纯 ASCII）传：
  // 2026-10-09 实测，WMI 起的进程若命令行直接含中文路径（技能目录常在
  // 「D:\AI开发\…」这种中文夹层里），WMI/内核按 ANSI 代码页（GBK）转一遍，
  // node 收到的就是 `Cannot find module 'D:\AI讠…'` —— 守场员每次都静默失败，
  // 表面 ReturnValue=0、豆包却永远没被重启。base64 把中文藏进 ASCII，
  // powershell 解码是 UTF-16LE，路径原样还原。ELECTRON_RUN_AS_NODE 同样
  // 在解码后的脚本里设（本脚本若跑在 Electron 包装的 node 上必须带，否则
  // 守场员会把"客户端"整个拉起来而不是跑脚本；纯 node 上多余但无害）。
  const ps = `$env:ELECTRON_RUN_AS_NODE='1'; & '${node}' '${self}' launch-after-kill`;
  const b64ps = Buffer.from(ps, 'utf16le').toString('base64');
  // inner 全 ASCII：没有引号嵌套问题，也不用 '' 转义
  const inner = `${PS_EXE} -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${b64ps}`;
  const script = `Invoke-CimMethod -ClassName Win32_Process -MethodName Create`
    + ` -Arguments @{CommandLine='${inner}'}`;
  const b64 = Buffer.from(script, 'utf16le').toString('base64');
  try {
    execSync(`${PS_EXE} -NoProfile -EncodedCommand ${b64}`,
             { encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'ignore'] });
    return true;
  } catch (e) {
    log('✗ WMI 起守场员没成（' + ((e && e.message) || e) + '）');
    return false;
  }
}

/** 当前 node 是不是挂在豆包进程树里（在里面就不能就地关豆包，会连自己一起带走）。 */
function inDoubaoTree() {
  try {
    const out = execSync(
      PS_EXE + ' -NoProfile -Command "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name | ConvertTo-Json -Compress"',
      { encoding: 'utf8', timeout: 25000, stdio: ['ignore', 'pipe', 'ignore'] });
    const arr = JSON.parse(String(out) || '[]');
    const map = new Map((Array.isArray(arr) ? arr : [arr]).map((p) => [Number(p.ProcessId), p]));
    let pid = process.pid, guard = 0;
    while (pid && guard++ < 40) {
      const p = map.get(pid);
      if (!p) break;
      if (String(p.Name).toLowerCase() === 'doubaowork.exe') return true;
      pid = Number(p.ParentProcessId);
    }
    return false;
  } catch { return true; }   // 分不清就当在里面，保守不重启
}

async function actRestart() {
  // 豆包根本没在跑时，没必要走"关掉再重开"那一套（2026-11-18 用户报「启动变得很慢了」）：
  // 那条路要先跑一趟进程查询去抓数据目录、再起一个 WMI 守场员，守场员再去杀再去拉，
  // 多出来的两趟 PowerShell 在机械盘上就是好几秒。没在跑就直接带调试端口拉起来。
  if (!doubaoRunning()) {
    step('生成平台没在跑，直接启动（没有东西要关）');
    const r = await launchApp();
    return (r && r.ok) ? 0 : 3;
  }
  step('重启生成平台（几秒，对话历史都保留）');
  // 关之前先把数据目录记下来：豆包一关就抓不到命令行，重启会落到另一个数据目录（登录态/历史全换）。
  const udd0 = findUserDataDir();
  if (udd0) { try { const s = stateRead(); s.udd = udd0; stateWrite(s); } catch {} }
  if (spawnLaunchAfterKillViaWmi()) {
    log('· 已安排：生成平台将在几秒后自动重启。'
        + '这段对话如果跟着客户端退了，客户端回来后从历史里能接着用。');
    return 0;
  }
  // 守场员起不来（WMI 被策略挡了之类）：只要我们不在豆包进程树里，就就地重启——
  // 先 kill 再按带端口的参数拉起来，用户那边只是「豆包闪一下又回来」，登录态和历史都还在。
  if (inDoubaoTree()) {
    log('✗ 没能安排自动重启（我们自己也挂在豆包里）。请手动退出豆包工作后，跑 node doubao_cdp.mjs launch 带端口拉起。');
    return 3;
  }
  log('· WMI 守场员没起来，改就地重启');
  killApp();
  step('已退出，正在重新启动…');
  const r = await launchApp();
  log(r.ok ? '· 已重启完成' : '✗ ' + r.why);
  return r.ok ? 0 : 2;
}

/** 内部自检（不进 usage）：复现「豆包没有窗口」→ 验证 createBackgroundTab 能把标签救回来。
 *  用法：node doubao_cdp.mjs window-guard-test --yes
 *  --yes 是硬门槛：这个自检会关掉当前所有带窗口的页面（正是用户报障时那个状态）。 */
async function actWindowGuardTest() {
  const ver = await getJson('/json/version');
  if (!ver || !ver.webSocketDebuggerUrl) { log('✗ 连不上豆包 CDP（先 launch）'); return 3; }
  const b = new Cdp(ver.webSocketDebuggerUrl);
  await b.connect();
  try {
    let w = await windowedPages(b);
    log('· 当前带窗口的页面：' + w.length + ' 个 ' + JSON.stringify(w.map((x) => x.windowId)));
    if (w.length) {
      for (const x of w) {
        await b.send('Target.closeTarget', { targetId: x.targetId }).catch(() => {});
      }
      await sleep(3000);
    }
    w = await windowedPages(b);
    log('· 关完后带窗口的页面：' + w.length + ' 个');
    let before = 'n/a';
    try { await b.send('Target.createTarget', { url: 'about:blank', newWindow: false, background: true }, 10000); before = '竟然成功'; }
    catch (e) { before = (e && e.message) || ''; }
    log('· 对照：裸 createTarget(newWindow:false) → ' + before);
    const t = await createBackgroundTab(b, 'doubaowork://doubaowork-chat/chat');
    log('· 走 createBackgroundTab → targetId ' + t);
    await sleep(2500);
    const w2 = await windowedPages(b);
    log('· 恢复后带窗口的页面：' + w2.length + ' 个 ' + JSON.stringify(w2.map((x) => x.windowId)));
    const list = await getJson('/json/list');
    const hit = (list || []).find((x) => (x.targetId || x.id) === t);
    log('· 新标签在列表里：' + (hit ? '是 ' + hit.url : '否'));
    const pass = w2.length > 0 && !!hit;
    log(pass ? '· 自检通过：无窗口态已能自动恢复' : '· 自检失败');
    return pass ? 0 : 1;
  } finally { b.close(); }
}

async function main() {
  if (action === 'status') return actStatus();
  if (action === 'probe') return actProbe();
  if (action === 'doctor') return actDoctor();
  if (action === 'selftest') return actSelftest();
  if (action === 'ask') return actAsk();
  if (action === 'media') return actMedia();
  if (action === 'collect') return actCollect();
  if (action === 'login') return actLogin();
  if (action === 'show') return actShow();
  if (action === 'video') return actVideo();
  if (action === 'launch') {
    if (await cdpReady()) { log('· 调试端口已在：' + PORT); return 0; }
    if (doubaoRunning()) { log('✗ 豆包工作已在跑（没有调试端口）：先退出它，或用 restart --yes'); return 3; }
    const r = await launchApp();
    log(r.ok ? '· 起来了，端口 ' + PORT : '✗ ' + r.why);
    return r.ok ? 0 : 2;
  }
  if (action === 'launch-after-kill') {
    // 内部动作（restart 经 WMI 守场员调用，不进 usage）：爹不在豆包进程树里，随便杀
    killApp();
    step('已退出，正在重新启动…');
    const r = await launchApp();
    log(r.ok ? '· 已重启完成' : '✗ ' + r.why);
    return r.ok ? 0 : 2;
  }
  if (action === 'restart') {
    if (!has('yes')) { log('✗ restart 会关掉你正在用的豆包工作，要显式加 --yes'); return 2; }
    return actRestart();
  }
  if (action === 'window-guard-test') {
    if (!has('yes')) { log('✗ 自检会关掉当前所有豆包窗口，要显式加 --yes'); return 2; }
    return actWindowGuardTest();
  }
  log('用法：status | probe | launch | ask --prompt-file <f> | restart --yes');
  return 2;
}

main().then((code) => process.exit(code)).catch((e) => { log('✗ 出错了：' + (e && e.stack ? e.stack : e)); process.exit(1); });
