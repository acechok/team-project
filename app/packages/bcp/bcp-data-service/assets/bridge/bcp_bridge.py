#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
BCP engine bridge — the managed child of `@deepseek-ai/dsh-bcp-data-service`.

The Host service spawns this script with the vendored engine root as its working
directory and speaks newline-delimited JSON on stdin/stdout:

  request  -> {"id": <int>, "op": "<name>", ...args}
  reply    -> {"id": <int>, "ok": true,  "result": <any>}
              {"id": <int>, "ok": false, "error": {"code": "<code>", "message": "<msg>"}}
  progress -> {"event": "progress", "jobId": "...", "phase": "...", "percent": <n>, ...}

Operations:
  ping           liveness probe
  prepareTask    extract + parse + ingest one evidence package into a task db
                 (no LLM), returning the parsed module tree for the evidence center
  startAnalysis  submit the autonomous analysis over a prepared task db
  analysisStatus read one job's lifecycle snapshot
  cancelAnalysis terminate a running job, preserving persisted clues
  analysisReport read the persisted report of a finished autonomous run
  modules        list a task's parsed modules
  search         keyword search across a task's parsed evidence
  browse         page one module's parsed records
  locate         resolve one record id to its module and fields
  queryRecords   read-only structured filter over records (module/keyword/time/column)
  recordStats    module catalog, time distribution, column or keyword counts
  chatPlatforms / chatAccounts / chatConversations / chatTimeline
                 the chat read model behind the evidence center:
                 App → local account → friend/group conversation → messages
  queryClues     query the clue library (type/grade/status/keyword/record)
  saveClue       persist one model-authored clue bound to real records
  updateClueStatus
                 set the human review state of one clue
  buildChain     assemble a person/place/action/time chain over saved clues
  queryChains    list saved event chains
  exportReport   write a report file (custom content authored per user request, or legacy template from clues + chains)
  ask            answer one question over selected evidence tasks, with citations

Design: the original bcp-analyzer autonomous pipeline is preserved verbatim — the
bridge calls `engine.analyzer.LLMAnalyzer.analyze()`, which drives
`engine.autonomous_agent.AutonomousAnalyzer` unchanged. The bridge only prepares
evidence, owns the job lifecycle, streams progress, and serves the read model.

Logging goes to stderr so stdout stays a pure protocol channel.
"""

import asyncio
import contextlib
import hashlib
from html import escape as _html_escape
from html.parser import HTMLParser
import json
import logging
import os
import re
import shutil
import sqlite3
import sys
import threading
import time
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Optional

# The vendored engine is package content: never drop `__pycache__` beside it.
sys.dont_write_bytecode = True

# The Host speaks UTF-8 on both directions. Windows defaults a piped stream to
# the locale codepage (cp936), which cannot carry every character evidence, so
# pin all three streams instead of depending on the deployment's env.
for _stream in (sys.stdin, sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8")
    except (AttributeError, ValueError):  # pragma: no cover - non-reconfigurable stream
        pass

# Linux 部署实测（2026-12-14，Kali VM + gdb 栈取证）：宿主 spawn 时会把
# 子进程 stdout/stderr 管道置为非阻塞（fdinfo flags 0o4002 = O_RDWR|O_NONBLOCK；
# stdin 保持阻塞 0o2）。桥的协议写入走阻塞语义（write+flush 一把梭），
# 一旦 write 撞上 EAGAIN，BlockingIOError 让回包帧直接丢失——宿主侧只能
# 干等 30s 超时（chatIndex 实证：错误帧 143B 写入即抛，宿主 30.0s 超时）。
# 这里强制恢复两条输出管道的阻塞语义。Windows 管道本就阻塞，set_blocking
# 是无害 no-op；极端 stdio（如内存流）没有该属性，跳过。
for _fd_no in (1, 2):
    try:
        os.set_blocking(_fd_no, True)
    except (AttributeError, OSError):  # pragma: no cover - exotic stdio
        pass

# The vendored engine root is the child's working directory. The engine mixes
# package-qualified (`from engine.x import`) and flat (`from gab_dict import`)
# imports, so both the root and its `engine/` subdirectory must be importable —
# the same two paths `bcp-analyzer`'s `main.py` puts on `sys.path`.
_ENGINE_ROOT = Path(os.getcwd()).resolve()
for _path in (_ENGINE_ROOT, _ENGINE_ROOT / "engine"):
    _entry = str(_path)
    if _entry not in sys.path:
        sys.path.insert(0, _entry)

# Third-party wheels ship inside the package content (`assets/engine/vendor`),
# so an offline deployment needs no interpreter-global install and the managed
# child reads nothing outside its own tree.
_VENDOR = _ENGINE_ROOT / "vendor"
if _VENDOR.is_dir():
    sys.path.insert(0, str(_VENDOR))

logging.basicConfig(
    level=logging._nameToLevel.get(os.getenv("BCP_BRIDGE_LOG_LEVEL", "INFO"), logging.INFO),
    stream=sys.stderr,
    format="[bcp-bridge] %(levelname)s %(name)s: %(message)s",
)
logger = logging.getLogger("bcp_bridge")

_WRITE_LOCK = threading.Lock()


def _now() -> str:
    """Current instant as an RFC 3339 string."""
    return datetime.now(timezone.utc).isoformat()


def _write(obj: dict) -> None:
    """Emit one protocol frame; atomic with respect to concurrent writers."""
    line = json.dumps(obj, ensure_ascii=False, default=str)
    with _WRITE_LOCK:
        sys.stdout.write(line + "\n")
        sys.stdout.flush()


class _Err(Exception):
    """A structured, caller-actionable failure carried back in the error envelope."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


def _discard_dir(path) -> None:
    """Remove one temporary extraction directory without blocking the reply.

    Some deployment shells wrap `shutil.rmtree` with an interactive bulk-delete
    confirmation. In a headless child that wrapper waits for an answer nobody
    gives, so a synchronous call would keep the prepare reply from ever being
    written. A daemon thread keeps the response independent of the filesystem
    policy; a cleanup that cannot finish only leaves temporary files behind.
    """
    target = str(path)

    def _run() -> None:
        try:
            shutil.rmtree(target, ignore_errors=True)
        except Exception:
            logger.warning("left an extraction directory behind: %s", target)

    threading.Thread(target=_run, name="bcp-cleanup", daemon=True).start()


# ============================================================
# Read-model taxonomy
# ============================================================
# 目录映射（P0 树重构，见《BCP 分类展示架构优化设计稿》§3.2/§4）：模块码 →
# (domain, type, app_scoped)。domain 是 7 个数据域之一（comm/location/payment/
# media/web/device/other），"app" 表示应用类型（挂应用节点下）；type 仅应用类
# 有值（chat/social/posts/pay）；app_scoped 标记该码 V1 是否真按应用拆分——
# 只有聊天三码成立（chatIndex 已实现），账号/动态/支付码虽属应用语义、
# 检材级展示（§4 v1.1 收窄口径）。未识别码 → ("other", None, False)，前端
# 原样进「其他」域记录表，字段不丢。显示名一律取 gab_dict.module_label。
# Codes are the 6-digit suffix of `WA_MFORENSICS_xxxxxx` (see engine.gab_dict.DATASET_DESC).
_MODULE_CATALOG = {
    # 应用·聊天记录（V1 唯一真按应用拆分的类型）
    "020500": ("app", "chat", True), "020600": ("app", "chat", True),
    "030400": ("app", "chat", True),
    # 应用·账号与关系（V1 检材级展示，不拆应用）
    "020100": ("app", "social", True), "020200": ("app", "social", True),
    "030100": ("app", "social", True), "030200": ("app", "social", True),
    "020300": ("app", "social", True), "020400": ("app", "social", True),
    # 应用·动态内容
    "020700": ("app", "posts", True), "030300": ("app", "posts", True),
    # 通讯：通讯录/通话/短信彩信
    "010400": ("comm", None, False), "010500": ("comm", None, False),
    "010600": ("comm", None, False), "010700": ("comm", None, False),
    "010800": ("comm", None, False),
    # 位置与出行：位置/出行/照片GPS
    "060200": ("location", None, False), "060300": ("location", None, False),
    "060500": ("location", None, False), "090400": ("location", None, False),
    # 交易与支付：支付/银行卡/红包
    "070400": ("payment", None, False), "070600": ("payment", None, False),
    "070700": ("payment", None, False), "070800": ("payment", None, False),
    # 媒体与文件：附件索引/关联文件/分享文件/哈希/文档笔录
    "090200": ("media", None, False), "109999": ("media", None, False),
    "110300": ("media", None, False), "090600": ("media", None, False),
    "990001": ("media", None, False),
    # 上网痕迹：浏览器/Cookies/收藏夹/搜索关键词
    "050200": ("web", None, False), "050300": ("web", None, False),
    "050400": ("web", None, False), "050600": ("web", None, False),
    "011400": ("web", None, False), "020800": ("web", None, False),
    "030500": ("web", None, False), "060400": ("web", None, False),
    "070200": ("web", None, False), "120200": ("web", None, False),
    # 应用与设备：应用清单/安装使用/通知/网络/设备/SIM/厂商账号/日常/检材清单
    "090300": ("device", None, False), "019700": ("device", None, False),
    "019800": ("device", None, False), "019900": ("device", None, False),
    "070500": ("device", None, False), "080100": ("device", None, False),
    "080200": ("device", None, False), "080400": ("device", None, False),
    "010100": ("device", None, False),
    "010200": ("device", None, False), "010201": ("device", None, False),
    "010202": ("device", None, False), "010300": ("device", None, False),
    "160100": ("device", None, False), "160300": ("device", None, False),
    "011000": ("device", None, False), "090100": ("device", None, False),
    "090500": ("device", None, False), "050500": ("device", None, False),
    "060100": ("device", None, False), "070100": ("device", None, False),
    "110100": ("device", None, False), "120100": ("device", None, False),
    "010900": ("device", None, False), "011100": ("device", None, False),
    "011200": ("device", None, False),
}

# 旧五族视图（`?layout=legacy` 与 ModuleSummary.family 兼容字段继续可用）：
# 由新目录反推，不再单独维护一张映射表。
_LEGACY_FAMILY_OF_DOMAIN = {
    "app": "chat",       # 聊天码沿用旧 chat 族；账号/动态码 V1 也走树的应用区
    "payment": "ecommerce",
    "web": "browser",
    "media": "basic", "comm": "basic", "location": "basic", "device": "basic",
}


_BRIDGE_META_KEY = "bridge_meta"
_DEFAULT_PAGE_LIMIT = 50
_MAX_PAGE_LIMIT = 500
# Task ids name files under WORK_DIR, so they are validated before any path is built.
_TASK_ID_RE = re.compile(r"[A-Za-z0-9_-]{1,64}")


def _task_db_path(task_id: str) -> Path:
    """Absolute path of a task's evidence db, refusing ids that are not plain tokens."""
    from config import WORK_DIR
    text = str(task_id or "")
    if text and _TASK_ID_RE.fullmatch(text) is None:
        raise _Err("invalid_request",
                   "task id must be 1-64 letters, digits, underscore or hyphen")
    return Path(WORK_DIR) / f"task_{text}.db"


def _catalog_of(module_code: str) -> tuple:
    """目录归属 (domain, type, app_scoped)；未识别码进 other 域兜底。"""
    return _MODULE_CATALOG.get(str(module_code or ""), ("other", None, False))


def _family_of(module_code: str) -> str:
    """Legacy display family for a GAB module code (derived from the catalog)."""
    code = str(module_code or "")
    if code == "990001":
        return "documents"
    domain, type_, _ = _catalog_of(code)
    if domain == "app":
        # 旧族口径：只有聊天码算 chat；账号/动态码 V1 检材级展示，落 basic。
        return "chat" if type_ == "chat" else "basic"
    return _LEGACY_FAMILY_OF_DOMAIN.get(domain, "other")


# ============================================================
# Read caches
# ============================================================
# Every read used to build a fresh `RecordStore` — pragmas, table-ensure and the
# vector probe cost 25-80 ms on a real 500 MB task db — and then re-scan the same
# tables on the next request. The evidence center issues the same handful of
# reads on every page paint (module tree, stats, clue page, graph), so both are
# pure repetition: one store per task stays open for the child's lifetime, and
# answers are memoized against the task's *version*.
#
# The version is the file's (mtime, size) plus a counter this child bumps on
# every write it performs. The counter is required because WAL mode leaves the
# main db untouched until a checkpoint, so a clue saved a second ago would
# otherwise still look like the old file.
_STORES: dict = {}
_STORE_LOCK = threading.Lock()
# One RecordStore per task stays resident; the cap bounds memory when a
# workspace accumulates more task dbs than a session actually revisits.
# Tunable for multi-user deployments (D3): each resident store holds an open
# sqlite connection plus memoized answers (~0.2GB budget per slot at the
# upper bound). Default matches the single-user value.
_STORES_CAP = int(os.getenv("BCP_STORES_CAP", "8"))
_VERSIONS: dict = {}
_CACHE: dict = {}
_CACHE_LOCK = threading.Lock()
# Per-task answer-cache slots (D4). Same tunable contract as _STORES_CAP:
# default equals the shipped single-user value; raise only with the memory
# budget in mind (see the deployment README's memory formula).
_CACHE_CAP = int(os.getenv("BCP_CACHE_CAP", "96"))
# Per-task record/module counts (see `_task_brief`). A handful of entries that
# must survive the LRU churn of `_CACHE` — rebuilding one costs a full
# COUNT(*) over a 150k-row table, and the task list is on every page's path.
_BRIEF_CACHE: dict = {}
_BRIEF_LOCK = threading.Lock()


# ---------------------------------------------------------------------------
# 重分析操作的磁盘缓存 + 计算单飞（多用户部署稳定性，2026-12-15）
#
# 背景：termMine（~130s）/networkMining（~23s）是纯算力重操作，内存缓存
# `_cached` 让重复调用秒回，但两个场景仍会全量重算：
#   1) 服务/桥重启 → 内存缓存清零，20 个用户回来同时点工具 = 并发冷算风暴
#      （GIL 争抢让每个都更慢，30s 期限内双双报错）；
#   2) 同一案件多个用户**同时**首调 → `_cached` 无计算去重，各自起线程各算
#      一遍，白烧 CPU 且互相拖慢。
# 解决：① 重操作结果落盘（原子写，按 `_signature` 校验，重导入自动失配重算，
#   重启后磁盘缓存原样可用）；② single-flight：同 key 并发调用只算一次，
#   等待者挂起等首个线程的结果。
# ---------------------------------------------------------------------------
_DISK_CACHE_DIR = Path(os.getenv("BCP_WORK_DIR", "workspace")) / "opcache"
_DISK_CACHE_VERSION = "v1"
# single-flight 登记表：key -> threading.Event（首个完成者 set）；等待者用它
# 等结果。登记表本身用单独的锁保护，事件等待在锁外。
_SFLIGHT_LOCK = threading.Lock()
_SFLIGHT: dict = {}


def _disk_cache_path(key: str) -> Path:
    """Cache file path for one op key (safe filename: hex digest)."""
    import hashlib
    h = hashlib.sha1(key.encode("utf-8", "replace")).hexdigest()
    return _DISK_CACHE_DIR / f"{_DISK_CACHE_VERSION}_{h}.json"


def _json_norm(value):
    """Recursively turn tuples into lists so a stored signature compares equal.

    `_signature` 返回嵌套 tuple（(task, (mtime_ns, size), vers)），JSON 序列化把
    每层 tuple 都变 list——浅层 `list(sig)` 转换漏掉内层，导致磁盘缓存恒 miss
    （2026-12-15 e2e 实测：文件写成功、载回恒失配、每次都全量重算）。读取侧
    用递归归一化后的双方再比较。
    """
    if isinstance(value, (list, tuple)):
        return [_json_norm(item) for item in value]
    return value


def _disk_cache_load(key: str, sig: tuple):
    """Load one disk-cached op result; None on any mismatch/failure.

    签名存进文件：库文件 mtime/size/版本号任一变化 → 失配 → 返回 None 重算。
    任何 IO/解析异常一律当 miss（宁可重算，不可用旧数据）。
    """
    import json as _json
    path = _disk_cache_path(key)
    try:
        raw = path.read_bytes()
        doc = _json.loads(raw.decode("utf-8"))
        if doc.get("version") != _DISK_CACHE_VERSION or _json_norm(doc.get("sig")) != _json_norm(sig):
            return None
        return doc.get("value")
    except Exception:
        return None


def _disk_cache_store(key: str, sig: tuple, value) -> None:
    """Persist one op result atomically (tmp file + os.replace)."""
    import json as _json
    path = _disk_cache_path(key)
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        doc = {"version": _DISK_CACHE_VERSION, "sig": list(sig),
               "key": key[:120], "value": value}
        tmp = path.with_suffix(".tmp")
        tmp.write_text(_json.dumps(doc, ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, path)
    except Exception as exc:
        logger.debug("opcache store failed for %s: %s", key[:80], exc)


def _single_flight(key: str, build):
    """Run `build` once per key even under concurrent callers.

    首个调用者登记 Event 并执行 build；并发到达的等待者在锁外等 Event，
    然后从缓存（内存→磁盘）取结果。等待超时（2×build 最长预期）则自行计算
    兜底，绝不因单飞机制而失败。
    """
    with _SFLIGHT_LOCK:
        ev = _SFLIGHT.get(key)
        if ev is None:
            ev = threading.Event()
            _SFLIGHT[key] = ev
            owner = True
        else:
            owner = False
    if owner:
        try:
            return build()
        finally:
            with _SFLIGHT_LOCK:
                _SFLIGHT.pop(key, None)
            ev.set()
    # 等待者：挂起等首个计算完成（最长 6 分钟，termMine 大库上限的两倍）。
    ev.wait(timeout=360)
    return None  # 等待结束后由调用方重查缓存


def _cached_heavy(task_ids, key: str, build):
    """Three-tier memoize for heavy ops: memory → disk → build (once per key).

    内存/磁盘都 miss 时经 single-flight 进 build；等待者在 build 完成后重查
    内存缓存命中。build 结果写内存 + 磁盘。签名沿用 `_cached` 的定向失效口径
    （termMine/networkMining 的 key 不在 `_DATA_KEY_SCOPES`，走 `_signature`）。
    """
    try:
        sig = _signature(task_ids)
    except Exception:
        sig = _signature(task_ids)
    # 1) 内存缓存
    with _CACHE_LOCK:
        hit = _CACHE.get(key)
        if hit is not None and hit[0] == sig:
            _CACHE[key] = _CACHE.pop(key)
            return hit[1]
    # 2) 磁盘缓存
    disk = _disk_cache_load(key, sig)
    if disk is not None:
        with _CACHE_LOCK:
            if len(_CACHE) >= _CACHE_CAP:
                _CACHE.pop(next(iter(_CACHE)), None)
            _CACHE[key] = (sig, disk)
        return disk
    # 3) 计算（single-flight：并发同 key 只算一次）
    result = _single_flight(key, build)
    if result is None:
        # 本线程是等待者：build 已由首个线程完成，重查内存缓存。
        with _CACHE_LOCK:
            hit = _CACHE.get(key)
            if hit is not None and hit[0] == sig:
                return hit[1]
        # 兜底：Event 已 set 但内存没有（被 LRU 挤出等罕见情形）→ 自己算。
        result = build()
    with _CACHE_LOCK:
        if len(_CACHE) >= _CACHE_CAP:
            _CACHE.pop(next(iter(_CACHE)), None)
        _CACHE[key] = (sig, result)
    _disk_cache_store(key, sig, result)
    return result


def _store(task_id: str):
    """The task's long-lived `RecordStore`, created on first use.

    Shared across requests (and the analysis job's thread), which is what
    `RecordStore` is built for: one connection, `check_same_thread=False`, every
    access under its own re-entrant lock.
    """
    from engine.storage import RecordStore
    with _STORE_LOCK:
        store = _STORES.get(task_id)
        if store is None:
            store = RecordStore(task_id)
            _STORES[task_id] = store
            if len(_STORES) > _STORES_CAP:
                # Evict the least-recently-used store by dropping the
                # reference: a request still holding it keeps it alive, and
                # GC closes the sqlite connection once the last holder
                # releases it. Never force-close in place.
                lru = next(iter(_STORES))
                if lru != task_id:
                    _STORES.pop(lru, None)
        else:
            # Dicts keep insertion order: reinsert to refresh recency.
            _STORES[task_id] = _STORES.pop(task_id)
        return store


# D5 定向失效：把缓存按数据性质分两域记版本。元数据域（线索/事件链/报告/graph）
# 看 `_VERSIONS`（每次写都推进，与历史行为一致）；records 数据域（modules/stats/
# chat* 等只随检材解析结果变化的读）看 `_DATA_VERS`——它只在检材数据本身变化
# 时推进。线索保存等纯元数据写（只动 clues/event_chains/kv_meta）不再连带把
# stats/modules/chat 缓存打重建：此前一次 saveClue 会让同一任务下一次进页面把
# 时间分布（300-450ms/次的全表扫描）全部重算，写库风暴反过来拖垮读路径。
# records 数据目前只在导入/重建时变化（新库文件，文件 stamp 变化即签名失配），
# 所以 `_DATA_VERS` 现在没有写入口，`data=True` 预留给未来直接改 records 的写路径。
_DATA_VERS: dict = {}
# 数据域缓存 key 前缀：命中其一的 `_cached` 条目按 `_DATA_VERS` 计签名。
_DATA_KEY_SCOPES = ("modules:", "stats:", "chatPlatforms:", "chatAccounts:",
                    "chatIndex:", "chatConv:")


def _bump(task_id: str, data: bool = False) -> None:
    """Mark cached reads of one task stale after a write (D5 定向失效).

    失效策略：`_VERSIONS` 照旧每次写都推进（元数据域缓存照旧失效，行为不变）；
    `data=True` 额外推进 `_DATA_VERS`，让数据域缓存也失效。纯元数据写（线索
    保存/更正/废弃/复核、事件链合并）不传 data——records 数据没变，数据域缓存
    继续命中。异常回退：数据域推进失败只丢一次定向失效（下次文件 stamp 变化
    仍会兜底失配），绝不影响 `_VERSIONS` 主失效路径。
    """
    _VERSIONS[task_id] = _VERSIONS.get(task_id, 0) + 1
    if data:
        try:
            _DATA_VERS[task_id] = _DATA_VERS.get(task_id, 0) + 1
        except Exception:
            pass  # 回退：定向推进失败不影响既有失效行为
    # A5：该库文件 mtime 即将变化，全库签名缓存立刻失效（3s 窗口内不允许旧签名）。
    global _WS_SIG_CACHE
    _WS_SIG_CACHE = None


@contextlib.contextmanager
def _open(task_id: str):
    """Borrow the shared store for a read, without closing it afterwards."""
    yield _store(task_id)


# A5 全库签名微缓存：(monotonic 时间戳, 签名元组)。3s TTL + 写路径主动失效；
# 声明在前避免 _signature 首读时 global 未绑定。
_WS_SIG_TTL_S = 3.0
_WS_SIG_CACHE: tuple | None = None


def _signature(task_ids) -> tuple:
    """Identity of the data behind a read: file state plus the write counter.

    `task_ids` may be None for a read that spans every task db in the workspace
    (the task list), in which case each file's own stamp is part of the answer.

    A5 微缓存（20 号方案收尾）：None 分支要对 workspace 里**每个** task_*.db
    做 stat——任务多 + 杀毒软件实时扫描时这一步本身就要秒级，而它站在
    listTasks 这个「每次进页面必打」的读前面。给全库签名加 3s TTL 缓存：
    命中窗口内新增/删除的包最多延迟 3s 出现在列表里（前端 imports 轮询本就
    在跑，导入完成有即时反馈，体感无差别）；写路径（_bump/deleteTask/
    prepare 入库完成）主动失效兜底正确性。单任务分支仍逐次 stat（本就便宜）。
    """
    from config import WORK_DIR
    if task_ids is None:
        global _WS_SIG_CACHE
    from config import WORK_DIR
    if task_ids is None:
        global _WS_SIG_CACHE
        now = time.monotonic()
        cached = _WS_SIG_CACHE
        if cached is not None and now - cached[0] < _WS_SIG_TTL_S:
            return cached[1]
        parts = []
        for path in sorted(Path(WORK_DIR).glob("task_*.db")):
            try:
                info = path.stat()
                parts.append((path.name, info.st_mtime_ns, info.st_size))
            except OSError:
                continue
        sig = tuple(parts)
        # 原子元组赋值：GIL 保证读者要么看到旧值要么看到新值，无需加锁。
        _WS_SIG_CACHE = (now, sig)
        return sig
    parts = []
    for task_id in task_ids:
        try:
            info = _task_db_path(task_id).stat()
            stamp = (info.st_mtime_ns, info.st_size)
        except OSError:
            stamp = (0, 0)
        parts.append((task_id, stamp, _VERSIONS.get(task_id, 0)))
    return tuple(parts)


def _data_signature(task_ids) -> tuple:
    """Identity of the records-data behind a read (D5 定向失效的数据域签名).

    与 `_signature` 单任务分支的唯一差别是版本源：这里看 `_DATA_VERS`（只在
    检材数据变化时推进），所以线索等元数据写不再改变这个签名——数据域缓存
    （modules/stats/chat*）跨线索写继续命中。文件 stamp 口径与 `_signature`
    一致，导入/重建（新文件）照常失配。
    """
    parts = []
    for task_id in task_ids:
        try:
            info = _task_db_path(task_id).stat()
            stamp = (info.st_mtime_ns, info.st_size)
        except OSError:
            stamp = (0, 0)
        parts.append((task_id, stamp, _DATA_VERS.get(task_id, 0)))
    return tuple(parts)


def _cached(task_ids, key: str, build):
    """Memoize one read against the version of the tasks it covers (LRU).

    A hit moves the entry to the back so the hot reads (task list, graph,
    report) survive the churn of per-filter browse/stats entries.
    """
    try:
        # D5 定向失效：records 数据域的 key（modules/stats/chat*）按 `_DATA_VERS`
        # 计签名，其余 key 照旧走 `_signature`。异常回退现有行为：一律退回
        # `_signature`（宁可多失效一次，不可用旧数据）。
        if task_ids is not None and str(key).startswith(_DATA_KEY_SCOPES):
            sig = _data_signature(task_ids)
        else:
            sig = _signature(task_ids)
    except Exception:
        sig = _signature(task_ids)
    with _CACHE_LOCK:
        hit = _CACHE.get(key)
        if hit is not None:
            if hit[0] == sig:
                _CACHE[key] = _CACHE.pop(key)
                return hit[1]
    value = build()
    with _CACHE_LOCK:
        if len(_CACHE) >= _CACHE_CAP:
            # Drop the least-recently-used entry.
            _CACHE.pop(next(iter(_CACHE)), None)
        _CACHE[key] = (sig, value)
    return value


def _module_columns(conn: sqlite3.Connection, module_code: str) -> list:
    """Merge a module's GAB column metadata across its file shards.

    Returns the ordered, de-duplicated list of column dicts (keys: gab_key/name/
    gab_chn/dtype/is_enum/is_id/is_timestamp). Later shards only fill gaps so a
    field is never re-defined by a different shard.
    """
    merged: dict = {}
    for (cols_json,) in conn.execute(
            "SELECT columns FROM modules WHERE module_code=? ORDER BY file_seq", (module_code,)).fetchall():
        try:
            cols = json.loads(cols_json or "[]")
        except Exception:
            cols = []
        for col in cols or []:
            if not isinstance(col, dict):
                continue
            key = col.get("gab_key") or col.get("name")
            if not key:
                continue
            if key not in merged:
                merged[key] = col
            else:
                cur = merged[key]
                if not cur.get("gab_chn") and col.get("gab_chn"):
                    cur["gab_chn"] = col.get("gab_chn")
    return list(merged.values())


def _column_view(cols: list) -> tuple:
    """Build the (columns, colmeta) pair the evidence center renders from."""
    columns = []
    colmeta = {}
    for col in cols:
        key = col.get("gab_key") or col.get("name")
        if not key:
            continue
        columns.append({
            "key": key,
            "label": (col.get("gab_chn") or col.get("name") or key),
            "dtype": col.get("dtype", ""),
            "is_id": bool(col.get("is_id")),
            "is_enum": bool(col.get("is_enum")),
            "is_timestamp": bool(col.get("is_timestamp")),
        })
        colmeta[key] = col
    return columns, colmeta


_UNFILLED_MARKS = frozenset(("", "未填写", "none", "null", "-"))


def _meaningful(value) -> bool:
    """Whether a field holds a real value (GAB exports 未填写 as a placeholder)."""
    if value is None:
        return False
    text = value if isinstance(value, str) else str(value)
    return text.strip().lower() not in _UNFILLED_MARKS


def _column_fill(conn: sqlite3.Connection, module_code: str, sample: int = 200) -> dict:
    """Estimate per-column fill ratio and value variety from the first rows.

    The evidence center used to rank columns by dtype only, so a module carrying
    three empty timestamp columns (浏览痕迹: 创建时间/删除时间/最后更新时间) would
    fill the whole table with 未填写 and hide 名称/URL. One sampled pass is enough
    to tell three things apart: column exists in the schema, column has data,
    column actually says something (删除状态 is always "0(正常)").
    """
    try:
        rows = conn.execute(
            "SELECT col_values FROM records WHERE module_code=? LIMIT ?",
            (module_code, sample)).fetchall()
    except sqlite3.DatabaseError:
        return {}
    if not rows:
        return {}
    hits: dict = {}
    # 只记前 8 个不同值：够区分「全同值」与「真有区分度」，不必存全部。
    _DISTINCT_CAP = 8
    distinct: dict = {}
    for (col_json,) in rows:
        try:
            values = json.loads(col_json or "{}")
        except Exception:
            continue
        if not isinstance(values, dict):
            continue
        for key, value in values.items():
            if not _meaningful(value):
                continue
            hits[key] = hits.get(key, 0) + 1
            bucket = distinct.setdefault(key, set())
            if len(bucket) < _DISTINCT_CAP:
                text = value if isinstance(value, str) else str(value)
                bucket.add(text.strip()[:80])
    total = len(rows)
    return {key: (round(count / total, 3), len(distinct[key]))
            for key, count in hits.items()}


def _render_value(key: str, value, colmeta: dict) -> str:
    """Normalize one field value for display: enum and time columns localized."""
    from engine.gab_dict import translate_enum, format_time_display
    if value is None:
        return ""
    meta = colmeta.get(key) or {}
    raw = value if isinstance(value, str) else str(value)
    if meta.get("is_enum"):
        return translate_enum(key, raw)
    if meta.get("is_timestamp"):
        return format_time_display(raw)
    return raw


def _deleted_of(col_values: dict) -> int:
    """GAB 删除状态标记（与引擎 _deleted_flag 同口径）：DELETE_STATUS(H010029)=1 已删除。"""
    return 1 if str((col_values or {}).get("H010029") or "").strip() == "1" else 0


def _locate_match(query: str, col_values: dict) -> tuple:
    """Find the first field whose value matches the normalized query, plus snippet."""
    from engine.storage import norm_for_search
    nk = norm_for_search(query) if query else ""
    values = col_values or {}
    if nk:
        for key, value in values.items():
            text = "" if value is None else str(value)
            if nk in norm_for_search(text):
                return key, text[:400]
    for key, value in values.items():
        text = "" if value is None else str(value)
        if text:
            return key, text[:400]
    return "", ""


# ============================================================
# Evidence preparation (extract + parse + ingest)
# ============================================================
# ---- P0-5b 导入取消（run_tag 是这一批新增的唯一状态） ----
# 宿主的 `engine.request` 超时只是**不再等答复**，桥这边的解析线程照旧跑完整包：
# 实测一次 8 s 的超时导入在后台继续跑了十几分钟，留下一个 335 MB 的库——其中
# 一个连任务列表都看不到（_scan_tasks 只认 kv_meta，孤儿库连「删任务腾空间」
# 这条自救路径都够不着）。所以超时后宿主会补发一个 `prepareCancel`，桥在逐文件
# 的检查点上收手并清掉半成品。
#
# 用 run_tag 而不是 task_id 作键：超时发生时宿主根本还没拿到 task_id（它在
# 应答里），而 run_tag 是宿主发请求时就生成好的。task_id 仍保留为兜底查询键。
_PREPARE_RUNS: dict[str, str] = {}   # run_tag -> task_id
_PREPARE_CANCEL: set[str] = set()    # 已请求取消的 run_tag
_PREPARE_LOCK = threading.Lock()


def _prepare_begin(run_tag: str, task_id: str) -> None:
    """Register one running prepare so a later cancel can find it."""
    if not run_tag:
        return
    with _PREPARE_LOCK:
        _PREPARE_RUNS[run_tag] = task_id
        _PREPARE_CANCEL.discard(run_tag)


def _prepare_end(run_tag: str) -> None:
    """Forget a finished prepare (success, failure or abort alike)."""
    if not run_tag:
        return
    with _PREPARE_LOCK:
        _PREPARE_RUNS.pop(run_tag, None)
        _PREPARE_CANCEL.discard(run_tag)


def _prepare_cancelled(run_tag: str) -> bool:
    """Checkpoint predicate handed to the per-file ingest loop."""
    if not run_tag:
        return False
    with _PREPARE_LOCK:
        return run_tag in _PREPARE_CANCEL


def _warmup_heavy_ops(task_id: str) -> None:
    """Pre-compute heavy analysis reads for one task in a background thread.

    导入完成即预热：termMine/networkMining 首调是 23~130s 的纯算力，用户点击
    时撞 30s 期限必报一次错。放到导入后台线程算完写内存+磁盘缓存，用户/模型
    第一次点就是缓存命中（秒回）。多用户部署下同一案件的第一个查看者就把缓存
    建好，其余 19 人共享。

    失败永不抛：预热是增强通道，任何异常只记日志。BCP_WARMUP_AUTO=0 可关
    （不想在导入后占用 CPU 的部署）。
    """
    def _run():
        for name, key, build in (
            ("termMine", "termMine:" + task_id + ":" +
             json.dumps([None, None, None, None, None], sort_keys=True),
             lambda: _op_term_mine({"taskId": task_id})),
            ("networkMining", "networkMining:" + task_id,
             lambda: _op_network_mining({"taskId": task_id})),
        ):
            try:
                t0 = time.monotonic()
                _cached_heavy([task_id], key, build)
                logger.info("warmup %s for %s done in %.1fs",
                            name, task_id, time.monotonic() - t0)
            except Exception as exc:  # noqa: BLE001 - 预热失败不影响导入
                logger.warning("warmup %s for %s failed: %s", name, task_id, exc)
    thread = threading.Thread(target=_run, name=f"warmup-{task_id}", daemon=True)
    thread.start()


def _op_prepare_cancel(req: dict) -> dict:
    """Ask a running prepare to stop at its next checkpoint.

    Answer is advisory on purpose: a cancel that arrives after the last
    checkpoint (or after the import finished) reports `cancelled: false` and
    the already-written task stays. The caller must not treat this as proof
    that nothing was written — it only means "no further work will start".
    """
    run_tag = str(req.get("runTag") or "").strip()
    task_id = str(req.get("taskId") or "").strip()
    with _PREPARE_LOCK:
        if run_tag and run_tag in _PREPARE_RUNS:
            _PREPARE_CANCEL.add(run_tag)
            return {"cancelled": True, "run_tag": run_tag,
                    "task_id": _PREPARE_RUNS[run_tag]}
        if task_id:
            hits = [tag for tag, tid in _PREPARE_RUNS.items() if tid == task_id]
            for tag in hits:
                _PREPARE_CANCEL.add(tag)
            return {"cancelled": bool(hits), "run_tag": hits[0] if hits else "",
                    "task_id": task_id}
    return {"cancelled": False, "run_tag": run_tag, "task_id": task_id}


def _purge_task_db(task_id: str) -> int:
    """Remove a task db plus its WAL/SHM sidecars; return how many went away.

    Used on every failure path (§7.2 失败即整包清理) and by the empty-package
    gate. Missing files are not an error — a resolve failure never created a
    db in the first place.

    Callers must have closed every connection first: on Windows an open sqlite
    handle keeps the file locked and `unlink` raises OSError.
    """
    from config import WORK_DIR
    removed = 0
    for suffix in ("", "-wal", "-shm"):
        try:
            (Path(WORK_DIR) / f"task_{task_id}.db{suffix}").unlink()
            removed += 1
        except FileNotFoundError:
            pass
        except OSError as exc:
            logger.warning("purge task %s: could not remove task_%s.db%s: %s",
                           task_id, task_id, suffix, exc)
    if removed:
        _VERSIONS.pop(task_id, None)
        # 全库签名缓存里刚登记过这个半成品，不清会让 listTasks 在 3 s 内还看得见它。
        global _WS_SIG_CACHE  # noqa: F824 - 模块级变量，函数内声明赋值
        _WS_SIG_CACHE = None
    return removed


def _resolve_sources(source_path: str, work_dir: Path) -> tuple:
    """Resolve an uploaded path into BCP files plus its GAB index.

    Returns (file_paths, gab_index_path, owned_dir); `owned_dir` is the extract
    directory this call created and therefore owns for cleanup.
    """
    from engine.decompressor import is_archive, extract_archive
    from engine.gab_index import find_gab_index
    if is_archive(source_path):
        work_dir.mkdir(parents=True, exist_ok=True)
        paths = extract_archive(source_path, str(work_dir))
        gab_index_path = find_gab_index(str(work_dir))
        return paths, gab_index_path, work_dir
    return [source_path], None, None


def _ingest_files(task_id: str, file_paths: list, archive_name: str,
                  format_opts: dict, gab_index_path: str,
                  timing: dict | None = None,
                  should_stop=None) -> int:
    """Parse every BCP file and ingest it into the task db; return total rows.

    Uses the engine's GAB-declaration-first parser and `RecordStore.ingest`, the
    same口径 the autonomous pipeline uses, so the evidence center and the
    analyzer read one identical indexed dataset.

    ``timing``（可选，累加毫秒）：传 dict 时按段回填 gab/open/parse/store，
    多文件包在同名 key 上累加。``_op_prepare`` 用它写 bridge_meta.stage_ms——
    「解析占多少、落库占多少」不量出来，P0-3（媒体并行）和 P1 的并行改造就
    没有判据，只能继续拿总时长猜。自动流水线的那几个调用点不传，行为不变。
    注意 ``open`` 含**首次建库的建表 + 全部索引**（RecordStore 构造时执行），
    这也是删/建索引的收益要在这个槽位看的原因。

    ``should_stop``（可选，P0-5b）：逐文件的取消检查点。返回 True 时抛
    ``_Err("cancelled")``，由调用方按「失败即整包清理」删库。粒度按文件而不是
    按行——本包 59 个文件、单文件落库均值 ~200 ms，已经比宿主 30 min 的导入
    期限细得多；真要细到行内，得让 RecordStore.ingest 的每批 flush 回调，
    那要动 engine 的写路径，风险不成比例。
    """
    from engine.full_parser import parse_bcp_full
    from engine.storage import RecordStore

    def _mark(slot: str, since: float) -> None:
        if timing is not None:
            timing[slot] = int(timing.get(slot, 0)) + int((time.monotonic() - since) * 1000)

    gab_index = {}
    fts_prewarm_disabled = False
    if gab_index_path:
        _t_gab = time.monotonic()
        try:
            from engine.gab_index import parse_gab_zip_index
            gab_index = parse_gab_zip_index(gab_index_path) or {}
        except Exception as exc:
            logger.warning("GAB index parse failed, falling back to guessing: %s", exc)
        _mark("gab", _t_gab)
        # 大包 FTS 事前决策（2026-12-02 落库 PoC）：GAB 声明的 declared_rows 之和
        # 在解析前就可得，用它判定「整个包」是否超过 FTS 写入阈值。必须事前一刀切：
        # 逐文件中途降档会留下部分 FTS 表（前半可 MATCH、后半不可），MATCH 召回
        # 偏小是正确性隐患。等价回退：GAB 声明缺失时用包内 .bcp 文件字节量粗估
        # （~80 bytes/行的保守下限，宁可多降档不少降档——降档只影响速度不影响正确）。
        try:
            import config as _cfg
            _max_rows = int(getattr(_cfg, "FTS_MAX_INGEST_ROWS", 0) or 0)
        except Exception:
            _max_rows = 0
        if _max_rows > 0 and gab_index:
            declared_total = 0
            for _e in gab_index.values():
                try:
                    declared_total += int(_e.get("declared_rows") or 0)
                except (TypeError, ValueError):
                    pass
            if declared_total <= 0:
                try:
                    declared_total = sum(
                        (f.stat().st_size if f.exists() else 0)
                        for f in (Path(p) for p in file_paths)) // 80
                except OSError:
                    declared_total = 0
            if declared_total > _max_rows:
                fts_prewarm_disabled = True
                logger.info(
                    "package declared_rows=%d > FTS_MAX_INGEST_ROWS=%d: "
                    "disable FTS write for this task (search falls back to LIKE, "
                    "measured equal-speed at 100k rows)",
                    declared_total, _max_rows)
    gab_lower = {k.lower(): v for k, v in gab_index.items()}

    total_rows = 0
    _t_open = time.monotonic()
    store = RecordStore(task_id)
    # 大包 FTS 事前降档：构造后、任何写入前关掉。表结构仍会建（IF NOT EXISTS）
    # 但保持全空；查询层 _fts_ok=False 自动回退 LIKE，无部分表隐患。
    if fts_prewarm_disabled:
        store._fts_ok = False
    # 厂家机构码（GAB_ZIP_INDEX 的 G020013）：App 码厂家作用域记忆的 key。
    # 任意一个文件声明的 manufacturer_code 即可（同一包内一致；个别文件缺失时
    # 用首个非空的）。注入后 chat_app_name 的判定链才能读/写厂家记忆。
    _mfr = ""
    for _v in gab_index.values():
        _mfr = str(_v.get("manufacturer_code") or "").strip()
        if _mfr:
            break
    if _mfr:
        store.set_manufacturer(_mfr)
    _mark("open", _t_open)
    try:
        for seq, path in enumerate(file_paths):
            # P0-5b 取消检查点：只在文件边界问，代价是一次加锁比较。
            if should_stop is not None and should_stop():
                logger.info("task %s: prepare cancelled before file %d/%d (%s), %d rows already ingested",
                            task_id, seq + 1, len(file_paths), os.path.basename(path), total_rows)
                raise _Err("cancelled",
                           f"import cancelled after {seq} of {len(file_paths)} files")
            fname = os.path.basename(path)
            entry = gab_index.get(fname) or gab_lower.get(fname.lower())
            _t_parse = time.monotonic()
            stats = parse_bcp_full(
                path,
                format_hint=format_opts.get("format_hint"),
                delimiter=format_opts.get("delimiter"),
                encoding=format_opts.get("encoding"),
                has_header=format_opts.get("has_header"),
                gab_entry=entry,
            )
            _mark("parse", _t_parse)
            _t_store = time.monotonic()
            # 落库内部再拆一层（rows/exec/commit/tail/conv）：store 段占主链 85%，
            # 不拆开就无法判断该优化 Python 行处理还是 DB 写入。timing 为 None 时
            # 不新建 dict，engine 侧也一个时钟都不打。
            _inner = {} if timing is not None else None
            # restore_journal=False：整批入库结束后统一恢复一次（见 finally）。
            store.ingest([stats], archive_name, seq == 0, seq, timing=_inner,
                         restore_journal=False)
            _mark("store", _t_store)
            if timing is not None:
                for _k, _v in _inner.items():
                    _key = f"store.{_k}"
                    timing[_key] = int(timing.get(_key, 0)) + int(_v)
            total_rows += stats.total_rows or 0
            stats.full_rows = []
    finally:
        # 整批入库结束才把连接从 MEMORY 日志恢复成 WAL。放在 finally 而不是循环后：
        # **异常路径也必须恢复**——库若长期停在 MEMORY 模式，进程崩溃/断电会丢掉
        # 已提交数据，而 _op_prepare 失败时只清 extract 目录、不清 db 文件（§7.2）。
        # 恢复本身幂等：正常路径下这是唯一一次调用，本次没进过批量模式的连接则是空操作。
        _t_restore = time.monotonic()
        try:
            store.restore_journal_mode()
        except Exception as exc:  # noqa: BLE001 - 失败已在 restore_journal_mode 内三通道告警
            logger.warning("restore journal_mode failed for task %s: %s", task_id, exc)
        # 这次恢复的真实开销也要落进 store.tail：否则它会掉进「未打点」，看上去像
        # 凭空消失了 1.4 s 却找不到去向。store 总时长同样要加回来，因为它在
        # `_t_store` 的计时窗口之外——不加会让子项之和大于 store（自洽性检查会报负差）。
        if timing is not None:
            _ms = int((time.monotonic() - _t_restore) * 1000)
            timing["store.tail"] = int(timing.get("store.tail", 0)) + _ms
            timing["store"] = int(timing.get("store", 0)) + _ms
        # 应用归一化落库（分析增强：把本任务所有应用码归一化后写入 app_norm 表，
        # 供涉案应用分布 / 分类统计 / 归一化质量审计）。失败仅告警，绝不影响
        # 导入主流程与后续关闭连接。第一期不改前端展示（chat_app_name 不变）。
        try:
            store.normalize_all_apps()
        except Exception as exc:  # noqa: BLE001
            logger.warning("normalize_all_apps failed for task %s: %s", task_id, exc)
        try:
            store.close()
        except Exception:
            pass
    return total_rows


def _ingest_media(task_id: str, source_path: str) -> dict:
    """Build the media index and land the referenced files; never fatal.

    Media is an enhancement: a package without an Att tree, an unsupported
    archive format, or a truncated extraction all leave the chat view exactly
    as it was (type badges, no thumbnails), so every failure here is a warning.
    """
    from engine import media_store
    stats = {"refs": 0, "files": 0, "bytes": 0, "missing": 0, "skipped": 0, "lazy": 0}
    try:
        conn = sqlite3.connect(str(_task_db_path(task_id)))
        try:
            stats = media_store.index_and_materialize(conn, task_id, source_path)
        finally:
            conn.close()
    except Exception as exc:  # noqa: BLE001
        logger.warning("media index failed for task %s: %s", task_id, exc)
    return stats


# ============================================================
# 文档笔录提取（markitdown）：检材 zip 里的 Word/PDF/PPT/Excel 转 Markdown 落库
# ============================================================
# 模块码：GAB 私有段自定义（gab_dict 未见 9900xx）。桥侧 _MODULE_CATALOG 把 990001
# 归媒体与文件域，未知码归 "other" 兜底，模块树/数据页按现有渲染直接显示，无需前端特改。
DOC_MODULE_CODE = "990001"
# 单文档字节上限（默认 50MB，BCP_DOC_MAX_MB 可调）。超大 PDF 转换常伴内存峰值，
# 护栏防止单个文件拖垮整包导入。
DOC_MAX_BYTES = int(os.getenv("BCP_DOC_MAX_MB", "50")) * 1024 * 1024
# 每包文档数上限：笔录是增强不是主链，超过按序截断（防上万个附件的包撑爆时长）。
DOC_MAX_FILES = int(os.getenv("BCP_DOC_MAX_FILES", "30"))
# 单文档转换超时（秒）：跑在独立线程，超时放弃进 failures。
DOC_TIMEOUT_S = float(os.getenv("BCP_DOC_TIMEOUT_S", "60"))
# 文档后缀白名单（v1：不做 OCR，PDF 只提文本层）。
DOC_EXTENSIONS = {".docx", ".pdf", ".pptx", ".xlsx"}
# 正文切块行数：一份笔录一行会撑爆 records.search_text 与向量块；按行切块，
# 每块 ≤80 行（约几 KB），记录 id 后缀序号保证可回链。
DOC_CHUNK_LINES = 80


def _doc_markitdown_converter():
    """Build a MarkItDown instance with the doc-format extras; None = unavailable.

    import 失败返 None：文档提取是增强，缺依赖只 warning，绝不让整包导入挂掉。
    """
    try:
        from markitdown import MarkItDown
        return MarkItDown()
    except Exception as exc:  # noqa: BLE001
        logger.warning("markitdown 不可用，文档提取跳过：%s", exc)
        return None


def _doc_extract_one(converter, path: str) -> str:
    """Convert one document to Markdown text; raise on failure/empty."""
    result = converter.convert(path)
    text = str(getattr(result, "text_content", "") or "").strip()
    if not text:
        raise ValueError("转换结果为空（扫描件或无文本层）")
    return text


def _doc_chunk(text: str) -> list[str]:
    """Split converted text into record-sized chunks by lines."""
    lines = text.splitlines()
    if not lines:
        return []
    return ["\n".join(lines[i:i + DOC_CHUNK_LINES]) for i in range(0, len(lines), DOC_CHUNK_LINES)]


def _doc_iter_members(archive_path: str) -> list[tuple[str, int]]:
    """List document members of the evidence package: [(member_name, size)].

    zip 直接读中央目录；非 zip（单文件直传 7z/rar 包、裸文件）时对 7z/rar 尝试
    py7zr/rarfile 的目录读，都不行就退化为「无文档」。与 media_store 的取舍一致：
    宁可漏，不为主链引入新的重依赖。
    """
    path = str(archive_path or "")
    low = path.lower()
    out: list[tuple[str, int]] = []
    try:
        if low.endswith(".zip"):
            import zipfile
            with zipfile.ZipFile(path, "r") as zf:
                for info in zf.infolist():
                    if info.is_dir():
                        continue
                    name = os.path.basename(info.filename.replace("\\", "/"))
                    if name and os.path.splitext(name)[1].lower() in DOC_EXTENSIONS:
                        out.append((info.filename, int(info.file_size or 0)))
        elif low.endswith(".7z"):
            import py7zr
            # py7zr 列目录用 list()；这里不展开内容，只拿文件名与大小。
            with py7zr.SevenZipFile(path, "r") as z:
                for info in z.list():
                    name = os.path.basename(str(info.filename or "").replace("\\", "/"))
                    if name and os.path.splitext(name)[1].lower() in DOC_EXTENSIONS:
                        out.append((info.filename, int(getattr(info, "uncompressed", 0) or 0)))
        elif any(low.endswith(e) for e in (".tar", ".tar.gz", ".tgz", ".tar.bz2")):
            import tarfile
            with tarfile.open(path, "r:*") as tf:
                for m in tf.getmembers():
                    if not m.isfile():
                        continue
                    name = os.path.basename(m.name.replace("\\", "/"))
                    if name and os.path.splitext(name)[1].lower() in DOC_EXTENSIONS:
                        out.append((m.name, int(m.size or 0)))
    except Exception as exc:  # noqa: BLE001
        logger.warning("文档成员扫描失败（跳过文档提取）: %s", exc)
        return []
    return out


def _doc_read_member(archive_path: str, member: str, size: int) -> bytes:
    """Extract one member's bytes to a temp file, enforcing the size guard."""
    import tempfile
    from config import UPLOAD_DIR
    low = str(archive_path).lower()
    if size > DOC_MAX_BYTES:
        raise ValueError(f"文件 {size} 字节超过单文档上限 {DOC_MAX_BYTES // (1024 * 1024)}MB")
    tmp_dir = Path(UPLOAD_DIR) / "doc_extract"
    tmp_dir.mkdir(parents=True, exist_ok=True)
    ext = os.path.splitext(member)[1].lower() or ".bin"
    fd, tmp_path = tempfile.mkstemp(suffix=ext, dir=str(tmp_dir))
    os.close(fd)
    try:
        if low.endswith(".zip"):
            import zipfile
            with zipfile.ZipFile(archive_path, "r") as zf:
                with zf.open(member) as src, open(tmp_path, "wb") as dst:
                    written = 0
                    while True:
                        block = src.read(1024 * 1024)
                        if not block:
                            break
                        written += len(block)
                        if written > DOC_MAX_BYTES:
                            raise ValueError(f"实际字节超过单文档上限 {DOC_MAX_BYTES // (1024 * 1024)}MB")
                        dst.write(block)
        elif any(low.endswith(e) for e in (".tar", ".tar.gz", ".tgz", ".tar.bz2")):
            import tarfile
            with tarfile.open(archive_path, "r:*") as tf:
                src = tf.extractfile(member)
                if src is None:
                    raise ValueError("成员不可读")
                written = 0
                with open(tmp_path, "wb") as dst:
                    while True:
                        block = src.read(1024 * 1024)
                        if not block:
                            break
                        written += len(block)
                        if written > DOC_MAX_BYTES:
                            raise ValueError(f"实际字节超过单文档上限 {DOC_MAX_BYTES // (1024 * 1024)}MB")
                        dst.write(block)
        elif low.endswith(".7z"):
            import py7zr
            with py7zr.SevenZipFile(archive_path, "r") as z:
                # read(targets=...) 只解压指定成员
                blob = z.read(targets=[member]).get(member)
                if blob is None:
                    raise ValueError("成员不可读")
                if len(blob) > DOC_MAX_BYTES:
                    raise ValueError(f"实际字节超过单文档上限 {DOC_MAX_BYTES // (1024 * 1024)}MB")
                with open(tmp_path, "wb") as dst:
                    dst.write(blob)
        else:
            # 非压缩包：source_path 本身就是文档（单文件直传 .docx/.pdf）
            if size <= 0:
                size = os.path.getsize(archive_path)
            if size > DOC_MAX_BYTES:
                raise ValueError(f"文件超过单文档上限 {DOC_MAX_BYTES // (1024 * 1024)}MB")
            shutil.copy2(archive_path, tmp_path)
        return tmp_path
    except Exception:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise


def _ingest_documents(task_id: str, source_path: str, should_stop=None) -> dict:
    """Extract docx/pdf/pptx/xlsx from the package into 文档笔录 records.

    增强通道，永不抛异常：markitdown 缺失、成员扫描失败、单文档超时/坏件
    全部降级为 warnings + failures 计数，主解析入库不受任何影响。

    ``should_stop`` 是可选回调，每份文档开始前与落库前各问一次；返回 True
    即中止。后台化之后这条通道会比检材本身活得更久，用户中途删掉检材时
    必须能停下来——否则 ``RecordStore`` 会为他重建一个只有文档的空库。
    """
    stats = {"files": 0, "records": 0, "failed": 0, "skipped": 0, "warnings": []}
    if os.getenv("BCP_DOC_EXTRACT", "1") == "0":
        return stats
    converter = _doc_markitdown_converter()
    if converter is None:
        return stats

    from engine.storage import RecordStore

    def _one(member: str, size: int) -> int:
        """Convert one member and ingest its chunks; return record count."""
        tmp_path = _doc_read_member(source_path, member, size)
        try:
            text = _doc_extract_one(converter, tmp_path)
        finally:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
        chunks = _doc_chunk(text)
        if not chunks:
            return 0
        # 转换是最慢的一段，落库前再确认一次检材还在：窗口很小但代价是
        # 一个幽灵库，值得多问一句。
        if should_stop is not None and should_stop():
            return 0
        base_name = os.path.basename(member.replace("\\", "/"))
        stem = os.path.splitext(base_name)[0]
        rows = []
        for i, chunk in enumerate(chunks, 1):
            doc_id = f"{DOC_MODULE_CODE}-{stem}-{i:04d}"[:128]
            rows.append({
                "id": doc_id,
                "module_code": DOC_MODULE_CODE,
                "file_seq": 0,
                "col_values": {
                    "H990002": base_name,      # 文档名
                    "H990003": f"第{i}/{len(chunks)}块",  # 块序
                    "H990004": member,          # 包内路径（溯源）
                    "H990005": chunk,           # 正文（Markdown）
                },
                "search_text": chunk,
                "occur_ts": "",
                "occur_local": "",
                "time_col": "",
                "deleted": 0,
            })
        with RecordStore(task_id) as store:
            pass  # 确保库已初始化（表结构），实际落库走模块级通道
        from engine.storage import ingest_document_rows
        ingest_document_rows(task_id, rows, archive_key=os.path.basename(str(source_path)))
        return len(rows)

    members = _doc_iter_members(source_path)
    # 单文件直传文档（source_path 本身就是 .docx/.pdf 等）：members 为空时补一条
    if not members and str(source_path).lower().endswith(tuple(DOC_EXTENSIONS)):
        try:
            members = [(source_path, os.path.getsize(source_path))]
        except OSError:
            members = []
    if len(members) > DOC_MAX_FILES:
        stats["skipped"] = len(members) - DOC_MAX_FILES
        stats["warnings"].append(f"文档数超每包上限，仅处理前 {DOC_MAX_FILES} 个")
        members = members[:DOC_MAX_FILES]

    for member, size in members:
        if should_stop is not None and should_stop():
            stats["aborted"] = stats.get("aborted", 0) + 1
            stats["warnings"].append("检材已删除，文档提取中止")
            break
        try:
            # 独立线程跑转换，超时不拖死导入。
            # 不用 with：`with` 退出会 shutdown(wait=True)，把已经超时的转换
            # 又阻塞等到真正结束，超时形同虚设（旧实现的实际行为）。这里显式
            # shutdown(wait=False)，超时就放手；代价是卡死的转换线程会留到进程
            # 退出（线程池线程非 daemon），比让主流程陪着一起死划算。
            import concurrent.futures
            pool = concurrent.futures.ThreadPoolExecutor(max_workers=1)
            try:
                future = pool.submit(_one, member, size)
                stats["records"] += int(future.result(timeout=DOC_TIMEOUT_S))
            finally:
                pool.shutdown(wait=False)
            stats["files"] += 1
        except concurrent.futures.TimeoutError:
            stats["failed"] += 1
            stats["warnings"].append(f"转换超时（>{DOC_TIMEOUT_S:.0f}s）：{os.path.basename(member)}")
        except Exception as exc:  # noqa: BLE001
            stats["failed"] += 1
            stats["warnings"].append(f"{os.path.basename(member)}: {str(exc)[:120]}")
    if stats["files"]:
        logger.info("task %s: 文档提取 %d 文件 %d 记录 %d 失败 %d 跳过",
                    task_id, stats["files"], stats["records"], stats["failed"], stats["skipped"])
    return stats


# ============================================================
# 文档提取后台控制面（P0-1：把 30 分钟的结构性超时从主链上摘下来）
# ============================================================
# 为什么必须后台化：每包上限 30 份文档 × 单份 60 秒超时 = 1800 秒，与 prepare
# 的 deadline（DEFAULT_PREPARE_TIMEOUT_MS = 1_800_000）完全相等。这不是巧合
# 而是结构性相撞——包里只要有几份转换慢的 PDF/PPT，主链就必然卡到 deadline，
# 整包被判 `engine_protocol_error`，上百 MB 已经解析好的记录一起作废。文档笔录
# 落在增强模块 990001，不该有权力决定主解析的成败。
#
# 形态与 ASR / 图像描述一致（_ASR_JOBS / _DESC_JOBS）：登记 → 后台线程 → 快照。
# 唯一的差别是状态要跨过「prepare 已返回」这一刻，所以同时持久化进
# bridge_meta.documents，界面与重启后的进程都能回答「提取完了没」。
_DOC_JOBS: dict[str, dict] = {}
_DOC_LOCK = threading.Lock()
# 全进程共用的并发闸（默认 1）：markitdown 转换是 CPU 密集，多个用户同时
# 导入时若每个包都开一条提取线程，N 个包的转换会一起抢 GIL，把正在解析的
# 主链拖慢——这比「文档晚几分钟进来」严重得多。默认串行，靠
# BCP_DOC_CONCURRENCY 显式调大。等待期状态仍是 queued，界面不会误判卡死。
def _doc_concurrency() -> int:
    try:
        return max(1, min(8, int(os.getenv("BCP_DOC_CONCURRENCY", "1"))))
    except (TypeError, ValueError):
        return 1


_DOC_SEM = threading.Semaphore(_doc_concurrency())


def _doc_state_for(task_id: str, meta: dict) -> dict:
    """Compact document-extraction state for the task list.

    Deliberately narrower than :func:`_doc_snapshot`: the task list is painted
    on every navigation and carries every package, so the per-file `warnings`
    array stays in meta where the diagnostics page reads it.
    """
    with _DOC_LOCK:
        live = _DOC_JOBS.get(task_id)
    if live is not None:
        base = live
    else:
        stored = meta.get("documents")
        base = dict(stored) if isinstance(stored, dict) else {}
        # 内存里没有、meta 却说在跑 = 上个进程死在半路（同 _doc_snapshot）。
        if base.get("state") in ("queued", "running"):
            base.update(state="interrupted", pending=True)
    return {
        "state": str(base.get("state") or "none"),
        "pending": bool(base.get("pending")),
        "files": int(base.get("files") or 0),
        "records": int(base.get("records") or 0),
    }


def _doc_enabled() -> tuple[bool, str]:
    """Whether this deployment can extract documents at all (env + dependency)."""
    if os.getenv("BCP_DOC_EXTRACT", "1") == "0":
        return False, "BCP_DOC_EXTRACT=0"
    try:
        import importlib.util
        if importlib.util.find_spec("markitdown") is None:
            return False, "markitdown 未安装"
    except Exception as exc:  # noqa: BLE001 - 探测失败按不可用处理
        return False, f"markitdown 探测失败：{str(exc)[:120]}"
    return True, ""


def _doc_persist(task_id: str, patch: dict) -> dict:
    """Merge one status patch into the in-memory job and bridge_meta."""
    # 检材已被删除时 _write_bridge_meta 会用 sqlite3.connect 造出一个 0 字节
    # 的 task_<id>.db —— 正是我们要避免的幽灵库。没有库就没有地方该记状态，
    # 顺手把登记表清掉，别让一个已消失的检材永远占着内存。
    exists = _task_db_path(task_id).exists()
    with _DOC_LOCK:
        if not exists and task_id not in _DOC_JOBS:
            return dict(patch)
        job = _DOC_JOBS.setdefault(task_id, {})
        job.update(patch)
        job["updated_at"] = _now()
        snapshot = dict(job)
        if not exists:
            _DOC_JOBS.pop(task_id, None)
    if exists:
        meta = _read_bridge_meta(task_id)
        meta["documents"] = snapshot
        _write_bridge_meta(task_id, meta)
    return snapshot


def _doc_snapshot(task_id: str) -> dict:
    """Current document-extraction status: live job, else the persisted one."""
    with _DOC_LOCK:
        live = _DOC_JOBS.get(task_id)
        snapshot = dict(live) if live is not None else None
    if snapshot is not None:
        return snapshot
    meta = _read_bridge_meta(task_id)
    stored = meta.get("documents")
    snapshot = dict(stored) if isinstance(stored, dict) else {}
    # 本进程内存里没有它、meta 却自称在跑：上个进程死在半路。如实标成
    # interrupted，别让界面永远转圈，也别谎称 done。
    if snapshot.get("state") in ("queued", "running"):
        snapshot.update(state="interrupted", pending=True,
                        reason="服务重启，文档提取未完成，可重新提取")
    return snapshot


def _doc_register(task_id: str) -> dict:
    """Reserve the extraction slot for one task; returns the initial status."""
    ok, why = _doc_enabled()
    with _DOC_LOCK:
        existing = _DOC_JOBS.get(task_id)
        if existing is not None and (existing.get("pending") or existing.get("state") == "off"):
            return dict(existing)
        if not ok:
            job = {"state": "off", "pending": False, "reason": why,
                   "files": 0, "records": 0, "failed": 0, "skipped": 0, "warnings": [],
                   "started_at": _now(), "updated_at": _now()}
        else:
            job = {"state": "queued", "pending": True,
                   "files": 0, "records": 0, "failed": 0, "skipped": 0, "warnings": [],
                   "started_at": _now(), "updated_at": _now()}
        _DOC_JOBS[task_id] = job
        return dict(job)


def _doc_launch(task_id: str, source_path: str) -> None:
    """Start the background thread for a slot reserved by _doc_register."""
    with _DOC_LOCK:
        job = _DOC_JOBS.get(task_id) or {}
        if not job.get("pending"):
            return
    threading.Thread(target=_doc_worker, args=(task_id, source_path),
                     name=f"doc-{task_id}", daemon=True).start()


def _doc_worker(task_id: str, source_path: str) -> None:
    """Extract documents off the import path; never raises, always records why."""
    _doc_persist(task_id, {"state": "queued", "pending": True})
    # 等并发闸（默认 1）。等待期不烧 CPU，状态也照实说是 queued。
    with _DOC_SEM:
        started = time.monotonic()
        _doc_persist(task_id, {"state": "running", "started_at": _now(), "pending": True})

        def _stopped() -> bool:
            return not _task_db_path(task_id).exists()

        try:
            stats = _ingest_documents(task_id, source_path, should_stop=_stopped)
            state = "aborted" if stats.get("aborted") else "done"
        except Exception as exc:  # noqa: BLE001 - 增强通道永不外抛
            logger.warning("task %s: 文档提取后台任务失败：%s", task_id, exc)
            stats = {"files": 0, "records": 0, "failed": 0, "skipped": 0,
                     "warnings": [f"后台提取失败：{str(exc)[:200]}"]}
            state = "failed"
        payload = {**stats, "state": state, "pending": False, "finished_at": _now(),
                   "elapsed_ms": int((time.monotonic() - started) * 1000)}
        _doc_persist(task_id, payload)
        logger.info("task %s: 文档提取后台结束 state=%s records=%s elapsed_ms=%d",
                    task_id, state, payload.get("records"), payload["elapsed_ms"])


def _op_doc_extract(req: dict) -> dict:
    """Query or restart the background document extraction of one task."""
    task_id = str(req.get("taskId") or "").strip()
    action = str(req.get("action") or "status").strip().lower()
    if not task_id:
        raise _Err("invalid_request", "taskId is required")
    if not _task_db_path(task_id).exists():
        raise _Err("task_not_found", f"task {task_id} has no parsed data")
    if action == "status":
        return {"task_id": task_id, "documents": _doc_snapshot(task_id)}
    if action != "start":
        raise _Err("invalid_request", "action must be status or start")
    with _DOC_LOCK:
        live = _DOC_JOBS.get(task_id) or {}
        if live.get("pending"):
            return {"task_id": task_id, "started": False,
                    "documents": dict(live)}
    meta = _read_bridge_meta(task_id)
    source_path = str(meta.get("source_path") or "")
    if not source_path or not os.path.exists(source_path):
        raise _Err("invalid_request", "检材原包已不在原路径，无法重新提取文档")
    _doc_register(task_id)
    _doc_launch(task_id, source_path)
    return {"task_id": task_id, "started": True, "documents": _doc_snapshot(task_id)}


def _media_materialize(task_id: str, rel: str) -> dict:
    """Extract one lazily-indexed media file (video) on demand.

    Only says whether the bytes are on disk now; the HTTP layer keeps resolving
    and validating the path itself, so a crafted rel can never widen what the
    route is allowed to read.
    """
    from engine import media_store
    db_path = _task_db_path(task_id)
    if not db_path.exists():
        raise _Err("task_not_found", f"task {task_id} has no parsed data")
    conn = sqlite3.connect(str(db_path))
    try:
        path = media_store.materialize(conn, task_id, str(rel or ""))
    finally:
        conn.close()
    return {"found": bool(path)}


# ── 语音转写（本地离线 ASR）────────────────────────────────────────────────
#
# 一批语音动辄上千条、跑几分钟到几十分钟，同步 op 会撞上请求超时，所以按
# 「后台线程 + 状态快照」的方式暴露：start 立刻返回，页面轮询 status 画进度。
# 转写结果落在 task 库，进程重启不丢；正在跑的进度只在内存，重启后重来即可
# （已完成的会被跳过，不会重复算）。
_ASR_JOBS: dict = {}
# RLock 而不是 Lock：_media_transcribe 在持有本锁的 running 分支里会调
# _asr_snapshot，后者自己也要抢这把锁。普通 Lock 不可重入，等于自己等自己
# ——线程永远卡在持锁态，随后所有转写请求排队 30 秒被宿主超时砍成 502，
# 转写线程的进度回调也抢不到锁整个冻住（py-spy 实锤过这条链）。
_ASR_LOCK = threading.RLock()


def _asr_counts(task_id: str) -> dict:
    """语音总数 / 已转写数，用于界面显示「386/1756」。"""
    from engine import media_asr
    out = {"voice_total": 0, "voice_done": 0, "voice_with_text": 0}
    db_path = _task_db_path(task_id)
    if not db_path.exists():
        return out
    try:
        conn = sqlite3.connect(str(db_path), timeout=10)
        try:
            media_asr.ensure_schema(conn)
            exts = ",".join("?" * len(media_asr.AUDIO_EXTS))
            out["voice_total"] = int(conn.execute(
                f"SELECT COUNT(*) FROM media_files WHERE lazy=0 AND lower(ext) IN ({exts})",
                [e.lower() for e in media_asr.AUDIO_EXTS]).fetchone()[0])
            out["voice_done"] = int(conn.execute(
                "SELECT COUNT(*) FROM media_texts WHERE status IN ('ok','empty','unsupported')"
            ).fetchone()[0])
            out["voice_with_text"] = int(conn.execute(
                "SELECT COUNT(*) FROM media_texts WHERE status='ok' AND length(text) > 0"
            ).fetchone()[0])
        finally:
            conn.close()
    except Exception as exc:  # noqa: BLE001
        logger.debug("asr counts failed for %s: %s", task_id, exc)
    return out


def _asr_snapshot(task_id: str) -> dict:
    from engine import media_asr
    ok, why = media_asr.available()
    with _ASR_LOCK:
        job = dict(_ASR_JOBS.get(task_id) or {})
    snapshot = {
        "available": ok,
        "reason": why,
        "running": bool(job.get("running")),
        "phase": job.get("phase") or ("done" if job.get("finished_at") else "idle"),
        "total": int(job.get("total") or 0),
        "done": int(job.get("done") or 0),
        "ok": int(job.get("ok") or 0),
        "empty": int(job.get("empty") or 0),
        "unsupported": int(job.get("unsupported") or 0),
        "error": int(job.get("error") or 0),
        "percent": int(job.get("percent") or 0),
        "detail": job.get("detail") or "",
        "elapsed_ms": int(job.get("elapsed_ms") or 0),
        "pending": max(0, int(job.get("total") or 0) - int(job.get("done") or 0)),
        "updated_at": job.get("updated_at") or "",
    }
    snapshot.update(_asr_counts(task_id))
    return snapshot


def _asr_patch(task_id: str, patch: dict) -> None:
    with _ASR_LOCK:
        job = _ASR_JOBS.setdefault(task_id, {})
        job.update(patch)
        job["updated_at"] = _now()
        total = int(job.get("total") or 0)
        done = int(job.get("done") or 0)
        job["percent"] = int(done * 100 / total) if total > 0 else 0


def _asr_worker(task_id: str, limit: int) -> None:
    """后台转写线程：自己吞掉所有异常，绝不把进程带走。"""
    from engine import media_asr
    try:
        db_path = _task_db_path(task_id)
        conn = sqlite3.connect(str(db_path), timeout=30)
        try:
            def _progress(stat: dict) -> None:
                _asr_patch(task_id, {
                    "total": stat.get("total") or 0,
                    "done": stat.get("done") or 0,
                    "ok": stat.get("ok") or 0,
                    "empty": stat.get("empty") or 0,
                    "unsupported": stat.get("unsupported") or 0,
                    "error": stat.get("error") or 0,
                })

            def _stop() -> bool:
                with _ASR_LOCK:
                    return bool((_ASR_JOBS.get(task_id) or {}).get("cancel"))

            stat = media_asr.transcribe_task(
                conn, task_id, limit=int(limit or 0),
                progress=_progress, should_stop=_stop)
            _asr_patch(task_id, {
                "running": False,
                "phase": "done",
                "total": stat.get("total") or 0,
                "done": stat.get("done") or 0,
                "ok": stat.get("ok") or 0,
                "empty": stat.get("empty") or 0,
                "unsupported": stat.get("unsupported") or 0,
                "error": stat.get("error") or 0,
                "elapsed_ms": stat.get("elapsed_ms") or 0,
                "detail": stat.get("detail") or "",
                "finished_at": _now(),
            })
        finally:
            conn.close()
    except BaseException as exc:  # noqa: BLE001 - 线程里任何异常都不能外泄
        logger.warning("asr worker failed for %s: %s", task_id, exc)
        try:
            _asr_patch(task_id, {
                "running": False, "phase": "error",
                "detail": f"转写中断：{exc}"[:200], "finished_at": _now(),
            })
        except Exception:  # noqa: BLE001
            pass


def _media_transcribe(task_id: str, action: str, limit: int) -> dict:
    """控制/查询语音转写。``action``: ``start`` | ``cancel`` | ``status``。"""
    from engine import media_asr
    if not _task_db_path(task_id).exists():
        raise _Err("task_not_found", f"task {task_id} has no parsed data")
    if action == "start":
        ok, why = media_asr.available()
        if not ok:
            return {"started": False, **_asr_snapshot(task_id), "reason": why}
        with _ASR_LOCK:
            job = _ASR_JOBS.get(task_id) or {}
            if job.get("running"):
                return {"started": False, **_asr_snapshot(task_id)}
            job = {"running": True, "phase": "scanning", "total": 0, "done": 0,
                   "ok": 0, "empty": 0, "unsupported": 0, "error": 0,
                   "percent": 0, "detail": "", "cancel": False,
                   "started_at": _now(), "updated_at": _now()}
            _ASR_JOBS[task_id] = job
        threading.Thread(
            target=_asr_worker, args=(task_id, limit), name=f"asr-{task_id}", daemon=True
        ).start()
        return {"started": True, **_asr_snapshot(task_id)}
    if action == "cancel":
        with _ASR_LOCK:
            if task_id in _ASR_JOBS:
                _ASR_JOBS[task_id]["cancel"] = True
        return {"cancelled": True, **_asr_snapshot(task_id)}
    return _asr_snapshot(task_id)


# 图像/视频描述任务：与语音转写同构的一套「后台线程 + 快照轮询」控制面。
# 为什么必须后台化：一批一万张图片按 6 路并发也要近一小时，同步 HTTP 请求
# 早就超时了（旧实现 180 秒必断，界面停在「识别中」什么也拿不到）。
_DESC_JOBS: dict[str, dict] = {}
# 同 _ASR_LOCK 的理由：_desc_ctl 的 running/pause 分支在锁内调 _desc_snapshot
# （它自己也抢这把锁），普通 Lock 会在「任务已跑时再来一次 start」的瞬间死锁。
_DESC_LOCK = threading.RLock()


def _desc_patch(task_id: str, patch: dict, owner: str = "") -> None:
    """把 patch 合入任务快照。

    ``owner``（2026-12-14 竞态闸）：worker 线程启动时记下自己那一批的 kind。
    cancel 受理会立刻翻 running=False 放行新批次；如果旧 worker 的收尾
    patch 在「新批次已 start」之后才到，不带 owner 地盲写会把新批次的
    running/statistics 全部覆盖（新批刚起步就被打成 done 的假象）。带
    owner 后：job 的 kind 已不是自己这批 → 丢弃 patch，新批次不受污染。
    """
    with _DESC_LOCK:
        job = _DESC_JOBS.setdefault(task_id, {})
        if owner and job.get("kind") and str(job.get("kind")) != owner:
            return
        job.update(patch)
        job["updated_at"] = _now()
        total = int(job.get("total") or 0)
        done = int(job.get("done") or 0)
        job["percent"] = int(done * 100 / total) if total > 0 else 0


def _desc_snapshot(task_id: str) -> dict:
    """任务快照。``paused`` 与 ``running`` 互斥：暂停时 running 仍为 True（线程
    还活着，只是停在原地），界面靠 paused 决定按钮显示「暂停」还是「继续」。"""
    from engine import media_vision
    ok, why = media_vision.available()
    with _DESC_LOCK:
        job = dict(_DESC_JOBS.get(task_id) or {})
    total = int(job.get("total") or 0)
    done = int(job.get("done") or 0)
    return {
        "available": ok,
        "reason": why,
        "kind": job.get("kind") or "image",
        "running": bool(job.get("running")),
        "paused": bool(job.get("pause")),
        "phase": job.get("phase") or ("done" if job.get("finished_at") else "idle"),
        "total": total,
        "done": done,
        "ok": int(job.get("ok") or 0),
        "empty": int(job.get("empty") or 0),
        "unsupported": int(job.get("unsupported") or 0),
        "error": int(job.get("error") or 0),
        # 去重复用条数 / 体积地板跳过条数（新引擎才有，旧引擎缺省为 0）
        "dedup": int(job.get("dedup") or 0),
        "tiny": int(job.get("tiny") or 0),
        "percent": int(job.get("percent") or 0),
        "pending": max(0, total - done),
        "detail": job.get("detail") or "",
        "elapsed_ms": int(job.get("elapsed_ms") or 0),
        "workers": int(job.get("workers") or 0),
        "updated_at": job.get("updated_at") or "",
    }


def _desc_worker(task_id: str, kind: str, limit: int) -> None:
    """后台描述线程：自己吞掉所有异常，绝不把进程带走。"""
    from engine import media_deep, media_vision
    try:
        # 视觉链的首次加载（PIL/PyAV 的 DLL、模型句柄）不能并发触发：并行
        # import 实测从 0.17 秒涨到 44 秒，因为 LoadLibrary 不释放 GIL。
        # 批量线程在这里等预热，而不是让界面等——点「开始」应该立刻有反应。
        if kind != "video" and _WARM_STARTED.is_set() and not _WARM_DONE.is_set():
            _WARM_DONE.wait(_WARM_WAIT_S)
        conn = sqlite3.connect(str(_task_db_path(task_id)), timeout=30)
        try:
            def _progress(stat: dict) -> None:
                patch = {
                    "total": stat.get("total") or 0,
                    "done": stat.get("done") or 0,
                    "ok": stat.get("ok") or 0,
                    "empty": stat.get("empty") or 0,
                    "unsupported": stat.get("unsupported") or 0,
                    "error": stat.get("error") or 0,
                }
                # 队列统计出来后进入 running 态；此后每次进度也保持 running，
                # 免得暂停→续跑后 phase 停留在旧值。
                if patch["total"]:
                    patch["phase"] = "running"
                _desc_patch(task_id, patch, owner=kind)

            def _stop() -> bool:
                with _DESC_LOCK:
                    return bool((_DESC_JOBS.get(task_id) or {}).get("cancel"))

            def _paused() -> bool:
                with _DESC_LOCK:
                    return bool((_DESC_JOBS.get(task_id) or {}).get("pause"))

            if kind == "video":
                stat = media_deep.analyze_task_videos(
                    conn, task_id, int(limit or 0),
                    progress=_progress, should_stop=_stop, pause=_paused)
            else:
                stat = media_vision.describe_task(
                    conn, task_id, int(limit or 0),
                    progress=_progress, should_stop=_stop, pause=_paused)
            _desc_patch(task_id, {
                "running": False, "pause": False,
                # done = 跑完了；cancelled = 用户点了停止（剩余还在队列里，
                # 再点一次「开始」会从断点接着跑，已完成的不重复）。
                "phase": "cancelled" if str(stat.get("detail") or "") == "已取消" else "done",
                "total": stat.get("total") or 0,
                "done": stat.get("done") or 0,
                "ok": stat.get("ok") or 0,
                "empty": stat.get("empty") or 0,
                "unsupported": stat.get("unsupported") or 0,
                "error": stat.get("error") or 0,
                "elapsed_ms": stat.get("elapsed_ms") or 0,
                "detail": stat.get("detail") or "",
                "finished_at": _now(),
            }, owner=kind)
        finally:
            conn.close()
    except BaseException as exc:  # noqa: BLE001 - 线程里任何异常都不能外泄
        logger.warning("describe worker failed for %s: %s", task_id, exc)
        try:
            _desc_patch(task_id, {
                "running": False, "pause": False, "phase": "error",
                "detail": f"识别中断：{exc}"[:200], "finished_at": _now(),
            }, owner=kind)
        except Exception:  # noqa: BLE001
            pass


def _desc_ctl(task_id: str, action: str, kind: str = "image", limit: int = 0) -> dict:
    """控制/查询图像与视频描述任务。``action``: start | pause | resume | cancel | status。

    互斥规则（2026-12-14 放宽）：同一个检材同时只跑一类批（图片/视频），但
    **取消受理不再被另一类的存在挡住**——用户必须永远能停止正在跑的那一类
    （「视频停止后图片按钮用不了」的直接解法：先让停止真正可达）。
    start 仍互斥：另一类在跑（含暂停）时拒绝并给可操作提示。
    """
    from engine import media_asr, media_vision
    if not _task_db_path(task_id).exists():
        raise _Err("task_not_found", f"task {task_id} has no parsed data")
    kind = "video" if str(kind or "").strip().lower() == "video" else "image"
    if action == "start":
        # 视频批次不强依赖视觉模型（音轨转写本地能做）；图片批次必须有。
        ok, why = media_vision.available()
        if not ok and kind != "video":
            return {"started": False, "reason": why, **_desc_snapshot(task_id)}
        with _DESC_LOCK:
            job = _DESC_JOBS.get(task_id) or {}
            if job.get("running"):
                # 同一个队列还停着（用户暂停后关掉页面又回来点「开始」）：直接
                # 接着跑，而不是报「已经在跑」让他找不到继续的入口。
                if job.get("pause") and str(job.get("kind") or "image") == kind:
                    job["pause"] = False
                    job["updated_at"] = _now()
                    return {"started": True, "resumed": True, **_desc_snapshot(task_id)}
                other = str(job.get("kind") or "image")
                return {"started": False, "reason": (
                    f"「{'视频分析' if other == 'video' else '画面识别'}」还在跑（可能暂停中），"
                    f"点它的「停止」结束后再开始这一类"),
                        **_desc_snapshot(task_id)}
            _DESC_JOBS[task_id] = {
                "running": True, "pause": False, "phase": "scanning", "kind": kind,
                "total": 0, "done": 0, "ok": 0, "empty": 0, "unsupported": 0,
                "error": 0, "percent": 0, "detail": "", "cancel": False,
                "workers": int(getattr(media_vision, "_WORKERS_DEFAULT", 4)),
                "started_at": _now(), "updated_at": _now(),
            }
        threading.Thread(
            target=_desc_worker, args=(task_id, kind, limit),
            name=f"desc-{task_id}", daemon=True).start()
        return {"started": True, **_desc_snapshot(task_id)}
    if action in ("pause", "resume"):
        with _DESC_LOCK:
            job = _DESC_JOBS.get(task_id)
            if job:
                job["pause"] = action == "pause"
                job["updated_at"] = _now()
        return {"paused": action == "pause", **_desc_snapshot(task_id)}
    if action == "cancel":
        # 取消受理不受互斥限制：对「另一类在跑」的检材，用户点停止必须生效。
        # worker 在下一个检查点（分文件粒度）看到 cancel=True 就退出；单条
        # analyze_video 内部最长 60s 不可中断，这是硬边界，受理响应立即返回。
        with _DESC_LOCK:
            if task_id in _DESC_JOBS:
                _DESC_JOBS[task_id]["cancel"] = True
                _DESC_JOBS[task_id]["pause"] = False
                # 立即翻 running：让互斥闸在「单条收尾窗口」里就放行新批次，
                # 而不是让用户干等 worker 线程真正退出（可达 60s+）。
                # worker 收尾时的 _desc_patch 会覆盖非 running 字段（统计/
                # phase），running=False 与之一致，无竞态。
                _DESC_JOBS[task_id]["running"] = False
                _DESC_JOBS[task_id]["updated_at"] = _now()
        return {"cancelled": True, **_desc_snapshot(task_id)}
    return _desc_snapshot(task_id)


def _media_describe(task_id: str, local: str, limit: int, kinds: str = "") -> dict:
    """图片/视频 → 文字描述。

    ``local`` 给定时只处理这一条（气泡上的「识别画面 / 分析内容」按钮），同步
    返回（单条 1-5 秒，界面等得起）；留空则批量——批量一律转成后台任务，立即
    返回快照，由界面轮询 ``mediaDescribeState`` 拿进度。``kinds`` 为 ``video``
    时走视频深度分析（音轨转写 + 抽帧画面，不需要视觉模型也能出音轨文字），
    否则走图片画面描述（需要视觉模型）。
    """
    from engine import media_asr, media_deep, media_vision
    db_path = _task_db_path(task_id)
    if not db_path.exists():
        raise _Err("task_not_found", f"task {task_id} has no parsed data")
    ok, why = media_vision.available()
    videos_only = str(kinds or "").strip().lower() == "video"
    if not local:
        # 批量：不再同步跑。旧实现直接 to_thread 跑完整批，一万张图必然撞
        # 180 秒超时，而且中途无法暂停。
        res = _desc_ctl(task_id, "start", "video" if videos_only else "image",
                        int(limit or 0))
        res["kind"] = "video" if videos_only else "image"
        return res
    if not ok and not videos_only:
        return {"available": False, "reason": why, "total": 0, "done": 0,
                "ok": 0, "empty": 0, "error": 0}
    conn = sqlite3.connect(str(db_path), timeout=30)
    try:
        media_asr.ensure_schema(conn)
        row = conn.execute(
            "SELECT rel_key, ext FROM media_files WHERE local = ? LIMIT 1",
            (str(local),)).fetchone()
        if row is None:
            raise _Err("record_not_found", "没有这条媒体记录")
        rel_key, ext = str(row[0]), str(row[1] or "").lower()
        kind = "video" if ext in media_asr.VIDEO_EXTS else "image"
        # 视频走两层：抽帧描述 + 音轨转写（懒加载的由 media_deep 按需解压）。
        # 视觉不可用时视频仍会产出音轨文字，不会被整条跳过。
        info = media_deep.analyze_one(conn, task_id, rel_key, str(local), kind)
        conn.commit()
        return {
            "available": ok, "reason": why, "rel": rel_key, "kind": kind,
            "status": info.get("status") or "",
            "text": info.get("text") or "", "detail": info.get("detail") or "",
            # 视频分两层产出，界面按层展示比一整段更好读；图片这两个字段为空。
            "vision_text": info.get("vision_text") or "",
            "audio_text": info.get("audio_text") or "",
        }
    finally:
        conn.close()


# ── 聊天摘要（浏览页「AI 摘要」按钮）─────────────────────────────────────
# 一次调用 = 一段会话的全文转录进 LLM。摘要模板六段：关系/资金/可疑点/
# 关键人物与联系方式/聊天内容总结/建议。结果缓存进 task 库 kv_meta，key 里
# 带消息总数——消息没变就秒回缓存，变了（新转写/新描述落库）自动失效。
#
# ── 大会话为什么必须分块（A，2026-12）──────────────────────────────────
# 实测一份 10,030 条消息的会话，`chat_transcript` 只花 0.13–0.35 秒（24k
# 字符预算，头 70%/尾 30%，给出 16,906 字符 / 430 行），时间**全在 LLM**：
# 单次 16.9k 字符 + max_output=1600 的调用耗时 56.2 秒，而且日志显示它是
# 「推理模型把 1600 的输出预算耗在思维链上（reasoning 4182 字符、正文 0），
# 上调到 8192 再重放一次」——等于一次调用跑了两趟。再叠加 chat() 的
# max_retries=2，最坏就是 3×56=168 秒，正好撞上宿主的 180 秒协议超时，
# 前端只看到 502 `BCP engine did not answer chatSummary in time`。
# 所以：把转录切小、小预算、并行跑、最后合并一次；并且**自己**卡 150 秒
# 的软期限，一旦逼近就立刻降级成「头尾取样单调用」，绝不等宿主掐线。
SUMMARY_CACHE_VERSION = "v3"          # 缓存前缀即策略版本，改算法必须改它
# 块大小/块数由**网关限流**决定，不是由字符数决定。实测这个账号的端点
# （open.bigmodel.cn/api/coding/paas/v4）在 ~1 分钟窗口里发到第 4 个请求就
# 429 code=1302「请控制请求频率」，而 llm_client 内部的 429 退避会把一次调用
# 拖到 60 秒以上，正好把摘要预算吃光。也就是说：
#   块数 + 1（合并） 必须 ≤ 3  →  最多 2 块。
# 另外单次调用耗时对输入长度几乎不敏感（5.6k 字符 54.9 秒 vs 16.9k 字符
# 56.2 秒，时间被思维链固定开销吃掉），所以块开大一点是纯赚：12k 一块，
# chat_transcript 的 24k 字符预算整段装进 2 块，不必块内截断。
SUMMARY_CHUNK_CHARS = 12_000          # 单块转录上限（字符）
SUMMARY_MAX_CHUNKS = 2                # 最多切几块（顺序跑，块数+1 ≤ 网关限流）
# 分块/合并的输出预算为什么是 8192 而不是「小的 600」——实测（GLM-5.3-Flash）：
#   6,000 字符的块 · max_tokens=600  → 119.1 秒（600 全烧在思维链上，
#       日志「预算耗尽于思维链…提高到 8192 重放一次」= 同一块跑了 2 次 HTTP）
#   6,000 字符的块 · max_tokens=8192 →  54.9 秒（一次通过，正文 269 字符）
# 也就是说这个模型每次调用都有 1.5–3 千字符的思维链固定开销，**输出预算给
# 太小反而更慢**。所谓「小预算」的本意是别让模型写长篇，8192 在实际行为上
# 达到了这个目的（正文仍是 250–400 字符），同时省掉一次重放。
SUMMARY_CHUNK_OUTPUT = 8_192          # 分块摘要的输出上限（token）
SUMMARY_MERGE_OUTPUT = 8_192          # 合并摘要的输出上限（token）
SUMMARY_DEADLINE_S = 150.0            # 软期限：到这里必须已经在降级或已完成
SUMMARY_HARD_S = 170.0                # 硬上限：降级调用也不许越过这里
SUMMARY_MIN_CALL_S = 20.0             # 剩余时间低于此值不再发新调用
SUMMARY_CHUNK_CALL_S = 45.0           # 单块调用的时限（超过就认为这一块废了）
SUMMARY_MERGE_RESERVE_S = 20.0        # 给合并调用预留的时间
SUMMARY_DEGRADE_S = 75.0              # 降级（头尾取样单调用）最多等多久
SUMMARY_SINGLE_TRY_S = 75.0           # 长转录先试「一次通读」的时限（读不完再分块）

_SUMMARY_SYSTEM = (
    "你是一名公安电子数据取证分析助手。根据给出的聊天记录转录，写一份给调查员的会话摘要。"
    "严格按以下六段输出，每段的「段名：」必须独立一行开头，段内 1-3 句话：\n"
    "关系：双方是什么关系，依据（称呼、话题）。\n"
    "资金：转账/红包/收款码往来，给具体日期和金额；没有就写「未发现」。\n"
    "可疑点：涉诈/涉赌/涉黄/毒品/枪支等话术或异常行为；没有就写「未发现」。\n"
    "关键人物与联系方式：提到的第三方昵称、QQ/微信号、手机号、收款账户等，逐项列出原文；没有就写「未发现」。\n"
    "聊天内容总结：按时间线概述这段会话聊了什么事。\n"
    "建议：研判建议（值得人工细看的时间段或话题）。\n"
    "转录格式说明：每行是「[时间] 说话人: 正文」；「[语音·识别]/[图片·识别]」"
    "后面的文字就是该消息的实际内容（转写/画面文字），算文本消息；"
    "「[xx·未识别]」只表示该媒体未能解析，不要据此断定会话没有文字内容。\n"
    "硬性规则：引用具体日期、金额、账号原文；内容不够就写「未发现」，绝不编造；"
    "总长度不超过 400 字；只输出六段正文，不要开场白和结尾语。"
)

# 分块（map）阶段用的模板：只做「把这一段里的硬事实抠出来」，不做六段结构。
# 刻意要求「照抄」并且**禁止分析**——实测（GLM-5.3-Flash）同一块 5.6k 字符：
#   带「按关系/资金/可疑话术归类 + 提炼」的分析型提示词 → 32～120 秒，最坏一次
#      思维链写了 16,149 字符、把 8192 的输出预算撑爆后又重放；
#   只让「照抄事实」→ 19～34 秒，三次都没有重放、没有撑爆。
# 分析留给合并那一步（它输入只有几百字符，实测 8.9 秒），分块阶段越笨越快。
_SUMMARY_CHUNK_SYSTEM = (
    "你是公安电子数据取证助手。下面是长聊天记录转录中的一段。只做一件事："
    "把这一段里能直接照抄的事实逐条列出来——时间、金额、账号/手机号/微信号、"
    "原话里的可疑词句、谁让谁做什么。每条一行、以「- 」开头，一行一条，"
    "最多 12 条，总长不超过 300 字。不要分析、不要推断、不要写结论、不要分段标题。\n"
    "转录格式：「[时间] 说话人: 正文」；「[语音·识别]/[图片·识别]」后面就是该消息的"
    "实际内容，照抄即可；「[xx·未识别]」只是没解析，不写进要点。"
)


def _head_tail_text(text: str, budget: int) -> str:
    """把超预算的文本压成「头 70% + 省略标记 + 尾 30%」。

    与 ``chat_transcript`` 的取样比例一致：会话开头交代关系、结尾交代最新
    进展，中段最可丢。省略标记必须在，否则模型会把拼接处当成连续对话。
    """
    body = str(text or "")
    if budget <= 0:
        return ""
    if len(body) <= budget:
        return body
    keep_head = int(budget * 0.7)
    keep_tail = max(0, budget - keep_head - len("\n……（中段省略）……\n"))
    tail = body[-keep_tail:] if keep_tail > 0 else ""
    return body[:keep_head] + "\n……（中段省略）……\n" + tail


def _summary_chunks(text: str) -> tuple:
    """按行把转录切成 ≤ ``SUMMARY_MAX_CHUNKS`` 块，每块 ≤ ``SUMMARY_CHUNK_CHARS``。

    返回 ``(chunks, dropped)``：``chunks`` 为空表示不需要分块（单次调用即可）；
    ``dropped=True`` 表示有块的内容被头尾取样压缩过（摘要因此不覆盖全文）。

    为什么按行而不是按字符切：转录的每一行是「[时间] 说话人: 正文」，从行
    中间切开会把一句话劈成两半，模型会各读半句、给出互相矛盾的结论。切完
    再把块内行数均分，保证块与块之间时间上连续、不重叠、不漏行。
    """
    lines = [line for line in str(text or "").splitlines() if line.strip()]
    if not lines:
        return [], False
    body = "\n".join(lines)
    if len(body) <= SUMMARY_CHUNK_CHARS:
        return [], False
    count = min(SUMMARY_MAX_CHUNKS, max(2, -(-len(body) // SUMMARY_CHUNK_CHARS)))
    per = -(-len(lines) // count)          # 向上取整，最后一块可能少几行
    chunks: list[str] = []
    dropped = False
    for index in range(count):
        segment = lines[index * per:(index + 1) * per]
        if not segment:
            continue
        chunk = "\n".join(segment)
        if len(chunk) > SUMMARY_CHUNK_CHARS:
            chunk = _head_tail_text(chunk, SUMMARY_CHUNK_CHARS)
            dropped = True
        chunks.append(chunk)
    return chunks, dropped


async def _summary_chunk_call(llm_client, header: str, index: int, count: int,
                              chunk: str, timeout: float) -> Optional[str]:
    """跑一块（map）。失败/超时返回 None，由调用方决定降级。"""
    user = (header + f"\n本段是第 {index}/{count} 段转录，只总结这一段。\n"
            + "━━━ 转录片段 ━━━\n" + chunk)
    try:
        out = await asyncio.wait_for(
            llm_client.chat(
                [{"role": "system", "content": _SUMMARY_CHUNK_SYSTEM},
                 {"role": "user", "content": user}],
                max_retries=1, max_output=SUMMARY_CHUNK_OUTPUT),
            timeout=max(1.0, timeout))
    except asyncio.TimeoutError:
        logger.warning("会话摘要分块超时 第%d/%d块 %.0fs", index, count, timeout)
        return None
    except Exception as exc:  # noqa: BLE001 - 单块失败只触发降级，不上抛
        logger.warning("会话摘要分块失败 第%d/%d块: %s", index, count, exc)
        return None
    text = str(out or "").strip()
    return text or None


async def _summary_merge_call(llm_client, header: str, parts: list, total: int,
                             timeout: float) -> Optional[str]:
    """合并（reduce）：把各段要点合成六段摘要。失败返回 None。"""
    body = "\n\n".join(f"【第{i + 1}段要点】\n{p}" for i, p in enumerate(parts))
    user = (header + f"\n下面是同一段会话（共 {total} 条消息）按时间顺序切成 "
            f"{len(parts)} 段后分别提炼的要点，请合并成一份给调查员的会话摘要。"
            "只输出六段正文，不要复述分段结构。\n"
            + "━━━ 分段要点 ━━━\n" + body)
    try:
        out = await asyncio.wait_for(
            llm_client.chat(
                [{"role": "system", "content": _SUMMARY_SYSTEM},
                 {"role": "user", "content": user}],
                max_retries=1, max_output=SUMMARY_MERGE_OUTPUT),
            timeout=max(1.0, timeout))
    except asyncio.TimeoutError:
        logger.warning("会话摘要合并超时 %.0fs", timeout)
        return None
    except Exception as exc:  # noqa: BLE001
        logger.warning("会话摘要合并失败: %s", exc)
        return None
    text = str(out or "").strip()
    return text or None


async def _summary_single_call(llm_client, header: str, text: str, total: int,
                              timeout: float) -> Optional[str]:
    """单次通读（快路径 / 降级路径共用）：转录直接进 prompt。"""
    user = (header + "━━━ 聊天记录转录 ━━━\n" + text)
    try:
        out = await asyncio.wait_for(
            llm_client.chat(
                [{"role": "system", "content": _SUMMARY_SYSTEM},
                 {"role": "user", "content": user}],
                max_retries=2, max_output=SUMMARY_MERGE_OUTPUT),
            timeout=max(1.0, timeout))
    except asyncio.TimeoutError:
        logger.warning("会话摘要单次调用超时 %.0fs（消息 %d 条）", timeout, total)
        return None
    except Exception as exc:  # noqa: BLE001
        logger.warning("会话摘要单次调用失败: %s", exc)
        return None
    text_out = str(out or "").strip()
    return text_out or None


def _chat_summary_source(task_id: str, app_code: str, module_code: str,
                         peer_account: str, owner_account: str) -> dict:
    """取转录 + 查缓存（同步部分，在线程池跑）。"""
    from engine import media_asr

    empty = {"total": 0, "text": "", "cached": None, "cache_key": "",
             "peer": peer_account}
    with _open(task_id) as store:
        media_asr.ensure_schema(store._conn)
        src = store.chat_transcript(app_code, module_code, peer_account, owner_account)
        total = int(src.get("total") or 0)
        # v3：分块 map-reduce 改了摘要的产出方式（同一份转录现在可能给出
        # 「分段合并」而不是「一次通读」的结果），v2 的缓存会让人以为算法没换。
        # 前缀即策略版本号——换策略必须换前缀，否则旧结论永远压在新逻辑上。
        key = (f"chat_summary:{SUMMARY_CACHE_VERSION}:{app_code}:{module_code}:"
               f"{peer_account}:{src.get('owner_account') or ''}")
        if total == 0 or not src.get("text"):
            return empty
        try:
            row = store._conn.execute(
                "SELECT value FROM kv_meta WHERE key=?", (key,)).fetchone()
        except Exception:  # noqa: BLE001 - 旧库无 kv_meta
            row = None
        cached = None
        if row:
            try:
                doc = json.loads(row[0])
                if int(doc.get("msg_total") or -1) == total:
                    cached = doc
            except Exception:  # noqa: BLE001
                cached = None
        return {"total": total, "text": str(src.get("text") or ""),
                "truncated": bool(src.get("truncated")), "cached": cached,
                "cache_key": key, "peer": peer_account}


def _chat_summary_cache_save(task_id: str, key: str, doc: dict) -> None:
    with _open(task_id) as store:
        store._conn.execute(
            "INSERT OR REPLACE INTO kv_meta (key, value) VALUES (?,?)",
            (key, json.dumps(doc, ensure_ascii=False)))
        store._conn.commit()


async def _op_chat_summary(task_id: str, app_code: str, module_code: str,
                           peer_account: str, owner_account: str,
                           refresh: bool) -> dict:
    """浏览页「AI 摘要」：整段会话 → 六段摘要。缓存命中零调用。"""
    from engine.llm_client import llm_client

    src = await asyncio.to_thread(
        _chat_summary_source, task_id, app_code, module_code,
        peer_account, owner_account)
    if int(src.get("total") or 0) == 0:
        return {"empty": True, "peer": peer_account}
    if src.get("cached") is not None and not refresh:
        out = dict(src["cached"])
        out["cached"] = True
        out["total"] = src["total"]
        return out
    started = time.time()
    deadline = started + SUMMARY_DEADLINE_S
    header = (f"平台会话（{module_code}）· 消息 {src['total']} 条"
              + ("· 超长已截断" if src.get("truncated") else "")
              + f"\n对方账号: {peer_account}\n")
    text = src["text"]
    chunks, chunk_dropped = _summary_chunks(text)
    # partial 的语义：**这份摘要没有覆盖全部转录**。三种来源都算——
    # 转录本身被 chat_transcript 截断、分块时块内被头尾取样、以及降级。
    partial = bool(src.get("truncated")) or chunk_dropped
    used_chunks = 0
    summary: Optional[str] = None
    degraded = False

    if not chunks:
        # 短转录：直接一次通读。
        left = deadline - time.time()
        summary = await _summary_single_call(
            llm_client, header, text, src["total"], min(left, SUMMARY_DEADLINE_S))
    else:
        # 长转录：**先试一次通读，读不完再分块**。这个顺序是实测出来的，不是
        # 保守：
        #   · 两份 16.9k 字符的转录（10,030 条私聊 / 1,903 条新闻推送），
        #     单次通读分别是 52.8 秒 与 16.3 秒——内容简单的会话一次就读完了，
        #     分块反而要 45–70 秒（多一次调用就多一份思维链开销）；
        #   · 真正把 10,030 条打成 502 的不是「一次读不完」，而是 max_output
        #     太小触发的「思维链耗尽预算 → 提高重放」再叠加 max_retries=2
        #     的两次尝试（2 趟 × 2 次 = 4 个 HTTP 请求 / 180 秒）。
        # 所以先给单次通读 SUMMARY_SINGLE_TRY_S 的时间：它回来就结束（快）；
        # 没回来（模型在那条会话上想得特别久）才进入分块 map-reduce。
        left = deadline - time.time()
        summary = await _summary_single_call(
            llm_client, header, text, src["total"],
            min(left, SUMMARY_SINGLE_TRY_S))
        if summary:
            logger.info("会话摘要单次通读完成 task=%s 消息=%d", task_id, src["total"])
        else:
            # 分块（map）**顺序**跑，不并行。实测并行 3 块会撞上网关的账号级
            # 限流（429 code=1302），其中一块被限流后拖到 120 秒才结束，把整波
            # 拖死。顺序跑单块 19–34 秒，更稳。
            # 每块单独卡 SUMMARY_CHUNK_CALL_S，并给合并预留 SUMMARY_MERGE_RESERVE_S：
            # 任一块失败/超时/时间不够 → 立刻降级，不再往后试。
            good: list = []
            for index, chunk in enumerate(chunks):
                room = deadline - time.time() - SUMMARY_MERGE_RESERVE_S
                if room <= SUMMARY_MIN_CALL_S:
                    logger.warning(
                        "会话摘要时间不足，停在第 %d/%d 块 task=%s 消息=%d",
                        index + 1, len(chunks), task_id, src["total"])
                    break
                part = await _summary_chunk_call(
                    llm_client, header, index + 1, len(chunks), chunk,
                    min(SUMMARY_CHUNK_CALL_S, room))
                if not part:
                    logger.warning(
                        "会话摘要第 %d/%d 块失败，降级头尾取样 task=%s 消息=%d",
                        index + 1, len(chunks), task_id, src["total"])
                    degraded = True
                    break
                good.append(part)
            if len(chunks) > 0 and len(good) == len(chunks):
                # 合并超时也走降级——不能把「已经攒好的分段要点」当成摘要交付，
                # 那不是六段格式，前端与调查员都会误读。
                merge_left = deadline - time.time()
                if merge_left > SUMMARY_MIN_CALL_S:
                    summary = await _summary_merge_call(
                        llm_client, header, good, src["total"], merge_left)
                if summary:
                    used_chunks = len(chunks)
                else:
                    degraded = True
            else:
                degraded = True
        if summary is None and not degraded:
            # 分块齐了但合并没成：同样是「拿不到六段摘要」，走降级。
            degraded = True
        if degraded and summary is None:
            # 降级：头尾取样后单次调用。硬上限从 **started** 起算（SUMMARY_HARD_S
            # 是秒数不是时间戳，减 time.time() 会得到负数，降级一次都发不出去）。
            # 实测一次 12k 字符的单调用要 ~53 秒，所以给它最多 75 秒。
            budget = min(started + SUMMARY_HARD_S - time.time(), SUMMARY_DEGRADE_S)
            if budget >= 10.0:
                sample = _head_tail_text(text, SUMMARY_CHUNK_CHARS)
                logger.warning(
                    "会话摘要降级为头尾取样单调用 task=%s 消息=%d 剩余 %.0fs",
                    task_id, src["total"], budget)
                summary = await _summary_single_call(
                    llm_client, header, sample, src["total"], budget)
            partial = True

    if not summary:
        reason = str(getattr(llm_client, "last_error", "") or "").strip()
        detail = ("模型未返回内容（未配置研判模型或调用失败）"
                  if not reason else f"模型调用失败：{reason}")
        if degraded:
            detail = "会话过长，分段与降级调用都未在时限内返回：" + detail
        return {"error": "llm_failed",
                "detail": detail,
                "chunks": used_chunks,
                "partial": True,
                "peer": peer_account}
    doc = {"summary": summary.strip(), "model": str(getattr(llm_client, "model", "") or ""),
           "msg_total": src["total"],
           "chunks": used_chunks,
           # 三段式口径，便于前端/运维一眼看出这份摘要怎么来的：
           #   single      —— 一次通读（chunks=0）
           #   map-reduce  —— 分块 + 合并（chunks=块数）
           #   sample      —— 降级：头尾取样单调用
           "mode": ("map-reduce" if used_chunks else
                    ("sample" if degraded else "single")),
           "partial": bool(partial or degraded),
           "elapsed_ms": int((time.time() - started) * 1000),
           "created_at": time.strftime("%Y-%m-%d %H:%M")}
    try:
        await asyncio.to_thread(_chat_summary_cache_save, task_id, src["cache_key"], doc)
    except Exception as exc:  # noqa: BLE001 - 缓存失败不挡返回
        logger.debug("chat summary cache save failed: %s", exc)
    out = dict(doc)
    out["cached"] = False
    out["total"] = src["total"]
    return out


def _media_describe_state(task_id: str) -> dict:
    """画面/内容分析能力 + 已处理多少条，供界面显示按钮状态与进度。

    图片统计只算已落盘的（懒加载的都是视频）；视频统计**含未落盘的**——批量
    视频分析会按需解压，界面上先告诉用户总共有多少条才有意义。

    「已处理」按 ``status IN ('ok','empty','unsupported')`` 算：这三态都不会再
    进队列（empty = 静音/纯色，unsupported = 解码不了）。``error`` 不算——它
    还会被单条重试，算进去会让进度条虚高。
    """
    from engine import media_asr, media_vision
    ok, why = media_vision.available()
    out = {"available": ok, "reason": why, "image_total": 0, "image_done": 0,
           "video_total": 0, "video_done": 0, "model": media_vision.model_label() if ok else "",
           "job": _desc_snapshot(task_id)}
    db_path = _task_db_path(task_id)
    if not db_path.exists():
        return out
    try:
        conn = sqlite3.connect(str(db_path), timeout=10)
        try:
            media_asr.ensure_schema(conn)
            img_exts = ("jpg", "jpeg", "png", "webp", "gif", "bmp", "heic", "heif", "pic", "pic_thum")
            vid_exts = tuple(media_asr.VIDEO_EXTS)
            # 图片统计带体积地板（与 media_vision.MIN_DESC_BYTES 一致）：<4KB 的
            # 小图批量时直接标 unsupported，不算进总数，否则进度条永远走不满。
            for label, exts, lazy_filter in (("image", img_exts, "AND f.lazy=0 AND f.size >= "
                                              + str(int(media_vision.MIN_DESC_BYTES))),
                                             ("video", vid_exts, "")):
                ph = ",".join("?" * len(exts))
                total = conn.execute(
                    f"SELECT COUNT(*) FROM media_files f WHERE lower(f.ext) IN ({ph}) {lazy_filter}",
                    list(exts)).fetchone()[0]
                done = conn.execute(
                    "SELECT COUNT(*) FROM media_files f JOIN media_texts t ON t.rel_key=f.rel_key "
                    f"WHERE lower(f.ext) IN ({ph}) {lazy_filter} "
                    "AND t.status IN ('ok','empty','unsupported')",
                    list(exts)).fetchone()[0]
                out[f"{label}_total"] = int(total)
                out[f"{label}_done"] = int(done)
        finally:
            conn.close()
    except Exception as exc:  # noqa: BLE001
        logger.debug("describe state failed for %s: %s", task_id, exc)
    return out


# 已知媒体扩展名白名单：路径正则 (a) 与报错候选 (c) 共用同一张表。
# 必须与 engine.media_store._EXT_KIND 同口径——快手/抖音包的图片是 .pic /
# .pic_thum，漏掉它们时按 record_id 回看提取不到路径，「有引用无文件」会被
# 误报成 record_not_found（实测 ff67a818 的 3227 条引用全部踩中）。
_MEDIA_EXTS = ("jpg", "jpeg", "png", "gif", "bmp", "webp", "heic", "heif", "pic", "pic_thum",
               "video_thum", "mp4", "avi", "mov", "3gp", "mkv", "webm", "m4v",
               "mp3", "amr", "wav", "aac", "m4a", "silk", "slk", "aud", "ogg", "opus")
# 长扩展名排前（pic_thum 先于 pic、jpeg 先于 jpg），再由分隔符断言兜住截断。
_MEDIA_EXT_ALT = "|".join(sorted(_MEDIA_EXTS, key=len, reverse=True))
# 媒体路径样式的子串（聊天正文里的引用片段）：Windows 与相对路径两种分隔符
# 都认；路径段到已知媒体扩展名为止，其后必须是结尾或分隔符（?query / 引号 /
# 空白 / 括号 / 逗号句号），避免把 x.jpg_b3f0 这类带后缀的名字截成半截。
_MEDIA_PATH_RE = re.compile(
    rf"[A-Za-z]:\\[^\s'\"<>|]+\.(?:{_MEDIA_EXT_ALT})(?=$|[\s'\"<>|?()（）,，。;；])"
    rf"|[^\s'\"<>|]+\.(?:{_MEDIA_EXT_ALT})(?=$|[\s'\"<>|?()（）,，。;；])",
    re.IGNORECASE)


def _media_fuzzy_pick(task_id: str, path: str, root: Path) -> tuple:
    """媒体落盘的模糊定位：精确行查不到时的 basename 兜底。

    模型给的 path 常带 uuid/追踪后缀或错误目录前缀，而落盘名是归一化路径；
    取 basename（剥掉查询串后）在落盘目录里做「文件名包含」匹配。命中多个时
    取修改时间最新的一个，并把全部候选按新旧返回，调用方据此提示模型。
    返回 ``(local_or_空, candidates)``
    """
    base = str(path or "").strip().replace("\\", "/").split("/")[-1]
    base = base.split("?", 1)[0].strip()
    if not base:
        return "", []
    root = Path(root)
    if not root.is_dir():
        return "", []
    # 按文件名主干（去扩展名）做包含匹配：模型给的 'IMG_001.jpg' 要能命中
    # 落盘的 'IMG_001_a3f2.jpg'（采集端加的 uuid 后缀挂在扩展名前面）。
    stem = base.rsplit(".", 1)[0].lower() if "." in base else base.lower()
    scored: list[tuple[float, str]] = []
    for dirpath, _dirnames, filenames in os.walk(root):
        for name in filenames:
            name_stem = name.rsplit(".", 1)[0].lower()
            if stem in name_stem or name_stem in stem:
                p = Path(dirpath) / name
                try:
                    scored.append((p.stat().st_mtime, str(p.relative_to(root)).replace(os.sep, "/")))
                except OSError:
                    continue
    if not scored:
        return "", []
    scored.sort(reverse=True)
    return scored[0][1], [c[1] for c in scored[:5]]


def _media_candidates_for_error(conn, ext_hint: str, token: str, root: Path) -> list:
    """三层兜底全失败时给模型的候选清单：落盘目录里同扩展名/名字相似的文件。"""
    ext = str(ext_hint or "").rsplit(".", 1)[-1].lower() if "." in str(ext_hint or "") else ""
    token = str(token or "").lower()
    scored: list[tuple[float, str]] = []
    try:
        root = Path(root)
        if not root.is_dir():
            return []
        for dirpath, _dirnames, filenames in os.walk(root):
            for name in filenames:
                low = name.lower()
                if ext:
                    if not low.endswith("." + ext):
                        continue
                elif not any(low.endswith("." + e) for e in _MEDIA_EXTS):
                    continue  # hint 无扩展名（如裸 record_id）时只列已知媒体文件
                p = Path(dirpath) / name
                # 名字与所给 token 有公共字符的排前（粗相似度：公共字符数）。
                like = len(set(low) & set(token)) if token else 0.0
                try:
                    scored.append((float(like), str(p.relative_to(root)).replace(os.sep, "/")))
                except OSError:
                    continue
    except Exception:  # noqa: BLE001 - 候选只是提示，绝不能盖掉原始报错
        return []
    scored.sort(reverse=True)
    return [c[1] for c in scored[:5]]


def _media_kind_of(ext: str = "", engine: str = "", code: str = "") -> str:
    """统一媒体类型判定：扩展名 → 生成引擎 → 采集端类型码。

    不能只看 ``engine``：视频抽帧失败只剩音轨时它会退成
    ``sense-voice-int8``，按 engine 判就会把 mp4 当语音。扩展名由落盘
    文件决定，最可靠；类型码（media_refs.kind: 02/03/04）只是兜底。
    """
    from engine import media_store

    by_ext = media_store.kind_by_ext(str(ext or ""))
    if by_ext != "file":
        return by_ext
    eng = str(engine or "")
    if eng.startswith("vision"):
        return "video" if "+" in eng else "image"
    return media_store.KIND_BY_CODE.get(str(code or "").strip(), "image")


def _op_media_look(task_id, record_id: str, path: str) -> dict:
    """分析会话的「按需回看」：给定记录/路径，返回那条媒体的文字内容。

    两段语义（成本模型）：
    · **缓存命中**——``media_texts`` 里已有结论（ok/empty/unsupported），
      直接返回，零模型调用；``error`` 不算结论，换 key 后可重试。
    · **现场识别**——未识别过才调一次识别（图片/视频走视觉，语音走 ASR）。
      频控在调用方（工具层每会话限次），这里不做计数。

    三态必须分开报，不能让模型把「取不到」读成「内容不存在」：
    · ``media_unavailable`` —— ``media_refs`` 有引用但包内没落地文件
      （采集包常只导数据库不导附件）；正确说法是「资源未随检材提供」。
    · ``record_not_found`` —— 引用表和落盘都没有，确实是路径/记录错了。
    · 正常返回 —— 文件在，带 ``kind``（image/voice/video）与来源标记。

    ``record_id`` 与 ``path`` 至少给一个；两个都给时 path 优先。按 record_id
    定位只从**该记录正文**提取媒体路径，不再走 ``gab_record_map`` ——它的
    gab_id 是会话 id，一个会话的媒体会被 ``LIMIT 1`` 取错成另一条消息的图，
    错误证据比缺失证据危险得多。
    """
    from engine import media_asr, media_deep, media_store

    tid = str(task_id or "")
    db_path = _task_db_path(tid)
    if not db_path.exists():
        raise _Err("task_not_found", f"task {tid} has no parsed data")
    conn = sqlite3.connect(str(db_path), timeout=30)
    try:
        media_asr.ensure_schema(conn)
        rel_key = local = ext = code = ""
        candidates: list = []
        hint = str(path or "").strip()

        # record_id 只用来从**该条记录正文**取媒体路径；不再查 gab_record_map
        # （它的 gab_id 是会话 id，LIMIT 1 会取到同会话另一条消息的图片）。
        if not hint and record_id:
            prow = conn.execute(
                "SELECT col_values FROM records WHERE id = ?", (str(record_id),)).fetchone()
            if prow is not None:
                try:
                    values = json.loads(prow[0] or "{}")
                except Exception:  # noqa: BLE001
                    values = {}
                code = str(values.get("J050021") or "").strip()
                for value in (values or {}).values():
                    m = _MEDIA_PATH_RE.search(str(value or ""))
                    if m:
                        hint = m.group(0)
                        break

        if hint:
            # 精确匹配落盘路径
            row = conn.execute(
                "SELECT rel_key, ext, local FROM media_files WHERE local = ? LIMIT 1",
                (hint,)).fetchone()
            if row is not None:
                rel_key, ext, local = str(row[0]), str(row[1] or ""), str(row[2] or "")
            else:
                # basename「包含」匹配（uuid 后缀、目录前缀容错）
                try:
                    root = media_store.media_root(tid)
                except Exception:  # noqa: BLE001
                    root = None
                if root is not None:
                    local, candidates = _media_fuzzy_pick(tid, hint, root)
                    if local:
                        frow = conn.execute(
                            "SELECT rel_key, ext FROM media_files WHERE local = ? LIMIT 1",
                            (local,)).fetchone()
                        if frow is not None:
                            rel_key, ext = str(frow[0]), str(frow[1] or "")
                        else:
                            # 落盘有文件但不在索引里：合成 rel_key 供现场识别。
                            rel_key = local
                            ext = local.rsplit(".", 1)[-1].lower()
            # 采集端类型码（media_refs.kind）用于扩展名缺失时兜底
            if not code:
                nk = media_store.norm_key(hint).lower()
                rr = conn.execute(
                    "SELECT kind FROM media_refs WHERE lower(rel_key) = ? LIMIT 1",
                    (nk,)).fetchone()
                if rr is not None:
                    code = str(rr[0] or "")

        if not rel_key:
            # 落盘没有：查检材引用表，区分「未随检材提供」与「路径错了」。
            nk = media_store.norm_key(hint).lower() if hint else ""
            referenced = False
            if nk:
                referenced = conn.execute(
                    "SELECT 1 FROM media_refs WHERE lower(rel_key) = ? LIMIT 1",
                    (nk,)).fetchone() is not None
            try:
                root = media_store.media_root(tid)
                err_candidates = _media_candidates_for_error(conn, hint, hint or str(record_id or ""), root)
            except Exception:  # noqa: BLE001
                err_candidates = []
            suffix = ""
            if err_candidates:
                suffix = ("；落盘目录里相近的文件有：" + "、".join(err_candidates)
                          + "。可据此核对路径。")
            if referenced:
                raise _Err(
                    "media_unavailable",
                    "媒体资源未随检材提供：检材引用了 "
                    + (hint or str(record_id))
                    + "，但包内没有对应文件，无法读取其内容。"
                    + "这表示文件未导出/未落地，不等于该内容不存在；"
                    + "不得据此写「没有这张图/这段录音」。请改用其他证据，"
                    + "或请用户在数据中心补齐媒体文件后重导检材。" + suffix)
            raise _Err(
                "record_not_found",
                "没有找到该路径对应的检材媒体引用，也没有落盘文件。"
                + "请从 bcp_query 返回的原文里复制准确的媒体路径后再试。" + suffix)

        out: dict = {}
        if candidates:
            out["candidates"] = candidates
        # 缓存命中：ok/empty/unsupported 都是结论，error 可重试（换 key 后）
        row = conn.execute(
            "SELECT text, status, engine, detail FROM media_texts WHERE rel_key = ?",
            (rel_key.lower(),)).fetchone()
        if row is not None and str(row[1] or "") in ("ok", "empty", "unsupported"):
            out.update({
                "rel": rel_key,
                "kind": _media_kind_of(ext, str(row[2] or ""), code),
                "status": str(row[1]),
                "cached": True,
                "text": str(row[0] or ""),
                "detail": str(row[3] or ""),
            })
            return out
        # 现场识别：语音走 ASR，图片/视频走视觉；类型统一由 kind_of 判定。
        kind = _media_kind_of(ext, "", code)
        if kind == "voice":
            try:
                path_obj = media_store.media_root(tid) / str(local).replace("/", os.sep)
                info = media_asr.transcribe_file(path_obj)
            except Exception as exc:  # noqa: BLE001
                info = {"status": "error", "text": "", "detail": str(exc)[:300]}
            media_asr.save_text(conn, rel_key, info)
        else:
            info = media_deep.analyze_one(conn, tid, rel_key, local, kind)
        conn.commit()
        out.update({
            "rel": rel_key, "kind": kind, "cached": False,
            "status": str(info.get("status") or "error"),
            "text": str(info.get("text") or ""),
            "detail": str(info.get("detail") or ""),
        })
        return out
    finally:
        conn.close()


def _media_coverage(task_id) -> dict:
    """检材级媒体可用性快照（只读，不触发任何识别）。

    数据浏览器用它把「引用 / 落地 / 缺失 / 已识别」四条口径摆在一起，
    避免把「检材引用了 3227 个媒体但一个都没导出」读成「没有媒体」。
    """
    from engine import media_digest

    tid = str(task_id or "")
    db_path = _task_db_path(tid)
    if not db_path.exists():
        raise _Err("task_not_found", f"task {tid} has no parsed data")
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    try:
        return media_digest.coverage(conn)
    finally:
        conn.close()


def _write_bridge_meta(task_id: str, meta: dict) -> None:
    """Persist bridge-side task metadata so a restarted child can still analyze.

    库文件不存在时**直接返回**，不 connect：sqlite 的连接是「打开即建库」，
    裸 connect 会在删除之后把 task_<id>.db 重新造出来。P0-8 实测：taskDelete
    返回 200、314.5 MB 已释放，几秒后磁盘上又出现一个 0 字节的同名库，任务
    列表看不到它（没有 kv_meta 登记），却一直占着一个目录项、还会把「这个
    包到底删掉没有」这个问题搅浑。
    """
    path = _task_db_path(task_id)
    if not path.exists():
        return
    try:
        conn = sqlite3.connect(str(path))
        try:
            conn.execute("CREATE TABLE IF NOT EXISTS kv_meta (key TEXT PRIMARY KEY, value TEXT)")
            conn.execute("INSERT OR REPLACE INTO kv_meta (key, value) VALUES (?, ?)",
                         (_BRIDGE_META_KEY, json.dumps(meta, ensure_ascii=False)))
            conn.commit()
        finally:
            conn.close()
    except Exception as exc:
        logger.warning("failed to persist bridge meta for %s: %s", task_id, exc)


def _read_bridge_meta(task_id: str) -> dict:
    """Read bridge-side task metadata; empty when absent.

    同 `_write_bridge_meta`：读一个不存在的库没有意义，而裸 connect 会顺手
    建一个空库。这条路径被 `_scan_tasks` 每个任务都调一次，是幽灵库最容易
    被造出来的地方之一。
    """
    path = _task_db_path(task_id)
    if not path.exists():
        return {}
    try:
        conn = sqlite3.connect(str(path))
        try:
            row = conn.execute("SELECT value FROM kv_meta WHERE key=?", (_BRIDGE_META_KEY,)).fetchone()
            return json.loads(row[0]) if row else {}
        finally:
            conn.close()
    except Exception:
        return {}


def _module_stats_counts(conn) -> tuple | None:
    """模块树计数物化快路径：读 module_stats 并做一致性校验，可信才返回。

    返回 (counts, deleted_counts)（module_code → 总数 / 已删除数）；表缺、空表、
    SUM(total) 与 COUNT(*) 不一致、任何查询异常时返回 None，调用方回退
    GROUP BY 老路径——物化错行绝不影响模块树正确性。COUNT 走 ix_rec_mod_del
    覆盖索引（毫秒级），校验代价可忽略。纯函数：只依赖传入连接，可独立冒烟。
    """
    try:
        rows = conn.execute(
            "SELECT module_code, total, deleted FROM module_stats").fetchall()
        if not rows:
            return None
        live = int(conn.execute("SELECT COUNT(*) FROM records").fetchone()[0] or 0)
        if sum(int(r[1] or 0) for r in rows) != live:
            return None
        counts = {str(r[0]): int(r[1] or 0) for r in rows}
        deleted_counts = {str(r[0]): int(r[2] or 0) for r in rows}
        return counts, deleted_counts
    except sqlite3.Error:
        return None


def _list_modules(task_id: str) -> list:
    """Parsed module tree for the evidence center."""
    return _cached([task_id], f"modules:{task_id}", lambda: _scan_modules(task_id))


def _scan_modules(task_id: str) -> list:
    """One pass over `records` for every per-module count the tree shows."""
    db_path = _task_db_path(task_id)
    if not db_path.exists():
        raise _Err("task_not_found", f"task {task_id} has no parsed data")
    from engine.gab_dict import module_label
    # 模块树是数据页第一屏，走的是这次性的裸连接：旧库若还没有 (deleted, occur_local)
    # 覆盖索引，这条分组就得整表读主表 JSON（157k 行 190ms）。补一次索引后 1.5ms。
    # A2 后台化：首次读到没索引的库时只「登记+起后台线程」，本请求不扛 DDL——
    # 首读可能是整表扫（157k 行 ~190ms SSD / 数秒 HDD），但不再像同步版那样
    # 把大库 DDL（HDD 2-20s）扣在首屏上，也不再经全局锁拖累别的库首读。
    try:
        from engine.storage import ensure_read_indexes_async
        ensure_read_indexes_async(db_path)
    except Exception as exc:  # noqa: BLE001
        logger.warning("ensure_read_indexes_async failed for %s: %s", task_id, exc)
    # 计数物化（读路径毫秒级）：同样只「登记+起后台线程」——表缺/空/漂移时的
    # 全量回填由后台完成，本请求绝不扛；首读走下方 GROUP BY 老路径，回填落盘后
    # 后续读自然命中 module_stats 快路径。触发失败也只告警，照旧回退老路径。
    try:
        from engine.storage import ensure_module_stats_async
        ensure_module_stats_async(db_path)
    except Exception as exc:  # noqa: BLE001
        logger.warning("ensure_module_stats_async failed for %s: %s", task_id, exc)
    conn = sqlite3.connect(str(db_path))
    try:
        counts = {}
        deleted_counts = {}
        # 快路径：物化表直读 + SUM(total)=COUNT(*) 一致性校验（毫秒级）。表缺、
        # 空、回填中途、增量维护漂移、人为改动等任何不一致都返回 None。
        stats = _module_stats_counts(conn)
        if stats is not None:
            counts, deleted_counts = stats
        else:
            # —— 老路径 GROUP BY（回退兜底，勿删）：物化不可信时的唯一事实来源 ——
            # 已删除计数：优先走 records.deleted 列（新库入库写入 / 旧库 RecordStore 打开时回填）；
            # 从未迁移的旧库无该列时回退 JSON 提取（与 _deleted_flag 同口径 H010029=1）。
            has_deleted = any(
                r[1] == "deleted" for r in conn.execute("PRAGMA table_info(records)").fetchall())
            # 一次扫描同时得出总计数与已删除计数：分两条 GROUP BY 会把同一张表
            # 扫两遍（159k 行上实测 130ms → 65ms），而模块树是每次进数据页都要读的。
            flag = ("CASE WHEN deleted = 1 THEN 1 ELSE 0 END" if has_deleted
                    else "CASE WHEN json_extract(col_values,'$.H010029') = '1' THEN 1 ELSE 0 END")
            for code, total, deleted in conn.execute(
                    f"SELECT module_code, COUNT(*), SUM({flag}) FROM records GROUP BY module_code").fetchall():
                counts[code] = int(total or 0)
                deleted_counts[code] = int(deleted or 0)
        # 会话数：聊天模块的会话索引（私聊/群聊各一张表里的一行一个会话）。
        # 非聊天模块为 0，页面据此只在有会话的模块上显示「会话 / 记录」。
        try:
            conversation_counts = dict(conn.execute(
                "SELECT module_code, COUNT(*) FROM chat_conversations GROUP BY module_code").fetchall())
        except sqlite3.Error:
            conversation_counts = {}
    finally:
        conn.close()
    return [
        {
            "module_code": code,
            "label": module_label(code),
            "family": _family_of(code),
            # P0 目录树：数据域（comm/location/payment/media/web/device/other，
            # "app"=应用类型）+ 应用类型（chat/social/posts/pay）。老宿主不读不报错。
            "domain": _catalog_of(code)[0],
            "type": _catalog_of(code)[1] or "",
            "record_count": int(counts.get(code, 0)),
            "deleted_count": int(deleted_counts.get(code, 0)),
            "conversation_count": int(conversation_counts.get(code, 0)),
        }
        for code in sorted(counts)
    ]


def _search(task_id: str, query: str, module_code: str, limit: int) -> dict:
    """Keyword search over parsed evidence, reusing the engine's normalized scan."""
    from engine.storage import RecordStore
    if not _task_db_path(task_id).exists():
        raise _Err("task_not_found", f"task {task_id} has no parsed data")
    hits = []
    total = 0
    with _open(task_id) as store:
        codes = [module_code] if module_code else list(store.count_by_module().keys())
        for code in codes:
            result = store.scan_module(code, keyword=query, limit=limit)
            total += int(result.get("total") or 0)
            for row in result.get("hits") or []:
                field, snippet = _locate_match(query, row.get("col_values") or {})
                hits.append({
                    "ref": {"module_code": code, "record_id": row.get("id"), "excerpt": snippet[:200]},
                    "field": field,
                    "snippet": snippet,
                })
    hits = hits[:limit] if limit else hits
    _note_query_coverage(task_id, [module_code] if module_code else codes)
    return {"total": total, "hits": hits}


def _op_media_search(request: dict) -> dict:
    """检索已识别的媒体正文（语音转写 / 图片描述 / 视频摘要）。

    这是 E 的检索通路：``records.col_values`` 里媒体消息只有包内路径，而真正
    的内容在 ``media_texts``。模型对「语音里说了什么」「图里写了什么」的提问
    必须走这条 op，用 ``bcp_query`` 的 keyword 扫永远扫不到。

    @param request - ``{taskId, query, kind?, limit?}``。
    @returns ``{"query", "total", "matches", "available"}``（见 media_store.search_texts）。
    """
    task_id = str(request.get("taskId") or "")
    if not task_id:
        raise _Err("invalid_request", "taskId is required")
    if not _task_db_path(task_id).exists():
        raise _Err("task_not_found", f"task {task_id} has no parsed data")
    with _open(task_id) as store:
        return store.media_texts_search(
            request.get("query") or "",
            str(request.get("kind") or ""),
            int(request.get("limit") or 0) or 20,
        )


# ── 查询覆盖跟踪（建议2·收尾覆盖审计）──────────────────────────────────────
# 会话研判对 42 个模块只显式查了 9 个（管家亦案实测），33 个盲区不进报告——
# 报告的「数据概况」无法自证完整。这里按任务记录本次桥进程内查询过的模块码
# （bcp_query/corroborate/timeline/event_window 等读路径都会触达），export_report
# 生成时对比模块全集，未覆盖清单自动写进报告，盲区显式化。
_QUERY_COVERAGE: dict = {}          # task_id -> set(module_code)
_QUERY_COVERAGE_LOCK = threading.Lock()


def _note_query_coverage(task_id: str, module_codes) -> None:
    """Record the module codes one read touched (best effort, never raises)."""
    codes = {str(m or "").strip() for m in module_codes or []}
    codes.discard("")
    if not codes or not task_id:
        return
    try:
        with _QUERY_COVERAGE_LOCK:
            bucket = _QUERY_COVERAGE.setdefault(str(task_id), set())
            bucket.update(codes)
    except Exception:
        pass


def _query_coverage_of(task_id: str) -> set:
    with _QUERY_COVERAGE_LOCK:
        return set(_QUERY_COVERAGE.get(str(task_id), set()))


def _annotate_media_texts(task_id: str, result: dict, rows: Optional[list] = None) -> None:
    """把已识别的语音/图片/视频正文挂到查询命中行的 `values["媒体识别"]`。

    **为什么需要**：解析链把语音转成了文字（sense-voice）、图片转成了描述
    （vision）、视频转成了音轨+抽帧摘要，全部落在 task 库的 ``media_texts``。
    但研判主链读的是 ``col_values`` 原值，媒体消息在模型眼里始终是一串包内
    路径。实测（task_b7841897）：``H040001 = WeChat/Message/1793536767.wav``，
    而同一文件的转写「时点。」就在 media_texts 里，模型看不到——媒体解析的
    价值在研判环节整个丢掉。

    **边界**：只读、只增字段、只对**已识别**（status=ok 且正文非空）的媒体
    生效；没有 media_texts 的库（老检材）直接返回，一次查询都不多做。异常
    一律吞掉并记日志——注解是增强，不能成为查询失败的新原因。

    @param task_id - 检材 id。
    @param result - 带 ``rows`` 的结果字典（``bcp_query`` 的形状）。
    @param rows - 可选：行列表覆盖（``bcp_run_code`` 的行藏在 result 的 JSON
        字符串里，调用方解析出来后用它传入，其余逻辑完全复用）。
    """
    target_rows = rows if rows is not None else result.get("rows")
    if not target_rows:
        return
    try:
        from engine import media_store
        with _open(task_id) as store:
            vmap = store.voice_texts()
    except Exception as exc:  # noqa: BLE001
        logger.debug("媒体正文注解跳过 task=%s: %s", task_id, exc)
        return
    if not vmap:
        return
    # 只保留「有正文」的那些：未识别的占位不该覆盖查询结果里的原始路径。
    labelled = {k: v for k, v in vmap.items() if str(v.get("text") or "").strip()}
    if not labelled:
        return
    tag_of = {"voice": "语音", "image": "图片", "video": "视频"}

    def _scan_values(values: dict, depth: int = 0) -> list:
        """从一个 values dict 里收集「[语音·识别] 正文」形式的注解文本。

        为什么需要递归：``run_code`` 的 ``rows(sql)`` 返回平铺字典，里面
        ``col_values`` 是 **JSON 字符串**（不是 dict）——单条就有 500–2000
        字符，会被下面的 512 上限跳过，注解于是「看起来接了、典型 SQL 却
        永远不命中」（实测 b7841897 的 596 字符 col_values 正是如此）。所以
        对超长字符串先试 ``json.loads``，解析成 dict 就递归扫它的内层值：
        媒体路径藏在 JSON 串里也能被找到。内层同样受 512 上限与深度限制
        （JSON 不套 JSON，深度 1 封顶），依旧只读——解析结果只用于扫描，
        不写回任何字段。
        """
        found: list[str] = []
        seen_body: set[str] = set()
        for value in list(values.values()):
            text = str(value or "").strip()
            if not text:
                continue
            if len(text) > 512:
                if depth < 1 and text.startswith("{"):
                    try:
                        nested = json.loads(text)
                    except Exception:  # noqa: BLE001 - 不是 JSON 就当普通超长值
                        continue
                    if isinstance(nested, dict):
                        for item in _scan_values(nested, depth + 1):
                            # 内层行拿到的已经是拼好的「[xx·识别] 正文」串，
                            # 直接并入，正文级去重看「] 」后的正文部分。
                            body_part = item.split("] ", 1)[-1]
                            if body_part in seen_body:
                                continue
                            seen_body.add(body_part)
                            found.append(item)
                continue
            if media_store.is_remote(text):
                continue
            key = media_store.norm_key(text)
            if not key or "/" not in key:
                continue
            hit = labelled.get(key.lower())
            if hit is None:
                continue
            body = str(hit.get("text") or "").strip()
            # 同一条媒体常同时出现在「内容」和「显示名」两列：同正文只写一次。
            if body in seen_body:
                continue
            seen_body.add(body)
            found.append("[" + tag_of.get(str(hit.get("kind") or ""), "媒体")
                         + "·识别] " + body)
        return found

    for row in target_rows:
        values = row.get("values") if isinstance(row, dict) else None
        if not isinstance(values, dict):
            continue
        found = _scan_values(values)
        if found:
            values["媒体识别"] = " ".join(found)[:1200]


def _query_records(request: dict) -> dict:
    """Read-only structured query over one task's records, for the agent tools.

    The spec is validated and compiled inside `engine.agent_query`; no SQL text
    ever crosses the wire, so this op cannot mutate or widen the evidence.
    """
    from engine.agent_query import QueryError, run_query
    task_id = request.get("taskId") or ""
    spec = request.get("spec") or {}
    # 重复查询提示（建议6）：同任务同关键词（不比 limit/offset/columns 等分页
    # 参数——那些正是模型换页重试时改动的量）重复出现时，结果里附提示让模型
    # 换新词，而不是第 3 次扫「打架」。缓存的是提示痕迹，不做数据缓存。
    kw = str(spec.get("keyword") or "").strip()
    repeat_note = None
    if kw:
        key = (str(task_id), kw.lower())
        seen = _QUERY_KEYWORD_SEEN.get(key)
        if len(_QUERY_KEYWORD_SEEN) >= _QUERY_KEYWORD_SEEN_CAP and seen is None:
            # 容量淘汰：随机丢一半最旧的条目（dict 保序，前半即最旧）。
            for stale in list(_QUERY_KEYWORD_SEEN)[:_QUERY_KEYWORD_SEEN_CAP // 2]:
                _QUERY_KEYWORD_SEEN.pop(stale, None)
        _QUERY_KEYWORD_SEEN[key] = _QUERY_KEYWORD_SEEN.get(key, 0) + 1
        if seen:
            repeat_note = (
                f"keyword \"{kw}\" was already queried {seen} time(s) in this "
                "session - the archive will not change between calls; if earlier "
                "results were thin, try a DIFFERENT term (synonym, alias, account, "
                "amount) or narrow with since/until/module_code instead of repeating")
    try:
        result = run_query(task_id, spec)
    except QueryError as exc:
        raise _Err(exc.code, exc.message)
    # 媒体正文注入（2026-12-09）：语音转写 / 图片描述 / 视频分析的结果一直在
    # media_texts 里，但**只有会话 AI 摘要**（storage.chat_transcript）把它们
    # 换成文字；研判主链（bcp_query/bcp_run_code）拿到的仍是
    # `WeChat/Message/1793536767.wav` 这种路径——模型据此只能得出「这里有个
    # 语音文件」，等于「听不见」。
    # 这里在工具出口做一次只读注解：命中行的取值里凡是能对上 media_texts 的
    # 路径，就把识别正文一并写进 `values["媒体识别"]`。纯增量字段，不改列、
    # 不改 total，任何异常都退回原结果（注解失败不能挡查询）。
    _annotate_media_texts(task_id, result)
    if repeat_note:
        result["repeat_hint"] = repeat_note
        result["repeat_count"] = seen
    _note_query_coverage(task_id, [spec.get("module_code")])
    return result


# 会话级查询关键词登记（建议6）：(task_id, keyword) -> 次数。桥进程生命周期
# 即会话生命周期（进程随会话启动/退出），无需过期策略；容量上限防极端长会话。
_QUERY_KEYWORD_SEEN: dict = {}
_QUERY_KEYWORD_SEEN_CAP = 500


# 模块族 → 该族内的模块码前缀（corroborate 的横扫范围）。前缀取模块码前三位
# （族级），命中判定按族报告，Agent 无需知道每族内部有哪些模块。
_FAMILY_PREFIXES = {
    "chat": ("020", "021"),          # 即时通讯（聊天/群组）
    "sms": ("010",),                  # 短信
    "calls": ("030",),                # 通话
    "transfers": ("040", "045"),      # 转账/支付
    "contacts": ("050",),             # 通讯录/账号资料
    "location": ("060", "065"),       # 基站/GPS/连接记录
    "media": ("070", "075"),          # 媒体（照片/视频/录音）
    "browser": ("080",),              # 浏览器
    "apps": ("090", "095"),           # 应用与云端
}


def _op_corroborate(req: dict) -> dict:
    """Cross-module corroboration sweep for one event hint (P1 印证矩阵).

    Given subject keywords and an optional time window, run one read-only query
    per module family present in the task and report hits and silence per family.
    零命中也是侦查信息（排除性证据）——沉默的族必须显式出现在结果里，供建链时
    写「哪些源印证、哪些源沉默」。
    """
    from engine.agent_query import QueryError, run_query
    task_id = req.get("taskId") or ""
    if not _task_db_path(task_id).exists():
        raise _Err("task_not_found", f"task {task_id} has no parsed data")

    keywords = [str(k).strip() for k in (req.get("keywords") or []) if str(k).strip()][:6]
    if not keywords:
        raise _Err("invalid_request", "keywords is required (1-6 terms: person, account, amount, place...)")
    since = req.get("since")
    until = req.get("until")
    per_family_cap = min(int(req.get("limit") or 5), 10)

    # 该任务实际存在的模块前缀（决定扫哪些族）。
    import sqlite3 as _sq
    conn = _sq.connect(str(_task_db_path(task_id)))
    try:
        present = {row[0][:3] for row in conn.execute(
            "SELECT DISTINCT module_code FROM records").fetchall()}
    finally:
        conn.close()

    families = {}
    for family, prefixes in _FAMILY_PREFIXES.items():
        if not any(p in present for p in prefixes):
            families[family] = {"present": False, "hits": 0, "samples": [],
                                "matched_keywords": []}
            continue
        total = 0
        samples = []
        matched = []
        for kw in keywords:
            if len(kw) < 2:
                continue
            # 族级横扫：对族内每个模块前缀各查一次（agent_query 只支持单模块）。
            for prefix in prefixes:
                if prefix not in present:
                    continue
                # 先取该前缀下的任一模块码作为过滤目标。
                c2 = _sq.connect(str(_task_db_path(task_id)))
                try:
                    row = c2.execute(
                        "SELECT module_code FROM records WHERE module_code LIKE ? "
                        "LIMIT 1", (prefix + "%",)).fetchone()
                finally:
                    c2.close()
                if not row:
                    continue
                spec = {"module_code": row[0], "keyword": kw, "limit": per_family_cap}
                if since:
                    spec["since"] = since
                if until:
                    spec["until"] = until
                try:
                    result = run_query(task_id, spec)
                except QueryError:
                    continue
                if result.get("total"):
                    total += int(result["total"])
                    matched.append(kw)
                    for r in (result.get("rows") or [])[:per_family_cap]:
                        if len(samples) < per_family_cap:
                            # 聊天行的 values 第一个键是合成的「方向」前缀，跳过它
                            # 取第一个真实列的值，否则 excerpt 只剩方向没有内容。
                            vals = r.get("values") or {}
                            excerpt = next(
                                (str(v) for k, v in vals.items() if k != "方向"), "")[:80]
                            samples.append({
                                "record_id": r.get("record_id"),
                                "module_code": r.get("module_code"),
                                "time": r.get("time"),
                                "excerpt": excerpt,
                            })
        families[family] = {"present": True, "hits": total, "samples": samples,
                            "matched_keywords": sorted(set(matched))}

    hit_families = [f for f, v in families.items() if v["present"] and v["hits"] > 0]
    silent_families = [f for f, v in families.items() if v["present"] and v["hits"] == 0]
    # 横扫触达的模块计入覆盖跟踪（建议2）——零命中族同样是「查过」。
    swept = []
    for family, prefixes in _FAMILY_PREFIXES.items():
        if any(p in present for p in prefixes):
            c3 = _sq.connect(str(_task_db_path(task_id)))
            try:
                swept.extend(r[0] for r in c3.execute(
                    "SELECT DISTINCT module_code FROM records WHERE module_code LIKE ? "
                    "OR " + " OR ".join(["module_code LIKE ?"] * (len(prefixes) - 1)),
                    tuple(p + "%" for p in prefixes)).fetchall())
            except Exception:
                pass
            finally:
                c3.close()
    _note_query_coverage(task_id, swept)
    return {
        "keywords": keywords,
        "since": since,
        "until": until,
        "families": families,
        "hit_families": hit_families,
        "silent_families": silent_families,
        "note": "silent families are exclusionary evidence: state them in the chain summary",
    }


# ── 关系图谱聚合（P2）────────────────────────────────────────────────────────

# 身份锚提取：微信号/QQ号/手机号等可跨包对齐主体的确定性标识。
_ANCHOR_RE = re.compile(
    r"(?:wxid_[A-Za-z0-9_\-]{4,30}"          # 微信 wxid
    r"|1[3-9]\d{9}"                            # 手机号
    r"|[A-Za-z][A-Za-z0-9_\-]{5,19}@\d{2,5}"  # QQ 号形式（数字@qq 里 @ 后常省略，取字母开头长账号）
    r")")
# 主体验证中常见的纯噪音词（字段码、设备词、办案泛称），不算锚也不算主体。
# 办案泛称（「核查人员」「民警」）画成节点只会糊住真主体，一律不落图。
_GRAPH_NOISE = {"B040002", "H040001", "I050008", "A050001", "iPhone", "chatroom", "未知主体",
                "核查人员", "侦查人员", "办案人员", "公安人员", "民警", "警方",
                "技术人员", "侦查员", "办案民警", "公安机关", "未明确身份者",
                "亲属", "家人", "朋友", "同学", "同事", "室友", "网友", "陌生人"}

# ── 关系维度（图谱分面）──────────────────────────────────────────────────────
# 一条线索可以同时落在多个维度（涉赌转账既是 crime 也是 fund），边按并集打标，
# 前端据此「只看资金流」这类分面视图。key 与 GraphPanel 的 KIND_DEFS 一一对应，
# 改名必须两边一起改。
_GRAPH_KINDS = ("fund", "crime", "social", "call", "place", "asset", "other")

# 规范线索类型 → 维度（type 已归一，优先级最高）
_GRAPH_KIND_BY_TYPE = {
    "资金异常": ("fund",),
    "涉赌": ("crime", "fund"),
    "涉黄": ("crime",),
    "涉毒": ("crime",),
    "涉枪": ("crime",),
    "涉盗窃": ("crime",),
    "涉危险驾驶": ("crime",),
    "涉未成年人": ("crime",),
    "电诈黑灰产": ("crime", "fund"),
    "社会关系": ("social",),
    "场所轨迹": ("place",),
    "账号归属": ("asset",),
    "可疑应用": ("asset",),
    "主体身份": ("asset",),
    "串并比对": ("other",),
    "数据质量": ("other",),
    "核查排除": ("other",),
    "复核纠正": ("other",),
    "其他": ("other",),
}

# 自由文本补充：存量线索有不小一部分 type 没走归一枚举（历史直写），
# 靠 what/violation 关键词兜住维度，避免「只看资金流」时整片空白。
_GRAPH_KIND_KEYWORDS = (
    ("fund", ("转账", "汇款", "红包", "收款", "付款", "提现", "充值", "收款码",
              "跑分", "洗钱", "走账", "资金", "金额", "赌资", "分成", "佣金",
              "保证金", "押金", "定金", "介绍费", "车费", "零钱")),
    ("crime", ("赌", "色情", "淫秽", "卖淫", "嫖", "招嫖", "毒品", "冰毒",
               "诈骗", "刷单", "引流", "拐卖", "未成年", "枪", "盗窃", "裸聊")),
    ("social", ("聊天", "群聊", "群组", "好友", "私聊", "朋友圈", "动态", "会话",
                "社交", "名片", "拉群")),
    ("call", ("通话", "电话", "拨打", "来电", "短信", "未接", "彩信")),
    ("place", ("定位", "轨迹", "基站", "落脚", "住宿", "酒店", "宾馆", "到访",
               "出行", "打车", "地址", "场所", "wi-fi", "wifi", "gps")),
    ("asset", ("账号", "账户", "注册", "登录", "绑定", "实名", "wxid", "小号",
               "多开", "设备", "imei", "mac", "安装", "应用", "验证码")),
)
# 金额写法：「20 元」「3.5万」「1,000块」——只在 fund 上兜底，避免「元」误伤。
_AMOUNT_RE = re.compile(r"\d[\d,\.]*\s*(?:元|万|块)")

_SUSPICION_RANK = {"direct": 3, "suspicious": 2, "background": 1, "process": 0}

# 证据等级（clues.evidence_grade）强弱序：边取所涉线索的最高档（W1.4）。
# 「低可信·无直接佐证」不在表里——它比缺省还弱，不参与竞争，兜底为空串
# （前端据此显示「未标注」，而不是把低可信冒充成已评级）。
_GRADE_RANK = {"高可信": 3, "较高可信": 2, "间接可信": 1}


def _grade_better(candidate: str, current: str) -> bool:
    return _GRADE_RANK.get(str(candidate or ""), 0) > _GRADE_RANK.get(str(current or ""), 0)


def _graph_kinds_of(clue_type: str, text: str) -> list:
    """关系维度 for one clue: normalised type first, keywords as fallback."""
    kinds: list = []

    def add(kind: str) -> None:
        if kind not in kinds:
            kinds.append(kind)

    ctype = str(clue_type or "").strip()
    for kind in _GRAPH_KIND_BY_TYPE.get(ctype, ()):
        add(kind)
    haystack = f"{ctype} {text}".lower()
    for kind, words in _GRAPH_KIND_KEYWORDS:
        for word in words:
            if word in haystack:
                add(kind)
                break
    if _AMOUNT_RE.search(str(text or "")):
        add("fund")
    if not kinds:
        add("other")
    return kinds


def _graph_role_of(label: str, anchors: list) -> str:
    """Coarse subject role for card styling.

    W1.1：从 owner / person / group / account 扩到带 device——「设备/手机/IMEI」
    在办案里是独立一类（同一台机器换卡后仍要能追），从前一律画成人形卡片，
    图上分不出"这是个人还是台机器"。
    判定顺序按"越具体越优先"：设备 > 群 > 账号 > 人。机主仍由 owner 覆盖。
    """
    text = str(label or "")
    if any(word in text for word in ("本机", "机主", "本人", "持有人")):
        return "owner"
    if any(word in text for word in ("设备", "IMEI", "imei", "MAC地址", "mac地址",
                                     "手机", "平板", "电脑", "硬盘", "U盘")):
        return "device"
    if "@chatroom" in text or "群" in text:
        return "group"
    if "账号" in text or "账户" in text or "号码" in text:
        return "account"
    if not anchors and re.fullmatch(r"[A-Za-z0-9_\-]{6,}", text):
        return "account"
    return "person"


def _anchor_of(text: str) -> list:
    """Pull deterministic identity anchors (wxid / phone) out of free text."""
    return sorted(set(_ANCHOR_RE.findall(str(text or ""))))


def _node_note(what: str, violation: str, narrative: str) -> str:
    """主体卡片第三行：这个人"因什么事进来"的一句话。

    取该主体所涉线索里可疑度最高那条的 what（动词短语，本身就是一句话）；
    what 为空才退到 narrative 首句。绝不在这里做二次概括——那是模型干的活，
    拼出来的句子读着像结论、证据里却找不到对应原文。

    图谱是"线索的图"，一个主体可能牵涉很多事，所以只存一句、存最重的那句：
    卡片是入口，完整叙述在右侧抽屉里。
    """
    text = str(what or "").strip()
    if not text:
        body = re.sub(r"\s+", " ", str(narrative or "")).strip()
        cut = re.split(r"[。！？!?\n]", body, maxsplit=1)[0].strip()
        text = cut
    if not text:
        return ""
    text = re.sub(r"^(其|该|此人|本人)", "", text).strip("，,。；; ")
    return text[:42]



# label 归一化的修饰词黑名单：出现在 2-4 字汉字段里就跳过（不是人名）。
# 叙述前缀：「本机持有人韦石涛」里的定语。按长度从长到短剥，剥到不再命中为止
# ——「本机持有人韦石涛」要剥两轮（本机 → 持有人）才剩人名。
_LABEL_PREFIXES = (
    "检材持有人", "本机持有人", "手机持有人", "实际使用人", "实际持有人",
    "检材使用人", "接收方", "被核查人", "另一检材持有人",
    "持有人", "使用人", "本机", "检材", "被核查", "关联", "另一",
    "持有", "使用", "机主", "未知主体",
)
# 尾部修饰：「微信ttyy928L使用人」的「使用人」。
_LABEL_SUFFIXES = ("使用人", "持有人", "所有者")
# 切分留下的接缝字：只清**开头**。清末尾会把名字最后那个字吃掉
# （「微信ttyy928L使用人」被 strip 成「…使用」，后缀就再也匹配不上了）。
_LABEL_LEAD_SEAMS = "人的为是：:、，, 「」“”\"'（()[]【】 "


def _normalize_label(label: str) -> str:
    """Strip narrator prefixes ("检材持有人韦石涛" → "韦石涛") for merging.

    LLM 写 who 时带各种定语，同一人散成多个 label（图谱上就成两个点）。旧实现
    用正则猜"第一个像人名的 2-4 字词组"，切点常常落在词中间——「本机持有人
    韦石涛」会切成「人韦石涛」。改成确定性的**词表剥离**：前缀按长度倒序反复
    剥，再剥尾部修饰，最后清开头的接缝字。
    """
    original = str(label or "").strip()
    if not original:
        return original
    text = _lstrip_seams(original)
    changed = True
    while changed:
        changed = False
        for prefix in _LABEL_PREFIXES:
            if text.startswith(prefix) and len(text) > len(prefix) + 1:
                text = _lstrip_seams(text[len(prefix):])
                changed = True
                break
    for suffix in _LABEL_SUFFIXES:
        if text.endswith(suffix) and len(text) > len(suffix) + 1:
            text = text[:-len(suffix)]
            break
    # 兜底：剥完仍以连接字开头（「人韦石涛」这种历史写法），去掉首字。
    stripped = _lstrip_seams(text)
    return stripped or original


def _lstrip_seams(text: str) -> str:
    """Drop leading punctuation / connector characters left by a prefix cut."""
    out = str(text or "")
    while out and out[0] in _LABEL_LEAD_SEAMS:
        out = out[1:]
    return out.strip()


def _multi_subject_hint(who: str, with_whom: str) -> str:
    """Catch a `who` that still holds two subjects — a wording guard, not a gate.

    Only fires when `who` visibly joins names with 与/及/、 **and** with_whom is
    empty: that is exactly the shape that makes the relationship graph draw two
    people as one node. A single-subject clue never matches, so the hint cannot
    pressure the model into inventing a counterpart for records that genuinely
    have only one party — which is why with_whom is deliberately NOT part of
    clue_missing_elements.
    """
    if str(with_whom or "").strip():
        return ""
    text = str(who or "").strip()
    if not re.search(r"[与及]|、", text):
        return ""
    return ("who looks like it holds more than one subject: keep ONE subject in who "
            "and list the others in with_whom - the relationship graph takes each "
            "subject from one field, so a two-name who becomes a single node")


def _cluster_key_of(finding: dict) -> str:
    """Event cluster key: normalised subject + clue type + date bucket.

    同键线索在线索库渲染为同一「事件簇」（簇头=最高可信度，其余是佐证）。
    主体或日期缺失返回空串——不可分性的条目保持独立，不硬聚。
    """
    who = str(finding.get("who") or "").strip()
    # 括注是身份说明（「机主（微信 Gjy100428，桂林瓦窑）」），不是主体名的一部分。
    # 直接归一会把「机主（微信 Gjy100428，桂林瓦窑）」整串当主体，同一人换个括注
    # 就换一簇；实测得到的键是「微信 Gjy100428，桂林瓦窑）|涉故意伤害|2026-06-07」，
    # 后半截括号还留在里面。先取括号前再归一，与 _report_subject_label 同一口径。
    subject = _normalize_label(re.split(r"[（(]", who)[0]) if who else ""
    if not subject:
        return ""
    date_match = re.search(
        r"(20\d{2}-\d{2}-\d{2})",
        f"{finding.get('when') or ''} {finding.get('evidence') or ''}")
    if date_match is None:
        return ""
    clue_type = str(finding.get("type") or "其他")
    return f"{subject}|{clue_type}|{date_match.group(1)}"


# ── 主体合法性：不是人的串不许进图 ──────────────────────────────────────────
# 「取证检材」是三台设备加三个人名的集合，「接收方宋金木/韦老成」是一份名单。
# 从前它们各自被当成"一个人"落在图上：卡片写着名字，点开却是一个集合，两个
# 真主体反而被并进这一个人里。判定放在解析出口，拦下整串；真人和无锚昵称
# （「半夜游侠」这种只有昵称的嫌疑人）照旧放行。
_SUBJECT_ROLE_PREFIX_RE = re.compile(
    r"^(?:接收方|发送方|收件方|寄件方|付款方|收款方|转出方|转入方|"
    r"对方|另一方|名单|清单|相关人|同行人|同案人|联系人)[:：\s]*")
_SUBJECT_THING_RE = re.compile(
    r"(检材|送检|取证|样本|硬盘|U\s?盘|存储卡|手机|平板|电脑|设备|"
    r"银行卡|账本|笔记本|电脑主机)")
_SUBJECT_LIST_SEP_RE = re.compile(r"[/／]")
# 「伤者身份未载明」「对面人员名单未载明」：字段值写的是"没查到什么"，
# 不是一个人的名字。这类串落成节点，卡片点开只有一句"未载明"。
_SUBJECT_UNKNOWN_RE = re.compile(
    r"(未载明|未明确|未查明|未核实|无法核实|不详|待查|不明|暂无|待核实)")
# 被切碎的残片：「及朋友」「与A-怕她伤鑫」——切分符把半句话留在了行首。
_SUBJECT_FRAGMENT_RE = re.compile(r"^[及与和、，]")
# 泛称：办案里指"某一类人"，画成节点等于给每个案件加一个"其他人"。
_SUBJECT_GENERIC = {"各线对手方", "对手方", "关联人", "对方人员", "其他人员",
                    "相关人员", "同案人", "同伙", "作案人", "嫌疑人", "被害人",
                    "受害人", "机主亲友", "群内成员", "未知人员"}
_NAMEISH_RE = re.compile(r"^[\u4e00-\u9fa5·]{2,6}$")
# 名单里每一段的形态：「韦老成」或「韦老成两台机主」。只剥尾部的量词+角色，
# 不动名字本身——「再睡一秒分别通报」剩的"通报"不是量词，所以拆不动。
_NAME_HEAD_RE = re.compile(
    r"^([\u4e00-\u9fa5·]{2,6}?)(?:两|三|四|五|几)?(?:台|部|个)?"
    r"(?:机主|设备|手机|电脑|人员|账号|微信|QQ)?$")


def _name_head(piece: str) -> str:
    """「韦老成两台机主」→「韦老成」；「接收方宋金木」→「宋金木」；不成形态返回空串。"""
    text = _SUBJECT_ROLE_PREFIX_RE.sub("", str(piece or "").strip()).strip()
    match = _NAME_HEAD_RE.match(text)
    return match.group(1) if match else ""


def _subject_is_noise(label: str, segment: str, anchors: list) -> bool:
    """True when this cell is not a person and must not become a graph node.

    三条判据都只在"没有身份锚"时生效：带 wxid/手机号的串一律放行——锚已经
    证明它是一个可核验实体，宁可多一个点，也不要被正则误伤拦掉真人。
    """
    text = str(label or "").strip()
    if not text:
        return True
    if anchors:
        return False
    # 泛称与"未载明"族：写的是"没查到什么"，不是一个人的名字。
    if text in _SUBJECT_GENERIC:
        return True
    if _SUBJECT_UNKNOWN_RE.search(text):
        return True
    # 切分残留的残片（「及朋友」「与A-怕她伤鑫」）。
    if _SUBJECT_FRAGMENT_RE.match(text):
        return True
    # 角色前缀 + 名单（「接收方宋金木/韦老成」）本身就是一份清单，不是某个人。
    if _SUBJECT_ROLE_PREFIX_RE.match(text) and _SUBJECT_LIST_SEP_RE.search(text):
        return True
    # 物证/设备（「取证检材」）。带锚的设备（「手机 159…」）已在上面放行。
    if _SUBJECT_THING_RE.search(text):
        return True
    # 斜杠两侧是一句话而不是两个人（「再睡一秒分别通报/放话」）：能按人名拆的
    # 交给 _graph_filter_subjects 拆，这里只拦拆不动的。
    if _SUBJECT_LIST_SEP_RE.search(text):
        pieces = [p for p in _SUBJECT_LIST_SEP_RE.split(text) if p.strip()]
        if any(len(p) > 6 for p in pieces):
            return True
    # 整句被当成主体：无括注且 12 字以上。"机主与梦泪与朋友一同前往"正好踩线，
    # 而真名（含少数民族名 10 字）够不到，阈值定在这里不误伤。
    if len(text) >= 12 and not re.search(r"[（(]", str(segment or "")):
        return True
    return False


def _graph_filter_subjects(subs: list, dropped: list) -> list:
    """Drop non-person cells; split compound names like「宋金木/韦老成」into two."""
    kept = []
    for label, segment in subs:
        anchors = _anchor_of(label) or _anchor_of(segment)
        # 先试着按人名拆（「宋金木/韦老成两台机主」其实是两个人），拆得动就
        # 拆，拆不动再判噪声。「陈四华/黄艳」这类带锚的不拆：那更可能是同一
        # 个人的两个账号。
        if not anchors and _SUBJECT_LIST_SEP_RE.search(label):
            pieces = [p.strip() for p in _SUBJECT_LIST_SEP_RE.split(label) if p.strip()]
            heads = [_name_head(p) for p in pieces]
            if len(heads) >= 2 and all(heads):
                for head in heads:
                    kept.append((head, segment))
                continue
        if _subject_is_noise(label, segment, anchors):
            if len(dropped) < 50 and label not in dropped:
                dropped.append(label)
            continue
        kept.append((label, segment))
    return kept


# ── 证据级接触边 ────────────────────────────────────────────────────────────
# 共现边只说明"两个主体在同一段叙述里被一起提到"，强度与侦查价值都有限。
# 聊天记录自带会话结构，据此可以判定两人是否真的直接对话、或同处一个群——
# 这是可回查原文的事实，不是模型叙述，因此单独成一档。
_CHAT_MODULE_PRIVATE = "020500"   # 私聊：B040003=机主账号，B060002=对方账号
_CHAT_MODULE_GROUP = "020600"     # 群聊：B040017=群 id，B040024=群名，B060002=本条发送者
_GRAPH_MAX_SESSION_MEMBERS = 12   # 同群两两成边的成员上限，防组合爆炸

# 边档强弱：接触（有记录）> 共现（同一段叙述）> 推断（模型推演）。合并同一条
# 边时只升不降，且档位决定前端文案——推演边绝不能读起来像证据。
_GRAPH_TIER_RANK = {"contact": 3, "sessions": 3, "co-occur": 2, "inference": 1}


def _graph_session_of(col_values, module_code):
    """(session_key, members, channel, channel_name) for one chat record, else None.

    session_key 有意不含检材 id：同一个群号/同一对账号在不同检材里出现时应当
    合并——两个包各自导出却进了同一个群，本身就是最强的一条关联。
    不认识的模块返回 None：宁可不建边，也不按猜测的字段位硬套。
    """
    mc = str(module_code or "").strip()
    if mc not in (_CHAT_MODULE_PRIVATE, _CHAT_MODULE_GROUP):
        return None
    try:
        cv = json.loads(col_values or "{}")
    except Exception:
        return None
    if not isinstance(cv, dict):
        return None

    def _val(name: str) -> str:
        text = str(cv.get(name) or "").strip()
        return "" if text.lower() in ("none", "null", "nan") else text

    owner = _val("B040003")
    peer = _val("B060002") or _val("B060004")
    if mc == _CHAT_MODULE_GROUP:
        group = _val("B040017")
        if not group:
            return None
        members = {a for a in (owner, peer) if a}
        if not members:
            return None
        return ("group:" + group, members, "group", _val("B040024"))
    if not owner or not peer or owner == peer:
        return None
    members = {owner, peer}
    return ("pair:" + "|".join(sorted(members)), members, "private", "")


def _graph_subjects(cell: str) -> list:
    """Split one who/with_whom cell into `(label, segment)` pairs.

    The segment keeps the subject's own parenthetical text, so an identity anchor
    is looked up **within that subject's own wording**. Searching the whole cell
    (or the whole row) instead merged bystanders into whoever was mentioned
    first: 「好友“🍑”（LJinYi1229）」 sat next to a wxid in the same row and got
    absorbed into that wxid's node.
    """
    out: list = []
    for part in re.split(r"[；;、\n]+", str(cell or "")):
        part = part.strip()
        if not part or part in _GRAPH_NOISE:
            continue
        # 括号可能是配对或只有右半边（截断的 who 单元格），两侧都切。
        label = re.split(r"[（()）]", part)[0].strip()
        label = re.split(r"[，,]", label)[0].strip()
        # 「将军等」「用户880 等」：前面那个人是真主体，"等"只是"还有其他"。
        # 只在"等"收尾或后接数量词时剥——「等风来」这类昵称不能动。
        label = re.sub(r"等(?=$|\s*\d|人)", "", label).strip()
        label = re.sub(r"(?<=[0-9A-Za-z])等.*$", "", label).strip()
        if len(label) < 2 or label in _GRAPH_NOISE or label in ("未明确", "群成员", "好友", "对方"):
            continue
        out.append((_normalize_label(label), part))
    return out


def _label_rank(label: str) -> int:
    """How much a label looks like a human name; the node keeps the best one.

    「韦石涛（微信小号 wxid_…）」和「微信账号wxid_…」会因锚归并成同一节点，
    卡片标题该写人名而不是半截账号串。
    """
    text = str(label or "")
    if re.fullmatch(r"[\u4e00-\u9fa5·]{2,4}", text):
        return 3
    if re.fullmatch(r"[\u4e00-\u9fa5]{2,8}", text):
        return 2
    if re.fullmatch(r"1[3-9]\d{9}", text):
        return 1
    return 0


# 主体名前面的平台/账号修饰（「微信主号ttyy928L」=「微信ttyy928L」=「ttyy928L」）。
# 只在回并比较时剥，展示仍用原文——剥离会吃掉「微信群」这类真主体。
# 「快手号X」与「快手账号X」必须归并（实测同账号两种写法各占一个图谱点），
# 所以「号」单独列一个分支；「即时通讯」是短信/通联线索里最常见的平台写法。
_ALIAS_PREFIX_RE = re.compile(
    r"^(?:即时通讯|微信|WeChat|wechat|QQ|qq|快手|抖音|支付宝|Telegram)?(?:主号|小号|账号|账户|号|好友|群组|群)?")


def _graph_alias_key(label: str) -> str:
    """Normalised identity key used to merge the same subject written two ways."""
    text = _normalize_label(str(label or "")).strip()
    text = _ALIAS_PREFIX_RE.sub("", text)
    return text.strip(" “”\"'「」『』（）()[]【】·・:：")


def _op_graph(req: dict) -> dict:
    """Relationship graph over the checked tasks, memoized per task set.

    Building it re-reads the whole clue library of every package (271 nodes /
    359 edges here); it only changes when a clue does, and the panel refetches
    it on each scope change and each reopen.
    """
    task_ids = sorted(str(t) for t in (req.get("taskIds") or [])
                      if _task_db_path(str(t)).exists())
    if not task_ids:
        raise _Err("invalid_request", "taskIds is required (at least one prepared task)")
    return _cached(task_ids, "graph:" + ",".join(task_ids), lambda: _build_graph(req))


def _build_graph(req: dict) -> dict:
    """Relationship graph over one case's checked tasks (P2).

    逐包读线索的 who/with_whom/violation，聚合成节点-边图；身份锚（wxid/手机号）
    跨包精确归并同一主体，归并处生成「跨包共现」边。确定性规则，不臆造关联：
    姓名相同只提示（same_name_hint）不合并。

    每条边带 `kinds`（关系维度：fund/crime/social/call/place/asset/other），前端
    据此切分面视图（只看资金流等）；节点带 `clue_refs`，点开主体时按 (检材,id)
    回取几条线索，不再整表拉 500 条本地过滤（多检材场景还会张冠李戴）。
    """
    import json as _json
    task_ids = [str(t) for t in (req.get("taskIds") or []) if _task_db_path(str(t)).exists()]
    if not task_ids:
        raise _Err("invalid_request", "taskIds is required (at least one prepared task)")

    # node key → 聚合态。key 二选一：anchor:xxx（有锚）或 name:标签（无锚）。
    nodes: dict = {}
    edges: dict = {}
    # anchor → node key（锚归并表）
    anchor_map: dict = {}
    same_name: dict = {}

    def node_key_for(label: str, anchors: list) -> str:
        # 锚归并优先：任一锚已归属某节点 → 归它。
        for a in anchors:
            if a in anchor_map:
                return anchor_map[a]
        if anchors:
            return f"anchor:{anchors[0]}"
        # 无锚同名归并（单包内同名几乎必为同一人）：已存在同名节点 → 归它。
        # 多包场景下同名只提示（same_name），不跨包合并。
        return f"name:{label}"

    def node_for(label: str, anchors: list) -> dict:
        key = node_key_for(label, anchors)
        node = nodes.get(key)
        if node is None:
            node = nodes[key] = {
                "key": key, "label": label, "type": "person",
                "tasks": [], "clue_count": 0, "anchors": anchors[:3],
                "suspicion_top": "", "kinds": [], "aliases": [],
                "role": _graph_role_of(label, anchors),
                "_refs": [], "_seen": set(),
                # 卡片第三行的一句话：取该主体最重的那条线索的 what。
                "_note": "", "_note_rank": -1,
            }
        for a in anchors:
            anchor_map.setdefault(a, key)
        # 同一主体在别处的写法（「韦石涛」/「检材持有人韦石涛」）留成别名，
        # 卡片上写「又称」比强行合并更容易让人确认是不是同一个人。
        # 同时保留最像人名的那一版当标题（账号串 vs 人名）。
        if label != node["label"]:
            if _label_rank(label) > _label_rank(node["label"]):
                if node["label"] not in node["aliases"] and len(node["aliases"]) < 4:
                    node["aliases"].append(node["label"])
                node["label"] = label
            elif label not in node["aliases"] and len(node["aliases"]) < 4:
                node["aliases"].append(label)
        return node

    clue_total = 0
    # 证据级接触边：会话结构先按账号收集，等主体的身份锚对上账号后再登记持有人。
    rec_sessions: dict = {}   # record id → session key
    sessions: dict = {}       # session key → {accounts, channel, name, owners}
    dropped_subjects: list = []   # 被拦下的非人串（诊断用，回传给调用方核对）
    for tid in task_ids:
        conn = sqlite3.connect(str(_task_db_path(tid)))
        try:
            rows = conn.execute(
                "SELECT id, type, evidence, evidence_grade, record_ids, extra, source "
                "FROM clues").fetchall()
            # W1.2 线索时间：clues 自己没有时间列，时间在它引用的原始记录上。
            # records.occur_ts 是绝对 Unix 秒（UTC 锚点），跨检材可比；occur_local
            # 是本地可读串，直接拿来展示。只按被引用的 id 批量反查，不做全表扫描。
            wanted: set = set()
            for row in rows:
                raw = row[4]
                if not raw:
                    continue
                try:
                    refs_raw = _json.loads(raw)
                except Exception:
                    continue
                if isinstance(refs_raw, list):
                    for rid in refs_raw:
                        if isinstance(rid, (str, int)):
                            wanted.add(str(rid))
            stamps: dict = {}
            # 同一批反查顺带取会话结构（证据级接触边要用），不另起一次全表扫描。
            wanted_list = sorted(wanted)
            for start in range(0, len(wanted_list), 800):
                chunk = wanted_list[start:start + 800]
                ph = ",".join("?" * len(chunk))
                for rid, ots, olocal, mc, cv in conn.execute(
                        f"SELECT id, occur_ts, occur_local, module_code, col_values "
                        f"FROM records WHERE id IN ({ph})",
                        chunk):
                    if ots is not None:
                        stamps[str(rid)] = (float(ots), str(olocal or ""))
                    sess = _graph_session_of(cv, mc)
                    if sess is None:
                        continue
                    skey, accounts, channel, sname = sess
                    rec_sessions[str(rid)] = skey
                    slot = sessions.get(skey)
                    if slot is None:
                        slot = sessions[skey] = {
                            "accounts": set(), "channel": channel,
                            "name": sname, "owners": {}, "refs": [],
                        }
                    slot["accounts"].update(accounts)
                    slot["refs"].append({"task": tid, "record": str(rid)})
        finally:
            conn.close()
        for cid, ctype, evidence, grade, rec_json, extra, src in rows:
            try:
                em = _json.loads(extra or "{}")
            except Exception:
                em = {}
            if not isinstance(em, dict):
                em = {}
            # 待核查观察（引擎无锚降级条目）不进图谱：没有 record_ids，who/
            # with_whom 全是模型叙述，落进来只会虚增「身份未落地」主体与孤点。
            if em.get("unanchored_observation"):
                continue
            # 推断条目（claim_type=INFERENCE）从前整条跳过，等于把"模型推演出来的
            # 同案关系"从图上抹掉，图只长得出一条没边的线。现在放行，但整条线索
            # 降为推断档：边标 tier=inference、前端虚线弱化，绝不当证据呈现。
            is_inference = em.get("claim_type") == "INFERENCE"
            who = str(em.get("who") or "")
            whom = str(em.get("with_whom") or "")
            what = str(em.get("what") or "")
            violation = str(em.get("violation") or "")
            suspicion = str(em.get("suspicion") or "")
            narrative = re.sub(r"\s+", " ", str(em.get("narrative") or evidence or "")).strip()
            # 一条线索的时间 = 它引用的记录里最早的那个（同一线索的多条记录通常
            # 是同一件事在不同模块的落地）。取不到就留空，不拿线索写入时间冒充。
            clue_stamp = None
            ref_ids: list = []
            if rec_json:
                try:
                    refs_list = _json.loads(rec_json)
                except Exception:
                    refs_list = []
                if isinstance(refs_list, list):
                    ref_ids = [str(r) for r in refs_list if isinstance(r, (str, int))]
                    picked = [stamps[r] for r in ref_ids if r in stamps]
                    if picked:
                        clue_stamp = min(picked, key=lambda pair: pair[0])
            who_subs = _graph_filter_subjects(_graph_subjects(who), dropped_subjects)
            whom_subs = _graph_filter_subjects(_graph_subjects(whom), dropped_subjects)
            if not who_subs and not whom_subs:
                continue
            clue_total += 1
            kinds = _graph_kinds_of(ctype, " ".join([str(ctype or ""), what, violation, narrative]))
            # with_whom 没有可解析主体时，只落节点不落边。
            for label, segment in who_subs + whom_subs:
                # 锚只在这一主体自己的措辞里找（括号里的手机号/wxid），
                # 不拿整行文本兜底——那会把旁观者并进首个主体。
                anchors = _anchor_of(label) or _anchor_of(segment)
                node = node_for(label, anchors)
                # 证据级接触边取证：这个主体的锚出现在某条被引用记录的会话
                # 成员里 → 它确实处在该会话中，登记为该会话的持有人。只在有锚
                # 时登记：无锚昵称没法证明"群里的 wxid_x 就是这个人"，猜不得。
                if anchors and ref_ids:
                    for rid in ref_ids:
                        skey = rec_sessions.get(rid)
                        if skey is None:
                            continue
                        slot = sessions.get(skey)
                        if slot is not None and any(a in slot["accounts"] for a in anchors):
                            slot["owners"].setdefault(node["key"], label)
                if tid not in node["tasks"]:
                    node["tasks"].append(tid)
                seen = (tid, int(cid))
                if seen not in node["_seen"]:
                    node["_seen"].add(seen)
                    node["clue_count"] += 1
                    if len(node["_refs"]) < 20:
                        node["_refs"].append({"task": tid, "id": int(cid)})
                for kind in kinds:
                    if kind not in node["kinds"]:
                        node["kinds"].append(kind)
                if _SUSPICION_RANK.get(suspicion, 0) > _SUSPICION_RANK.get(node["suspicion_top"], 0):
                    node["suspicion_top"] = suspicion
                # 卡片一句话：只在可疑度更高时才重算（rank 最多升 3 次，
                # 避免对每条线索都跑一遍正则）。
                note_rank = _SUSPICION_RANK.get(suspicion, 0)
                if note_rank > node["_note_rank"]:
                    note_text = _node_note(what, violation, narrative)
                    if note_text:
                        node["_note"] = note_text
                        node["_note_rank"] = note_rank
            # 关系边：who → whom（有向配对计数聚合，方向即资金/联络流向）。
            if whom_subs:
                # 资金口径看行为词，不再要求 suspicion=direct（分级是价值判断，
                # 维度是事实归类，二者不该绑死）。
                fund_move = any(
                    word in f"{what} {violation}"
                    for word in ("转账", "红包", "收款", "付款", "汇款", "提现", "充值"))
                edge_type = "transfer" if (fund_move and "fund" in kinds) else "co-occur"
                # 档位与关系性质分开存：type 说"是什么关系"（资金/共现），
                # tier 说"凭什么这么说"（有记录/同叙述/推演）。前端两个都要。
                edge_tier = "inference" if is_inference else "co-occur"
                for wl, wl_segment in who_subs:
                    for wr, wr_segment in whom_subs:
                        if wl == wr:
                            continue
                        left = node_for(wl, _anchor_of(wl) or _anchor_of(wl_segment))
                        right = node_for(wr, _anchor_of(wr) or _anchor_of(wr_segment))
                        if left["key"] == right["key"]:
                            continue
                        # W1.3：一对人只画一条关系。旧实现 A→B 与 B→A 各存一条，
                        # 图上两条弧叠在一起，一条真实关系看着像两条。方向不丢：
                        # _ab/_ba 各记次数，最后归成 dir（both/ab/ba）给箭头用。
                        pair = (left["key"], right["key"])
                        ek = pair if pair[0] <= pair[1] else (pair[1], pair[0])
                        edge = edges.get(ek)
                        if edge is None:
                            edge = edges[ek] = {
                                "a": ek[0], "b": ek[1], "type": edge_type,
                                "weight": 0, "clue_ids": [], "tasks": [],
                                "kinds": [], "suspicion": "",
                                # W13.4：摘录从 160 字放宽到 600，前端按句截断并支持
                                # 展开；160 字常在句子中间断掉，抄进报告读不通。
                                "sample": narrative[:600],
                                "grade": "",
                                "tier": edge_tier,
                                "channels": [],
                                "_ab": 0, "_ba": 0,
                                "_first": None, "_last": None,
                                "_sources": set(),
                            }
                        if edge_type == "transfer":
                            edge["type"] = "transfer"
                        if _GRAPH_TIER_RANK.get(edge_tier, 0) > \
                                _GRAPH_TIER_RANK.get(str(edge.get("tier") or ""), 0):
                            edge["tier"] = edge_tier
                        edge["weight"] += 1
                        if pair == ek:
                            edge["_ab"] += 1
                        else:
                            edge["_ba"] += 1
                        # W1.2：边的时间取所涉线索的 min/max；一条都没有就留空。
                        if clue_stamp is not None:
                            if edge["_first"] is None or clue_stamp[0] < edge["_first"][0]:
                                edge["_first"] = clue_stamp
                            if edge["_last"] is None or clue_stamp[0] > edge["_last"][0]:
                                edge["_last"] = clue_stamp
                        if _grade_better(str(grade or ""), edge["grade"]):
                            edge["grade"] = str(grade or "")
                        edge["_sources"].add(f"{tid}:{src or ''}")
                        if len(edge["clue_ids"]) < 8 and int(cid) not in edge["clue_ids"]:
                            edge["clue_ids"].append(int(cid))
                        if tid not in edge["tasks"]:
                            edge["tasks"].append(tid)
                        for kind in kinds:
                            if kind not in edge["kinds"]:
                                edge["kinds"].append(kind)
                        if _SUSPICION_RANK.get(suspicion, 0) > _SUSPICION_RANK.get(edge["suspicion"], 0):
                            edge["suspicion"] = suspicion
            # 同名提示：无锚同名出现在多包 → 提示但不合并。
            if len(task_ids) > 1:
                for label, segment in who_subs:
                    if _anchor_of(label) or _anchor_of(segment):
                        continue
                    same_name.setdefault(label, set()).add(tid)

    # ── 同人回并：锚节点 ↔ 无锚同名节点 ──────────────────────────────────────
    # who 有时写「韦石涛（wxid_…）」有时只写「韦石涛」：前者建了 anchor 节点，
    # 后者建了 name 节点，同一个人被拆成两个点（一边 131 条一边 59 条），图上
    # 看着像两个嫌疑人。两版出现在同一段落里，不存在同名歧义，并回去。
    remap: dict = {}

    def absorb(dead_key: str, host_key: str) -> None:
        """Merge one node into another (same person written two ways)."""
        dead = nodes.get(dead_key)
        host = nodes.get(host_key)
        if dead is None or host is None or dead is host or dead_key in remap:
            return
        remap[dead_key] = host_key
        for text in [dead["label"], *dead["aliases"]]:
            if text != host["label"] and text not in host["aliases"] and len(host["aliases"]) < 6:
                host["aliases"].append(text)
        if _label_rank(dead["label"]) > _label_rank(host["label"]):
            if host["label"] not in host["aliases"] and len(host["aliases"]) < 6:
                host["aliases"].append(host["label"])
            host["label"] = dead["label"]
        for tid in dead["tasks"]:
            if tid not in host["tasks"]:
                host["tasks"].append(tid)
        host["clue_count"] += dead["clue_count"]
        for seen in dead["_seen"]:
            if seen not in host["_seen"]:
                host["_seen"].add(seen)
                if len(host["_refs"]) < 20:
                    host["_refs"].append({"task": seen[0], "id": seen[1]})
        for kind in dead["kinds"]:
            if kind not in host["kinds"]:
                host["kinds"].append(kind)
        if _SUSPICION_RANK.get(dead["suspicion_top"], 0) > _SUSPICION_RANK.get(host["suspicion_top"], 0):
            host["suspicion_top"] = dead["suspicion_top"]
        for anchor in dead["anchors"]:
            if anchor not in host["anchors"] and len(host["anchors"]) < 3:
                host["anchors"].append(anchor)
        nodes.pop(dead_key, None)

    # 第一轮：锚节点的标题/别名正好是某个无锚节点的名字。
    for key, node in list(nodes.items()):
        if not key.startswith("anchor:"):
            continue
        for alias in [node["label"], *node["aliases"]]:
            other_key = f"name:{alias}"
            if other_key in nodes and other_key != key:
                absorb(other_key, key)

    # 第二轮：写法差异归一后同名（「微信主号ttyy928L」/「微信ttyy928L」）。
    buckets: dict = {}
    for key, node in nodes.items():
        for text in [node["label"], *node["aliases"]]:
            alias_key = _graph_alias_key(text)
            if len(alias_key) < 2:
                continue
            buckets.setdefault(alias_key, set()).add(key)
    for keys in buckets.values():
        if len(keys) < 2:
            continue
        ordered = sorted(
            (k for k in keys if k in nodes),
            key=lambda k: (-nodes[k]["clue_count"], -_label_rank(nodes[k]["label"])),
        )
        if not ordered:
            continue
        host = ordered[0]
        for other in ordered[1:]:
            absorb(other, host)

    def resolve(key: str) -> str:
        seen = key
        for _ in range(8):
            nxt = remap.get(seen)
            if nxt is None:
                return seen
            seen = nxt
        return seen

    if remap:
        merged: dict = {}
        for edge in edges.values():
            left = resolve(edge["a"])
            right = resolve(edge["b"])
            if left == right:
                continue
            # 归并后同一条边可能落到同一对方上，key 必须重新排序，否则
            # (A,B) 与 (B,A) 又会并存——刚合并完又分叉。
            pair = (left, right)
            ek = pair if pair[0] <= pair[1] else (pair[1], pair[0])
            edge["a"], edge["b"] = ek
            target = merged.get(ek)
            if target is None:
                merged[ek] = edge
                continue
            target["weight"] += edge["weight"]
            target["_ab"] = int(target.get("_ab", 0)) + int(edge.get("_ab", 0))
            target["_ba"] = int(target.get("_ba", 0)) + int(edge.get("_ba", 0))
            for slot in ("_first", "_last"):
                cand = edge.get(slot)
                cur = target.get(slot)
                if cand is None:
                    continue
                if cur is None:
                    target[slot] = cand
                elif slot == "_first" and cand[0] < cur[0]:
                    target[slot] = cand
                elif slot == "_last" and cand[0] > cur[0]:
                    target[slot] = cand
            if _grade_better(str(edge.get("grade") or ""), str(target.get("grade") or "")):
                target["grade"] = edge["grade"]
            target["_sources"] = set(target.get("_sources") or set()) | set(edge.get("_sources") or set())
            for cid in edge["clue_ids"]:
                if len(target["clue_ids"]) < 8 and cid not in target["clue_ids"]:
                    target["clue_ids"].append(cid)
            for tid in edge["tasks"]:
                if tid not in target["tasks"]:
                    target["tasks"].append(tid)
            for kind in edge["kinds"]:
                if kind not in target["kinds"]:
                    target["kinds"].append(kind)
            if edge["type"] == "transfer":
                target["type"] = "transfer"
            if _SUSPICION_RANK.get(edge["suspicion"], 0) > \
                    _SUSPICION_RANK.get(target["suspicion"], 0):
                target["suspicion"] = edge["suspicion"]
        edges.clear()
        edges.update(merged)

    # ── 证据级接触边（contact）────────────────────────────────────────────────
    # 放在同人回并之后：节点 key 在这里已被改写过，用旧 key 建边会指向一个已
    # 消失的点，图上一条也画不出来。
    contact_sessions = 0
    for skey, slot in sessions.items():
        owners: dict = {}
        for stale_key, label in slot["owners"].items():
            final_key = resolve(stale_key)
            if final_key in nodes:
                owners.setdefault(final_key, label)
        if len(owners) < 2:
            continue
        # 大群里两两配对会爆炸（12 人 = 66 条边），按线索数截断。
        pairs_src = sorted(owners, key=lambda k: -nodes[k]["clue_count"])
        pairs_src = pairs_src[:_GRAPH_MAX_SESSION_MEMBERS]
        used = False
        for i in range(len(pairs_src)):
            for j in range(i + 1, len(pairs_src)):
                left, right = pairs_src[i], pairs_src[j]
                if left == right:
                    continue
                pair = (left, right) if left <= right else (right, left)
                edge = edges.get(pair)
                if edge is None:
                    edge = edges[pair] = {
                        "a": pair[0], "b": pair[1], "type": "co-occur",
                        "weight": 0, "clue_ids": [], "tasks": [],
                        "kinds": ["social"], "suspicion": "",
                        "sample": "", "grade": "",
                        "tier": "contact", "channels": [],
                        "_ab": 0, "_ba": 0,
                        "_first": None, "_last": None,
                        "_sources": set(),
                    }
                if pair == (left, right):
                    edge["_ab"] += 1
                else:
                    edge["_ba"] += 1
                edge["weight"] += 1
                if _GRAPH_TIER_RANK.get("contact", 0) > \
                        _GRAPH_TIER_RANK.get(str(edge.get("tier") or ""), 0):
                    edge["tier"] = "contact"
                if "social" not in edge["kinds"]:
                    edge["kinds"].append("social")
                chan = str(slot.get("channel") or "")
                if chan and chan not in edge["channels"] and len(edge["channels"]) < 4:
                    edge["channels"].append(chan)
                if not edge.get("sample") and slot.get("name"):
                    edge["sample"] = f"同群：{slot['name']}"
                for ref in slot["refs"][:6]:
                    if ref["task"] not in edge["tasks"]:
                        edge["tasks"].append(ref["task"])
                edge["_sources"].add("session:" + skey)
                used = True
        if used:
            contact_sessions += 1

    # 度数：分面过滤后前端要按「还剩几条边」重排卡片大小，先算好省一轮本地聚合。
    degree: dict = {}
    for edge in edges.values():
        degree[edge["a"]] = degree.get(edge["a"], 0) + 1
        degree[edge["b"]] = degree.get(edge["b"], 0) + 1

    node_list = sorted(nodes.values(), key=lambda n: (-n["clue_count"], -degree.get(n["key"], 0)))
    for n in node_list:
        n["tasks"] = sorted(n["tasks"])
        n["degree"] = degree.get(n["key"], 0)
        n["clue_refs"] = n.pop("_refs")
        n.pop("_seen", None)
        n["kinds"] = [k for k in _GRAPH_KINDS if k in n["kinds"]]
        # 卡片第三行的一句话（"这个人因什么事进来"）。空串表示该主体所涉线索
        # 都没有 what/narrative，前端退化成只显示身份锚，不编造。
        n["note"] = n.pop("_note", "")
        n.pop("_note_rank", None)
        # 标题可能在回并时变过（账号串 → 人名），角色按最终标题重算。
        n["role"] = _graph_role_of(n["label"], n["anchors"])
        if len(n["tasks"]) > 1:
            n["cross_task"] = True
    edge_list = [e for e in edges.values() if e["weight"] >= 1]
    for e in edge_list:
        e["tasks"] = sorted(e["tasks"])
        e["kinds"] = [k for k in _GRAPH_KINDS if k in e["kinds"]]
        # W1.3 方向归并：两个方向都出现过 → both；只有 a→b → ab；只有 b→a → ba。
        # a/b 是字典序排列，所以「ab」的含义是"从字典序靠前的主体指向靠后的"，
        # 前端画箭头前按 dir_count 判断要不要双头，避免把单向资金画成双向。
        ab = int(e.pop("_ab", 0))
        ba = int(e.pop("_ba", 0))
        e["dir"] = "both" if (ab > 0 and ba > 0) else ("ab" if ab > 0 else "ba")
        e["dir_count"] = {"ab": ab, "ba": ba}
        # W1.2：时间只在这个主体对确实带着时间锚时才给；否则空串，前端写「未标注」。
        first = e.pop("_first", None)
        last = e.pop("_last", None)
        e["first_ts"] = round(first[0], 3) if first else None
        e["first_local"] = first[1] if first else ""
        e["last_ts"] = round(last[0], 3) if last else None
        e["last_local"] = last[1] if last else ""
        # W1.4：来源数 = 不同 (检材, 模块) 组合数，不是线索条数——同一条线索被
        # 重复计入会虚抬"多少个来源印证"。
        e["sources"] = len(e.pop("_sources", set()))
        e["grade"] = str(e.get("grade") or "")
        # 档位一定有值：缺省按共现走，前端据此选文案与线型，不能拿到空串。
        if not e.get("tier"):
            e["tier"] = "co-occur"
        e["channels"] = list(e.get("channels") or [])
        if len(e["tasks"]) > 1:
            e["cross_task"] = True
    same_name_hints = [
        {"label": label, "tasks": sorted(ts)}
        for label, ts in same_name.items() if len(ts) > 1
    ][:20]
    return {
        "tasks": sorted(task_ids),
        "nodes": node_list,
        "edges": edge_list,
        "same_name_hints": same_name_hints,
        "merged_anchors": len(anchor_map),
        # 图谱实际收录的线索数（去重后的条目，不含被过滤的待核观察）。
        # 前端「基于 N 条线索」用它，不能用节点 clue_count 求和——同一线索
        # 涉及 3 个主体会在 3 个节点上各记一次，求和等于把数据量吹三倍。
        "total_clues": clue_total,
        # 三档边各多少条：调用方据此判断这批线索的证据密度，不用自己再数。
        "tiers": {
            "contact": sum(1 for e in edge_list if e["tier"] == "contact"),
            "co-occur": sum(1 for e in edge_list if e["tier"] == "co-occur"),
            "inference": sum(1 for e in edge_list if e["tier"] == "inference"),
        },
        "contact_sessions": contact_sessions,
        # 被拦下的非人串（「取证检材」这类）：回传给调用方核对是否误伤。
        "dropped_subjects": dropped_subjects,
        "kinds": [
            {"key": kind, "edges": sum(1 for e in edge_list if kind in e["kinds"])}
            for kind in _GRAPH_KINDS
        ],
    }


# 报告篇幅：事件（簇代表）、主体、证据链各截断到这些条数。报告是给人读的，
# 不是数据库导出——几百行事件的时间线没人看，剩下的留给线索库翻。
_REPORT_EVENT_LIMIT = 30
_REPORT_EVENTS_PER_DAY = 3
# 建链去重的「包含率」阈值：新链线索集与已有链的交集占较短一侧的比例。
# 用包含率不用 Jaccard——小链被大链吃掉时 Jaccard 只有一半，会放行。
_CHAIN_MERGE_COVER = 0.8
_REPORT_SUBJECT_LIMIT = 15
_REPORT_CHAIN_LIMIT = 12

_DATE_RE = re.compile(r"(19|20)\d{2}[-/年]\d{1,2}[-/月]\d{1,2}")


def _report_date_of(text: str) -> str:
    """Pull the first YYYY-MM-DD out of free text (cluster keys end with one)."""
    m = _DATE_RE.search(str(text or ""))
    if m is None:
        return ""
    raw = m.group(0).replace("/", "-").replace("年", "-").replace("月", "-")
    try:
        y, mo, d = (int(p) for p in raw.split("-")[:3])
        return f"{y:04d}-{mo:02d}-{d:02d}"
    except (ValueError, TypeError):
        return ""


def _report_date_ok(date: str) -> bool:
    """Reject dates that cannot be an event date.

    取证数据里两类假日期特别多：出生日期被当成事件时间（2009-07-18），
    以及时间戳溢出/默认值（2038-01-01、1970-01-01）。它们进时间线会
    让「案发时间跨度」看着像 29 年，一眼就不可信。
    """
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", date or "") is None:
        return False
    try:
        y, m, d = (int(part) for part in date.split("-"))
        value = datetime(y, m, d)
    except (ValueError, TypeError):
        return False
    lower = datetime(datetime.now().year - 25, 1, 1)
    upper = datetime(datetime.now().year + 1, 12, 31)
    return lower <= value <= upper


_REPORT_SUBJECT_NOISE = {"未知主体", "群成员", "好友", "对方", "用户", "及群成员", "人员"}


def _report_subject_label(raw: str) -> str:
    """Clean the subject half of a stored cluster key.

    cluster_key 是入库那一刻算的（主体|类型|日期），存量里留着旧归一化的残渣：
    「及群成员」「020500」（字段码）、「未成年持有人」。报告不重写这些数据，
    但正文里别把它们当人名印出来——清成空串，让叙述句子去说明当事主体。
    """
    text = re.split(r"[（(]", _normalize_label(raw))[0].strip()
    if text in _REPORT_SUBJECT_NOISE:
        return ""
    if re.fullmatch(r"[A-Z]?\d{5,}", text):
        return ""
    if text.startswith(("及", "与", "、", "等", "均")):
        return ""
    return text


def _report_date_in_text(date: str, text: str) -> bool:
    """True when this date shows up inside a person description.

    生日是最常见的假事件日期：who 写「韦石涛（2009-07-18 生）」时，抽要素
    那一步很容易把括号里的日期当事件日期，于是 8 条线索全堆在出生那天。
    日期若原样出现在主体描述里，就不当事件日期用。
    """
    if not date or not text:
        return False
    compact = date.replace("-", "")
    year, month, day = date[:4], date[5:7], date[8:10]
    forms = (
        date, date.replace("-", "/"), compact,
        f"{year}年{int(month)}月{int(day)}日", f"{year}年{month}月{day}日",
    )
    return any(form in text for form in forms)


def _report_grade_rank(grade: str) -> int:
    """Rank evidence grades so a cluster keeps its strongest member as its face."""
    text = str(grade or "")
    if "较高" in text or "高" in text:
        return 3
    if "一般" in text or "中" in text:
        return 2
    if "存疑" in text or "低" in text or "待" in text:
        return 1
    return 0


def _op_compose_report(req: dict) -> dict:
    """The review-ready report, memoized per task set.

    Composing it walks every clue of every package twice (subjects, then the
    day timeline: ~370 ms across two packages) and the panel re-reads it on
    each scope change and each reopen, so the answer is kept per version.
    """
    task_ids = sorted(str(t) for t in (req.get("taskIds") or [])
                      if _task_db_path(str(t)).exists())
    if not task_ids:
        raise _Err("invalid_request", "taskIds is required (at least one prepared task)")
    min_grade = str(req.get("min_grade") or "").strip().upper()
    if min_grade not in ("", "AB", "A"):
        raise _Err("invalid_request", "min_grade must be '', 'AB' or 'A'")
    return _cached(task_ids, "report:" + ",".join(task_ids) + ":" + min_grade,
                   lambda: _build_report(req))


def _build_report(req: dict) -> dict:
    """Assemble a review-ready report out of the current clue library.

    不抄引擎那份 `reports/task_X.json`：新流程里分析走宿主 agent，引擎报告
    的 key_findings / investigation_dimensions 基本是空的，照它渲染会出一份
    「没有任何发现」的报告。这里一律由**线索库 + 事件链 + 图谱**重组，措辞
    全部用线索原文（narrative），只做统计和排序，不做推断性改写。

    返回的每一节都能单独渲染，也够拼一份 Markdown：概况、核心主体、关键事件
    （簇代表，按嫌疑与日期排序）、证据链、数据缺口（未复核/无证据/身份未落地/
    未被任何链覆盖）。
    """
    import json as _json
    task_ids = [str(t) for t in (req.get("taskIds") or []) if _task_db_path(str(t)).exists()]
    if not task_ids:
        raise _Err("invalid_request", "taskIds is required (at least one prepared task)")
    # 分级过滤：只让 A/B（或仅 A）级线索进报告。空 = 不过滤（全库）。
    # 只影响报告内容（概况计数/主体/事件/链/缺口），不改库。
    min_grade = str(req.get("min_grade") or "").strip().upper()
    grade_keep: set = set(min_grade) if min_grade in ("A", "AB") else set()

    brief: dict = {}          # (task, clue id) → 摘要，主体的支撑证据从这里取
    clusters: dict = {}       # cluster key → 聚合态
    chain_covered: set = set()  # 被证据链引用过的 (task, clue id)
    tasks_out: list = []
    grade_count: dict = {}
    suspicion_count: dict = {}
    status_count: dict = {}
    type_count: dict = {}
    clue_total = 0
    records_total = 0
    media_pending_total = 0  # 未识别媒体条数：报告要能自证「没看到的媒体有多少」
    chat_orphan_total = 0   # 挂不到任何会话的聊天行：报告要能自证「有多少消息没进会话」
    chat_orphan_apps: dict = {}
    span_from: str = ""
    span_to: str = ""
    low_grade_ids: list = []
    no_evidence_ids: list = []
    unreviewed_ids: list = []
    unanchored_ids: list = []
    chains_out: list = []
    stale_chain_count = 0  # 引用了已失效线索的链数（线索库重建后 id 换号）

    for tid in task_ids:
        db_path = _task_db_path(tid)
        conn = sqlite3.connect(str(db_path))
        try:
            meta: dict = {}
            try:
                row = conn.execute(
                    "SELECT value FROM kv_meta WHERE key='bridge_meta'").fetchone()
                if row is not None:
                    meta = _json.loads(row[0] or "{}")
            except Exception:
                meta = {}
            try:
                records = conn.execute(
                    "SELECT COUNT(*) FROM records WHERE deleted=0").fetchone()[0]
            except Exception:
                records = 0
            try:
                modules = conn.execute(
                    "SELECT COUNT(DISTINCT module_code) FROM records").fetchone()[0]
            except Exception:
                modules = 0
            try:
                from engine import media_digest
                media_cov = _media_progress(media_digest.coverage(conn))
            except Exception:
                media_cov = {}
            try:
                tmin, tmax = conn.execute(
                    "SELECT MIN(occur_ts), MAX(occur_ts) FROM records "
                    "WHERE deleted=0 AND occur_ts BETWEEN ? AND ?",
                    (int(datetime(datetime.now().year - 15, 1, 1).timestamp()),
                     int(datetime.now().timestamp()) + 31536000)).fetchone()
            except Exception:
                tmin, tmax = None, None
            rows = conn.execute(
                "SELECT id, type, evidence_grade, status, extra, evidence FROM clues").fetchall()
            try:
                chain_rows = conn.execute(
                    "SELECT id, title, summary, persons, time_start, time_end, "
                    "confidence, clue_ids, stages FROM event_chains").fetchall()
            except Exception:
                # 旧库没有 stages 列：退回 8 列查询，阶段投影为空。
                try:
                    chain_rows = [(r + (None,)) for r in conn.execute(
                        "SELECT id, title, summary, persons, time_start, time_end, "
                        "confidence, clue_ids FROM event_chains").fetchall()]
                except Exception:
                    chain_rows = []
        finally:
            conn.close()

        def day_of(ts: float | None) -> str:
            if not ts:
                return ""
            try:
                return datetime.fromtimestamp(float(ts)).strftime("%Y-%m-%d")
            except (ValueError, OSError, OverflowError):
                return ""

        kept_ids: set = set()  # 本检材通过分级过滤的线索 id（链过滤要用）
        day_min = day_of(tmin)
        day_max = day_of(tmax)
        if day_min and (span_from == "" or day_min < span_from):
            span_from = day_min
        if day_max and (span_to == "" or day_max > span_to):
            span_to = day_max

        for cid, ctype, grade, status, extra, evidence in rows:
            try:
                em = _json.loads(extra or "{}")
            except Exception:
                em = {}
            if not isinstance(em, dict):
                em = {}
            if grade_keep and str(em.get("quality_grade") or "").upper() not in grade_keep:
                continue
            kept_ids.add(int(cid))
            clue_total += 1
            reason = str(status or "draft")
            status_count[reason] = status_count.get(reason, 0) + 1
            gkey = str(grade or "未评级")
            grade_count[gkey] = grade_count.get(gkey, 0) + 1
            skey = str(em.get("suspicion") or "")
            suspicion_count[skey] = suspicion_count.get(skey, 0) + 1
            tkey = str(ctype or "其他")
            type_count[tkey] = type_count.get(tkey, 0) + 1
            ref = (tid, int(cid))
            narrative = re.sub(r"\s+", " ", str(em.get("narrative") or "")).strip()
            when = str(em.get("when") or "")
            raw_evidence = re.sub(r"\s+", " ", str(evidence or "")).strip()
            brief[ref] = {
                "task": tid, "id": int(cid), "narrative": narrative,
                "grade": gkey, "when": when, "suspicion": skey,
                "what": str(em.get("what") or ""),
                "violation": str(em.get("violation") or ""),
                # 旧格式线索（引擎/问答拆条）只有证据原文，没写要素：报告里
                # 退化成证据摘要，并单独记一笔缺口，不能当成「没发现」。
                "evidence": raw_evidence[:400],
                "structured": bool(em.get("what")),
            }
            if reason == "draft":
                unreviewed_ids.append(ref)
            if em.get("unanchored_observation") or em.get("claim_type") == "INFERENCE":
                # 待核查观察：引擎方向挖掘的推断条目，无锚不可回溯。报告正文
                # （min_grade 过滤）自动排除它们，但作为缺口列出——这正是
                # 「哪里还不确定、可以往哪深挖」的行动指引。
                unanchored_ids.append(ref)
            if _report_grade_rank(gkey) == 1:
                low_grade_ids.append(ref)

            # 事件簇：模型给的 cluster_key（主体|类型|日期）优先；没有就用
            # 主体+类型+日期兜一个，避免老线索全部各自成簇。
            ckey = str(em.get("cluster_key") or "")
            date = _report_date_of(ckey) or _report_date_of(when)
            if not _report_date_ok(date) \
                    or _report_date_in_text(date, str(em.get("who") or "")):
                date = ""
            if not ckey:
                ckey = "|".join([
                    re.split(r"[（(]", str(em.get("who") or "未知主体"))[0].strip() or "未知主体",
                    tkey, date or "无日期",
                ])
            cluster = clusters.get(ckey)
            if cluster is None:
                cluster = clusters[ckey] = {
                    "_key": ckey,
                    "_subject": _report_subject_label(re.split(r"\|", ckey)[0]),
                    "_type": tkey, "date": date, "count": 0,
                    "_rank": (-1, -1, -1), "narrative": "", "grade": "",
                    "structured": False, "suspicion": "", "refs": [], "tasks": [],
                }
            cluster["count"] += 1
            if tid not in cluster["tasks"]:
                cluster["tasks"].append(tid)
            if len(cluster["refs"]) < 6:
                cluster["refs"].append({"task": tid, "id": int(cid)})
            # 簇头：嫌疑最高 → 可信度最高 → 文本最长的那条当代表。
            text = narrative or raw_evidence
            rank = (_SUSPICION_RANK.get(skey, 0), _report_grade_rank(gkey), len(text))
            if rank > cluster["_rank"]:
                cluster["_rank"] = rank
                cluster["narrative"] = text
                cluster["structured"] = bool(narrative)
                cluster["grade"] = gkey
                cluster["suspicion"] = skey or cluster["suspicion"]

        # 本检材现存线索 id：链里指向它们的才是有效引用。线索库被重建过时
        # 旧 id 会整体悬空，链的 clue_count 就成了虚数，报告必须把差额点出来。
        live_ids = {int(row[0]) for row in rows}
        for chain_row in chain_rows:
            # 防御式解包：行可能是 8 列（旧查询回退）或 9 列（带 stages）。
            chain_id, title, summary, persons, t_start, t_end, confidence, clue_ids = chain_row[:8]
            stages_raw = chain_row[8] if len(chain_row) > 8 else None
            try:
                ids = _json.loads(clue_ids or "[]")
            except Exception:
                ids = []
            if not isinstance(ids, list):
                ids = []
            clean = []
            for raw_id in ids:
                try:
                    value = int(raw_id)
                except (TypeError, ValueError):
                    continue
                clean.append(value)
            if grade_keep and not (set(clean) & kept_ids):
                # 分级过滤模式下，链里没有任何达标线索就不进报告。
                continue
            stale = [value for value in clean if value not in live_ids]
            if stale:
                stale_chain_count += 1
            for value in clean:
                chain_covered.add((tid, value))
            try:
                people = _json.loads(persons or "[]")
            except Exception:
                people = []
            chains_out.append({
                "id": str(chain_id), "title": str(title or ""),
                "summary": re.sub(r"\s+", " ", str(summary or "")).strip(),
                "persons": [str(p) for p in people][:8] if isinstance(people, list) else [],
                "time_start": str(t_start or ""), "time_end": str(t_end or ""),
                "confidence": str(confidence or ""), "clue_count": len(clean),
                # 其中指向已不存在的线索的条数（clue_count 保持原义不动）。
                "stale_clues": len(stale),
                # 节点化脉络（起因/经过弧线）：黑体标题 + 五要素叙述 + 原话印证。
                "stages": _report_stages(stages_raw),
                "task": tid,
            })

        # 聊天覆盖：进会话树 vs 挂不到会话（采集端没记对方账号/群ID）。
        chat_cov = _chat_coverage(tid)
        chat_orphan_total += int(chat_cov.get("not_in_conversations") or 0)
        for _app in chat_cov.get("apps") or []:
            _n = int(_app.get("not_in_conversations") or 0)
            _name = str(_app.get("app") or _app.get("app_code") or "")
            if _n and _name:
                chat_orphan_apps[_name] = chat_orphan_apps.get(_name, 0) + _n

        tasks_out.append({
            "task_id": tid,
            "archive_name": str(meta.get("archive_name") or f"task_{tid}"),
            "files": int(meta.get("file_count") or 0),
            "records": records, "modules": modules,
            # 分级过滤时清单与概况同口径：只数进报告的线索/链。
            "clues": len(kept_ids) if grade_keep else len(rows),
            "chains": sum(1 for c in chains_out if c["task"] == tid) if grade_keep else len(chain_rows),
            "time_from": day_min, "time_to": day_max,
            # 媒体识别覆盖度 [已处理, 总量] × 图片/视频/语音（引擎 media_digest 口径）
            "media": media_cov or {},
            "chat": chat_cov,
        })
        records_total += records
        if media_cov:
            media_pending_total += sum(max(0, int(t) - int(d)) for d, t in media_cov.values())

    # 图谱：主体与关联关系统计，顺带把「身份未落地」「只一条线索」的主体挑出来。
    graph = _op_graph({"taskIds": task_ids})
    subjects_out = []
    unidentified = 0
    single_clue = 0

    def _kept_node(node: dict) -> bool:
        """分级过滤下，主体只保留至少有一条达标线索支撑的。"""
        if not grade_keep:
            return True
        for ref in node.get("clue_refs") or []:
            if brief.get((str(ref.get("task")), int(ref.get("id", 0)))) is not None:
                return True
        return False

    for node in graph["nodes"]:
        if not _kept_node(node):
            continue
        if not node.get("anchors"):
            unidentified += 1
        if node["clue_count"] <= 1:
            single_clue += 1
    kept_nodes = [node for node in graph["nodes"] if _kept_node(node)]
    for node in kept_nodes[:_REPORT_SUBJECT_LIMIT]:
        evidence = []
        for ref in node.get("clue_refs") or []:
            item = brief.get((ref["task"], int(ref["id"])))
            if item is None or not (item["narrative"] or item["evidence"]):
                continue
            evidence.append(item)
            if len(evidence) >= 4:
                break
        subjects_out.append({
            "key": node["key"], "label": node["label"],
            "aliases": node["aliases"][:4], "anchors": node["anchors"],
            "role": node["role"], "clue_count": node["clue_count"],
            "degree": node["degree"], "kinds": node["kinds"],
            "suspicion_top": node["suspicion_top"], "tasks": node["tasks"],
            "cross_task": bool(node.get("cross_task")),
            "evidence": evidence,
        })

    # 事件按「日」聚合：报告的时间线是一天一件事，不是一条线索一行。
    # 415 个簇平铺出来没人读得下去；每天留最重的 3 个簇，取线索量与嫌疑
    # 综合最高（而非最早）的 30 天，最后再按日期正序排——读者按时间读，
    # 但只读值得读的那几天。
    by_date: dict = {}
    for cluster in clusters.values():
        by_date.setdefault(cluster["date"], []).append(cluster)
    day_rows = []
    for date, items in by_date.items():
        items.sort(key=lambda c: (-_SUSPICION_RANK.get(c["suspicion"], 0), -c["count"]))
        day_rows.append({
            "date": date,
            "clue_count": sum(c["count"] for c in items),
            "event_count": len(items),
            "suspicion": items[0]["suspicion"] if items else "",
            "items": [{
                "subject": c["_subject"], "type": c["_type"], "count": c["count"],
                "suspicion": c["suspicion"], "grade": c["grade"],
                "structured": c["structured"],
                "narrative": c["narrative"], "tasks": sorted(c["tasks"]),
                "refs": c["refs"],
            } for c in items[:_REPORT_EVENTS_PER_DAY]],
        })
    day_rows.sort(key=lambda e: (-_SUSPICION_RANK.get(e["suspicion"], 0), -e["clue_count"]))
    events_out = day_rows[:_REPORT_EVENT_LIMIT]
    events_out.sort(key=lambda e: (e["date"] == "", e["date"]))

    event_dates = sorted(c["date"] for c in clusters.values() if c["date"])
    if event_dates:
        span_from, span_to = event_dates[0], event_dates[-1]

    chains_out.sort(key=lambda c: (-c["clue_count"], c["id"]))
    chains_out = chains_out[:_REPORT_CHAIN_LIMIT]

    # 缺口：报告里最该被看见的一节——它决定这份报告能不能定案。
    covered_by_task: dict = {}
    for tid, cid in chain_covered:
        covered_by_task.setdefault(tid, set()).add(cid)
    uncovered = [ref for ref, item in brief.items()
                 if ref[1] not in covered_by_task.get(ref[0], set())
                 and item["suspicion"] in ("direct", "suspicious")]
    unstructured = [ref for ref, item in brief.items()
                    if not item["structured"] and item["evidence"]]
    empty_ids = [ref for ref, item in brief.items()
                 if not item["structured"] and not item["evidence"]]
    gaps = [
        {
            "kind": "unanchored",
            "label": "待核查观察（无锚点推断）",
            "count": len(unanchored_ids),
            "detail": "引擎分析产出的推断条目，没有引用到具体原文记录，无法回溯验证。"
                      "按缺的要素（主体/行为/定性/时间/地点）定向补查原文后即可升级为正式线索。",
        },
        {
            "kind": "unreviewed",
            "label": "待人工复核的线索",
            "count": len(unreviewed_ids),
            "detail": "线索库 status=draft，尚未确认或驳回。报告定稿前应逐条过一遍。",
        },
        {
            "kind": "uncovered",
            "label": "直接/可疑线索未进任何证据链",
            "count": len(uncovered),
            "detail": "单条线索不足以支撑结论，应建链路把多源印证固定下来。",
        },
        {
            "kind": "stale_chain",
            "label": "引用了已失效线索的事件链",
            "count": stale_chain_count,
            "detail": "该链的支撑线索已随线索重建丢失（旧线索 id 不再存在），"
                      "事件结论与要素仍在；clue_count 是历史引用数，不是现存线索数。",
        },
        {
            "kind": "low_grade",
            "label": "低可信或存疑线索",
            "count": len(low_grade_ids),
            "detail": "需回到原始记录补证，或降级为背景信息。",
        },
        {
            "kind": "unidentified",
            "label": "身份未落地的主体",
            "count": unidentified,
            "detail": "只有网名/昵称，没有 wxid、手机号等确定性锚，无法跨检材归并。",
        },
        {
            "kind": "single_clue",
            "label": "仅一条线索支撑的主体",
            "count": single_clue,
            "detail": "单点证据，复核时容易被质疑。",
        },
        {
            "kind": "unstructured",
            "label": "只有原始证据、未结构化的线索",
            "count": len(unstructured),
            "detail": "早期抽取格式（只有证据原文，没写 who/what/violation）。报告里以原文摘要呈现，"
                      "定稿前应重抽成要素，否则无法进证据链。",
        },
        {
            "kind": "empty_clue",
            "label": "无任何内容的空壳线索",
            "count": len(empty_ids),
            "detail": "证据与要素都为空，应删除，避免虚增线索量。",
        },
        {
            "kind": "media_pending",
            "label": "未识别的媒体（图片/视频/语音）",
            "count": media_pending_total,
            "detail": "离线批量识别尚未覆盖的媒体条数。分析上下文中以「未识别」占位，"
                      "结论不应建立在这些媒体的内容上；需要时先跑批量识别再重分析。",
        },
    ]
    if chat_orphan_total:
        gaps.append({
            "kind": "chat_unattributed",
            "label": "无法归入会话的聊天消息",
            "count": chat_orphan_total,
            "detail": "采集端未记录对方账号/群ID 的聊天行（多为已删除恢复的消息与系统提示）："
                      + "、".join(f"{name} {count} 条" for name, count in
                                  sorted(chat_orphan_apps.items(), key=lambda kv: -kv[1]))
                      + "。它们在各聊天模块的原始数据表中可检索，但不属于任何会话，"
                        "报告中不得归到具体人或会话名下。",
        })

    kept_keys = {n["key"] for n in kept_nodes}
    return {
        "generated_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "min_grade": min_grade,
        "tasks": tasks_out,
        "overview": {
            "records": records_total,
            "clues": clue_total,
            "media_pending": media_pending_total,
            "subjects": len(kept_nodes),
            "relations": sum(
                1 for e in graph["edges"]
                if e["a"] in kept_keys and e["b"] in kept_keys),
            "events": len(clusters),
            "chains": len(chains_out),
            "cross_task_subjects": sum(1 for n in kept_nodes if n.get("cross_task")),
            "grades": sorted(
                ({"key": k, "count": v} for k, v in grade_count.items()),
                key=lambda item: (-_report_grade_rank(item["key"]), -item["count"])),
            "suspicion": sorted(
                ({"key": k, "count": v} for k, v in suspicion_count.items()),
                key=lambda item: (-_SUSPICION_RANK.get(item["key"], 0), -item["count"])),
            "status": sorted(
                ({"key": k, "count": v} for k, v in status_count.items()),
                key=lambda item: -item["count"]),
            "types": sorted(
                ({"key": k, "count": v} for k, v in type_count.items()),
                key=lambda item: -item["count"])[:12],
            "time_from": span_from,
            "time_to": span_to,
        },
        "subjects": subjects_out,
        "events": events_out,
        "chains": chains_out,
        "gaps": gaps,
    }


def _op_clues_by_ids(req: dict) -> dict:
    """Fetch a few clues by (task, id) — the graph's node drill-down, memoized.

    A drill-down repeats verbatim while the analyst clicks around one node, and
    the answer only moves when a clue is saved or reviewed.
    """
    refs = req.get("refs") or []
    key = "clueRefs:" + json.dumps(refs, sort_keys=True, ensure_ascii=False)
    task_ids = sorted({str(ref.get("task")) for ref in refs
                       if isinstance(ref, dict) and _TASK_ID_RE.fullmatch(str(ref.get("task") or ""))})
    return _cached(task_ids or None, key, lambda: _read_clues_by_ids(req))


def _read_clues_by_ids(req: dict) -> dict:
    """Fetch a few clues by (task, id) — the graph's node drill-down.

    Graph nodes carry `clue_refs` so the panel can pull exactly the clues behind
    one subject across every package, instead of downloading 500 rows per task
    and filtering locally (which silently mixed packages up).
    """
    import json as _json
    refs = req.get("refs") or []
    wanted: dict = {}
    for ref in refs:
        if not isinstance(ref, dict):
            continue
        tid = str(ref.get("task") or "")
        try:
            cid = int(ref.get("id"))
        except (TypeError, ValueError):
            continue
        if _TASK_ID_RE.fullmatch(tid) is None:
            continue
        wanted.setdefault(tid, set()).add(cid)
    out = []
    for tid, ids in wanted.items():
        db_path = _task_db_path(tid)
        if not db_path.exists():
            continue
        placeholders = ",".join("?" for _ in ids)
        conn = sqlite3.connect(str(db_path))
        try:
            rows = conn.execute(
                f"SELECT id, direction, type, evidence, source, evidence_grade, extra, status, record_ids "
                f"FROM clues WHERE id IN ({placeholders})", tuple(sorted(ids))).fetchall()
            # 脉络每一步的时间：线索要素 extra.when 常常是空的（抽取阶段没写要
            # 素时间），但线索指向的那几条原始记录自带采集时间。先把本批线索的
            # record_ids 汇总，再一次性把时间捞回来——按线索逐条查会退化成
            # N+1（14 条线索 × 每条 7 条记录 = 98 次查询）。
            parsed_rows = []
            wanted_records: set = set()
            for row in rows:
                try:
                    clue_rec_ids = _json.loads(row[8] or "[]")
                except Exception:
                    clue_rec_ids = []
                if not isinstance(clue_rec_ids, list):
                    clue_rec_ids = []
                clean_rec_ids = [str(item) for item in clue_rec_ids if str(item)]
                parsed_rows.append((row, clean_rec_ids))
                wanted_records.update(clean_rec_ids)
            # rid → 采集时间（只收非空值，空值等于没有时间）。
            record_times: dict = {}
            pending = sorted(wanted_records)
            chunk_size = 500  # 控制在 SQLite 变量上限内
            for start in range(0, len(pending), chunk_size):
                chunk = pending[start:start + chunk_size]
                marks = ",".join("?" for _ in chunk)
                try:
                    time_rows = conn.execute(
                        f"SELECT id, occur_local FROM records WHERE id IN ({marks})",
                        tuple(chunk)).fetchall()
                except sqlite3.Error:
                    # 检材没有这一列/表不可读：当作没有采集时间，不伪造。
                    time_rows = []
                for rec_id, occur_local in time_rows:
                    stamp = str(occur_local or "").strip()
                    if stamp:
                        record_times[str(rec_id)] = stamp
        finally:
            conn.close()
        for row, clean_rec_ids in parsed_rows:
            cid, direction, ctype, evidence, source, grade, extra, status, _rec_ids = row
            try:
                em = _json.loads(extra or "{}")
            except Exception:
                em = {}
            if not isinstance(em, dict):
                em = {}
            # 要素里的时间优先；没写就用这条线索证据记录里最早的采集时间兜底
            # （ISO 格式串直接字符串比较即可）。
            when_value = str(em.get("when") or "")
            if not when_value.strip():
                stamps = [record_times[rid] for rid in clean_rec_ids if rid in record_times]
                when_value = min(stamps) if stamps else ""
            out.append({
                "task": tid,
                "id": int(cid),
                "direction": direction or "",
                "type": ctype or "",
                "evidence": str(evidence or ""),
                "source": source or "",
                "grade": grade or "",
                "status": status or "",
                # 事件还原的脉络要判断「这两步是不是同一条记录」，前端算不了。
                "record_ids": clean_rec_ids,
                "narrative": str(em.get("narrative") or evidence or ""),
                "who": str(em.get("who") or ""),
                "what": str(em.get("what") or ""),
                "when": when_value,
                "where": str(em.get("where") or ""),
                "with_whom": str(em.get("with_whom") or ""),
                "violation": str(em.get("violation") or ""),
                "suspicion": str(em.get("suspicion") or ""),
                # W13.5 断言分级：图上一句"张三向李四转账"到底有原文还是模型
                # 推出来的，必须能分辨。缺 claim_type 的按有无锚降级：无锚观察
                # 视为推断，其余视为事实（线索本身就是从记录抽的）。
                "claim": str(em.get("claim_type") or (
                    "INFERENCE" if em.get("unanchored_observation") else "FACT")),
            })
    return {"clues": out}


def _record_stats(request: dict) -> dict:
    """Aggregate one task: module catalog, time distribution, column or keyword counts.

    A time/module distribution walks the whole record table (300-450 ms on a
    160k-row task), yet it only changes when the evidence does: the same chart
    is repainted on every filter change and every page revisit. Memoizing it
    against the task version keeps the first paint honest and the rest instant.
    """
    from engine.agent_query import QueryError, run_stats
    task_id = request.get("taskId") or ""
    spec = request.get("spec") or {}
    key = f"stats:{task_id}:{json.dumps(spec, sort_keys=True, ensure_ascii=False)}"
    try:
        return _cached([task_id], key, lambda: run_stats(task_id, spec))
    except QueryError as exc:
        raise _Err(exc.code, exc.message)


# 数值下钻三工具（v5.6.0 M3）：透镜 pivot / 异常检测 anomaly_detect /
# 时间序列 time_series。全部只读、spec 编译在 engine.agent_query 内完成，
# 与 _query_records 同一安全模型——没有 SQL 文本过桥。
def _op_pivot(request: dict) -> dict:
    from engine.agent_query import QueryError, run_pivot
    try:
        return run_pivot(request.get("taskId") or "", request.get("spec") or {})
    except QueryError as exc:
        raise _Err(exc.code, exc.message)


def _op_anomaly_detect(request: dict) -> dict:
    from engine.agent_query import QueryError, run_anomaly_detect
    try:
        return run_anomaly_detect(request.get("taskId") or "", request.get("spec") or {})
    except QueryError as exc:
        raise _Err(exc.code, exc.message)


def _op_time_series(request: dict) -> dict:
    from engine.agent_query import QueryError, run_time_series
    try:
        return run_time_series(request.get("taskId") or "", request.get("spec") or {})
    except QueryError as exc:
        raise _Err(exc.code, exc.message)


def _op_timeline(request: dict) -> dict:
    from engine.agent_query import QueryError, run_timeline
    task_id = request.get("taskId") or ""
    try:
        result = run_timeline(task_id, request.get("spec") or {})
    except QueryError as exc:
        raise _Err(exc.code, exc.message)
    # timeline 跨源合并查询：触达的全部模块计入覆盖（建议2）。
    codes = {r.get("module_code") for r in result.get("module_breakdown") or [{}]}
    codes.update(r.get("module_code") for r in (result.get("events") or []))
    _note_query_coverage(task_id, codes)
    return result


# 受限代码解释器（v5.7）：模型自己写 Python 对检材做自定义分析。
# 代码在 engine.agent_query.run_code 的受限命名空间里执行（只读连接、
# 白名单 import、输出封顶），这里只透传；QueryError 映射沿用三下钻工具的形态。
def _op_run_code(request: dict) -> dict:
    from engine.agent_query import QueryError, run_code
    code = request.get("code")
    if not isinstance(code, str) or not code.strip():
        raise _Err("invalid_request", "code must be a non-empty string")
    try:
        out = run_code(request.get("taskId") or "", code)
    except QueryError as exc:
        raise _Err(exc.code, exc.message)
    _annotate_run_code(request.get("taskId") or "", out)
    return out


def _annotate_run_code(task_id: str, out: dict) -> None:
    """给 ``bcp_run_code`` 的结果补媒体正文（与 ``bcp_query`` 同一口径）。

    ``run_code`` 返回的是 ``{task_id, stdout, result, truncated}``，行数据以
    **JSON 字符串**的形式放在 ``result`` 里（模型自己 ``rows(sql)`` 取出来的
    结果赋给 ``result``），形状与 ``bcp_query`` 的 ``rows`` 不同：

    * ``bcp_query`` 的行是 ``{"id", "module_code", "values": {...col_values}}``；
    * ``run_code`` 里 ``rows(sql)`` 返回的是 ``[{列名: 值, ...}, ...]``——**平铺
      字典**，没有 ``values`` 包裹。

    所以这里做一层适配：平铺字典包成 ``{"values": <该字典>}`` 后复用
    ``_annotate_media_texts``（它只认 ``row["values"]``）。包的是同一个对象引用，
    于是注解直接落回原行，无需搬运字段。模型跑 SQL 时照样能「听见」语音、
    「看见」图片。

    边界：解析失败/被截断/没有行形状一律原样返回——注解是增强，不能让一次
    成功的 SQL 因为注解变成失败。
    """
    if not task_id or not isinstance(out, dict):
        return
    raw = out.get("result")
    if not isinstance(raw, str) or not raw.strip() or raw.startswith("null"):
        return
    if out.get("truncated") is True:
        # 字符串已被截断，改它就等于交付半截 JSON，宁可注解缺席。
        return
    try:
        value = json.loads(raw)
    except Exception:  # noqa: BLE001 - 非 JSON 的 result（字符串/数字）无需注解
        return
    items: list = []
    if isinstance(value, list):
        items = [item for item in value if isinstance(item, dict)]
    elif isinstance(value, dict):
        inner = value.get("rows")
        if isinstance(inner, list):
            items = [item for item in inner if isinstance(item, dict)]
    if not items:
        return
    # 两种行形状统一成「带 values 的行」；平铺行用自身当 values（引用同一对象，
    # 注解写回去就是写进原行）。已经是 bcp_query 形状的直接用。
    wrappers: list = []
    for item in items:
        if isinstance(item.get("values"), dict):
            wrappers.append(item)
        elif item.get("媒体识别"):
            # 模型自己已经放了同名字段：不覆盖模型的输出。
            continue
        else:
            wrappers.append({"values": item})
    if not wrappers:
        return
    before = json.dumps(wrappers, ensure_ascii=False, default=str)
    _annotate_media_texts(task_id, {"rows": wrappers}, rows=wrappers)
    if json.dumps(wrappers, ensure_ascii=False, default=str) == before:
        return
    try:
        keep = json.dumps(value, ensure_ascii=False, default=str)
        from engine.agent_query import RUN_CODE_OUTPUT_CHARS
        if len(keep) > RUN_CODE_OUTPUT_CHARS:
            # 注解后超限：宁可丢掉注解也不交付被截断的 JSON。
            logger.debug("run_code 注解后超输出上限，保留未注解结果 task=%s", task_id)
            return
        out["result"] = keep
    except Exception as exc:  # noqa: BLE001
        logger.debug("run_code 媒体注解写回失败 task=%s: %s", task_id, exc)


def _list_tasks() -> list:
    """Every prepared task db in the workspace, newest first.

    Memoized over the whole workspace: the page asks for this on every paint
    (and every scoped tool call re-reads the archive names from it), while the
    answer only changes when a package is imported or a db is written. Even
    when the FIFO `_CACHE` evicts this entry, the rebuild stays cheap: the
    per-task counts live in `_BRIEF_CACHE` (see `_task_brief`), so a rebuild
    re-stats the files and re-reads the meta instead of re-counting 150k rows.
    """
    return _cached(None, "listTasks", _scan_tasks)


def _safe_warm_tasks() -> None:
    """Pre-compute the task list at bridge startup; never raises."""
    try:
        tasks = _list_tasks()
        logger.info("task list warmed: %d tasks", len(tasks))
    except Exception as exc:
        logger.warning("task list warmup failed: %s", exc)


# 预热完成信号 + 请求侧最长等待。媒体请求进来时若预热未完成就先等它，把
# 「首次调用撞上原生库映射」从必然的超时变成「多等十几秒但能拿到结果」。
# 视觉与语音分成两个信号：图片识别是最常用的操作，不能被 ASR 的冷启动拖住。
_WARM_DONE = threading.Event()
_ASR_WARM_DONE = threading.Event()
# 预热线程是否真的起过。等待信号前必须先看这个：预热只在桥接进程启动时挂一次，
# 在别的进程里（单测、工具脚本）直接调任务函数时它永远是空 Event，盲等 120 秒
# 会把「本来 5 秒跑完的 8 张图」拖成两分钟。
_WARM_STARTED = threading.Event()
# 比宿主的 180 秒应答期限短：等待 + 真实处理必须都装得进那个窗口，否则就成了
# 「等到最后一刻再超时」。
_WARM_WAIT_S = 120
# ASR 预热延后多久开始（秒）。文档链+视觉先做完（文档链实测分钟级，是启动窗口
# 里最大的一块；视觉随后 0.2s 完成），ASR 排最后。11.17 起不再用固定 1s 延后：
# 真正的间隔由「文档链预热完成」天然保证——ASR 撞上解析高峰才是要避开的。
_ASR_WARM_DELAY_S = 1


def _safe_warm_documents() -> None:
    """预热文档提取链：构建一次 MarkItDown 转换器并丢弃。

    markitdown→magika→onnxruntime(49MB DLL)+numpy+mammoth+lxml 的首次 import
    实测分钟级（11.17 实锤：引擎启动 2 分 14 秒后的首个检材解析 270s，其中
    大头就是这步；第二个同包解析只要 24.7s）。_ingest_documents 在扫描包成员
    之前就无条件构建 converter——0 文档的包也撞。预热把它挪到启动窗口，
    第一个上传检材的用户不再买单。

    必须在 ASR 之前完成：onnxruntime.dll 与 sherpa 的 onnxruntime.dll 是
    两份拷贝，串行加载避免 LoadLibrary 期间互拖（同 _safe_warm_media 旧版教训）。
    现行预热顺序（2026-12-14 调整）：视觉 → 文档链 → ASR，见 _safe_warm_media。
    """
    try:
        started = time.time()
        converter = _doc_markitdown_converter()
        elapsed = time.time() - started
        if converter is None:
            logger.info("warm documents skipped: markitdown unavailable")
        else:
            logger.info("warm documents converter ok in %.2fs", elapsed)
    except Exception as exc:  # noqa: BLE001
        logger.warning("documents warmup failed: %s", exc)


def _safe_warm_media() -> None:
    """预热链：视觉 → 文档链 → 语音（延后），串行。

    视觉必须最前（2026-12-14 教训）：``_WARM_DONE`` 是单条「识别画面」的放行
    信号（mediaDescribe 带 path 时最长等 120 秒），而它原来排在分钟级的文档链
    预热后面——bridge 冷启动窗口里点图片识别，按钮就干等两分钟，用户看到的就是
    「分析中…但按钮没变化」。视觉只 import PIL + PyAV，实测 0.2 秒完成，放在
    第一个位置把单条识别的冷启动等待从「分钟级」压到「亚秒级」。

    文档链随后：markitdown→onnxruntime(49MB DLL)+numpy 首载分钟级，仍要在 ASR
    之前完成——onnxruntime.dll 与 sherpa 的那份是两份拷贝，串行加载避免
    LoadLibrary 期间互拖（同 _safe_warm_media 旧版教训）。

    语音仍延后最后：``media_asr.available()`` 在桥接进程里实测要 59–99 秒
    （同样代码在裸解释器里只要 0.36 秒；多线程 + 原生库首载叠加后完全变样），
    而这段时间它一直占着 GIL。放最后只影响「导入后的自动批量转写晚开始」，
    用户看不到；绝不能挡在视觉或文档链前面。
    """
    _WARM_STARTED.set()
    _safe_warm_vision()
    _safe_warm_documents()
    time.sleep(_ASR_WARM_DELAY_S)
    _safe_warm_asr()


def _safe_warm_vision() -> None:
    """预热视觉依赖：PIL + PyAV（HEIC 解码、视频抽帧都靠它）。

    只 import 不加载模型。失败只记日志——能力缺失由各自的 available() 报。
    """
    try:
        import importlib

        for name in ("PIL.Image", "av"):
            started = time.time()
            try:
                importlib.import_module(name)
                logger.info("warm %s ok in %.2fs", name, time.time() - started)
            except Exception as exc:  # noqa: BLE001 - 缺包只影响对应能力
                logger.info("warm skip %s: %s", name, exc)
    except Exception as exc:  # noqa: BLE001
        logger.warning("vision warmup failed: %s", exc)
    finally:
        _WARM_DONE.set()


def _safe_warm_asr() -> None:
    """预热语音识别依赖；失败只记日志。

    首次 ``import sherpa_onnx`` 要映射 ~27MB 原生库（含 17MB onnxruntime.dll），
    在装了杀软的机器上实测会卡好几秒。如果这发生在第一个用户请求上，表现就是
    一次「引擎无响应」。

    和视觉分开跑是有实测原因的：同一条预热链里，``available()`` 那步在桥接进程
    里能卡到 99 秒（同一段代码在裸解释器里只要 0.3 秒，多线程 + 原生库首载叠加
    后行为完全变了）。合在一起跑，图片识别会被它一起拖住——所以视觉先放行。
    """
    try:
        from engine import media_asr

        started = time.time()
        ok, why = media_asr.warm_model()
        logger.info("warm asr model %.2fs ok=%s %s", time.time() - started, ok, why)
        if ok:
            logger.info("asr ready (model %s)", media_asr.model_label())
        else:
            logger.info("asr unavailable: %s", why)
    except Exception as exc:
        logger.warning("asr warmup failed: %s", exc)
    finally:
        # 不论成败都放行：预热失败只意味着对应能力降级，不能让请求一直等着。
        _ASR_WARM_DONE.set()


def _detect_platform(model: str, os_ver: str) -> str:
    """检材平台判定：设备型号 + 操作系统版本 → iOS / HarmonyOS / Android / 其他。

    纯函数无副作用。判定顺序有讲究：苹果生态最先（型号 iPhone/iPad 命中即出，
    避免 HarmonyOS 型号含 iPad 字样的假阳性），鸿蒙必须在 Android 之前——
    华为机型的 OS 字段写成 "HarmonyOS 4.0" 或 "鸿蒙"，若先落 Android 分支就
    是验收反馈④里「鸿蒙显示成 Android」的根因。苹果渠道型号尾缀（/A…/ZP 等
    销售地后缀，如 MLDV3CH/A）不算 iPhone 字样，靠 010202 的「iPhone OS」
    名称兜底。空型号+空 OS 返回空串，由前端显示兜底文案。
    """
    m = str(model or "").strip()
    o = str(os_ver or "").strip()
    m_low = m.lower()
    o_low = o.lower()
    # iOS 判定两个正则（子串 'ios' 匹配不到 'iPhone OS'——p-h-o-n-e 后没有 i）：
    #   ① 显式 iOS 版本写法 'iOS 17.2'（词边界，避免 'BioRS' 式误命中）
    #   ② 苹果系统名 'iPhone OS' / 'iphoneos'
    if ("iphone" in m_low or "ipad" in m_low
            or re.search(r"\bios\b", o_low) or "iphone os" in o_low):
        return "iOS"
    if "harmonyos" in o_low or "鸿蒙" in o:
        return "HarmonyOS"
    if "android" in o_low or "安卓" in o:
        return "Android"
    if not m and not o:
        return ""
    return "Android"


# 平台提取的中文列名候选。落盘数据形态（实测 7 个真实包）：records.col_values
# 的键是 GAB 字段 key（C010001/C010003/B010001 形态），中文列名只在 modules 表
# 的 columns 元数据 JSON（gab_chn 属性）里。所以匹配必须两步走：先从 modules
# 元数据把 gab_chn→key 建反向映射，再按 key 回 records 取值——绝不硬猜 key。
# 010100 的 C010001/C010003 是取证设备的型号（RH-5820/PF5200），不是被采集
# 手机的型号，勿用于平台判定；手机型号在 010200（C010001 设备名称/C010003
# 型号），OS 在 010202（C020009 操作系统类型/C020005 操作系统版本）。
_PLATFORM_MODEL_KEYS = ("设备型号", "终端型号", "机型", "型号", "设备名称")
# 候选顺序即取值优先级：版本列（C020005）可能只存 '26.5.2' 这类纯版本号，
# 但名称列（C010001）实测存 'iPhone OS'——按候选顺序每列各自命中，两者拼接
# 进 haystack 判定（_normalize 同款），比挑单一列稳。
_PLATFORM_OS_KEYS = ("操作系统版本", "操作系统", "OS版本", "OS", "系统版本",
                     "操作系统名称", "操作系统类型")


def _norm_col_key(key: str) -> str:
    """列名归一：去空白、全角转半角、大写归一，供平台列名容错匹配。"""
    import unicodedata
    return unicodedata.normalize("NFKC", str(key or "")).replace(" ", "").upper()


def _pick_col_value(col_values: dict, candidates) -> str:
    """从一条记录的 col_values 里按候选列名取第一个非空值（归一后比对）。"""
    norm = {_norm_col_key(k): v for k, v in col_values.items()}
    for want in candidates:
        val = norm.get(_norm_col_key(want))
        text = str(val or "").strip()
        if text:
            return text
    return ""


def _platform_field_map(conn, module_code: str, candidates) -> dict:
    """modules.columns 元数据 → {key: 候选中文名}，供 key 形态 col_values 取值。

    col_values 键是 GAB key（如 C010003），中文列名在 modules 表 columns JSON
    的 gab_chn/chn 属性。这里按候选中文归一匹配出对应 key；同一 key 命中多个
    候选时保留优先级高的（候选顺序即优先级）。元数据缺失/解析失败返回 {}。
    """
    out = {}
    try:
        for (payload,) in conn.execute(
                "SELECT columns FROM modules WHERE module_code=?", (module_code,)).fetchall():
            try:
                fields = json.loads(payload)
            except Exception:
                continue
            if not isinstance(fields, list):
                continue
            for f in fields:
                if not isinstance(f, dict):
                    continue
                key = str(f.get("gab_key") or f.get("name") or "").strip()
                if not key:
                    continue
                chn = _norm_col_key(f.get("gab_chn") or f.get("chn") or "")
                for want in candidates:
                    if chn == _norm_col_key(want) and key not in out:
                        out[key] = want
    except Exception:
        return {}
    return out


def _read_platform_fields(conn, module_code: str, candidates) -> str:
    """一个模块里按「元数据反查 key → records 取值」拼出全部候选列的非空值。

    返回的是**拼接串**（空格连接，按候选优先级排序）：版本列可能只存
    '26.5.2' 这类纯版本号，名称列才存 'iPhone OS' 字样——全拼进 haystack
    让 _detect_platform 的子串判定自己挑，比只取第一列稳。key 形态
    （主路径，col_values 键=GAB key）从 modules.columns 元数据反查；中文
    直键（个别厂商把中文直接当 key）兜底。
    """
    key_map = _platform_field_map(conn, module_code, candidates)
    # 按候选优先级把 key 排序：同一记录先读高优先候选对应的 key
    ordered_keys = sorted(key_map, key=lambda k: candidates.index(key_map[k]))
    texts = []
    for (payload,) in conn.execute(
            "SELECT col_values FROM records WHERE module_code=? LIMIT 4", (module_code,)).fetchall():
        try:
            cols = json.loads(payload)
        except Exception:
            continue
        if not isinstance(cols, dict):
            continue
        # key 形态取值（主路径，col_values 键=GAB key 原样 get）
        for key in ordered_keys:
            text = str(cols.get(key) or "").strip()
            if text and text not in texts:
                texts.append(text)
        # 中文直键兜底（个别厂商把中文直接当 key，含全半角/空白差异 → 归一比对）
        text = _pick_col_value(cols, candidates)
        if text and text not in texts:
            texts.append(text)
        if texts:
            break
    return " ".join(texts)


def _task_platform(conn) -> str:
    """从一个已打开的任务 db 提取检材平台（iOS/HarmonyOS/Android/''）。

    手机型号取 010200（智能终端检材信息：C010003 型号/C010001 设备名称），
    OS 优先 010202（操作系统信息：C020005 操作系统版本/C020009 操作系统类型/
    C010001 操作系统名称），010202 缺失时回退 010200（个别厂商把 OS 列并进
    终端信息表）。010100 的 C010001/C010003 是取证设备自身型号（RH-5820 等），
    不能用来判平台，故不查 010100。OS 缺失时仅凭型号判（iPhone→iOS，其余
    安卓形态→Android）。平台提取是展示增强，任何异常都吞掉返回空串——绝不
    能影响任务列表本身。
    """
    try:
        model = _read_platform_fields(conn, "010200", _PLATFORM_MODEL_KEYS)
        os_ver = _read_platform_fields(conn, "010202", _PLATFORM_OS_KEYS)
        if not os_ver:
            os_ver = _read_platform_fields(conn, "010200", _PLATFORM_OS_KEYS)
        return _detect_platform(model, os_ver)
    except Exception:
        return ""


def _task_brief(task_id: str, path) -> dict:
    """One task's record/module counts, memoized against the db file stamp.

    `records` and `modules` only change at (re-)ingest, so the clue-write
    bumps (`_bump` → mtime) must NOT go into the identity — a save_clue in an
    analysis session would otherwise force a full COUNT(*) recount of a
    150k-row table on the next task list. The file stamp alone is the right
    key: same stamp = same counts. Kept in a dedicated dict because the FIFO
    `_CACHE` churns under real page traffic, and the task list pays for it.
    """
    try:
        info = path.stat()
        sig = (info.st_mtime_ns, info.st_size)
    except OSError:
        sig = (0, 0)
    with _BRIEF_LOCK:
        hit = _BRIEF_CACHE.get(task_id)
        if hit is not None and hit[0] == sig:
            return hit[1]
    value = {"total_rows": 0, "module_count": 0, "holder": "", "platform": ""}
    try:
        conn = sqlite3.connect(str(path))
        try:
            value["total_rows"] = int(conn.execute("SELECT COUNT(*) FROM records").fetchone()[0])
            value["module_count"] = int(
                conn.execute("SELECT COUNT(DISTINCT module_code) FROM modules").fetchone()[0])
            # 检材持有人（GAB 010100 基本信息表的 B010001）。持有人必须来自
            # 证据本身：之前数据页把案件登记的调查人员标成持有人，是把办案人
            # 当成了机主。010100 每包通常一行，取第一个非空值即可。
            for (payload,) in conn.execute(
                    "SELECT col_values FROM records WHERE module_code='010100' LIMIT 4").fetchall():
                try:
                    candidate = str(json.loads(payload).get("B010001") or "").strip()
                except Exception:
                    continue
                if candidate:
                    value["holder"] = candidate
                    break
            # 检材平台（反馈④）：010200/010100 的设备型号+操作系统版本动态判定，
            # 验收反馈「苹果/鸿蒙手机显示成 Android」的修复数据源。异常内部兜底。
            value["platform"] = _task_platform(conn)
        finally:
            conn.close()
    except Exception:
        # Unreadable db (locked/corrupt): report zeros without caching, so the
        # next scan retries instead of remembering the failure.
        return value
    with _BRIEF_LOCK:
        _BRIEF_CACHE[task_id] = (sig, value)
    return value


def _scan_tasks() -> list:
    from config import WORK_DIR
    tasks = []
    for path in sorted(Path(WORK_DIR).glob("task_*.db")):
        task_id = path.stem[len("task_"):]
        # 0 字节 = 被删/被打断后某个懒连接重建出来的空壳（P0-8：taskDelete
        # 释放了 314.5 MB，几秒后这里又出现一个 0 字节同名文件）。它不是检材，
        # 报进任务列表会变成「0 行检材」，占着 stats 的孤儿行还让人以为删失败。
        # 顺手删掉——这是在修所有来源，而不是逐个堵裸 connect。
        try:
            if path.stat().st_size == 0:
                path.unlink()
                logger.info("scan: removed 0-byte task db shell %s", path.name)
                continue
        except OSError:
            # 删不掉（被占用）就别报它：一个打不开的空壳没有任何可用信息。
            continue
        meta = _read_bridge_meta(task_id)
        brief = _task_brief(task_id, path)
        # `parsed_at` is the instant the task db was finished: the recorded
        # value when the package was imported by this bridge, else the db's
        # own mtime, which is when ingestion last wrote to it.
        parsed_at = meta.get("parsed_at") or datetime.fromtimestamp(
            path.stat().st_mtime, tz=timezone.utc).isoformat().replace("+00:00", "Z")
        tasks.append({
            "task_id": task_id,
            "archive_name": meta.get("archive_name") or task_id,
            "total_rows": int(brief.get("total_rows") or 0),
            "file_count": int(meta.get("file_count") or 0),
            "module_count": int(brief.get("module_count") or 0),
            "size_bytes": int(meta.get("source_size") or 0),
            "source_path": meta.get("source_path") or "",
            "parsed_at": parsed_at,
            "duration_ms": int(meta.get("duration_ms") or 0),
            # P0-1：文档提取已移出 prepare 主链，它晚于检材可见。任务列表
            # 带上这一格，界面才能说明「笔录还在转，不是解析失败」。
            "documents": _doc_state_for(task_id, meta),
            "holder": str(brief.get("holder") or ""),
            "platform": str(brief.get("platform") or ""),
        })
    tasks.sort(key=lambda item: item["total_rows"], reverse=True)
    # 驻留库预热（读路径三件套）：任务列表刚扫完，顺势把最近活动的 task db 的
    # 驻留 RecordStore 在后台建好——首个进证据中心的请求不再付打开+PRAGMA+
    # 建表的冷启动。daemon 线程，进行中则由 _WARM_STORES_INFLIGHT 跳过；启动
    # 失败不影响本次返回值。
    if not _WARM_STORES_INFLIGHT.is_set():
        try:
            threading.Thread(target=_warm_stores_bg, daemon=True).start()
        except Exception:
            pass
    return tasks


# 驻留库预热（读路径三件套）防重入 flag：_store() 自带 _STORE_LOCK 与 LRU，
# 重复预热无害，这里只是避免两轮同时扫盘/开库互相抢 IO。
_WARM_STORES_INFLIGHT = threading.Event()


def _warm_stores_bg(delay_s: float = 0.0) -> None:
    """按库文件最近活动预建驻留 RecordStore（读路径三件套）。

    取 WORK_DIR 下 task_*.db 按 mtime 最新的最多 _STORES_CAP 个，逐个走现有
    `_store(task_id)` 预建驻留库。RecordStore.__init__ 的全部工作就是打开连接
    + 基础 PRAGMA（WAL/busy_timeout）+ 幂等的建表兜底 DDL + 厂家码回读，没有
    任何更重的活，正合“预热只做打开”的边界。单个失败静默跳过（只记日志）；
    已在预热中（_WARM_STORES_INFLIGHT）直接返回；全程不抛——后台预热不能
    影响任何前台读。
    """
    if _WARM_STORES_INFLIGHT.is_set():
        return
    # check-then-set 有极小竞窗，最坏情形是两轮预热并发跑一遍（_store 幂等），
    # 不值得为此加锁。置位放在 sleep 之前：启动延迟窗口里来了 scan 触发，直接
    # 跳过，避免两条预热同时排队。
    _WARM_STORES_INFLIGHT.set()
    try:
        if delay_s > 0:
            time.sleep(delay_s)
        from config import WORK_DIR
        entries = []
        for path in Path(WORK_DIR).glob("task_*.db"):
            try:
                if path.stat().st_size == 0:
                    # 0 字节空壳（见 _scan_tasks 的口径）跳过：打开它反而会把
                    # 壳养大，复活一个本该清掉的文件。
                    continue
                entries.append((path.stat().st_mtime_ns, path.stem[len("task_"):]))
            except OSError:
                continue
        # mtime 最新优先：最近被写/被看的库最可能马上再被读。
        entries.sort(reverse=True)
        for _, task_id in entries[:max(_STORES_CAP, 0)]:
            try:
                _store(task_id)
            except Exception as exc:  # noqa: BLE001 - 单库失败不拖累其余
                logger.info("warm store %s skipped: %s", task_id, exc)
    except Exception as exc:  # noqa: BLE001
        logger.info("store warmup skipped: %s", exc)
    finally:
        _WARM_STORES_INFLIGHT.clear()


def _chat_platforms(task_id: str) -> list:
    """Chat Apps present in a task, with message volume (engine materialized table)."""
    if not _task_db_path(task_id).exists():
        raise _Err("task_not_found", f"task {task_id} has no parsed data")
    return _cached([task_id], f"chatPlatforms:{task_id}",
                   lambda: _read_chat_platforms(task_id))


def _read_chat_platforms(task_id: str) -> list:
    """Chat Apps of one task, straight from the materialized table."""
    with _open(task_id) as store:
        return store.get_chat_platforms()


def _op_chat_index(req: dict) -> dict:
    """The whole chat tree in one read: apps, their accounts, their conversations.

    Opening a chat module used to cost 1 + 2×apps requests (4 apps = 9 round
    trips, ~1 s cold) before the tree could be drawn, and every one of them
    rebuilt its own `RecordStore`. They describe one immutable ingestion result,
    so they are read together and memoized as one answer.
    """
    task_id = req.get("taskId") or ""
    if not _task_db_path(task_id).exists():
        raise _Err("task_not_found", f"task {task_id} has no parsed data")
    return _cached([task_id], f"chatIndex:{task_id}", lambda: _read_chat_index(task_id))


def _read_chat_index(task_id: str) -> dict:
    """Every chat App of a task with its local accounts and conversations."""
    accounts: dict = {}
    conversations: dict = {}
    with _open(task_id) as store:
        # BugFix(2026-12-03)：get_chat_platforms 内部按 app 码解析显示名，历史上任何
        # 一个未收录码都会让整个调用抛异常 → chatIndex 接口 500 → UI 聊天汇总整棵
        # 树空白（只剩模块原始数据）。显示名解析已改为永不抛（storage 侧），
        # 这里再加整体防线：平台列表失败时回退「裸码直查物化表」，树照常画出来。
        try:
            platforms = store.get_chat_platforms()
        except Exception as exc:
            logger.warning("chat platforms failed for %s, falling back to raw scan: %s",
                           task_id, exc)
            platforms = store.get_chat_platforms_raw() if hasattr(
                store, "get_chat_platforms_raw") else []
        for platform in platforms:
            code = str(platform.get("app_code") or "")
            if not code:
                continue
            try:
                accounts[code] = store.get_chat_accounts(code)
            except Exception as exc:  # 单个 App 读失败不该让整棵树空掉
                logger.warning("chat accounts failed for %s/%s: %s", task_id, code, exc)
                accounts[code] = []
            try:
                conversations[code] = store.get_chat_conversations(code, "", "")
            except Exception as exc:
                logger.warning("chat conversations failed for %s/%s: %s", task_id, code, exc)
                conversations[code] = []
        # 进不了会话树的聊天行计数（对方账号/应用码为空）。树上看不到它们，
        # 不带上这一格，界面就会把「进了树的条数」当成该应用的全部消息。
        try:
            unattributed = store.get_chat_unattributed()
        except Exception as exc:  # noqa: BLE001
            logger.warning("chat unattributed failed for %s: %s", task_id, exc)
            unattributed = None
    return {"platforms": platforms, "accounts": accounts, "conversations": conversations,
            "unattributed": unattributed}


def _chat_conversations(task_id: str, app_code: str, owner_account: str = "",
                        kind: str = "") -> list:
    """Conversations of one chat App (optionally one local account), most recently active first."""
    if not _task_db_path(task_id).exists():
        raise _Err("task_not_found", f"task {task_id} has no parsed data")
    if not app_code:
        raise _Err("invalid_request", "app_code is required")
    key = f"chatConv:{task_id}:{app_code}:{owner_account}:{kind}"
    return _cached([task_id], key, lambda: _read_chat_conversations(
        task_id, app_code, owner_account, kind))


def _read_chat_conversations(task_id: str, app_code: str, owner_account: str,
                             kind: str) -> list:
    """Conversations of one App, optionally narrowed to one account or one kind."""
    with _open(task_id) as store:
        return store.get_chat_conversations(app_code, owner_account, kind)


def _chat_accounts(task_id: str, app_code: str) -> list:
    """Local accounts (B040002) of one chat App, newest activity first."""
    if not _task_db_path(task_id).exists():
        raise _Err("task_not_found", f"task {task_id} has no parsed data")
    if not app_code:
        raise _Err("invalid_request", "app_code is required")
    return _cached([task_id], f"chatAccounts:{task_id}:{app_code}",
                   lambda: _read_chat_accounts(task_id, app_code))


def _read_chat_accounts(task_id: str, app_code: str) -> list:
    """Local accounts of one App, with the counts the tree shows."""
    with _open(task_id) as store:
        return store.get_chat_accounts(app_code)


def _chat_locate(task_id: str, record_id: str) -> dict:
    """一条记录 → 所属聊天会话的坐标（线索/引用证据回跳原文用）。"""
    from engine.storage import RecordStore
    if not _task_db_path(task_id).exists():
        raise _Err("task_not_found", f"task {task_id} has no parsed data")
    if not record_id:
        raise _Err("invalid_request", "record_id is required")
    with _open(task_id) as store:
        return store.get_chat_locate(record_id)


def _chat_timeline(task_id: str, request: dict) -> dict:
    """One page of a conversation's messages, delegating to the engine's chat query.

    media（P1 媒体 Tab）：image|voice|video|file|transfer，非空时按类型过滤，
    total 同步变为过滤后条数。media_counts=1 时额外返回 {media_counts:{file,transfer}}
    （一次扫描的两个按需 COUNT；图片/语音/视频计数前端取 chat_conversations 物化值）。"""
    from engine.storage import RecordStore
    if not _task_db_path(task_id).exists():
        raise _Err("task_not_found", f"task {task_id} has no parsed data")
    app_code = request.get("app_code") or ""
    module_code = request.get("module_code") or ""
    peer_account = request.get("peer_account") or ""
    owner_account = request.get("owner_account") or ""
    if not app_code or not module_code or not peer_account:
        raise _Err("invalid_request", "app_code, module_code and peer_account are required")
    media = str(request.get("media") or "").strip()
    # limit/offset 一律走宽容解析：宿主会清洗参数，但 agent 工具与探针脚本
    # 直接调本 op，`limit=abc` 以前会 ValueError → 整个 chatTimeline 500。
    from engine.storage import _as_positive_int  # noqa: PLC0415 - 局部导入避免循环
    with _open(task_id) as store:
        payload = store.get_chat_messages(
            app_code,
            module_code=module_code,
            peer_account=peer_account,
            limit=_as_positive_int(request.get("limit"), 100),
            # 负数/非数字 offset 一律按 0 处理（首页），越界由引擎的 LIMIT/OFFSET 空页兜住。
            offset=_as_positive_int(request.get("offset"), 0),
            jump_id=request.get("jump_id") or "",
            jump_ts=request.get("jump_ts") or 0,
            owner_account=owner_account,
            media=media,
        )
        if request.get("media_counts"):
            payload["media_counts"] = store.chat_media_counts(
                app_code, module_code=module_code,
                peer_account=peer_account, owner_account=owner_account)
        return payload


def _record_summaries(task_id: str, record_ids: list) -> dict:
    """批量记录摘要：复核列表用。返回 {record_id: {time, module_label, excerpt}}。

    每条只取展示必需的三样——可读时间、模块中文名、正文截断（优先聊天正文
    H040001，退回首个长文本列），整体截到 400 字（前端展示层各自再截；
    400 也保证引用块反查「正文含引文」时，长消息中后段的引文能匹配到）。"""
    db_path = _task_db_path(task_id)
    if not db_path.exists():
        raise _Err("task_not_found", f"task {task_id} has no parsed data")
    ids = [str(r) for r in (record_ids or []) if str(r)][:200]
    if not ids:
        return {}
    from engine.gab_dict import module_label
    conn = sqlite3.connect(str(db_path))
    out: dict = {}
    try:
        for i in range(0, len(ids), 500):
            chunk = ids[i:i + 500]
            ph = ",".join("?" * len(chunk))
            rows = conn.execute(
                "SELECT id, module_code, col_values, occur_local FROM records "
                f"WHERE id IN ({ph})", chunk).fetchall()
            for rid, mcode, col_json, occur in rows:
                try:
                    col_vals = json.loads(col_json or "{}")
                except Exception:
                    col_vals = {}
                excerpt = str(col_vals.get("H040001") or "")
                if not excerpt:
                    for value in col_vals.values():
                        text = str(value or "")
                        if len(text) > len(excerpt):
                            excerpt = text
                    excerpt = excerpt if excerpt else "-"
                label = module_label(str(mcode)) or str(mcode)
                out[rid] = {
                    "time": str(occur or col_vals.get("B060015") or col_vals.get("B040029") or "-"),
                    "module_label": label,
                    "excerpt": excerpt[:400],
                }
    finally:
        conn.close()
    return out


def _locate_record(task_id: str, record_id: str) -> dict:
    """One record by id plus its module's columns, so a search hit can be shown in place."""
    db_path = _task_db_path(task_id)
    if not db_path.exists():
        raise _Err("task_not_found", f"task {task_id} has no parsed data")
    if not record_id:
        raise _Err("invalid_request", "record_id is required")
    conn = sqlite3.connect(str(db_path))
    try:
        row = conn.execute(
            "SELECT module_code, col_values FROM records WHERE id = ?", (record_id,)).fetchone()
        if row is None:
            raise _Err("record_not_found", f"record {record_id} is not in task {task_id}")
        module_code, col_json = row
        cols = _module_columns(conn, module_code)
    finally:
        conn.close()
    columns, colmeta = _column_view(cols)
    try:
        col_values = json.loads(col_json or "{}")
    except Exception:
        col_values = {}
    fields = {key: _render_value(key, value, colmeta) for key, value in col_values.items()}
    return {
        "module_code": module_code,
        "record": {"record_id": record_id, "deleted": _deleted_of(col_values), "fields": fields},
        "columns": columns,
    }


# ============================================================
# Clue library, event chains and report export
# ============================================================
_CLUE_STATUSES = ("draft", "confirmed", "rejected")
# 线索类型闭合枚举：入库时把模型自造的自由文本归并到这些规范值。类型是
# 筛选与统计的维度，放任自由文本会让「串并案/串并研判/案件串并」变成
# 三种类型、整个句子变成一种类型（实测 877 条线索出现过 139 种写法）。
# 模型给的原文不丢：归并时原写法追加进 evidence，见 _normalize_clue_type。
_CLUE_TYPE_ENUM = (
    "涉赌", "涉黄", "涉拐卖", "涉毒", "电诈黑灰产", "涉盗窃", "涉枪", "涉危险驾驶",
    "涉传销", "涉走私", "涉洗钱", "涉敲诈勒索", "涉网暴", "涉侵犯个人信息",
    "涉黑客攻击", "涉帮信",
    "涉未成年人", "资金异常", "账号归属", "可疑应用", "社会关系", "场所轨迹",
    "主体身份", "数据质量", "串并比对", "核查排除", "复核纠正", "其他",
)
# 自由文本 → 规范类型的关键词映射（按序匹配，先命中先归）。
# 顺序铁律：涉拐卖必须在涉黄之前（拐卖案证据里常见人名「黄某」）；涉黑客攻击
# 必须在涉敲诈勒索之前（「勒索病毒」是黑客攻击手法而非敲诈勒索罪名）。
# 新增 8 类关键词全部用复合词：裸单字会误伤（姓黄/黄金落涉黄的教训）。
_CLUE_TYPE_RULES = (
    ("涉赌", ("赌", "棋牌", "麻将", "红包", "德州", "牛牛", "捕鱼", "上分", "追分", "台费")),
    ("涉拐卖", ("拐卖", "拐骗", "贩卖人口", "人口贩卖", "收买被拐", "被拐", "解救", "送养")),
    ("涉黄", ("黄色", "黄网", "黄播", "黄片", "黄文", "色情", "淫秽", "嫖", "约炮", "招嫖", "性暗示", "按摩", "开房", "擦边")),
    ("涉毒", ("毒品", "贩毒", "吸毒", "制毒", "毒资", "溜冰", "冰毒")),
    ("涉黑客攻击", ("黑客", "木马病毒", "勒索病毒", "网络入侵", "DDOS", "DDoS", "暴力破解", "挂马", "抓鸡")),
    ("涉敲诈勒索", ("敲诈勒索", "敲诈", "勒索钱财", "裸聊敲诈")),
    ("涉网暴", ("网暴", "网络暴力", "人肉搜索", "恶意辱骂")),
    ("涉侵犯个人信息", ("个人信息", "开盒", "查户口", "公民信息买卖", "信息贩子")),
    ("涉帮信", ("帮信", "帮助信息网络犯罪", "两卡", "收卡", "卖卡", "收购银行卡", "卡农")),
    ("涉传销", ("传销", "拉人头", "入门费", "团队计酬")),
    ("涉走私", ("走私", "偷逃税", "水客", "冻品")),
    ("涉洗钱", ("洗钱", "跑分平台", "掩饰隐瞒")),
    ("电诈黑灰产", ("诈", "黑灰产", "刷单", "跑分", "洗钱", "引流", "验证码", "Telegram", "tg", "马甲", "引流推")),
    ("涉盗窃", ("盗窃", "偷")),
    ("涉枪", ("枪",)),
    ("涉危险驾驶", ("危险驾驶", "醉驾", "酒驾")),
    ("涉未成年人", ("未成年", "学生", "高三", "青少年", "逃学", "旷课", "自残", "药物滥用")),
    ("资金异常", ("资金", "转账", "红包", "收款", "付款", "元", "金额")),
    ("账号归属", ("账号", "账户", "归属", "多开", "养号", "注册", "登录", "绑定")),
    ("可疑应用", ("应用", "app", "安装", "包名", "卸载", "陌生软件")),
    ("场所轨迹", ("轨迹", "位置", "wi-fi", "wifi", "gps", "到访", "出行", "打车", "场所", "地域")),
    ("主体身份", ("身份", "机主", "本人", "真实姓名", "户籍")),
    ("社会关系", ("关系", "好友", "联系人", "群组", "群聊", "社交")),
    ("数据质量", ("质量", "缺失", "无法核验", "字段", "完整性", "取证")),
    ("串并比对", ("串并", "跨检材", "同一", "比对")),
    ("核查排除", ("排除", "核查无", "无异常")),
    ("复核纠正", ("复核", "纠正")),
)
_CONFIDENCE_GRADES = {
    "strong": ("高可信", "anchored"),
    "cross": ("间接可信", "cross"),
    "pending": ("低可信·无直接佐证", "none"),
}
_MAX_EVIDENCE_REFS = 100
_MAX_EXPORT_CLUES = 5000


def _require_task_db(task_id: str) -> Path:
    """The task db path, or the refusal the caller can act on."""
    db_path = _task_db_path(task_id or "")
    if not task_id or not db_path.exists():
        raise _Err("task_not_found", f"task {task_id} has no parsed data")
    return db_path


# 引用三道闸（#24）：模型落线索时引错记录——evidence 并不出自所引 record_id 的
# 原文，或把相隔几天的事件混进一条线索。这里在写库前逐闸拦截：闸1 存在性、
# 闸2 引文逐字比对（去空白归一，拒绝转述）、闸3 时间跨度软警告（不拒绝）。
def _validate_clue_citations(task_id: str, record_ids, evidence):
    """Pre-write citation gates for one clue; returns a warning string or None.

    record_ids 为空（无锚点线索）整体跳过——storage 层会把无锚条目标成
    INFERENCE 单独分流，硬拒会让「待核查观察」重新变成黑洞。
    """
    ids = []
    for raw in record_ids or []:
        text = str(raw or "").strip()
        if text and text not in ids:
            ids.append(text)
    if not ids:
        return None
    if len(ids) > _MAX_EVIDENCE_REFS:
        raise _Err("invalid_request", f"at most {_MAX_EVIDENCE_REFS} record ids are accepted")
    marks = ",".join("?" * len(ids))
    conn = sqlite3.connect(str(_task_db_path(task_id)))
    # 连接必须覆盖到闸2 的媒体语料查询（media_refs JOIN media_texts），
    # 不能在记录查询后提前 close——closed connection 会抛 ProgrammingError。
    try:
        rows = conn.execute(
            f"SELECT id, col_values, occur_local FROM records WHERE id IN ({marks})",
            ids).fetchall()
        # 闸1 存在性：复用旧会话记错的 id 是引错记录的第一大来源，报错必须给出路。
        found_ids = {str(r[0]) for r in rows}
        missing = [i for i in ids if i not in found_ids]
        if missing:
            raise _Err(
                "record_not_found",
                f"record id(s) not in this evidence task: {', '.join(missing[:5])}"
                + (" ..." if len(missing) > 5 else "")
                + " - do not reuse ids remembered from an earlier session; "
                "re-run bcp_query to locate the real record_id(s) first")
        # 闸2 引文逐字比对：evidence 是逐字引文，不是转述。两侧都去空白归一
        # （\s 已覆盖全角空格 U+3000），排版差异放行、改写措辞拦下。
        evidence_text = str(evidence or "")
        if evidence_text.strip():
            norm = re.sub(r"\s+", "", evidence_text)
            haystack = "".join(
                str(v) for row in rows
                for v in _col_values_of(row[1]).values())
            # 媒体识别/转写文本是 AI 洞察的合法 evidence 来源：证件号、人名这类
            # 内容只存在于 media_texts，不在记录自身存储列里，只认 col_values 会
            # 把「从图片读出的证据」整体堵死。所引记录携带的媒体（record_id →
            # media_refs → media_texts），status='ok' 的识别文本并入逐字语料——
            # 仍校验逐字，防幻觉不放松；识别文本里的 (?) 犹豫标记要求原样保留。
            try:
                media_marks = ",".join("?" * len(ids))
                # 所引记录 → GAB 原生号（gab_record_map，media_refs.record_id
                # 存的是源系统号不是 records.id）→ 媒体引用 → 识别文本。
                # rel_key 两表写入口径不一致（refs 原始大小写 / texts 全小写），
                # 必须 lower 归一后再连。三段任何一段缺失（老库无表）都降级原口径。
                media_rows = conn.execute(
                    f"SELECT DISTINCT t.text FROM records rec "
                    f"JOIN gab_record_map g ON g.record_id = rec.id "
                    f"JOIN media_refs r ON r.record_id = g.gab_id "
                    f"JOIN media_texts t ON lower(t.rel_key) = lower(r.rel_key) "
                    f"WHERE rec.id IN ({media_marks}) AND t.status = 'ok'",
                    ids).fetchall()
                haystack += "".join(str(m[0] or "") for m in media_rows)
            except sqlite3.OperationalError:
                pass  # 老库没有 gab_record_map/media_texts/media_refs：维持原口径
            if norm and norm not in re.sub(r"\s+", "", haystack):
                raise _Err(
                    "invalid_request",
                    f"evidence is not a verbatim quote of the cited record(s): "
                    f"\"{evidence_text.strip()[:40]}\"... - evidence must be copied "
                    "verbatim from the bcp_query output of the cited record_id(s) "
                    "(recognized media text counts if the cited record carries that "
                    "media), or cite the record that actually contains it; put paraphrases "
                    "in what/rationale instead of evidence")
        # 闸3 时间跨度（软警告）：一条线索混入相隔数天的两批记录，多半是两个事件。
        times = []
        for row in rows:
            text = str(row[2] or "").strip()
            try:
                times.append(time.strptime(text[:19], "%Y-%m-%d %H:%M:%S"))
            except ValueError:
                try:
                    times.append(time.strptime(text[:16], "%Y-%m-%d %H:%M"))
                except ValueError:
                    continue
        if len(times) >= 2:
            stamps = [time.mktime(t) for t in times]
            span_hours = (max(stamps) - min(stamps)) / 3600.0
            if span_hours > 48:
                return (f"cited records span about {span_hours:.0f} hours - confirm "
                        "you are not mixing two distinct events into one clue")
        return None
    finally:
        conn.close()


def _col_values_of(raw_json) -> dict:
    """Parse one records.col_values JSON blob into a dict (junk tolerated)."""
    try:
        doc = json.loads(raw_json) if raw_json else {}
    except Exception:
        return {}
    return doc if isinstance(doc, dict) else {}


def _resolve_refs(db_path: Path, record_ids: list, *, allow_empty: bool = False) -> list:
    """Resolve record ids to RECORD_REFs, refusing unknown ids.

    A clue is only useful if every cited record can be reopened, so an unknown
    record id is a hard failure rather than a silently dropped reference.
    allow_empty=True（save_clue 引用三道闸）：无锚点线索放行为空列表，storage
    层按 claim_type=INFERENCE 分流；其他调用方维持「至少一个」的硬要求。
    """
    ids = []
    for raw in record_ids or []:
        text = str(raw or "").strip()
        if text and text not in ids:
            ids.append(text)
    if not ids:
        if allow_empty:
            return []
        raise _Err("invalid_request", "record_ids must reference at least one evidence record")
    if len(ids) > _MAX_EVIDENCE_REFS:
        raise _Err("invalid_request", f"at most {_MAX_EVIDENCE_REFS} record ids are accepted")
    marks = ",".join("?" * len(ids))
    conn = sqlite3.connect(str(db_path))
    try:
        rows = conn.execute(
            f"SELECT id, module_code, substr(COALESCE(search_text,''),1,160) "
            f"FROM records WHERE id IN ({marks})", ids).fetchall()
    finally:
        conn.close()
    found = {r[0]: (r[1] or "", (r[2] or "").replace("\x01", " · ").strip())
             for r in rows}
    missing = [i for i in ids if i not in found]
    if missing:
        raise _Err("record_not_found",
                   f"record {missing[0]} is not in this evidence task")
    return [
        {"module_code": found[i][0], "record_id": i, "excerpt": found[i][1]}
        for i in ids
    ]


def _sources_of(refs: list) -> list:
    """Distinct module codes an evidence set draws on; >= 2 means 多证据印证."""
    seen = []
    for ref in refs:
        module_code = ref.get("module_code") or ""
        if module_code and module_code not in seen:
            seen.append(module_code)
    return seen


def _op_query_clues(req: dict) -> dict:
    """Query the clue library of one task (type/grade/status/keyword/record).

    The clue page is the heaviest thing the evidence center reads (a 200-row
    page carries ~500 KB once 三要素 and the cross-app map are in it) and the
    panel re-reads it on every scope switch, tab switch and review action. It is
    memoized against the task version, which every write bumps — so a saved or
    re-reviewed clue is visible on the very next read.
    """
    task_id = req.get("taskId") or ""
    filters = {key: req.get(key) for key in
               ("type", "grade", "status", "q", "record_id", "session_id",
                "min_grade", "cluster_key", "limit", "offset")}
    key = f"clues:{task_id}:{json.dumps(filters, sort_keys=True, ensure_ascii=False)}"
    return _cached([task_id], key, lambda: _read_clues(req))


def _read_clues(req: dict) -> dict:
    """One page of the clue library, plus each clue's cited Apps."""
    task_id = req.get("taskId") or ""
    _require_task_db(task_id)
    with _open(task_id) as store:
        page = store.get_clues(
            clue_type=req.get("type") or None,
            grade=req.get("grade") or None,
            status=req.get("status") or None,
            q=req.get("q") or None,
            record_id=req.get("record_id") or None,
            session_id=req.get("session_id") or None,
            min_grade=req.get("min_grade") or None,
            cluster_key=req.get("cluster_key") or None,
            limit=int(req.get("limit") or 200),
            offset=int(req.get("offset") or 0),
        )
        # 跨应用印证：每条线索的引用记录来自哪些 App（显示名，按引用量排序）。
        try:
            page["apps"] = store.clue_apps([c.get("id") for c in page.get("clues", [])])
        except Exception as exc:  # 印证标注是增强信息，失败不挡线索本身
            logger.warning("clue_apps failed: %s", exc)
            page["apps"] = {}
        return page


def _normalize_clue_type(raw: str, evidence: str) -> str:
    """把模型/引擎给的 type 归并到闭合枚举。

    规范值直接放行；**简短行为定性标签**（2-8 字、非句子）也直接放行——
    斗殴/伤害/寻衅滋事等侵犯人身权行为在 28 值枚举里没有贴合类别，历史上
    全被吞成「其他」（实测「管家亦」案 14 条线索 13 条「其他」，事件链
    行为节点随之变成「其他→其他」）。短标签放行后链节点与类型筛选拿到的
    是可读的行为词；长句仍按关键词映射归并，原写法不丢——追加成 evidence
    前缀（「【类型原判】…」），复核时能看到模型本想归的类。
    全都不命中时归「其他」。
    """
    text = str(raw or "").strip()
    if text in _CLUE_TYPE_ENUM:
        return text
    # 短行为标签放行：长度≤8、不含句读/空白（句子型 type 依旧走映射/归「其他」）。
    if 0 < len(text) <= 8 and not any(ch in text for ch in "，。；,.;:： （）()「」\t"):
        return text
    haystack = text + " " + str(evidence or "")
    low = haystack.lower()
    for target, keywords in _CLUE_TYPE_RULES:
        for keyword in keywords:
            if keyword in haystack or (keyword.isascii() and keyword in low):
                return target
    return "其他"


# 嫌疑指向分级（与证据可信度正交）：direct=直接涉案，suspicious=关联可疑，
# background=背景信息，process=过程记录（不该出现在线索库，仅为兼容保留）。
_SUSPICION_LEVELS = ("direct", "suspicious", "background", "process")


# ── 线索质量闸门（闸门1·产出侧）────────────────────────────────────────────
# 判据是拿 897 条存量线索实测定下来的，不是凭直觉写的。
#
# 方案原文要求把「检材登记信息 / 否定式结论 / 过程方法论 / 数据质量说明」一律
# 拒收。实测后发现那样会误伤对办案有用的留痕：
#   · 排除结论（「天露美容养生会所是持有人姥姥，旧线索 95 的涉黄推断应予撤销」）
#     能让接手的人不重复核查，丢掉等于让第二个人再查一遍；
#   · 数据质量说明（「便签 252 条是系统预置节气条目，计数先扣减」）直接影响
#     报告口径，是分析师最需要看到的东西。
# 这两类属于「该分流」而不是「该丢弃」，所以只打标记、由展示层折叠，不拒收。
#
# 唯一硬拒：纯检材登记元数据。它罗列的是检材自身属性（持有人姓名、证件号、
# 设备型号、采集时间），不是关于案件的事实陈述，案件基本情况里已经有了。
#
# 规则本体在 engine.storage（那里是唯一真源）：引擎自主研判不经 bridge 直接落库，
# 规则若只写在这里，它产的线索永远不带标记，而按方向重写又会把回填的标记抹掉。
# 这两个函数保留原名字做薄封装——_op_save_clue 和回填脚本都按老名字调用。
def _clue_registry_only(evidence: str) -> bool:
    """正文是否只是检材登记属性的罗列（判定为「不是线索」的唯一硬条件）。"""
    from engine.storage import clue_is_registry_only
    return clue_is_registry_only(evidence)


def _clue_quality_flags(clue_type: str, evidence: str, suspicion: str) -> list:
    """给一条线索打质量标记（只标注，不参与是否入库的判断）。"""
    from engine.storage import clue_quality_flags
    return clue_quality_flags(clue_type, evidence, suspicion)


def _build_narrative(f: dict) -> str:
    """要素串句：有多少串多少，缺的不硬造。三底线要素由调用方保证已齐。

    全要素示例：「韦石涛（17 岁机主）于 2026-07-22 14:13 在其 iPhone 13 上与
    1068603365xxx 短信互动，通过博彩引流话术持续接收『鲸跃银河』推送，涉嫌
    向未成年人实施赌博引流的违法触达（待定性）」

    中文叙述里用半角空格分接要素会让排版层把空格当词边界（研判记录/线索卡
    出现「字 词 分 离」的观感），这里仅在两侧都是 ASCII 词元时保留空格，
    中文内容一律用逗号衔接。"""
    who = str(f.get("who") or "").strip()
    what = str(f.get("what") or "").strip()
    violation = str(f.get("violation") or "").strip()

    def _is_asciiish(s: str) -> bool:
        # 词元以 ASCII 为主（账号/时间/型号等）时，衔接处保留空格更可读。
        body = re.sub(r"[\s\d]", "", s)
        if not body:
            return True
        ascii_n = sum(1 for ch in body if ord(ch) < 128)
        return ascii_n / len(body) > 0.5

    parts: list[str] = []
    if who:
        parts.append(who)
    when = str(f.get("when") or "").strip()
    if when:
        parts.append(f"于 {when}")
    where = str(f.get("where") or "").strip()
    if where:
        parts.append(f"在 {where}")
    with_whom = str(f.get("with_whom") or "").strip()
    if with_whom:
        parts.append(f"与 {with_whom}")
    if what:
        parts.append(what)
    how = str(f.get("how") or "").strip()
    if how:
        parts.append(f"（手段：{how}）")
    parts = [part for part in parts if part]
    chunks: list[str] = []
    for part in parts:
        if not chunks:
            chunks.append(part)
            continue
        prev = chunks[-1]
        joiner = " " if (_is_asciiish(prev) and _is_asciiish(part)) else "，"
        chunks.append(joiner + part)
    narrative = "".join(chunks)
    if violation:
        narrative += f"，涉嫌 {violation}"
    return narrative


# ── when 字段归一化（建议4·时间粒度稳定）──────────────────────────────────
# 模型提交的 when 是自由文本（实测 #1「2026-06-07 约04:00」精确、#10「4-5 月」
# 模糊），入库前归一成三种可机读形态之一，解析不了的原样保留（不硬拒——时间
# 缺失是检材特性，硬补只会逼模型编造）。归一结果附在 extra.when_normalized，
# 模型据此知道服务端怎么理解了它写的时间。
_WHEN_PATTERNS = (
    # ISO 区间：「2026-05-16 ~ 2026-05-17」/「2026-05-16 20:00 - 2026-05-16 22:00」
    (re.compile(r"^\s*(\d{4}-\d{2}-\d{2})(?:[ T]\d{2}:\d{2}(?::\d{2})?)?\s*[~～\-—至到]\s*"
                r"(\d{4}-\d{2}-\d{2})(?:[ T]\d{2}:\d{2}(?::\d{2})?)?\s*$"), "range"),
    # 精确时刻：「2026-06-07 04:00」/「2026-06-07 04:00:00」
    (re.compile(r"^\s*\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2})?\s*$"), "instant"),
    # 纯日期：「2026-06-07」
    (re.compile(r"^\s*\d{4}-\d{2}-\d{2}\s*$"), "date"),
)


def _normalize_when(raw: str) -> dict:
    """把一条 when 文本归类为 instant/date/range/unparsed 四态。

    返回 {raw, kind, value}：value 是去掉修饰词的规范文本（instant/date 原样、
    range 以「~」连接），unparsed 时 value 为空。纯列举（「04-09、04-20」）
    与模糊区间（「4-5 月」）保持 unparsed——它们本身就是多事件或无精确时间的
    表述，硬归一会丢信息。"""
    text = str(raw or "").strip()
    if not text:
        return {"raw": "", "kind": "absent", "value": ""}
    if text in ("未载明", "未知", "不明"):
        return {"raw": text, "kind": "unspecified", "value": ""}
    for pattern, kind in _WHEN_PATTERNS:
        m = pattern.match(text)
        if not m:
            continue
        if kind == "range":
            return {"raw": text, "kind": "range",
                    "value": f"{m.group(1)} ~ {m.group(2)}"}
        return {"raw": text, "kind": kind, "value": text.replace("T", " ").strip()}
    return {"raw": text, "kind": "unparsed", "value": ""}


def _op_save_clue(req: dict) -> dict:
    """Persist one model-authored clue bound to real evidence records.

    要素门槛（线索价值重构）：who/what/violation 三底线缺一拒收——「谁干了什么、
    违反了什么」说不清的条目不是线索。when/where/with_whom/how 是加分要素，
    有则必录；narrative 由服务端从要素串句生成，模型不用自己拼。

    dry_run=true（建议1·预检合并）：跑完全部校验（要素/类型/罗列判定/引用三道
    闸）但**不写库**，一次性返回「要素缺口 + 类型归一结果 + 引文核验 + 判重预
    告」的组合预览。模型一次补齐后再真交，替代「交→拒→补→再交」的逐要素试错
    循环（实测管家亦案 29 次调用仅 14 条落库，48% 成功率，大半消耗在单要素
    往返上）。dry_run 永不改库、不产生 duplicate 行。"""
    from engine.storage import RecordStore
    task_id = req.get("taskId") or ""
    db_path = _require_task_db(task_id)
    request = req.get("request") or {}
    dry_run = bool(request.get("dry_run"))
    raw_type = str(request.get("type") or "").strip()
    evidence = str(request.get("evidence") or "").strip()
    confidence = str(request.get("confidence") or "").strip()
    status = str(request.get("status") or "draft").strip()
    # 预检把所有可判项收集成一个诊断清单；真写路径遇错照旧抛 _Err（行为不变）。
    precheck: list[dict] = []
    if not raw_type:
        if dry_run:
            precheck.append({"field": "type", "severity": "blocking",
                             "message": "type is required"})
        else:
            raise _Err("invalid_request", "type is required")
    if not evidence:
        if dry_run:
            precheck.append({"field": "evidence", "severity": "blocking",
                             "message": "evidence is required"})
        else:
            raise _Err("invalid_request", "evidence is required")
    if confidence not in _CONFIDENCE_GRADES:
        if dry_run:
            precheck.append({"field": "confidence", "severity": "blocking",
                             "message": "confidence must be strong, cross or pending"})
        else:
            raise _Err("invalid_request", "confidence must be strong, cross or pending")
    if status not in _CLUE_STATUSES:
        if dry_run:
            precheck.append({"field": "status", "severity": "blocking",
                             "message": "status must be draft, confirmed or rejected"})
        else:
            raise _Err("invalid_request", "status must be draft, confirmed or rejected")
    # 要素门槛：三底线缺一拒收，报缺口让 Agent 补查后再交。
    who = str(request.get("who") or "").strip()
    what = str(request.get("what") or "").strip()
    violation = str(request.get("violation") or "").strip()
    missing = [name for name, value in
               (("who", who), ("what", what), ("violation", violation)) if not value]
    if missing:
        if dry_run:
            precheck.append({
                "field": "elements", "severity": "blocking",
                "message": "clue element(s) missing: " + ", ".join(missing)
                + " - a clue must state WHO did WHAT violating WHAT; query the "
                + "evidence for the missing elements, or keep the material in "
                + "your reply text instead of the clue library"})
        else:
            raise _Err(
                "invalid_request",
                "clue element(s) missing: " + ", ".join(missing)
                + " - a clue must state WHO did WHAT violating WHAT; "
                + "query the evidence for the missing elements, or keep the material "
                + "in your reply text instead of the clue library")
    suspicion = str(request.get("suspicion") or "").strip()
    if suspicion and suspicion not in _SUSPICION_LEVELS:
        if dry_run:
            precheck.append({"field": "suspicion", "severity": "blocking",
                             "message": "suspicion must be direct, suspicious, background or process"})
        else:
            raise _Err("invalid_request",
                       "suspicion must be direct, suspicious, background or process")
    # 类型归一（预检同样跑，模型在提交前就知道 type 会被归并成什么）。
    # BugFix(2026-12-02): 前缀只允许进落库值，不能污染逐字引文闸的输入——
    # 「【类型原判：…】」不在检材原文里，先注入再校验会让归并类型的线索
    # 100% 触发 verbatim 拒收（evidence 校验必须用原始引文）。
    evidence_raw = str(request.get("evidence") or "")
    if raw_type:
        clue_type = _normalize_clue_type(raw_type, evidence)
        if clue_type != raw_type and not dry_run:
            evidence = f"【类型原判：{raw_type}】{evidence}"
    else:
        clue_type = raw_type
    # 引用三道闸（#24）：存在性 → 逐字引文 → 时间跨度软警告。dry_run 模式下
    # 引发 _Err 的前两道闸转为诊断项（blocking），第三道闸（软警告）保持警告。
    citation_warning = None
    if dry_run:
        ids = []
        for raw in request.get("record_ids") or []:
            text = str(raw or "").strip()
            if text and text not in ids:
                ids.append(text)
        if ids:
            if len(ids) > _MAX_EVIDENCE_REFS:
                precheck.append({"field": "record_ids", "severity": "blocking",
                                 "message": f"at most {_MAX_EVIDENCE_REFS} record ids are accepted"})
            else:
                marks = ",".join("?" * len(ids))
                conn = sqlite3.connect(str(_task_db_path(task_id)))
                try:
                    rows = conn.execute(
                        f"SELECT id, col_values, occur_local FROM records WHERE id IN ({marks})",
                        ids).fetchall()
                finally:
                    conn.close()
                found_ids = {str(r[0]) for r in rows}
                miss = [i for i in ids if i not in found_ids]
                if miss:
                    precheck.append({
                        "field": "record_ids", "severity": "blocking",
                        "message": "record id(s) not in this evidence task: "
                        + ", ".join(miss[:5]) + (" ..." if len(miss) > 5 else "")
                        + " - re-run bcp_query to locate the real record_id(s) first"})
                else:
                    evidence_text = str(evidence_raw or "")
                    if evidence_text.strip():
                        norm = re.sub(r"\s+", "", evidence_text)
                        haystack = "".join(
                            str(v) for row in rows
                            for v in _col_values_of(row[1]).values())
                        if norm and norm not in re.sub(r"\s+", "", haystack):
                            precheck.append({
                                "field": "evidence", "severity": "blocking",
                                "message": "evidence is not a verbatim quote of the cited "
                                f"record(s): \"{evidence_text.strip()[:40]}\"... - evidence must "
                                "be copied verbatim from the bcp_query output of the cited "
                                "record_id(s), or cite the record that actually contains it; "
                                "put paraphrases in what/rationale instead of evidence"})
                    times = []
                    for row in rows:
                        text = str(row[2] or "").strip()
                        try:
                            times.append(time.strptime(text[:19], "%Y-%m-%d %H:%M:%S"))
                        except ValueError:
                            try:
                                times.append(time.strptime(text[:16], "%Y-%m-%d %H:%M"))
                            except ValueError:
                                continue
                    if len(times) >= 2:
                        stamps = [time.mktime(t) for t in times]
                        span_hours = (max(stamps) - min(stamps)) / 3600.0
                        if span_hours > 48:
                            citation_warning = (
                                f"cited records span about {span_hours:.0f} hours - confirm "
                                "you are not mixing two distinct events into one clue")
    else:
        citation_warning = _validate_clue_citations(
            task_id, request.get("record_ids"), evidence_raw)
    # 硬拒：纯检材登记属性罗列。实测存量里这类条目全是「持有人姓名／证件号／
    # 设备型号」的重复表述（同一份包能被反复写成十几条），对案件推进零贡献，
    # 而案件基本情况里已经有准确值。报错必须给出改法，否则 Agent 会换个措辞
    # 继续塞同一个内容。dry_run 下转为 blocking 诊断。
    if evidence and _clue_registry_only(evidence):
        message = ("evidence only lists evidence-package registry attributes (holder "
                   "name / id number / device model / collection time) - that is case "
                   "profile material, not a clue. State the act instead: WHO did WHAT "
                   "violating WHAT, citing the records that show it. If the listing "
                   "itself matters, keep it in your reply text")
        if dry_run:
            precheck.append({"field": "evidence", "severity": "blocking",
                             "message": message})
        else:
            raise _Err("invalid_request", message)
    refs = _resolve_refs(db_path, request.get("record_ids"), allow_empty=True)
    sources = _sources_of(refs)
    grade, reliability = _CONFIDENCE_GRADES[confidence]
    if confidence == "cross" and len(sources) >= 2:
        grade = "较高可信"
    finding = {
        "direction": str(request.get("direction") or "模型研判"),
        "type": clue_type,
        "evidence": evidence,
        "source": str(request.get("source") or "、".join(sources)),
        "record_ids": [ref["record_id"] for ref in refs],
        "evidence_grade": grade,
        "evidence_reliability": reliability,
        "reasoning": str(request.get("rationale") or ""),
        "corroborated_by": sources,
        "status": status,
    }
    # 要素结构化：三底线已校验非空，加分要素有则录；narrative 服务端串句。
    when_norm = None
    for key in ("who", "what", "violation", "when", "where", "with_whom", "how"):
        value = str(request.get(key) or "").strip()
        if value:
            finding[key] = value
    if finding.get("when"):
        when_norm = _normalize_when(finding["when"])
        if when_norm["kind"] == "unparsed":
            # 只提示不拒收：模糊时间是检材特性，模型写了比不写强。
            precheck.append({
                "field": "when", "severity": "warning",
                "message": "when is free prose and stays machine-unreadable; "
                "prefer 'YYYY-MM-DD HH:MM', a bare 'YYYY-MM-DD', an ISO range "
                "'A ~ B', or 未载明 - do not invent precision, but when the "
                "cited records carry exact times, use them"})
    finding["narrative"] = _build_narrative(finding)
    # 事件聚类键（批2 治线索杂乱）：归一化主体+类型+日期日桶。同键线索在
    # 线索库聚成一簇（簇头=最高可信度，其余是佐证）。主体或日期缺失时不
    # 聚类——没有可分性的条目硬聚只会造出大杂烩簇。
    cluster_key = _cluster_key_of(finding)
    if cluster_key:
        finding["cluster_key"] = cluster_key
    if suspicion:
        finding["suspicion"] = suspicion
    # 质量标记（闸门1）：写入时不拒收，只记录问题类型，由展示层决定折叠还是
    # 单独成区——「核查排除」这类有留痕价值，「数据质量」影响报告口径，都不能
    # 因为不够「像线索」就丢掉。
    quality_flags = _clue_quality_flags(clue_type, evidence, suspicion)
    if quality_flags:
        finding["quality_flags"] = quality_flags
    # 产出这条线索的分析会话：复核时用它把「本轮结论」与「既有线索」分开。
    session_id = str(request.get("session_id") or "").strip()
    if session_id:
        finding["session_id"] = session_id
    # 产出这条线索的专家（C6 溯源埋点）：工具层从会话绑定解析，形状
    # {expertId, version}。无绑定时不写键，人工录入路径自然为空。
    expert_binding = request.get("expert_binding")
    if isinstance(expert_binding, dict) and str(expert_binding.get("expertId") or "").strip():
        finding["expert_binding"] = {
            "expertId": str(expert_binding.get("expertId")).strip(),
            "version": expert_binding.get("version")
            if isinstance(expert_binding.get("version"), int) else None,
        }
    if when_norm is not None:
        finding["when_normalized"] = when_norm
    # 写侧自检（不是闸）：who 里串了两个人且 with_whom 空 → 图谱会把两人画成一个点。
    # 只提示不拒收；单主体线索不会命中，避免逼模型编造对方主体。
    subject_hint = _multi_subject_hint(
        finding.get("who"), finding.get("with_whom"))
    # ── dry_run 出口：不写库，返回组合预览 ────────────────────────────────
    if dry_run:
        blocking = [p for p in precheck if p["severity"] == "blocking"]
        warnings = [p["message"] for p in precheck if p["severity"] == "warning"]
        if citation_warning:
            warnings.append(citation_warning)
        if subject_hint:
            warnings.append(subject_hint)
        dup = None
        if not blocking:
            # 判重预告：insert_clue 的 T1/T2 语义，让模型提交前就知道「这条已在库」。
            try:
                with RecordStore(task_id) as store:
                    dup = store.find_duplicate(finding)
            except Exception:
                dup = None
        dup_note = None
        if dup is not None and dup.get("level") in ("exact", "anchor"):
            existing = dup.get("clue") or {}
            dup_note = (f"this finding would be treated as a duplicate (level: "
                        f"{dup.get('level')}) of existing clue id {existing.get('id')} - "
                        "do not file it; reference that id instead")
        elif dup is not None and dup.get("level") == "near":
            existing = dup.get("clue") or {}
            dup_note = (f"a near-duplicate exists (clue id {existing.get('id')}); "
                        "filing proceeds but the row gets near_dup + dup_of - "
                        "consider citing that id or updating it instead")
        return {
            "dry_run": True,
            "ok": not blocking,
            "blocking_issues": [p["message"] for p in blocking],
            "warnings": warnings,
            "type_normalized": clue_type,
            "type_changed": clue_type != raw_type,
            "when_normalized": when_norm,
            "cluster_key": cluster_key,
            "quality_flags": quality_flags,
            "resolved_record_ids": [ref["record_id"] for ref in refs],
            "corroborating_sources": sources,
            "duplicate_preview": dup_note,
            "missing_soft_elements": [k for k in ("when", "where")
                                      if not str(request.get(k) or "").strip()],
            "note": ("precheck only - nothing was filed. Fix blocking_issues, then "
                     "resubmit the same call with dry_run=false (or omitted) to "
                     "actually file the clue. One pass here replaces the "
                     "submit-reject-fix loop"),
        }
    with RecordStore(task_id) as store:
        clue = store.insert_clue(finding)
    _bump(task_id)
    # 判重命中（T1 精确 / T2 同锚同型）：insert_clue 没有新增行，返回的是库里
    # 已有的那条。照常成功响应，但带上 duplicate 标记与提示——模型看到「这条
    # 已存在」就不会换措辞再交第三遍。
    dup_level = clue.pop("duplicate", None)
    # 提示统一在这里汇一次：三处返回分支（缺要素 / 判重 / 正常）共用同一份 warnings。
    hints = [text for text in (citation_warning, subject_hint) if text]
    # 缺失要素回显（二期定向补证）：入库口推导的 missing_elements 直接出现在
    # 工具输出里，模型交完线索立刻知道「还缺什么、往哪查」。时地（when/where）
    # 缺失只提示不强求——线上交易常没有地点，硬补会逼模型编造。
    missing_now = list(clue.get("missing_elements") or [])
    if missing_now:
        hard = [k for k in missing_now if k in ("who", "what", "violation")]
        soft = [k for k in missing_now if k in ("when", "where")]
        hint = ("this clue is missing element(s): " + ", ".join(missing_now) + ". ")
        if hard:
            hint += ("Query the archives for the hard-missing element(s) ("
                     + ", ".join(hard) + ") and resubmit with them filled - "
                     "a clue without WHO did WHAT violating WHAT cannot be graded. ")
        if soft:
            hint += ("The soft-missing element(s) (" + ", ".join(soft)
                     + ") improve verifiability: look for timestamps or locations "
                     "in the cited records, but do not invent them.")
        if dup_level:
            hint += "Note: this finding matches existing clue id " \
                    + str(clue.get("id")) + " (duplicate: " + str(dup_level) + ")."
        result = {
            "clue": clue,
            "record_refs": refs,
            "corroborating_sources": sources,
            "missing_elements": missing_now,
            "note": hint,
        }
        if hints:
            result["warnings"] = hints
        return result
    if dup_level:
        result = {
            "clue": clue,
            "record_refs": refs,
            "corroborating_sources": sources,
            "duplicate": dup_level,
            "note": (f"this finding is already in the library as clue id {clue.get('id')} "
                     f"(duplicate: {dup_level}); no new row was filed. Do not resubmit it - "
                     "reference this id in your report and move on to the next finding"),
        }
        if hints:
            result["warnings"] = hints
        return result
    result = {
        "clue": clue,
        "record_refs": refs,
        "corroborating_sources": sources,
    }
    if hints:
        result["warnings"] = hints
    return result


def _op_update_clue(req: dict) -> dict:
    """更正一条已入库线索的内容要素（11.12 P0）。

    模型在研判中发现既有线索有误（方向标反、要素缺失、定性偏了）时，
    用本工具原地更正而不是「另落一条更正版」——后者会让同一事件留两条
    相近线索，链和报告都重复。reason 必填（写进修订历史，留痕可追溯）；
    每个字段的变更前后值都入 extra.revision_history。"""
    from engine.storage import RecordStore
    task_id = req.get("taskId") or ""
    _require_task_db(task_id)
    request = req.get("request") or {}
    clue_id = int(request.get("clue_id") or 0)
    reason = str(request.get("reason") or "").strip()
    if not clue_id:
        raise _Err("invalid_request", "clue_id is required")
    if len(reason) < 4:
        raise _Err(
            "invalid_request",
            "reason is required (>=4 chars): state WHAT was wrong and WHY the "
            "new value is correct, e.g. 'direction reversed: record 10/3248 "
            "shows the handset sent the message, not the peer'")
    changes = request.get("changes")
    if not isinstance(changes, dict) or not changes:
        raise _Err(
            "invalid_request",
            "changes is required: an object of updatable fields, allowed keys: "
            "who, what, violation, when, where, with_whom, how, suspicion, "
            "rationale. evidence/type are NOT updatable - retire this clue and "
            "file a corrected one instead")
    with RecordStore(task_id) as store:
        clue, rejected = store.update_clue(clue_id, changes, reason)
    if clue is None:
        raise _Err("clue_not_found", f"clue {clue_id} is not in task {task_id} "
                   "(or it is retired - restore it with bcp_retire_clue first)")
    if rejected:
        raise _Err(
            "invalid_request",
            "these fields were rejected: " + ", ".join(rejected)
            + ". Allowed keys: who, what, violation, when, where, with_whom, "
            "how, suspicion, rationale. Resubmit without them")
    _bump(task_id)
    return {"clue": clue,
            "note": "clue updated; revision history recorded in extra. "
                    "If the correction changes the event's meaning, also "
                    "check chains citing this clue (bcp_query_clues) and "
                    "rebuild them if needed."}


def _op_retire_clue(req: dict) -> dict:
    """软废弃一条线索（11.12 P0）：留痕、不物理删。

    用于结论被推翻的线索（方向搞反、引错记录、混入另一事件的材料）。
    superseded_by 传更正版线索的 id（如有），前端会显示「已作废 → 以 #N
    为准」。恢复用 action=restore。build_chain 与报告导出会跳过已废弃线索。"""
    from engine.storage import RecordStore
    task_id = req.get("taskId") or ""
    _require_task_db(task_id)
    request = req.get("request") or {}
    clue_id = int(request.get("clue_id") or 0)
    action = str(request.get("action") or "retire").strip()
    reason = str(request.get("reason") or "").strip()
    superseded_by = int(request.get("superseded_by") or 0)
    if not clue_id:
        raise _Err("invalid_request", "clue_id is required")
    if action not in ("retire", "restore"):
        raise _Err("invalid_request", "action must be retire or restore")
    if action == "retire" and len(reason) < 4:
        raise _Err(
            "invalid_request",
            "reason is required (>=4 chars): state WHY the clue is being "
            "retired, e.g. 'speaker direction reversed; superseded by clue "
            "18 which cites the same records correctly'")
    with RecordStore(task_id) as store:
        clue = store.retire_clue(clue_id, reason,
                                 superseded_by=superseded_by,
                                 actor="agent")
    if clue is None:
        raise _Err("clue_not_found", f"clue {clue_id} is not in task {task_id}")
    _bump(task_id)
    if action == "restore":
        return {"clue": clue, "note": "clue restored to the active library."}
    return {"clue": clue,
            "note": "clue retired (kept in library, excluded from chains and "
                    "reports). Do NOT delete it from your narrative - just "
                    "stop citing it. If you filed a corrected version, put "
                    "its id in superseded_by so the UI can show 'voided, "
                    "see #N'."}


def _op_update_clue_status(req: dict) -> dict:
    """Set the human review state of one clue."""
    from engine.storage import RecordStore
    task_id = req.get("taskId") or ""
    db_path = _require_task_db(task_id)
    clue_id = req.get("clue_id")
    status = str(req.get("status") or "").strip()
    if status not in _CLUE_STATUSES:
        raise _Err("invalid_request", "status must be draft, confirmed or rejected")
    # 复核备注（价值重构收尾）：确认/驳回时的一句话理由，落进 extra.review_note，
    # 复核链可追溯。
    note = str(req.get("note") or "").strip()
    with RecordStore(task_id) as store:
        clue = store.set_clue_status(clue_id, status)
    if clue is None:
        raise _Err("clue_not_found", f"clue {clue_id} is not in task {task_id}")
    if note:
        try:
            extra = json.loads(clue.get("extra") or "{}")
            if not isinstance(extra, dict):
                extra = {}
        except Exception:
            extra = {}
        extra["review_note"] = note[:200]
        extra["review_note_at"] = time.strftime("%Y-%m-%d %H:%M:%S")
        conn = sqlite3.connect(str(db_path))
        try:
            conn.execute(
                "UPDATE clues SET extra = ? WHERE id = ?",
                (json.dumps(extra, ensure_ascii=False), clue_id))
            conn.commit()
        finally:
            conn.close()
        clue["extra"] = json.dumps(extra, ensure_ascii=False)
    _bump(task_id)
    return {"clue": clue}


def _clean_stages(raw, clues: list) -> list:
    """清洗模型提交的叙事阶段：悬空/越界的 clue_id 剔除，空标题丢弃。

    阶段的原文引用全部由 clue_ids 从线索库确定性补水渲染，所以这里必须保证
    每个引用都落在本链线索集内——模型多写一个 id，前端就多一条凭空引用。
    refs（原话印证）是模型的自由摘录，编造风险比 clue_id 更高，所以每条
    quote 必须是本段任一引用线索原文（去空白归一后）的子串，否则整条剔除：
    节点标题和要素叙述可以概括，原话一个字都不能是模型写的。
    """
    if not isinstance(raw, list):
        return []

    def norm(text: str) -> str:
        return "".join(str(text).split())

    valid = {int(c.get("id")) for c in clues if c.get("id") is not None}
    evidence_by_id = {int(c.get("id")): norm(c.get("evidence") or "")
                      for c in clues if c.get("id") is not None}
    out = []
    for item in raw[:16]:
        if not isinstance(item, dict):
            continue
        title = str(item.get("title") or "").strip()
        if not title:
            continue
        ids = []
        for value in (item.get("clue_ids") or []):
            try:
                iv = int(value)
            except (TypeError, ValueError):
                continue
            if iv in valid and iv not in ids:
                ids.append(iv)
        stage = {"title": title[:120], "clue_ids": ids}
        phase = str(item.get("phase") or "").strip()
        if phase:
            stage["phase"] = phase[:20]
        detail = str(item.get("detail") or "").strip()
        if detail:
            stage["detail"] = detail[:400]
        refs = []
        for ref in (item.get("refs") or []):
            if len(refs) >= 3:
                break  # 上限只对「校验通过」的引用计数，编造的不占配额
            if not isinstance(ref, dict):
                continue
            quote = str(ref.get("quote") or "").strip()
            if len(quote) < 4:
                continue
            nq = norm(quote)
            # 摘录必须原样出自本段引用的线索原文（去空白比对），否则视为编造。
            if len(nq) >= 4 and any(nq in evidence_by_id[i] for i in ids):
                entry = {"quote": quote[:160]}
                note = str(ref.get("note") or "").strip()
                if note:
                    entry["note"] = note[:100]
                refs.append(entry)
        if refs:
            stage["refs"] = refs
        out.append(stage)
    return out


def _merge_stages(new_stages: list, old_stages_raw, existing_ids: set) -> list:
    """合并新旧叙事阶段：旧弧线里新弧线没覆盖的线索节点抢救回链尾。

    合并建链时 clue_ids 取新旧并集，而模型重交的 stages 往往只编排新提交
    的线索——旧链线索不被新弧线任何节点引用，前端把未引用线索全塞进
    「其他细节」兜底组固定排最后，渲染成无日期的细节空壳、最早的事件坠
    到整条弧线末尾。规则：
    - 新弧线全覆盖 → 尊重模型重交的完整编排，原样返回（提交序）。
    - 新弧线部分覆盖 → 逐个旧 stage 取 clue_ids 与未覆盖 id 的交集，交集
      为空丢弃（避免与新弧线重复叙述），非空则 title/phase/detail/refs
      原文保留、clue_ids 收缩为交集子集，追加在新弧线之后。维持提交序
      纪律，不做时间重排（11.11 反转的教训）。
    - 新弧线为空 → 返回清洗过的旧 stages 全量（保持 fallback 行为）。
    旧 stages 的 refs 是写入时已过 _clean_stages 逐字闸的原话印证，直接
    沿用不重校验；悬空 id（线索已删/不在本链）剔除后 refs 保留原样。
    总节点数上限 24（新 16 + 旧抢救 8，防膨胀）。
    """
    try:
        parsed = json.loads(old_stages_raw) if isinstance(old_stages_raw, str) \
            else old_stages_raw
    except Exception:
        parsed = []
    old_stages = [s for s in parsed if isinstance(s, dict)] \
        if isinstance(parsed, list) else []

    def rescued_ids(stage: dict, pool: set) -> list:
        ids = []
        for value in (stage.get("clue_ids") or []):
            try:
                iv = int(value)
            except (TypeError, ValueError):
                continue
            if iv in pool and iv not in ids:
                ids.append(iv)
        return ids

    # 悬空 id 剔除；剔除后 clue_ids 为空的 stage 直接丢弃。
    rescued = []
    for stage in old_stages:
        ids = rescued_ids(stage, existing_ids)
        if not ids:
            continue
        kept = dict(stage)
        kept["clue_ids"] = ids
        rescued.append(kept)

    if not new_stages:
        return rescued[:24]
    covered = set()
    for stage in new_stages:
        covered.update(rescued_ids(stage, existing_ids))
    if covered >= existing_ids:
        return list(new_stages)
    uncovered = existing_ids - covered
    out = list(new_stages)
    for stage in rescued:
        if len(out) >= 24:
            break
        ids = [iv for iv in stage.get("clue_ids") or [] if iv in uncovered]
        if not ids:
            continue
        kept = dict(stage)
        kept["clue_ids"] = ids
        out.append(kept)
    return out


def _report_stages(raw) -> list:
    """组合报告用的阶段投影：解析 stages JSON，保留 phase/title/detail 与
    refs（quote/note）。报告是只读展示层，不做闸门校验——入库前 _clean_stages
    已保证 refs 是逐字摘录；这里只做形状清洗，坏数据静默丢弃不炸报告。"""
    if not raw:
        return []
    try:
        stages = _json.loads(raw) if isinstance(raw, str) else raw
    except Exception:
        return []
    if not isinstance(stages, list):
        return []
    out = []
    for item in stages[:16]:
        if not isinstance(item, dict) or not str(item.get("title") or "").strip():
            continue
        stage = {
            "phase": str(item.get("phase") or "").strip()[:20],
            "title": str(item.get("title")).strip()[:120],
            "detail": str(item.get("detail") or "").strip()[:400],
            "refs": [],
        }
        for ref in (item.get("refs") or [])[:3]:
            if not isinstance(ref, dict):
                continue
            quote = str(ref.get("quote") or "").strip()
            if not quote:
                continue
            note = str(ref.get("note") or "").strip()
            stage["refs"].append({"quote": quote[:160], "note": note[:100]})
        out.append(stage)
    return out


def _op_build_chain(req: dict) -> dict:
    """Assemble one person/place/action/time chain over already-saved clues."""
    from engine.storage import RecordStore
    task_id = req.get("taskId") or ""
    db_path = _require_task_db(task_id)
    request = dict(req.get("request") or {})
    clue_ids = list(request.get("clue_ids") or [])
    if not clue_ids:
        raise _Err("invalid_request", "clue_ids must reference at least one saved clue")
    with RecordStore(task_id) as store:
        # 建链去重（时间线重复的源头治理）：新链的线索集与任一已有链的**包含率**
        # ≥80% 时不再另立一条，而是并进那条链——并集线索、并集主体/地点、时间取
        # 更宽的那个、摘要留信息更多的那个，id 沿用旧链。
        #
        # 为什么不用 Jaccard：小链被大链吃掉时 Jaccard 只有一半（2 条 vs 3 条共享
        # 2 条 = 0.4），实测 1b753e4a 里「丽江大美约架」一个事件被建成 4 条链，
        # 条条都过得了 Jaccard 阈值。为什么不再报错拒绝：agent 补到新证据时没有
        # 「更新旧链」的入口，拒绝只会让它换个标题再建一条。
        merge = None
        new_set = {int(c) for c in clue_ids if str(c).isdigit()}
        if len(new_set) >= 2:
            try:
                conn = sqlite3.connect(str(db_path))
                try:
                    existing_rows = conn.execute(
                        "SELECT id,title,clue_ids,summary,time_start,time_end,"
                        "persons,locations,created_at,stages FROM event_chains").fetchall()
                finally:
                    conn.close()
            except Exception:
                existing_rows = []
            for row in existing_rows:
                chain_id, title, clue_ids_json = row[0], row[1], row[2]
                try:
                    old_set = {int(x) for x in json.loads(clue_ids_json or "[]")
                               if str(x).isdigit()}
                except Exception:
                    continue
                if not old_set:
                    continue
                cover = len(new_set & old_set) / max(1, min(len(new_set), len(old_set)))
                if cover >= _CHAIN_MERGE_COVER:
                    merge = {"id": chain_id, "title": title, "set": old_set,
                             "summary": row[3], "start": row[4], "end": row[5],
                             "persons": row[6], "locations": row[7],
                             "created_at": row[8], "stages": row[9], "cover": cover}
                    break
        if merge:
            union = sorted(merge["set"] | new_set)
            request["clue_ids"] = union
            clue_ids = union
            if not str(request.get("title") or "").strip():
                request["title"] = merge["title"] or ""
            # 摘要留信息更多的那个：合并是为了去重，不是为了改写已有结论。
            if len(str(merge["summary"] or "")) > len(str(request.get("summary") or "")):
                request["summary"] = merge["summary"]
            for key, raw in (("persons", merge["persons"]),
                             ("locations", merge["locations"])):
                merged = []
                try:
                    old_values = json.loads(raw or "[]")
                except Exception:
                    old_values = []
                for value in list(old_values) + list(request.get(key) or []):
                    text = str(value).strip()
                    if text and text not in merged:
                        merged.append(text)
                request[key] = merged

        clues = store.get_clues_by_ids(clue_ids)
        if not clues:
            raise _Err("clue_not_found", "none of the given clue ids exist in this task")
        # 软废弃闸门（11.12 P0）：引用已废弃线索直接报错，并告知替代线索 id——
        # 让模型当场改提交（换掉该 id），而不是把废线索悄悄织进链里。
        retired_ids: list[int] = []
        superseded_map: dict[int, int] = {}
        for c in clues:
            try:
                cx = json.loads(c.get("extra") or "{}")
            except Exception:
                cx = {}
            if isinstance(cx, dict) and cx.get("retired"):
                retired_ids.append(int(c.get("id") or 0))
                sb = int(cx.get("superseded_by") or 0)
                if sb:
                    superseded_map[int(c.get("id") or 0)] = sb
        if retired_ids:
            parts = []
            for rid in retired_ids:
                sb = superseded_map.get(rid)
                parts.append(f"clue {rid} (superseded by clue {sb})" if sb
                             else f"clue {rid} (no replacement filed)")
            raise _Err(
                "clue_retired",
                "these clue(s) have been retired and cannot anchor a chain: "
                + "; ".join(parts)
                + ". Resubmit with the retired id(s) replaced"
                + ("" if not superseded_map else " by their superseding clue id(s)")
                + " or removed")

        # 叙事阶段（v2）：合并建链时旧弧线里新弧线没覆盖的线索节点由
        # _merge_stages 抢救回链尾；没提交（旧客户端/补线索重交）沿用旧阶段。
        new_stages = _clean_stages(request.get("stages"), clues)
        existing_ids = {int(c["id"]) for c in clues if c.get("id") is not None}
        old_stages_raw = merge.get("stages") if merge else None
        stages = _merge_stages(new_stages, old_stages_raw, existing_ids)

        refs = []
        for clue in clues:
            for record_id in clue.get("record_ids") or []:
                try:
                    refs.extend(_resolve_refs(db_path, [record_id]))
                except _Err:
                    continue  # a stale reference must not block the chain
        sources = _sources_of(refs)
        persons = [str(p) for p in (request.get("persons") or []) if str(p).strip()]
        locations = [str(p) for p in (request.get("locations") or []) if str(p).strip()]
        time_range = request.get("time_range") or {}
        time_start = str(time_range.get("start") or "")
        time_end = str(time_range.get("end") or "")
        if not time_start or not time_end:
            times = sorted(str(c.get("time") or "") for c in clues if c.get("time"))
            time_start = time_start or (times[0] if times else "")
            time_end = time_end or (times[-1] if times else "")
        # 合并进旧链时，时间轴取两者更宽的那一段：新补的线索可能把事件往前推。
        if merge:
            if merge["start"] and (not time_start or merge["start"] < time_start):
                time_start = merge["start"]
            if merge["end"] and (not time_end or merge["end"] > time_end):
                time_end = merge["end"]
        # 行为节点标签：显式 actions 优先；缺省时用线索的 what 要素（一句话
        # 动词短语，正是行为节点该有的语义），再退化到 type。type 全是「其他」
        # 时链上会出现「其他→其他」的无效节点（实测「管家亦」案），what 兜底
        # 让时间线每个节点都可读。
        def _action_label_of(clue: dict) -> str:
            try:
                cx = json.loads(clue.get("extra") or "{}")
            except Exception:
                cx = {}
            what = str(cx.get("what") or "").strip() if isinstance(cx, dict) else ""
            if what:
                return what[:60]
            return str(clue.get("type") or "线索")

        if request.get("actions") and len(request["actions"]) >= len(clues):
            actions = list(request["actions"])
        else:
            actions = [_action_label_of(c) for c in clues]

        nodes, links = [], []
        # 人员/地点/时间节点不再留空壳：锚定提到它们的线索。锚定规则——
        # 人员/地点出现在某条线索的 evidence（或类型）里，或出现在该链的
        # 主体线索（首条）中，就绑定那条线索的 id 与引用记录。找不到来源的
        # 标 pending_anchors，提示模型补查，而不是静默出空节点。
        anchor_pool = [
            (c, str(c.get("evidence") or "") + " " + str(c.get("type") or ""))
            for c in clues
        ]

        def anchors_for(label: str) -> list[tuple[dict, str]]:
            label = str(label or "").strip()
            if not label:
                return []
            hits = [(c, text) for c, text in anchor_pool if label in text]
            if hits:
                return hits
            # 兜底：标签可能是「张三(受害人)」这类复合写法，按最长词元匹配。
            for token in sorted(
                    (part for part in label.replace("(", " ").replace("（", " ")
                     .replace(")", " ").replace("）", " ").split() if len(part) >= 2),
                    key=len, reverse=True):
                hits = [(c, text) for c, text in anchor_pool if token in text]
                if hits:
                    return hits
            return []

        def node_with(kind: str, label: str) -> dict:
            hits = anchors_for(label)
            clue_ids = sorted({int(c.get("id")) for c, _ in hits if c.get("id") is not None})
            record_ids: list[str] = []
            for c, _ in hits:
                for rid in c.get("record_ids") or []:
                    if rid not in record_ids:
                        record_ids.append(rid)
            node = {"kind": kind, "label": label, "clue_ids": clue_ids,
                    "record_ids": record_ids[:20]}
            if not clue_ids:
                node["pending_anchors"] = True
            return node

        for person in persons:
            nodes.append(node_with("person", person))
        for place in locations:
            nodes.append(node_with("place", place))
        if time_start or time_end:
            time_node = node_with("time", f"{time_start} ~ {time_end}".strip(" ~"))
            # 时间节点锚定有明确 time 的线索（时间来自线索聚合）。
            timed = [c for c in clues if c.get("time")]
            if timed:
                time_node["clue_ids"] = sorted({int(c.get("id")) for c in timed if c.get("id") is not None})
                time_node.pop("pending_anchors", None)
            nodes.append(time_node)
        action_nodes = []
        for clue, action in zip(clues, actions):
            node = {
                "kind": "action",
                "label": str(action or _action_label_of(clue) or "线索"),
                "clue_ids": [clue.get("id")],
                "record_ids": list(clue.get("record_ids") or []),
            }
            nodes.append(node)
            action_nodes.append(node)
        # 行为节点按线索顺序串联；显式提供的人员/地点不臆造关系，只作为独立节点。
        for prev, cur in zip(action_nodes, action_nodes[1:]):
            links.append({
                "from": prev["label"], "to": cur["label"],
                "relation": "then", "clue_ids": cur["clue_ids"],
            })

        grades = [c.get("evidence_grade") or "" for c in clues]
        if len(sources) >= 2 and any(g == "高可信" for g in grades):
            confidence = "strong"
        elif len(sources) >= 2:
            confidence = "cross"
        else:
            confidence = "pending"

        chain = store.save_chain({
            # 合并时沿用旧链 id：id 一变，页面里收藏/引用的那条链就断，事件还原
            # 也会多出一条内容一样的。created_at 同样保留首次建立的时间。
            "chain_id": merge["id"] if merge else f"chain_{uuid.uuid4().hex[:8]}",
            "title": str(request.get("title") or "").strip() or f"{_action_label_of(clues[0])[:30]}事件链",
            "summary": str(request.get("summary") or "").strip(),
            "persons": persons,
            "locations": locations,
            "time_start": time_start,
            "time_end": time_end,
            "actions": [str(a) for a in actions if a],
            "clue_ids": [c.get("id") for c in clues],
            "nodes": nodes,
            "links": links,
            "corroborating_sources": sources,
            "confidence": confidence,
            "created_at": merge["created_at"] if merge else "",
            "stages": stages,
        })
    # 不加 merged_into 这类额外键：工具侧 CHAIN_SCHEMA 是 additionalProperties:false
    # 的闭合结构，多一个字段整条输出校验失败（闸门1 时期踩过同一个坑）。
    # agent 从返回的 chain.clue_ids 是并集、chain_id 是旧 id 就能看出「并进去了」。
    # 事件链是报告的输入之一（composeReport 读 event_chains），写完必须让缓存失效，
    # 否则刚合并/新建的链要等下一次别处写入才出现在报告和事件还原里。
    _bump(task_id)
    return {"chain": chain, "clues": clues, "record_refs": refs}


def _op_query_chains(req: dict) -> dict:
    """List saved event chains of one task.

    The page list gets the slim projection (no links / raw anchors — the
    browser never renders them); `full=1` keeps the complete chain for
    consumers that need evidence anchors.
    """
    from engine.storage import RecordStore
    task_id = req.get("taskId") or ""
    _require_task_db(task_id)
    with _open(task_id) as store:
        # full 兼容三种形态：HTTP 查询串 "1"、Node 布尔 True、整数 1。
        full_flag = req.get("full")
        full_on = full_flag is True or full_flag == 1 or str(full_flag) == "1"
        return store.query_chains(
            q=req.get("q") or None,
            limit=int(req.get("limit") or 50),
            offset=int(req.get("offset") or 0),
            slim=not full_on,
        )


# ── 确定性分析工具（宿主会话直通引擎现成实现，2026-11 审查需求3）──
# 设计约束：这些 op 只是把引擎已有的确定性提取器暴露给宿主会话模型，
# 绝不在 bridge 层重新发明分析逻辑；返回结构化 dict（模型好引用），
# 金额/账号/时间保持字符串原样（不格式化，取证口径以原文为准）。


def _op_money_flow(req: dict) -> dict:
    """资金流水确定性全量提取 → storage.extract_money_transfers。

    过滤参数（min_amount/counterparty/status）在 bridge 侧做——引擎函数
    返回全量行（cap 300），逐笔带 rid 可直接 save_clue 引用；汇总在
    bridge 算，避免把 300 行全塞给模型。
    """
    from datetime import datetime as _dt
    task_id = req.get("taskId") or ""
    _require_task_db(task_id)
    time_range = None
    t_start = str(req.get("time_start") or "").strip()
    t_end = str(req.get("time_end") or "").strip()
    if t_start:
        try:
            ts = _dt.strptime(t_start[:19], "%Y-%m-%d %H:%M:%S" if len(t_start) > 10 else "%Y-%m-%d").timestamp()
            te = (_dt.strptime(t_end[:19], "%Y-%m-%d %H:%M:%S" if len(t_end) > 10 else "%Y-%m-%d").timestamp()
                  if t_end else _dt.now().timestamp())
            time_range = (ts, te)
        except Exception:
            raise _Err("invalid_request", f"time_start/time_end 无法解析: {t_start} / {t_end}")
    with _open(task_id) as store:
        out = store.extract_money_transfers(time_range=time_range)
    rows = out.get("rows") or []
    counterparty = str(req.get("counterparty") or "").strip()
    min_amount = req.get("min_amount")
    try:
        min_amount = float(min_amount) if min_amount not in (None, "", 0) else None
    except Exception:
        min_amount = None
    status_filter = str(req.get("status") or "").strip()
    filtered = []
    total_in = total_out = 0.0
    counter_rank: dict = {}
    for r in rows:
        if counterparty:
            cp = counterparty.lower()
            if cp not in str(r.get("sender") or "").lower() and cp not in str(r.get("receiver") or "").lower():
                continue
        if status_filter and status_filter not in str(r.get("status") or ""):
            continue
        if min_amount is not None:
            try:
                if abs(float(str(r.get("amount") or "0").replace(",", ""))) < min_amount:
                    continue
            except Exception:
                pass
        filtered.append(r)
        try:
            amt = float(str(r.get("amount") or "0").replace(",", ""))
        except Exception:
            amt = 0.0
        owner = str(out.get("owner") or "")
        sender = str(r.get("sender") or "")
        if owner and owner in sender:
            total_out += amt
            for token in (r.get("receiver") or "").split("("):
                if token:
                    counter_rank[token] = counter_rank.get(token, 0) + amt
                    break
        elif owner and owner in str(r.get("receiver") or ""):
            total_in += amt
            for token in (r.get("sender") or "").split("("):
                if token:
                    counter_rank[token] = counter_rank.get(token, 0) + amt
                    break
    top = sorted(counter_rank.items(), key=lambda kv: -kv[1])[:10]
    return {
        "owner": out.get("owner") or "",
        "total_extracted": len(rows),
        "total_matched": len(filtered),
        "total_in": round(total_in, 2),
        "total_out": round(total_out, 2),
        "top_counterparties": [{"name": n, "amount": round(a, 2)} for n, a in top],
        "rows": filtered[:120],
        "truncated": out.get("truncated") or len(filtered) > 120,
        "notes": out.get("notes") or "",
    }


def _TERM_MINE_STOPWORDS() -> frozenset:
    """词挖掘停用词：通用高频词 + 通用词表文件内容 + 既有黑话词典词条。

    目标是「异常词」——在语料中高频、但不在任何通用清单里的词。预置黑话
    （slang_dicts）虽是犯罪信号词，但模型已知其含义，挖出来没有信息量；
    真正要浮出的是词典没收录的新行话。"""
    stop = {
        # 代词/虚词/通用动词/通用名词（归一后形态）
        "的", "了", "是", "我", "你", "他", "她", "我们", "你们", "他们", "不是",
        "这个", "那个", "什么", "怎么", "没有", "就是", "可以", "现在", "时候",
        "知道", "不要", "已经", "一个", "自己", "你们", "因为", "所以", "但是",
        "还是", "这么", "那么", "如果", "有", "在", "和", "就", "都", "也", "不",
        "人", "上", "下", "中", "来", "去", "说", "要", "好", "吧", "呢", "啊",
        "吗", "嗯", "哦", "哈", "么", "呀", "哈喽", "谢谢", "不用", "再见",
        "时间", "今天", "明天", "昨天", "晚上", "中午", "早上", "下午", "刚才",
        "图片", "语音", "视频", "消息", "聊天", "记录", "发送", " received",
        "com", "http", "https", "www", "wx", "qq", "android", "iphone",
        # 入库元数据词（search_text 里的枚举/格式标注，非语言词汇）
        "正常", "0正常", "异常", "接收", "发送中", "已发送", "已读", "未读",
        "撤回", "文本", "图片", "视频", "语音", "位置", "名片", "文件",
        "格式", "类型", "状态", "来源", "模块", "字段", "值", "时间",
        "电话", "号码", "账号", "昵称", "备注", "群名", "群成员", "群主",
        "晚安", "早上好", "中午好", "晚上好", "在吗", "好的", "收到",
    }
    # 预置黑话词典与方向词表全部视为「已知」
    slang_dir = os.path.join(os.path.dirname(os.path.dirname(
        os.path.abspath(__file__))), "engine", "slang_dicts")
    try:
        for name in os.listdir(slang_dir):
            path = os.path.join(slang_dir, name)
            try:
                if name.endswith(".json"):
                    data = json.loads(open(path, encoding="utf-8").read())
                    for item in (data if isinstance(data, list) else data.get("terms", [])):
                        if isinstance(item, dict):
                            for v in (item.get("term"), item.get("name"),
                                      *(item.get("aliases") or [])):
                                if v:
                                    stop.add("".join(str(v).split()))
                        elif isinstance(item, str):
                            stop.add("".join(item.split()))
                else:
                    for line in open(path, encoding="utf-8", errors="ignore"):
                        line = line.strip()
                        if line and not line.startswith("#"):
                            stop.add("".join(line.split()))
            except Exception:
                continue
    except Exception:
        pass
    return frozenset(stop)


def _op_read_document(req: dict) -> dict:
    """会话附件文档转文本（v5.6 笔录通道）：模型把 DSH 会话上传的笔录/文档的
    只读路径交给本工具，markitdown 转 Markdown 正文返回。

    与 _ingest_documents（检材包导入通道，落 990001 records）不同：本工具
    纯读文件不落库——笔录一般不随 bcp 包走，模型在 AI 分析会话里直接读附件，
    提炼人物/时间/手段要点当侦查提纲，再逐项到检材数据里 bcp_query 对账。

    护栏复用 DOC_*（50MB 上限 / 60s 超时线程），路径必须指向真实文档后缀。
    """
    path = str(req.get("path") or "").strip()
    if not path:
        raise _Err("invalid_path", "path 不能为空：请传会话附件消息里方括号中的只读路径")
    if path.lower().startswith("file:"):
        from urllib.parse import urlparse
        from urllib.request import url2pathname
        path = url2pathname(urlparse(path).path)
    low = path.lower()
    ext = os.path.splitext(low)[1]
    if ext not in DOC_EXTENSIONS:
        raise _Err("unsupported_type",
                   f"不支持的文档类型 {ext or '(无后缀)'}；支持 {', '.join(sorted(DOC_EXTENSIONS))}")
    if not os.path.isfile(path):
        raise _Err("file_not_found",
                   "路径不存在或不是文件；请原样复制会话附件消息里 [File ...saved at \"路径\"] 中的路径")
    size = os.path.getsize(path)
    if size > DOC_MAX_BYTES:
        raise _Err("too_large",
                   f"文件 {size} 字节超过单文档上限 {DOC_MAX_BYTES // (1024 * 1024)}MB")

    converter = _doc_markitdown_converter()
    if converter is None:
        raise _Err("converter_unavailable",
                   "markitdown 不可用（服务端缺依赖），无法转换文档")

    def _convert() -> str:
        return _doc_extract_one(converter, path)

    import concurrent.futures
    try:
        with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
            future = pool.submit(_convert)
            text = future.result(timeout=DOC_TIMEOUT_S)
    except concurrent.futures.TimeoutError:
        raise _Err("timeout", f"转换超时（>{DOC_TIMEOUT_S:.0f}s），文档过大或格式复杂")
    except _Err:
        raise
    except Exception as exc:  # noqa: BLE001
        raise _Err("convert_failed", f"文档转换失败：{str(exc)[:200]}")

    lines = text.count("\n") + 1
    return {
        "file_name": os.path.basename(path),
        "bytes": size,
        "chars": len(text),
        "lines": lines,
        "content": text,
    }


def _op_term_mine(req: dict) -> dict:
    """高频异常词挖掘（11.12 P0 派生层扫描）：从检材语料统计出「异常高频、
    通用清单里没有」的词，供模型做语义判断（是不是犯罪信号）再回扫。

    纯 SQLite+Python 统计，零模型调用：对 records.search_text（入库已归一：
    小写、无空白、无标点、同音归一）做 2~4 字 n-gram 计数，频次与文档数双高、
    且不在停用词/预置黑话/方向词表里的片段浮出。同词更高阶 gram 被吸收
    （「跑分平台」出现时不再单报「跑分平」）。输出带每词的模块分布与例句 id，
    模型拿 term 直接 bcp_query 验证语义。"""
    task_id = req.get("taskId") or ""
    db_path = _require_task_db(task_id)
    min_len = min(max(int(req.get("min_len") or 2), 2), 4)
    max_len = min(max(int(req.get("max_len") or 4), min_len), 6)
    try:
        top_n = min(max(int(req.get("top") or 40), 5), 100)
    except Exception:
        top_n = 40
    try:
        min_docs = max(int(req.get("min_docs") or 3), 1)
    except Exception:
        min_docs = 3
    module_code = str(req.get("module_code") or "").strip()
    stop = _TERM_MINE_STOPWORDS()

    conn = sqlite3.connect(str(db_path), timeout=30)
    try:
        # 只扫文本型模块的 search_text；单模块下钻时加过滤。
        params: list = []
        where = "COALESCE(search_text,'') != ''"
        if module_code:
            where += " AND module_code LIKE ?"
            params.append(f"%{module_code}%")
        # 分批游标读，避免大检材一次性载入内存（98206 条 × 平均 200 字 ≈ 20MB，
        # 可接受但分批更稳）。每 5000 条 flush 一次计数器。
        gram_count: dict = {}       # gram -> 总出现次数
        gram_docs: dict = {}        # gram -> 出现的记录数（去重）
        doc_samples: dict = {}      # gram -> 首个记录 id（例证）
        module_hits: dict = {}      # gram -> {module: 次数}
        cursor = conn.execute(
            f"SELECT id, module_code, search_text FROM records WHERE {where}",
            params)
        batch: list = []
        def flush(rows):
            for rid, mcode, text in rows:
                text = str(text or "")
                if len(text) < 4:
                    continue
                local = set()  # 本条记录出现过的 gram（文档数去重）
                seen_mod = set()
                # 逐字符预判：含 Hangul 填充符/兼容区杂符的文本段直接跳过——
                # 那是导出工具塞的元数据噪音（ᅠ U+115F 等），不是语言内容。
                if any(0x1100 <= ord(ch) <= 0x11FF or 0x3130 <= ord(ch) <= 0x318F
                       or 0xA960 <= ord(ch) <= 0xA97F for ch in text):
                    continue
                for n in range(min_len, max_len + 1):
                    for i in range(len(text) - n + 1):
                        g = text[i:i + n]
                        # 含数字的片段一律跳过：账号/手机号/格式标注（「1文本」
                        # 「01接」）不是语言词汇；真黑话几乎不带数字。
                        if any(c.isdigit() for c in g):
                            continue
                        if g in stop:
                            continue
                        # 纯 ASCII 且全为常见字母组合（英文单词片段）跳过——
                        # 中文语料里英文噪音价值低
                        if g.isascii() and not any("\u4e00" <= c <= "\u9fff" for c in g):
                            continue
                        gram_count[g] = gram_count.get(g, 0) + 1
                        if g not in local:
                            local.add(g)
                            gram_docs[g] = gram_docs.get(g, 0) + 1
                            if g not in doc_samples:
                                doc_samples[g] = str(rid)
                        if g not in seen_mod:
                            seen_mod.add(g)
                            mh = module_hits.setdefault(g, {})
                            mh[mcode] = mh.get(mcode, 0) + 1
        for row in cursor:
            batch.append(row)
            if len(batch) >= 5000:
                flush(batch)
                batch = []
        if batch:
            flush(batch)
    finally:
        conn.close()

    # 候选：文档数达标 + 总频次够高（跨文档出现才算「语料级」词汇）
    candidates = [(g, c, gram_docs.get(g, 0)) for g, c in gram_count.items()
                  if (gram_docs.get(g, 0) >= min_docs and c >= min_docs * 2)]
    candidates.sort(key=lambda x: -x[1])

    # 高阶吸收：若 g 是某更长候选的真前缀且更长候选频次相近，丢弃短 gram
    # （「跑分平」被「跑分平台」吸收）。按（长度, 长度n的前缀）分桶：构建一次
    # O(候选数 × max_len)，查询 O(1)，替代旧的每候选线性扫全集。
    _grams_by_len_n_prefix: dict = {}
    for other in candidates:
        _o = other[0]
        if len(_o) < 3:
            continue
        for _n in range(3, len(_o)):
            _grams_by_len_n_prefix.setdefault((_n, _o[:_n]), []).append(_o)
    absorbed = set()
    for g, _, _ in candidates:
        L = len(g)
        if L < 3:
            continue
        for n in range(L + 1, max_len + 1):
            # g 的父候选：以 g 开头、长度 n 的 gram。按（长度, 前缀）分桶后
            # O(1) 查找——旧实现对每个候选线性扫 long_set 全集，候选上万时
            # 是 candidates × long_set 的乘积级循环（实测 58 万行检材上烧
            # 10 分钟+，宿主 30 秒期限必超）。max_len ≤ 6，桶内存量有限。
            parent_count = 0
            parent = None
            for other in _grams_by_len_n_prefix.get((n, g), ()):
                parent_count = gram_count.get(other, 0)
                parent = other
                break
            if parent and parent_count >= gram_count[g] * 0.6:
                absorbed.add(g)
                break

    picked = []
    for g, c, d in candidates:
        if g in absorbed or g in stop:
            continue
        picked.append({
            "term": g,
            "count": c,
            "docs": d,
            "modules": sorted(module_hits.get(g, {}).keys())[:6],
            "sample_record_id": doc_samples.get(g, ""),
        })
        if len(picked) >= top_n:
            break

    return {
        "terms": picked,
        "scanned_modules": sorted({m for mh in module_hits.values() for m in mh}),
        "total_grams": len(gram_count),
        "notes": (
            "High-frequency terms NOT in any preset slang/direction list. "
            "For each term of interest: bcp_query with the term to see real "
            "usage, judge whether it is criminal slang, then (a) scan its "
            "variants, (b) report 'term mined -> meaning -> hits' even when "
            "the answer is 'benign'. Report terms you examined and skipped "
            "as benign too - coverage must be auditable."),
    }


def _op_anomaly_scan(req: dict) -> dict:
    """资金异常六模型确定性扫描 → storage.anomaly_scan。

    纯只读、确定性模板输出（同一份数据扫两次结果一字不差），供：
    - 资金 tab 预警条（分层披露的可读性横幅）
    - AI 会话工具 bcp_anomaly（Top 命中 + 逐条 rid 证据）
    过滤参数与 moneyFlow 同款（time_start/time_end），无行级过滤——
    预警模型需要全量视角，截断 由引擎侧 _ANOM_MAX_PER_MODEL 控制。"""
    from datetime import datetime as _dt
    task_id = req.get("taskId") or ""
    _require_task_db(task_id)
    time_range = None
    t_start = str(req.get("time_start") or "").strip()
    t_end = str(req.get("time_end") or "").strip()
    if t_start:
        try:
            ts = _dt.strptime(t_start[:19], "%Y-%m-%d %H:%M:%S" if len(t_start) > 10 else "%Y-%m-%d").timestamp()
            te = (_dt.strptime(t_end[:19], "%Y-%m-%d %H:%M:%S" if len(t_end) > 10 else "%Y-%m-%d").timestamp()
                  if t_end else _dt.now().timestamp())
            time_range = (ts, te)
        except Exception:
            raise _Err("invalid_request", f"time_start/time_end 无法解析: {t_start} / {t_end}")
    with _open(task_id) as store:
        return store.anomaly_scan(time_range=time_range)


def _op_group_senders(req: dict) -> dict:
    """群聊发送者聚合 → storage.group_sender_stats（020600 专用）。

    回答「群里谁说话最多 / 某人在某群发了什么量级」：按 发送者账号(B060002)
    分组计数，附昵称(B060005) 映射——sender_account(wxid) 是线索可引用的
    稳定锚点。纯只读聚合，无模型调用。
    """
    task_id = req.get("taskId") or ""
    _require_task_db(task_id)
    module_code = str(req.get("moduleCode") or "").strip()
    if not module_code:
        raise _Err("invalid_request", "moduleCode is required (020600)")
    group_account = str(req.get("groupAccount") or "").strip()
    sender_keyword = str(req.get("senderKeyword") or "").strip()
    try:
        limit = int(req.get("limit") or 50)
    except (TypeError, ValueError):
        limit = 50
    with _open(task_id) as store:
        try:
            return store.group_sender_stats(
                module_code,
                group_account=group_account,
                sender_keyword=sender_keyword,
                since=str(req.get("since") or "").strip(),
                until=str(req.get("until") or "").strip(),
                limit=limit,
            )
        except ValueError as exc:
            raise _Err("invalid_request", str(exc)) from None


def _op_entity_link(req: dict) -> dict:
    """实体跨模块串联 → storage.find_entity (+ find_entity_across_tasks)。

    返回结构化命中（按模块分组 + record_ids 样例），模型可直接拿 rid 引用；
    across_tasks 开启时附跨任务命中（串并案去冲突口径）。
    """
    value = str(req.get("value") or "").strip()
    if not value:
        raise _Err("invalid_request", "value is required (手机号/IMEI/账号/昵称)")
    with _open(req.get("taskId") or "") as store:
        res = store.find_entity(value, limit=50)
    out = {"value": value, "norm": res.get("norm") or "",
           "total": int(res.get("total") or 0), "modules": res.get("modules") or {}}
    if bool(req.get("across_tasks")):
        from engine.storage import find_entity_across_tasks
        cross = find_entity_across_tasks(value, exclude_task_id=req.get("taskId"))
        out["across_tasks"] = {
            "task_count": int(cross.get("task_count") or 0),
            "tasks": {tid: {"count": info.get("count"),
                            "modules": sorted({h["module_code"] for h in info.get("hits", [])})}
                      for tid, info in list(cross.get("tasks", {}).items())[:10]},
        }
    return out


def _op_event_window(req: dict) -> dict:
    """跨源事件时间窗 → toolkit 内联逻辑的结构化版（fetch_window + window_entities）。

    toolkit 的 _tool_event_window 返回渲染好的文本（引擎批跑用）；宿主会话
    需要结构化行（模型要逐条引用 rid），这里直接组合 storage 原语。
    """
    from datetime import datetime as _dt
    from engine import event_engine as ee
    task_id = req.get("taskId") or ""
    _require_task_db(task_id)
    t = str(req.get("time") or "").strip()
    if not t:
        raise _Err("invalid_request", "time is required (YYYY-MM-DD HH:MM)")
    try:
        anchor = _dt.strptime(t, "%Y-%m-%d %H:%M").timestamp()
    except Exception:
        raise _Err("invalid_request", f"time 无法解析: {t}（需 YYYY-MM-DD HH:MM）")
    try:
        pre = min(max(int(req.get("pre_minutes") or 30), 5), 240) * 60
        post = min(max(int(req.get("post_minutes") or 60), 5), 240) * 60
    except Exception:
        pre, post = 30 * 60, 60 * 60
    kws = [str(k).strip() for k in (req.get("keywords") or []) if str(k).strip()][:20]
    with _open(task_id) as store:
        channels: dict = {}
        for ch_name, codes in ee.EVENT_CHANNELS:
            rows = store.fetch_window(codes, anchor - pre, anchor + post,
                                      limit_per_module=ee._PER_CHANNEL_LIMIT.get(ch_name, 40))
            if rows:
                channels[ch_name] = rows
        rids = [r["id"] for rows in channels.values() for r in rows]
        ent_map = store.window_entities(rids) if rids else {}
    disp = ee._display_names(channels)
    from engine.event_engine import _display_names  # noqa: F401  (disp already built)
    nk_norms = []
    from engine.storage import _norm_entity  # 归一口径与检索层一致
    try:
        from engine.entity_norm import normalize_entity
        for k in kws:
            nk = normalize_entity(k)[0] if k else ""
            if nk:
                nk_norms.append(nk)
    except Exception:
        nk_norms = [_norm_entity(k) for k in kws]
    ch_out = []
    for ch_name, rows in channels.items():
        items = []
        for r in rows[:ee._ROWS_SHOWN_PER_CHANNEL * 3]:
            text = ee._row_text(r)
            hits = [k for i, k in enumerate(kws)
                    if i < len(nk_norms) and nk_norms[i] and nk_norms[i] in r.get("search_text", "")]
            items.append({"time": (r.get("occur_local") or "")[:16], "rid": r["id"],
                          "text": text[:150], "keyword_hits": hits[:3]})
        ch_out.append({"channel": ch_name, "count": len(rows), "rows": items[:36]})
    cross = []
    for v, e in ent_map.items():
        chs = sorted(e["channels"]) if isinstance(e["channels"], (set, list)) else []
        if len(chs) >= 2:
            d = disp.get(v) or {}
            cross.append({"value": v, "type": e.get("type") or "",
                          "channels": chs, "count": e.get("count") or 0,
                          "display": d.get("nick") or d.get("raw") or v})
    cross.sort(key=lambda x: -x["count"])
    # 事件窗触达的通道模块计入覆盖跟踪（建议2）。
    _note_query_coverage(task_id, ee.ALL_CHANNEL_CODES
                         if hasattr(ee, "ALL_CHANNEL_CODES")
                         else [c for _, codes in ee.EVENT_CHANNELS for c in codes])
    return {
        "time": t, "window": f"-{pre//60}min ~ +{post//60}min",
        "channels": ch_out, "total_rows": len(rids),
        "channel_count": len(channels),
        "cross_entities": cross[:10],
        "single_source": len(channels) < 2,
    }


def _op_network_mining(req: dict) -> dict:
    """团伙圈挖掘 + 异常信号 → autonomous_agent._social_mining + storage.get_anomaly_signals。

    _social_mining 返回渲染好的 markdown（批跑口径）；这里同时给出结构化的
    get_anomaly_signals（删除残留/深夜高频/日爆发）供模型逐条引用。
    """
    task_id = req.get("taskId") or ""
    _require_task_db(task_id)
    signals = None
    with _open(task_id) as store:
        try:
            signals = store.get_anomaly_signals()
        except Exception as exc:
            logger.warning("get_anomaly_signals failed for %s: %s", task_id, exc)
    social_md = ""
    try:
        # _social_mining 已随跑批退役迁出为模块级纯函数（engine/social_mining.py）。
        # 旧实现借 LLMAnalyzer 壳调 AutonomousAnalyzer 的方法，恒 ImportError 被吞，
        # social_mining_markdown 实际一直是空串；此处为该缺陷的修复点。
        from engine.social_mining import social_mining_markdown
        social_md = social_mining_markdown(task_id) or ""
    except Exception as exc:
        logger.warning("social_mining failed for %s: %s", task_id, exc)
    out = {"task_id": task_id}
    if signals:
        out["signals"] = signals
    out["social_mining_markdown"] = social_md
    return out


# 态势卡常量：簇最多 12 个、headline 截 60 字、响应控制在 8KB 内。
# 设计目标不是全量，而是「开工第一眼」：模型读完即知道已研判到什么程度、
# 下一步该挖哪，而不是把 351 条线索塞进上下文。
_PRIOR_WORK_TOP_CLUSTERS = 12
_PRIOR_WORK_HEADLINE = 60


def _prior_work(task_id: str) -> dict:
    """One small card describing what analysis has already covered.

    Five sections, all cheap aggregations over the clue library:
      totals    — grade distribution + folded count (quality-flagged);
      clusters  — A/B-grade subject clusters (who+type+month), TOP N by grade;
      chains    — saved event chains;
      modules   — module coverage map: which record modules carry zero clues;
      media     — identification progress AND file availability. The second
                  half exists because a package can reference 3227 media and
                  ship none of them: without it the model reads "0 files" as
                  "no media" and reports the content does not exist.
    Memoized against the task version via _cached (caller does that).
    """
    db_path = _task_db_path(task_id)
    if not db_path.exists():
        raise _Err("task_not_found", f"task {task_id} has no parsed data")
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    try:
        # ── 分级分布 + 折叠数（quality_flags 非空即折叠口径，与前端一致）──
        totals = {"all": 0, "A": 0, "B": 0, "C": 0, "D": 0, "folded": 0}
        for grade, flags, has_anchor in conn.execute(
                "SELECT COALESCE(json_extract(extra,'$.quality_grade'),''),"
                " COALESCE(json_extract(extra,'$.quality_flags'),''),"
                " (record_ids NOT IN ('','[]')) FROM clues"):
            totals["all"] += 1
            if grade in ("A", "B", "C", "D"):
                totals[grade] += 1
            try:
                if json.loads(flags or "[]"):
                    totals["folded"] += 1
            except Exception:
                pass

        # ── A/B 级事件簇：按（主体, 类型, 月份）现算，不依赖 cluster_key 回填 ──
        clusters: dict = {}
        for row in conn.execute(
                "SELECT id, type, evidence,"
                " COALESCE(json_extract(extra,'$.who'),''),"
                " COALESCE(json_extract(extra,'$.when'),''),"
                " COALESCE(json_extract(extra,'$.quality_grade'),''),"
                " record_ids FROM clues"
                " WHERE COALESCE(json_extract(extra,'$.quality_grade'),'') IN ('A','B')"):
            cid, ctype, evidence, who, when, grade, rj = row
            month = str(when or "")[:7]
            key = (str(who or "").strip()[:16] or "未知主体", str(ctype or "未分类"), month)
            bucket = clusters.setdefault(key, {"grade": "A", "clues": 0,
                                               "clue_ids": [], "headline": ""})
            bucket["clues"] += 1
            bucket["clue_ids"].append(int(cid))
            if bucket["grade"] != "A" and grade == "A":
                bucket["grade"] = "A"
            if not bucket["headline"]:
                text = re.sub(r"\s+", " ", str(evidence or "")).strip()
                bucket["headline"] = text[:_PRIOR_WORK_HEADLINE]

        # ── 模块覆盖地图：records 的模块目录 vs 被线索锚定过的模块 ──
        # 模块中文名走 gab_dict（数据库 modules 表只存列元数据，没有名字）。
        from engine.gab_dict import module_label
        module_codes = [row[0] for row in conn.execute(
            "SELECT DISTINCT module_code FROM records WHERE module_code IS NOT NULL")]
        module_names = {code: (module_label(code) or code) for code in module_codes}
        covered: set = set()
        for (rj,) in conn.execute(
                "SELECT record_ids FROM clues WHERE record_ids NOT IN ('','[]')"):
            try:
                ids = json.loads(rj or "[]")
            except Exception:
                continue
            if not ids:
                continue
            marks = ",".join("?" * min(len(ids), 400))
            for (mc,) in conn.execute(
                    f"SELECT DISTINCT module_code FROM records WHERE id IN ({marks})",
                    ids[:400]):
                if mc:
                    covered.add(mc)

        chains = [{"id": str(row[0]), "title": str(row[1] or ""),
                   "from": str(row[2] or ""), "to": str(row[3] or ""),
                   "clues": len(json.loads(row[4] or "[]"))}
                  for row in conn.execute(
                      "SELECT id, title, time_start, time_end, clue_ids"
                      " FROM event_chains ORDER BY created_at LIMIT 20")] \
            if _has_table(conn, "event_chains") else []

        # ── 媒体：识别进度 + 文件可用性 ──
        # 两个分母不同，不能只报一个：进度看「落地文件里识别了多少」，
        # 可用性看「检材引用里有多少文件真的随包给了」。采集包常见
        # referenced>0 / materialized=0，此时「没识别」是无源可识别，
        # 模型必须说「未随检材提供」而不是「没有」。
        media_info: dict = {}
        try:
            from engine import media_digest
            media_info = media_digest.coverage(conn)
        except Exception as exc:  # noqa: BLE001 - 统计失败不挡态势卡
            logger.debug("媒体覆盖度附加失败: %s", exc)
    finally:
        conn.close()

    ranked = sorted(clusters.items(),
                    key=lambda kv: (0 if kv[1]["grade"] == "A" else 1,
                                    -kv[1]["clues"]))[:_PRIOR_WORK_TOP_CLUSTERS]
    blank = [f"{code} {module_names[code]}" for code in sorted(module_names)
             if code not in covered]
    return {
        "scope": [task_id],
        "totals": totals,
        "clusters": [{"who": key[0], "type": key[1], "month": key[2],
                      "grade": val["grade"], "clues": val["clues"],
                      "clue_ids": val["clue_ids"][:6],
                      "headline": val["headline"]}
                     for key, val in ranked],
        "chains": chains,
        "modules": {"total": len(module_names), "covered": len(covered),
                    "blank": blank},
        # 识别进度 image/video/voice=[已处理,落地总数]；availability 为文件可用性
        # （分母=检材引用）。has_files=false 时任何“没识别”都要表述成
        # “资源未随检材提供”，而不是“没有该媒体”。
        "media": media_info,
        # 聊天覆盖：进会话树的条数 vs 挂不到会话的条数。会话视图看不到后者的
        # 存在，模型据此才不会把「会话里没有」写成「没有」。
        "chat": _chat_coverage(task_id),
    }


def _media_progress(media_cov) -> dict:
    """从 media_digest.coverage() 里只取「识别进度」三对 [已处理, 落地总数]。

    coverage() 还带 availability（文件可用性）一节。报告的每检材 media 字段与
    media_pending 求和历来只认 image/video/voice 三对数值——曾因新加的节漏进
    ``for d, t in media_cov.values()`` 的解包而让整份报告导出抛 ValueError。
    形状在这里钉死，后续 coverage() 再加字段也不会漏进报告。
    """
    out: dict = {}
    for kind in ("image", "video", "voice"):
        pair = (media_cov or {}).get(kind)
        if isinstance(pair, (list, tuple)) and len(pair) == 2:
            out[kind] = [int(pair[0] or 0), int(pair[1] or 0)]
    return out


def _chat_coverage(task_id: str) -> dict:
    """聊天覆盖概况：各应用进了会话树多少条、挂不到任何会话多少条。

    挂不到会话的行（采集端没记对方账号/群ID）在 bcp_query 里查得到，但任何按
    会话读取的工具都打开不了它们。任何异常降级为空 dict——它是概况卡的附注，
    不能反过来让整张卡失败。
    """
    try:
        with _open(task_id) as store:
            platforms = store.get_chat_platforms()
            unattributed = store.get_chat_unattributed()
    except Exception as exc:  # noqa: BLE001
        logger.debug("chat coverage failed for %s: %s", task_id, exc)
        return {}
    missing = {str(item.get("app_code") or ""): item
               for item in (unattributed.get("apps") or [])}
    apps = []
    for platform in platforms:
        code = str(platform.get("app_code") or "")
        if not code or code == "unknown":
            continue
        entry = {
            "app": str(platform.get("app_name") or code),
            "app_code": code,
            "in_conversations": int(platform.get("total_messages") or 0),
            "conversations": int(platform.get("conversation_count") or 0),
            "not_in_conversations": int(platform.get("unattributed_messages") or 0),
        }
        detail = missing.get(code)
        if detail and int(detail.get("no_peer") or 0) > 0:
            entry["not_in_conversations_detail"] = {
                "system_notices": int(detail.get("system_msgs") or 0),
                "deleted": int(detail.get("deleted_msgs") or 0),
                "first_time": str(detail.get("first_time") or ""),
                "last_time": str(detail.get("last_time") or ""),
            }
        apps.append(entry)
    out = {
        "chat_rows": int(unattributed.get("chat_total") or 0),
        "in_conversations": int(unattributed.get("in_tree") or 0),
        "not_in_conversations": int(unattributed.get("unattributed") or 0),
        "apps": apps,
    }
    if out["not_in_conversations"] > 0:
        out["note"] = (
            "not_in_conversations counts chat rows whose 对方账号/群ID was never recorded "
            "by the extraction tool (mostly deleted-recovered messages and system notices), "
            "so they belong to NO conversation: conversation views cannot open them, yet "
            "bcp_query over the chat modules (private 020500/030400, group 020600) does return "
            "them. Never assign such a row "
            "to a person or a chat, and never conclude a chat 'contains no such message' "
            "from the conversation view alone.")
    return out


def _has_table(conn: sqlite3.Connection, name: str) -> bool:
    row = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
        (name,)).fetchone()
    return row is not None


def _op_prior_work(req: dict) -> dict:
    """Situation card for a fresh session: what has been analyzed, what has not."""
    task_id = req.get("taskId") or ""
    _require_task_db(task_id)
    return _cached([task_id], f"prior:{task_id}", lambda: _prior_work(task_id))


_MD_HEADING = re.compile(r"^(#{1,6})(\s)")


def _demote_headings(md_text: str, levels: int = 2) -> str:
    """下移一段 markdown 的标题层级（H1→H3、H2→H4 …），供嵌套章节用。

    P3-NEW-01：引擎自跑分析写的 overall_summary 本身是一份完整报告（H1 开头、
    H2 分章），直接塞进导出件的「## 二、分析结论」之下就和宿主章节撞级——H1
    嵌在 H2 里，后续「## 三、线索库」与嵌入报告的 H2 混排。统一做法：嵌入前
    整体降两级，嵌入报告永远小于宿主的 H2/H3。

    只处理标题行（行首 1-6 个 # 后跟空白），围栏代码块内的 # 不算标题、原样
    保留；7 个以上的 # 不是合法标题，也不动。
    """
    if not md_text or levels <= 0:
        return md_text
    out: list = []
    fence = None  # 当前围栏标记（``` 或 ~~~，含长度），None = 不在围栏内
    for line in md_text.splitlines():
        stripped = line.lstrip()
        if fence is None:
            m = re.match(r"^(`{3,}|~{3,})", stripped)
            if m:
                fence = m.group(1)[0] * len(m.group(1))
                out.append(line)
                continue
            hm = _MD_HEADING.match(line)
            if hm:
                hashes = hm.group(1)
                # 超过 6-levels 层的本来就非法/太深，封顶在 ######。
                out.append("#" * min(len(hashes) + levels, 6) + line[len(hashes):])
                continue
            out.append(line)
        else:
            # 围栏内：只有同一字符、不短于开栅的栅才算闭栅（CommonMark）。
            m = re.match(r"^(`{3,}|~{3,})\s*$", stripped)
            if m and m.group(1)[0] == fence[0] and len(m.group(1)) >= len(fence):
                fence = None
            out.append(line)
    return "\n".join(out)


def _report_markdown(task_id: str, report: dict, clues: list, chains: list) -> str:
    """Render one review-ready report: evidence overview, findings, clues, chains."""
    # 概况数字取自检材本身（db 行数/模块数 + bridge meta），不再读那份常常不存在的
    # reports/task_X.json——否则每份导出件都写着「记录总数 0」。
    stats = _report_stats(task_id, report, clues, chains)
    coverage = _report_coverage(task_id)
    lines = [
        "# 电子数据线索分析报告",
        "",
        f"- 检材：{stats['archive']}",
        f"- 持有人：{stats['holder'] or '未登记'}",
        f"- 任务：task_{task_id}",
        f"- 生成时间：{_now()}",
        "",
        "## 一、数据概况",
        "",
        f"- 源文件数：{_fmt_int(stats['files'])}",
        f"- 记录总数：{_fmt_int(stats['rows'])}",
        f"- 数据模块数：{_fmt_int(stats['modules'])}",
        f"- 检材大小：{_fmt_size(stats['size'])}",
        f"- 解析时间：{stats['parsed_at']}",
        f"- 线索数：{len(clues)}　事件链数：{len(chains)}",
        "",
    ]
    if coverage:
        lines.extend([
            f"### 未核查模块（{coverage['unchecked_total']}/{coverage['total']}）",
            "",
            coverage["note"] + "。",
            "",
            "、".join(
                f"{item['label']}（{item['code']}）" for item in coverage["unchecked"]),
            "",
        ])
    lines.extend([
        "## 二、分析结论",
        "",
        str(report.get("short_summary") or "（本次分析未生成总体结论）"),
        "",
    ])
    risk = report.get("risk_assessment")
    if risk:
        lines.extend([f"**风险评估**：{risk}", ""])
    findings = report.get("key_findings") or []
    if findings:
        lines.append("### 关键发现")
        lines.append("")
        for idx, finding in enumerate(findings, 1):
            text = finding if isinstance(finding, str) else json.dumps(
                finding, ensure_ascii=False)
            lines.append(f"{idx}. {text}")
        lines.append("")
    recommendations = report.get("recommendations") or []
    if recommendations:
        lines.append("### 侦查建议")
        lines.append("")
        for idx, item in enumerate(recommendations, 1):
            text = item if isinstance(item, str) else json.dumps(item, ensure_ascii=False)
            lines.append(f"{idx}. {text}")
        lines.append("")

    # P3-NEW-01 附录：引擎自跑分析产出的全文报告（长 markdown，H1 开头）不再
    # 塞进「二、分析结论」正文——那是会话结论（人工回填）的位置，混排会把 H1
    # 嵌到 H2 下面、章节序号也和「三、线索库」撞车。降两级后放文末附录，正文章
    # 节序号（一二三四）保持紧凑、可读，全文证据一条不少。
    full_md = str(report.get("markdown_report") or "").strip()
    if full_md:
        lines.extend([
            "## 附录：引擎分析报告全文",
            "",
            _demote_headings(full_md, levels=2),
            "",
        ])

    lines.extend(["## 三、线索库", ""])
    if not clues:
        lines.extend(["（暂无线索）", ""])
    for idx, clue in enumerate(clues, 1):
        lines.append(
            f"### {idx}. [{clue.get('type') or '未分类'}] "
            f"{clue.get('evidence_grade') or '未评级'} · {clue.get('status') or 'draft'}")
        lines.append("")
        lines.append(str(clue.get("evidence") or ""))
        lines.append("")
        meta = [f"来源：{clue.get('source') or '未知'}"]
        if clue.get("direction"):
            meta.append(f"方向：{clue['direction']}")
        if clue.get("time"):
            meta.append(f"时间：{clue['time']}")
        lines.append("- " + "　".join(meta))
        if clue.get("record_ids"):
            lines.append("- 原文记录：" + "；".join(str(r) for r in clue["record_ids"]))
        if clue.get("reasoning"):
            lines.append(f"- 研判理由：{clue['reasoning']}")
        lines.append("")

    lines.extend(["## 四、事件链", ""])
    if not chains:
        lines.extend(["（暂无事件链）", ""])
    for idx, chain in enumerate(chains, 1):
        lines.append(f"### {idx}. {chain.get('title') or '事件链'}（{chain.get('confidence') or '-'}）")
        lines.append("")
        if chain.get("summary"):
            lines.extend([str(chain["summary"]), ""])
        if chain.get("persons"):
            lines.append("- 人员：" + "、".join(str(p) for p in chain["persons"]))
        if chain.get("locations"):
            lines.append("- 地点：" + "、".join(str(p) for p in chain["locations"]))
        span = f"{chain.get('time_start') or '?'} ~ {chain.get('time_end') or '?'}"
        lines.append(f"- 时间：{span}")
        if chain.get("actions"):
            lines.append("- 行为：" + " → ".join(str(a) for a in chain["actions"]))
        if chain.get("corroborating_sources"):
            lines.append("- 互证模块：" + "、".join(
                str(s) for s in chain["corroborating_sources"]))
        if chain.get("clue_ids"):
            lines.append("- 关联线索：" + "、".join(f"#{c}" for c in chain["clue_ids"]))
        # 叙事阶段（v2）：有阶段按 起因→经过→结果 弧线展开，原文引用挂在各段下。
        stages = [s for s in (chain.get("stages") or []) if isinstance(s, dict) and s.get("title")]
        if stages:
            lines.append("")
            lines.append("**事件脉络**")
            lines.append("")
            for stage in stages:
                head = str(stage.get("phase") or "").strip()
                lines.append(f"- **【{head}】{stage['title']}**" if head
                             else f"- **{stage['title']}**")
                if stage.get("detail"):
                    lines.append(f"  {stage['detail']}")
                for ref in (stage.get("refs") or []):
                    if not isinstance(ref, dict):
                        continue
                    quote = str(ref.get("quote") or "").strip()
                    if not quote:
                        continue
                    note = str(ref.get("note") or "").strip()
                    lines.append(f"  「{quote}」" + (f"—— {note}" if note else ""))
                supported = [c for c in (stage.get("clue_ids") or []) if isinstance(c, int)]
                if supported:
                    lines.append(f"  证据：线索 " + "、".join(f"#{c}" for c in supported))
            lines.append("")
        lines.append("")
    return "\n".join(lines)


# ── report rendering: HTML ──────────────────────────────────────────────────
#
# 交付版报告走 HTML：办案人拿到的是可直接双击打开、Ctrl+P 打印成 PDF 的单文件，
# 不依赖网络字体/CDN（取证机常年离线），也不依赖 Word。样式按「先看图再读字」
# 组织：摘要卡 → 结论 → 线索卡（七何分栏）→ 事件链时间轴 → 数据概况。
# 内容仍全部来自线索库与链库，不做任何改写；正文里的 record locator 保留可回溯。

_REPORT_CSS = """
:root{
  --ink:#1f2937;--ink2:#4b5563;--ink3:#6b7280;--line:#e5e7eb;--paper:#fff;
  --accent:#b4232c;--accent-soft:#fdf4f4;--blue:#2b5c88;--amber:#a15c07;
}
*{box-sizing:border-box}
body{margin:0;background:#f5f6f8;color:var(--ink);
  font:15px/1.78 "Microsoft YaHei","PingFang SC","Hiragino Sans GB","Source Han Sans SC",sans-serif;}
.doc{max-width:1080px;margin:0 auto;background:var(--paper);padding:52px 60px 64px;
  box-shadow:0 1px 3px rgba(16,24,40,.07);}
.kicker{font-size:12px;letter-spacing:.16em;color:var(--accent);font-weight:700}
h1{font-size:29px;line-height:1.32;margin:10px 0 6px;letter-spacing:.01em}
.sub{color:var(--ink2);font-size:14px;word-break:break-all}
.meta{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0 30px;margin:22px 0 0;font-size:13.5px}
.meta div{display:flex;gap:10px;padding:6px 0;border-bottom:1px dotted var(--line)}
.meta dt{color:var(--ink3);min-width:66px;flex:0 0 auto;margin:0}
.meta dd{margin:0;font-weight:600;word-break:break-all}
.kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin-top:22px}
.kpi{background:#fafbfc;border:1px solid var(--line);border-radius:9px;padding:12px 14px}
.kpi b{display:block;font-size:23px;line-height:1.25;font-variant-numeric:tabular-nums}
.kpi span{font-size:12px;color:var(--ink3)}
.toc{margin:26px 0 0;padding:12px 16px;background:#fafbfc;border:1px solid var(--line);
  border-radius:9px;font-size:13.5px}
.toc b{color:var(--ink3);font-weight:400;margin-right:14px}
.toc a{color:var(--ink2);text-decoration:none;margin-right:16px;border-bottom:1px solid transparent}
.toc a:hover{color:var(--accent);border-bottom-color:var(--accent)}
h2{font-size:20px;margin:44px 0 16px;padding-left:12px;border-left:4px solid var(--accent);
  line-height:1.45;break-after:avoid;page-break-after:avoid}
h2 .cnt{font-size:12.5px;color:var(--ink3);font-weight:400;margin-left:8px}
h3{font-size:16px;margin:0}
.verdict{background:var(--accent-soft);border:1px solid #f0d8d6;border-left:4px solid var(--accent);
  border-radius:7px;padding:14px 18px}
.verdict p{margin:6px 0}
.verdict.none{background:#f8fafc;border-color:var(--line);border-left-color:#cbd5e1}
.verdict.none p{color:var(--ink3)}
ol.findings,ol.advice{margin:14px 0 0;padding-left:22px}
ol.findings li,ol.advice li{margin:7px 0}
.dist{margin:16px 0 0;display:grid;gap:7px}
.dist-row{display:grid;grid-template-columns:132px 1fr 42px;gap:10px;align-items:center;font-size:12.8px}
.dist-bar{height:8px;background:#eef0f3;border-radius:6px;overflow:hidden}
.dist-bar i{display:block;height:100%;background:var(--blue);border-radius:6px}
.dist-n{text-align:right;color:var(--ink3);font-variant-numeric:tabular-nums}
.cov-note{margin:8px 0 0;font-size:12.8px;color:var(--ink3)}
.cov-list{margin:10px 0 0;display:flex;flex-wrap:wrap;gap:6px}
.cov-chip{font-size:12px;color:#7c2d12;background:#fef3c7;border:1px solid #fde68a;
  border-radius:6px;padding:4px 9px;display:inline-flex;align-items:baseline;gap:5px}
.cov-chip small{font:11px/1 ui-monospace,Consolas,monospace;color:#92400e}
.clue{border:1px solid var(--line);border-radius:10px;padding:18px 20px;margin:16px 0;
  break-inside:avoid;page-break-inside:avoid}
.clue-head{display:flex;align-items:center;gap:9px;flex-wrap:wrap;margin-bottom:10px}
.clue-no{font:700 12.5px/1 ui-monospace,Consolas,monospace;color:#fff;background:#374151;
  border-radius:6px;padding:5px 8px}
.clue-id{font:12px/1 ui-monospace,Consolas,monospace;color:var(--ink3)}
.clue-score{margin-left:auto;font-size:12.5px;color:var(--ink3)}
.clue-score b{color:var(--ink);font-size:13.5px}
.tag{display:inline-block;padding:2px 9px;border-radius:999px;font-size:12px;line-height:1.7;
  white-space:nowrap;border:1px solid transparent}
.t-fraud{background:#fdecec;color:#9f1f2b;border-color:#f4d3d3}
.t-money{background:#fff5e6;color:#96560a;border-color:#f6e0bd}
.t-gamble{background:#f3ecfe;color:#5b21b6;border-color:#e2d5f8}
.t-drug{background:#e9f7ef;color:#166534;border-color:#ceead9}
.t-smuggle{background:#e8f3fb;color:#1e4e79;border-color:#cfe4f4}
.t-adult{background:#fdeef4;color:#9d174d;border-color:#f6d3e1}
.t-privacy{background:#eef2ff;color:#3730a3;border-color:#d6dcfb}
.t-other{background:#f3f4f6;color:#374151;border-color:#e3e6ea}
.t-high{background:#b4232c;color:#fff}
.t-mid{background:#2b5c88;color:#fff}
.t-low{background:#eef1f4;color:#4b5563}
.t-poor{background:#f5f5f5;color:#6b7280;border-color:#dfe3e8}
.t-plain{background:#eef4fa;color:#2b5c88;border-color:#d6e4f2}
.clue-body p{margin:8px 0}
.fields{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0 28px;margin:16px 0 0;
  padding-top:12px;border-top:1px dashed var(--line);font-size:13.5px}
.fields>div{padding:5px 0;break-inside:avoid}
.fields>div.wide{grid-column:1/-1}
.fields dt{color:var(--ink3);font-size:12.5px;margin:0 0 1px}
.fields dd{margin:0}
.note{margin-top:14px;background:#f8fafc;border:1px solid #e8edf3;border-radius:7px;
  padding:10px 14px;font-size:13.5px;color:var(--ink2)}
.note b{color:var(--ink)}
details.refs{margin-top:12px;font-size:12.5px}
details.refs summary{cursor:pointer;color:var(--blue);outline:none}
details.refs ul{margin:8px 0 0;padding-left:18px;color:var(--ink3)}
details.refs li{font:12px/1.75 ui-monospace,Consolas,monospace;word-break:break-all}
.chain{border:1px solid var(--line);border-left:4px solid var(--blue);border-radius:9px;
  padding:18px 20px;margin:16px 0;break-inside:avoid;page-break-inside:avoid}
.chain-head{display:flex;align-items:flex-start;gap:9px;flex-wrap:wrap}
.chain-span{margin-top:5px;font:12.5px/1.7 ui-monospace,Consolas,monospace;color:var(--ink3)}
.chain-summary{margin:12px 0 0}
.timeline{list-style:none;margin:18px 0 0;padding:0 0 0 30px;
  background-image:linear-gradient(#9fb2c6,#9fb2c6);
  background-repeat:no-repeat;background-position:8px 9px;
  background-size:2px calc(100% - 16px)}
.timeline>li{position:relative;padding:0 0 16px}
.timeline>li:last-child{padding-bottom:0}
.timeline>li::before{content:"";position:absolute;left:-26px;top:7px;width:10px;height:10px;
  border-radius:50%;background:var(--paper);border:2px solid var(--blue)}
.phase{display:inline-block;font-size:11.5px;color:var(--blue);background:#eef4fa;
  border-radius:999px;padding:1px 9px;margin-bottom:6px}
.timeline h4{margin:0 0 3px;font-size:14.5px;font-weight:600}
.timeline p{margin:4px 0;font-size:13.8px}
blockquote{margin:10px 0;padding:10px 14px;background:var(--accent-soft);
  border-left:4px solid var(--accent);font-size:13.5px}
blockquote cite{display:block;margin-top:5px;font-style:normal;font-size:12px;color:var(--ink3)}
.chips{margin-top:8px;display:flex;gap:7px;flex-wrap:wrap;align-items:center;font-size:12px;
  color:var(--ink3)}
.chip{background:#f3f4f6;border-radius:999px;padding:2px 9px;color:var(--ink2)}
.chain-meta{margin-top:14px;padding-top:12px;border-top:1px dashed var(--line);
  display:grid;gap:6px;font-size:13px}
.chain-meta b{color:var(--ink3);font-weight:400;margin-right:8px}
table{width:100%;border-collapse:collapse;margin:14px 0;font-size:13.5px}
th{background:#243447;color:#fff;font-weight:600;text-align:left;padding:9px 12px}
td{border-bottom:1px solid var(--line);padding:7px 12px;vertical-align:top}
tbody tr:nth-child(even) td{background:#fbfcfd}
td.k{color:var(--ink3);width:112px;white-space:nowrap}
.num{font-variant-numeric:tabular-nums;font-family:ui-monospace,Consolas,monospace}
footer{margin-top:46px;padding-top:16px;border-top:1px solid var(--line);
  color:var(--ink3);font-size:12px;line-height:1.95}
@media print{
  body{background:#fff}
  .doc{max-width:none;box-shadow:none;padding:0}
  a{color:inherit;text-decoration:none}
  .clue,.chain,blockquote,.verdict,.toc,.kpi{break-inside:avoid;page-break-inside:avoid}
}
@page{size:A4;margin:16mm 14mm}
@media (max-width:760px){
  .doc{padding:26px 18px 36px}
  .meta,.fields{grid-template-columns:1fr}
  .kpis{grid-template-columns:repeat(2,1fr)}
}
pre.mermaid{margin:12px 0;padding:12px;background:#fbfcfd;border:1px solid var(--line);
  border-radius:8px;text-align:center;font:13px/1.6 inherit}
pre.mermaid svg{max-width:100%;height:auto}
pre.mermaid-box{background:#f8fafc;text-align:left;font:12px/1.7 ui-monospace,Consolas,monospace;
  white-space:pre-wrap;word-break:break-all;color:var(--ink2)}
/* 附录（引擎全文报告）：h3-h6 由 markdown 标题降级而来，h3 最大不得盖过宿主 h2。 */
.md-doc{margin-top:6px;padding:18px 22px;background:#fbfcfd;border:1px solid var(--line);
  border-radius:9px;font-size:13.8px;line-height:1.85;word-break:break-word}
.md-doc h3{font-size:17px;margin:22px 0 10px;color:var(--ink)}
.md-doc h4{font-size:15px;margin:18px 0 8px;color:var(--ink)}
.md-doc h5,.md-doc h6{font-size:13.8px;margin:14px 0 6px;color:var(--ink2)}
.md-doc h3:first-child{margin-top:0}
.md-doc p{margin:7px 0}
.md-doc p.md-line{font-family:ui-monospace,Consolas,monospace;font-size:12.3px;line-height:1.8;
  color:var(--ink2);overflow-x:auto;white-space:pre}
.md-doc pre{margin:10px 0;padding:12px 14px;background:#f3f5f8;border:1px solid var(--line);
  border-radius:7px;overflow-x:auto}
.md-doc pre code{font:12.3px/1.75 ui-monospace,Consolas,monospace;color:var(--ink2)}
"""


def _esc(value) -> str:
    """Escape one value for HTML text nodes and attribute values."""
    if value is None:
        return ""
    return _html_escape(str(value), quote=True)


def _blocks(text, mermaid: bool = False) -> str:
    """Escape a multi-line field, keeping each source line as its own paragraph.

    With mermaid=True, ```mermaid fenced blocks (already pre-checked by
    _sanitize_mermaid_blocks) become <pre class="mermaid"> nodes the embedded
    runtime renders client-side; everything else stays escaped paragraphs.
    """
    raw = str(text or "").replace("\r\n", "\n").strip()
    if raw == "":
        return ""
    if not mermaid:
        return "".join(
            f"<p>{_esc(line.strip())}</p>" for line in raw.split("\n") if line.strip())
    parts: list[str] = []
    pos = 0
    for match in _MERMAID_FENCE.finditer(raw):
        parts.append("".join(
            f"<p>{_esc(line.strip())}</p>"
            for line in raw[pos:match.start()].split("\n") if line.strip()))
        parts.append(f'<pre class="mermaid">{_esc(match.group(1).strip())}</pre>')
        pos = match.end()
    parts.append("".join(
        f"<p>{_esc(line.strip())}</p>"
        for line in raw[pos:].split("\n") if line.strip()))
    return "".join(parts)


_TYPE_TONES = (
    ("资金", "t-money"), ("赌", "t-gamble"), ("诈", "t-fraud"), ("毒", "t-drug"),
    ("走私", "t-smuggle"), ("色情", "t-adult"), ("侵公", "t-privacy"),
)


def _type_tone(kind) -> str:
    text = str(kind or "")
    for needle, tone in _TYPE_TONES:
        if needle in text:
            return tone
    return "t-other"


def _grade_tone(grade) -> str:
    text = str(grade or "")
    if "较高" in text:
        return "t-mid"
    if "高可信" in text:
        return "t-high"
    if "间接" in text:
        return "t-low"
    if "低" in text:
        return "t-poor"
    return "t-plain"


_SUSPICION_LABELS = {"direct": "直接关联", "suspicious": "可疑", "background": "背景"}


def _record_tail(record_id) -> str:
    """`pkg.zip/12/345#abcd` → `12/345#abcd`：留模块与行号，去掉包名。"""
    parts = str(record_id or "").split("/")
    return "/".join(parts[1:]) if len(parts) > 1 else str(record_id or "")


def _fmt_int(value) -> str:
    try:
        return f"{int(value or 0):,}"
    except (TypeError, ValueError):
        return str(value or 0)


def _fmt_size(value) -> str:
    try:
        size = float(value or 0)
    except (TypeError, ValueError):
        return "—"
    if size <= 0:
        return "—"
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if size < 1024 or unit == "TB":
            return f"{int(size)} B" if unit == "B" else f"{size:.1f} {unit}"
        size /= 1024
    return "—"


def _fmt_stamp(value) -> str:
    """ISO 时间戳 → +08:00 可读时间；解析不了就原样给出。"""
    text = str(value or "").strip()
    if text == "":
        return "—"
    try:
        moment = datetime.fromisoformat(text.replace("Z", "+00:00"))
        if moment.tzinfo is None:
            moment = moment.replace(tzinfo=timezone.utc)
        return moment.astimezone(timezone(timedelta(hours=8))).strftime("%Y-%m-%d %H:%M")
    except ValueError:
        return text


def _report_coverage(task_id: str) -> dict:
    """未核查模块清单（建议2·收尾覆盖审计）。

    模块全集取自 records 表；「已核查」= 本次桥进程内 bcp_query/search/timeline/
    event_window/corroborate 实际触达过的模块码（_QUERY_COVERAGE）。桥进程重启
    后计数清零——那正合适：重启意味着新一轮研判，覆盖审计跟着新会话走。
    线索锚点触达的模块也算已核查（模型至少读过那些记录），避免误报。
    """
    db_path = _task_db_path(task_id)
    if not db_path.exists():
        return {}
    conn = sqlite3.connect(str(db_path))
    try:
        all_modules = {row[0] for row in conn.execute(
            "SELECT DISTINCT module_code FROM records WHERE module_code IS NOT NULL")}
        anchored = set()
        for (rj,) in conn.execute(
                "SELECT record_ids FROM clues WHERE record_ids NOT IN ('','[]')"):
            try:
                ids = json.loads(rj or "[]")
            except Exception:
                continue
            if not ids:
                continue
            marks = ",".join("?" * min(len(ids), 400))
            for (mc,) in conn.execute(
                    f"SELECT DISTINCT module_code FROM records WHERE id IN ({marks})",
                    ids[:400]):
                if mc:
                    anchored.add(mc)
    finally:
        conn.close()
    from engine.gab_dict import module_label
    queried = _query_coverage_of(task_id) | anchored
    unchecked = sorted(all_modules - queried)
    if not unchecked:
        return {}
    return {
        "total": len(all_modules),
        "queried": len(queried & all_modules),
        "unchecked": [
            {"code": code, "label": module_label(code) or code}
            for code in unchecked[:60]  # 上限防极端包把报告撑爆
        ],
        "unchecked_total": len(unchecked),
        "note": "本次研判未显式查询的模块 - 相关证据可能存在但未被检索；"
                "重要案件建议补查或注明未核查原因",
    }


def _report_stats(task_id: str, report: dict, clues: list, chains: list) -> dict:
    """Facts for the cover/overview block: package meta wins, analysis json is the fallback.

    引擎那份 reports/task_X.json 是自跑分析写的，多数包根本没有；以前直接拿它填
    「数据概况」，于是导出件永远写着「记录总数 0」——报告的可信度从第一屏就塌了。
    这里改成先读包自身（db 行数/模块数/持有人 + bridge meta），读不到才回落。
    """
    meta = {}
    try:
        meta = _read_bridge_meta(task_id) or {}
    except Exception:  # noqa: BLE001 - meta is cosmetic; a missing file must not fail the export
        meta = {}
    brief = {"total_rows": 0, "module_count": 0, "holder": ""}
    try:
        brief = _task_brief(task_id, _task_db_path(task_id)) or brief
    except Exception:  # noqa: BLE001
        pass
    return {
        "task_id": task_id,
        "archive": meta.get("archive_name") or report.get("archive_name") or task_id,
        "holder": brief.get("holder") or "",
        "files": meta.get("file_count") or report.get("total_files") or 0,
        "rows": brief.get("total_rows") or report.get("total_rows") or 0,
        "modules": brief.get("module_count") or report.get("total_columns") or 0,
        "size": meta.get("source_size") or 0,
        "parsed_at": _fmt_stamp(meta.get("parsed_at")),
        "clues": len(clues),
        "chains": len(chains),
    }


_MERMAID_FENCE = re.compile(r"```mermaid\s*\n(.*?)```", re.S | re.I)
_MERMAID_TYPES = ("flowchart", "graph", "sequenceDiagram", "classDiagram",
                  "stateDiagram", "erDiagram", "journey", "gantt", "pie",
                  "mindmap", "timeline", "sankey-beta")


def _mermaid_runtime_js() -> str:
    """mermaid.min.js (UMD, vendored next to this file) for report embedding.

    Reports stay fully self-contained (the runtime ships inside the HTML), so
    an archived or copied report still renders its diagrams offline. Missing
    runtime → empty string → templates render fenced blocks as plain code.
    """
    try:
        path = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                            "mermaid.min.js")
        return open(path, encoding="utf-8").read()
    except Exception as exc:
        logger.warning("mermaid runtime unavailable: %s", exc)
        return ""


def _sanitize_mermaid_blocks(text: str) -> tuple[str, list[str]]:
    """Pre-check ```mermaid fenced blocks; demote broken ones to plain code.

    Model-authored Mermaid occasionally misses the diagram type on line one or
    leaves brackets unbalanced — the browser runtime then shows an error box
    where a diagram was promised. A cheap structural pre-check catches the
    common failures at export time; per-node syntax errors remain the browser
    runtime's business (it renders its own error message inside the box).
    Returns (text with bad blocks demoted, warnings).
    """
    warnings: list[str] = []
    demoted = 0

    def _check(match: "re.Match[str]") -> str:
        nonlocal demoted
        code = match.group(1).strip()
        first = code.split("\n", 1)[0].strip() if code else ""
        if not any(first.startswith(t) or first.split(" ", 1)[0] == t
                   for t in _MERMAID_TYPES):
            demoted += 1
            warnings.append("1 处 mermaid 图缺图表类型声明，已降级为代码块展示")
            return f"```text\n{code}\n```"
        for opener, closer in (("(", ")"), ("[", "]"), ("{", "}")):
            if code.count(opener) != code.count(closer):
                demoted += 1
                warnings.append(f"1 处 mermaid 图括号不配对（{opener}{closer}），"
                                "已降级为代码块展示")
                return f"```text\n{code}\n```"
        return match.group(0)

    return _MERMAID_FENCE.sub(_check, text), warnings


def _demote_headings_html(md_text: str) -> str:
    """轻量 markdown → HTML：标题行→h3-h6、围栏→pre/code、表格→原样段落。

    P3-NEW-01 HTML 附录专用（与 markdown 路径的 _demote_headings 配对）：引擎
    全文报告经降级后，标题级别落在 3-6 级——h1/h2 留给宿主章节，附录内 h3 起
    步。不做完整 md 渲染器：表格行按原样输出为等宽段落（可读、可对账），列表/
    引用等一律转义为段落。围栏内整体进 <pre><code>，不做任何内部转义以外的
    处理。
    """
    out: list[str] = []
    fence: str | None = None  # 当前围栏标记（` 或 ~），None = 不在围栏内
    fence_buf: list[str] = []
    for line in str(md_text or "").replace("\r\n", "\n").split("\n"):
        stripped = line.strip()
        if fence is not None:
            m = re.match(r"^(`{3,}|~{3,})\s*$", stripped)
            if m and m.group(1)[0] == fence and len(m.group(1)) >= 3:
                out.append(f"<pre><code>{_esc(chr(10).join(fence_buf))}</code></pre>")
                fence, fence_buf = None, []
            else:
                fence_buf.append(line)
            continue
        m = re.match(r"^(`{3,}|~{3,})(.*)$", stripped)
        if m:
            fence = m.group(1)[0]
            fence_buf = []
            continue
        hm = re.match(r"^(#{1,6})\s+(.*)$", stripped)
        if hm:
            level = len(hm.group(1))
            out.append(f"<h{level}>{_esc(hm.group(2).strip())}</h{level}>")
            continue
        if stripped:
            out.append(f"<p class=\"md-line\">{_esc(stripped)}</p>")
    if fence_buf:
        # 未闭合的围栏：余文按代码块收尾，不丢内容。
        out.append(f"<pre><code>{_esc(chr(10).join(fence_buf))}</code></pre>")
    return "".join(out)


def _report_html(task_id: str, report: dict, clues: list, chains: list,
                 mermaid_js: str = "") -> str:
    """Render one self-contained, print-ready HTML report for a task's clue library."""
    from config import WORK_DIR  # noqa: F401 - keeps parity with the markdown path
    stats = _report_stats(task_id, report, clues, chains)
    # P3-NEW-01（HTML 对齐）：结论位只放纯文本结论（_op_export_report 已按
    # 「人工 conclusion > short_summary > 非 # 开头的 summary > overall_summary
    # 首个非标题行」派生到 report["short_summary"]）。引擎全文报告是整份
    # markdown（前 300 字截断片段进 overall_summary、全文在 markdown_report），
    # 以前整块塞这里，_blocks 不解析 markdown，`#` 标题与表格线逐字上屏——
    # 现在全文走文末附录章，结论区只留一句话结论。
    conclusion = str(report.get("short_summary") or "").strip()
    full_md = str(report.get("markdown_report") or "").strip()
    if not full_md:
        # 存量报告没有 markdown_report 时，markdown 路径的兜底（overall_summary
        # 首个非标题/表格行）在这里不够——附录要有整份原文。它若是一份报告
        # （# 开头）就当全文用，否则没有可附录的内容，附录整章省略。
        cand = str(report.get("overall_summary") or "").strip()
        full_md = cand if cand.startswith("#") else ""
    risk = str(report.get("risk_assessment") or "").strip()
    findings = [x for x in (report.get("key_findings") or []) if str(x).strip()]
    advice = [x for x in (report.get("recommendations") or []) if str(x).strip()]
    conclusion, mw1 = _sanitize_mermaid_blocks(conclusion)
    risk, mw2 = _sanitize_mermaid_blocks(risk)
    findings = [_sanitize_mermaid_blocks(x)[0] for x in findings]
    advice = [_sanitize_mermaid_blocks(x)[0] for x in advice]
    mermaid_warnings = [*mw1, *mw2]
    has_mermaid = bool(mermaid_js)

    body: list[str] = []
    body.append('<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">')
    body.append('<meta name="viewport" content="width=device-width,initial-scale=1">')
    body.append(f"<title>电子数据线索分析报告 · {_esc(stats['archive'])}</title>")
    body.append(f"<style>{_REPORT_CSS}</style></head><body><div class=\"doc\">")

    # ── 封面：身份 + 规模 ────────────────────────────────────────────────
    body.append('<div class="kicker">BCP 电子数据取证 · 智能研判</div>')
    body.append("<h1>电子数据线索分析报告</h1>")
    holder = f" · 持有人 {_esc(stats['holder'])}" if stats["holder"] else ""
    body.append(f'<div class="sub">检材 {_esc(stats["archive"])}{holder}</div>')
    body.append('<dl class="meta">')
    for key, value in (
        ("检材名称", stats["archive"]),
        ("检材持有人", stats["holder"] or "未登记"),
        ("任务编号", f"task_{task_id}"),
        ("解析时间", stats["parsed_at"]),
        ("检材大小", _fmt_size(stats["size"])),
        ("数据模块", f"{_fmt_int(stats['modules'])} 个"),
        ("线索 / 事件链", f"{stats['clues']} 条 / {stats['chains']} 条"),
        ("报告生成", _fmt_stamp(_now())),
    ):
        body.append(f'<div><dt>{_esc(key)}</dt><dd>{_esc(value)}</dd></div>')
    body.append("</dl>")

    body.append('<div class="kpis">')
    for value, label in (
        (_fmt_int(stats["rows"]), "记录总数"),
        (_fmt_int(stats["files"]), "源文件数"),
        (str(stats["clues"]), "识别线索"),
        (str(stats["chains"]), "事件链"),
    ):
        body.append(f'<div class="kpi"><b>{_esc(value)}</b><span>{_esc(label)}</span></div>')
    body.append("</div>")

    body.append('<nav class="toc"><b>目录</b>'
                '<a href="#conclusion">一、分析结论</a>'
                f'<a href="#clues">二、线索库（{len(clues)}）</a>'
                f'<a href="#chains">三、事件链（{len(chains)}）</a>'
                '<a href="#overview">四、数据概况</a>'
                + (f'<a href="#appendix">附录：引擎分析报告全文</a>' if full_md else '')
                + '</nav>')

    # ── 一、分析结论 ────────────────────────────────────────────────────
    body.append('<section id="conclusion"><h2>一、分析结论</h2>')
    if conclusion:
        body.append(f'<div class="verdict">{_blocks(conclusion, mermaid=has_mermaid)}</div>')
    else:
        body.append('<div class="verdict none"><p>本次分析未回填总体结论，'
                    "请结合下列线索与事件链人工归纳。</p></div>")
    if risk:
        body.append(f'<p><span class="tag t-plain">风险评估</span> '
                    f'{_blocks(risk, mermaid=has_mermaid) if has_mermaid else _esc(risk)}</p>')
    if findings:
        body.append("<h3 style=\"margin-top:22px\">关键发现</h3><ol class=\"findings\">")
        for item in findings:
            body.append(f"<li>{_blocks(item, mermaid=has_mermaid) if has_mermaid else _esc(item)}</li>")
        body.append("</ol>")
    if advice:
        body.append("<h3 style=\"margin-top:22px\">侦查建议</h3><ol class=\"advice\">")
        for item in advice:
            body.append(f"<li>{_blocks(item, mermaid=has_mermaid) if has_mermaid else _esc(item)}</li>")
        body.append("</ol>")
    body.append("</section>")

    # ── 二、线索库 ──────────────────────────────────────────────────────
    # 交付件按「关联系强度」排：direct → suspicious → background，同档内质量分
    # 高者在前。线索多的时候，办案人第一眼要看到的是最硬的那几条，而不是
    # 入库顺序；markdown/json 仍保持库序，便于与工具输出逐条对账。
    _RANK = {"direct": 0, "suspicious": 1, "background": 2}
    ordered = sorted(
        clues,
        key=lambda c: (_RANK.get(str(c.get("suspicion") or ""), 3),
                       -float(c.get("quality_score") or 0),
                       int(c.get("id") or 0)))
    body.append(f'<section id="clues"><h2>二、线索库<span class="cnt">{len(clues)} 条 · '
                '按关联强度排序</span></h2>')
    if not clues:
        body.append('<div class="verdict none"><p>暂无线索。</p></div>')
    for idx, clue in enumerate(ordered, 1):
        kind = clue.get("type") or "未分类"
        grade = clue.get("evidence_grade") or "未评级"
        susp = str(clue.get("suspicion") or "")
        quality = str(clue.get("quality_grade") or "").strip()
        score = clue.get("quality_score")
        body.append(f'<article class="clue" id="clue-{_esc(clue.get("id"))}">')
        body.append('<div class="clue-head">')
        body.append(f'<span class="clue-no">{idx:02d}</span>')
        if clue.get("id") not in (None, ""):
            # 事件链的「关联线索 #3」按线索 id 指路，卡面必须能对上号。
            body.append(f'<span class="clue-id">#{_esc(clue.get("id"))}</span>')
        body.append(f'<span class="tag {_type_tone(kind)}">{_esc(kind)}</span>')
        body.append(f'<span class="tag {_grade_tone(grade)}">{_esc(grade)}</span>')
        if susp:
            label = _SUSPICION_LABELS.get(susp, susp)
            body.append(f'<span class="tag {"t-high" if susp == "direct" else "t-mid" if susp == "suspicious" else "t-low"}">'
                        f"{_esc(label)}</span>")
        meta_bits = []
        if clue.get("direction"):
            meta_bits.append(str(clue["direction"]))
        if clue.get("status"):
            meta_bits.append(str(clue["status"]))
        if meta_bits:
            body.append(f'<span class="clue-score">{_esc(" · ".join(meta_bits))}</span>')
        if quality:
            body.append(f'<span class="clue-score">质量 <b>{_esc(quality)}</b>'
                        + (f" / {_esc(score)}" if score not in (None, "") else "") + "</span>")
        body.append("</div>")

        text = clue.get("evidence") or clue.get("narrative") or ""
        text, cw = _sanitize_mermaid_blocks(text)
        mermaid_warnings.extend(cw)
        body.append(f'<div class="clue-body">{_blocks(text, mermaid=has_mermaid)}</div>')

        grid = [
            ("何人 / 主体", clue.get("who")),
            ("何事 / 行为", clue.get("what")),
            ("何时", clue.get("when")),
            ("何地", clue.get("where")),
            ("与谁", clue.get("with_whom")),
            ("如何 / 手法", clue.get("how")),
            ("涉嫌罪名", clue.get("violation")),
        ]
        filled = [(k, v) for k, v in grid if str(v or "").strip() not in ("", "空")]
        if filled:
            body.append('<dl class="fields">')
            for key, value in filled:
                wide = " wide" if key == "涉嫌罪名" else ""
                body.append(f'<div class="{wide.strip()}"><dt>{_esc(key)}</dt>'
                            f"<dd>{_esc(value)}</dd></div>")
            body.append("</dl>")

        if clue.get("reasoning"):
            body.append(f'<div class="note"><b>研判理由</b><br>{_esc(clue["reasoning"])}</div>')

        refs = [r for r in (clue.get("record_ids") or []) if str(r).strip()]
        if refs:
            body.append(f'<details class="refs"><summary>原文记录 {len(refs)} 条（点击展开可回溯）</summary><ul>')
            for ref in refs:
                body.append(f'<li title="{_esc(ref)}">{_esc(_record_tail(ref))}</li>')
            body.append("</ul></details>")
        body.append("</article>")
    body.append("</section>")

    # ── 三、事件链 ──────────────────────────────────────────────────────
    body.append(f'<section id="chains"><h2>三、事件链<span class="cnt">{len(chains)} 条</span></h2>')
    if not chains:
        body.append('<div class="verdict none"><p>暂无事件链。</p></div>')
    for idx, chain in enumerate(chains, 1):
        body.append(f'<article class="chain" id="chain-{idx}">')
        body.append('<div class="chain-head">')
        body.append(f"<h3>{_esc(chain.get('title') or '事件链')}</h3>")
        conf = str(chain.get("confidence") or "").strip()
        if conf:
            tone = {"strong": "t-high", "cross": "t-mid", "weak": "t-low"}.get(conf, "t-plain")
            body.append(f'<span class="tag {tone}">{_esc(conf)}</span>')
        if chain.get("clue_count"):
            body.append(f'<span class="clue-score">{_esc(chain["clue_count"])} 条线索 · '
                        f'{_esc(chain.get("node_count") or 0)} 个节点</span>')
        body.append("</div>")
        span = f"{chain.get('time_start') or '?'} → {chain.get('time_end') or '?'}"
        body.append(f'<div class="chain-span">{_esc(span)}</div>')
        if chain.get("summary"):
            summary, cw = _sanitize_mermaid_blocks(chain["summary"])
            mermaid_warnings.extend(cw)
            body.append(f'<div class="chain-summary">{_blocks(summary, mermaid=has_mermaid)}</div>')

        stages = [s for s in (chain.get("stages") or []) if isinstance(s, dict) and s.get("title")]
        if stages:
            body.append('<ol class="timeline">')
            for stage in stages:
                body.append("<li>")
                if stage.get("phase"):
                    body.append(f'<span class="phase">{_esc(stage["phase"])}</span>')
                body.append(f"<h4>{_esc(stage['title'])}</h4>")
                if stage.get("detail"):
                    detail, cw = _sanitize_mermaid_blocks(stage["detail"])
                    mermaid_warnings.extend(cw)
                    body.append(_blocks(detail, mermaid=has_mermaid))
                for ref in (stage.get("refs") or []):
                    if not isinstance(ref, dict):
                        continue
                    quote = str(ref.get("quote") or "").strip()
                    if quote == "":
                        continue
                    note = str(ref.get("note") or "").strip()
                    body.append(f"<blockquote>{_esc(quote)}"
                                + (f"<cite>—— {_esc(note)}</cite>" if note else "") + "</blockquote>")
                supported = [c for c in (stage.get("clue_ids") or []) if isinstance(c, int)]
                if supported:
                    body.append('<div class="chips">证据线索 '
                                + "".join(f'<span class="chip">#{_esc(c)}</span>' for c in supported)
                                + "</div>")
                body.append("</li>")
            body.append("</ol>")

        meta_rows = []
        for label, values in (
            ("涉及人员", chain.get("persons") or []),
            ("涉及地点", chain.get("locations") or []),
            ("互证模块", chain.get("corroborating_sources") or []),
        ):
            vals = [str(v).strip() for v in values if str(v).strip()]
            if vals:
                meta_rows.append(f"<div><b>{_esc(label)}</b>"
                                 + "".join(f'<span class="chip">{_esc(v)}</span> ' for v in vals)
                                 + "</div>")
        clue_ids = [c for c in (chain.get("clue_ids") or []) if str(c).strip()]
        if clue_ids:
            meta_rows.append("<div><b>关联线索</b>"
                             + "".join(f'<span class="chip">#{_esc(c)}</span> ' for c in clue_ids)
                             + "</div>")
        if meta_rows:
            body.append('<div class="chain-meta">' + "".join(meta_rows) + "</div>")
        body.append("</article>")
    body.append("</section>")

    # ── 四、数据概况 ────────────────────────────────────────────────────
    body.append('<section id="overview"><h2>四、数据概况</h2><table><tbody>')
    for key, value in (
        ("检材名称", stats["archive"]),
        ("检材持有人", stats["holder"] or "未登记"),
        ("解析记录数", f"{_fmt_int(stats['rows'])} 行"),
        ("数据模块数", f"{_fmt_int(stats['modules'])} 个"),
        ("源文件数", _fmt_int(stats["files"])),
        ("检材大小", _fmt_size(stats["size"])),
        ("解析时间", stats["parsed_at"]),
        ("线索 / 事件链", f"{stats['clues']} / {stats['chains']}"),
    ):
        body.append(f'<tr><td class="k">{_esc(key)}</td><td class="num">{_esc(value)}</td></tr>')
    body.append("</tbody></table>")

    # ── 未核查模块（建议2·收尾覆盖审计）─────────────────────────────────
    # 42 模块只查 9 个这类盲区必须在交付件里显式化：审阅人据此判断「报告说
    # 完整」到底覆盖了多少数据面。无未核查模块时整节不出现（不占版面）。
    coverage = _report_coverage(task_id)
    if coverage:
        chips = "".join(
            f'<span class="cov-chip" title="{_esc(item["code"])}">{_esc(item["label"])}'
            f'<small>{_esc(item["code"])}</small></span>'
            for item in coverage["unchecked"])
        body.append(
            f'<h3 style="margin-top:20px">未核查模块 {_esc(coverage["unchecked_total"])}'
            f' / {_esc(coverage["total"])}</h3>'
            f'<p class="cov-note">{_esc(coverage["note"])}。</p>'
            f'<div class="cov-list">{chips}</div>')

    def _distribution(label: str, field: str, palette: dict) -> None:
        counts: dict[str, int] = {}
        for clue in clues:
            key = str(clue.get(field) or "未标注").strip() or "未标注"
            counts[key] = counts.get(key, 0) + 1
        if not counts:
            return
        top = max(counts.values())
        body.append(f'<h3 style="margin-top:20px">{_esc(label)}</h3><div class="dist">')
        for key, count in sorted(counts.items(), key=lambda kv: (-kv[1], kv[0])):
            width = max(4, round(count * 100 / top))
            color = palette.get(key, "#2b5c88")
            body.append(f'<div class="dist-row"><span title="{_esc(key)}">{_esc(key)}</span>'
                        f'<span class="dist-bar"><i style="width:{width}%;background:{color}"></i></span>'
                        f'<span class="dist-n">{count}</span></div>')
        body.append("</div>")

    _distribution("线索类型分布", "type", {
        "电诈黑灰产": "#b4232c", "资金异常": "#c2760f", "涉赌": "#6d28d9",
        "涉毒": "#166534", "走私": "#1e4e79", "侵犯公民信息": "#3730a3",
        "其他": "#64748b",
    })
    _distribution("证据可信度分布", "evidence_grade", {
        "高可信": "#b4232c", "较高可信": "#2b5c88", "间接可信": "#94a3b8",
        "低可信·无直接佐证": "#b8c0ca",
    })
    body.append("</section>")

    # ── 附录：引擎分析报告全文（与 markdown 版对称）──────────────────────
    # P3-NEW-01：引擎全文报告经 _demote_headings 降级（h3-h6）后转 HTML 进
    # 附录，宿主章节 h1/h2 不被淹没；表格行按原样段落呈现，可读可对账。
    if full_md:
        body.append('<section id="appendix"><h2>附录：引擎分析报告全文</h2>')
        demoted = _demote_headings(str(full_md), 2)
        body.append(f'<div class="md-doc">{_demote_headings_html(demoted)}</div>')
        body.append("</section>")

    body.append("<footer>本报告由 BCP 取证工作台根据线索库与事件链库自动生成，"
                "页内引用的每条记录均可在检材原始数据中按定位符回溯。"
                "报告内容为侦查辅助线索，须结合其他证据审查判断，不直接作为定案依据。<br>"
                f"任务 task_{_esc(task_id)} · 线索 {stats['clues']} 条 · 事件链 {stats['chains']} 条 · "
                f"生成于 {_esc(_fmt_stamp(_now()))}</footer>")
    if has_mermaid:
        # 运行时整体内联：报告拷走/归档后离线打开仍能出图。失败块由 mermaid
        # 自行在框内显示错误，不影响正文其他部分。
        body.append(
            "<script>" + mermaid_js + "</script>"
            "<script>mermaid.initialize({startOnLoad:true,theme:'neutral',"
            "securityLevel:'strict',fontFamily:'inherit',"
            "flowchart:{htmlLabels:false}});</script>")
    for w in mermaid_warnings:
        body.append(f"<!-- mermaid-warning: {_esc(w)} -->")
    body.append("</div></body></html>")
    return "".join(body)


_FREEFORM_CSS = """
:root{--ink:#1f2937;--ink2:#475569;--ink3:#64748b;--line:#e2e8f0;--paper:#fff;--soft:#f8fafc;
  --accent:#1e4e8c;--accent-soft:#eff4fb;--zebra:#fafbfd}
*{box-sizing:border-box}
html{scroll-behavior:smooth}
body{margin:0;background:#eef1f5;color:var(--ink);
  font:15.5px/1.85 "Microsoft YaHei","PingFang SC","Hiragino Sans GB","Source Han Sans SC",sans-serif;
  -webkit-font-smoothing:antialiased}
.doc{max-width:1000px;margin:24px auto;background:var(--paper);padding:44px 56px 52px;
  border-radius:10px;box-shadow:0 1px 3px rgba(16,24,40,.08),0 10px 30px rgba(16,24,40,.04);
  overflow-wrap:anywhere}
h1{font-size:26px;line-height:1.4;margin:0 0 14px;padding-bottom:14px;border-bottom:2px solid var(--accent);
  letter-spacing:.2px}
h2{font-size:20px;line-height:1.5;margin:40px 0 14px;padding:2px 0 2px 12px;border-left:4px solid var(--accent);
  color:#111827;break-after:avoid;page-break-after:avoid}
h3{font-size:16.5px;line-height:1.5;margin:28px 0 10px;color:var(--accent);
  break-after:avoid;page-break-after:avoid}
h4,h5,h6{font-size:15px;margin:20px 0 8px;color:var(--ink2)}
p{margin:10px 0}
ul,ol{margin:8px 0 14px;padding-left:26px}
li{margin:6px 0}
li>ul,li>ol{margin:4px 0}
strong{color:#0f172a}
blockquote{margin:14px 0;padding:10px 16px;border-left:3px solid var(--accent);background:var(--accent-soft);
  color:var(--ink2);border-radius:0 6px 6px 0}
blockquote p{margin:4px 0}
code{font-family:ui-monospace,Consolas,monospace;font-size:12.8px;background:#f1f5f9;padding:1px 5px;
  border-radius:4px;color:#0f172a}
pre{margin:14px 0;padding:12px 14px;background:#f3f5f8;border:1px solid var(--line);border-radius:7px;
  overflow-x:auto;line-height:1.7}
pre code{background:none;padding:0;font-size:12.3px;line-height:1.7;white-space:pre}
pre.mermaid{background:#fbfcfe;border:1px solid var(--line);text-align:center;white-space:pre-wrap;
  border-radius:8px;padding:16px 12px;overflow:auto}
pre.mermaid svg{max-width:none !important;height:auto}
.table-wrap{margin:14px 0;overflow-x:auto;border:1px solid var(--line);border-radius:8px}
table{border-collapse:collapse;width:100%;font-size:13.5px;line-height:1.65;margin:0}
th,td{border-bottom:1px solid var(--line);border-right:1px solid var(--line);padding:8px 12px;
  text-align:left;vertical-align:top;min-width:5.5em;overflow-wrap:anywhere}
th:last-child,td:last-child{border-right:none}
tbody tr:last-child td{border-bottom:none}
thead th{background:#f1f5f9;color:#0f172a;font-weight:600;white-space:nowrap}
tbody tr:nth-child(even){background:var(--zebra)}
tbody tr:hover{background:#f3f7fc}
hr{border:none;border-top:1px solid var(--line);margin:28px 0}
a{color:var(--accent);text-decoration:none;border-bottom:1px solid rgba(30,78,140,.25)}
.toc{margin:18px 0 26px;padding:14px 18px 12px;background:var(--soft);border:1px solid var(--line);
  border-radius:8px;font-size:13.5px;line-height:1.7}
.toc-title{font-weight:700;color:var(--ink2);margin-bottom:6px;font-size:13px;letter-spacing:.6px}
.toc ol{list-style:none;margin:0;padding:0;columns:2;column-gap:28px}
.toc li{break-inside:avoid;margin:2px 0;padding:0}
.toc li.lv3{padding-left:14px;font-size:13px;color:var(--ink2)}
.toc a{color:var(--ink2);border:none;display:inline-block;padding:1px 0}
.toc a:hover{color:var(--accent)}
/* 线索引用与证据索引（正文中的 #N 可点击直达对应证据卡） */
.clue-ref{display:inline-block;padding:0 5px;margin:0 1px;border-radius:4px;
  background:var(--accent-soft);color:var(--accent);border:1px solid rgba(30,78,140,.22);
  font-size:.92em;line-height:1.55;font-weight:600;white-space:nowrap;text-decoration:none;
  border-bottom:1px solid rgba(30,78,140,.22)}
.clue-ref:hover{background:var(--accent);color:#fff}
.clue-index{margin-top:46px;padding-top:6px;border-top:2px dashed var(--line)}
.clue-index .cnt{font-size:12.5px;font-weight:400;color:var(--ink3);margin-left:8px}
.clue-card{margin:16px 0;padding:14px 18px 12px;border:1px solid var(--line);border-radius:9px;
  background:#fcfdff;scroll-margin-top:16px;break-inside:avoid;page-break-inside:avoid}
.clue-card:target{border-color:var(--accent);background:#fff;
  box-shadow:0 0 0 3px rgba(30,78,140,.13)}
.clue-head{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-bottom:8px}
.clue-id{font-weight:700;color:var(--accent);font-size:14.5px;letter-spacing:.2px}
.clue-tag{display:inline-block;padding:1px 7px;border-radius:4px;background:#eef2f7;
  color:var(--ink2);font-size:12px;line-height:1.6;border:1px solid rgba(100,116,139,.18)}
.clue-tag.high{background:#fde8e8;color:#b91c1c;border-color:rgba(185,28,28,.2)}
.clue-tag.mid{background:#fef3c7;color:#92400e;border-color:rgba(146,64,14,.2)}
.clue-tag.low{background:#e0f2fe;color:#075985;border-color:rgba(7,89,133,.2)}
.clue-tag.retired{background:#fee2e2;color:#991b1b}
.clue-meta{font-size:12.5px;color:var(--ink3)}
.clue-back{margin-left:auto;font-size:12px;color:var(--ink3);border:none;text-decoration:none;
  padding:1px 4px;border-radius:4px}
.clue-back:hover{color:var(--accent);background:var(--accent-soft)}
.clue-evidence{margin:6px 0 8px;padding:9px 12px;background:#f8fafc;border-left:3px solid var(--accent);
  border-radius:0 5px 5px 0;font-size:14px;line-height:1.8;color:#334155}
.clue-fields{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:3px 18px;
  margin:8px 0;font-size:13px;line-height:1.7}
.clue-fields div{min-width:0}
.clue-fields dt{font-weight:600;color:var(--ink2);display:inline}
.clue-fields dt::after{content:"："}
.clue-fields dd{display:inline;margin:0;color:#334155}
.clue-note{margin:6px 0;font-size:13px;line-height:1.75;color:var(--ink2)}
.clue-refs{margin:6px 0 0;font-size:12.5px;color:var(--ink2)}
.clue-refs summary{cursor:pointer;color:var(--accent);outline:none}
.clue-refs ul{margin:4px 0 0;padding-left:18px}
.clue-refs li{word-break:break-all}
.mermaid-refs{margin:-6px 0 14px;padding:2px 8px;font-size:12.5px;color:var(--ink2);text-align:center}
.mermaid-refs .clue-ref{margin:0 2px}
/* 关系图缩放工具条（由内联脚本挂载，无脚本时仍按原 pre 呈现） */
.diagram-box{margin:14px 0;border:1px solid var(--line);border-radius:8px;overflow:hidden;
  background:#fbfcfe}
.diagram-bar{display:flex;align-items:center;justify-content:flex-end;gap:6px;padding:6px 10px;
  background:#f6f8fb;border-bottom:1px solid var(--line);font-size:12px;color:var(--ink2)}
.diagram-bar .diagram-hint{margin-right:auto;color:var(--ink3)}
.diagram-bar button{border:1px solid var(--line);background:#fff;border-radius:4px;
  padding:2px 9px;font:inherit;cursor:pointer;color:var(--ink2);line-height:1.5}
.diagram-bar button:hover{border-color:var(--accent);color:var(--accent)}
.diagram-bar .zoom-val{min-width:44px;text-align:center;font-variant-numeric:tabular-nums}
.diagram-box pre.mermaid{margin:0;border:none;border-radius:0;max-height:none}
/* 结构化强调块（callout / 画像卡 / 彩色标签 / 摘录出处 / 手绘分层关系图） */
.callout{margin:14px 0;padding:12px 16px;border-radius:7px;font-size:14.5px;line-height:1.8;
  border:1px solid transparent;break-inside:avoid;page-break-inside:avoid}
.callout p{margin:3px 0}
.callout-warn{background:#fff8e1;border-color:#f2c94c;color:#5c4406}
.callout-key{background:var(--accent-soft);border-color:rgba(30,78,140,.25);color:#0f2a4a}
.callout-note{background:#f1f5f9;border-color:#cbd5e1;color:#334155}
.callout-tip{background:#ecfdf3;border-color:#9bd8b4;color:#14532d}
.tag{display:inline-block;padding:1px 8px;border-radius:10px;font-size:12px;line-height:1.65;
  color:#fff;margin:0 2px;vertical-align:1px;font-weight:500;white-space:nowrap}
.t-red{background:#c0392b}.t-org{background:#e67e22}.t-blue{background:#2980b9}.t-green{background:#27ae60}
.t-gray{background:#7f8c8d}.t-purple{background:#8e44ad}.t-gold{background:#b7950b}
.profile,.meta-card,.panel{margin:14px 0;padding:12px 16px;border-radius:8px;font-size:13.8px;
  line-height:1.95;break-inside:avoid;page-break-inside:avoid}
.profile{background:#f4f7fb;border:1px solid #dbe4ee}
.meta-card{background:#eef2f7;border:1px solid #dbe4ee}
.panel{background:var(--soft);border:1px solid var(--line)}
.profile p,.meta-card p,.panel p{margin:2px 0}
blockquote.quote{background:var(--accent-soft);border-left:4px solid var(--accent);color:#1f2937}
blockquote.quote p{margin:4px 0}
.quote-meta{margin-top:6px;color:var(--ink3);font-size:12.3px;line-height:1.7}
.svg-figure{margin:14px 0;padding:10px;border:1px solid var(--line);border-radius:8px;
  background:#fff;overflow-x:auto;break-inside:avoid;page-break-inside:avoid}
.svg-figure svg{display:block;width:100%;height:auto;margin:0 auto}
.svg-figure text{font-family:"Microsoft YaHei","PingFang SC",sans-serif}
@media (max-width:760px){.doc{margin:0;border-radius:0;padding:26px 20px 34px}.toc ol{columns:1}}
@page{margin:14mm 12mm}
@media print{body{background:#fff;font-size:11pt}
  .doc{max-width:none;margin:0;padding:0;box-shadow:none;border-radius:0}
  .toc{break-inside:avoid}
  h2,h3,h4{break-after:avoid;page-break-after:avoid}
  tr{break-inside:avoid;page-break-inside:avoid}
  thead{display:table-header-group}
  .table-wrap{overflow:visible;border:none}
  table{font-size:9.5pt}
  th,td{border-color:#cbd5e1;min-width:0}
  pre.mermaid{overflow:visible;break-inside:avoid}
  .clue-card{break-inside:avoid;page-break-inside:avoid}
  .callout,.profile,.meta-card,.panel,.svg-figure{break-inside:avoid;page-break-inside:avoid}
  .svg-figure{overflow:visible}
  .diagram-bar{display:none}
  pre{overflow:visible;white-space:pre-wrap;word-break:break-all}
  a{color:inherit;border:none}}
"""

_MD_FENCE_LINE = re.compile(r"^(`{3,}|~{3,})\s*([A-Za-z0-9_+-]*)\s*$")
_MD_INLINE = re.compile(r"`([^`\n]+)`|\[([^\]\n]+)\]\(([^)\s]+)\)")
_MD_BOLD = re.compile(r"\*\*([^*]+)\*\*|__([^_]+)__")
_MD_ITALIC = re.compile(r"(?<!\*)\*([^*\n]+)\*(?!\*)")
# 行内彩色标签 {{red:核心中介}} —— 角色/结论强调（对应参考报告的 .tag）
_MD_TAG = re.compile(r"\{\{\s*(red|org|orange|blue|green|gray|purple|gold)\s*[:：]\s*([^{}\n]+?)\s*\}\}")
_TAG_CLASS = {"red": "t-red", "org": "t-org", "orange": "t-org", "blue": "t-blue",
              "green": "t-green", "gray": "t-gray", "purple": "t-purple", "gold": "t-gold"}
# ::: 块 → 样式容器；> [!TYPE] → callout 强调框
_CONTAINER_CLASS = {
    "profile": "profile", "meta": "meta-card", "panel": "panel",
    "warn": "callout callout-warn", "key": "callout callout-key",
    "note": "callout callout-note", "tip": "callout callout-tip",
}
_CALLOUT_KIND = {
    "WARN": "warn", "CAUTION": "warn", "IMPORTANT": "warn",
    "KEY": "key", "SUMMARY": "key", "NOTE": "note", "TIP": "tip",
}
# 线索编号引用：#14 / 线索 #14 / (#1 #6 #16)。排除 &#123; 实体、路径片段与
# 带前导零的数据编号（如 #06864）；是否真的成链接还要看 id 是否在证据索引里。
_CLUE_REF_TOKEN = re.compile(r"(?<![0-9A-Za-z_&/])#([1-9]\d{0,5})(?![0-9A-Za-z])")


def _is_table_sep(line: str) -> bool:
    s = line.strip()
    return "|" in s and "-" in s and all(ch in "|-: \t" for ch in s)


def _split_table_cells(line: str) -> list:
    s = line.strip()
    if s.startswith("|"):
        s = s[1:]
    if s.endswith("|"):
        s = s[:-1]
    return [cell.strip() for cell in s.split("|")]


def _md_inline(text: str, clue_ids=None) -> str:
    """Inline markdown (code, links, bold, italic) on an escaped text line.

    With clue_ids (set of real clue ids in the evidence index), standalone
    `#N` tokens become anchor links to that index card — no link for numbers
    that are not real clues (amounts, record fragments, etc.).
    """
    slots: list = []

    def put(fragment: str) -> str:
        slots.append(fragment)
        return f"\x00{len(slots) - 1}\x00"

    def repl(match: "re.Match[str]") -> str:
        code = match.group(1)
        if code is not None:
            return put(f"<code>{_esc(code)}</code>")
        label = match.group(2) or ""
        url = match.group(3) or ""
        if re.match(r"^(https?:|mailto:|#|/)[^\s]*$", url, re.I):
            return put(f'<a href="{_esc(url)}" target="_blank" rel="noopener noreferrer">'
                       f"{_esc(label)}</a>")
        # 本地路径/未知协议不做超链接，保留可读文本
        return put(_esc(label))

    def tag_repl(match: "re.Match[str]") -> str:
        cls = _TAG_CLASS.get(match.group(1).lower(), "t-gray")
        return put(f'<span class="tag {cls}">{_esc(match.group(2))}</span>')

    masked = _MD_TAG.sub(tag_repl, text)
    masked = _MD_INLINE.sub(repl, masked)
    out = _esc(masked)
    out = _MD_BOLD.sub(lambda m: f"<strong>{m.group(1) or m.group(2)}</strong>", out)
    out = _MD_ITALIC.sub(r"<em>\1</em>", out)
    if clue_ids:
        def ref_link(match: "re.Match[str]") -> str:
            cid = int(match.group(1))
            if cid not in clue_ids:
                return match.group(0)
            return (f'<a class="clue-ref" href="#clue-{cid}" '
                    f'title="跳转到线索 #{cid} 的证据">#{cid}</a>')
        out = _CLUE_REF_TOKEN.sub(ref_link, out)
    for idx, fragment in enumerate(slots):
        out = out.replace(f"\x00{idx}\x00", fragment)
    return out


def _referenced_clue_ids(text: str) -> list:
    """Distinct `#N` clue ids in first-appearance order (canonical ints)."""
    seen: set = set()
    ordered: list = []
    for match in _CLUE_REF_TOKEN.finditer(str(text or "")):
        cid = int(match.group(1))
        if cid not in seen:
            seen.add(cid)
            ordered.append(cid)
    return ordered


# 手绘分层关系图（```svg 围栏）：白名单清洗后内联，脚本/样式/外链一律剔除
_SVG_TAGS = {
    "svg", "g", "defs", "marker", "path", "rect", "line", "polyline", "polygon",
    "circle", "ellipse", "text", "tspan", "title", "desc", "pattern", "lineargradient",
    "radialgradient", "stop", "clippath", "symbol", "use",
}
_SVG_EMPTY = {"path", "rect", "line", "circle", "ellipse", "polygon", "polyline", "stop", "use"}
_SVG_DROP_WITH_CONTENT = {"script", "style", "foreignobject", "iframe", "object", "embed"}
_SVG_ATTRS = {
    "viewbox", "xmlns", "xmlns:xlink", "width", "height", "x", "y", "x1", "y1", "x2", "y2",
    "cx", "cy", "r", "rx", "ry", "d", "points", "fill", "fill-opacity", "fill-rule", "stroke",
    "stroke-width", "stroke-dasharray", "stroke-dashoffset", "stroke-linecap", "stroke-linejoin",
    "stroke-opacity", "opacity", "transform", "text-anchor", "dominant-baseline",
    "alignment-baseline", "font-size", "font-weight", "font-family", "font-style", "dy", "dx",
    "letter-spacing", "marker-end", "marker-start", "marker-mid", "markerwidth", "markerheight",
    "refx", "refy", "orient", "markerunits", "id", "class", "offset", "stop-color",
    "stop-opacity", "gradientunits", "gradienttransform", "patternunits", "preserveaspectratio",
    "vector-effect", "href", "xlink:href", "clip-path", "clip-rule",
}
_SVG_CASE = {
    "viewbox": "viewBox", "markerwidth": "markerWidth", "markerheight": "markerHeight",
    "refx": "refX", "refy": "refY", "markerunits": "markerUnits",
    "preserveaspectratio": "preserveAspectRatio", "gradientunits": "gradientUnits",
    "gradienttransform": "gradientTransform", "patternunits": "patternUnits",
    "lineargradient": "linearGradient", "radialgradient": "radialGradient",
    "clippath": "clipPath", "foreignobject": "foreignObject", "xlink:href": "xlink:href",
}


class _SvgCleaner(HTMLParser):
    """Allowlist-sanitize a model-authored SVG fragment."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts: list = []
        self.skip = 0
        self.has_svg = False

    def _attrs(self, attrs) -> str:
        safe = []
        for k, v in attrs:
            kl = str(k).lower()
            if kl.startswith("on") or kl == "style":
                continue
            if kl not in _SVG_ATTRS and not kl.startswith("data-"):
                continue
            val = str(v if v is not None else "")
            if kl in ("href", "xlink:href") and not val.startswith("#"):
                continue
            if re.search(r"javascript:|data:text/html|expression\(", val, re.I):
                continue
            name = _SVG_CASE.get(kl, kl)
            safe.append(f' {name}="{_esc(val)}"')
        return "".join(safe)

    def _tag(self, tag: str) -> str:
        low = tag.lower()
        return _SVG_CASE.get(low, low)

    def handle_starttag(self, tag, attrs):
        t = tag.lower()
        if t in _SVG_DROP_WITH_CONTENT:
            self.skip += 1
            return
        if self.skip or t not in _SVG_TAGS:
            return
        if t == "svg":
            self.has_svg = True
        name = self._tag(t)
        self.parts.append(f"<{name}{self._attrs(attrs)}" + ("/>" if t in _SVG_EMPTY else ">"))

    def handle_startendtag(self, tag, attrs):
        t = tag.lower()
        if t in _SVG_DROP_WITH_CONTENT or self.skip or t not in _SVG_TAGS:
            return
        if t == "svg":
            self.has_svg = True
        self.parts.append(f"<{self._tag(t)}{self._attrs(attrs)}/>")

    def handle_endtag(self, tag):
        t = tag.lower()
        if t in _SVG_DROP_WITH_CONTENT:
            if self.skip:
                self.skip -= 1
            return
        if self.skip or t not in _SVG_TAGS or t in _SVG_EMPTY:
            return
        self.parts.append(f"</{self._tag(t)}>")

    def handle_data(self, data):
        if not self.skip:
            self.parts.append(_esc(data))


def _sanitize_svg(markup: str) -> str:
    """Return a safe inline SVG fragment, or '' when nothing usable remains."""
    cleaner = _SvgCleaner()
    try:
        cleaner.feed(str(markup or ""))
        cleaner.close()
    except Exception:
        return ""
    cleaned = "".join(cleaner.parts).strip()
    if not cleaner.has_svg or "</svg>" not in cleaned:
        return ""
    if not re.search(r"<(?:rect|path|line|circle|ellipse|polygon|polyline|text)\b", cleaned):
        return ""
    return cleaned


_FRONT_MATTER = re.compile(r"^---\s*\n(.*?)\n---\s*\n?", re.S)
_ACCENTS = {
    "blue": ("#1e4e8c", "#eff4fb"),
    "red": ("#b83b2f", "#fdf2f0"),
    "purple": ("#7d3c98", "#f7f2fb"),
    "green": ("#1e7b4f", "#ecfdf3"),
    "orange": ("#b45309", "#fff7ed"),
    "teal": ("#0f766e", "#effcf9"),
    "slate": ("#334155", "#f1f5f9"),
}


def _strip_front_matter(md_text: str) -> tuple:
    """Split an optional leading front-matter block (`---` / key: value) from the body."""
    text = str(md_text or "")
    match = _FRONT_MATTER.match(text)
    if not match:
        return {}, text
    meta: dict = {}
    for line in match.group(1).splitlines():
        if ":" in line:
            key, value = line.split(":", 1)
            meta[key.strip().lower()] = value.strip().strip("\"'")
    return meta, text[match.end():]


def _md_to_html(md_text: str, mermaid: bool = False, clue_ids=None) -> str:
    """Practical markdown → HTML for free-form report bodies authored by the model.

    Supports headings, paragraphs, lists, tables, blockquotes, fenced code,
    horizontal rules, inline code/bold/italic/links and mermaid fences. Every
    piece of text is HTML-escaped before formatting; unknown markdown syntax
    degrades to readable paragraphs instead of being dropped. `clue_ids`
    linkifies `#N` references to evidence-index anchors.
    """
    lines = str(md_text or "").replace("\r\n", "\n").split("\n")
    out: list = []
    total = len(lines)
    i = 0

    def inline(text: str) -> str:
        return _md_inline(text, clue_ids=clue_ids)

    def block_start(idx: int) -> bool:
        s = lines[idx].strip()
        if not s:
            return True
        if _MD_FENCE_LINE.match(s):
            return True
        if re.match(r"^#{1,6}\s+", s) or s.startswith(">"):
            return True
        if re.match(r"^:::\s*[A-Za-z][\w-]*\s*$", s) or re.match(r"^:::\s*$", s):
            return True
        if re.match(r"^[-*+]\s+", s) or re.match(r"^\d+[.)]\s+", s):
            return True
        if re.match(r"^([-*_])(\s*\1){2,}$", s):
            return True
        if "|" in s and idx + 1 < total and _is_table_sep(lines[idx + 1]):
            return True
        return False

    while i < total:
        line = lines[i]
        s = line.strip()
        if not s:
            i += 1
            continue
        fence = _MD_FENCE_LINE.match(s)
        if fence:
            mark = fence.group(1)
            lang = (fence.group(2) or "").lower()
            i += 1
            buf: list = []
            while i < total:
                closing = re.match(r"^(`{3,}|~{3,})\s*$", lines[i].strip())
                if closing and closing.group(1)[0] == mark[0] and len(closing.group(1)) >= len(mark):
                    i += 1
                    break
                buf.append(lines[i])
                i += 1
            code = "\n".join(buf)
            if lang == "svg":
                clean_svg = _sanitize_svg(code)
                out.append(f'<div class="svg-figure">{clean_svg}</div>' if clean_svg
                           else f"<pre><code>{_esc(code)}</code></pre>")
                continue
            if lang == "mermaid" and mermaid:
                out.append(f'<pre class="mermaid">{_esc(code)}</pre>')
                refs = [cid for cid in _referenced_clue_ids(code)
                        if clue_ids and cid in clue_ids]
                if refs:
                    links = "".join(
                        f'<a class="clue-ref" href="#clue-{cid}" '
                        f'title="跳转到线索 #{cid} 的证据">#{cid}</a>' for cid in refs)
                    out.append(f'<div class="mermaid-refs">图中涉及线索：{links}</div>')
            else:
                cls = f' class="language-{_esc(lang)}"' if lang and lang != "text" else ""
                out.append(f"<pre><code{cls}>{_esc(code)}</code></pre>")
            continue
        heading = re.match(r"^(#{1,6})\s+(.*)$", s)
        if heading:
            level = len(heading.group(1))
            out.append(f"<h{level}>{inline(heading.group(2).strip())}</h{level}>")
            i += 1
            continue
        container = re.match(r"^:::\s*([A-Za-z][\w-]*)\s*$", s)
        if container:
            kind = container.group(1).lower()
            i += 1
            buf = []
            while i < total and not re.match(r"^:::\s*$", lines[i].strip()):
                buf.append(lines[i])
                i += 1
            if i < total:
                i += 1  # 跳过收尾 :::
            inner = _md_to_html("\n".join(buf), mermaid=mermaid, clue_ids=clue_ids)
            cls = _CONTAINER_CLASS.get(kind, "panel")
            out.append(f'<div class="{cls}">{inner}</div>')
            continue
        if re.match(r"^([-*_])(\s*\1){2,}$", s):
            out.append("<hr>")
            i += 1
            continue
        if s.startswith(">"):
            buf = []
            while i < total and lines[i].strip().startswith(">"):
                buf.append(re.sub(r"^\s*>\s?", "", lines[i]))
                i += 1
            first = buf[0].strip() if buf else ""
            alert = re.match(r"^\[!(WARN|CAUTION|IMPORTANT|KEY|SUMMARY|NOTE|TIP)\]\s*(.*)$",
                             first, re.I)
            if alert:
                kind = _CALLOUT_KIND.get(alert.group(1).upper(), "note")
                buf[0] = alert.group(2)
                inner = _md_to_html("\n".join(buf), mermaid=mermaid, clue_ids=clue_ids)
                out.append(f'<div class="callout callout-{kind}">{inner}</div>')
                continue
            meta_line = ""
            while buf and not buf[-1].strip():
                buf.pop()
            if buf and re.match(r"^\s*(?:——|—|--|–)\s+", buf[-1]):
                meta_line = re.sub(r"^\s*(?:——|—|--|–)\s+", "", buf[-1]).strip()
                buf = buf[:-1]
            inner = _md_to_html("\n".join(buf), mermaid=mermaid, clue_ids=clue_ids)
            if meta_line:
                inner += f'<div class="quote-meta">{inline(meta_line)}</div>'
            out.append("<blockquote>" + inner + "</blockquote>")
            continue
        if "|" in s and i + 1 < total and _is_table_sep(lines[i + 1]):
            header = _split_table_cells(s)
            i += 2
            rows: list = []
            while i < total and "|" in lines[i] and lines[i].strip() != "":
                rows.append(_split_table_cells(lines[i]))
                i += 1
            head_html = "".join(f"<th>{inline(cell)}</th>" for cell in header)
            body_html = "".join(
                "<tr>" + "".join(f"<td>{inline(cell)}</td>" for cell in row) + "</tr>"
                for row in rows)
            out.append(f'<div class="table-wrap"><table><thead><tr>{head_html}</tr></thead>'
                       f"<tbody>{body_html}</tbody></table></div>")
            continue
        unordered = re.match(r"^\s*[-*+]\s+(.*)$", line)
        ordered = re.match(r"^\s*\d+[.)]\s+(.*)$", line)
        if unordered or ordered:
            is_ordered = bool(ordered) and not unordered
            pattern = r"^\s*\d+[.)]\s+(.*)$" if is_ordered else r"^\s*[-*+]\s+(.*)$"
            items: list = []
            while i < total:
                item = re.match(pattern, lines[i])
                if item:
                    items.append(item.group(1).strip())
                    i += 1
                elif (lines[i].strip() and not block_start(i) and items):
                    items[-1] += " " + lines[i].strip()
                    i += 1
                else:
                    break
                # 缩进续行并入当前项
                while (i < total and lines[i].strip()
                       and not re.match(pattern, lines[i]) and not block_start(i)):
                    items[-1] += " " + lines[i].strip()
                    i += 1
            tag = "ol" if is_ordered else "ul"
            out.append(f"<{tag}>" + "".join(f"<li>{inline(item)}</li>" for item in items)
                       + f"</{tag}>")
            continue
        buf = [s]
        i += 1
        while i < total and lines[i].strip() and not block_start(i):
            buf.append(lines[i].strip())
            i += 1
        out.append("<p>" + "<br>".join(inline(entry) for entry in buf) + "</p>")
    return "".join(out)


def _md_title(md_text: str) -> str:
    """First H1 of a markdown body, stripped of inline emphasis markers."""
    for line in _strip_front_matter(md_text)[1].splitlines():
        match = re.match(r"^#\s+(.*)$", line.strip())
        if match:
            return re.sub(r"[*`]", "", match.group(1)).strip()
    return ""


_TOC_HEADING = re.compile(r"<h([23])>(.*?)</h\1>")


def _with_toc(html: str) -> str:
    """Add stable anchors to h2/h3 and prepend a TOC when the report is long enough.

    Content-driven only: the outline is derived from whatever headings the
    model wrote — never from a fixed report skeleton. Short documents are
    returned unchanged without a TOC.
    """
    items: list = []

    def repl(match: "re.Match[str]") -> str:
        level, inner = match.group(1), match.group(2)
        html_id = f"sec-{len(items) + 1}"
        text = re.sub(r"<[^>]+>", "", inner).strip()
        items.append((level, html_id, text))
        return f'<h{level} id="{html_id}">{inner}</h{level}>'

    marked = _TOC_HEADING.sub(repl, html)
    if len(items) < 3:
        return html
    entries = []
    for level, html_id, text in items:
        cls = ' class="lv3"' if level == "3" else ""
        entries.append(f'<li{cls}><a href="#{html_id}">{text}</a></li>')
    toc = ('<nav class="toc" aria-label="目录"><div class="toc-title">目录</div><ol>'
           + "".join(entries) + "</ol></nav>")
    head = re.match(r"^\s*(<h1[^>]*>.*?</h1>)", marked, flags=re.S)
    if head:
        return marked[:head.end()] + toc + marked[head.end():]
    return toc + marked


def _linkify_clue_refs(html_text: str, clue_ids) -> str:
    """Linkify `#N` tokens already HTML-escaped; only ids present in clue_ids."""
    if not clue_ids:
        return html_text

    def repl(match: "re.Match[str]") -> str:
        cid = int(match.group(1))
        if cid not in clue_ids:
            return match.group(0)
        return (f'<a class="clue-ref" href="#clue-{cid}" '
                f'title="跳转到线索 #{cid} 的证据">#{cid}</a>')

    return _CLUE_REF_TOKEN.sub(repl, html_text)


def _grade_class(grade) -> str:
    text = str(grade or "")
    if "较高" in text or "中" in text:
        return "mid"
    if "高" in text:
        return "high"
    if "间接" in text or "低" in text:
        return "low"
    return ""


def _clue_field_pairs(clue: dict) -> list:
    """The 七何 / 定性 fields a clue actually carries, in fixed reading order."""
    fields = (
        ("何人 / 主体", "who"), ("何事 / 行为", "what"), ("何时", "when"),
        ("何地", "where"), ("与谁", "with_whom"), ("如何 / 手法", "how"),
        ("涉嫌罪名", "violation"),
    )
    pairs = []
    for label, key in fields:
        value = str(clue.get(key) or "").strip()
        if value not in ("", "空"):
            pairs.append((label, value))
    return pairs


def _evidence_index_html(clues: list) -> str:
    """Append-only evidence cards for the clue ids the body actually cites.

    Content-driven: only clues referenced by `#N` in the model's own text are
    listed, in first-appearance order. Each card is anchored as `#clue-<id>`
    so the body's `#<id>` tokens jump here and show the original evidence text
    and locators — otherwise those ids would be meaningless decorations.
    """
    if not clues:
        return ""
    valid = [c for c in clues if str(c.get("id") or "").strip().isdigit()]
    if not valid:
        return ""
    ids = {int(c["id"]) for c in valid}
    parts = [
        '<section class="clue-index" id="evidence-index">',
        f'<h2>线索证据索引<span class="cnt">{len(valid)} 条 · 正文中的 #编号 可点击直达、'
        '每条附线索库原始证据与回链定位</span></h2>',
    ]
    for clue in valid:
        cid = int(clue["id"])
        kind = str(clue.get("type") or "未分类").strip() or "未分类"
        grade = str(clue.get("evidence_grade") or "").strip()
        susp_raw = str(clue.get("suspicion") or "").strip()
        susp = _SUSPICION_LABELS.get(susp_raw, "")
        susp_cls = "high" if susp_raw == "direct" else "mid" if susp_raw == "suspicious" else "low"
        status = str(clue.get("status") or "").strip()
        parts.append(f'<article class="clue-card" id="clue-{cid}">')
        parts.append('<div class="clue-head">')
        parts.append(f'<span class="clue-id">#{cid}</span>')
        parts.append(f'<span class="clue-tag">{_esc(kind)}</span>')
        if grade:
            parts.append(f'<span class="clue-tag {_grade_class(grade)}">{_esc(grade)}</span>')
        if susp:
            parts.append(f'<span class="clue-tag {susp_cls}">{_esc(susp)}</span>')
        if clue.get("retired"):
            parts.append('<span class="clue-tag retired">已作废</span>')
        meta = " · ".join(x for x in (str(clue.get("direction") or "").strip(), status) if x)
        if meta:
            parts.append(f'<span class="clue-meta">{_esc(meta)}</span>')
        parts.append('<a class="clue-back" href="#" onclick="history.back();return false;" '
                     'title="返回刚才阅读的正文位置">↩ 返回引用处</a>')
        parts.append("</div>")
        evidence = str(clue.get("evidence") or clue.get("narrative") or "").strip()
        if evidence:
            body = _esc(evidence).replace("\n", "<br>")
            parts.append('<div class="clue-evidence">'
                         + _linkify_clue_refs(body, ids) + "</div>")
        pairs = _clue_field_pairs(clue)
        if pairs:
            parts.append('<dl class="clue-fields">')
            for label, value in pairs:
                parts.append(f"<div><dt>{_esc(label)}</dt><dd>{_esc(value)}</dd></div>")
            parts.append("</dl>")
        reason = str(clue.get("reasoning") or "").strip()
        if reason:
            body = _linkify_clue_refs(_esc(reason).replace("\n", "<br>"), ids)
            parts.append(f'<div class="clue-note"><b>研判理由</b>：{body}</div>')
        refs = [str(r) for r in (clue.get("record_ids") or []) if str(r).strip()]
        if refs:
            shown = refs[:40]
            parts.append(f'<details class="clue-refs"><summary>原文记录 {len(refs)} 条'
                         "（点击展开可回溯）</summary><ul>")
            for ref in shown:
                parts.append(f'<li title="{_esc(ref)}">{_esc(_record_tail(ref))}</li>')
            if len(refs) > len(shown):
                parts.append(f"<li>… 另有 {len(refs) - len(shown)} 条</li>")
            parts.append("</ul></details>")
        parts.append("</article>")
    parts.append("</section>")
    return "".join(parts)


def _evidence_index_markdown(clues: list) -> str:
    """Markdown counterpart of the evidence index (appended after the body)."""
    valid = [c for c in clues if str(c.get("id") or "").strip().isdigit()]
    if not valid:
        return ""
    lines = ["", "", "---", "", "## 线索证据索引", "",
             "> 正文中引用的 `#编号` 对应下列线索库原始记录（按首次出现顺序）。", ""]
    for clue in valid:
        cid = int(clue["id"])
        kind = str(clue.get("type") or "未分类").strip() or "未分类"
        tags = []
        for label in (kind, str(clue.get("evidence_grade") or "").strip(),
                      _SUSPICION_LABELS.get(str(clue.get("suspicion") or "").strip(), ""),
                      str(clue.get("direction") or "").strip(),
                      "已作废" if clue.get("retired") else ""):
            if label:
                tags.append(label)
        lines.append(f"### #{cid} · {' · '.join(tags)}")
        lines.append("")
        evidence = str(clue.get("evidence") or clue.get("narrative") or "").strip()
        if evidence:
            lines.append(evidence)
            lines.append("")
        for label, value in _clue_field_pairs(clue):
            lines.append(f"- **{label}**：{value}")
        reason = str(clue.get("reasoning") or "").strip()
        if reason:
            lines.append(f"- **研判理由**：{reason}")
        refs = [str(r) for r in (clue.get("record_ids") or []) if str(r).strip()]
        if refs:
            tails = "、".join(_record_tail(r) for r in refs[:6])
            more = f" 等 {len(refs)} 条" if len(refs) > 6 else f"（共 {len(refs)} 条）"
            lines.append(f"- **原文记录**：{tails}{more}")
        lines.append("")
    return "\n".join(lines).rstrip() + "\n"


def _freeform_html(title: str, md_text: str, mermaid_js: str = "",
                   evidence_clues=None) -> tuple:
    """Wrap model-authored markdown in a self-contained, print-ready HTML file.

    No fixed report skeleton (no cover/KPI/clue-library appendix): the
    document is the content the model wrote for the user's request, only
    styled for reading and printing. Two content-driven additions are made
    automatically: an outline from the document's own headings (when there
    are enough sections), and an evidence index for the clue ids (`#N`) the
    body actually cites — each `#N` becomes a link to its evidence card.
    Returns (html, mermaid_warnings).
    """
    clues = [c for c in (evidence_clues or []) if str(c.get("id") or "").strip().isdigit()]
    clue_ids = {int(c["id"]) for c in clues}
    meta, clean_md = _strip_front_matter(md_text)
    clean_md, warnings = _sanitize_mermaid_blocks(clean_md)
    doc_title = ((title or "").strip() or str(meta.get("title") or "").strip()
                 or _md_title(clean_md) or "报告")
    has_mermaid = bool(mermaid_js) and bool(re.search(r"^```mermaid", clean_md, re.M | re.I))
    body_html = _md_to_html(clean_md, mermaid=has_mermaid, clue_ids=clue_ids or None)
    if clues:
        body_html += _evidence_index_html(clues)
    body_html = _with_toc(body_html)
    accent = _ACCENTS.get(str(meta.get("accent") or "").strip().lower())
    accent_css = (f":root{{--accent:{accent[0]};--accent-soft:{accent[1]}}}" if accent else "")
    parts = [
        '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">',
        '<meta name="viewport" content="width=device-width,initial-scale=1">',
        f"<title>{_esc(doc_title)}</title>",
        f"<style>{_FREEFORM_CSS}</style>",
        f"<style>{accent_css}</style>" if accent_css else "",
        f'</head><body><div class="doc">',
        body_html,
        "</div>",
    ]
    if has_mermaid:
        parts.append(
            "<script>" + mermaid_js + "</script>"
            "<script>(function(){"
            "function enhance(){"
            "var pres=document.querySelectorAll('pre.mermaid');"
            "for(var i=0;i<pres.length;i++){"
            "var pre=pres[i];"
            "if(!pre.querySelector('svg')) continue;"
            "if(pre.parentNode && pre.parentNode.className==='diagram-box') continue;"
            "var box=document.createElement('div'); box.className='diagram-box';"
            "pre.parentNode.insertBefore(box, pre);"
            "var bar=document.createElement('div'); bar.className='diagram-bar';"
            "bar.innerHTML='<span class=\"diagram-hint\">关系图 · 可缩放或横向滚动查看</span>'"
            "+'<button type=\"button\" data-a=\"out\">－ 缩小</button>'"
            "+'<span class=\"zoom-val\">100%</span>'"
            "+'<button type=\"button\" data-a=\"in\">＋ 放大</button>'"
            "+'<button type=\"button\" data-a=\"fit\">适应宽度</button>';"
            "box.appendChild(bar); box.appendChild(pre);"
            "var svg=pre.querySelector('svg');"
            "var baseW=svg.getBoundingClientRect().width || 800;"
            "var zoom=100; var val=bar.querySelector('.zoom-val');"
            "function apply(){"
            "svg.style.width=Math.round(baseW*zoom/100)+'px';"
            "svg.style.height='auto'; svg.style.maxWidth='none';"
            "val.textContent=zoom+'%';"
            "}"
            "bar.addEventListener('click', function(ev){"
            "var btn=ev.target && ev.target.closest ? ev.target.closest('button[data-a]') : null;"
            "if(!btn) return;"
            "var act=btn.getAttribute('data-a');"
            "if(act==='in') zoom=Math.min(400, zoom+25);"
            "else if(act==='out') zoom=Math.max(25, zoom-25);"
            "else if(act==='fit'){"
            "var avail=Math.max(240, box.clientWidth-28);"
            "zoom=baseW>avail ? Math.max(25, Math.round(avail/baseW*100)) : 100;"
            "}"
            "apply();"
            "});"
            "apply();"
            "}"
            "}"
            "function boot(){"
            "try{"
            "mermaid.initialize({startOnLoad:false,theme:'neutral',securityLevel:'strict',"
            "fontFamily:'inherit',flowchart:{htmlLabels:false,useMaxWidth:false},"
            "sequence:{useMaxWidth:false},class:{useMaxWidth:false},state:{useMaxWidth:false},"
            "er:{useMaxWidth:false},gantt:{useMaxWidth:false},pie:{useMaxWidth:false}});"
            "var p=mermaid.run({querySelector:'pre.mermaid'});"
            "if(p && p.then) p.then(enhance).catch(function(e){ console.warn('mermaid', e); enhance(); });"
            "else enhance();"
            "}catch(e){ console.warn('mermaid', e); }"
            "}"
            "if(document.readyState==='loading') document.addEventListener('DOMContentLoaded', boot);"
            "else boot();"
            "})();</script>")
    for warning in warnings:
        parts.append(f"<!-- mermaid-warning: {_esc(warning)} -->")
    parts.append("</body></html>")
    return "".join(parts), warnings


def _op_export_report(req: dict) -> dict:
    """Write a report file (markdown/json/html) for one task and return its id.

    Two modes:
    - custom (request.content non-empty): the delivered file contains exactly the
      model-authored markdown the user's request asked for — no fixed sections,
      no automatic template. `format` only picks the container (markdown stays
      as-is; html wraps the same content in a self-contained styled page; json
      stores {title, content}).
    - template (no content): legacy review-ready report rendered from the clue
      library and event chains (fixed 电子数据线索分析报告 sections).
    """
    from config import WORK_DIR
    task_id = req.get("taskId") or ""
    _require_task_db(task_id)
    request = req.get("request") or {}
    fmt = str(request.get("format") or "markdown").strip().lower()
    if fmt not in ("markdown", "json", "html"):
        raise _Err("invalid_request", "format must be markdown, json or html")

    content = str(request.get("content") or "").replace("\r\n", "\n").strip()
    title = str(request.get("title") or "").strip()
    custom_mode = content != ""
    if custom_mode and title:
        fm, body = _strip_front_matter(content)
        head = content[:len(content) - len(body)]
        if not re.match(r"^\s*#\s", body):
            head = (head.rstrip("\n") + "\n\n") if head else ""
            content = f"{head}# {title}\n\n{body.lstrip(chr(10))}"
    doc_title = title or (_md_title(content) if custom_mode else "")

    report = {}
    clues: list = []
    chains: list = []
    if not custom_mode:
        report_path = Path(WORK_DIR) / "reports" / f"task_{task_id}.json"
        if report_path.exists():
            try:
                report = json.loads(report_path.read_text(encoding="utf-8"))
            except Exception as exc:
                logger.warning("unreadable report %s: %s", report_path, exc)

        # 会话里归纳出来的结论由调用方带回（export_report 的 conclusion/recommendations）：
        # 引擎自跑分析那份 report json 常常不存在，光靠它「分析结论」永远是一句
        # 「未生成总体结论」——交付件第一屏就露空。这里只做覆盖，不回写文件。
        conclusion = str(request.get("conclusion") or "").strip()
        if conclusion:
            report["overall_summary"] = conclusion
        recommendations = request.get("recommendations") or []
        if isinstance(recommendations, list):
            cleaned = [str(x).strip() for x in recommendations if str(x).strip()]
            if cleaned:
                report["recommendations"] = cleaned

        # P3-NEW-01：「分析结论」章节要的是一句话结论。带人工 conclusion 时取它；
        # 否则优先纯文本 short_summary，再取非标题开头的 summary（引擎自跑报告里
        # 它就是纯文本段落）；最后才是 overall_summary 的首个非标题非表格行——
        # 那份字段在引擎自跑报告里常是一整份 H1 开头的 markdown 报告（全文已另进
        # 附录），绝不能整块塞进结论位。
        short = conclusion
        if not short:
            short = str(report.get("short_summary") or "").strip()
        if not short:
            cand = str(report.get("summary") or "").strip()
            short = "" if cand.startswith("#") else cand
        if not short:
            for line in str(report.get("overall_summary") or "").splitlines():
                text = line.strip()
                if not text or text.startswith(("#", "|", "-", "*", ">", "```")):
                    continue
                short = text
                break
        report["short_summary"] = short

        with _open(task_id) as store:
            clue_ids = request.get("clue_ids") or []
            if clue_ids:
                clues = store.get_clues_by_ids(clue_ids)
            else:
                clues = store.get_clues(limit=_MAX_EXPORT_CLUES)["clues"]
            # 软废弃过滤（11.12 P0）：已废弃线索不进报告正文。若模型显式点名了
            # 它（clue_ids 路径），保留行但打「已作废」标记，读者知道这条不要采信。
            for c in clues:
                try:
                    cx = json.loads(c.get("extra") or "{}")
                except Exception:
                    cx = {}
                if isinstance(cx, dict) and cx.get("retired"):
                    c["retired"] = True
                    if cx.get("superseded_by"):
                        c["superseded_by"] = int(cx["superseded_by"])
            if not clue_ids:
                clues = [c for c in clues if not c.get("retired")]
            chain_ids = request.get("chain_ids") or []
            if chain_ids:
                chains = [c for c in (store.get_chain(cid) for cid in chain_ids) if c]
            else:
                chains = store.query_chains(limit=200)["chains"]

    report_id = f"report_{task_id}_{datetime.now().strftime('%Y%m%d%H%M%S')}"
    out_dir = Path(WORK_DIR) / "reports"
    out_dir.mkdir(parents=True, exist_ok=True)
    # 幂等命名（建议7）：同任务同格式的既有报告文件重命名为 .stale-<old_id> 后缀
    # （不删除——取证留痕），取件人一眼可见最新版。审计仍可按原名找回旧版。
    stale_marked: list[str] = []
    suffix_map = {"markdown": ".md", "json": ".json", "html": ".html"}
    for old in out_dir.glob(f"report_{task_id}_*{suffix_map[fmt]}"):
        if old.stem == report_id:
            continue
        try:
            old.rename(old.with_name(f"{old.name}.stale-{old.stem}"))
            stale_marked.append(old.name)
        except OSError as exc:
            logger.warning("stale-rename failed for %s: %s", old, exc)
    body = ""
    # 按需报告里的 #编号 引用：只取真实存在于线索库里的 id，按正文首次出现
    # 顺序生成证据索引（HTML 可点击跳转 / Markdown 文末附录），让标识有落点。
    evidence_clues: list = []
    if custom_mode and fmt in ("html", "markdown"):
        ref_ids = _referenced_clue_ids(content)
        if ref_ids:
            with _open(task_id) as store:
                evidence_clues = store.get_clues_by_ids(ref_ids)
            for c in evidence_clues:
                try:
                    cx = json.loads(c.get("extra") or "{}")
                except Exception:
                    cx = {}
                if isinstance(cx, dict) and cx.get("retired"):
                    c["retired"] = True
    if custom_mode:
        if fmt == "markdown":
            body = content.rstrip() + "\n"
            if evidence_clues:
                body += _evidence_index_markdown(evidence_clues)
            out_path = out_dir / f"{report_id}.md"
            out_path.write_text(body, encoding="utf-8")
        elif fmt == "html":
            # 交付版：内容由模型按需求撰写，这里只做通用 markdown → 自包含 HTML
            # 样式化（不套固定报告章节）；mermaid 运行时同样内联，离线可渲染。
            # 正文引用的真实线索 id 追加证据索引卡片，#N 自动成为跳转链接。
            body, _warnings = _freeform_html(doc_title, content,
                                             mermaid_js=_mermaid_runtime_js(),
                                             evidence_clues=evidence_clues)
            out_path = out_dir / f"{report_id}.html"
            out_path.write_text(body, encoding="utf-8")
        else:
            payload = {
                "report_id": report_id,
                "task_id": task_id,
                "generated_at": _now(),
                "mode": "custom",
                "title": doc_title,
                "content": content,
            }
            body = json.dumps(payload, ensure_ascii=False, indent=2)
            out_path = out_dir / f"{report_id}.json"
            out_path.write_text(body, encoding="utf-8")
    elif fmt == "markdown":
        body = _report_markdown(task_id, report, clues, chains)
        out_path = out_dir / f"{report_id}.md"
        out_path.write_text(body, encoding="utf-8")
    elif fmt == "html":
        # 交付版：自带样式、离线可开、Ctrl+P 直接出 PDF；mermaid 运行时内联，
        # 图表离线可渲染。运行时缺失时围栏块自然降级为代码块展示。
        body = _report_html(task_id, report, clues, chains,
                            mermaid_js=_mermaid_runtime_js())
        out_path = out_dir / f"{report_id}.html"
        out_path.write_text(body, encoding="utf-8")
    else:
        payload = {
            "report_id": report_id,
            "task_id": task_id,
            "generated_at": _now(),
            "analysis": {
                k: report.get(k) for k in (
                    "archive_name", "total_files", "total_rows", "total_columns",
                    "overall_summary", "risk_assessment", "key_findings",
                    "recommendations", "person_profile", "generated_at")
                if k in report
            },
            "clues": clues,
            "chains": chains,
        }
        body = json.dumps(payload, ensure_ascii=False, indent=2)
        out_path = out_dir / f"{report_id}.json"
        out_path.write_text(body, encoding="utf-8")

    # 可审计性封条（取证合规）：内容哈希 + 引用完整性。哈希让「这份报告是否被
    # 改过」可机检；引用校验把「报告里引到的线索 id 是否都真实在库」显式化——
    # 断链（线索被删/库被重写）必须在导出时刻暴露，而不是复核时才发现点不开。
    body_bytes = out_path.read_bytes()
    content_hash = hashlib.sha256(body_bytes).hexdigest()
    chain_broken = 0
    chain_total = 0
    if fmt in ("json", "html"):
        for ch in chains:
            ids = [c for c in (ch.get("clue_ids") or [])
                   if isinstance(c, int) or (isinstance(c, str) and c.isdigit())]
            if not ids:
                continue
            chain_total += 1
            known = {int(c.get("id")) for c in clues}
            if not (set(int(i) for i in ids) & known):
                chain_broken += 1
    result = {
        "report_id": report_id,
        "format": fmt,
        "size_bytes": out_path.stat().st_size,
        "path": str(out_path),
        "clue_count": len(evidence_clues) if custom_mode else len(clues),
        "chain_count": len(chains),
        # download=1 → 下载路由强制 Content-Disposition: attachment，模型/前端
        # 直接引用该链接即可把文件下载到本地（而不是只在服务器 reports 目录里找）。
        "download_url": f"/bcp/api/report?task={task_id}&id={report_id}&format={fmt}&download=1",
        "content_hash": content_hash,
        "hash_algorithm": "sha256",
        "chain_refs_total": chain_total,
        "chain_refs_broken": chain_broken,
    }
    if custom_mode:
        result["mode"] = "custom"
        if doc_title:
            result["title"] = doc_title
        if evidence_clues:
            result["evidence_index"] = len(evidence_clues)
    if stale_marked:
        # 幂等命名回执（建议7）：模型/用户知道旧版去哪了，不用靠文件名猜。
        result["superseded_reports"] = stale_marked
        result["note"] = (f"{len(stale_marked)} earlier report file(s) of this task "
                          "were renamed with a .stale- suffix (kept for audit, not "
                          "deleted); this export is the current version")
    if fmt == "html" and body.count('class="mermaid"'):
        # 让会话模型知道图已渲染、有没有块被降级（降级块它可自行改语法重交）。
        demoted = body.count("mermaid-warning:")
        result["mermaid_blocks"] = body.count('class="mermaid"')
        result["mermaid_demoted"] = demoted
        result["warnings"] = [f"mermaid 预检：{w}" for w in (
            re.findall(r"mermaid-warning: (.*?) -->", body) or [])]
    return result


def _op_report_path(req: dict) -> dict:
    """Resolve a previously exported report to an absolute path for the download route.

    Ids are matched against a strict pattern so a crafted request cannot escape
    the reports directory.
    """
    from config import WORK_DIR
    task_id = str(req.get("taskId") or "")
    report_id = str(req.get("reportId") or "")
    fmt = str(req.get("format") or "markdown").strip().lower()
    if fmt not in ("markdown", "json", "html"):
        raise _Err("invalid_request", "format must be markdown, json or html")
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", task_id) \
            or not re.fullmatch(r"report_[A-Za-z0-9_-]{1,96}", report_id):
        raise _Err("invalid_request", "report id is not valid")
    suffix = {"markdown": ".md", "json": ".json", "html": ".html"}[fmt]
    path = Path(WORK_DIR) / "reports" / f"{report_id}{suffix}"
    if not path.is_file():
        raise _Err("invalid_request", f"report {report_id} does not exist")
    return {"path": str(path), "size_bytes": path.stat().st_size, "format": fmt}


# browse 常驻连接池（读路径三件套）：`_browse` 原先每请求裸开一条
# sqlite3.connect，打开 WAL/-shm 与首页磁盘读每次重付。这里按 task 缓存连接
# 复用；上限可用 BCP_BROWSE_CONNS_CAP 调，<=0 表示整体停用（全部退回裸开，
# 即现状）。不复用驻留 RecordStore 的连接，原因有二：它的查询都持有自带重入
# 锁 `_lock`，而 borrow 只能整段持有——browse 的整页查询（含 COUNT(*)）会把
# 该任务的全部 store 流量（stats/chat/线索页）串行化，属于并发劣化；且
# RecordStore 没有对外的裸 SQL 只读查询入口。所以退而求其次只池化裸连接，
# 行为与现状完全同构（同样的连接参数、同样的异常面）。
_BROWSE_CONNS: dict = {}
_BROWSE_CONNS_LOCK = threading.Lock()
_BROWSE_CONNS_CAP = int(os.getenv("BCP_BROWSE_CONNS_CAP", "4"))


@contextlib.contextmanager
def _browse_conn(task_id: str, db_path: Path):
    """借一条 browse 连接：池命中复用，未命中裸开并登记；异常一律回退裸开。

    回退路径（保证行为不劣于现状）：池命中但连接已失效（库被删、连接已被
    关闭、磁盘错误）→ 关掉失效连接后直接 `sqlite3.connect` 裸开一条新的，
    且这条回退出来的连接用完即关不入池；查询中途抛错（含应用层 `_Err`）的
    连接同样用完即关，绝不把可疑连接留在池里。
    """
    pooled = False  # 本条连接是否来自池
    keep = True     # 归还时是否回池：裸开新连接默认入池，回退/出错路径不入池
    conn = None
    try:
        with _BROWSE_CONNS_LOCK:
            conn = _BROWSE_CONNS.pop(task_id, None)
        if conn is not None:
            # 失效探针：库被删/连接已关闭会在这里抛 sqlite3.Error → 走回退。
            conn.execute("SELECT 1").fetchone()
            pooled = True
        else:
            conn = sqlite3.connect(str(db_path))
            conn.execute("PRAGMA busy_timeout=5000")
    except Exception:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass
        conn = sqlite3.connect(str(db_path))
        pooled = False
        keep = False
    try:
        yield conn
    except BaseException:
        # 查询中途出错：连接状态可疑（库被删/磁盘错误），用完即关不入池。
        keep = False
        raise
    finally:
        try:
            if keep and _BROWSE_CONNS_CAP > 0:
                with _BROWSE_CONNS_LOCK:
                    # 重新插入即刷新 recency（dict 保序），再按上限逐出最旧者。
                    _BROWSE_CONNS[task_id] = conn
                    while len(_BROWSE_CONNS) > _BROWSE_CONNS_CAP:
                        stale = _BROWSE_CONNS.pop(next(iter(_BROWSE_CONNS)))
                        try:
                            stale.close()
                        except Exception:
                            pass
            else:
                conn.close()
        except Exception:
            # 归还失败（锁异常等极端情况）兜底关闭，不留悬挂句柄。
            try:
                conn.close()
            except Exception:
                pass


def _browse(task_id: str, module_code: str, cursor: str, limit: int, offset=None, query: str = "",
            orphan: str = "") -> dict:
    """One page of parsed records from a module, ordered by physical row order.

    两种翻页方式：`cursor`（上一页的 rowid，用于游标流式读）与 `offset`
    （页码跳转）。页码模式额外回吐 `total`，让表格能画出「共 N 条」和页数。
    `query` 非空时按值级归一化文本做模块内检索，口径与 `_search` 一致。

    ``orphan`` 非空时只返回**挂不到任何会话**的聊天行（对方账号/群ID 为空），
    值是应用码，``"*"`` 表示不限应用。数据页「另有 N 条未归属」标签点进来用：
    不加这个过滤，用户会被丢进几万行的原始记录表里自己找那两千多条。
    与 chat_unattributed 的计数口径一致（私聊 B060002 / 群聊 B040017）。
    """
    db_path = _task_db_path(task_id)
    if not db_path.exists():
        raise _Err("task_not_found", f"task {task_id} has no parsed data")
    size = min(max(int(limit or _DEFAULT_PAGE_LIMIT), 1), _MAX_PAGE_LIMIT)
    start = None
    if offset is not None:
        try:
            start = max(int(offset), 0)
        except (TypeError, ValueError):
            raise _Err("invalid_request", "offset must be a non-negative integer")
    keyword = ""
    if query:
        from engine.storage import norm_for_search, _escape_like
        keyword = norm_for_search(query)
    orphan = str(orphan or "").strip()
    # 读路径三件套：优先复用池里的 browse 连接；池失效/停用自动回退为裸开。
    with _browse_conn(task_id, db_path) as conn:
        cols = _module_columns(conn, module_code)
        fills = _column_fill(conn, module_code)
        where = " WHERE module_code=?"
        params: list = [module_code]
        if keyword:
            where += " AND search_text LIKE ? ESCAPE '\\'"
            params.append("%" + _escape_like(keyword) + "%")
        if orphan:
            from engine.chat_schema import is_chat, peer_field_of
            if not is_chat(module_code):
                raise _Err("invalid_request",
                           f"orphan filter only applies to chat modules, got {module_code or '(empty)'}")
            peer_key = peer_field_of(module_code)
            where += (f" AND COALESCE(TRIM(json_extract(col_values,'$.{peer_key}')),'') = ''")
            if orphan != "*":
                where += " AND COALESCE(TRIM(json_extract(col_values,'$.B040006')),'') = ?"
                params.append(orphan)
        total = None
        if cursor:
            try:
                sql = "SELECT rowid, id, col_values FROM records" + where + " AND rowid > ?"
                params.append(int(cursor))
            except (TypeError, ValueError):
                raise _Err("invalid_request", "cursor must be an opaque page token")
            sql += " ORDER BY rowid LIMIT ?"
            params.append(size)
        else:
            total = int(conn.execute(
                "SELECT COUNT(*) FROM records" + where, params).fetchone()[0])
            sql = "SELECT rowid, id, col_values FROM records" + where
            sql += " ORDER BY rowid LIMIT ? OFFSET ?"
            params.extend([size, start or 0])
        rows = conn.execute(sql, params).fetchall()

    columns, colmeta = _column_view(cols)
    # fill / distinct 让页面区分「schema 里有这列」「有数据」「数据有区分度」，
    # 前端据此挑默认列（不再一律按 dtype 堆时间列）。
    for column in columns:
        fill, distinct = fills.get(column["key"], (0.0, 0))
        column["fill"] = fill
        column["distinct"] = distinct
    records = []
    for rowid, record_id, col_json in rows:
        try:
            col_values = json.loads(col_json or "{}")
        except Exception:
            col_values = {}
        fields = {key: _render_value(key, value, colmeta) for key, value in col_values.items()}
        records.append({"record_id": record_id, "deleted": _deleted_of(col_values), "fields": fields})
    # 游标模式（未给 offset）保留旧的 next_cursor 语义：给 offset 时不回吐游标，
    # 页面按页码翻页，避免两种分页令牌混用。
    has_more = len(rows) == size
    result = {
        "module_code": module_code,
        "records": records,
        "columns": columns,
        "next_cursor": str(rows[-1][0]) if has_more and rows and start is None else None,
    }
    if start is not None:
        result["offset"] = start
        result["total"] = total if total is not None else 0
        result["query"] = query or ""
    return result


# In-flight request frames; _spawn holds strong refs so asyncio cannot GC them.
_bg_tasks: set = set()


def _spawn(coro) -> None:
    """Create a background task with a strong reference so it cannot be GC'd."""
    task = asyncio.create_task(coro)
    _bg_tasks.add(task)
    task.add_done_callback(_bg_tasks.discard)


# Operation handlers
# ============================================================
def _cancel_background_jobs(task_id: str) -> None:
    """Ask every background enhancement job of one task to stop (P0-8 删除前置)。

    这些线程各自持有自己的 sqlite 连接。Windows 上只要有一个句柄没关，
    `unlink` 就抛 OSError——实测「导完立刻删」直接得到 500「部分文件被占用」，
    db 与 -wal 都还在，用户以为删除失败。所以删除要先让它们走到检查点收手：
    ASR 每条音频、vision 每张图片、文档每份文件都会问一次标志位。
    """
    with _ASR_LOCK:
        if task_id in _ASR_JOBS:
            _ASR_JOBS[task_id]["cancel"] = True
    with _DESC_LOCK:
        job = _DESC_JOBS.get(task_id)
        if job is not None:
            job["cancel"] = True
            job["pause"] = False
    with _DOC_LOCK:
        job = _DOC_JOBS.get(task_id)
        if job is not None:
            # 文档线程的停止判据是「库文件还在不在」，这里只顺手清 pending，
            # 让 `_doc_launch` 不会在删除后又给它起一轮。
            job["pending"] = False


def _op_delete_task(req: dict) -> dict:
    """Delete one parsed task: db + WAL/SHM + upload cache + generated report.

    The page asks for confirmation before calling this — evidence deletion is
    irreversible. The resident RecordStore must be closed first: on Windows an
    open sqlite handle blocks the unlink. Cache entries need no explicit purge
    (their signatures re-stat the file, which is gone), but `_BRIEF_CACHE` is
    keyed by the last seen stamp and would briefly answer a deleted package.

    Idempotent on purpose. A delete that removed the db but then lost its reply
    (engine restart, page retry) must not leave the case and the upload cache
    pointing at a package the user has already decided to drop: a missing db is
    therefore "already gone", not an error, and the remaining artefacts are
    still swept so a second press finishes the job.
    """
    from config import UPLOAD_DIR, WORK_DIR
    task_id = str(req.get("taskId") or "").strip()
    if not task_id:
        raise _Err("invalid_request", "taskId is required")
    path = _task_db_path(task_id)
    # 旧版此处有「活跃 job 检查 + _LIFECYCLE_LOCK 与 _op_start 互斥」守卫，
    # 随跑批链路（_op_start/_jobs）退役一并删除；deleteTask 本身的关闭 store
    # →缓存清理→unlink 仍是顺序执行的单请求路径，无需加锁。
    with _STORE_LOCK:
        store = _STORES.pop(task_id, None)
    if store is not None:
        try:
            store.close()
        except Exception:
            pass
    # browse 连接池（读路径三件套）里若有本任务的复用连接，先关掉：Windows 上
    # 开着句柄会让下面的 unlink 卡满 8 次重试（与驻留 store 同理）。
    with _BROWSE_CONNS_LOCK:
        browse_conn = _BROWSE_CONNS.pop(task_id, None)
    if browse_conn is not None:
        try:
            browse_conn.close()
        except Exception:
            pass
    _VERSIONS.pop(task_id, None)
    _DATA_VERS.pop(task_id, None)
    # A5：库文件已删除，全库签名缓存立刻失效。
    global _WS_SIG_CACHE  # noqa: F824 - 模块级变量，函数内声明赋值
    _WS_SIG_CACHE = None
    with _BRIEF_LOCK:
        _BRIEF_CACHE.pop(task_id, None)
    with _CACHE_LOCK:
        for key in [k for k in _CACHE if task_id in str(k)]:
            _CACHE.pop(key, None)
    # 文档提取的后台线程靠「库文件还在不在」自我了断（_doc_worker 的
    # should_stop），这里只把登记表清干净，免得同 id 再来一轮时看到旧状态。
    with _DOC_LOCK:
        _DOC_JOBS.pop(task_id, None)

    removed = 0
    blocked: list[str] = []
    # 先让后台增强任务收手，再删文件；并给它们一点时间走到检查点关连接。
    _cancel_background_jobs(task_id)
    for suffix in ("", "-wal", "-shm"):
        target = Path(str(path) + suffix)
        # 每个文件最多重试 8 次 × 0.5 s：一条音频的转写收尾通常在这个窗口内
        # 结束并 close。真超时了也必须如实报「被占用」——把没删掉的库说成
        # 删成功，比慢 4 秒糟糕得多。
        for attempt in range(8):
            try:
                target.unlink()
                removed += 1
                break
            except FileNotFoundError:
                break
            except OSError as exc:
                if attempt < 7:
                    time.sleep(0.5)
                    continue
                # Windows keeps a file "in use" until the last handle closes; the
                # reply must say so instead of pretending the package is gone.
                logger.warning("delete task %s: could not remove %s after retries: %s",
                               task_id, suffix, exc)
                blocked.append(f"task_{task_id}.db{suffix}")
    # The upload cache and the manifest sidecars are directories, and a
    # deployment shell may turn a recursive delete into a bulk-delete guard that
    # raises SystemExit. Sweeping them on a daemon thread keeps the reply
    # independent of that policy; the Host also clears the cache itself, so a
    # sweep that cannot finish only leaves temporary files behind.
    upload_dir = Path(UPLOAD_DIR) / f"task_{task_id}"
    if upload_dir.exists():
        _discard_dir(upload_dir)
    # The autonomous run's per-task report json; exported review files keep
    # their own report ids and are not evidence, so they stay.
    report_json = Path(WORK_DIR) / "reports" / f"task_{task_id}.json"
    try:
        report_json.unlink()
        removed += 1
    except FileNotFoundError:
        pass
    except OSError as exc:
        logger.warning("delete task %s: could not remove report json: %s", task_id, exc)
        blocked.append(f"reports/task_{task_id}.json")
    # Per-file manifest sidecars written next to the db during prepare.
    manifests = Path(WORK_DIR) / f"task_{task_id}_manifests"
    if manifests.exists():
        _discard_dir(manifests)
    if blocked:
        # Only the evidence db itself is load-bearing: when it is still locked
        # the package is really still there, so the caller must hear about it.
        raise _Err("internal_error",
                   "部分文件被占用，未能删除：" + "、".join(blocked) + "。请关闭占用后重试")
    logger.info("task %s deleted (removed=%d)", task_id, removed)
    return {"deleted": True, "task_id": task_id, "removed": removed}


async def _op_prepare(req: dict) -> dict:
    """Extract, parse and ingest one evidence package without running analysis."""
    request = req.get("request") or {}
    source_path = request.get("sourcePath") or request.get("source_path")
    if not source_path or not os.path.exists(source_path):
        raise _Err("invalid_request", "sourcePath must point to an existing file")
    archive_name = request.get("archiveName") or os.path.basename(source_path)
    format_opts = request.get("formatOpts") or {}
    task_id = str(uuid.uuid4())[:8]
    # P0-5b：宿主为这次请求生成的标识。超时发生时它还没拿到 task_id（在应答里），
    # 只有 run_tag 能让迟到的取消找到这一趟导入。旧宿主不发 run_tag → 全程空
    # 操作，行为与改造前逐字一致（默认值不变原则）。
    run_tag = str(req.get("runTag") or "").strip()
    started = time.monotonic()
    # 分项计时（毫秒），随 meta 落盘成 bridge_meta.stage_ms。这是「优化到底改到了
    # 哪一段」的唯一依据：此前只有外部墙钟与 duration_ms 一个总数，主链内部
    # 解析/落库/建库各占多少无处可查，于是「18.2s 里还有多少可捞」只能靠猜。
    # 口径：total 与 duration_ms 恒等（同一个数，不另算一遍），且**不含**后台
    # 文档提取（P0-1 起刻意如此）与 meta 之后的 _list_modules。
    stage_ms: dict = {}
    try:
        source_size = int(os.path.getsize(source_path))
    except OSError:
        source_size = 0

    from config import UPLOAD_DIR
    # The extraction scratch space is a subdirectory, not the task directory
    # itself: cleanup runs on a daemon thread, and removing the task directory
    # would race the media files we write next to it (`task_<id>/media`).
    work_dir = Path(UPLOAD_DIR) / f"task_{task_id}"
    extract_dir = work_dir / "extract"
    _prepare_begin(run_tag, task_id)
    try:
        _t_resolve = time.monotonic()
        file_paths, gab_index_path, owned_dir = await asyncio.to_thread(
            _resolve_sources, source_path, extract_dir)
        stage_ms["resolve"] = int((time.monotonic() - _t_resolve) * 1000)
        if not file_paths:
            raise _Err("invalid_request", "the archive contained no BCP files")
        total_rows = await asyncio.to_thread(
            _ingest_files, task_id, file_paths, archive_name, format_opts,
            gab_index_path, timing=stage_ms,
            should_stop=lambda: _prepare_cancelled(run_tag))
    except _Err:
        # P0-5b：取消与解包失败都走这里。以前只清 extract 目录、不清库——超时
        # 的导入会在 WORK_DIR 留一个 100+ MB 的半成品（实测 335 MB），其中有些
        # 连任务列表都看不见（kv_meta 没写成），只能靠 gc-orphan-tasks 发现。
        _discard_dir(work_dir)
        _purge_task_db(task_id)
        raise
    except Exception as exc:
        _discard_dir(work_dir)
        _purge_task_db(task_id)
        raise _Err("internal_error", f"failed to parse the evidence package: {exc}")
    finally:
        # 入库阶段结束（成功/失败/取消）取消标记即失效。放 finally 是因为
        # asyncio.CancelledError 是 BaseException，上面两个 except 都接不住——
        # 请求被 abort 时登记表会漏一条，同一个 run_tag 就不会再被复用。
        # 之后的 media/meta 不再插检查点：那一段只有零点几秒，取消它省不下
        # 什么，却要冒「库已建好却被判中止」的风险。
        _prepare_end(run_tag)

    # P2-NEW-02 空包闸：结构合法但一条数据记录都没解析出来（只有辅助文件的
    # zip）不许入库——否则案件列表会多出一个 total_rows:0 的幽灵检材。判据只
    # 用 total_rows（parse_bcp_full 的行数口径，unknown 兜底模块同样计数）：
    # 识别不出模块的真实检材也能解析出行数，不会误伤。此前宿主侧「不按空模块
    # 拦包」的注释针对的是模块数组，与本闸不冲突。清理必须彻底：db 在
    # WORK_DIR/task_<id>.db（work_dir 之外），extract 目录由 _discard_dir 的
    # daemon 线程异步删，落库文件同步删，否则 listTasks 会扫出幽灵库。
    if not total_rows:
        # 与失败路径共用同一把清理（P0-5b 抽出来的 _purge_task_db）：它顺手
        # 清掉 _VERSIONS 与全库签名缓存，否则 3 s 内 listTasks 仍会把刚删的
        # 空壳报出来。
        _purge_task_db(task_id)
        _discard_dir(work_dir)
        from config import UPLOAD_DIR as _EMPTY_UPLOAD_DIR
        upload_dir = Path(_EMPTY_UPLOAD_DIR) / f"task_{task_id}"
        if upload_dir.exists():
            _discard_dir(upload_dir)
        logger.info("empty package rejected as task %s: %d files, 0 records",
                    task_id, len(file_paths))
        raise _Err("invalid_request",
                   "压缩包内无有效数据记录：文件结构可读，但没有解析出任何数据行，"
                   "已拒绝入库。请确认导出包内包含 BCP 数据文件")

    if owned_dir is not None:
        _discard_dir(owned_dir)
    # A5：新库文件此刻落盘，全库签名缓存立刻失效（否则 3s 内 listTasks 看不到新包）。
    global _WS_SIG_CACHE
    _WS_SIG_CACHE = None
    # Media files referenced by messages are copied out of the package before
    # the extract directory goes away (the chat view serves them later).
    _t_media = time.monotonic()
    media_stats = await asyncio.to_thread(_ingest_media, task_id, source_path)
    stage_ms["media"] = int((time.monotonic() - _t_media) * 1000)
    # 主链到此为止：后面登记的文档提取在后台线程跑、_list_modules 在 meta 之后，
    # 都不计入 total。各项之和会略小于 total（空包闸、extract 目录清理等零碎），
    # 差额超过 100 ms 说明有未打点的重活，值得回头补点。
    stage_ms["total"] = int((time.monotonic() - started) * 1000)
    # 文档笔录提取（markitdown）：检材 zip 里的 Word/PDF/PPT/Excel 转 Markdown
    # 落库，kb_search/bcp_query 才能命中供述笔录与合同正文。增强通道，永不抛。
    #
    # P0-1（2026-12-02）：这里只登记、不等待。旧实现是 `await to_thread(...)`，
    # 30 份文档 × 60 秒上限正好撞上 prepare 的 1800 秒 deadline（见
    # _ingest_documents 上方注释）。现在 prepare 在解析完就返回，转换在后台
    # 线程继续，进度经 bridge_meta.documents 暴露。
    doc_job = _doc_register(task_id)
    # 厂家机构码（G020013）：随 meta 持久化，下次打开库时 RecordStore 读回，
    # 厂家作用域的 App 码记忆（app_registry）才能跨会话生效。gab_index 在
    # _ingest_files 的作用域里，这里按路径现场解析（XML 很小，毫秒级）。
    _mfr = ""
    if gab_index_path:
        try:
            from engine.gab_index import parse_gab_zip_index
            _gi = parse_gab_zip_index(gab_index_path) or {}
            for _v in _gi.values():
                _mfr = str(_v.get("manufacturer_code") or "").strip()
                if _mfr:
                    break
        except Exception as _exc:
            logger.warning("manufacturer_code 提取失败（不影响导入）: %s", _exc)
    _write_bridge_meta(task_id, {
        "archive_name": archive_name,
        "gab_index_path": gab_index_path,
        "file_count": len(file_paths),
        "manufacturer_code": _mfr,
        # Provenance the case page shows: where the package came from, how big
        # it was and how long this import took. `source_path` is Host bookkeeping
        # too, so nothing here reaches the model-facing tools.
        "source_path": source_path,
        "source_size": source_size,
        "parsed_at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        # duration_ms 与 stage_ms.total 是同一个数（不再各算一遍，避免两个口径
        # 打架）。stage_ms 的分项见 _op_prepare 开头与 _ingest_files 的说明。
        "stage_ms": stage_ms,
        "duration_ms": stage_ms["total"],
        # Media counts ride along so the case page can state plainly whether a
        # package carried any media bytes, instead of leaving 「未随包导出」 to
        # be discovered one bubble at a time.
        "media": media_stats,
        # 文档提取计数（files/records/failed/skipped/warnings）挂同一张 meta：
        # 数据概况页与排查都以这一处为准。导入刚返回时这里 state=queued，
        # 后台跑完后由 _doc_worker 回填成 done/failed/aborted。
        "documents": doc_job,
    })
    # meta 落盘之后才起线程：反过来的话，小文档包可能在 meta 写完之前就跑完并
    # 把 documents 回填成 done，紧接着被 prepare 的这次写入覆盖回 queued。
    _doc_launch(task_id, source_path)
    # 导入完就自动转写语音：研判链只吃文本，语音不转等于看不见。异步起，
    # 不影响这次导入返回；跑多久由模型速度决定，界面在聊天窗口看进度。
    # BCP_ASR_AUTO=0 可关（不想在导入后占用 CPU 的部署）。
    if os.getenv("BCP_ASR_AUTO", "1") != "0":
        try:
            _media_transcribe(task_id, "start", 0)
        except Exception as exc:  # noqa: BLE001 - 转写失败不能影响导入
            logger.warning("auto asr start failed for %s: %s", task_id, exc)
    # 图片描述**默认不自动开**（BCP_VISION_AUTO=1 可开）。原因与语音不同：
    # 语音转写是本地 CPU、一分钟能跑完上千条；而画面描述要走内网视觉服务，
    # 一个包上万张图要占满算力近一小时，别人还要用同一个模型。所以它是
    # 显式动作——界面上有「开始识别」，跑起来之后可暂停可续跑。
    if os.getenv("BCP_VISION_AUTO", "0") == "1":
        try:
            _desc_ctl(task_id, "start", "image", 0)
        except Exception as exc:  # noqa: BLE001
            logger.warning("auto vision start failed for %s: %s", task_id, exc)
    # 重分析预热（termMine/networkMining 落盘缓存）：导入后台线程先算好，用户
    # 第一次点工具就是秒回。BCP_WARMUP_AUTO=0 可关。
    if os.getenv("BCP_WARMUP_AUTO", "1") != "0":
        try:
            _warmup_heavy_ops(task_id)
        except Exception as exc:  # noqa: BLE001
            logger.warning("warmup launch failed for %s: %s", task_id, exc)
    modules = await asyncio.to_thread(_list_modules, task_id)
    return {
        "task_id": task_id,
        "archive_name": archive_name,
        "file_count": len(file_paths),
        "total_rows": int(total_rows),
        "modules": modules,
        # 文档提取此刻通常还在后台跑（state=queued/running）。显式告诉宿主
        # 这件事，免得它把「模块树里暂时没有 990001」当成解析失败。
        "documents": _doc_snapshot(task_id),
    }


# --------------------------------------------------------------------------
# Reference knowledge base: slang, law, case experience, platform notes
# --------------------------------------------------------------------------

_KB_MAX_HITS = 50
_KB_SNIPPET_CHARS = 240
# Knowledge files are classified by name: a scope owns every file whose name
# contains one of its markers. Files matching nothing count as case experience.
_KB_SCOPE_MARKERS = {
    "law": ("法", "条例", "司法解释"),
    "case": ("案例", "研判", "经验"),
    "platform": ("平台",),
}


def _kb_scope_of_source(source: str) -> str:
    """Classify one knowledge file by its name."""
    for scope, markers in _KB_SCOPE_MARKERS.items():
        if any(marker in source for marker in markers):
            return scope
    return "case"


def _kb_slang_hits(query: str, limit: int) -> list:
    """Match the slang dictionaries (structured JSON plus *.txt) by word or meaning."""
    # 黑话词典能力已从 autonomous_agent.py 迁至独立模块（跑批链路退役前置迁移）。
    from engine.slang import load_slang_dicts, slang_meaning
    words = load_slang_dicts() or {}
    needle = query.strip().lower()
    hits = []
    for category, entries in words.items():
        for word in entries:
            title = str(word)
            meaning = slang_meaning(title)
            category_text = str(category)
            haystack = f"{title.lower()} {meaning.lower()} {category_text.lower()}"
            if needle not in haystack:
                continue
            score = 1.0 if needle == title.lower() else (0.8 if needle in title.lower() else 0.6)
            hits.append({
                "id": f"slang:{category_text}:{title}",
                "scope": "slang",
                "title": title,
                "snippet": meaning or f"{category_text}类黑话",
                "source": f"slang_dicts/{category_text}",
                "score": score,
            })
    hits.sort(key=lambda hit: (-hit["score"], len(hit["title"])))
    return hits[:limit]


def _kb_knowledge_hits(query: str, limit: int, scope: str) -> list:
    """Search the report corpus, keeping only chunks that belong to the scope."""
    from engine.knowledge_base import search_knowledge
    wanted = min(max(limit * 5, 20), 200)
    hits = []
    for row in search_knowledge(query, wanted) or []:
        source = str(row.get("source") or "")
        hit_scope = _kb_scope_of_source(source)
        if scope not in ("", "all") and hit_scope != scope:
            continue
        text = str(row.get("text") or "").strip()
        hits.append({
            "id": str(row.get("id") or ""),
            "scope": hit_scope,
            "title": str(row.get("title") or source),
            "snippet": text[:_KB_SNIPPET_CHARS],
            "source": source,
            "score": float(row.get("score") or 0.0),
        })
        if len(hits) >= limit:
            break
    return hits


def _op_kb_search(req: dict) -> dict:
    """Search the reference knowledge base: slang, law, case experience, platforms."""
    query = str(req.get("query") or "").strip()
    scope = str(req.get("scope") or "all").strip().lower()
    if not query:
        raise _Err("invalid_request", "query is required")
    if scope not in ("all", "slang", "law", "case", "platform"):
        raise _Err("invalid_request", "scope must be all, slang, law, case or platform")
    limit = max(1, min(int(req.get("limit") or 10), _KB_MAX_HITS))
    if scope == "slang":
        hits = _kb_slang_hits(query, limit)
    elif scope == "all":
        hits = _kb_slang_hits(query, limit) + _kb_knowledge_hits(query, limit, "all")
        hits.sort(key=lambda hit: hit["score"], reverse=True)
        hits = hits[:limit]
    else:
        hits = _kb_knowledge_hits(query, limit, scope)
    return {"total": len(hits), "hits": hits}


async def _handle(req: dict) -> None:
    """Dispatch one request frame and write exactly one reply frame."""
    if not isinstance(req, dict):
        # 非对象帧（JSON 数组/字符串/标量）也必须回一帧：req.get 在 try 块外，
        # AttributeError 会逃出协程且不写回复，Host 侧只能干等到超时。
        _write({"id": None, "ok": False,
                "error": {"code": "invalid_request",
                          "message": "request frame must be a JSON object"}})
        return
    req_id = req.get("id")
    op = req.get("op")
    try:
        if op == "ping":
            result = {"ok": True, "engine": "bcp-bridge", "engineRoot": str(_ENGINE_ROOT)}
        elif op == "prepareTask":
            result = await _op_prepare(req)
        elif op == "prepareCancel":
            # P0-5b：宿主超时后补发的取消。只置位、不等入库线程收手——
            # 等它会让这次取消自己也卡在同一个 deadline 上。
            result = await asyncio.to_thread(_op_prepare_cancel, req)
        elif op == "docExtract":
            # 文档提取是后台增强通道：status 查询进度，start 重新提取
            # （服务重启把运行中的任务打断后，界面用 start 续跑）。
            result = await asyncio.to_thread(_op_doc_extract, req)
        # 旧跑批 op（startAnalysis/analysisStatus/analysisQueue/cancelAnalysis/
        # analysisReport）已随跑批链路退役删除：研判全部经宿主会话的 bcp_* 工具。
        elif op == "modules":
            result = await asyncio.to_thread(_list_modules, req.get("taskId"))
        elif op == "listTasks":
            result = await asyncio.to_thread(_list_tasks)
        elif op == "deleteTask":
            result = await asyncio.to_thread(_op_delete_task, req)
        elif op == "chatPlatforms":
            result = await asyncio.to_thread(_chat_platforms, req.get("taskId"))
        elif op == "chatIndex":
            result = await asyncio.to_thread(_op_chat_index, req)
        elif op == "chatAccounts":
            result = await asyncio.to_thread(
                _chat_accounts, req.get("taskId"), req.get("app_code") or "")
        elif op == "chatConversations":
            result = await asyncio.to_thread(
                _chat_conversations, req.get("taskId"), req.get("app_code") or "",
                req.get("owner_account") or "", req.get("kind") or "")
        elif op == "chatTimeline":
            result = await asyncio.to_thread(
                _chat_timeline, req.get("taskId"), req)
        elif op == "chatLocate":
            result = await asyncio.to_thread(
                _chat_locate, req.get("taskId"), req.get("record_id") or "")
        elif op == "chatSummary":
            result = await _op_chat_summary(
                req.get("taskId"), req.get("appCode") or "",
                req.get("moduleCode") or "", req.get("peer") or "",
                req.get("owner") or "", bool(req.get("refresh")))
        elif op == "mediaMaterialize":
            result = await asyncio.to_thread(
                _media_materialize, req.get("taskId"), req.get("rel") or "")
        elif op == "mediaCoverage":
            result = await asyncio.to_thread(_media_coverage, req.get("taskId"))
        elif op == "mediaTranscribe":
            # 转写要等的是语音链的预热（ASR 冷启动实测能到几十秒），不是视觉链。
            # A1 豁免：action=status 只是查进度快照，不碰 ASR 模型——预热窗口内
            # 打开聊天检材时页面必发这条（refreshAsr），不该被闸门挂住 10-120s；
            # start 动作保留闸门（真跑转写必须等模型就绪）。
            if str(req.get("action") or "status") != "status" and not _ASR_WARM_DONE.is_set():
                await asyncio.to_thread(_ASR_WARM_DONE.wait, _WARM_WAIT_S)
            result = await asyncio.to_thread(
                _media_transcribe, req.get("taskId"), str(req.get("action") or "status"),
                int(req.get("limit") or 0))
        elif op == "mediaDescribe":
            # 只有单条（气泡按钮）需要等预热：批量是后台任务，立即返回快照，
            # 预热由工作线程自己等，别把一次「开始识别」的点击挂在这里 120 秒。
            # A1 同豁免：无 path 的调用是状态快照，等预热没有意义。
            if req.get("path") and _WARM_STARTED.is_set() and not _WARM_DONE.is_set():
                await asyncio.to_thread(_WARM_DONE.wait, _WARM_WAIT_S)
            result = await asyncio.to_thread(
                _media_describe, req.get("taskId"), str(req.get("path") or ""),
                int(req.get("limit") or 0), str(req.get("kinds") or ""))
        elif op == "mediaDescribeCtl":
            result = await asyncio.to_thread(
                _desc_ctl, req.get("taskId"), str(req.get("action") or "status"),
                str(req.get("kinds") or "image"), int(req.get("limit") or 0))
        elif op == "mediaDescribeState":
            result = await asyncio.to_thread(_media_describe_state, req.get("taskId"))
        elif op == "mediaLook":
            result = await asyncio.to_thread(
                _op_media_look, req.get("taskId"),
                str(req.get("recordId") or ""), str(req.get("path") or ""))
        elif op == "visionEnv":
            # 模型管理页保存视觉模型后热推过来：bridge 进程的 BCP_VISION_* 是
            # spawn 时定死的，不收这条的话换模型要等引擎下次重启。只接受
            # BCP_VISION_ 前缀，别让这里变成任意环境变量写入口。
            for key, value in (req.get("env") or {}).items():
                key = str(key)
                if key.startswith("BCP_VISION_"):
                    os.environ[key] = str(value)
            result = {"ok": True}
        elif op == "search":
            request = req.get("request") or {}
            result = await asyncio.to_thread(
                _search, request.get("taskId"), request.get("query") or "",
                request.get("module_code"), int(request.get("limit") or 50))
        elif op == "browse":
            result = await asyncio.to_thread(
                _browse, req.get("taskId"), req.get("module_code"),
                req.get("cursor"), req.get("limit"), req.get("offset"), req.get("query") or "",
                req.get("orphan") or "")
        elif op == "locate":
            result = await asyncio.to_thread(
                _locate_record, req.get("taskId"), req.get("record_id") or "")
        elif op == "recordSummaries":
            result = await asyncio.to_thread(
                _record_summaries, req.get("taskId"), req.get("record_ids") or [])
        elif op == "queryRecords":
            result = await asyncio.to_thread(_query_records, req)
        elif op == "mediaSearch":
            # E1：媒体正文（语音转写/图片描述/视频摘要）的检索通路。
            # records.col_values 里媒体消息只有包内路径，bcp_query 的 keyword
            # 永远扫不到正文，所以模型必须走这条 op。
            result = await asyncio.to_thread(_op_media_search, req)
        elif op == "recordStats":
            result = await asyncio.to_thread(_record_stats, req)
        elif op == "pivot":
            result = await asyncio.to_thread(_op_pivot, req)
        elif op == "anomalyDetect":
            result = await asyncio.to_thread(_op_anomaly_detect, req)
        elif op == "timeSeries":
            result = await asyncio.to_thread(_op_time_series, req)
        elif op == "readDocument":
            result = await asyncio.to_thread(_op_read_document, req)
        elif op == "timeline":
            result = await asyncio.to_thread(_op_timeline, req)
        elif op == "runCode":
            # 代码执行天然是 CPU 密集且可能跑满墙钟：给独立的长超时，
            # 不挤占读请求的 30 秒回信预算。
            result = await asyncio.to_thread(
                _op_run_code, req)
        elif op == "corroborate":
            result = await asyncio.to_thread(_op_corroborate, req)
        elif op == "graph":
            result = await asyncio.to_thread(_op_graph, req)
        elif op == "cluesByIds":
            result = await asyncio.to_thread(_op_clues_by_ids, req)
        elif op == "composeReport":
            result = await asyncio.to_thread(_op_compose_report, req)
        elif op == "queryClues":
            result = await asyncio.to_thread(_op_query_clues, req)
        elif op == "priorWork":
            result = await asyncio.to_thread(_op_prior_work, req)
        elif op == "saveClue":
            result = await asyncio.to_thread(_op_save_clue, req)
        elif op == "updateClue":
            result = await asyncio.to_thread(_op_update_clue, req)
        elif op == "retireClue":
            result = await asyncio.to_thread(_op_retire_clue, req)
        elif op == "updateClueStatus":
            result = await asyncio.to_thread(_op_update_clue_status, req)
        elif op == "buildChain":
            result = await asyncio.to_thread(_op_build_chain, req)
        elif op == "queryChains":
            result = await asyncio.to_thread(_op_query_chains, req)
        elif op == "moneyFlow":
            result = await asyncio.to_thread(_op_money_flow, req)
        elif op == "termMine":
            # 全量 n-gram 扫描在 58 万行检材上实测 ~130s（纯算力，超出宿主
            # 30s 应答期限）。按参数+库版本签名缓存：同一检材重复调用（模型
            # 换 top/min_docs 重试是常态）第一次慢、之后秒回。
            _tm_task = str(req.get("taskId") or "")
            _tm_key = ("termMine:" + _tm_task + ":" +
                       json.dumps([req.get(k) for k in
                                   ("min_len", "max_len", "top", "min_docs", "module_code")],
                                  sort_keys=True))
            result = await asyncio.to_thread(
                lambda: _cached_heavy([_tm_task], _tm_key, lambda: _op_term_mine(req)))
        elif op == "anomalyScan":
            result = await asyncio.to_thread(_op_anomaly_scan, req)
        elif op == "groupSenders":
            result = await asyncio.to_thread(_op_group_senders, req)
        elif op == "entityLink":
            result = await asyncio.to_thread(_op_entity_link, req)
        elif op == "eventWindow":
            result = await asyncio.to_thread(_op_event_window, req)
        elif op == "networkMining":
            # 两遍全量扫描在 42 万行上实测 ~12s，首调压 30s 期限的线；防御性
            # 缓存：同检材重复调用第二次秒回（handler 只读 taskId，无需参数签名）。
            _nm_task = str(req.get("taskId") or "")
            result = await asyncio.to_thread(
                lambda: _cached_heavy([_nm_task], "networkMining:" + _nm_task,
                                      lambda: _op_network_mining(req)))
        elif op == "exportReport":
            result = await asyncio.to_thread(_op_export_report, req)
        elif op == "reportPath":
            result = await asyncio.to_thread(_op_report_path, req)
        elif op == "kbSearch":
            result = await asyncio.to_thread(_op_kb_search, req)
        # 旧 RAG 三件套（ask/extractClues/saveAnswerClues）已下线：研判问答与
        # 线索落库都由宿主原生 Agent 经 bcp_* 工具完成，宿主侧无对应路由。
        else:
            raise _Err("invalid_request", f"unknown op: {op}")
        _write({"id": req_id, "ok": True, "result": result})
    except _Err as exc:
        _write({"id": req_id, "ok": False, "error": {"code": exc.code, "message": exc.message}})
    except BaseException as exc:
        # A deployment shell may replace `shutil.rmtree`/`os.unlink` with a
        # bulk-delete guard that raises SystemExit instead of an OSError. That
        # is not an Exception, so it escaped this handler, tore through
        # `asyncio.run` and killed the whole engine: every later request then
        # waited out its deadline while the page still looked alive. One failing
        # operation must never take the bridge down — report it and keep serving.
        if isinstance(exc, KeyboardInterrupt):
            raise
        logger.exception("operation %s failed", op)
        _write({"id": req_id, "ok": False,
                "error": {"code": "internal_error",
                          "message": f"{type(exc).__name__}: {exc}" if str(exc) else type(exc).__name__}})


# ============================================================
# Entry point
# ============================================================
async def _main() -> None:
    """Read request frames from stdin until EOF, dispatching each without blocking."""
    # Warm the task list in the background: the first page that lists cases or
    # opens the analysis panel otherwise pays the full per-task COUNT(*) pass
    # (~2 s on this workspace) while the user watches a spinner.
    threading.Thread(target=_safe_warm_tasks, daemon=True).start()
    # 只有一条预热链，且必须串行：两个线程同时 import 原生库会互相拖死（实测
    # PyAV 单独 0.17s，与 ASR 并行时变成 44s——LoadLibrary 期间不释放 GIL）。
    # 视觉排在前面，它 set 自己的信号后图片识别立刻可用，ASR 再慢慢加载。
    threading.Thread(target=_safe_warm_media, daemon=True).start()
    # 驻留库预热（读路径三件套）：延迟 2 秒再按 mtime 预建最常访问 task db 的
    # 驻留 RecordStore，让首个进证据中心的请求直接命中驻留库；延后是为了不抢
    # listTasks/文档链/视觉预热的首屏 IO。
    threading.Thread(target=_warm_stores_bg, args=(2.0,), daemon=True).start()

    loop = asyncio.get_running_loop()
    while True:
        line = await loop.run_in_executor(None, sys.stdin.readline)
        if not line:
            break
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception:
            logger.warning("dropped a non-JSON input line")
            continue
        _spawn(_handle(req))


def main() -> None:
    """Process entry point."""
    logger.info("bcp bridge starting; engine root=%s", _ENGINE_ROOT)
    try:
        asyncio.run(_main())
    except KeyboardInterrupt:
        pass
    logger.info("bcp bridge stopped")


if __name__ == "__main__":
    main()
