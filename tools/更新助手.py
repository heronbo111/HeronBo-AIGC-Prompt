# -*- coding: utf-8 -*-
r"""更新助手：等工作台退出 → 换上新的工作台 → 再把它启起来。

由工作台**自己**以 `--update-helper` 参数跑起来（见 score_gui.pyw / 工作台.py 最前面那段），
人不用手敲：

    <工作台exe> --update-helper --dir <工作台目录> --src <新下载的文件> --pid <旧进程号> \
                                 [--mode apply|rollback] [--keep 2] [--timeout 60]

为什么不写成 .cmd（2026-09-22 实测，写下来免得下次又踩）：
  助手必须"脱离主程序、等它退出后再动手"，而在 Windows 上分离出来的 cmd 没有控制台——
  `timeout /t` 会卡死不返回；改用 ping 做延时后，实测仍会停在"等进程退出"那一步
  （管道 + 分离窗口这套组合不可靠：.new 与 .cmd 都留在盘上，一直不换位）。
  用 Python 做同一件事没有这些坑，而且**用的是工作台 exe 里自带的解释器**，
  装机端不需要另装 Python。

安全边界：只在"文件确实存在、新文件校验过、目标目录可写"时动手；超时（默认 60 秒）
就不换、把新文件删掉收场，**旧版本永远原样留着**（换坏了还能回滚）。
"""
import argparse
import ctypes
import glob
import hashlib
import json
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import time
import zipfile

LOG_NAME = "score-tool.update.log"
KEEP_DEFAULT = 2
INTERNAL = "_internal"          # onedir 的依赖目录（2026-10-13）
# Windows 下目录/文件被占住或权限不足时，OS 给的错误号：5=拒绝访问，32=正被占用。
# 这类多半是瞬时锁（杀软实时扫描、残留子进程、句柄还没释放），隔一下重来是安全的。
_LOCK_WINERRORS = (5, 32)
_RETRY_ATTEMPTS = 5
_RETRY_WAIT = 0.7
CREATE_NO_WINDOW = 0x08000000     # 子进程不闪命令行窗


def _is_lock_err(e):
    w = getattr(e, "winerror", None)
    if w in _LOCK_WINERRORS:
        return True
    return getattr(e, "errno", None) in (13, 26, 32)


def _human_err(e):
    """把系统错误翻成大白话（界面文案纪律：不堆错误号、不刷英文长路径）。"""
    w = getattr(e, "winerror", None)
    if w == 5:
        return "安装目录被后台程序占用，或安全管家拦住了文件写入"
    if w == 32:
        return "程序文件正被其他程序占用"
    s = str(e)
    if "Permission denied" in s or "WinError 5" in s:
        names = []
        try:
            fn0 = getattr(e, "filename", None)
            if fn0:
                names.append(os.path.basename(str(fn0)))
            for item in (e.args[0] if e.args and isinstance(e.args[0], list) else []):
                if isinstance(item, (list, tuple)) and item:
                    bn = os.path.basename(str(item[1] if len(item) > 1 else item[0]))
                    if bn and bn not in names:
                        names.append(bn)
        except Exception:
            pass
        tip = ("（涉及文件：" + "、".join(names[:3]) + "）") if names else ""
        return "部分文件被安全防护软件拦着没拷进去%s" % tip
    return s


def _rename_retry(src, dst, label, dir_move=False, clean_dir=None):
    """同盘改名/移动，占用或拒绝访问时隔一下重试；目录移动卡住时中途再清一次占用进程。"""
    last = None
    op = os.rename if dir_move else os.replace
    for attempt in range(1, _RETRY_ATTEMPTS + 1):
        try:
            op(src, dst)
            return
        except OSError as e:
            last = e
            if not _is_lock_err(e) or attempt == _RETRY_ATTEMPTS:
                raise
            if clean_dir and attempt >= 1:
                _kill_holders(clean_dir)
            time.sleep(_RETRY_WAIT)
            log(os.path.dirname(os.path.dirname(dst)) if dir_move else os.path.dirname(dst),
                "retry %s (%d/%d): %s" % (label, attempt, _RETRY_ATTEMPTS, e))
    if last:
        raise last


