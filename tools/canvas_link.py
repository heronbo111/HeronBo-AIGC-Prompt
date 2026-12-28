# -*- coding: utf-8 -*-
r"""工作台 ↔ 画布联动桥。

项目身份规则：
  projectId = 规范化项目目录的短 hash
  version   = 当前版名（默认版为空串）
  canvasKey = projectId + "/" + version

所有写入都走画布自己的 HTTP 接口，画布仍是节点与媒体资产的唯一存放处。
原生生成遵守两段式确认：预检只传 confirmed=False，只有调用方明确传 confirmed=True
（布尔 True，不接受字符串或数字冒充）才传 True，连接层绝不把确认值改成 True，
也不在失败或超时时自动重发确认、不切换到任何积分或命令行通道。

约束：
- 只连本机回环上的画布服务，目标来自 HERONBO_CANVAS_URL 或 HERONBO_CANVAS_PORT
  （默认 9190）。显式指定目标后连接失败也不会去扫别的本机服务。
- 令牌优先读 HERONBO_CANVAS_TOKEN，否则从画布首页注入的 __CANVAS_TOKEN__ 读取。
- 大媒体下载流式落盘，先写临时文件再原子改名，失败不留半截文件。
"""
import hashlib
import http.client
import io
import json
import math
import os
import re
import shutil
import socket
import threading
import time
import urllib.error
import urllib.parse
import urllib.request


_LOCK = threading.Lock()
_ENSURE_LOCK = threading.Lock()
_POOL_LOCK = threading.Lock()
_POOL = {}
_POOL_MAX_IDLE = 12
_TOKEN_CACHE = {"value": "", "at": 0.0, "base": ""}

# 界面禁词与原始报错特征：出现在要返回给界面的 error/message 里时换成白话提示。
_BANNED_RE = re.compile(
    r"(端口|进程|(?<![A-Za-z])ip(?![A-Za-z])|(?<![A-Za-z])pid(?![A-Za-z])|"
    r"(?<![A-Za-z])cdp(?![A-Za-z])|(?<![A-Za-z])cli(?![A-Za-z])|"
    r"(?<![A-Za-z])api(?![A-Za-z])|canvas\s*id|cws_|doubao2api|gateway|"
    r"(?<![A-Za-z])token(?![A-Za-z])|websocket|__hbreq|(?<![A-Za-z])bridge(?![A-Za-z])|"
    r"17982|traceback|urlopen|winerror|errno|https?://|127\.0\.0\.1|(\{\s*[\"'])|(<[A-Za-z/][^>]*>))",
    re.IGNORECASE,
)

_MODEL_LABEL_TO_ID = {
    "seedream 5.5": "seedream_5.5",
    "seedream 5.0 pro": "seedream_5.0_pro",
    "seedream 5.0 flash": "seedream_5.0_flash",
    "seedream 4.5": "seedream_4.5",
    "seedance 2.6": "seedance_2.6",
    "seedance_v2.6": "seedance_2.6",
    "seedance 2.6 flash": "seedance_2.6_flash",
    "seedance_v2.6_flash": "seedance_2.6_flash",
    "seedance 2.5": "seedance_2.5",
    "seedance_v2.5": "seedance_2.5",
    "seedance 2.5 flash": "seedance_2.5_flash",
    "seedance_v2.5_flash": "seedance_2.5_flash",
    "seedance 2.0": "seedance_2.0",
    "seedance_v2.0_std": "seedance_2.0",
    "seedance 2.0 fast": "seedance_2.0_fast",
    "seedance_v2.0": "seedance_2.0_fast",
    "seedance 2.0 mini": "seedance_2.0_mini",
    "seedance_v2.0_mini": "seedance_2.0_mini",
}


def _port():
    try:
        return int(os.environ.get("HERONBO_CANVAS_PORT") or 9190)
    except (TypeError, ValueError):
        return 9190


def _base():
    """画布根地址（带结尾斜杠），只接受本机回环地址。"""
    raw = (os.environ.get("HERONBO_CANVAS_URL") or "").strip()
    if raw:
        try:
            u = urllib.parse.urlparse(raw if "://" in raw else "http://" + raw)
            if u.scheme == "http" and u.hostname in ("127.0.0.1", "localhost"):
                netloc = u.hostname + ((":%d" % u.port) if u.port else "")
                prefix = (u.path or "").rstrip("/")
                return "http://%s%s/" % (netloc, prefix)
        except ValueError:
            pass
    return "http://127.0.0.1:%d/" % _port()


def _base_target():
    u = urllib.parse.urlparse(_base())
    host = u.hostname or "127.0.0.1"
    port = u.port or 80
    prefix = (u.path or "").rstrip("/")
    return (host, port, prefix)


def _close_conn(conn):
    if conn is not None:
        try:
            conn.close()
        except Exception:                                        # noqa: BLE001
            pass


def _checkout(key, timeout):
    host, port = key
    now = time.time()
    with _POOL_LOCK:
        lst = _POOL.setdefault(key, [])
        while lst:
            conn, used_at = lst.pop()
            if now - used_at > 30:
                _close_conn(conn)
                continue
            try:
                conn.timeout = timeout
                if conn.sock is not None:
                    conn.sock.settimeout(timeout)
                return conn, True
            except Exception:                                    # noqa: BLE001
                _close_conn(conn)
    return http.client.HTTPConnection(host, port, timeout=timeout), False


def _release(key, conn, reusable):
    if not reusable or conn is None:
        _close_conn(conn)
        return
    with _POOL_LOCK:
        lst = _POOL.setdefault(key, [])
        if len(lst) < _POOL_MAX_IDLE:
            lst.append((conn, time.time()))
            return
    _close_conn(conn)


