# -*- coding: utf-8 -*-
"""媒体附件（图片/语音/视频）索引与按需落盘。

背景：GAB 包里媒体消息的正文（020500.H040001）就是包内相对路径，例如
``Att\\sdcard\\tencent\\MobileQQ\\ptt\\xxx.amr``；090200（媒体附件索引）另给
一份「关联记录ID → 媒体类型/路径/显示名」的旁证。原先入库只保留类型码，
路径当正文显示，媒体文件本身从不落地，因此聊天窗口只能画出「图片/语音/视频」
标记块，看不到内容。

本模块解决三件事：
1. 从已入库记录里收集「被引用的媒体」清单（090200 + 聊天模块的媒体消息）；
2. 在原始压缩包里按归一化路径定位成员（只读中央目录，不解压）；
3. 把被引用的成员落地到 ``<UPLOAD_DIR>/task_<id>/media/``，并把
   「归一化引用键 → 本地相对路径」写入 task 库 ``media_files``。

落盘分两档（``lazy`` 列区分）：

· 图片/语音：导入时就落地。它们单条几十 KB，全包也就 2GB 上下，而且聊天
  窗口一打开就要显示缩略图和波形时长，等不起。
· 视频：只登记不落地（``lazy=1``），第一次点播放时才从包里解出这一个文件
  （``materialize``）。真包里视频占了媒体的八成（实测 17.5GB 包：视频
  14.9GB / 其它 2GB），而调查员真正完整播放的只有少数几条。

刻意不做「整个 Att 目录全解压」：真包 Att 常是几 GB 的全盘媒体，而调查员
真正要看的只有对话里出现过的那些。按需落盘把磁盘占用压到引用规模。

失败一律降级：找不到成员/解压异常都只记 warning，不抛异常——媒体是增强
能力，绝不能因为它导致导入失败。
"""

from __future__ import annotations

import collections
import hashlib
import json
import logging
import os
import re
import shutil
import tarfile
import threading
import zipfile
from pathlib import Path

from config import UPLOAD_DIR

logger = logging.getLogger(__name__)

# J050021 媒体类型码（与前端 MEDIA_NAME / 引擎字典同口径）
KIND_BY_CODE = {"02": "image", "03": "voice", "04": "video"}
KIND_LABEL = {"image": "图片", "voice": "语音", "video": "视频"}

# 落盘上限：单文件与总量，只约束「导入时落地」的那一类（图片/语音）。
# 视频走懒加载，不占这里的额度——它的成本摊到点播那一刻，且只解当前这一个。
# 默认 0 = 不设限：图片/语音全包实测只有 2GB 量级，卡预算只会制造「有引用
# 没文件」的缺口。确需限制（磁盘极紧）时再用环境变量收紧。
MAX_FILE_BYTES = int(os.getenv("BCP_MEDIA_MAX_FILE_MB", "0")) * 1024 * 1024
MAX_TOTAL_BYTES = int(os.getenv("BCP_MEDIA_MAX_TOTAL_MB", "0")) * 1024 * 1024

# 视频走懒加载的判定：类型码 04，或后缀属于视频家族。
LAZY_KINDS = {"video"}

# 原始压缩包路径存在 task 库 kv_meta 里，点播解压时按它去找成员。
_ARCHIVE_META_KEY = "media_archive"

_DRIVE_RE = re.compile(r"^[a-zA-Z]:/")
_CHUNK = 1024 * 1024


def media_root(task_id: str) -> Path:
    """某任务的媒体落盘根目录（与解压临时目录分开，不会被导入收尾清掉）。"""
    return Path(UPLOAD_DIR) / f"task_{task_id}" / "media"


def norm_key(raw: str) -> str:
    """把任意形式的媒体引用归一成可比较的键。

    实测同一个文件在不同包里写法不一：``Att\\sdcard\\x.amr``、
    ``Att/E:/手机采集/…/x.jpg``、``/sdcard/x.jpg``。归一规则只做无歧义变换，
    不做猜测：转正斜杠、去掉前导 ``Att/``、去掉盘符、压缩 ``.`` 与重复斜杠、
    丢弃 ``..`` 段。大小写按原样保留，比较时另取 lower。
    """
    s = str(raw or "").strip().replace("\\", "/")
    if not s:
        return ""
    s = s.strip("\"'")
    while s.startswith("./"):
        s = s[2:]
    s = re.sub(r"/{2,}", "/", s)
    if s.lower().startswith("att/"):
        s = s[4:]
    s = _DRIVE_RE.sub("", s)
    # 逐段收敛：`..` 回退一级，越界（想跳出根）即视为不可解析，返回空串由
    # 调用方跳过。绝不能把 `..` 直接丢掉——那会把 a/../b 错当成 a/b。
    parts: list[str] = []
    for seg in s.split("/"):
        if not seg or seg == ".":
            continue
        if seg == "..":
            if not parts:
                return ""
            parts.pop()
            continue
        parts.append(seg)
    return "/".join(parts)


def display_name(rel: str) -> str:
    """引用路径 → 给人看的文件名（去掉扩展名留给前端补类型标签）。"""
    base = str(rel or "").replace("\\", "/").rstrip("/").split("/")[-1]
    return base