def _proc_cwd(pid):
    """读取进程当前工作目录（CWD 在子目录里会锁住整棵祖先目录的改名）。"""
    if os.name != "nt":
        return ""
    k = ctypes.windll.kernel32
    ntdll = ctypes.windll.ntdll
    h = k.OpenProcess(0x1000 | 0x0010, False, int(pid))
    if not h:
        return ""
    try:
        class PBI(ctypes.Structure):
            _fields_ = [("ExitStatus", ctypes.c_ulong), ("peb", ctypes.c_void_p),
                        ("AffinityMask", ctypes.c_size_t), ("BasePriority", ctypes.c_long),
                        ("UniqueProcessId", ctypes.c_size_t), ("InheritedFromUniqueProcessId", ctypes.c_size_t)]
        pbi = PBI()
        ret_len = ctypes.c_ulong(0)
        r = ntdll.NtQueryInformationProcess(ctypes.c_void_p(h), 0, ctypes.byref(pbi), ctypes.sizeof(pbi), ctypes.byref(ret_len))
        if r != 0 or not pbi.peb:
            return ""

        def rpm(addr, size):
            buf = ctypes.create_string_buffer(size)
            read = ctypes.c_size_t(0)
            if not k.ReadProcessMemory(ctypes.c_void_p(h), ctypes.c_void_p(addr), buf, ctypes.c_size_t(size), ctypes.byref(read)):
                return b""
            return buf.raw[:read.value]

        peb_raw = rpm(pbi.peb, 0x30)
        if len(peb_raw) < 0x28:
            return ""
        proc_params = int.from_bytes(peb_raw[0x20:0x28], "little")
        if not proc_params:
            return ""
        curdir_raw = rpm(proc_params + 0x38, 24)
        if len(curdir_raw) < 16:
            return ""
        length, _maxlen = struct.unpack_from("<HH", curdir_raw, 0)
        bufptr = int.from_bytes(curdir_raw[8:16], "little")
        if not bufptr or not length or length > 32768:
            return ""
        return rpm(bufptr, length).decode("utf-16-le", errors="ignore").rstrip("\\")
    except Exception:
        return ""
    finally:
        k.CloseHandle(h)


def _proc_exe_and_ppid():
    """枚举全部进程，返回 {pid: (exe_path_lower, ppid, exe_name_lower)}，纯内存接口不走子进程。"""
    res = {}
    if os.name != "nt":
        return res
    k = ctypes.windll.kernel32

    class PROCESSENTRY32W(ctypes.Structure):
        _fields_ = [("dwSize", ctypes.c_ulong), ("cntUsage", ctypes.c_ulong),
                    ("th32ProcessID", ctypes.c_ulong), ("th32DefaultHeapID", ctypes.c_void_p),
                    ("th32ModuleID", ctypes.c_ulong), ("cntThreads", ctypes.c_ulong),
                    ("th32ParentProcessID", ctypes.c_ulong), ("pcPriClassBase", ctypes.c_long),
                    ("dwFlags", ctypes.c_ulong), ("szExeFile", ctypes.c_wchar * 260)]

    snap = k.CreateToolhelp32Snapshot(0x00000002, 0)
    if snap == ctypes.c_void_p(-1).value or not snap:
        return res
    try:
        pe = PROCESSENTRY32W()
        pe.dwSize = ctypes.sizeof(PROCESSENTRY32W)
        ok = k.Process32FirstW(ctypes.c_void_p(snap), ctypes.byref(pe))
        while ok:
            pid = int(pe.th32ProcessID)
            name = str(pe.szExeFile or "").lower()
            ppid = int(pe.th32ParentProcessID)
            exe = ""
            h = k.OpenProcess(0x1000, False, pid)
            if h:
                try:
                    buf = ctypes.create_unicode_buffer(1024)
                    sz = ctypes.c_ulong(1024)
                    if k.QueryFullProcessImageNameW(ctypes.c_void_p(h), 0, buf, ctypes.byref(sz)):
                        exe = (buf.value or "").lower()
                except Exception:
                    pass
                finally:
                    k.CloseHandle(h)
            res[pid] = (exe, ppid, name)
            ok = k.Process32NextW(ctypes.c_void_p(snap), ctypes.byref(pe))
    finally:
        k.CloseHandle(snap)
    return res


def _kill_pids(pids):
    k = ctypes.windll.kernel32 if os.name == "nt" else None
    killed = []
    for pid in sorted(set(int(x) for x in pids if x and int(x) > 4)):
        if k:
            h = k.OpenProcess(0x0001, False, pid)  # PROCESS_TERMINATE
            if h:
                try:
                    if k.TerminateProcess(ctypes.c_void_p(h), 1):
                        killed.append(pid)
                finally:
                    k.CloseHandle(h)
        else:
            try:
                import signal
                os.kill(pid, signal.SIGKILL)
                killed.append(pid)
            except Exception:
                pass
    return killed


def _find_holder_pids(d, pmap=None):
    """找出工作目录或本体落在安装目录 d 下的进程 PID（排除自身/祖先/shell/豆包）。"""
    pmap = pmap if pmap is not None else _proc_exe_and_ppid()
    base = os.path.normcase(os.path.abspath(d).rstrip("\\"))
    prefix = base + "\\"
    my = int(os.getpid())
    skip = {0, 4, my}
    cur = my
    while cur in pmap:
        pp = pmap[cur][1]
        if not pp or pp in skip:
            break
        skip.add(pp)
        cur = pp
    hits = []
    for pid, (exe, ppid, name) in pmap.items():
        if pid in skip or name in ("powershell.exe", "pwsh.exe", "cmd.exe", "explorer.exe"):
            continue
        exe_n = exe.replace("/", "\\")
        if "doubao" in exe_n or "doubaowork" in exe_n:
            continue
        if exe_n.startswith(prefix):
            hits.append(pid)
            continue
        cwd_n = (_proc_cwd(pid) or "").replace("/", "\\").lower()
        if cwd_n and (cwd_n == base or cwd_n.startswith(prefix)):
            if "doubao" not in cwd_n and "doubaowork" not in cwd_n:
                hits.append(pid)
    # 连带命中进程的子进程（例如画布 node 派生的子工具也站在安装目录里）
    hit_set = set(hits)
    for pid, (exe, ppid, name) in pmap.items():
        if pid in skip or name in ("powershell.exe", "pwsh.exe", "explorer.exe"):
            continue
        if ppid in hit_set and "doubao" not in exe.replace("/", "\\"):
            hits.append(pid)
    return sorted(set(hits))


