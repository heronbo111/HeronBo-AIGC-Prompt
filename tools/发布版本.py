# -*- coding: utf-8 -*-
r"""统一发版：为每个产品版本建一个【不可变】vX.Y.Z Release（Gitee + GitHub），替代旧的
"固定 vendor tag 反复覆盖、仓库看不到迭代"。

为什么（2026-09-29，用户："别人的仓库每个版本迭代都能看见，我想让工作台内置检查更新"）：
  · 旧做法把 score-tool.exe / version.json 挂在固定 tag vendor-日期 上每次覆盖 → 没有版本历史；
  · 新做法：每次发版一个 vX.Y.Z，永久保留、带更新说明；平台 releases/latest 自动指向最新一个，
    工作台经 能力包.latest_release() 取最新，已装用户检查更新即可拿到。

分工（2026-10-16 onedir 起）：
  · 产品本体 → 版本化 vX.Y.Z release：
      - version.json（版本元数据；`pkg` 字段指向在线更新包）
      - HeronBo-Workbench-Update-vX.Y.Z.zip（在线更新包，已装用户「检查更新」下载；打更新包.py 产出）
      - HeronBo-Workbench-Setup-vX.Y.Z.exe（完整安装包，新装/重装；--setup 传入）
    ⚠️ **不再**上传 dist\score-tool.exe：onedir 下它是残缺件（缺旁边的 _internal\），
       老客户端（单文件形态）拿到换上会弄坏程序——version.json 的 exe 字段同时置空（版本.py）。
  · 能力包依赖（wheels / ffmpeg，大件）→ 固定 assets 通道（能力包.ASSETS_TAG），不在此重复挂。

安全：
  · 默认【dry-run】，只打印将做什么；加 --apply 才真正外发；
  · tag 已存在默认报错（防覆盖），除非显式 --force；
  · 令牌用 `git credential fill` 取，全程不打印。

用法：
    python tools\发布版本.py --version 0.4.1                 # 预演（不外发）
    python tools\发布版本.py --version 0.4.1 --apply         # 正式发（双平台）
    python tools\发布版本.py --version 0.4.1 --setup "X:\...\Setup_v0.4.1.exe" --apply
    python tools\发布版本.py --version 0.4.1 --setup "…" --update "…Update-v0.4.1.zip" --apply
"""
import argparse
import hashlib
import json
import mimetypes
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

OWNER_GH, OWNER_GEE, REPO = "heronbo111", "HeronBo", "HeronBo-AIGC-Prompt"
GH_API = "https://api.github.com"
GEE_API = "https://gitee.com/api/v5"

SCORE = os.path.join(HERE, "dist", "score-tool.exe")
LOCAL_VERSION_JSON = os.path.join(HERE, "_version.json")


def log(m):
    print(m, flush=True)


# ---------------- 令牌（不打印） ----------------
def credential(host, username=""):
    """git credential fill 取令牌。

    username 参数用于 Gitee 这类**一个 host 存了多条凭据**的场合（2026-10-07 实踩）：
    本机 gitee.com 有两条 —— `18354149223`（旧、API 401）和 `HeronBo`（有效 PAT）。
    不带 username 提示时 git 默认返回第一条（失效的），API 一直 401；
    带 `username=HeronBo` 提示行才会取到有效那条。
    """
    p = subprocess.run(
        ["git", "credential", "fill"], capture_output=True, text=True,
        input="protocol=https\nhost=%s\n%s\n" % (host, ("username=%s" % username) if username else ""),
        encoding="utf-8", errors="replace", timeout=30)
    for line in (p.stdout or "").splitlines():
        if line.startswith("password="):
            return line.split("=", 1)[1].strip()
    return ""


# ---------------- 本地元数据 ----------------
def prepare_local(version, notes, pkg=None, notes_md=""):
    """生成与将发布一致的 _version.json（版本号 + 更新包指纹）。返回 (meta, version.json 路径)。"""
    import 版本 as ver
    meta = ver.write_local(version=version, notes=notes, pkg=pkg)
    if notes_md:
        meta["notesMd"] = notes_md
        with open(LOCAL_VERSION_JSON, "w", encoding="utf-8", newline="\n") as f:
            json.dump(meta, f, ensure_ascii=False, indent=2)
    return meta, LOCAL_VERSION_JSON


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def find_update_pkg(version, explicit=""):
    """在线更新包（HeronBo-Workbench-Update-v<ver>.zip）：显式路径优先，否则找工作区 _安装包\。"""
    if explicit:
        return explicit if os.path.isfile(explicit) else ""
    cand = os.path.join(os.path.dirname(os.path.dirname(HERE)), "_安装包",
                        "HeronBo-Workbench-Update-v%s.zip" % version)
    return cand if os.path.isfile(cand) else ""


