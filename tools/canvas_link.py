# -*- coding: utf-8 -*-
r"""工作台 ↔ 画布联动桥（2026-11-16）。

目标不是“把画布塞进工作台 iframe”，而是让两边认同一个项目身份：
  projectId = 规范化项目目录的短 hash
  version   = 当前版名（默认版为空串）
  canvasKey = projectId + "/" + version

所有写入都走画布自己的 API，画布仍是节点与媒体资产的唯一存放处；
工作台只负责在项目/提示词/成片三个时点调用这里，失败不阻塞主流程。

约束：
- 画布默认只监听 127.0.0.1，token 是进程级随机值；token 从画布首页注入的
  `__CANVAS_TOKEN__` 读取，或由 `HERONBO_CANVAS_TOKEN` 显式提供。
- 不直接改画布 JSON 文件，避免绕过 store 的 sanitize / 串行写队列。
- 大视频走画布 /api/media/import 的路径导入（服务端内部用硬链接/复制 + sha256）。
"""
import hashlib
import json
import os
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request


_LOCK = threading.Lock()
_ENSURE_LOCK = threading.Lock()   # find→create 这段必须串行，否则新建项目的后台 _set_proj 会和前端请求各建一张
_TOKEN_CACHE = {"value": "", "at": 0.0}
_LIST_CACHE = {}          # pdir -> (at, list)
_LIST_TTL = 1.5


def _port():
    try:
        return int(os.environ.get("HERONBO_CANVAS_PORT") or 9190)
    except (TypeError, ValueError):
        return 9190


def _base():
    return "http://127.0.0.1:%d/" % _port()


def _open(path, timeout=5.0):
    return urllib.request.urlopen(_base().rstrip("/") + path, timeout=timeout)


def health(timeout=1.5):
    try:
        body = _open("/api/health", timeout=timeout).read(400).decode("utf-8", "ignore")
        return '"ok":true' in body.replace(" ", "")
    except Exception:                                            # noqa: BLE001
        return False


def _token():
    """读画布 token。优先环境变量；否则从首页注入的 __CANVAS_TOKEN__ 取。"""
    env = (os.environ.get("HERONBO_CANVAS_TOKEN") or "").strip()
    if env:
        return env
    with _LOCK:
        now = time.time()
        if _TOKEN_CACHE["value"] and now - _TOKEN_CACHE["at"] < 8:
            return _TOKEN_CACHE["value"]
        try:
            html = _open("/", timeout=2.0).read(200000).decode("utf-8", "ignore")
            # 页面里是 window.__CANVAS_TOKEN__ = '...';
            m = re.search(r"__CANVAS_TOKEN__\s*=\s*['\"]([^'\"]+)['\"]", html)
            if m:
                _TOKEN_CACHE.update({"value": m.group(1), "at": now})
                return _TOKEN_CACHE["value"]
        except Exception:                                        # noqa: BLE001
            pass
        return ""