def _request_once(method, target, headers, body_bytes, timeout, stream_file=None, allow_stale_retry=False):
    """在池化连接上执行一次请求；响应读尽后才归还连接。

    普通模式返回 (status, body_bytes)，传 stream_file 时流式写入文件并返回 (status, 写入字节数)。
    仅当复用的空闲连接被对端提前关闭（还没进业务处理）且 allow_stale_retry 为真时换新连接重试一次。
    """
    host, port, prefix = _base_target()
    key = (host, port)
    full_target = prefix + target if target.startswith("/") else target
    for attempt in range(2):
        conn, reused = _checkout((host, port), timeout)
        reusable = False
        try:
            hdrs = dict(headers or {})
            hdrs["Connection"] = "keep-alive"
            conn.request(method, full_target or "/", body=body_bytes, headers=hdrs)
            resp = conn.getresponse()
            status = resp.status
            if stream_file is not None and status < 400:
                written = 0
                while True:
                    chunk = resp.read(1024 * 1024)
                    if not chunk:
                        break
                    stream_file.write(chunk)
                    written += len(chunk)
                stream_file.flush()
                reusable = not resp.will_close
                return status, written
            raw = resp.read()
            reusable = not resp.will_close
            return status, raw
        except Exception as exc:
            if stream_file is not None:
                try:
                    stream_file.seek(0)
                    stream_file.truncate()
                    stream_file.flush()
                except Exception:                                # noqa: BLE001
                    pass
            _release(key, conn, False)
            conn = None
            stale_closed = isinstance(exc, (http.client.RemoteDisconnected, ConnectionResetError, BrokenPipeError))
            if not (allow_stale_retry and attempt == 0 and reused and stale_closed):
                raise
        finally:
            if conn is not None:
                _release(key, conn, reusable)
    raise RuntimeError("request failed")


def _open(path, timeout=5.0):
    """GET 请求并返回带 status 的可读缓冲（保持原有 with 用法）。"""
    status, raw = _request_once("GET", path, {"Accept": "application/json"}, None, timeout,
                                allow_stale_retry=True)
    if status >= 400:
        raise urllib.error.HTTPError(_base().rstrip("/") + path, status, "HTTP Error", {}, io.BytesIO(raw))
    buf = io.BytesIO(raw)
    buf.status = status
    return buf


def _plain_text(value, fallback, limit=200):
    """把要显示给用户的话洗干净：白话原样保留，夹带英文报错、地址或 JSON 的换成兜底话术。"""
    s = str(value or "").strip()
    if not s or len(s) > 600 or _BANNED_RE.search(s):
        return fallback
    if len(s) > limit:
        cut = max(s.rfind("。", 0, limit), s.rfind("；", 0, limit), s.rfind("\n", 0, limit))
        s = s[:cut + 1] if cut >= 20 else s[:limit].rstrip() + "…"
    return s


def _is_failure(res):
    return isinstance(res, dict) and res.get("ok") is False and bool(res.get("error"))


def _clean_result_messages(res, fallback):
    """成功返回包保持原样；只有其中夹带禁词的错误话术才改写成人话。"""
    if not isinstance(res, dict):
        return res
    out = dict(res)
    for key in ("error", "message"):
        if key in out and out[key]:
            out[key] = _plain_text(out[key], fallback)
    return out


def health(timeout=1.5):
    try:
        with _open("/api/health", timeout=timeout) as r:
            body = r.read(400).decode("utf-8", "ignore")
        return '"ok":true' in body.replace(" ", "")
    except Exception:                                            # noqa: BLE001
        return False


def _token():
    """读画布令牌。优先环境变量；否则从首页注入的 __CANVAS_TOKEN__ 取。"""
    env = (os.environ.get("HERONBO_CANVAS_TOKEN") or "").strip()
    if env:
        return env
    base = _base()
    with _LOCK:
        now = time.time()
        if (_TOKEN_CACHE["value"] and _TOKEN_CACHE.get("base") == base
                and now - _TOKEN_CACHE["at"] < 8):
            return _TOKEN_CACHE["value"]
        try:
            with _open("/", timeout=2.0) as r:
                html = r.read(200000).decode("utf-8", "ignore")
            m = re.search(r"__CANVAS_TOKEN__\s*=\s*['\"]([^'\"]+)['\"]", html)
            val = (m.group(1) or "").strip() if m else ""
            if val and not val.startswith("__"):
                _TOKEN_CACHE.update({"value": val, "at": now, "base": base})
                return val
        except Exception:                                        # noqa: BLE001
            pass
        _TOKEN_CACHE.update({"value": "", "at": 0.0, "base": base})
        return ""


def _http_fallback(status, path=""):
    if status in (401, 403):
        return "画布授权过期了，刷新一下画布页面再试"
    if status == 404:
        if str(path).startswith("/api/generate"):
            return "生成接口暂时没找到，先刷新画布页面再试"
        return "要用的画布、素材或任务找不到了，刷新后再试"
    if status == 409:
        return "画布刚在别处改过，刷新后再试"
    if status == 400:
        return "参数有点问题，检查一下提示词和素材再试"
    if status in (502, 503, 504):
        return "豆包那边暂时没准备好，先确认豆包工作已打开，稍等再试"
    return "画布服务出了点问题，稍后重试一下"


def _classify_exception(exc, confirmed=False):
    """把网络异常分成断连、超时、中途断开三类，返回 (code, 白话提示, 是否可能已经提交)。"""
    reason = exc.reason if isinstance(exc, urllib.error.URLError) else exc
    text = str(reason or exc or "")
    is_timeout = isinstance(reason, (socket.timeout, TimeoutError)) or "timed out" in text.lower() or "timeout" in text.lower()
    is_refused = isinstance(reason, ConnectionRefusedError) or "10061" in text or "refused" in text.lower()
    is_dropped = isinstance(reason, (http.client.RemoteDisconnected, ConnectionResetError, http.client.IncompleteRead)) or "remotedisconnected" in text.lower() or "reset" in text.lower()
    if is_timeout:
        if confirmed:
            return "TIMEOUT", "提交后画布没及时回话，先打开画布看看节点或任务列表有没有已经在跑的，确认没有再重试", True
        return "TIMEOUT", "画布响应有点慢，稍后点重试一下", False
    if is_refused:
        return "OFFLINE", "画布服务没在跑，先打开画布再试", False
    if is_dropped and confirmed:
        return "DISCONNECTED", "提交途中跟画布断了线，先去画布节点或任务列表确认有没有已经在跑的任务，别急着重复提交", True
    return "OFFLINE", "连不上画布服务，先打开画布再试", False