def changelog_notes(version):
    """这一版的更新条目，从 CHANGELOG 对应小节里取。

    2026-12-08 实踩：main 里 prepare_local(wire, "", pkg) 一直传空 notes，
    版本.py 就兜底成「修复了若干问题，改善了使用体验。」——Release 正文和客户端
    「检查更新」弹窗都只剩这句套话，用户根本不知道这版改了什么。
    这里每条只取**加粗标题**（没加粗就取第一个句号前的部分），一句一条；
    大段原因和实现细节留在 CHANGELOG，不塞给使用者。"""
    path = os.path.join(os.path.dirname(HERE), "CHANGELOG.md")
    try:
        txt = open(path, encoding="utf-8").read()
    except OSError:
        return ""
    m = re.search(r"^##\s+v?%s\b(.*?)(?=^##\s+|\Z)" % re.escape(version), txt, re.S | re.M)
    if not m:
        return ""
    items = []
    for line in m.group(1).splitlines():
        line = line.strip()
        if not line.startswith("- "):
            continue
        body = line[2:].strip()
        bold = re.match(r"\*\*(.+?)\*\*", body)
        title = (bold.group(1) if bold else re.split(r"[。；]", body)[0]).strip()
        if title:
            items.append(title)
    return " ｜ ".join(items)


def changelog_notes_md(version):
    """给新版更新公告弹窗用的分组 Markdown：保留「### 新增/优化/修复」与粗体标题+一句话说明。

    只写进 version.json 的 notesMd 附加字段；旧 notes（"标题1 ｜ 标题2"）保持不变，
    老客户端和只写更新条目的 Release 正文都不受影响。
    """
    path = os.path.join(os.path.dirname(HERE), "CHANGELOG.md")
    try:
        txt = open(path, encoding="utf-8").read()
    except OSError:
        return ""
    m = re.search(r"^##\s+v?%s\b(.*?)(?=^##\s+|\Z)" % re.escape(version), txt, re.S | re.M)
    if not m:
        return ""
    out = []
    for raw in m.group(1).splitlines():
        s = raw.strip()
        hm = re.match(r"^###\s+(.+)$", s)
        if hm:
            out.append("")
            out.append("### " + hm.group(1).strip())
            continue
        if not s.startswith("- "):
            continue
        body = s[2:].strip()
        bm = re.match(r"^\*\*(.+?)\*\*\s*[：:]\s*(.+)$", body)
        if bm:
            title, desc = bm.group(1).strip(), bm.group(2).strip()
        else:
            bold = re.match(r"^\*\*(.+?)\*\*", body)
            title = bold.group(1).strip() if bold else ""
            desc = body[bold.end():].lstrip("：: ") if bold else body
        if title:
            out.append(("- **%s**：%s" % (title, desc)) if desc else ("- **%s**" % title))
        elif body:
            out.append("- " + body)
    return "\n".join(out).strip()


def make_body(version, notes, has_setup, setup_name, has_update=True):
    """Release 正文只写更新条目，一句一条；不写怎么装、不写怎么更新。"""
    lines = ["HeronBo 视频工作台 v%s" % version, ""]
    if notes:
        for item in notes.split(" ｜ "):
            if item.strip():
                lines.append("- " + item.strip())
    return "\n".join(lines).strip()