# 扩展名里有一批国产采集端的「私有后缀」：微信导出的图片叫 ``.pic``（内容其实
# 就是 JPEG），缩略图叫 ``.pic_thum`` / ``.video_thum``。按后缀判类型时会漏掉，
# 而它们恰恰是聊天窗口里能直接显示的那批——只做后缀归类，不改写内容。
_EXT_KIND = {
    "image": {"jpg", "jpeg", "png", "gif", "webp", "bmp", "heic", "heif",
              "pic", "pic_thum", "video_thum"},
    "voice": {"amr", "silk", "slk", "aud", "mp3", "m4a", "aac", "wav", "ogg", "opus"},
    "video": {"mp4", "mov", "3gp", "avi", "mkv", "webm", "m4v"},
}

# 远程 URL 不是包内成员，落不了盘也取不到内容；混进引用表只会制造「缺失」
# 噪声，还让前端误以为有文件可看。统一在这里判掉。
_REMOTE_RE = re.compile(r"^[a-zA-Z][a-zA-Z0-9+.-]*://")


def is_remote(raw: str) -> bool:
    """引用是否是远程 URL（CDN 下载地址），不是包内相对路径。"""
    s = str(raw or "").strip()
    if not s:
        return False
    # `//host/...`（省写 scheme 的协议相对 URL，实测抖音头像引用如此）同样
    # 不是包内成员，混进引用表只会制造「缺失」噪声。
    return bool(_REMOTE_RE.match(s)) or s.startswith("//")


def kind_by_ext(ext: str) -> str:
    """扩展名 → 媒体大类（类型码缺失时兜底，如 090200 派生消息）。"""
    low = str(ext or "").lower().lstrip(".")
    for kind, exts in _EXT_KIND.items():
        if low in exts:
            return kind
    return "file"


def _safe_local(rel: str) -> str:
    """归一化路径 → 本地可用的相对路径。

    Windows 不允许冒号，而实测引用里带 ``E:/手机采集/...`` 这类采集端原始
    盘符；逐段把非法字符替换成下划线，保持目录层级可读。
    """
    segs = []
    for seg in str(rel or "").split("/"):
        if not seg:
            continue
        seg = seg.strip().rstrip(".")
        seg = re.sub(r'[<>:"|?*\x00-\x1f]', "_", seg)
        if seg and seg not in (".", ".."):
            segs.append(seg)
    return "/".join(segs)


# ── 压缩包成员索引 ───────────────────────────────────────────────────────────

def _fix_zip_name(info: zipfile.ZipInfo) -> str:
    """还原 zip 成员名编码。

    国产取证工具打的包多为 GBK 文件名且不置 UTF-8 标志位（0x800），zipfile
    按 cp437 解码会得到乱码，导致路径匹配不上。这里按标志位判断后回译。
    """
    name = info.filename
    if info.flag_bits & 0x800:
        return name
    try:
        return name.encode("cp437").decode("gbk")
    except (UnicodeEncodeError, UnicodeDecodeError):
        return name


def _looks_like_media_member(name: str) -> bool:
    """成员是否可能承载媒体：媒体目录下，或已知媒体后缀。

    只用于把成员索引进内存表（十几万条也只是几 MB），不代表会解压——真正
    解压的只有被消息引用的那些。目录判据覆盖两代包布局：老包的 ``Att/`` 与
    新包的 ``res/``（国产采集端把导出的媒体统一堆在这两个目录里）。
    """
    low = name.replace("\\", "/").lower()
    if "/att/" in "/" + low or low.startswith("att/"):
        return True
    if "/res/" in "/" + low or low.startswith("res/"):
        return True
    return low.rsplit(".", 1)[-1] in {
        "jpg", "jpeg", "png", "gif", "webp", "bmp", "heic", "heif",
        "pic", "pic_thum", "video_thum",
        "amr", "silk", "slk", "aud", "mp3", "m4a", "aac", "wav", "ogg", "opus",
        "mp4", "mov", "3gp", "avi", "mkv", "webm", "m4v",
    }


def archive_members(archive_path: str) -> dict[str, tuple[str, int]]:
    """读取压缩包目录，返回 {归一化键lower: (成员原名, 未压缩字节数)}。

    只读中央目录，不解压。不支持的格式返回空表（调用方降级为「无媒体」）。
    """
    path = str(archive_path or "")
    low = path.lower()
    out: dict[str, tuple[str, int]] = {}
    try:
        if low.endswith(".zip"):
            with zipfile.ZipFile(path, "r") as zf:
                for info in zf.infolist():
                    if info.is_dir():
                        continue
                    name = _fix_zip_name(info)
                    key = norm_key(name)
                    if not key or not _looks_like_media_member(name):
                        continue
                    out.setdefault(key.lower(), (name, int(info.file_size or 0)))
        elif any(low.endswith(ext) for ext in (".tar", ".tar.gz", ".tgz", ".tar.bz2")):
            with tarfile.open(path, "r:*") as tf:
                for member in tf.getmembers():
                    if not member.isfile():
                        continue
                    key = norm_key(member.name)
                    if not key or not _looks_like_media_member(member.name):
                        continue
                    out.setdefault(key.lower(), (member.name, int(member.size or 0)))
        else:
            # 7z/rar 无稳定的随机访问接口，全量解压代价过大；此时媒体保持
            # 「索引有、文件无」的降级态，前端仍显示类型块。
            logger.info("媒体落盘暂不支持该压缩格式，按无文件处理: %s", os.path.basename(path))
    except Exception as exc:  # noqa: BLE001
        logger.warning("读取压缩包成员失败（媒体将不可见）: %s: %s", path, exc)
        return {}
    return out


# ── 入库：建索引表 ───────────────────────────────────────────────────────────