def _api(path, method="GET", body=None, timeout=8.0, _retry=True):
    """请求画布接口，返回 dict。查询和未确认预检在鉴权被拒时换令牌重试一次；确认提交绝不重发。"""
    token = _token()
    headers = {"Accept": "application/json"}
    if token:
        headers["x-canvas-token"] = token
    data = None
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json"
    is_confirm_body = isinstance(body, dict) and body.get("confirmed") is True and path.startswith("/api/generate")
    allow_stale = (method == "GET") or (path.startswith("/api/generate") and isinstance(body, dict)
                                        and body.get("confirmed") is False and not is_confirm_body)
    try:
        status, raw_bytes = _request_once(method, path, headers, data, timeout, allow_stale_retry=allow_stale)
    except Exception as e:                                       # noqa: BLE001
        is_confirm = is_confirm_body
        code, msg, uncertain = _classify_exception(e, confirmed=is_confirm)
        out = {"ok": False, "error": msg, "message": msg, "code": code}
        if path.startswith("/api/generate"):
            out["confirmed"] = is_confirm
            if is_confirm:
                out["uncertain"] = bool(uncertain)
        return out
    raw = raw_bytes.decode("utf-8", "ignore") if raw_bytes else ""
    if status >= 400:
        detail = raw[:65536]
        if status in (401, 403) and is_confirm_body:
            # 鉴权在进业务前已拦下，只清内存里的旧令牌缓存供用户下次点击时重取；本次立即失败返回，绝不重发。
            with _LOCK:
                _TOKEN_CACHE.update({"value": "", "at": 0.0, "base": _base()})
            msg = "画布凭证过期了，这次没有提交生成，请再点一次生成（会自动重新获取凭证）"
            return {"ok": False, "error": msg, "message": msg, "code": "AUTH_EXPIRED",
                    "httpStatus": status, "confirmed": True, "uncertain": False}
        if status in (401, 403) and _retry and not (os.environ.get("HERONBO_CANVAS_TOKEN") or "").strip():
            with _LOCK:
                _TOKEN_CACHE.update({"value": "", "at": 0.0, "base": _base()})
            return _api(path, method=method, body=body, timeout=timeout, _retry=False)
        server_msg = ""
        server_code = ""
        try:
            parsed = json.loads(detail) if detail else None
            if isinstance(parsed, dict):
                server_msg = str(parsed.get("error") or parsed.get("message") or "").strip()
                cand = str(parsed.get("code") or "").strip()
                if re.match(r"^[A-Z][A-Z0-9_]{2,40}$", cand) and not _BANNED_RE.search(cand):
                    server_code = cand
        except Exception:                                        # noqa: BLE001
            server_msg = ""
        err = _plain_text(server_msg, _http_fallback(status, path))
        out = {"ok": False, "error": err, "message": err,
               "code": server_code or ("HTTP_%d" % status), "httpStatus": status}
        if path.startswith("/api/generate"):
            out["confirmed"] = is_confirm_body
            if is_confirm_body:
                out["uncertain"] = False
        return out
    try:
        parsed = json.loads(raw) if raw else {}
    except ValueError:
        return {"ok": False, "error": "画布返回的内容没看懂，刷新后再试",
                "message": "画布返回的内容没看懂，刷新后再试", "code": "BAD_RESPONSE"}
    if not isinstance(parsed, dict):
        return {"data": parsed, "ok": True}
    if parsed.get("ok") is False and (parsed.get("error") or parsed.get("message")):
        err = _plain_text(parsed.get("error") or parsed.get("message"), "操作没成功，稍后重试一下")
        parsed = dict(parsed)
        parsed["error"] = err
        parsed["message"] = _plain_text(parsed.get("message"), err)
    return parsed


def project_id(pdir):
    """项目目录的稳定短 id；重命名会让 link 换一张画布，但不会串到别的项目。"""
    p = os.path.normcase(os.path.realpath(str(pdir or "").strip()))
    h = hashlib.sha1(p.encode("utf-8", "replace")).hexdigest()
    return "p" + h[:16]


def project_name(pdir):
    return os.path.basename(str(pdir or "").rstrip("\\/")) or "未命名项目"


def version_key(version=""):
    v = str(version or "").strip()
    if not v:
        return "default"
    h = hashlib.sha1(v.encode("utf-8", "replace")).hexdigest()
    return "v" + h[:8]


def canvas_title(pdir, version=""):
    name = project_name(pdir)
    v = str(version or "").strip()
    title = name if not v else ("%s · %s" % (name, v))
    return title[:60]


def _canvas_url(cid, pdir, version=""):
    qs = [("canvas", str(cid or ""))]
    d = str(pdir or "").strip()
    if d:
        qs.append(("project", d))
        qs.append(("projectName", project_name(d)))
    v = str(version or "").strip()
    if v:
        qs.append(("version", v))
    return "/canvas/?" + urllib.parse.urlencode(qs)


def _match(canvases, pid, version):
    v = str(version or "").strip()
    for c in canvases or []:
        if not isinstance(c, dict):
            continue
        if (c.get("projectId") or "") != pid:
            continue
        # 老画布没有 version 字段时，只允许默认版匹配；避免把全局画布误认成项目画布。
        if str(c.get("version") or "").strip() == v:
            return c
    return None