def check_payload_version(version, setup=""):
    """发版前核对：安装包肚子里的载荷是不是这一版。

    2026-11-20 实踩：一键打包只把 setup-common.iss 里的名字刷成新号，载荷还是上一版，
    用户装「v0.7.5」的包，界面却显示 0.7.4。这里直接读载荷自述的版本号，
    对不上就拦下来；顺带看安装包是不是比载荷还老（比载荷旧＝大概率拿旧 Setup 充数）。
    """
    pkg_ver = os.path.normpath(os.path.join(
        os.path.dirname(HERE), "..", "HeronBo-Workbench",
        "installer", "pkg-real", "skill", "tools", "_version.json"))
    if not os.path.isfile(pkg_ver):
        return "找不到载荷版本身份（%s）——先跑一键打包，别直接发" % pkg_ver
    try:
        with open(pkg_ver, encoding="utf-8") as f:
            got = str((json.load(f) or {}).get("version") or "")
    except Exception as e:                                       # noqa: BLE001
        return "载荷版本身份读不出来：%s" % str(e)[:60]
    if got != version:
        return ("载荷自述 %s，这次要发 %s —— 安装包是拿旧载荷编的，先重跑一键打包"
                % (got or "（空）", version))
    if setup and os.path.isfile(setup) and os.path.getmtime(setup) + 60 < os.path.getmtime(pkg_ver):
        return ("安装包比载荷还老（Setup %s / 载荷 %s）—— 多半是上一版留下的，重新编一遍再发"
                % (time.strftime("%m-%d %H:%M", time.localtime(os.path.getmtime(setup))),
                   time.strftime("%m-%d %H:%M", time.localtime(os.path.getmtime(pkg_ver)))))
    return ""



# ---------------- GitHub ----------------
def gh_request(url, tok, method="GET", data=None, ctype="application/json", timeout=600):
    req = urllib.request.Request(url, method=method, data=data)
    req.add_header("Authorization", "Bearer " + tok)
    req.add_header("Accept", "application/vnd.github+json")
    req.add_header("User-Agent", "heronbo-rel")
    req.add_header("X-GitHub-Api-Version", "2022-11-28")
    if data is not None:
        req.add_header("Content-Type", ctype)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read()
            return r.status, (json.loads(raw) if raw else None)
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "replace")[:400]


def gh_tag_exists(tag, tok):
    st, _b = gh_request("%s/repos/%s/%s/releases/tags/%s" % (GH_API, OWNER_GH, REPO, tag),
                        tok, timeout=60)
    return st == 200


def gh_asset_name(name):
    """GitHub 资产名只允许 ASCII 字母数字和 -_.，中文会被替换成 ._ 之类的乱码。
    上传前统一清洗为 ASCII（非合法字符替换为 -），保证下载文件名可读。"""
    base, ext = os.path.splitext(name)
    safe = "".join(c if (c.isascii() and (c.isalnum() or c in "-_.")) else "-" for c in base)
    safe = safe.strip("-.") or "asset"
    while "--" in safe:
        safe = safe.replace("--", "-")
    return safe + (ext.lower() if ext.isascii() else ".bin")


