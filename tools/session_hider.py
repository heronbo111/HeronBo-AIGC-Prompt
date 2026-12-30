# -*- coding: utf-8 -*-
"""工作台内置的豆包会话整理：自动收起命令行会话和测试信号对话。

跟随 workbench_server 所在进程的生命周期：serve() 启动时拉起后台线程，工作台退出线程即结束。
所有状态持久化在 cfg_dir/session_hider.json（exe 旁边配置目录，不在 _internal 里）。
豆包页面操作通过本机 9333 调试口的原生归档/恢复函数完成，只按单个会话编号逐个执行。
"""

import base64
import datetime
import json
import os
import re
import shutil
import socket
import struct
import subprocess
import threading
import time
import urllib.parse
import urllib.request

CANVAS_TITLES = {"新画布", "创建画布", "新建画布", "HeronBo 画布库"}
MACHINE_EXACT_TITLES = {"PING", "DOUBAO-OK", "2+3", "回复OK"}
MACHINE_PREFIX = "ZCode 交互编码助手"
WORK_DIR_PATTERN = re.compile(
    r"doubaowork-bundle|\.doubaowork|DoubaoWork[\\/]User Data|DoubaoWork[\\/]chats", re.I
)
NO_WINDOW = 0x08000000 if os.name == "nt" else 0
SCAN_INTERVAL = 20
STATE_FILENAME = "session_hider.json"
HISTORY_LIMIT = 500
AUTO_GRACE_SECONDS = 10 * 60

_LOCK = threading.RLock()
_RUN_LOCK = threading.Lock()
_STOP = threading.Event()
_THREAD = None
_CFG_DIR = ""
_ABRIDGE = None

_S = {
    "enabled": True,
    "idleSeconds": 120,
    "protectIds": [],
    "protectInfo": {},
    "history": [],
    "archivedByUs": {},
    "snoozeUntil": {},
    "migratedFromExternal": False,
}

_RUNTIME = {
    "runningOp": "",          # "" | "auto" | "scan" | "preview" | "restore"
    "opDone": 0,
    "opTotal": 0,
    "lastRunAt": 0,
    "lastRunSummary": "",
    "lastError": "",
    "lastPreviewAt": 0,
    "lastPreview": None,
    "projectCount": 0,
    "projectConvCount": 0,
    "sourceMode": "",
}

# 页面里只注入这一份帮助函数，版本号 3；只调 bwx.g（单条归档）与 bwx.b（单条恢复）
_PAGE_HELPER_JS = r"""
window.__hbWbSessHider = {
  version: 3,
  getReq() {
    if (!window.__hbWbReq) {
      self['chunk_@flow-web/desktop'].push([['__hb_wb_sess_hider__'], {}, (r) => { window.__hbWbReq = r; }]);
    }
    if (!window.__hbWbReq) throw new Error('豆包页面还没准备好');
    return window.__hbWbReq;
  },
  getSidebarContext() {
    const m = location.href.match(/\/chat\/(\d+)/);
    const activeConvId = m ? m[1] : '';
    const domProtectedIds = [];
    const pinnedIds = [];
    const seenDom = new Set();
    const seenPin = new Set();
    for (const a of document.querySelectorAll('a[id^="conversation_"]')) {
      const cid = a.id.slice('conversation_'.length);
      if (!cid || seenDom.has(cid)) continue;
      seenDom.add(cid);
      let el = a.parentElement;
      let secTitle = '';
      for (let i = 0; i < 8 && el; i++) {
        if (el.tagName === 'SECTION') {
          secTitle = (el.innerText || '').split('\n')[0] || '';
          break;
        }
        el = el.parentElement;
      }
      if (secTitle && !secTitle.startsWith('最近')) {
        domProtectedIds.push(cid);
        if (secTitle.startsWith('置顶')) {
          if (!seenPin.has(cid)) { pinnedIds.push(cid); seenPin.add(cid); }
        }
      }
    }
    return { activeConvId, domProtectedIds, pinnedIds };
  },
  async fetchProjectInfo() {
    const req = this.getReq();
    const convIds = new Set();
    const projIds = new Set();
    let cursor = '';
    for (let page = 0; page < 20; page++) {
      const body = {
        limit: 50,
        include_invisible_projects: false,
        group_conversation_filter_param: { exclude_archive: true },
      };
      if (cursor) body.cursor = cursor;
      const resp = await req('Ykx').h(body);
      if (resp && typeof resp.code === 'number' && resp.code !== 0) {
        throw new Error('项目列表返回异常: ' + (resp.msg || resp.code));
      }
      const data = (resp && resp.data) || resp || {};
      if (!Array.isArray(data.projects)) throw new Error('项目列表格式异常');
      for (const p of data.projects) {
        const pid = p && (p.project_id || p.id);
        if (pid) projIds.add(String(pid));
        for (const c of (p.conversations || [])) {
          const cid = c && (c.conversation_id || c.id);
          if (cid) convIds.add(String(cid));
        }
      }
      cursor = data.next_cursor || '';
      if (data.has_more !== true || !cursor || !data.projects.length) break;
    }
    return { convIds: Array.from(convIds), projectCount: projIds.size };
  },
  parseConv(c) {
    const cv = (c && c.conversation) || {};
    const id = String(cv.conversation_id || '');
    if (!id) return null;
    const ex = cv.conv_extra || {};
    let atp = {};
    try { atp = JSON.parse(ex.agent_task_param || '{}'); } catch (e) {}
    const projRef = (cv.project_reference && cv.project_reference.project_id)
      || ex.project_id || '';
    let updatedIso = '';
    const ut = Number(cv.update_time || 0);
    if (ut > 1000000000) updatedIso = new Date(ut * 1000).toISOString();
    return {
      session_id: id,
      title: cv.name || '未命名对话',
      cwd: atp.workspace || '',
      updated_at: updatedIso,
      projectRef: projRef ? String(projRef) : '',
      localConvId: ex.local_conversation_id || '',
      localAppId: atp.local_app_id || ex.inner_app_id || '',
    };
  },
  async fetchUnarchived(maxPages) {
    const req = this.getReq();
    const out = [];
    const seen = new Set();
    let convVersion = 0;
    let direction = 3;
    for (let p = 0; p < maxPages; p++) {
      const res = await req('HB').K({
        conv_version: convVersion,
        direction: direction,
        limit: 50,
        option: { exclude_archive: true, only_archive: false, not_need_message: true, need_complete_conversation: true },
        ext: {}, api_version: 1, message_count_per_conv: 0,
      });
      const body = (res && res.data) || res || {};
      const cells = Array.isArray(body.cells) ? body.cells : [];
      for (const c of cells) {
        const it = this.parseConv(c);
        if (it && !seen.has(it.session_id)) { seen.add(it.session_id); out.push(it); }
      }
      const nextV = Number(body.next_conv_version || 0);
      if (!body.has_more || !cells.length || !nextV) break;
      convVersion = nextV;
      direction = 1;
    }
    return out;
  },
  async fetchArchived(maxPages) {
    const req = this.getReq();
    const out = [];
    const seen = new Set();
    let convVersion = 0;
    let direction = 3;
    for (let p = 0; p < maxPages; p++) {
      const res = await req('HB').K({
        conv_version: convVersion,
        direction: direction,
        limit: 50,
        option: { exclude_archive: false, only_archive: true, not_need_message: true, need_complete_conversation: true },
        ext: {}, api_version: 1, message_count_per_conv: 0,
      });
      const body = (res && res.data) || res || {};
      const cells = Array.isArray(body.cells) ? body.cells : [];
      for (const c of cells) {
        const it = this.parseConv(c);
        if (it && !seen.has(it.session_id)) { seen.add(it.session_id); out.push(it); }
      }
      const nextV = Number(body.next_conv_version || 0);
      if (!body.has_more || !cells.length || !nextV) break;
      convVersion = nextV;
      direction = 1;
    }
    return out;
  },
  async runOps(ids, archive) {
    const req = this.getReq();
    const bwx = req('bwx');
    const fn = archive ? bwx.g : bwx.b;
    const ok = [];
    const failed = [];
    let idx = 0;
    const worker = async () => {
      while (idx < ids.length) {
        const idStr = String(ids[idx++]);
        try {
          const res = await fn(idStr);
          if (res === true) ok.push(idStr);
          else failed.push(idStr);
        } catch (e) {
          failed.push(idStr);
        }
        await new Promise(r => setTimeout(r, 120));
      }
    };
    const workers = [];
    for (let i = 0; i < 3; i++) workers.push(worker());
    await Promise.all(workers);
    return { ok, failed };
  }
};
true;
"""