def _kill_holders(d):
    """摊入前清场：按真实工作目录精准收掉站在安装目录里的残留进程（如主程序退出后遗留的画布 node）。"""
    try:
        pids = _find_holder_pids(d)
        killed = _kill_pids(pids)
        if killed:
            log(d, "已收掉占着安装目录的进程：%s" % killed)
        time.sleep(0.3)
        log(d, "摊入前清场完成（安装目录 %s）" % d)
        return True
    except Exception as e:  # noqa: BLE001
        log(d, "摊入前清场没做成（不影响继续）：%s" % e)
        return False


def _backup_ts(d, ts=None):
    """给 _old 备份目录一个不会撞车的名字。

    同一秒内连续两次换位（更新失败立刻重试、或更新后马上回滚）时，只到秒的时间戳会让
    第二次写进第一次的备份目录，把旧 exe/_internal 覆盖成半新半旧；同名就加 -01/-02。
    """
    if ts:
        return ts
    base = time.strftime("%Y%m%d-%H%M%S")
    out = base
    n = 1
    root = os.path.join(d, "_old")
    while os.path.exists(os.path.join(root, out)):
        out = "%s-%02d" % (base, n)
        n += 1
    return out


def log(d, msg):
    r"""给排障留一份轨迹。

    2026-10-21：改成 **UTF-8**。原来写 ascii + errors=replace，中文路径全变成 `?`——
    实踩排查「更新后快捷方式找不到 exe」时，日志里的路径完全不可读（`D:\AI??\???????`），
    白抓半天。UTF-8 在 Win10+ 记事本/VS Code 里都能正常显示。
    """
    try:
        p = os.path.join(d, LOG_NAME)
        with open(p, "a", encoding="utf-8", errors="replace", newline="\n") as f:
            f.write("[%s] %s\n" % (time.strftime("%Y%m%d-%H%M%S"), msg))
    except OSError:
        pass


def _alert(msg):
    """失败时给用户一个**看得见**的提示。

    2026-11-16 用户实测 0.7→0.71：更新完软件自己关掉、不重启、重开还是旧版，
    全程没有一句提示——因为失败分支只写了日志（日志他不会去翻）。更新跑在后台，
    静默失败等于"点了没反应"，必须弹出来。
    """
    try:
        import ctypes
        ctypes.windll.user32.MessageBoxW(
            None, str(msg), "HeronBo 工作台 · 更新没完成", 0x00000040 | 0x00010000)
    except Exception:  # noqa: BLE001
        pass


def _sync_outer(d):
    """在线更新换完 _internal 后，把外层技能目录也一起对齐：各项独立容错，最后才写版本号。"""
    root = os.path.dirname(d)
    src_int = os.path.join(d, INTERNAL)
    done = []

    def _try(label, fn):
        try:
            fn()
            done.append(label)
        except OSError as e:
            log(d, "外部同步跳过 %s（权限或占用）：%s" % (label, e))

    def _dirs():
        src_web = os.path.join(src_int, "workbench")
        dst_web = os.path.join(root, "workbench")
        if os.path.isdir(src_web):
            if os.path.isdir(dst_web):
                shutil.rmtree(dst_web, ignore_errors=True)
            shutil.copytree(src_web, dst_web)

    def _canvas():
        src_cv = os.path.join(src_int, "canvas")
        dst_cv = os.path.join(root, "canvas")
        if os.path.isdir(src_cv):
            os.makedirs(dst_cv, exist_ok=True)
            for sub in ("public", "lib"):
                s2 = os.path.join(src_cv, sub)
                d2 = os.path.join(dst_cv, sub)
                if os.path.isdir(s2):
                    if os.path.isdir(d2):
                        shutil.rmtree(d2, ignore_errors=True)
                    shutil.copytree(s2, d2)
            for fn in os.listdir(src_cv):
                s2 = os.path.join(src_cv, fn)
                if os.path.isfile(s2):
                    shutil.copy2(s2, os.path.join(dst_cv, fn))

    def _pys():
        for fn in os.listdir(src_int):
            if not fn.lower().endswith(".py"):
                continue
            sp = os.path.join(src_int, fn)
            dp = os.path.join(root, fn)
            if os.path.isfile(sp) and (os.path.isfile(dp) or fn == "workbench_server.py"):
                shutil.copy2(sp, dp)

    def _ver_file():
        v = os.path.join(src_int, "_version.json")
        if os.path.isfile(v):
            shutil.copy2(v, os.path.join(root, "_version.json"))

    _try("workbench", _dirs)
    _try("canvas", _canvas)
    _try("业务 py", _pys)
    _try("_version.json", _ver_file)
    log(d, "外部那份同步完成：%s" % ("、".join(done) if done else "无（均因权限跳过，不影响程序运行）"))