_MEDIA_DDL = """
CREATE TABLE IF NOT EXISTS media_refs (
    record_id TEXT,    -- GAB H010042 关联的记录ID（对应聊天消息的 H040006）
    ord       INTEGER, -- J030011 顺序
    kind      TEXT,    -- 02 图片 / 03 语音 / 04 视频
    rel_key   TEXT,    -- 归一化媒体引用键
    name      TEXT     -- H010019 显示名
);
CREATE TABLE IF NOT EXISTS media_files (
    rel_key TEXT PRIMARY KEY,  -- 归一化引用键（小写比较）
    local   TEXT,              -- 相对 media_root 的落盘路径
    size    INTEGER,
    ext     TEXT,
    name    TEXT,
    lazy    INTEGER DEFAULT 0, -- 1 = 未落地，等点播时从包里解（视频）
    hash    TEXT               -- 原始字节 sha256：同图多次转发只描述一次
);
"""


def ensure_schema(conn) -> None:
    """在 task 库补建媒体表（旧库打开时也会补，不影响既有数据）。"""
    try:
        conn.executescript(_MEDIA_DDL)
        conn.execute("CREATE INDEX IF NOT EXISTS ix_media_refs_rid ON media_refs(record_id)")
        # lower(rel_key) 表达式索引：_availability 的三表连接按 lower(rel_key)
        # 等值连接，没有它 SQLite 只能对 refs×files×texts 做全表嵌套循环——
        # 6.5 万引用 × 5.7 万文件 × 3.2 万文本在 1.17GB 检材上实测 12 分钟起步，
        # priorWork/mediaCoverage 直接烧满宿主 30 秒应答期限（桥还会被这几条
        # 线程占满 CPU 拖累其它操作）。建索引实测 0.1 秒，查询从分钟级到 0.15 秒。
        conn.execute("CREATE INDEX IF NOT EXISTS ix_media_refs_lkey ON media_refs(lower(rel_key))")
        conn.execute("CREATE INDEX IF NOT EXISTS ix_media_files_lkey ON media_files(lower(rel_key))")
        conn.execute("CREATE INDEX IF NOT EXISTS ix_media_texts_lkey ON media_texts(lower(rel_key))")
    except Exception as exc:  # noqa: BLE001
        logger.warning("媒体表建表失败（媒体能力不可用）: %s", exc)
        return
    # 旧库补列：lazy（历史行按「已落地」理解，与加列前语义一致，不需回填）、
    # hash（描述批次时按需补算，见 media_vision 的去重逻辑，不必在导入时全算）。
    try:
        cols = {str(r[1]) for r in conn.execute("PRAGMA table_info(media_files)")}
        if cols and "lazy" not in cols:
            conn.execute("ALTER TABLE media_files ADD COLUMN lazy INTEGER DEFAULT 0")
            conn.commit()
        if cols and "hash" not in cols:
            conn.execute("ALTER TABLE media_files ADD COLUMN hash TEXT")
            conn.commit()
    except Exception as exc:  # noqa: BLE001
        logger.debug("media_files 补列跳过: %s", exc)


def collect_refs(conn) -> list[dict]:
    """从已入库记录收集媒体引用。

    两条来源互补：
    · 090200：官方媒体附件索引，能覆盖正文为空的媒体消息（实测存在
      H040001 为空但 090200 有路径的情况）；
    · 聊天模块的媒体消息：正文即包内路径，覆盖面更广（020500/020600/020700…）。

    实测差异（三个真包对比）：有的厂商把路径写进聊天正文（res//Att 目录，
    或微信导出包的 WeChat/Message 目录），有的只在 090200 里给路径、正文留
    CDN URL。所以这里不预设「哪个模块的哪一列」，而是先按 SQL 粗筛出「提到
    res/、Att，或含已知媒体扩展名的记录」，再逐列找第一个像包内路径的值
    （远程 URL 由 is_remote 判掉）；记录ID 也按 H040006 / H100001 / H010042
    顺序兜底，覆盖私聊、群聊、动态、附件索引四种写法。

    粗筛 LIKE 必须带后通配（``%.jpg%``）：col_values 是 JSON 文本，路径值
    后面永远跟着引号或逗号，尾锚 ``%.jpg`` 一个都匹配不上（实测踩坑）。
    """
    refs: list[dict] = []
    seen: set[tuple[str, str]] = set()
    try:
        # 高频媒体扩展名足够覆盖全部实测包型（其余罕见后缀由成员白名单在
        # 候选判定时兜住）；八个子串 OR 的全表扫描在十万行库上是毫秒级。
        like_conds = " OR ".join(
            [f"col_values LIKE '%.{e}%'" for e in
             ("jpg", "jpeg", "png", "gif", "wav", "mp4", "amr", "mp3")])
        rows = conn.execute(
            "SELECT module_code, col_values FROM records "
            "WHERE col_values LIKE '%res/%' OR col_values LIKE '%Att%' OR "
            + like_conds).fetchall()
    except Exception as exc:  # noqa: BLE001
        logger.warning("媒体引用扫描失败（媒体能力降级）: %s", exc)
        return refs
    for module_code, cj in rows:
        try:
            cv = json.loads(cj) if cj else {}
        except Exception:  # noqa: BLE001
            continue
        key = ""
        for col in _PATH_COLS:
            raw = str(cv.get(col) or "").strip()
            if not raw or is_remote(raw):
                continue
            cand = norm_key(raw)
            if cand and "/" in cand and _looks_like_media_member(cand):
                key = cand
                break
        if not key:
            continue
        rid = ""
        for col in _RECORD_ID_COLS:
            rid = str(cv.get(col) or "").strip()
            if rid:
                break
        kind = str(cv.get("J050021") or "").strip()
        if kind not in KIND_BY_CODE:
            kind = {"image": "02", "voice": "03", "video": "04"}.get(
                kind_by_ext(key.rsplit(".", 1)[-1]), "")
        name = str(cv.get("H010019") or "").strip() or display_name(key)
        sig = (rid, key.lower())
        if sig in seen:
            continue
        seen.add(sig)
        refs.append({"record_id": rid, "ord": _as_int(cv.get("J030011")),
                     "kind": kind, "rel_key": key, "name": name})
    return refs