def gh_publish(tag, target, body, files, force):
    tok = credential("github.com")
    if not tok:
        return "拿不到 GitHub 令牌（git credential fill）"
    if gh_tag_exists(tag, tok):
        if not force:
            return "GitHub 已存在 %s（不可变，拒绝覆盖；确需重发请加 --force）" % tag
        log("  [GitHub] %s 已存在，--force 模式：复用并刷新附件" % tag)
        st, rel = gh_request("%s/repos/%s/%s/releases/tags/%s" % (GH_API, OWNER_GH, REPO, tag), tok)
        rid = rel["id"]
        # ⚠️ 复用已存在的 release 时也要刷 body（2026-10-09 实锤「阴阳版」：
        #    v0.5.12 的 release 在正式发版前 14 分钟被提前建出、带着一段谁都没写过的
        #    旧文案；gh_publish 只补附件不刷 body → GitHub 页面文案与 CHANGELOG 对不上。
        #    Gitee 分支同理，见 gee_publish。）
        if rel.get("body") != body:
            st2, _r = gh_request("%s/repos/%s/%s/releases/%s" % (GH_API, OWNER_GH, REPO, rid),
                                 tok, method="PATCH",
                                 data=json.dumps({"body": body}).encode(), timeout=60)
            if st2 in (200, 201):
                log("  [GitHub] body 与 CHANGELOG 不一致 → 已刷新")
            else:
                log("  [GitHub] body 刷新失败 HTTP%s（附件继续传）" % st2)
    else:
        payload = json.dumps({"tag_name": tag, "target_commitish": target,
                              "name": "HeronBo 视频工作台 %s" % tag,
                              "body": body, "prerelease": False, "draft": False}).encode()
        st, rel = gh_request("%s/repos/%s/%s/releases" % (GH_API, OWNER_GH, REPO),
                             tok, method="POST", data=payload, timeout=60)
        if st not in (200, 201):
            return "GitHub 创建 release 失败 HTTP%s %s" % (st, rel)
        rid = rel["id"]
        log("  [GitHub] 已创建 release id=%s" % rid)
    for path in files:
        name = gh_asset_name(os.path.basename(path))
        # ⚠️ 消费端（版本.py remote()）拉的是 `version.json`，本地文件却叫 `_version.json`——
        # 不改名的话 Release 上永远只有错名附件、检查更新 404 拿不到远端版本
        # （2026-10-03 实锤：v0.4.0~0.4.9 全系列中招，界面永远显示"已是最新"）。
        if name == "_version.json":
            name = "version.json"
        # 同名旧附件先删（幂等；不可变版本正常不会有）
        st, rel = gh_request("%s/repos/%s/%s/releases/%s" % (GH_API, OWNER_GH, REPO, "tags/"+tag), tok)
        for a in (rel.get("assets") or []) if isinstance(rel, dict) else []:
            if a.get("name") == name:
                gh_request("%s/repos/%s/%s/releases/assets/%s" % (GH_API, OWNER_GH, REPO, a["id"]),
                           tok, method="DELETE", timeout=60)
        url = "https://uploads.github.com/repos/%s/%s/releases/%s/assets?name=%s" % (
            OWNER_GH, REPO, rid, urllib.parse.quote(name))
        log("  [GitHub] 上传 %s（%.1f MB）…" % (name, os.path.getsize(path) / 1048576.0))
        last_err = ""
        ok = False
        if os.path.getsize(path) > 50 * 1048576:
            # ⚠️ 大件必须走 curl 流式上传：urllib 整块 sendall 传 694MB 必中途停摆
            # （2026-10-03 实测：直连/代理都 30 分钟写超时重试全灭；同一文件 curl
            #  108 秒、6.7MB/s 直接过）。token 走 -K -（stdin 配置），不进 argv 不外显。
            # 2026-10-16 加：直连卡死（0 字节/20 秒、curl 挂着不超时）时，可设
            # HERONBO_UPLOAD_PROXY=http://127.0.0.1:7897 让大件改走本地代理。
            _proxy = os.environ.get("HERONBO_UPLOAD_PROXY", "").strip()
            for attempt in (1, 2, 3):
                # ⚠️ 路径要用正斜杠（curl 配置里反斜杠是转义符，"D:\工作台..." 会被吃成
                #    "D:工作台..."）；配置按 UTF-8 字节喂 stdin（text 模式走 GBK 会把中文路径喂坏）。
                upath = path.replace("\\", "/")
                cfg = ('url = "%s"\nheader = "Authorization: token %s"\n'
                       'header = "Content-Type: application/octet-stream"\n'
                       'data-binary = "@%s"\n' % (url, tok, upath))
                if _proxy:
                    cfg += 'proxy = "%s"\n' % _proxy
                try:
                    r = subprocess.run(
                        ["curl", "-sS", "--ssl-no-revoke", "-o", os.devnull, "-w", "%{http_code}",
                         "--max-time", "1700", "--retry", "2", "--retry-delay", "10", "-K", "-"],
                        input=cfg.encode("utf-8"), capture_output=True, timeout=1800)
                    code = (r.stdout or b"").decode("utf-8", "replace").strip()[-3:]
                    if code in ("200", "201"):
                        ok = True
                        break
                    last_err = "curl HTTP%s %s" % (code, (r.stderr or "")[:150])
                except Exception as e:                              # noqa: BLE001
                    last_err = str(e)[:200]
                log("    上传第%d次失败（%s），重试…" % (attempt, last_err))
        else:
            with open(path, "rb") as f:
                blob = f.read()
            for attempt in (1, 2, 3):                              # 大文件上传易被网络中断，重试兜底
                try:
                    st, b = gh_request(url, tok, method="POST", data=blob,
                                       ctype="application/octet-stream", timeout=1800)
                    if st in (200, 201):
                        ok = True
                        break
                    last_err = "HTTP%s %s" % (st, str(b)[:150])
                except Exception as e:                              # noqa: BLE001
                    last_err = str(e)[:200]
                log("    上传第%d次失败（%s），重试…" % (attempt, last_err))
        if not ok:
            return "GitHub 上传 %s 失败 %s" % (name, last_err)
    return ""