def tidy_old(d, keep=KEEP_DEFAULT):
    """只留最近 N 份旧备份。两种形态都清：老的单文件 exe、新的 _old\\<时间戳>\\ 目录。"""
    try:
        fs = []
        for pat in ("score-tool_旧_*.exe", "score-tool_old_*.exe"):
            fs += glob.glob(os.path.join(d, pat))
        fs = sorted(set(fs), key=lambda p: os.path.getmtime(p))
        for old in (fs[:-keep] if len(fs) > keep else []):
            try:
                os.remove(old)
            except OSError:
                pass
    except OSError:
        pass
    try:
        root = os.path.join(d, "_old")
        subs = sorted(x for x in os.listdir(root) if os.path.isdir(os.path.join(root, x)))
        for x in (subs[:-keep] if len(subs) > keep else []):
            shutil.rmtree(os.path.join(root, x), ignore_errors=True)
    except OSError:
        pass


def _sha256_short_eq(p1, p2):
    try:
        if not (os.path.isfile(p1) and os.path.isfile(p2)):
            return False
        if os.path.getsize(p1) != os.path.getsize(p2):
            return False
        def h(p):
            m = hashlib.sha256()
            with open(p, "rb") as f:
                for b in iter(lambda: f.read(1 << 20), b""):
                    m.update(b)
            return m.hexdigest()
        return h(p1) == h(p2)
    except OSError:
        return False


def _copy_one_robust(src, dst, old_src, rel, d):
    """拷单个文件：退避重试 → 暂存 .hbpart 后改名 → 旧目录同哈希同款补入。"""
    last_err = None
    for wait_s in (0.0, 0.6, 1.2):
        if wait_s:
            time.sleep(wait_s)
        try:
            if os.path.isfile(dst):
                os.remove(dst)
            shutil.copy2(src, dst)
            return True
        except OSError as e:
            last_err = e
    if _sha256_short_eq(src, dst):
        log(d, "拷入重试时目标已就位且指纹一致，放行：%s" % rel)
        return True

    # 第二道：先写成普通后缀文件再改名，绕开按目标 DLL 文件名直接写入的拦截
    def _via_part(from_p):
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        part = dst + ".hbpart"
        try:
            if os.path.isfile(part):
                os.remove(part)
            shutil.copyfile(from_p, part)
            if not _sha256_short_eq(src, part):
                raise OSError("暂存文件指纹不符：%s" % rel)
            if os.path.isfile(dst):
                os.remove(dst)
            os.replace(part, dst)
            return _sha256_short_eq(src, dst)
        finally:
            try:
                if os.path.isfile(part):
                    os.remove(part)
            except OSError:
                pass

    try:
        if _via_part(src):
            log(d, "直拷被拦，改用暂存改名就位：%s" % rel)
            return True
    except OSError as e2:
        last_err = e2

    # 第三道：新旧两版该文件本来就没变（指纹一致），从旧目录未被锁的同款复制过去
    if old_src and _sha256_short_eq(src, old_src):
        try:
            if _via_part(old_src):
                log(d, "防护软件拦了直拷，已从旧目录同款文件补入：%s" % rel)
                return True
        except OSError as e3:
            last_err = e3
    raise last_err if isinstance(last_err, OSError) else OSError("拷入失败：%s" % rel)


def _copy_tree_robust(src_dir, dst_dir, old_int_dir, d):
    """整棵运行库目录防拦截拷贝：逐文件容错 + 拷完核对文件总数，少一个都不算成功。"""
    src_files = []
    for r_dir, d_names, f_names in os.walk(src_dir):
        d_names[:] = [x for x in d_names if x != "__pycache__"]
        rel_d = os.path.relpath(r_dir, src_dir)
        os.makedirs(dst_dir if rel_d == "." else os.path.join(dst_dir, rel_d), exist_ok=True)
        for fn in f_names:
            s = os.path.join(r_dir, fn)
            rel = fn if rel_d == "." else os.path.join(rel_d, fn)
            src_files.append((s, os.path.join(dst_dir, rel), rel))
    # 目录也建上（含空目录）
    for r_dir, d_names, _ in os.walk(src_dir):
        d_names[:] = [x for x in d_names if x != "__pycache__"]
        rel_d = os.path.relpath(r_dir, src_dir)
        if rel_d != ".":
            os.makedirs(os.path.join(dst_dir, rel_d), exist_ok=True)
    for s, t, rel in src_files:
        fallback = os.path.join(old_int_dir, rel) if old_int_dir else ""
        _copy_one_robust(s, t, fallback, rel, d)
    missing = [rel for _, t, rel in src_files if not os.path.isfile(t)]
    if missing:
        raise OSError("运行库拷贝不完整，缺少 %d 个文件（如 %s）" % (len(missing), "、".join(missing[:3])))