# 内容列候选：私聊/群聊正文、动态正文、附件索引内容、文件清单原始路径、视频记录
_PATH_COLS = ("H040001", "H100006", "C140006", "B080001")
# 记录ID候选：私聊/群聊 H040006、动态 H100001、附件索引 H010042
_RECORD_ID_COLS = ("H040006", "H100001", "H010042")


def _as_int(value) -> int:
    try:
        return int(str(value).strip())
    except (TypeError, ValueError):
        return 0


def _remember_archive(conn, archive_path: str) -> None:
    """把原始压缩包路径记进 task 库：点播解压时要靠它回包里找成员。"""
    if not archive_path:
        return
    try:
        conn.execute("CREATE TABLE IF NOT EXISTS kv_meta (key TEXT PRIMARY KEY, value TEXT)")
        conn.execute("INSERT OR REPLACE INTO kv_meta(key, value) VALUES (?,?)",
                     (_ARCHIVE_META_KEY, str(archive_path)))
        conn.commit()
    except Exception as exc:  # noqa: BLE001
        logger.debug("记录压缩包路径失败（懒加载将不可用）: %s", exc)


def _archive_of(conn) -> str:
    try:
        row = conn.execute("SELECT value FROM kv_meta WHERE key=?", (_ARCHIVE_META_KEY,)).fetchone()
        return str(row[0]) if row and row[0] else ""
    except Exception:  # noqa: BLE001
        return ""