def _no_proxy_opener():
    return urllib.request.build_opener(urllib.request.ProxyHandler({}))


def _http_json_no_proxy(url, timeout=4):
    with _no_proxy_opener().open(url, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8", "ignore"))


class _WsError(Exception):
    pass


class _WsClient:
    """只供本机调试口使用的最小 WebSocket 客户端（纯标准库）。"""

    def __init__(self, ws_url, timeout=10):
        u = urllib.parse.urlparse(ws_url)
        host = u.hostname or "127.0.0.1"
        port = u.port or 9333
        path = u.path or "/"
        if u.query:
            path += "?" + u.query
        self.sock = socket.create_connection((host, port), timeout=timeout)
        self.buf = bytearray()
        self.seq = 0
        key = base64.b64encode(os.urandom(16)).decode("ascii")
        req = (
            "GET %s HTTP/1.1\r\n"
            "Host: %s:%d\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            "Sec-WebSocket-Key: %s\r\n"
            "Sec-WebSocket-Version: 13\r\n\r\n"
        ) % (path, host, port, key)
        self.sock.sendall(req.encode("ascii"))
        raw = bytearray()
        while b"\r\n\r\n" not in raw:
            chunk = self.sock.recv(1024)
            if not chunk:
                raise _WsError("握手被关闭")
            raw.extend(chunk)
            if len(raw) > 32768:
                raise _WsError("握手响应异常")
        head, rest = bytes(raw).split(b"\r\n\r\n", 1)
        if b" 101 " not in head.split(b"\r\n", 1)[0] + b" ":
            raise _WsError("握手未通过: " + head.decode("latin1", "ignore").splitlines()[0])
        self.buf.extend(rest)

    def _read_exact(self, n, deadline):
        while len(self.buf) < n:
            remain = deadline - time.time()
            if remain <= 0:
                raise TimeoutError("等待豆包页面响应超时")
            self.sock.settimeout(max(0.2, remain))
            chunk = self.sock.recv(min(65536, max(4096, n - len(self.buf))))
            if not chunk:
                raise _WsError("豆包页面连接断开")
            self.buf.extend(chunk)
        out = bytes(self.buf[:n])
        del self.buf[:n]
        return out

    def _send_frame(self, opcode, payload):
        n = len(payload)
        b0 = 0x80 | (opcode & 0x0F)
        if n < 126:
            hdr = bytes([b0, 0x80 | n])
        elif n < 65536:
            hdr = bytes([b0, 0x80 | 126]) + struct.pack(">H", n)
        else:
            hdr = bytes([b0, 0x80 | 127]) + struct.pack(">Q", n)
        mask = os.urandom(4)
        body = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))
        self.sock.sendall(hdr + mask + body)

    def _recv_message(self, deadline):
        parts = []
        while True:
            h = self._read_exact(2, deadline)
            fin = bool(h[0] & 0x80)
            opcode = h[0] & 0x0F
            masked = bool(h[1] & 0x80)
            length = h[1] & 0x7F
            if length == 126:
                length = struct.unpack(">H", self._read_exact(2, deadline))[0]
            elif length == 127:
                length = struct.unpack(">Q", self._read_exact(8, deadline))[0]
            if length > 64 * 1024 * 1024:
                raise _WsError("单条返回过大")
            mask = self._read_exact(4, deadline) if masked else None
            payload = self._read_exact(length, deadline) if length else b""
            if mask:
                payload = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))
            if opcode == 8:
                raise _WsError("连接已关闭")
            if opcode == 9:
                self._send_frame(10, payload)
                continue
            if opcode == 10:
                continue
            parts.append(payload)
            if fin:
                return b"".join(parts)

    def call(self, method, params=None, timeout=30):
        self.seq += 1
        cid = self.seq
        msg = json.dumps({"id": cid, "method": method, "params": params or {}}, ensure_ascii=False)
        self._send_frame(1, msg.encode("utf-8"))
        deadline = time.time() + timeout
        while True:
            raw = self._recv_message(deadline)
            try:
                data = json.loads(raw.decode("utf-8", "ignore"))
            except ValueError:
                continue
            if data.get("id") != cid:
                continue
            if data.get("error"):
                raise _WsError(str(data["error"])[:200])
            return data.get("result") or {}

    def evaluate(self, expression, timeout=30):
        res = self.call("Runtime.evaluate", {
            "expression": expression, "returnByValue": True, "awaitPromise": True,
        }, timeout=timeout)
        if res.get("exceptionDetails"):
            exc = res["exceptionDetails"]
            desc = ""
            try:
                desc = ((exc.get("exception") or {}).get("description")) or exc.get("text") or ""
            except Exception:
                desc = str(exc)[:200]
            raise _WsError("页面执行失败: " + str(desc)[:240])
        return (res.get("result") or {}).get("value")

    def close(self):
        try:
            self._send_frame(8, b"")
        except Exception:
            pass
        try:
            self.sock.close()
        except Exception:
            pass