def list_canvases(force=False):
    res = _api("/api/canvases", timeout=3.0)
    items = res.get("canvases") if isinstance(res, dict) else None
    return [c for c in items if isinstance(c, dict)] if isinstance(items, list) else []


def find(pdir, version=""):
    pid = project_id(pdir)
    v = str(version or "").strip()
    c = _match(list_canvases(force=True), pid, v)
    if c:
        cid = c.get("id") or ""
        return {
            "id": cid,
            "title": c.get("title") or canvas_title(pdir, version),
            "url": _canvas_url(cid, pdir, version),
            "projectId": pid,
            "projectName": project_name(pdir),
            "version": v,
            "state": "ready",
        }
    return {
        "id": "", "title": canvas_title(pdir, version), "url": "",
        "projectId": pid, "projectName": project_name(pdir),
        "version": v, "state": "pending",
    }


def ensure(pdir, version="", create=True):
    """找当前项目+版本的画布；没有就建。返回 info dict，失败带 state=pending/offline/error。"""
    if not pdir or not os.path.isdir(pdir):
        return {"id": "", "state": "error", "error": "项目目录不存在"}
    pid = project_id(pdir)
    v = str(version or "").strip()
    if not health():
        return {"id": "", "state": "offline", "error": "画布服务没在跑",
                "message": "画布服务没在跑，先打开画布再试",
                "projectId": pid, "projectName": project_name(pdir),
                "version": v, "title": canvas_title(pdir, v), "url": ""}
    with _ENSURE_LOCK:
        cur = find(pdir, v)
        if cur.get("id"):
            return cur
        if not create:
            return cur
        payload = {
            "title": canvas_title(pdir, v),
            "projectId": pid,
            "projectName": project_name(pdir),
            "version": v,
        }
        res = _api("/api/canvases", method="POST", body=payload, timeout=8.0)
        canvas = (res or {}).get("canvas") if isinstance(res, dict) else None
        if not canvas or not canvas.get("id"):
            err = (res or {}).get("error") if isinstance(res, dict) else ""
            err = _plain_text(err, "建画布失败，重试一下")
            return {"id": "", "state": "error", "projectId": pid,
                    "projectName": project_name(pdir), "version": v,
                    "title": payload["title"], "url": "", "error": err}
        cid = str(canvas.get("id"))
        return {
            "id": cid,
            "title": canvas.get("title") or payload["title"],
            "url": _canvas_url(cid, pdir, version),
            "projectId": pid,
            "projectName": project_name(pdir),
            "version": v,
            "state": "ready",
        }


def _node_id(prefix, pdir, version, extra=""):
    pid = project_id(pdir)
    vk = version_key(version)
    tail = hashlib.sha1(str(extra or "").encode("utf-8", "replace")).hexdigest()[:8]
    return ("%s-%s-%s-%s" % (prefix, pid[1:9], vk[:8], tail))[:60]


def _read_canvas(canvas_id):
    cid = str(canvas_id or "").strip()
    if not cid:
        return None
    res = _api("/api/canvases/%s" % urllib.parse.quote(cid, safe=""), timeout=10.0)
    cv = res.get("canvas") if isinstance(res, dict) else None
    return cv if isinstance(cv, dict) else None


def _node_asset_ids(node):
    out = set()
    for a in (node or {}).get("assets") or []:
        if isinstance(a, dict) and a.get("id"):
            out.add(str(a["id"]))
        elif isinstance(a, str) and a:
            out.add(a)
    return out


def _edge_id(from_id, to_id):
    raw = "%s>%s" % (from_id, to_id)
    return "hbe-" + hashlib.sha1(raw.encode("utf-8", "replace")).hexdigest()[:24]


def _make_edge(from_id, to_id):
    return {"id": _edge_id(from_id, to_id), "from": str(from_id), "to": str(to_id)}


def _edge_exists(canvas, from_id, to_id):
    for e in (canvas or {}).get("edges") or []:
        if isinstance(e, dict) and str(e.get("from")) == str(from_id) and str(e.get("to")) == str(to_id):
            return True
    return False


def _rect_of(node):
    x = float(node.get("x") or 0)
    y = float(node.get("y") or 0)
    w = float(node.get("w") or 320) or 320
    ratio = str(node.get("ratio") or "").strip()
    h = w * 1.15
    if ":" in ratio:
        try:
            a, b = ratio.split(":", 1)
            fa, fb = float(a), float(b)
            if fa > 0 and fb > 0:
                h = w * fb / fa
        except ValueError:
            pass
    return x, y, w, h + 90


def _find_free_pos(nodes, base_x, base_y, w=360, h=420, ignore_id=""):
    """从偏好位置往右/往下找一个不压到已有卡片的摆放点。"""
    rects = [_rect_of(n) for n in (nodes or [])
             if isinstance(n, dict) and str(n.get("id") or "") != str(ignore_id or "")]
    margin = 36

    def overlaps(nx, ny):
        for rx, ry, rw, rh in rects:
            if (nx < rx + rw + margin and nx + w + margin > rx
                    and ny < ry + rh + margin and ny + h + margin > ry):
                return True
        return False

    x, y = int(base_x), int(base_y)
    for col in range(12):
        nx = x + col * (w + 80)
        if not overlaps(nx, y):
            return nx, y
    for row in range(1, 30):
        ny = y + row * (h + 60)
        for col in range(12):
            nx = x + col * (w + 80)
            if not overlaps(nx, ny):
                return nx, ny
    return x, y + 30 * (h + 60)


def _ratio_of(asset, default="9:16"):
    w = int((asset or {}).get("w") or 0)
    h = int((asset or {}).get("h") or 0)
    if w > 0 and h > 0:
        g = math.gcd(w, h) or 1
        rw, rh = w // g, h // g
        if 1 <= rw <= 32 and 1 <= rh <= 32:
            return "%d:%d" % (rw, rh)
        return "16:9" if w > h else ("1:1" if w == h else "9:16")
    return default