def index_and_materialize(conn, task_id: str, archive_path: str) -> dict:
    """建媒体索引并落地图片/语音；视频只登记，等点播时再解。永不抛异常。"""
    stats = {"refs": 0, "files": 0, "bytes": 0, "missing": 0, "skipped": 0, "lazy": 0}
    ensure_schema(conn)
    _remember_archive(conn, archive_path)
    try:
        refs = collect_refs(conn)
    except Exception as exc:  # noqa: BLE001
        logger.warning("收集媒体引用失败: %s", exc)
        return stats
    stats["refs"] = len(refs)
    if not refs:
        conn.commit()
        return stats

    try:
        conn.executemany(
            "INSERT INTO media_refs(record_id, ord, kind, rel_key, name) VALUES (?,?,?,?,?)",
            [(r["record_id"], r["ord"], r["kind"], r["rel_key"], r["name"]) for r in refs])
        conn.commit()
    except Exception as exc:  # noqa: BLE001
        logger.warning("媒体引用入库失败: %s", exc)

    members = archive_members(archive_path)
    if not members:
        return stats

    # 同名兜底：引用路径与成员路径对不上时（采集端换了目录前缀），用文件名
    # 唯一匹配。只在唯一命中时采用，多个同名一律放弃——宁可看不到，不可张冠李戴。
    by_name: dict[str, list[str]] = {}
    for key in members:
        by_name.setdefault(key.rsplit("/", 1)[-1], []).append(key)

    root = media_root(task_id)
    written: list[tuple] = []
    # 同一文件常被两条来源同时引用（090200 旁证 + 聊天正文），按归一化键去重，
    # 否则同一份字节会被重复拷写、重复计数。
    done_keys: set[str] = set()
    budget = MAX_TOTAL_BYTES
    # 预算内先保带记录的图片/语音、后保其它：一张聊天截图几 KB，按原顺序落盘
    # 时大文件会把后面所有缩略图挤出预算。同一档内先小后大，让有限空间尽量
    # 多覆盖几条消息。（视频不进这个预算——它走懒加载。）
    order = {"02": 0, "03": 0, "04": 1}

    def _tier(ref: dict) -> int:
        """预算分档：能显示的优先。

        `record_id` 非空 = 这条引用挂在某条聊天/动态记录上，聊天窗口点得到；
        为空的多来自文件清单（109999）——目前没有界面消费它，真到了预算紧张
        的时候，先让位给对话里那张图，而不是把 1GB 相册原图塞满后再也放不
        下别的。同类里再按体积从小到大，让有限空间覆盖尽量多的消息。
        """
        has_record = 0 if str(ref.get("record_id") or "").strip() else 2
        return has_record + order.get(str(ref.get("kind") or ""), 1)

    def _size_of(ref: dict) -> int:
        hit = members.get(ref["rel_key"].lower())
        return hit[1] if hit else 0

    refs = sorted(refs, key=lambda r: (_tier(r), _size_of(r)))
    try:
        root.mkdir(parents=True, exist_ok=True)
        if archive_path.lower().endswith(".zip"):
            with zipfile.ZipFile(archive_path, "r") as zf:
                by_member = {info.filename: info for info in zf.infolist()}
                for ref in refs:
                    key = ref["rel_key"]
                    if key.lower() in done_keys:
                        continue
                    hit = members.get(key.lower())
                    if hit is None:
                        candidates = by_name.get(key.rsplit("/", 1)[-1].lower()) or []
                        hit = members.get(candidates[0]) if len(candidates) == 1 else None
                    if hit is None:
                        stats["missing"] += 1
                        continue
                    member, size = hit
                    local = _safe_local(key)
                    if not local:
                        stats["skipped"] += 1
                        continue
                    ext = _ext(local)
                    # 以扩展名判档，扩展名不认时才回落到类型码。不能反过来：
                    # `video_thum`（视频封面，1MB 上下）挂的是 04 类型码，按
                    # 类型码判会把它也推进懒加载，一页聊天就要解压上百个小图。
                    ext_kind = kind_by_ext(ext)
                    lazy = (ext_kind in LAZY_KINDS if ext_kind != "file"
                            else KIND_BY_CODE.get(str(ref.get("kind") or "")) in LAZY_KINDS)
                    if lazy:
                        # 视频：只登记不落地。点播放时由 materialize() 解出这一个
                        # 文件——17GB 的包视频占八成，全解要十几 GB 磁盘和几十秒，
                        # 而真正完整播放的只有少数几条。这里不必取 info，成员索引
                        # 已经证明它在包里。
                        done_keys.add(key.lower())
                        stats["lazy"] += 1
                        written.append((key.lower(), local, size, ext, ref["name"], 1, None))
                        continue
                    info = by_member.get(member)
                    if info is None:
                        info = next((i for i in zf.infolist()
                                     if _fix_zip_name(i) == member), None)
                    if info is None:
                        stats["missing"] += 1
                        continue
                    # 0 表示不设限（默认）；非 0 时按 MB 上限筛，超限记 skipped。
                    if MAX_FILE_BYTES > 0 and size > MAX_FILE_BYTES:
                        stats["skipped"] += 1
                        continue
                    if budget > 0 and size > budget:
                        stats["skipped"] += 1
                        continue
                    dest = root / local
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    # 落盘顺带算 sha256：描述批次按它去重，同一张图群里转发
                    # 十次也只调一次视觉模型。多一遍哈希对 IO 几乎无感。
                    sha = hashlib.sha256()
                    with zf.open(info, "r") as src, open(dest, "wb") as dst:
                        while True:
                            chunk = src.read(_CHUNK)
                            if not chunk:
                                break
                            dst.write(chunk)
                            sha.update(chunk)
                    if budget > 0:
                        budget -= size
                    done_keys.add(key.lower())
                    stats["files"] += 1
                    stats["bytes"] += size
                    written.append((key.lower(), local, size, ext, ref["name"], 0,
                                    sha.hexdigest()))
    except Exception as exc:  # noqa: BLE001
        logger.warning("媒体落盘中断（已落盘部分保留）: %s", exc)

    if written:
        try:
            conn.executemany(
                "INSERT OR REPLACE INTO media_files(rel_key, local, size, ext, name, lazy, hash) "
                "VALUES (?,?,?,?,?,?,?)", written)
            conn.commit()
        except Exception as exc:  # noqa: BLE001
            logger.warning("媒体文件索引入库失败: %s", exc)
    logger.info(
        "媒体索引完成 task=%s refs=%d files=%d lazy=%d bytes=%d missing=%d skipped=%d",
        task_id, stats["refs"], stats["files"], stats["lazy"], stats["bytes"],
        stats["missing"], stats["skipped"])
    return stats


def _ext(local: str) -> str:
    base = local.rsplit("/", 1)[-1]
    return base.rsplit(".", 1)[-1].lower() if "." in base else ""


def set_hash(conn, rel_key: str, sha: str) -> None:
    """描述批次回填 sha256（旧库导入时没算过的在这里补）。"""
    sha = str(sha or "").strip()
    if not sha:
        return
    try:
        conn.execute("UPDATE media_files SET hash = ? WHERE rel_key = ?",
                     (sha, str(rel_key).lower()))
    except Exception as exc:  # noqa: BLE001
        logger.debug("回填 hash 失败 %s: %s", rel_key, exc)


def described_by_hash(conn) -> dict[str, str]:
    """已成功描述过的 ``hash → 描述文本``，供批次内秒判同字节文件。"""
    out: dict[str, str] = {}
    try:
        rows = conn.execute(
            "SELECT g.hash, t.text FROM media_files g "
            "JOIN media_texts t ON t.rel_key = g.rel_key "
            "WHERE g.hash IS NOT NULL AND g.hash != '' "
            "AND t.status = 'ok' AND t.text != ''").fetchall()
        for sha, text in rows:
            out[str(sha)] = str(text or "")
    except Exception as exc:  # noqa: BLE001
        logger.debug("读取已描述 hash 失败: %s", exc)
    return out


# GAB 原生记录号 → 本库记录 的映射（与 storage._GAB_MAP_DDL 同构）。
# media_refs.record_id 存的是源系统 H040006/H100001/H010042，records.id 是
# 入库合成的「文件/分片/序号#哈希」，两者没有列能直接 join。
_GAB_MAP_DDL = """
CREATE TABLE IF NOT EXISTS gab_record_map (
    gab_id      TEXT,
    record_id   TEXT,
    module_code TEXT,
    occur_ts    REAL,
    occur_local TEXT,
    PRIMARY KEY (gab_id, record_id)
);
CREATE INDEX IF NOT EXISTS ix_gab_map_id ON gab_record_map(gab_id);
"""