def apply_pkg(d, src_dir, keep=KEEP_DEFAULT, ts=None, move_src=True):
    """onedir 换位：把 src_dir 里的 score-tool.exe 与 _internal\\ 摊到 d，旧的挪进 d\\_old\\<ts>\\。

    move_src=True 用于「装新版」（src 是解压出来的临时目录，摊完即弃）；
    move_src=False 用于「回滚」（src 是 _old\\<ts>\\ 里的备份，要原地留着）。

    ⚠️ 2026-10-21：**任何一步失败都必须回滚**。用户同事真机实踩——换位中途失败（杀软/占用），
    旧 exe 已被挪进 _old、新的没放上，桌面快捷方式直接报「找不到该应用程序」。
    现在失败时把旧 exe/_internal 原样挪回（新放上的先删掉），最坏也是"更新没成功、旧版还在"。
    """
    exe_new = os.path.join(src_dir, "score-tool.exe")
    if not os.path.isfile(exe_new):
        return False, "新包里没有 score-tool.exe（%s）" % src_dir
    # onedir 摊入必须带完整 _internal 运行库：源缺 _internal 时坚决不动旧目录
    new_int_chk = os.path.join(src_dir, INTERNAL)
    if not (os.path.isdir(new_int_chk)
            and os.path.isfile(os.path.join(new_int_chk, "更新助手.py"))
            and os.path.isfile(os.path.join(new_int_chk, "base_library.zip"))
            and glob.glob(os.path.join(new_int_chk, "python3*.dll"))):
        return False, "更新包不完整：缺少 _internal 运行库核心文件，已放弃更新且未改动现有版本"
    ts = _backup_ts(d, ts)
    bak = os.path.join(d, "_old", ts)
    cur_exe = os.path.join(d, "score-tool.exe")
    cur_int = os.path.join(d, INTERNAL)
    new_int = os.path.join(src_dir, INTERNAL)
    tmp_exe = cur_exe + ".new"
    tmp_int = cur_int + ".new"
    moved_exe = moved_int = False

    def _clean_side():
        """旁路残留清掉（.new 是这一轮没换成的半成品，留着会让下次误判）。"""
        for p in (tmp_exe,):
            try:
                if os.path.isfile(p):
                    os.remove(p)
            except OSError:
                pass
        if os.path.isdir(tmp_int):
            shutil.rmtree(tmp_int, ignore_errors=True)

    def _restore_one(label, fn):
        for _try_i in range(3):
            try:
                fn()
                return True
            except OSError as e:
                log(d, "回滚 %s 第 %d 次失败：%s" % (label, _try_i + 1, _human_err(e)))
                time.sleep(0.6)
        return False

    def _rb_exe():
        if moved_exe and os.path.isfile(os.path.join(bak, "score-tool.exe")):
            if os.path.isfile(cur_exe):
                os.remove(cur_exe)
            os.rename(os.path.join(bak, "score-tool.exe"), cur_exe)

    def _rb_int():
        if moved_int and os.path.isdir(os.path.join(bak, INTERNAL)):
            if os.path.isdir(cur_int):
                shutil.rmtree(cur_int, ignore_errors=True)
            os.rename(os.path.join(bak, INTERNAL), cur_int)

    def _rollback():
        ok_e = _restore_one("exe", _rb_exe)
        ok_i = _restore_one("_internal", _rb_int)
        log(d, "已回滚到更新前版本（exe=%s _internal=%s）" % (ok_e, ok_i))
        return ok_e and ok_i
    _kill_holders(d)
    try:
        # 1) 新件先落到旁路（此步失败时旧件完全没动）
        if os.path.isfile(tmp_exe):
            os.remove(tmp_exe)
        shutil.copy2(exe_new, tmp_exe)
        if os.path.isdir(new_int):
            if os.path.isdir(tmp_int):
                shutil.rmtree(tmp_int, ignore_errors=True)
            _copy_tree_robust(new_int, tmp_int, cur_int, d)
        # 2) 备份旧件（同盘 rename；占用/拒绝访问先原地重试几轮）
        if os.path.isfile(cur_exe) or os.path.isdir(cur_int):
            os.makedirs(bak, exist_ok=True)
            if os.path.isfile(cur_exe):
                _rename_retry(cur_exe, os.path.join(bak, "score-tool.exe"),
                              "备份旧 exe", dir_move=False, clean_dir=d)
                moved_exe = True
            if os.path.isdir(cur_int):
                _rename_retry(cur_int, os.path.join(bak, INTERNAL),
                              "备份旧 _internal", dir_move=True, clean_dir=d)
                moved_int = True
        # 把旧 _internal 里的本机配置（*.local.json / *.local.md）迁进新目录：
        # 更新包刻意不带这些文件防止泄露或覆盖本机设置，不迁过来旧目录进 _old 轮替后配置就丢了。
        old_int_dir = os.path.join(bak, INTERNAL) if moved_int else ""
        if old_int_dir and os.path.isdir(old_int_dir) and os.path.isdir(tmp_int):
            for r_dir, d_names, f_names in os.walk(old_int_dir):
                d_names[:] = [x for x in d_names if x != "__pycache__"]
                for fn in f_names:
                    if fn.lower().endswith((".local.json", ".local.md")):
                        rel_p = os.path.relpath(os.path.join(r_dir, fn), old_int_dir)
                        dst_p = os.path.join(tmp_int, rel_p)
                        if not os.path.exists(dst_p):
                            os.makedirs(os.path.dirname(dst_p), exist_ok=True)
                            shutil.copy2(os.path.join(r_dir, fn), dst_p)
        # 3) 新件到位（同盘 rename）
        _rename_retry(tmp_exe, cur_exe, "新版 exe 就位", dir_move=False, clean_dir=d)
        if os.path.isdir(tmp_int):
            _rename_retry(tmp_int, cur_int, "新版 _internal 就位", dir_move=True, clean_dir=d)
    except OSError as e:
        rb_ok = _rollback()
        _clean_side()
        return False, "摊入失败（%s），%s" % (_human_err(e), "已回滚到原版本" if rb_ok else "回滚未完全成功，请查看 _old 备份")
    _clean_side()
    log(d, "pkg applied: src=%s backup=%s" % (os.path.basename(src_dir), os.path.basename(bak)))
    _sync_outer(d)
    tidy_old(d, keep)
    return True, ""