def _upsert(canvas_id, node, edge=None):
    """往画布写节点/连线；优先走单节点写入接口，老服务没这个路由时用整画布读写兜底。"""
    cid = str(canvas_id or "").strip()
    if not cid:
        return {"ok": False, "error": "缺少画布"}
    body = {}
    if isinstance(node, dict) and node.get("id"):
        body["node"] = node
    if isinstance(edge, dict) and edge.get("from") and edge.get("to") and edge["from"] != edge["to"]:
        body["edge"] = edge
    if not body:
        return {"ok": False, "error": "没有要写入的内容"}
    res = _api("/api/canvases/%s/nodes" % urllib.parse.quote(cid, safe=""),
               method="POST", body=body, timeout=15.0)
    if isinstance(res, dict) and not res.get("httpStatus") and not _is_failure(res) and (res.get("ok") or res.get("node") or res.get("canvas") or "ok" not in res):
        if "ok" not in res:
            res = dict(res, ok=True)
        return res
    if isinstance(res, dict) and res.get("httpStatus") in (404, 405):
        return _upsert_via_doc(cid, body.get("node"), body.get("edge"))
    err = (res or {}).get("error") if isinstance(res, dict) else ""
    return {"ok": False, "error": _plain_text(err, "同步到画布失败，重试一下")}


def _upsert_via_doc(cid, node, edge):
    """用通用画布读写保存节点和连线，带版本号冲突重试一次。"""
    for _ in range(2):
        cv = _read_canvas(cid)
        if not cv:
            return {"ok": False, "error": "画布找不到了，刷新后再试"}
        nodes = [dict(n) for n in (cv.get("nodes") or []) if isinstance(n, dict)]
        edges = [dict(e) for e in (cv.get("edges") or []) if isinstance(e, dict)]
        if isinstance(node, dict) and node.get("id"):
            nid = str(node["id"])
            merged = dict(node)
            found = False
            for i, old in enumerate(nodes):
                if str(old.get("id") or "") == nid:
                    merged["createdAt"] = old.get("createdAt") or node.get("createdAt")
                    nodes[i] = merged
                    found = True
                    break
            if not found:
                nodes.append(merged)
        if isinstance(edge, dict) and edge.get("from") and edge.get("to"):
            dup = any(str(e.get("from")) == str(edge["from"]) and str(e.get("to")) == str(edge["to"])
                      for e in edges)
            id_taken = any(str(e.get("id")) == str(edge.get("id")) for e in edges)
            if not dup and not id_taken:
                edges.append(edge)
        put = _api("/api/canvases/%s" % urllib.parse.quote(cid, safe=""),
                   method="PUT",
                   body={"title": cv.get("title") or "", "nodes": nodes, "edges": edges,
                         "baseUpdatedAt": cv.get("updatedAt") or 0},
                   timeout=15.0)
        if isinstance(put, dict) and put.get("httpStatus") == 409:
            continue
        if isinstance(put, dict) and not _is_failure(put):
            return {"ok": True, "node": node, "edge": edge}
        err = (put or {}).get("error") if isinstance(put, dict) else ""
        return {"ok": False, "error": _plain_text(err, "保存到画布失败，重试一下")}
    return {"ok": False, "error": "画布刚在别处改过，刷新后再试"}


def _prompt_node_id(canvas_id, pdir, version):
    """找该画布上当前版本的提示词节点；成片连线不依赖调用方是否带正文。"""
    cv = _read_canvas(canvas_id)
    prefix = "hbp-%s-%s-" % (project_id(pdir)[1:9], version_key(version)[:8])
    for n in (cv or {}).get("nodes") or []:
        if isinstance(n, dict) and str(n.get("id") or "").startswith(prefix):
            return str(n.get("id"))
    return ""


def sync_prompt(pdir, text, version=""):
    """把工作台当前提示词投影为画布文本节点；同文本幂等，不覆盖用户改过的节点。"""
    text = str(text or "").strip()
    if not text:
        return {"ok": False, "skipped": "empty"}
    info = ensure(pdir, version)
    if not info.get("id"):
        return {"ok": False, "error": info.get("error") or "画布不可用", "canvas": info}
    h = hashlib.sha1(text.encode("utf-8", "replace")).hexdigest()[:8]
    node_id = _node_id("hbp", pdir, version, h)
    cv = _read_canvas(info["id"])
    existing = next((n for n in (cv or {}).get("nodes") or []
                     if isinstance(n, dict) and n.get("id") == node_id), None)
    if existing:
        return {"ok": True, "canvas": info, "nodeId": node_id,
                "skipped": "existing", "error": ""}
    v = str(version or "").strip()
    now = int(time.time() * 1000)
    base_x, base_y = _find_free_pos((cv or {}).get("nodes"), 120, 120, w=420, h=300)
    node = {
        "id": node_id,
        "kind": "text",
        "title": ("提示词 · %s" % v if v else "提示词")[:60],
        "text": text[:8000],
        "prompt": text[:8000],
        "x": base_x,
        "y": base_y,
        "w": 420,
        "status": "done",
        "statusText": "来自创作台提示词",
        "createdAt": now,
        "updatedAt": now,
    }
    r = _upsert(info["id"], node)
    ok = bool(r.get("ok"))
    return {"ok": ok, "canvas": info, "nodeId": node_id,
            "error": "" if ok else _plain_text(r.get("error"), "提示词同步到画布失败，重试一下")}


def _inside(child, parent):
    try:
        c = os.path.normcase(os.path.realpath(child))
        p = os.path.normcase(os.path.realpath(parent))
        return c == p or c.startswith(p + os.sep)
    except OSError:
        return False