class _ChatSession:
    """一次整理操作的豆包聊天页短连接，用完即关。"""

    def __init__(self):
        self.ws = None

    def __enter__(self):
        port = os.environ.get("HERONBO_DOUBAO_PORT") or "9333"
        targets = _http_json_no_proxy("http://127.0.0.1:%s/json/list" % port, timeout=4)
        target = None
        for t in targets or []:
            u = str(t.get("url") or "")
            if t.get("type") == "page" and "doubaowork-chat" in u and "background" not in u:
                target = t
                break
        if not target or not target.get("webSocketDebuggerUrl"):
            raise RuntimeError("豆包聊天窗口没开着，等豆包打开后再试")
        self.ws = _WsClient(target["webSocketDebuggerUrl"], timeout=8)
        self.ws.evaluate(_PAGE_HELPER_JS, timeout=10)
        return self

    def __exit__(self, exc_type, exc, tb):
        if self.ws is not None:
            self.ws.close()
            self.ws = None

    def call_helper(self, expr, timeout=45):
        return self.ws.evaluate(
            "(async () => { const h = window.__hbWbSessHider; "
            "if (!h || h.version !== 3) throw new Error('helper missing'); "
            "return await (" + expr + "); })()",
            timeout=timeout,
        )

    def sidebar_context(self):
        return self.call_helper("h.getSidebarContext()", timeout=15)

    def project_info(self):
        return self.call_helper("h.fetchProjectInfo()", timeout=30)

    def unarchived(self, max_pages=8):
        return self.call_helper("h.fetchUnarchived(%d)" % int(max_pages), timeout=60) or []

    def archived(self, max_pages=3):
        return self.call_helper("h.fetchArchived(%d)" % int(max_pages), timeout=45) or []

    def run_ops(self, ids, archive):
        clean = [str(x) for x in ids if x]
        if not clean:
            return {"ok": [], "failed": []}
        payload = json.dumps(clean, ensure_ascii=False)
        return self.call_helper(
            "h.runOps(%s, %s)" % (payload, "true" if archive else "false"),
            timeout=max(60, len(clean) * 2),
        )


def _now_ms():
    return int(time.time() * 1000)


def _state_path():
    return os.path.join(_CFG_DIR, STATE_FILENAME)


def _load_state_file(path):
    try:
        with open(path, "r", encoding="utf-8") as f:
            obj = json.load(f)
        return obj if isinstance(obj, dict) else {}
    except Exception:
        return {}