def wait_gone(pid, timeout=60.0, step=0.4):
    """等某个进程结束。返回 True＝已经退出（或打不开它＝本来就不在）。

    用 ctypes 的 OpenProcess + WaitForSingleObject，**不走 tasklist/管道**
    （本机实测那条路在分离窗口里会卡住）。
    """
    try:
        pid = int(pid or 0)
    except (TypeError, ValueError):
        return True
    if pid <= 0:
        return True
    if os.name != "nt":
        return True
    SYNCHRONIZE = 0x00100000
    WAIT_OBJECT_0 = 0x00000000
    WAIT_FAILED = 0xFFFFFFFF
    k = ctypes.windll.kernel32
    h = k.OpenProcess(SYNCHRONIZE, False, pid)
    if not h:
        return True                      # 打不开＝进程已经不在（或权限不允许，视为已走）
    try:
        t0 = time.time()
        while time.time() - t0 < timeout:
            r = k.WaitForSingleObject(h, int(step * 1000))
            if r == WAIT_OBJECT_0 or r == WAIT_FAILED:
                return True
        return False
    finally:
        try:
            k.CloseHandle(h)
        except OSError:
            pass


def backups(d):
    """旧备份清单（两种命名都算：开发机 换exe.py 的中文名、自更新的 ASCII 名）。"""
    fs = []
    for pat in ("score-tool_旧_*.exe", "score-tool_old_*.exe"):
        fs += glob.glob(os.path.join(d, pat))
    return sorted(set(fs), key=lambda p: os.path.getmtime(p))


def tidy(d, keep=KEEP_DEFAULT):
    """只留最近 N 个旧备份（对齐 换exe.py 的 KEEP_OLD）。"""
    fs = backups(d)
    for old in (fs[:-keep] if len(fs) > keep else []):
        try:
            os.remove(old)
        except OSError:
            pass


def swap(d, src, keep=KEEP_DEFAULT, ts=None):
    """换位：现役 exe 改名成旧备份 → 新文件顶上来。返回 (ok, 说明)。

    Windows 上**改名一个正在运行的 exe 是允许的**（删除不行）——不过我们一般已经等到
    旧进程退出了，这一步只是兜底。
    """
    exe = os.path.join(d, "score-tool.exe")
    srcp = src if os.path.isabs(src) else os.path.join(d, src)
    if not os.path.isfile(srcp):
        return False, "没有新文件：%s" % srcp
    ts = ts or time.strftime("%Y%m%d-%H%M%S")
    old = os.path.join(d, "score-tool_old_%s.exe" % ts)
    if os.path.isfile(exe):
        try:
            os.replace(exe, old)                     # 同盘原子改名
        except OSError as e:
            return False, "旧版改名失败（%s）" % e
        log(d, "renamed exe -> %s" % os.path.basename(old))
    try:
        os.replace(srcp, exe)
    except OSError as e:
        # 顶不上就把旧版还回去，别留个没有 exe 的目录
        try:
            if os.path.isfile(old) and not os.path.isfile(exe):
                os.replace(old, exe)
        except OSError:
            pass
        return False, "新版就位失败（%s）" % e
    log(d, "swapped ok: %s -> score-tool.exe" % os.path.basename(srcp))
    tidy(d, keep)
    return True, ""


def start(d, exe=None):
    """把新工作台启起来（脱离本进程，用户看到窗口自己回来）。返回启动的 pid（失败 0）。"""
    exe = exe or os.path.join(d, "score-tool.exe")
    kw = {}
    if os.name == "nt":
        kw["creationflags"] = 0x00000008 | 0x00000200     # DETACHED | NEW_PROCESS_GROUP
    try:
        p = subprocess.Popen([exe], cwd=d, **kw)
        log(d, "started %s (pid=%d)" % (os.path.basename(exe), p.pid))
        return p.pid
    except OSError as e:
        log(d, "start failed: %s" % e)
        return 0


def alive(pid, timeout=3.0):
    """等 timeout 秒再看进程还活着吗——活着=True（第一次自启动能不能站住，就在这判断）。"""
    if pid <= 0:
        return False
    if os.name != "nt":
        return True
    SYNCHRONIZE = 0x00100000
    k = ctypes.windll.kernel32
    time.sleep(timeout)
    h = k.OpenProcess(SYNCHRONIZE, False, int(pid))
    if not h:
        return False
    try:
        k.CloseHandle(h)
        return True
    except OSError:
        return False