def sync_film(pdir, path, version="", prompt_text=""):
    """把已落项目 成片/ 的视频同步到画布：已含该素材的视频节点直接复用，不重复建卡。"""
    src = str(path or "").strip()
    if not src or not os.path.isfile(src):
        return {"ok": False, "error": "成片文件不存在"}
    if not _inside(src, pdir):
        return {"ok": False, "error": "拒绝导入：成片不在项目目录内"}
    if os.path.basename(os.path.dirname(os.path.normpath(src))) != "成片":
        return {"ok": False, "error": "拒绝导入：成片不在项目 成片/ 内"}
    info = ensure(pdir, version)
    if not info.get("id"):
        return {"ok": False, "error": info.get("error") or "画布不可用", "canvas": info}
    imp = _api("/api/media/import", method="POST",
               body={"path": src, "projectRoot": pdir,
                     "name": os.path.basename(src)}, timeout=120.0)
    asset = (imp or {}).get("asset") if isinstance(imp, dict) else None
    if not asset or not asset.get("id"):
        err = (imp or {}).get("error") if isinstance(imp, dict) else ""
        return {"ok": False, "error": _plain_text(err, "导入画布媒体失败"),
                "canvas": info}
    aid = str(asset["id"])
    cv = _read_canvas(info["id"]) or {}
    nodes = [n for n in cv.get("nodes") or [] if isinstance(n, dict)]
    node_ids = {str(n.get("id")) for n in nodes if n.get("id")}

    pnode_id = ""
    if str(prompt_text or "").strip():
        ph = hashlib.sha1(str(prompt_text).encode("utf-8", "replace")).hexdigest()[:8]
        cand = _node_id("hbp", pdir, version, ph)
        if cand in node_ids:
            pnode_id = cand
    if not pnode_id:
        for n in nodes:
            if str(n.get("id") or "").startswith("hbp-%s-%s-" % (project_id(pdir)[1:9], version_key(version)[:8])):
                pnode_id = str(n.get("id"))
                break

    existing_node = None
    for n in nodes:
        if n.get("kind") == "video" and aid in _node_asset_ids(n):
            existing_node = n
            break

    if existing_node is not None:
        target_id = str(existing_node.get("id"))
        edge = None
        if pnode_id and pnode_id != target_id and not _edge_exists(cv, pnode_id, target_id):
            edge = _make_edge(pnode_id, target_id)
        if edge is not None:
            r = _upsert(info["id"], None, edge=edge)
            ok = bool(r.get("ok"))
            return {"ok": ok, "canvas": info, "nodeId": target_id,
                    "assetId": aid, "skipped": "existing",
                    "error": "" if ok else _plain_text(r.get("error"), "连线同步失败，重试一下")}
        return {"ok": True, "canvas": info, "nodeId": target_id,
                "assetId": aid, "skipped": "existing", "error": ""}

    node_id = _node_id("hbf", pdir, version, aid)
    pos_x, pos_y = _find_free_pos(nodes, 620, 120, w=360, h=420, ignore_id=node_id)
    now = int(time.time() * 1000)
    node = {
        "id": node_id,
        "kind": "video",
        "title": ("成片 · %s" % (str(version or "").strip() or project_name(pdir)))[:60],
        "x": pos_x,
        "y": pos_y,
        "w": 360,
        "ratio": _ratio_of(asset, "9:16"),
        "assets": [asset],
        "activeAssetId": aid,
        "status": "done",
        "statusText": "来自创作台成片",
        "createdAt": now,
        "updatedAt": now,
    }
    if str(prompt_text or "").strip():
        node["prompt"] = str(prompt_text).strip()[:8000]
    edge = None
    if pnode_id and pnode_id != node_id and not _edge_exists(cv, pnode_id, node_id):
        edge = _make_edge(pnode_id, node_id)
    r = _upsert(info["id"], node, edge=edge)
    ok = bool(r.get("ok"))
    return {"ok": ok, "canvas": info, "nodeId": node_id,
            "assetId": aid, "error": "" if ok else _plain_text(r.get("error"), "成片同步到画布失败，重试一下")}


def sync_film_dir(pdir, version="", prompt_text=""):
    """把项目 成片/ 下尚未进画布的视频批量补一遍；已存在的节点由画布 upsert 幂等。"""
    d = os.path.join(str(pdir or ""), "成片")
    if not os.path.isdir(d):
        return []
    out = []
    for name in sorted(os.listdir(d)):
        p = os.path.join(d, name)
        if os.path.isfile(p) and os.path.splitext(name)[1].lower() in (".mp4", ".mov", ".webm", ".mkv"):
            out.append(sync_film(pdir, p, version=version, prompt_text=prompt_text))
    return out


def info_for_state(pdir, version=""):
    """state 里用：只查不建，离线也不报错。"""
    if not pdir or not os.path.isdir(pdir):
        return {"id": "", "state": "none"}
    if not health():
        return {"id": "", "state": "offline", "projectId": project_id(pdir),
                "projectName": project_name(pdir), "version": str(version or "").strip()}
    return find(pdir, version)


# ── 原生通道连接封装（预检 / 确认 / 查询 / 结果同步） ──────────


def native_status():
    """查豆包原生直连状态（只读，超时 5 秒）；画布服务没开或没响应时给白话提示。"""
    res = _api("/api/native/status", method="GET", timeout=5.0)
    failed = (not isinstance(res, dict) or bool(res.get("httpStatus"))
              or res.get("code") in ("OFFLINE", "TIMEOUT", "DISCONNECTED", "BAD_RESPONSE")
              or (res.get("ok") is False and not res.get("message") and "state" not in res))
    if not failed:
        out = dict(res)
        out["ok"] = bool(out.get("ok"))
        out["mock"] = bool(out.get("mock"))
        if not out.get("message"):
            out["message"] = "已连上豆包，可以直接生成" if out["ok"] else "豆包状态没读到，点重试一下"
        else:
            out["message"] = _plain_text(out["message"], "豆包状态没读到，点重试一下")
        return out
    return {"ok": False, "message": "画布服务没开，先打开画布"}