def _read_external_json(ext_dir, name, fallback):
    p = os.path.join(ext_dir, name)
    try:
        with open(p, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return fallback


def _normalize_kind_for_history(rec):
    r = dict(rec or {})
    if is_machine_title(r.get("title")):
        r["kind"] = "machine"
        r["sourceLabel"] = "测试信号标题"
    r["id"] = str(r.get("id") or "")
    r["title"] = str(r.get("title") or "已收起的会话")
    r["kind"] = r.get("kind") if r.get("kind") in ("cli", "machine") else "cli"
    r["sourceLabel"] = str(r.get("sourceLabel") or ("测试信号标题" if r["kind"] == "machine" else "命令行会话"))
    r["archivedAt"] = int(r.get("archivedAt") or _now_ms())
    return r


def _save_locked():
    os.makedirs(_CFG_DIR, exist_ok=True)
    p = _state_path()
    tmp = p + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(_S, f, ensure_ascii=False, indent=2)
    os.replace(tmp, p)


def _load_and_migrate():
    global _S
    saved = _load_state_file(_state_path())
    s = dict(_S)
    s.update(saved)
    s["enabled"] = bool(s.get("enabled", True))
    try:
        s["idleSeconds"] = min(3600, max(60, int(s.get("idleSeconds", 120))))
    except Exception:
        s["idleSeconds"] = 120
    s["protectIds"] = [str(x) for x in (s.get("protectIds") or []) if x]
    s["protectInfo"] = dict(s.get("protectInfo") or {})
    s["archivedByUs"] = dict(s.get("archivedByUs") or {})
    s["snoozeUntil"] = dict(s.get("snoozeUntil") or {})

    merged_hist = {}
    for h in (s.get("history") or []):
        r = _normalize_kind_for_history(h)
        if r["id"]:
            old = merged_hist.get(r["id"])
            if not old or r["archivedAt"] >= old["archivedAt"]:
                merged_hist[r["id"]] = r

    if not s.get("migratedFromExternal"):
        ext_dir = os.environ.get("HERONBO_SHIDE_EXTERNAL_DIR") or r"D:\AI开发\DoubaoSessionFilter"
        if os.path.isdir(ext_dir):
            ext_settings = _read_external_json(ext_dir, "settings.json", {})
            if not saved and isinstance(ext_settings.get("idleSeconds"), (int, float)):
                s["idleSeconds"] = min(3600, max(60, int(ext_settings["idleSeconds"])))
            for pid in (_read_external_json(ext_dir, "protect-list.json", {}).get("ids") or []):
                spid = str(pid)
                if spid and spid not in s["protectIds"]:
                    s["protectIds"].append(spid)
            est = _read_external_json(ext_dir, "state.json", {})
            for k, v in (est.get("archivedByUs") or {}).items():
                s["archivedByUs"].setdefault(str(k), v)
            for k, v in (est.get("snoozeUntil") or {}).items():
                if float(v or 0) > _now_ms():
                    s["snoozeUntil"][str(k)] = v
            eh = _read_external_json(ext_dir, "hidden-history.json", [])
            if isinstance(eh, list):
                for h in eh:
                    r = _normalize_kind_for_history(h)
                    if r["id"]:
                        old = merged_hist.get(r["id"])
                        if not old or r["archivedAt"] >= old["archivedAt"]:
                            merged_hist[r["id"]] = r
        s["migratedFromExternal"] = True

    s["history"] = sorted(merged_hist.values(), key=lambda x: x["archivedAt"], reverse=True)[:HISTORY_LIMIT]
    s["protectInfo"] = {str(k): v for k, v in s["protectInfo"].items() if str(k) in set(s["protectIds"])}
    _S = s
    _save_locked()


def init(cfg_dir=None, abridge=None):
    """由 workbench_server.serve() 调用；同目录重复调用不会重复起后台线程。"""
    global _CFG_DIR, _ABRIDGE, _THREAD
    d = cfg_dir or os.environ.get("HERONBO_SESSION_HIDER_DIR") or os.path.dirname(os.path.abspath(__file__))
    abspath = os.path.abspath(d)
    with _LOCK:
        if abridge is not None:
            _ABRIDGE = abridge
        if _THREAD is not None and _THREAD.is_alive() and _CFG_DIR == abspath:
            return True
        if _CFG_DIR != abspath:
            _CFG_DIR = abspath
            _load_and_migrate()
        elif not os.path.isfile(_state_path()):
            _load_and_migrate()
        _STOP.clear()
        _THREAD = threading.Thread(target=_loop, name="hb-session-hider", daemon=True)
        _THREAD.start()
    return True


def stop():
    _STOP.set()


def is_machine_title(title):
    t = str(title or "").strip()
    return t.startswith(MACHINE_PREFIX) or t in MACHINE_EXACT_TITLES


def _short_cwd_label(cwd):
    clean = str(cwd or "").strip().rstrip("\\/")
    if not clean:
        return "命令行会话"
    parts = [p for p in re.split(r"[\\/]+", clean) if p]
    if not parts:
        return clean
    return "\\".join(parts[-2:]) if len(parts) >= 2 else parts[-1]


def _to_ms(val):
    if val is None or val == "":
        return 0
    if isinstance(val, (int, float)):
        v = float(val)
        if v > 1e12:
            return int(v)
        if v > 1e9:
            return int(v * 1000)
        return 0
    s = str(val).strip()
    try:
        f = float(s)
        if f > 1e12:
            return int(f)
        if f > 1e9:
            return int(f * 1000)
    except ValueError:
        pass
    try:
        dt = datetime.datetime.fromisoformat(s.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=datetime.timezone.utc)
        return int(dt.timestamp() * 1000)
    except Exception:
        return 0


def _list_dirs_safe(path):
    try:
        return [n for n in os.listdir(path) if os.path.isdir(os.path.join(path, n))]
    except Exception:
        return []


def _local_appdata():
    return os.environ.get("LOCALAPPDATA") or os.path.join(os.path.expanduser("~"), "AppData", "Local")


def _cli_exe():
    env_exe = os.environ.get("HERONBO_DOUBAO_CLI_EXE")
    candidates = []
    if env_exe:
        candidates.append(env_exe)
    candidates.append(os.path.join(_local_appdata(), "doubao_cli", "app", "current", "doubao.exe"))
    w = shutil.which("doubao.exe") or shutil.which("doubao")
    if w:
        candidates.append(w)
    here = os.path.dirname(os.path.abspath(__file__))
    cur = here
    for _ in range(5):
        candidates.append(os.path.join(cur, "runtime", "doubao_cli", "app", "current", "doubao.exe"))
        nxt = os.path.dirname(cur)
        if nxt == cur:
            break
        cur = nxt
    for c in candidates:
        if c and os.path.isfile(c):
            return c
    return ""


def _cli_local_map():
    out = {}
    roots = [os.path.join(_local_appdata(), "doubao_cli", "agent_mode")]
    cur = os.path.dirname(os.path.abspath(__file__))
    for _ in range(5):
        roots.append(os.path.join(cur, "runtime", "doubao_cli", "agent_mode"))
        nxt = os.path.dirname(cur)
        if nxt == cur:
            break
        cur = nxt
    for root in roots:
        try:
            uids = os.listdir(root)
        except Exception:
            continue
        for uid in uids:
            sd = os.path.join(root, uid, "workspace", ".sessions")
            for sid in _list_dirs_safe(sd):
                out.setdefault(sid, os.path.join(sd, sid))
    return out


def _work_local_ids():
    la = _local_appdata()
    ad = os.environ.get("APPDATA") or os.path.join(os.path.expanduser("~"), "AppData", "Roaming")
    roots = [
        r"D:\doubaowork-bundle\data\user-data\Default\.doubaowork\agent_mode\workspace",
        os.path.join(ad, "DoubaoWork", "User Data", "Default", ".doubaowork", "agent_mode", "workspace"),
        os.path.join(la, "DoubaoWork", "User Data", "Default", ".doubaowork", "agent_mode", "workspace"),
    ]
    if _ABRIDGE is not None and hasattr(_ABRIDGE, "doubaowork_exe"):
        try:
            exe = _ABRIDGE.doubaowork_exe() or ""
            if exe:
                # exe 在 <bundle>/ 下或 resources/ 下，向上找 data/user-data
                cur = os.path.dirname(exe)
                for _ in range(5):
                    cand = os.path.join(cur, "data", "user-data", "Default", ".doubaowork", "agent_mode", "workspace")
                    roots.append(cand)
                    nxt = os.path.dirname(cur)
                    if nxt == cur:
                        break
                    cur = nxt
        except Exception:
            pass
    ids = set()
    for r in roots:
        for sub in (".sessions", "conversation"):
            d = os.path.join(r, sub)
            for name in _list_dirs_safe(d):
                if re.fullmatch(r"\d{8,}", name):
                    ids.add(name)
    return ids


def _running_cmd_blob():
    if os.name != "nt":
        return ""
    ps = os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "System32",
                      "WindowsPowerShell", "v1.0", "powershell.exe")
    if not os.path.isfile(ps):
        ps = "powershell.exe"
    script = (
        "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; "
        "(Get-CimInstance Win32_Process -Filter \"Name='doubao.exe' OR Name='node.exe'\" "
        "-ErrorAction SilentlyContinue).CommandLine"
    )
    try:
        p = subprocess.run([ps, "-NoProfile", "-Command", script], capture_output=True,
                           timeout=10, creationflags=NO_WINDOW)
        return (p.stdout or b"").decode("utf-8", "ignore")
    except Exception:
        return ""