def ensure_gab_map(conn) -> bool:
    """惰性补建 gab_record_map（storage 服务建过就跳过，实测约 1 秒）。"""
    try:
        n = int(conn.execute("SELECT COUNT(*) FROM records").fetchone()[0])
        have = conn.execute(
            "SELECT name FROM sqlite_master WHERE type='table' "
            "AND name='gab_record_map'").fetchone()
        cached = None
        try:
            kv = conn.execute(
                "SELECT value FROM kv_meta WHERE key='gab_map_n'").fetchone()
            cached = str(kv[0]) if kv else None
        except Exception:  # noqa: BLE001
            pass
        if have and cached == str(n):
            return True
        conn.executescript(_GAB_MAP_DDL)
        conn.execute("CREATE TABLE IF NOT EXISTS kv_meta (key TEXT PRIMARY KEY, value TEXT)")
        for col in ("H040006", "H100001", "H010042"):
            conn.execute(
                "INSERT OR IGNORE INTO gab_record_map"
                "(gab_id, record_id, module_code, occur_ts, occur_local) "
                "SELECT json_extract(col_values, '$." + col + "'), id, module_code, "
                "occur_ts, occur_local FROM records "
                "WHERE json_valid(col_values) "
                "AND json_extract(col_values, '$." + col + "') IS NOT NULL")
        conn.execute(
            "INSERT OR REPLACE INTO kv_meta(key, value) VALUES ('gab_map_n', ?)", (str(n),))
        conn.commit()
        return True
    except Exception as exc:  # noqa: BLE001
        logger.debug("gab_record_map 补建失败（媒体分档降级）: %s", exc)
        return False


def reference_tiers(conn, keywords: tuple[str, ...] = ()) -> tuple[set[str], set[str]]:
    """媒体价值分档的两个键集。

    返回 ``(hot_keys, ref_keys)``：
    · ``ref_keys`` —— 被聊天/动态记录引用的媒体（``media_refs.record_id``
      非空），即聊天窗口里点得到的那批；相册原图（109999）这类只登记
      不被引用的排后面。
    · ``hot_keys`` —— 同一会话里、媒体前后 ±10 分钟内有正文命中可疑
      关键词的，最可能出证据，排最前。

    注意两点：踩词**不能只看媒体消息本身**——媒体消息的正文就是文件路径
    （``res/1/4.pic_xxx``），永远不会踩词，「转过去了，收款码收一下」这种
    话在它前后几分钟的邻居消息里，所以按 (module_code, occur_ts) 找时间
    邻近的踩词记录。另外 media_refs.record_id 是 GAB 原生号，定位消息的
    时间/模块必须经 ``gab_record_map`` 映射，不能直接 join records。
    实现走 Python 端而不是一个大 SQL：踩词点只有一两千条，按模块排序后
    二分查找就够了。
    """
    import bisect

    ref_keys: set[str] = set()
    hot_keys: set[str] = set()
    try:
        rows = conn.execute(
            "SELECT rel_key, record_id FROM media_refs WHERE record_id IS NOT NULL "
            "AND record_id != ''").fetchall()
        ref_keys = {str(k or "").lower() for k, _r in rows if str(k or "").strip()}
        if keywords and ensure_gab_map(conn):
            conds = " OR ".join(["search_text LIKE ?"] * len(keywords))
            hot_pts: dict[str, list[float]] = {}
            for mod, ts in conn.execute(
                f"SELECT module_code, occur_ts FROM records "
                f"WHERE occur_ts IS NOT NULL AND ({conds})",
                [f"%{kw}%" for kw in keywords]):
                hot_pts.setdefault(str(mod or ""), []).append(float(ts))
            for pts in hot_pts.values():
                pts.sort()
            pos_rows = conn.execute(
                "SELECT DISTINCT lower(r.rel_key), g.module_code, g.occur_ts "
                "FROM media_refs r JOIN gab_record_map g ON g.gab_id = r.record_id "
                "WHERE r.record_id != '' AND g.occur_ts IS NOT NULL").fetchall()
            win = 600.0  # ±10 分钟：一条「转账」消息附近的图最值得先看
            for key, mod, ts in pos_rows:
                pts = hot_pts.get(str(mod or ""))
                if not pts:
                    continue
                i = bisect.bisect_left(pts, float(ts) - win)
                if i < len(pts) and pts[i] <= float(ts) + win:
                    hot_keys.add(str(key))
    except Exception as exc:  # noqa: BLE001
        logger.debug("媒体价值分档计算失败（按普通顺序排）: %s", exc)
    return hot_keys, ref_keys


# ── 读取：给聊天窗口补媒体信息 ───────────────────────────────────────────────

def lookup_many(conn, keys: list[str]) -> dict[str, dict]:
    """批量查「引用键 → 落盘媒体」。键统一小写，缺失项不出现在结果里。"""
    want = sorted({k.lower() for k in keys if k})
    if not want:
        return {}
    out: dict[str, dict] = {}
    try:
        for i in range(0, len(want), 400):
            chunk = want[i:i + 400]
            rows = conn.execute(
                "SELECT rel_key, local, size, ext, name, lazy FROM media_files WHERE rel_key IN "
                f"({','.join('?' * len(chunk))})", chunk).fetchall()
            for rel_key, local, size, ext, name, lazy in rows:
                out[str(rel_key).lower()] = {
                    "local": str(local or ""), "size": int(size or 0),
                    "ext": str(ext or ""), "name": str(name or ""),
                    # lazy=1 表示还没落地，前端据此提示「首次播放需解压」。
                    "lazy": int(lazy or 0),
                }
    except Exception as exc:  # noqa: BLE001
        logger.debug("媒体查询失败（按无媒体处理）: %s", exc)
    return out