def native_models():
    """拉取画布上的豆包模型数组（过滤外部渠道与已下线的旧档位）。"""
    res = _api("/api/models", method="GET", timeout=5.0)
    items = res.get("models") if isinstance(res, dict) else None
    out = []
    for m in items or []:
        if not isinstance(m, dict):
            continue
        mid = str(m.get("id") or m.get("model") or "").strip()
        if not mid or mid == "seedream_4.0":
            continue
        provider = str(m.get("provider") or m.get("providerId") or "doubao").strip()
        if m.get("external") or provider not in ("", "doubao"):
            continue
        if m.get("kind") not in ("image", "video"):
            continue
        out.append(m)
    return out


def _file_signature(path):
    """文件大小 + 首尾各 1MB 哈希，用来判断两个路径是不是同一份内容。"""
    h = hashlib.sha256()
    size = os.path.getsize(path)
    with open(path, "rb") as f:
        head = f.read(1024 * 1024)
        h.update(head)
        if size > 1024 * 1024:
            f.seek(max(0, size - 1024 * 1024))
            h.update(f.read(1024 * 1024))
    return size, h.hexdigest()


def _safe_file_name(name):
    s = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", str(name or "")).strip().rstrip(". ")
    s = s[:120]
    return s or ("material_%d" % int(time.time() * 1000))


def import_media(pdir, file_path, name=""):
    """把本地素材导入画布媒体库并返回 asset；不在项目目录内的先复制进 平台上传/ 再导入。"""
    src = os.path.abspath(str(file_path or "").strip())
    pdir_abs = os.path.abspath(str(pdir or "").strip())
    if not os.path.isfile(src):
        return {"id": "", "ok": False, "error": "素材文件不存在，重新选一下文件"}
    if not pdir_abs:
        return {"id": "", "ok": False, "error": "缺少项目目录"}

    src_for_import = src
    if not _inside(src, pdir_abs):
        up_dir = os.path.join(pdir_abs, "平台上传")
        try:
            os.makedirs(up_dir, exist_ok=True)
            fname = _safe_file_name(os.path.basename(src))
            src_sig = _file_signature(src)
            dest = os.path.join(up_dir, fname)
            if os.path.exists(dest) and src_sig != _file_signature(dest):
                stem, ext = os.path.splitext(fname)
                digest = hashlib.sha1((src + str(os.path.getsize(src))).encode("utf-8", "replace")).hexdigest()[:8]
                dest = os.path.join(up_dir, _safe_file_name("%s_%s%s" % (stem[:70], digest, ext)))
            if not os.path.exists(dest) or src_sig != _file_signature(dest):
                shutil.copy2(src, dest)
            src_for_import = dest
        except OSError:
            return {"id": "", "ok": False, "error": "素材复制进项目文件夹失败，检查一下磁盘空间再试"}

    body = {
        "path": src_for_import,
        "projectRoot": pdir_abs,
        "name": str(name or "").strip() or os.path.basename(src_for_import),
    }
    res = _api("/api/media/import", method="POST", body=body, timeout=120.0)
    asset = res.get("asset") if isinstance(res, dict) else None
    if isinstance(asset, dict) and asset.get("id"):
        return asset
    err = res.get("error") if isinstance(res, dict) else ""
    return {"id": "", "ok": False, "error": _plain_text(err, "素材导入画布失败，重试一下")}


def _local_model_id(kind, model):
    """把显示名或原生型号名整理成画布本地模型 id；本地 id 原样保留。"""
    raw = str(model or "").strip()
    if not raw:
        return "seedream_5.5" if kind == "image" else "seedance_2.5"
    low = raw.lower()
    if low in _MODEL_LABEL_TO_ID:
        return _MODEL_LABEL_TO_ID[low]
    if low.startswith("seedream_") or low.startswith("seedance_"):
        return low
    return raw


def generate_on_canvas(canvas_id, node_id, kind, prompt, model, ratio="9:16",
                       duration=10, quality="", ref_asset_ids=None, confirmed=False):
    """提交画布生成预检或确认生成，返回后端原始 dict。

    confirmed 只有严格等于布尔 True 才按确认提交发送；其余一律按预检 confirmed=False 发送。
    失败或超时不会自动重发，也不会转去任何其他生成通道。
    """
    kind_val = "video" if str(kind or "").strip().lower() == "video" else "image"
    model_id = _local_model_id(kind_val, model)
    ratio_val = str(ratio or "9:16").strip() or "9:16"
    quality_val = str(quality or "").strip()
    try:
        duration_val = int(round(float(duration)))
    except (TypeError, ValueError):
        duration_val = 10
    if duration_val <= 0:
        duration_val = 10
    refs = []
    for r in (ref_asset_ids or []):
        s = str(r or "").strip()
        if s and s not in refs:
            refs.append(s)

    is_confirmed = confirmed is True
    params = {
        "model": model_id,
        "ratio": ratio_val,
        "quality": quality_val,
        "duration": duration_val,
        "count": 1,
    }
    body = {
        "canvasId": str(canvas_id or "").strip(),
        "nodeId": str(node_id or "").strip(),
        "kind": kind_val,
        "prompt": str(prompt or "").strip(),
        "model": model_id,
        "ratio": ratio_val,
        "quality": quality_val,
        "duration": duration_val,
        "count": 1,
        "refAssetIds": refs,
        "engine": "native",
        "params": params,
        "confirmed": is_confirmed,
    }
    res = _api("/api/generate", method="POST", body=body,
               timeout=30.0 if is_confirmed else 15.0)
    return res