def _dir_recently_written(path, now_ms, idle_ms):
    try:
        mt = os.path.getmtime(path) * 1000
        if now_ms - mt < idle_ms:
            return True
        entries = 0
        with os.scandir(path) as it:
            for e in it:
                entries += 1
                if entries > 40:
                    break
                try:
                    if e.is_file() and now_ms - e.stat().st_mtime * 1000 < idle_ms:
                        return True
                except OSError:
                    pass
    except OSError:
        return False
    return False


def _idle_label(idle_seconds):
    idle_seconds = int(idle_seconds or 120)
    if idle_seconds < 60:
        return "最近 %d 秒内还有动静，稍等自动收" % idle_seconds
    mins = idle_seconds // 60
    return "最近 %d 分钟内还有新消息，稍等自动收" % mins


def evaluate_session(item, ctx):
    """单条会话判定：先过全部白名单，再看来源与安静时长。返回 keep 或 hide。"""
    sid = str(item.get("session_id") or item.get("id") or "")
    title = str(item.get("title") or item.get("name") or "未命名对话")
    idle_s = int(ctx.get("idleSeconds") or 120)
    idle_ms = idle_s * 1000
    now = int(ctx.get("nowMs") or _now_ms())

    def keep(reason):
        return {"action": "keep", "id": sid, "title": title, "reason": reason}

    if not sid:
        return keep("无效编号")
    if sid in ctx["protectIds"]:
        return keep("你恢复或保护过")
    if ctx.get("activeConvId") and ctx["activeConvId"] == sid:
        return keep("正在打开查看")
    if sid in ctx["pinnedIds"]:
        return keep("已置顶")
    if sid in ctx["projectConvIds"]:
        return keep("属于项目分组")
    if str(item.get("projectRef") or "").strip():
        return keep("属于项目分组")
    if sid in ctx["domProtectedIds"]:
        return keep("在左侧栏项目或置顶分组里")
    if sid in ctx["workLocalIds"]:
        return keep("在豆包工作里有本地工作记录")
    if title.strip() in CANVAS_TITLES:
        return keep("画布绑定会话")
    if ctx.get("runningCmdBlob") and sid in ctx["runningCmdBlob"]:
        return keep("任务正在运行中")

    cli_local = ctx["cliLocalMap"]
    cwd = str(item.get("cwd") or "").strip()
    local_conv_id = str(item.get("localConvId") or "")
    kind = None
    source_label = ""
    if is_machine_title(title):
        kind = "machine"
        source_label = "测试信号标题"
    else:
        cwd_ok = bool(cwd) and not WORK_DIR_PATTERN.search(cwd)
        if local_conv_id.startswith("cli-") and sid in cli_local and not WORK_DIR_PATTERN.search(cwd):
            kind = "cli"
            source_label = _short_cwd_label(cwd) if cwd else "命令行会话"
        elif not local_conv_id and cwd_ok and sid in cli_local:
            kind = "cli"
            source_label = _short_cwd_label(cwd)
    if not kind:
        return keep("普通对话，保留显示")

    updated_ms = _to_ms(item.get("updated_at"))
    if not updated_ms:
        return keep("更新时间未知，先保留显示")
    if now - updated_ms < idle_ms:
        return keep(_idle_label(idle_s))
    if kind == "cli" and sid in cli_local:
        if _dir_recently_written(cli_local[sid], now, idle_ms):
            return keep("任务目录刚刚还在写入，稍等自动收")

    snooze = float((ctx.get("snoozeUntil") or {}).get(sid) or 0)
    if snooze > now:
        return keep("刚恢复过，先留着看")

    return {
        "action": "hide",
        "id": sid,
        "title": title,
        "kind": kind,
        "sourceLabel": source_label,
        "cwd": cwd,
        "updatedAt": item.get("updated_at") or "",
    }


def _reason_counts(kept):
    counts = {}
    for k in kept:
        r = k.get("reason") or "保留"
        counts[r] = counts.get(r, 0) + 1
    return [{"reason": k, "count": v} for k, v in sorted(counts.items(), key=lambda x: -x[1])[:10]]