# ---------------- Gitee ----------------
def gee_get(url, timeout=60):
    with urllib.request.urlopen(url, timeout=timeout) as r:
        return json.loads(r.read() or b"{}")


def gee_post_form(url, fields, timeout=60):
    data = urllib.parse.urlencode(fields).encode()
    req = urllib.request.Request(url, data=data, method="POST")
    req.add_header("Content-Type", "application/x-www-form-urlencoded")
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read() or b"{}")


def gee_attach(url, tok, name, path):
    boundary = "----" + uuid.uuid4().hex
    crlf = "\r\n"
    out = b""
    for k, v in (("access_token", tok), ("name", name)):
        out += ('--%s%sContent-Disposition: form-data; name="%s"%s%s%s%s'
                % (boundary, crlf, k, crlf, crlf, v, crlf)).encode()
    with open(path, "rb") as f:
        blob = f.read()
    ct = mimetypes.guess_type(name)[0] or "application/octet-stream"
    out += ('--%s%sContent-Disposition: form-data; name="file"; filename="%s"%s'
            'Content-Type: %s%s%s' % (boundary, crlf, name, crlf, ct, crlf, crlf)).encode()
    out += blob + ("%s--%s--%s" % (crlf, boundary, crlf)).encode()
    req = urllib.request.Request(url, data=out, method="POST")
    req.add_header("Content-Type", "multipart/form-data; boundary=" + boundary)
    with urllib.request.urlopen(req, timeout=1800) as r:
        return json.loads(r.read() or b"{}")


def gee_delete(url, tok):
    """删掉一个 release（token 走 query，DELETE 不带 body）。"""
    req = urllib.request.Request(url + "?" + urllib.parse.urlencode({"access_token": tok}),
                                 method="DELETE")
    with urllib.request.urlopen(req, timeout=60) as r:
        return r.status


def gee_publish(tag, target, body, files, force):
    tok = credential("gitee.com", username="HeronBo")   # 指定有效凭据条目（默认条目 401，见 credential 注释）
    if not tok:
        return "拿不到 Gitee 令牌（git credential fill）"
    base = "%s/repos/%s/%s" % (GEE_API, OWNER_GEE, REPO)
    q = urllib.parse.urlencode({"access_token": tok, "page": 1, "per_page": 100})
    rels = gee_get(base + "/releases?" + q)
    hit = next((x for x in rels if x.get("tag_name") == tag), None)
    if hit and not force:
        return "Gitee 已存在 %s（不可变，拒绝覆盖；确需重发请加 --force）" % tag
    if hit:
        # ⚠️ Gitee **删不掉单个附件**、同名附件也不让覆盖——"补传缺失附件"等于旧包永远在
        #（2026-10-16 重发实踩）。所以 --force 的语义是**删掉整个 release 重建**，
        # 重建时带上新 body、附件全部重传（新件）。
        try:
            gee_delete("%s/releases/%s" % (base, hit["id"]), tok)
            log("  [Gitee] %s 已存在，--force：已删除旧 release（重建传新件）" % tag)
        except Exception as e:                                  # noqa: BLE001
            return "Gitee 删除旧 release 失败：%s" % str(e)[:200]
        hit = None
    if not hit:
        hit = gee_post_form(base + "/releases", {
            "access_token": tok, "tag_name": tag, "target_commitish": target,
            "name": "HeronBo 视频工作台 %s" % tag, "body": body, "prerelease": "false"})
        if not hit.get("id"):
            return "Gitee 创建 release 失败：%s" % str(hit)[:200]
        rid = hit["id"]
        log("  [Gitee] 已创建 release id=%s" % rid)
    detail = gee_get(base + "/releases/%s?%s" % (rid, urllib.parse.urlencode({"access_token": tok})))
    have = {a.get("name") for a in (detail.get("assets") or [])}
    for path in files:
        name = os.path.basename(path)
        if name == "_version.json":        # 与消费端对齐（见 gh_publish 同名注释）
            name = "version.json"
        if os.path.getsize(path) > 100 * 1048576:
            log("  [Gitee] 跳过 %s（%.1f MB 超单附件 100MB 上限；请到 GitHub 取）"
                % (name, os.path.getsize(path) / 1048576.0))
            continue
        if name in have:
            log("  [Gitee] %s 已在附件，跳过" % name)
            continue
        log("  [Gitee] 上传 %s（%.1f MB）…" % (name, os.path.getsize(path) / 1048576.0))
        res = gee_attach(base + "/releases/%s/attach_files" % rid, tok, name, path)
        if not (res.get("browser_download_url") or res.get("url")):
            return "Gitee 上传 %s 失败：%s" % (name, str(res)[:200])
    return ""