def refs_by_record(conn, record_ids: list[str]) -> dict[str, list[dict]]:
    """按关联记录ID批量取媒体引用（090200 兜底：正文为空时靠它定位）。"""
    want = sorted({str(r).strip() for r in record_ids if str(r).strip()})
    if not want:
        return {}
    out: dict[str, list[dict]] = {}
    try:
        for i in range(0, len(want), 400):
            chunk = want[i:i + 400]
            rows = conn.execute(
                "SELECT record_id, kind, rel_key, name FROM media_refs WHERE record_id IN "
                f"({','.join('?' * len(chunk))}) ORDER BY ord", chunk).fetchall()
            for rid, kind, rel_key, name in rows:
                out.setdefault(str(rid), []).append(
                    {"kind": str(kind or ""), "rel_key": str(rel_key or ""),
                     "name": str(name or "")})
    except Exception as exc:  # noqa: BLE001
        logger.debug("媒体引用查询失败（按无媒体处理）: %s", exc)
    return out


# ── 媒体正文检索（E1）────────────────────────────────────────────────────────

# 单次返回上限。media_texts 是千级小表，LIKE 全扫毫秒级，不建 FTS。
MEDIA_SEARCH_LIMIT = 20
MEDIA_SEARCH_MAX = 100
MEDIA_SEARCH_KINDS = ("voice", "image", "video")

# 正文截断长度：搜索命中要给模型「原话」，但一条三万字的产品说明会把
# 上下文预算吃光；800 字足够判断这条是否相关，需要全文再按 rel_key 取。
MEDIA_SEARCH_TEXT_CHARS = 800


def kind_of_text(rel_key: str, engine: str = "") -> str:
    """``media_texts`` 一行属于语音/图片/视频。

    **表里没有 ``kind`` 列**（DDL 见 ``media_asr.ensure_schema``：只有 rel_key /
    text / lang / duration / engine / status / detail），所以大类只能推：
    先看引用键的扩展名（.wav/.jpg/.mp4 最可靠），扩展名认不出再看产出引擎
    标识（``sense-voice*`` = 语音，``vision:*`` = 画面）。
    @param rel_key - 归一化媒体引用键。
    @param engine - 产出该正文的引擎标识（可空）。
    @returns ``voice`` / ``image`` / ``video`` / ``file``。
    """
    kind = kind_by_ext(_ext(str(rel_key or "")))
    if kind != "file":
        return kind
    eng = str(engine or "").lower()
    if "voice" in eng:
        return "voice"
    if "vision" in eng:
        return "image"
    return "file"


def search_texts(conn, query: str, kind: str = "", limit: int = MEDIA_SEARCH_LIMIT) -> dict:
    """在已识别的媒体正文里做子串检索（E1：让语音转写/图片描述可被检索）。

    背景：``media_texts`` 里的转写与描述此前只有会话 AI 摘要读得到，
    ``agent_query.run_query`` 只搜 ``records.col_values``——模型用关键词永远
    搜不到语音里说的话、图片里的文字，媒体解析的价值在检索环节整个丢掉。

    **只搜 status='ok' 且有正文的行**：``empty``/``unsupported`` 是「识别过但
    没内容」与「解码不了」，把它们当成素材会让模型把沉默当证据。
    ``error`` 也不算——它还会被重试，正文不可信。

    匹配用 ``LIKE`` 而非 FTS：全表千级行，全扫毫秒级；FTS 反而要维护索引与
    分词（中文子串还得上 trigram），成本远大于收益。``score`` = 关键词出现
    次数（长文本里命中越多越相关），只用于排序，不参与筛选。

    @param conn - task 库连接（调用方负责持锁）。
    @param query - 关键词；空白直接返回空结果。
    @param kind - ``voice``/``image``/``video`` 之一，空 = 不过滤。
    @param limit - 返回条数，默认 20，上限 100。
    @returns ``{"query", "total", "matches": [{rel_key, kind, text, score}], "available"}``；
        ``available=False`` 表示该检材没有 media_texts 表（老包/未识别过媒体）。
    """
    kw = str(query or "").strip()
    want_kind = str(kind or "").strip().lower()
    if want_kind not in MEDIA_SEARCH_KINDS:
        want_kind = ""
    lim = int(limit or MEDIA_SEARCH_LIMIT)
    lim = max(1, min(lim, MEDIA_SEARCH_MAX))
    out = {"query": kw, "total": 0, "matches": [], "available": True}
    if not kw:
        return out
    try:
        rows = conn.execute(
            "SELECT rel_key, text, engine, lang, duration FROM media_texts "
            "WHERE status='ok' AND length(text) > 0 AND lower(text) LIKE lower(?)",
            (f"%{kw}%",)).fetchall()
    except Exception as exc:  # noqa: BLE001 - 旧库没有转写表
        logger.debug("媒体正文检索不可用（无 media_texts）: %s", exc)
        out["available"] = False
        return out
    needle = kw.lower()
    matches: list[dict] = []
    for rel_key, text, engine, lang, duration in rows:
        row_kind = kind_of_text(str(rel_key or ""), str(engine or ""))
        if want_kind and row_kind != want_kind:
            continue
        body = str(text or "")
        if not body.strip():
            continue
        matches.append({
            "rel_key": str(rel_key or ""),
            "kind": row_kind,
            "text": body[:MEDIA_SEARCH_TEXT_CHARS],
            "score": body.lower().count(needle),
            "lang": str(lang or ""),
            "duration": float(duration or 0),
        })
    matches.sort(key=lambda item: (-int(item["score"]), -len(item["text"])))
    out["total"] = len(matches)
    out["matches"] = matches[:lim]
    return out