def _fetch_cli_extra_items(max_pages=4):
    """从 doubao.exe --list 补 cwd 与补充条目；失败返回空列表，不抛错打断主流程。"""
    exe = _cli_exe()
    if not exe:
        return []
    out = {}
    cursor = ""
    for _ in range(max_pages):
        cmd = [exe, "--list", "--limit", "20", "--json"]
        if cursor:
            cmd += ["--cursor", cursor]
        try:
            p = subprocess.run(cmd, capture_output=True, timeout=25, creationflags=NO_WINDOW)
            raw = (p.stdout or b"").decode("utf-8", "ignore").strip()
            if not raw:
                break
            j = json.loads(raw)
        except Exception:
            break
        r = j.get("result") if isinstance(j.get("result"), dict) else j
        if not isinstance(r, dict):
            break
        items = r.get("items") or r.get("sessions") or []
        for it in items:
            sid = str(it.get("session_id") or it.get("conversation_id") or "")
            if sid:
                out[sid] = {
                    "session_id": sid,
                    "title": it.get("title") or it.get("name") or "未命名对话",
                    "cwd": it.get("cwd") or "",
                    "updated_at": it.get("updated_at") or "",
                }
        cursor = r.get("next_cursor") or r.get("cursor") or ""
        if not cursor or not items:
            break
    return list(out.values())


def _build_ctx(chat, state):
    # 项目名单与侧栏上下文必须都拿到，宁可本轮不跑也绝不盲收
    pinfo = chat.project_info()
    if not pinfo or not isinstance(pinfo.get("convIds"), list):
        raise RuntimeError("没能核对项目会话名单，本轮安全跳过（未收起任何会话）")
    sidebar = chat.sidebar_context()
    if not isinstance(sidebar, dict) or "activeConvId" not in sidebar:
        raise RuntimeError("没能读取当前打开的会话，本轮安全跳过（未收起任何会话）")

    cli_local = _cli_local_map()
    running_blob = _running_cmd_blob()
    protect_ids = set(str(x) for x in state["protectIds"])
    ctx = {
        "protectIds": protect_ids,
        "activeConvId": str(sidebar.get("activeConvId") or ""),
        "pinnedIds": set(str(x) for x in (sidebar.get("pinnedIds") or [])),
        "domProtectedIds": set(str(x) for x in (sidebar.get("domProtectedIds") or [])),
        "projectConvIds": set(str(x) for x in pinfo["convIds"]),
        "workLocalIds": _work_local_ids(),
        "cliLocalMap": cli_local,
        "runningCmdBlob": running_blob,
        "idleSeconds": int(state.get("idleSeconds") or 120),
        "snoozeUntil": dict(state.get("snoozeUntil") or {}),
        "nowMs": _now_ms(),
    }
    _RUNTIME["projectCount"] = int(pinfo.get("projectCount") or 0)
    _RUNTIME["projectConvCount"] = len(ctx["projectConvIds"])
    return ctx


def _merge_items(page_items, cli_items):
    by_id = {}
    for c in cli_items or []:
        sid = str(c.get("session_id") or "")
        if sid:
            by_id[sid] = dict(c)
    for p in page_items or []:
        sid = str(p.get("session_id") or "")
        if not sid:
            continue
        merged = dict(by_id.get(sid) or {})
        for k, v in p.items():
            if v not in (None, ""):
                merged[k] = v
        if p.get("session_id"):
            by_id[sid] = merged
    return list(by_id.values())


def _is_running():
    return bool(_RUNTIME["runningOp"])