# ---------------- 匿名直链验证 ----------------
def verify_links(tag, files):
    import 下载器 as dl
    ok = True
    for path in files:
        name = os.path.basename(path)
        if name == "_version.json":        # 远端实际叫 version.json（见 gh_publish）
            name = "version.json"
        if os.path.getsize(path) > 100 * 1048576:
            continue
        urls = ["https://github.com/%s/%s/releases/download/%s/%s" % (OWNER_GH, REPO, tag, name)]
        if os.path.getsize(path) <= 100 * 1048576:
            urls.append("https://gitee.com/%s/%s/releases/download/%s/%s" % (OWNER_GEE, REPO, tag, name))
        for url in urls:
            try:
                size, _lm = dl.remote_info(url, timeout=25)
                log("  验链 %s %s → %d 字节" % ("Gitee" if "gitee" in url else "GitHub", name, size))
            except Exception as e:                                  # noqa: BLE001
                log("  验链失败 %s %s：%s" % ("Gitee" if "gitee" in url else "GitHub", name, str(e)[:80]))
                ok = False
    return ok


def current_branch():
    r = subprocess.run(["git", "-C", HERE, "rev-parse", "--abbrev-ref", "HEAD"],
                       capture_output=True, text=True, encoding="utf-8", errors="replace")
    br = (r.stdout or "").strip()
    return br if br and r.returncode == 0 else "main"