def get_task(task_id):
    """按任务编号查画布任务，返回 task dict（含 canvasId、nodeId、status、progress、assets 等）。

    网络抖动或服务暂时没响应时返回空 dict（假值），方便轮询方继续等下一次，不会误判成生成失败。
    """
    tid = str(task_id or "").strip()
    if not tid:
        return {}
    res = _api("/api/tasks/%s" % urllib.parse.quote(tid, safe=""), method="GET", timeout=8.0)
    if isinstance(res, dict) and isinstance(res.get("task"), dict):
        task = dict(res["task"])
        for key in ("error", "message"):
            if task.get(key):
                task[key] = _plain_text(task[key], "任务出了点问题，去画布卡片看看详情")
        return task
    return {}


def cancel_task(task_id):
    """停止画布对本机任务的跟踪；画布已发给豆包的任务由画布如实提示。"""
    tid = str(task_id or "").strip()
    if not tid:
        return {"ok": False, "error": "缺少任务编号"}
    res = _api("/api/tasks/%s/cancel" % urllib.parse.quote(tid, safe=""),
               method="POST", body={}, timeout=10.0)
    if isinstance(res, dict) and res.get("ok"):
        return res
    err = (res or {}).get("error") if isinstance(res, dict) else ""
    return {"ok": False, "error": _plain_text(err, "取消没成功，去画布卡片上点取消试试")}


def download_asset(asset_id, dest_path):
    """把画布素材流式下载到本地文件，成功返回 dest_path，失败返回空字符串。"""
    aid = str(asset_id or "").strip()
    dest = str(dest_path or "").strip()
    if not aid or not dest:
        return ""
    part = "%s.part%d.%d" % (dest, os.getpid(), int(time.time() * 1000))
    ok = False
    try:
        parent = os.path.dirname(os.path.abspath(dest))
        os.makedirs(parent, exist_ok=True)
        with open(part, "wb") as f:
            status, written = _request_once("GET", "/api/media/" + urllib.parse.quote(aid, safe=""),
                                            {"Accept": "*/*"}, None, 120.0,
                                            stream_file=f, allow_stale_retry=True)
        if status != 200 or not written or written <= 0:
            return ""
        os.replace(part, dest)
        ok = True
        return dest
    except Exception:                                            # noqa: BLE001
        return ""
    finally:
        if not ok and os.path.isfile(part):
            try:
                os.remove(part)
            except OSError:
                pass


def sync_storyboard_frame(pdir, image_path, version="", title="分镜图", ref_node_id=""):
    """把分镜图导入画布建 image 节点，并接上提示词节点与上游参考节点的连线。"""
    src = str(image_path or "").strip()
    if not src or not os.path.isfile(src):
        return {"ok": False, "error": "分镜图文件不存在", "nodeId": "", "assetId": ""}
    asset = import_media(pdir, src, name=str(title or "分镜图"))
    aid = str((asset or {}).get("id") or "")
    if not aid:
        return {"ok": False, "error": (asset or {}).get("error") or "分镜图导入画布失败",
                "nodeId": "", "assetId": ""}
    info = ensure(pdir, version)
    if not info.get("id"):
        return {"ok": False, "error": info.get("error") or "画布不可用",
                "canvas": info, "nodeId": "", "assetId": aid}

    cv = _read_canvas(info["id"]) or {}
    nodes = [n for n in cv.get("nodes") or [] if isinstance(n, dict)]
    by_id = {str(n.get("id")): n for n in nodes if n.get("id")}
    node_id = _node_id("hbs", pdir, version, aid)

    ref_id = str(ref_node_id or "").strip()
    ref_node = by_id.get(ref_id) if ref_id and ref_id != node_id else None
    pnode_id = ""
    for n in nodes:
        if str(n.get("id") or "").startswith("hbp-%s-%s-" % (project_id(pdir)[1:9], version_key(version)[:8])):
            pnode_id = str(n.get("id"))
            break

    prefer_x, prefer_y = 620, 120
    if ref_node is not None:
        prefer_x = int(ref_node.get("x") or 120) + int(ref_node.get("w") or 360) + 80
        prefer_y = int(ref_node.get("y") or 120)
    elif pnode_id and pnode_id in by_id:
        pn = by_id[pnode_id]
        prefer_x = int(pn.get("x") or 120) + int(pn.get("w") or 420) + 80
        prefer_y = int(pn.get("y") or 120)
    pos_x, pos_y = _find_free_pos(nodes, prefer_x, prefer_y, w=360, h=420, ignore_id=node_id)

    existing_self = by_id.get(node_id) or {}
    now = int(time.time() * 1000)
    node = {
        "id": node_id,
        "kind": "image",
        "title": str(title or "分镜图").strip()[:60] or "分镜图",
        "x": int(existing_self.get("x") if existing_self.get("x") is not None else pos_x),
        "y": int(existing_self.get("y") if existing_self.get("y") is not None else pos_y),
        "w": 360,
        "ratio": _ratio_of(asset, "9:16"),
        "assets": [asset],
        "activeAssetId": aid,
        "status": "done",
        "statusText": "分镜图",
        "createdAt": existing_self.get("createdAt") or now,
        "updatedAt": now,
    }

    from_ids = []
    for cand in (pnode_id, ref_id if ref_node is not None else ""):
        if cand and cand != node_id and cand in by_id and cand not in from_ids:
            from_ids.append(cand)

    first_edge = None
    extra_froms = []
    for fid in from_ids:
        if _edge_exists(cv, fid, node_id):
            continue
        if first_edge is None:
            first_edge = _make_edge(fid, node_id)
        else:
            extra_froms.append(fid)

    r = _upsert(info["id"], node, edge=first_edge)
    ok = bool(r.get("ok"))
    err = "" if ok else _plain_text(r.get("error"), "分镜同步到画布失败，重试一下")
    if ok:
        for fid in extra_froms:
            r2 = _upsert(info["id"], None, edge=_make_edge(fid, node_id))
            if not r2.get("ok"):
                ok = False
                err = _plain_text(r2.get("error"), "分镜连线没连上，重试一下")
                break
    return {"ok": ok, "canvas": info, "nodeId": node_id,
            "assetId": aid, "error": err}