def _perform_scan(mode):
    """mode: 'auto' | 'scan' | 'preview'。返回结果摘要并更新运行状态。"""
    is_preview = mode == "preview"
    with _LOCK:
        if mode == "auto" and not _S.get("enabled"):
            return None
        idle_s = int(_S.get("idleSeconds") or 120)
        protect_ids = [str(x) for x in _S["protectIds"]]

    try:
        with _ChatSession() as chat:
            # 项目与侧栏白名单先核对，失败直接抛错跳过，绝不收任何一条
            ctx = _build_ctx(chat, {"protectIds": protect_ids, "idleSeconds": idle_s,
                                    "snoozeUntil": _S.get("snoozeUntil") or {}})
            page_items = chat.unarchived(max_pages=16 if mode == "scan" else 8)
            _RUNTIME["sourceMode"] = "page"
            cli_items = []
            if mode != "auto":
                cli_items = _fetch_cli_extra_items(10 if mode == "scan" else 4)
            items = _merge_items(page_items, cli_items)

            candidates = []
            kept = []
            for it in items:
                r = evaluate_session(it, ctx)
                if r["action"] == "hide":
                    candidates.append(r)
                else:
                    kept.append(r)

            now = _now_ms()
            if is_preview:
                with _LOCK:
                    _RUNTIME["lastPreviewAt"] = now
                    _RUNTIME["lastPreview"] = {
                        "totalScanned": len(items),
                        "hideCount": len(candidates),
                        "candidates": [{
                            "id": c["id"], "title": c["title"], "kind": c["kind"],
                            "sourceLabel": c["sourceLabel"], "updatedAt": c["updatedAt"],
                        } for c in candidates[:200]],
                        "keepReasons": _reason_counts(kept),
                        "activeConvId": ctx["activeConvId"],
                    }
                    _RUNTIME["lastError"] = ""
                return {"ok": True, "candidates": candidates}

            to_hide = [c["id"] for c in candidates]
            by_id = {c["id"]: c for c in candidates}
            archived_ok = []
            for i in range(0, len(to_hide), 30):
                part = to_hide[i:i + 30]
                res = chat.run_ops(part, True)
                archived_ok.extend(str(x) for x in (res.get("ok") or []))

            ok_set = set(archived_ok)
            with _LOCK:
                hist_map = {str(h["id"]): h for h in _S["history"] if str(h.get("id"))}
                for cid in ok_set:
                    c = by_id.get(cid) or {}
                    hist_map[cid] = {
                        "id": cid,
                        "title": c.get("title") or "已收起的会话",
                        "kind": c.get("kind") if c.get("kind") in ("cli", "machine") else "cli",
                        "sourceLabel": c.get("sourceLabel") or "命令行会话",
                        "cwd": c.get("cwd") or "",
                        "updatedAt": c.get("updatedAt") or "",
                        "archivedAt": now,
                    }
                    _S["archivedByUs"][cid] = {
                        "at": now, "title": c.get("title") or "",
                        "kind": c.get("kind") or "cli", "sourceLabel": c.get("sourceLabel") or "",
                    }
                _S["history"] = sorted(hist_map.values(), key=lambda x: x["archivedAt"], reverse=True)[:HISTORY_LIMIT]

            # 对账用归档完成后重新拉的未归档列表；只有明确出现在未归档列表里的才判定「用户手动放回来了」
            auto_protected = 0
            time.sleep(1.5)
            fresh_unarch_set = set()
            try:
                fresh_unarch_set = set(str(x.get("session_id") or "") for x in chat.unarchived(max_pages=8))
            except Exception:
                fresh_unarch_set = set()
            arch_map = {}
            try:
                for x in chat.archived(max_pages=6):
                    arch_map[str(x.get("session_id"))] = x
            except Exception:
                arch_map = {}

            with _LOCK:
                hist_map = {str(h["id"]): h for h in _S["history"] if str(h.get("id"))}
                prot_set = set(str(x) for x in _S["protectIds"])
                track_ids = set(str(k) for k in _S["archivedByUs"].keys()) | set(hist_map.keys())
                for aid in track_ids:
                    if aid in fresh_unarch_set and aid not in ok_set:
                        # 先前收起的会话现在真的回到未归档列表 → 用户手动放回来的，自动保护不再收
                        if aid not in prot_set:
                            prot_set.add(aid)
                            h = hist_map.get(aid) or {}
                            meta = _S["archivedByUs"].get(aid) or {}
                            _S["protectInfo"][aid] = {
                                "title": h.get("title") or meta.get("title") or "手动放回的会话",
                                "kind": h.get("kind") or meta.get("kind") or "cli",
                                "sourceLabel": h.get("sourceLabel") or meta.get("sourceLabel") or "",
                                "at": now,
                            }
                            auto_protected += 1
                        hist_map.pop(aid, None)
                        _S["archivedByUs"].pop(aid, None)
                for aid, meta in list(_S["archivedByUs"].items()):
                    if aid in prot_set or aid in hist_map:
                        continue
                    am = arch_map.get(aid)
                    if am:
                        hist_map[aid] = {
                            "id": aid,
                            "title": meta.get("title") or am.get("title") or "已收起的会话",
                            "kind": meta.get("kind") if meta.get("kind") in ("cli", "machine") else "cli",
                            "sourceLabel": meta.get("sourceLabel") or "命令行会话",
                            "cwd": am.get("cwd") or "",
                            "updatedAt": am.get("updatedAt") or "",
                            "archivedAt": int((meta or {}).get("at") or now),
                        }
                # 本轮确认收下的写最前；迁移来的旧记录按原时间保留，绝不被通用占位标题覆盖
                for cid in ok_set:
                    h = hist_map.get(cid) or {}
                    h["archivedAt"] = now
                    hist_map[cid] = h
                for h in list(hist_map.values()):
                    hid = str(h.get("id"))
                    meta = _S["archivedByUs"].get(hid) or {}
                    if is_machine_title(h.get("title")):
                        h["kind"] = "machine"
                        h["sourceLabel"] = "测试信号标题"
                    elif meta.get("kind") == "machine" and h.get("kind") == "cli" and h.get("title") == "已收起的会话":
                        h["kind"] = "machine"
                        h["sourceLabel"] = "测试信号标题"
                _S["history"] = sorted(hist_map.values(), key=lambda x: x["archivedAt"], reverse=True)[:HISTORY_LIMIT]
                _S["protectIds"] = sorted(prot_set)
                _save_locked()

            _RUNTIME["lastRunAt"] = now
            _RUNTIME["lastRunSummary"] = (
                "刚收起了 %d 条，白名单里的都没动" % len(ok_set) if ok_set
                else "看过了，没有需要收起的会话"
            )
            _RUNTIME["lastError"] = ""
            return {"ok": True, "archived": len(ok_set), "autoProtected": auto_protected}
    except Exception as e:
        msg = str(e or "本轮整理没跑成")
        if "安全跳过" in msg or "项目列表" in msg:
            summary = msg
        elif "豆包聊天窗口没开着" in msg:
            summary = "豆包聊天窗口没开着，这轮先不收"
        elif "Network Error" in msg or "无法连接" in msg or "超时" in msg or "timed out" in msg.lower():
            summary = "豆包暂时连不上网络，等连上会自动继续，这期间不会收起任何会话"
        else:
            summary = "这轮没整理成：" + msg[:80]
        with _LOCK:
            _RUNTIME["lastRunAt"] = _now_ms()
            _RUNTIME["lastError"] = summary
            if mode != "preview":
                _RUNTIME["lastRunSummary"] = summary
        return {"ok": False, "error": summary}


def trigger(mode="scan"):
    """触发一次整理或预览。auto 撞车跳过；手动触发排队等当前这轮跑完再做。"""
    is_auto = (mode == "auto")
    if is_auto and (_is_running() or not _RUN_LOCK.acquire(blocking=False)):
        return False

    def _job():
        locked = is_auto
        try:
            if not locked:
                locked = _RUN_LOCK.acquire(timeout=45)
                if not locked:
                    with _LOCK:
                        _RUNTIME["lastError"] = "等了一会儿还没排上，稍后再点一下"
                    return
            with _LOCK:
                _RUNTIME["runningOp"] = mode
                _RUNTIME["opDone"] = 0
                _RUNTIME["opTotal"] = 0
            _perform_scan(mode)
        finally:
            if locked:
                with _LOCK:
                    _RUNTIME["runningOp"] = ""
                try:
                    _RUN_LOCK.release()
                except RuntimeError:
                    pass

    threading.Thread(target=_job, name="hb-shide-" + mode, daemon=True).start()
    return True