def clean_stale_mei(max_age_hours=24.0):
    """把 %TEMP% 里断头解包留下的 _MEI* 清掉（2026-10-06 加）。

    来源：工作台被 taskkill（「中止」按钮）/ 更新换位等异常退出时，PyInstaller 的
    onefile 解包目录删不掉，一次就漏一个（新机上实测一晚上攒了 8 个）。只动
    **24 小时前**的目录——正在跑的实例最多也就开几个钟头，不会误删活人的解包。
    """
    tmp = os.environ.get("TEMP") or os.environ.get("TMP")
    if not tmp or not os.path.isdir(tmp):
        return 0
    n = 0
    cutoff = time.time() - max_age_hours * 3600
    for p in glob.glob(os.path.join(tmp, "_MEI*")):
        try:
            if os.path.isdir(p) and os.path.getmtime(p) < cutoff:
                shutil.rmtree(p, ignore_errors=True)
                n += 1
        except OSError:
            pass
    return n


def main(argv=None):
    ap = argparse.ArgumentParser(description="工作台更新助手（由工作台自己拉起）")
    # 2026-10-21：**中文路径必须走 --args-file**。exe 经 PyInstaller bootloader 解析的
    # 命令行参数在中文路径下会乱码（实测 `D:\AI开发\…` 进助手变成 `D:\AI寮€鍙慭…`）——
    # 助手找不到更新包，换位直接失败（更早的版本还会在失败时把 exe 挪走不挪回）。
    ap.add_argument("--args-file", help="参数文件（JSON/UTF-8）：{dir,src,pid,mode,keep,timeout}")
    ap.add_argument("--dir", help="工作台所在目录")
    ap.add_argument("--src", help="新下载好的文件（相对 --dir 或绝对路径）；--mode restart 时不需要")
    ap.add_argument("--pid", type=int, default=0, help="旧工作台的进程号（等它退出）")
    ap.add_argument("--mode", default="apply", choices=["apply", "rollback", "restart"])
    ap.add_argument("--keep", type=int, default=KEEP_DEFAULT)
    ap.add_argument("--timeout", type=float, default=60.0)
    a = ap.parse_args(argv)

    if a.args_file:
        try:
            with open(a.args_file, encoding="utf-8") as f:
                cfg = json.load(f)
            for k in ("dir", "src", "pid", "mode", "keep", "timeout"):
                if k in cfg and cfg.get(k) not in (None, ""):
                    setattr(a, k, cfg[k])
            try:
                os.remove(a.args_file)
            except OSError:
                pass
        except (OSError, ValueError) as e:
            print("读不了参数文件 %s：%s" % (a.args_file, e), file=sys.stderr)
            return 2
    if not a.dir:
        print("缺 --dir（或 --args-file 里的 dir）", file=sys.stderr)
        return 2

    d = os.path.abspath(a.dir)
    log(d, "helper start mode=%s pid=%s src=%s" % (a.mode, a.pid, a.src))
    if not wait_gone(a.pid, timeout=a.timeout):
        srcp = a.src if os.path.isabs(a.src) else os.path.join(d, a.src)
        try:
            if os.path.isfile(srcp):
                os.remove(srcp)                      # 超时就别留半个状态，下次重来
                log(d, "giveup: app still running after %.0fs, removed new file" % a.timeout)
        except OSError:
            pass
        return 1
    # 主进程刚退出，Python DLL / pyd 的内存映射可能还没被 OS 回收；马上改名 _internal
    # 容易撞上瞬时占用。先静置一小段，给句柄释放和杀软扫描留出窗口。
    time.sleep(0.8)
    # 三种 src 形态都吃（2026-10-13 onedir 化）：
    #   · .zip  → 新版 onedir 整包：解压 → 摊入（exe + _internal）
    #   · 目录   → 回滚（_old\<ts>\）或已解压的包：直接摊入
    #   · 文件   → 老的单文件 exe（兼容期）
    if (a.mode or "") == "restart":
        # 纯重启（2026-10-16）：**不换任何文件**，等旧实例退干净 → 起新的。
        # 用途：界面里「切换 agent 通道」后让工作台以新通道重新搭桥（重启最干净）；
        # 走的是同一个助手（等退出 / 静置防杀软 / 起不来自动重试一次，这段逻辑全复用）。
        clean_stale_mei()
        time.sleep(2.0)
        for i in range(3):
            pid = start(d)
            if alive(pid, timeout=5.0):
                break
            log(d, "restart: attempt %d died (pid=%s)" % (i + 1, pid))
            if i < 2:
                time.sleep(2.0 + i * 2.0)
        return 0
    srcp = a.src if os.path.isabs(a.src) else os.path.join(d, a.src)
    if os.path.isfile(srcp) and srcp.lower().endswith(".zip"):
        try:
            tmp = tempfile.mkdtemp(prefix="_unpack_", dir=d)   # 放安装同盘，避开杀软重点盯防的系统临时目录
        except OSError:
            tmp = tempfile.mkdtemp(prefix="heronbo_pkg_")
        try:
            with zipfile.ZipFile(srcp) as z:
                for n in z.namelist():                 # 防目录穿越：只解常规相对路径
                    if os.path.isabs(n) or ".." in n.replace("\\", "/").split("/"):
                        return 3, "包里路径不合法：%s" % n
                z.extractall(tmp)
            time.sleep(2.0)                          # 给实时防护首轮扫描刚解压出来的新文件留点收尾时间
            root = tmp
            if not os.path.isfile(os.path.join(root, "score-tool.exe")):
                for x in os.listdir(root):             # 兼容"zip 里套了一层同名目录"
                    if os.path.isdir(os.path.join(root, x)) \
                            and os.path.isfile(os.path.join(root, x, "score-tool.exe")):
                        root = os.path.join(root, x)
                        break
            # 2026-11-27：更新包自带的 _version.json 写不了自己的 sha（生成 zip 时包还没出来），
            # 摊进去之后本地 pkg 指纹就成了空——下次同版本重发「检查更新」永远回「已是最新」，
            # 用户在线点了更新也看不到变化。摊包前把这份 zip 的真指纹补进包里。
            try:
                h = hashlib.sha256()
                with open(srcp, "rb") as f:
                    for chunk in iter(lambda: f.read(1 << 20), b""):
                        h.update(chunk)
                pk = {"name": os.path.basename(srcp), "size": os.path.getsize(srcp),
                      "sha256": h.hexdigest()}
                for vp in (os.path.join(root, INTERNAL, "_version.json"),
                           os.path.join(root, "_version.json")):
                    if os.path.isfile(vp):
                        with open(vp, encoding="utf-8-sig") as f:
                            vd = json.load(f)
                        vd["pkg"] = dict(pk)
                        with open(vp, "w", encoding="utf-8") as f:
                            json.dump(vd, f, ensure_ascii=False, indent=2)
                log(d, "更新包指纹补上：%s" % pk["sha256"][:12])
            except Exception as e:                              # noqa: BLE001
                log(d, "补更新包指纹没成功（不影响安装）：%s" % e)
            ok, why = False, ""
            # 2026-11-16：杀软的实时扫描是**瞬时**的，换位时被占一下很常见。
            # 失败已经完整回滚（旧件在原位），所以隔一下重来一次是安全的。
            for _attempt in range(2):
                ok, why = apply_pkg(d, root, keep=a.keep)
                if ok:
                    break
                log(d, "apply attempt %d failed: %s" % (_attempt + 1, why))
                if _attempt == 0:
                    time.sleep(1.5)
        except zipfile.BadZipFile:
            ok, why = False, "下载的更新包解不开（可能没下完）"
        finally:
            shutil.rmtree(tmp, ignore_errors=True)
        try:
            os.remove(srcp)                            # 包已摊入，原件不留
        except OSError:
            pass
    elif os.path.isdir(srcp):
        ok, why = apply_pkg(d, srcp, keep=a.keep, move_src=(a.mode == "apply"))
    else:
        ok, why = swap(d, a.src, keep=a.keep)
    if not ok:
        log(d, "swap failed: %s" % why)
        extra = ""
        if any(k in why for k in ("安全防护", "拒绝访问", "占用", "权限", "Permission")):
            extra = ("\n\n这多半是电脑上的安全管家（如 360 主动防御）正拦着文件替换，旧版已经完好恢复。你可以：\n"
                     "1）过一会儿再点一次「立即更新」（第二次防护软件通常会放行）；\n"
                     "2）把安装文件夹加进安全管家的信任区后再更新；\n"
                     "3）直接下载完整安装包双击覆盖安装，设置不会丢。")
        _alert("更新没有装上：%s\n\n旧版还在，可以直接打开工作台继续用。%s\n"
               "详细记录在同目录的 %s。" % (why, extra, LOG_NAME))
        return 2
    # 换位后**稍等再启动**：新 exe 刚落盘，杀软的实时扫描经常正踩在它上面——
    # 2026-10-06 实测（本机更新 v0.5.1）：秒启动的那次解包被打断（_MEI 里只有 20 个
    # 基础 DLL、score_core.py 没解出来），弹"找不到 score_core.py"的白屏报错；
    # 手动再开就正常。所以：先静置 1.5s，启动后 3s 确认还活着，死了自动再拉一次。
    clean_stale_mei()
    time.sleep(2.0)
    # 2026-11-16：**别只试两次就撒手**。换位后新 exe 刚落盘，杀软实时扫描常常正压在上面，
    # 头一两次解包被打断很常见（旧的注释里 2026-10-06 就踩过）。给三次机会、每次多等一会儿，
    # 仍然失败才算真失败——那时旧版还完整躺在 _old\<ts>\ 里，用户可以手动起。
    ok_started = False
    for i in range(3):
        pid = start(d)
        if alive(pid, timeout=5.0):
            ok_started = True
            break
        log(d, "start attempt %d died (pid=%s)" % (i + 1, pid))
        if i < 2:
            time.sleep(2.0 + i * 2.0)
    if not ok_started:
        # 这里原来写了 % bak —— bak 只是 apply_pkg 的局部变量，跑到这一行会抛
        # NameError，助手直接崩掉，连日志都断了（2026-11-16 修）。
        _alert("新版已经装好了，但没能自动打开。\n\n"
               "请手动双击桌面的工作台快捷方式；旧版备份在 _old 文件夹里。")
        log(d, "!! 三次都没起来（新版已就位；旧版备份在 _old\\<时间戳>\\ 可手动回滚）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