# ── 懒加载：点播时解压单个媒体 ───────────────────────────────────────────────

# 成员索引缓存：一次点播要遍历中央目录找成员，17.5GB 包的中央目录上万条，
# 每次重读是秒级开销。按 (路径, mtime, 大小) 做键，只留最近两份——同一案件
# 的包不会变，换了包（mtime/大小变）自然失效，不需要额外的失效逻辑。
_MEMBERS_CACHE: "collections.OrderedDict[tuple, dict]" = collections.OrderedDict()
_MEMBERS_GUARD = threading.Lock()
_MATERIALIZE_LOCKS: dict[str, threading.Lock] = {}
_LOCKS_GUARD = threading.Lock()


def _members_cached(archive_path: str) -> dict[str, tuple[str, int]]:
    try:
        st = os.stat(archive_path)
        sig = (str(archive_path), int(st.st_mtime), int(st.st_size))
    except OSError:
        return {}
    with _MEMBERS_GUARD:
        hit = _MEMBERS_CACHE.get(sig)
        if hit is not None:
            _MEMBERS_CACHE.move_to_end(sig)
            return hit
    members = archive_members(archive_path)
    if members:
        with _MEMBERS_GUARD:
            _MEMBERS_CACHE[sig] = members
            while len(_MEMBERS_CACHE) > 2:
                _MEMBERS_CACHE.popitem(last=False)
    return members


def _lock_for(key: str) -> threading.Lock:
    with _LOCKS_GUARD:
        lock = _MATERIALIZE_LOCKS.get(key)
        if lock is None:
            lock = threading.Lock()
            _MATERIALIZE_LOCKS[key] = lock
        return lock


def materialize(conn, task_id: str, local_rel: str) -> str:
    """按需把一个懒加载媒体解压到本地，返回绝对路径；取不到返回空串。

    只在文件确实不在磁盘上时才动手：浏览器对同一个 <video> 会连发多个 Range
    请求，不加锁就会并发解压同一个文件、白写多份。解压先写 ``.part`` 再原子
    改名，中途失败（磁盘满、包被移走）不会留下半截文件被后续请求当成完整
    文件读出去。
    """
    rel = str(local_rel or "").strip().replace("\\", "/").lstrip("/")
    segs = rel.split("/")
    if not rel or ".." in segs:
        return ""
    root = media_root(task_id)
    dest = root / rel
    try:
        row = conn.execute(
            "SELECT rel_key, local, size, lazy FROM media_files WHERE local = ?",
            (rel,)).fetchone()
    except Exception as exc:  # noqa: BLE001
        logger.debug("懒加载查询失败: %s", exc)
        return ""
    if row is None:
        return ""
    rel_key = str(row[0] or "")
    if dest.is_file() and dest.stat().st_size > 0:
        return str(dest)

    archive = _archive_of(conn)
    if not archive or not os.path.isfile(archive):
        logger.warning("懒加载缺少原始包（%s），无法解出 %s", archive, rel)
        return ""

    tmp = dest.with_name(dest.name + ".part")
    with _lock_for(f"{task_id}/{rel}"):
        # 等锁期间别的请求可能已经解好了，双检一次省掉重复解压。
        if dest.is_file() and dest.stat().st_size > 0:
            return str(dest)
        members = _members_cached(archive)
        hit = members.get(rel_key.lower())
        if hit is None:
            # 与导入期同口径的同名兜底：只在唯一命中时采用。
            base = rel_key.rsplit("/", 1)[-1].lower()
            same = [k for k in members if k.rsplit("/", 1)[-1] == base]
            hit = members[same[0]] if len(same) == 1 else None
        if hit is None:
            logger.warning("懒加载在包内找不到成员: %s", rel_key)
            return ""
        member, size = hit
        try:
            with zipfile.ZipFile(archive, "r") as zf:
                try:
                    info = zf.getinfo(member)
                except KeyError:
                    info = next((i for i in zf.infolist()
                                 if _fix_zip_name(i) == member), None)
                if info is None:
                    return ""
                dest.parent.mkdir(parents=True, exist_ok=True)
                with zf.open(info, "r") as src, open(tmp, "wb") as dst:
                    shutil.copyfileobj(src, dst, _CHUNK)
            os.replace(tmp, dest)
        except Exception as exc:  # noqa: BLE001
            logger.warning("懒加载解压失败 %s: %s", rel, exc)
            try:
                tmp.unlink()
            except Exception:  # noqa: BLE001
                pass
            return ""
    try:
        conn.execute("UPDATE media_files SET lazy = 0 WHERE local = ?", (rel,))
        conn.commit()
    except Exception:  # noqa: BLE001
        pass
    logger.info("懒加载解出媒体 %s (%.1f MB)", rel, size / 1048576)
    return str(dest)


def purge(task_id: str) -> None:
    """删除任务时清理媒体落盘目录（幂等）。"""
    try:
        shutil.rmtree(media_root(task_id), ignore_errors=True)
    except Exception:  # noqa: BLE001
        pass