def _perform_restore(ids):
    clean = []
    seen = set()
    for x in ids or []:
        s = str(x or "").strip()
        if s and s not in seen:
            seen.add(s)
            clean.append(s)
    if not clean:
        return {"ok": True, "restored": [], "failed": []}
    try:
        with _ChatSession() as chat:
            restored = []
            failed = []
            for i in range(0, len(clean), 30):
                part = clean[i:i + 30]
                res = chat.run_ops(part, False)
                restored.extend(str(x) for x in (res.get("ok") or []))
                failed.extend(str(x) for x in (res.get("failed") or []))
                with _LOCK:
                    _RUNTIME["opDone"] = len(restored) + len(failed)
        with _LOCK:
            ok_set = set(restored)
            if ok_set:
                prot_set = set(str(x) for x in _S["protectIds"])
                hist_map = {str(h["id"]): h for h in _S["history"] if str(h.get("id"))}
                now = _now_ms()
                for rid in ok_set:
                    if rid not in prot_set:
                        prot_set.add(rid)
                    h = hist_map.get(rid) or {}
                    _S["protectInfo"][rid] = {
                        "title": h.get("title") or "刚恢复的会话",
                        "kind": h.get("kind") if h.get("kind") in ("cli", "machine") else "cli",
                        "sourceLabel": h.get("sourceLabel") or "命令行会话",
                        "at": now,
                    }
                _S["protectIds"] = sorted(prot_set)
                _S["history"] = [h for h in _S["history"] if str(h.get("id")) not in ok_set]
                for rid in ok_set:
                    _S["archivedByUs"].pop(rid, None)
                    _S["snoozeUntil"].pop(rid, None)
                _save_locked()
        _RUNTIME["lastRunSummary"] = "恢复了 %d 条并加入保护名单" % len(restored) if restored else "这几条没能恢复"
        _RUNTIME["lastError"] = ""
        return {"ok": True, "restored": restored, "failed": failed}
    except Exception as e:
        msg = "豆包暂时连不上，稍后再点恢复"
        _RUNTIME["lastError"] = msg
        return {"ok": False, "error": msg, "detail": str(e)[:120]}


def request_restore(ids):
    """把选中的会话放回豆包并加入保护名单；后台排队等当前这轮跑完就执行。"""
    with _LOCK:
        clean = []
        seen = set()
        for x in ids or []:
            k = str(x or "").strip()
            if k and k not in seen:
                seen.add(k)
                clean.append(k)
        total = len(clean)
    if not total:
        return False, total

    def _job():
        if not _RUN_LOCK.acquire(timeout=60):
            with _LOCK:
                _RUNTIME["lastError"] = "等了一会儿还没排上，稍后再点一下"
            return
        try:
            with _LOCK:
                _RUNTIME["runningOp"] = "restore"
                _RUNTIME["opDone"] = 0
                _RUNTIME["opTotal"] = total
            _perform_restore(clean)
        finally:
            with _LOCK:
                _RUNTIME["runningOp"] = ""
            try:
                _RUN_LOCK.release()
            except RuntimeError:
                pass

    threading.Thread(target=_job, name="hb-shide-restore", daemon=True).start()
    return True, total

def set_enabled(enabled):
    with _LOCK:
        _S["enabled"] = bool(enabled)
        _save_locked()
    if enabled:
        trigger("scan")


def set_idle_seconds(seconds):
    try:
        n = int(seconds)
    except Exception:
        n = 120
    n = min(3600, max(60, n))
    with _LOCK:
        _S["idleSeconds"] = n
        _save_locked()


def unprotect(ids):
    """取消保护后给 10 分钟宽限期，避免刚取消就立刻被收走。"""
    clean = set(str(x) for x in (ids or []) if x)
    now_ms = _now_ms()
    with _LOCK:
        _S["protectIds"] = [x for x in _S["protectIds"] if str(x) not in clean]
        for c in clean:
            _S["protectInfo"].pop(c, None)
            _S["snoozeUntil"][c] = now_ms + AUTO_GRACE_SECONDS * 1000
        _save_locked()


def get_status():
    with _LOCK:
        now = _now_ms()
        running_op = _RUNTIME["runningOp"]
        hist = list(_S["history"])
        prot_ids = list(_S["protectIds"])
        prot_info = dict(_S["protectInfo"])
        payload = {
            "ok": True,
            "enabled": bool(_S["enabled"]),
            "idleSeconds": int(_S["idleSeconds"]),
            "running": bool(running_op),
            "runningOp": running_op,
            "opDone": int(_RUNTIME["opDone"]),
            "opTotal": int(_RUNTIME["opTotal"]),
            "lastRunAt": int(_RUNTIME["lastRunAt"]),
            "lastRunSummary": _RUNTIME["lastRunSummary"],
            "lastError": _RUNTIME["lastError"],
            "historyCount": len(hist),
            "history": hist,
            "protectIds": prot_ids,
            "protectInfo": prot_info,
            "protectCount": len(prot_ids),
            "projectCount": int(_RUNTIME["projectCount"]),
            "projectConvCount": int(_RUNTIME["projectConvCount"]),
            "lastPreviewAt": int(_RUNTIME["lastPreviewAt"]),
            "lastPreview": _RUNTIME["lastPreview"],
            "now": now,
        }
    return payload


def _loop():
    # 启动后先等 8 秒让服务与页面就绪，再每 20 秒自动检查一次
    if _STOP.wait(8):
        return
    while not _STOP.is_set():
        try:
            trigger("auto")
        except Exception:
            pass
        _STOP.wait(SCAN_INTERVAL)