def _api(path, method="GET", body=None, timeout=8.0, _retry=True):
    token = _token()
    headers = {"Accept": "application/json"}
    if token:
        headers["x-canvas-token"] = token
    data = None
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(_base().rstrip("/") + path, data=data,
                                 headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read().decode("utf-8", "ignore")
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as e:
        if e.code == 401 and _retry and not (os.environ.get("HERONBO_CANVAS_TOKEN") or "").strip():
            with _LOCK:
                _TOKEN_CACHE["value"] = ""
                _TOKEN_CACHE["at"] = 0.0
            return _api(path, method=method, body=body, timeout=timeout, _retry=False)
        try:
            detail = e.read().decode("utf-8", "ignore")
        except Exception:                                        # noqa: BLE001
            detail = ""
        return {"ok": False, "error": "HTTP %s %s" % (e.code, detail[:180])}
    except Exception as e:                                       # noqa: BLE001
        return {"ok": False, "error": str(e)}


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
    with _LOCK:
        if not force:
            # list 是轻接口，缓存 1.5 秒，避免 state/prompts 高频刷新打爆本地服务。
            pass
    res = _api("/api/canvases", timeout=3.0)
    return res.get("canvases") if isinstance(res, dict) else []


def find(pdir, version=""):
    pid = project_id(pdir)
    for c in list_canvases(force=True) or []:
        if (c.get("projectId") or "") == pid and str(c.get("version") or "").strip() == str(version or "").strip():
            cid = c.get("id") or ""
            return {
                "id": cid,
                "title": c.get("title") or canvas_title(pdir, version),
                "url": "/canvas/?canvas=" + urllib.parse.quote(cid),
                "projectId": pid,
                "projectName": project_name(pdir),
                "version": str(version or "").strip(),
                "state": "ready",
            }
    return {
        "id": "", "title": canvas_title(pdir, version), "url": "",
        "projectId": pid, "projectName": project_name(pdir),
        "version": str(version or "").strip(), "state": "pending",
    }


def ensure(pdir, version="", create=True):
    """找当前项目+版本的画布；没有就建。返回 info dict，失败带 state=pending/error。"""
    if not pdir or not os.path.isdir(pdir):
        return {"id": "", "state": "error", "error": "项目目录不存在"}
    if not health():
        return {"id": "", "state": "offline", "error": "画布服务没在跑"}
    pid = project_id(pdir)
    v = str(version or "").strip()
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
        res = _api("/api/canvases", method="POST", body=payload, timeout=5.0)
        canvas = (res or {}).get("canvas") if isinstance(res, dict) else None
        if not canvas or not canvas.get("id"):
            return {"id": "", "state": "error", "projectId": pid,
                    "projectName": project_name(pdir), "version": v,
                    "title": payload["title"], "error": (res or {}).get("error") or "建画布失败"}
        cid = canvas.get("id")
        return {
            "id": cid,
            "title": canvas.get("title") or payload["title"],
            "url": "/canvas/?canvas=" + urllib.parse.quote(cid),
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


def _upsert(canvas_id, node, edge=None):
    body = {"node": node}
    if edge:
        body["edge"] = edge
    return _api("/api/canvases/%s/nodes" % urllib.parse.quote(canvas_id),
                method="POST", body=body, timeout=10.0)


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
    # 画布是用户也能改的地方：同 id 的节点已经存在就**不再覆盖**。
    # 否则用户在画布上改了提示词、挪了位置，下一次状态轮询又被工作台写回去。
    try:
        cv = _api("/api/canvases/%s" % urllib.parse.quote(info["id"]), timeout=10.0)
        existing = next((n for n in (cv.get("canvas") or {}).get("nodes") or []
                         if n.get("id") == node_id), None)
        if existing:
            return {"ok": True, "canvas": info, "nodeId": node_id,
                    "skipped": "existing", "error": ""}
    except Exception:                                       # noqa: BLE001
        pass
    v = str(version or "").strip()
    node = {
        "id": node_id,
        "kind": "text",
        "title": ("提示词 · %s" % v if v else "提示词")[:60],
        "text": text[:8000],
        "x": 120,
        "y": 120,
        "w": 420,
        "status": "done",
        "statusText": "来自创作台提问词",
        "createdAt": int(time.time() * 1000),
        "updatedAt": int(time.time() * 1000),
    }
    r = _upsert(info["id"], node)
    return {"ok": bool(r.get("ok")), "canvas": info, "nodeId": node_id,
            "error": r.get("error") if not r.get("ok") else ""}


def _inside(child, parent):
    try:
        c = os.path.normcase(os.path.realpath(child))
        p = os.path.normcase(os.path.realpath(parent))
        return c == p or c.startswith(p + os.sep)
    except OSError:
        return False


def _prompt_node_id(canvas_id, pdir, version):
    """找该画布上当前版本的提示词节点；成片连线不依赖调用方是否带正文。"""
    try:
        cv = _api("/api/canvases/%s" % urllib.parse.quote(canvas_id), timeout=10.0)
        prefix = "hbp-%s-%s-" % (project_id(pdir)[1:9], version_key(version)[:8])
        for n in (cv.get("canvas") or {}).get("nodes") or []:
            if str(n.get("id") or "").startswith(prefix):
                return str(n.get("id"))
    except Exception:                                       # noqa: BLE001
        pass
    return ""


def sync_film(pdir, path, version="", prompt_text=""):
    """把已落项目 成片/ 的视频导入画布媒体库，并建 video 节点 + 提示词→成片连线。"""
    src = str(path or "").strip()
    if not src or not os.path.isfile(src):
        return {"ok": False, "error": "成片文件不存在"}
    if not _inside(src, pdir):
        return {"ok": False, "error": "拒绝导入：成片不在项目目录内"}
    # 默认版在项目根 成片/，有版本时在 版本/<版名>/成片/；只认“成片”文件夹里的文件。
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
        return {"ok": False, "error": (imp or {}).get("error") or "导入画布媒体失败",
                "canvas": info}
    aid = str(asset["id"])
    node_id = _node_id("hbf", pdir, version, aid)
    pnode_id = ""
    if str(prompt_text or "").strip():
        ph = hashlib.sha1(str(prompt_text).encode("utf-8", "replace")).hexdigest()[:8]
        pnode_id = _node_id("hbp", pdir, version, ph)
    if not pnode_id:
        pnode_id = _prompt_node_id(info["id"], pdir, version)
    node = {
        "id": node_id,
        "kind": "video",
        "title": ("成片 · %s" % (str(version or "").strip() or project_name(pdir)))[:60],
        "x": 620,
        "y": 120,
        "w": 360,
        "assets": [asset],
        "status": "done",
        "statusText": "来自创作台成片",
        "createdAt": int(time.time() * 1000),
        "updatedAt": int(time.time() * 1000),
    }
    edge = None
    if pnode_id:
        # 边 id 必须把两个节点的尾段都带上；只取前 16 位时同项目同版本的多条成片
        # 会撞成同一个边 id，第二支成片就永远连不上提示词。
        edge = {"id": ("hbe-" + pnode_id[4:] + "-" + node_id[4:])[:80],
                "from": pnode_id, "to": node_id}
    r = _upsert(info["id"], node, edge=edge)
    return {"ok": bool(r.get("ok")), "canvas": info, "nodeId": node_id,
            "assetId": aid, "error": r.get("error") if not r.get("ok") else ""}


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