def main():
    ap = argparse.ArgumentParser(description="统一发布不可变版本 vX.Y.Z（默认 dry-run）")
    ap.add_argument("--version", required=True, help="产品版本号 X.Y.Z（tag 自动加 v 前缀）")
    ap.add_argument("--setup", default="", help="完整安装包路径（可选；仅 GitHub，Gitee 超 100MB 不传）")
    ap.add_argument("--update", default="",
                    help="在线更新包路径（默认自动找 _安装包\\HeronBo-Workbench-Update-v<版本>.zip）")
    ap.add_argument("--target", default="", help="release 指向的分支（默认当前分支）")
    # --notes 从 2026-11-20 起停用：更新说明只能从 CHANGELOG 顶部来。
    # 以前发版时另给一句话当正文，结果 Release 上是一句、客户端弹窗里是另一段（这次就撞上了）。
    ap.add_argument("--notes", default="", help=argparse.SUPPRESS)
    ap.add_argument("--apply", action="store_true", help="真正外发（默认只预演）")
    ap.add_argument("--force", action="store_true", help="tag 已存在也继续（默认拒绝覆盖）")
    ap.add_argument("--wire-version", default="",
                    help="写进 version.json 的版本号（版本.py remote/local 都按它比）。"
                         "默认同 --version；只有给旧版过渡时才另给，"
                         "例如 0.72/0.73 那一代把版本写成两段，认不得 0.7.4")
    a = ap.parse_args()

    version = a.version.strip().lstrip("vV")
    tag = "v" + version
    if not all(p.isdigit() for p in version.split(".")):
        log("版本号应为 X.Y.Z 数字段，收到：%s" % version)
        return 2
    if a.notes.strip():
        log("不再接受 --notes：更新说明只从 CHANGELOG 顶部生成，Release 正文和客户端弹窗必须是同一份。")
        return 2
    target = a.target or current_branch()

    if not os.path.isfile(SCORE):
        log("找不到内核 %s——请先构建 score-tool.exe（build_exe）" % SCORE)
        return 3
    setup = a.setup.strip()
    if setup and not os.path.isfile(setup):
        log("找不到完整安装包：%s" % setup)
        return 3

    # 安装包里的载荷必须就是这一版；名字对了、肚子不对的包一律不许发（2026-11-20 实踩）
    bad = check_payload_version(version, setup)
    if bad:
        log(bad)
        return 3

    # onedir（2026-10-16 起）：dist\score-tool.exe 旁边有 _internal\ —— 单发那个 exe 是残缺件
    # （老客户端照着换上会把程序弄坏）。这一形态必须发**在线更新包 zip**，不发裸 exe。
    onedir = os.path.isdir(os.path.join(HERE, "dist", "_internal"))
    up_pkg = ""
    if onedir:
        up_pkg = find_update_pkg(version, a.update.strip())
        if not up_pkg:
            log("找不到在线更新包（HeronBo-Workbench-Update-v%s.zip）——先跑："
                "python tools\\打更新包.py，或用 --update 指路径" % version)
            return 3

    # 1) 本地元数据（dry-run 也生成，便于核对；与将发布一致）
    pkg = None
    if up_pkg:
        pkg = {"name": os.path.basename(up_pkg), "size": os.path.getsize(up_pkg),
               "sha256": sha256_file(up_pkg)}
    # version.json 里记的号可以和 tag 不一样（2026-11-18）：
    # 0.72/0.73 那两代客户端把版本写成两段，"0.72" 会被当成第二段 72，
    # 拿去和 "0.7.4" 的 7 比永远更大 → 界面显示"已是最新"、实际升不上来。
    # 所以这一版把 version.json 记成 0.74（老客户端认 74 > 72），
    # 新客户端在 版本.py 里把它还原成 0.7.4 再比、再显示。tag 与文件名仍是 0.7.4。
    wire = a.wire_version.strip() or version
    meta, vj = prepare_local(wire, changelog_notes(version), pkg, notes_md=changelog_notes_md(version))
    body = make_body(version, meta.get("notes") or "", bool(setup),
                     gh_asset_name(os.path.basename(setup)) if setup else "", bool(up_pkg))

    # 2) 上传清单（产品本体）：onedir → 先传更新包 zip / 安装包，最后才传 version.json——
    # 避免 version.json 已上线而 zip 还没传完时，客户端立刻刷到新版去下载却 404。
    files = ([up_pkg] if up_pkg else [SCORE]) + ([setup] if setup else []) + [vj]

    log("== 发版预演 %s（target=%s） ==" % (tag, target))
    log("将上传：")
    for f in files:
        note = "（Gitee 将跳过，超 100MB）" if os.path.getsize(f) > 100 * 1048576 else ""
        log("  · %-22s %8.2f MB %s" % (os.path.basename(f), os.path.getsize(f) / 1048576.0, note))
    log("端点：")
    log("  GitHub POST %s/repos/%s/%s/releases → uploads.github.com 附件" % (GH_API, OWNER_GH, REPO))
    log("  Gitee  POST %s/repos/%s/%s/releases → /releases/{id}/attach_files" % (GEE_API, OWNER_GEE, REPO))

    if not a.apply:
        log("\n这是预演，未外发。确认无误后加 --apply 正式发布。")
        return 0

    log("\n== 正式发布 ==")
    err = gh_publish(tag, target, body, files, a.force)
    if err:
        log("[GitHub] " + err)
        return 4
    err = gee_publish(tag, target, body, files, a.force)
    if err:
        log("[Gitee] " + err)
        return 5

    log("\n== 验证匿名直链 ==")
    links_ok = verify_links(tag, files)
    log("\nGitHub：https://%s/%s/releases/tag/%s" % ("github.com", OWNER_GH + "/" + REPO, tag))
    log("Gitee ：https://%s/%s/releases/tag/%s" % ("gitee.com", OWNER_GEE + "/" + REPO, tag))
    log("平台 releases/latest 现应指向 %s；已装用户「检查更新」即可发现。" % tag)
    if not links_ok:
        log("有附件直链验证未通过，请检查网络或附件后重试（已上传的 Release 不会被重复覆盖）。")
        return 6
    return 0


if __name__ == "__main__":
    sys.exit(main())
