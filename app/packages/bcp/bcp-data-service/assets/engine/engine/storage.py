"""
入库层 - 将全量解析结果持久化到 SQLite。

原则：一个任务一个 .db 文件（task_{task_id}.db），多任务/多用户天然隔离，
无跨库锁竞争。供"工具调用环"按需拉原始记录、以及"点击线索跳转原文"使用。

表结构：
- modules        模块概要（module_code, file_seq, 列信息, GAB schema）
- records        全量明细行（每行带唯一 ID、列值 JSON；检索直接在 col_values 上 LIKE，
                 避免重复存一份 search_text 而放大体积）
"""
import asyncio
import hashlib
import json
import logging
import os
import re
import sqlite3
import threading
import time
import unicodedata
from pathlib import Path
from typing import Optional

from config import (WORK_DIR, MODULE_CODE_MAP, FTS_ENABLED, BATCH_SIZE,
                    FTS_MAX_INGEST_ROWS,
                    ENTITY_NORM_ENABLED, TEXT_NORM_VARIANT, HOMOPHONE_MAP,
                    SLANG_DIR, SLANG_JSON)
from gab_dict import (translate_enum, parse_time_value, parse_time_robust,
                      format_ts, load_enum_codes, app_name)
from entity_norm import normalize_entity
from chat_schema import (CHAT_MODULES, CHAT_CODES, CHAT_SQL, CHAT_WHERE, PRIVATE_SQL,
                         GROUP_SQL, PRIVATE, GROUP, is_chat, kind_of, peer_of, name_of,
                         direction_of, fallback_label, _ph)

# 未收录 App 码的显示名兜底：按包内正文/昵称关键词判定（chat_app_name 用）。
# 2026-12-03 升级为计分制 _APP_SIGNALS：弱信号 1 分/命中次、强信号 3 分/命中次，
# 得分最高者胜出。强信号是平台方系统文案（错不了），弱信号只是相关词（正文
# 提及"微博"不代表本码是微博）。信号词全部来自多厂家真实包体取证：
#   - 快手发布模板「我发布了新作品～快来围观！」= 05110896X 包 1039999（62,172 条）
#   - 快手 CDN 域名 yximgs/kwimgs = 同包附件/表情路径
#   - 快手昵称模式「快手用户+长数字」= 同包
#   - 薯队长（小红书官方账号）/ xhslink = MA1QEXTX3（龙信）包 1039999
#   - 《抖音自律公约》系统提示语 = 397625067 包 1039999 + 589874455 包 1339999
_APP_SIGNALS = (
    # (标签, 强信号词组, 弱信号词组)
    ("小红书",
     ("薯队长", "xhslink.com", "xiaohongshu.com"),
     ("小红书",)),
    ("快手",
     ("我发布了新作品～快来围观", "我发布了新作品~快来围观", "yximgs.com", "kwimgs.com", "gifshow.com"),
     ("快手用户", "快手", "kuaishou.com")),
    ("抖音",
     ("《抖音自律公约》", "douyin.com", "iesdouyin.com"),
     ("抖音",)),
    ("微博",
     ("weibo.com", "weibo.cn", "t.cn"),
     ("微博",)),
    ("QQ",
     ("qq.com",),
     ("腾讯QQ", "腾讯 QQ")),
)
# 快手昵称模式「快手用户+≥8位数字」单独计分（正则，强信号）
_APP_KWAI_NICK_RE = re.compile(r"快手用户[0-9]{8,}")

logger = logging.getLogger(__name__)


def resolve_module_code(filename: str, default: str = "unknown") -> str:
    """从文件名解析 BCP 模块码。

    - 优先匹配主流取证导出的 MFORENSICS_XXXXXX
    - 其次按 config.MODULE_CODE_MAP 的子串映射（兼容其它工具/版本导出）
    - 都失败则回退 default 并显式告警，避免静默归并导致入库/双清单/报告错乱。
    """
    if not filename:
        logger.warning("resolve_module_code: 文件名为空，回退为 %s", default)
        return default
    m = re.search(r"MFORENSICS_(\d{6})", filename)
    if m:
        return m.group(1)
    for key, code in (MODULE_CODE_MAP or {}).items():
        if key and key in filename:
            return code
    logger.warning(
        "resolve_module_code: 无法从文件名 %r 解析模块码，回退为 %s。"
        "若导出工具不含 MFORENSICS_ 前缀，请在 config.MODULE_CODE_MAP 增加 子串→6位码 映射。",
        filename, default)
    return default


def stats_module_code(stats, default: str = "unknown") -> str:
    """从解析结果推导模块码（入库层与分析层共用的唯一口径）。

    优先用 GAB_ZIP_INDEX.xml 声明的 dataset_code（如 WA_MFORENSICS_020100）取末 6 位，
    无声明时才回退文件名解析（resolve_module_code）。两处必须一致：否则入库按声明码、
    分析层按文件名码，会导致工具环 scan_module 查空、回链失效。
    """
    dataset_code = (getattr(stats, "dataset_code", "") or "").strip()
    if dataset_code:
        m = re.search(r"(\d{6})\s*$", dataset_code)
        return m.group(1) if m else dataset_code
    return resolve_module_code(getattr(stats, "file_name", ""), default=default)


# 检索归一化与多值拼接分隔符：\u0001 既不会被 norm_for_search 剔除（保留原样），
# 又几乎不可能出现在业务数据里，保证「跨列拼接」不会产生跨值假命中。
SEARCH_SEP = "\u0001"


def norm_for_search(s: str) -> str:
    """检索用形态归一化：NFKC 统一全/半角与大小写、剔除零宽/变体/控制字符与全部空白。

    入库层构建 search_text 与分析层 AC 扫描必须共用本函数，否则两侧口径不一致，
    会造成「分析层命中但审计覆盖率算不到」的口径失真。

    变体归一（TEXT_NORM_VARIANT，默认开）：在上述基础上再剥离 emoji / 分隔标点，
    并按 HOMOPHONE_MAP 做同音/形近字归一，使『上汾』『上/分』『上分💰』归一为『上分』，
    黑话变体也能命中词典词。索引侧与查询侧同口径，现有库无需重入库。"""
    s = unicodedata.normalize("NFKC", str(s or "")).lower()
    variant = TEXT_NORM_VARIANT
    buf = []
    # 单遍扫描：原实现先剔控制/空白再在 _variant_norm 里第二遍剔标点/emoji+映射，
    # 两条规则逐字符独立、无跨字符交互，合并后输出逐字节等价（入库热路径，省一遍全表扫描）。
    for ch in s:
        if ch in "\u200b\u200c\u200d\ufeff" or unicodedata.category(ch)[0] == "C" or ch.isspace():
            continue
        if variant:
            cat = unicodedata.category(ch)
            if cat in ("So", "Cs") or cat[0] == "P":
                continue
            buf.append(HOMOPHONE_MAP.get(ch, ch))
        else:
            buf.append(ch)
    return "".join(buf)


def _variant_norm(s: str, unicodedata) -> str:
    """黑话变体归一：剥离 emoji（So/Cs）与分隔标点（P*），再按同音/形近字映射替换。
    仅作用于检索归一文本，不改变原始记录值。保留以兼容外部调用；norm_for_search 已内联。"""
    buf = []
    for ch in s:
        cat = unicodedata.category(ch)
        if cat in ("So", "Cs") or cat[0] == "P":
            continue
        buf.append(HOMOPHONE_MAP.get(ch, ch))
    return "".join(buf)


def _norm_entity(v) -> str:
    """实体标识值归一化（供 entities 索引与匹配）。
    小写 + 去空白，保留 +/数字/字母等；同实体在不同模块的格式差异（空格、大小写）
    归一后可对齐。不臆造前缀，空值返回空串（调用方据此跳过）。"""
    s = str(v if v is not None else "").strip().lower()
    return re.sub(r"\s+", "", s)


def _build_col_cleanup(columns: list) -> dict:
    """构建「列名 → 清洗指令」映射，供入库时把语义展开追加进 search_text。

    仅依赖 stats.columns 已算出的元数据：is_timestamp（时间列）、gab_key（GAB 字段 key，
    命中枚举字典即为枚举列）。原始 col_values 不动（等价 _raw_fields 可回溯），
    这里只决定哪些列要做「值→可读语义」的检索增强。"""
    enum_keys = load_enum_codes()
    out = {}
    for c in (columns or []):
        if not isinstance(c, dict):
            continue
        name = c.get("name")
        if not name:
            continue
        gab_key = (c.get("gab_key") or "").strip()
        # is_enum 优先用 full_parser 已持久化的标注（单一事实源）；旧库无该键时回退现算
        persisted_enum = c.get("is_enum")
        is_enum = bool(persisted_enum) if persisted_enum is not None else (
            bool(gab_key) and gab_key in enum_keys)
        out[name] = {
            "is_ts": bool(c.get("is_timestamp")),
            "gab_key": gab_key,
            "is_enum": is_enum,
            "is_id": bool(c.get("is_id")),
        }
    return out


# 厂商未填写的时间列常置零，直接解析会落到 1970，必须排除避免污染检索文本
_ZERO_TIME = {"", "0", "0.0", "00", "0000000000"}


def _semantic_tokens(v, meta: dict) -> list:
    """对单个值生成检索用的语义补充 token（已 norm_for_search，可直接拼进 search_text）。
    时间列 → 日期 + 时刻；枚举列 → 码值中文语义。命中失败返回空，不影响原值检索。"""
    meta = meta or {}   # 容错：列不在 col_meta 中时按普通值处理，避免 None.get 崩溃
    s = str(v if v is not None else "").strip()
    toks = []
    if meta.get("is_ts") and s not in _ZERO_TIME:
        ts = parse_time_value(s)
        if ts is not None:
            ft = format_ts(ts)  # "YYYY-MM-DD HH:MM:SS"
            if ft:
                date_tok = norm_for_search(ft[:10])
                time_tok = norm_for_search(ft[11:])
                if date_tok:
                    toks.append(date_tok)
                if time_tok:
                    toks.append(time_tok)
    if meta.get("is_enum"):
        tr = translate_enum(meta["gab_key"], s)
        if tr and tr != s:
            toks.append(norm_for_search(tr))
    return toks


def build_search_text(col_vals: dict, col_meta: dict = None) -> str:
    """把一行 col_values 的「值」（不含列名）逐值归一化后用 SEARCH_SEP 拼接，供值级检索。

    直接对 col_values 原始 JSON 做 LIKE 会把「列名」也纳入匹配（非 GAB 包列名是中文，
    如「内容」），导致全表误命中；且原始值未归一化，与检索层口径不一致。

    col_meta：由 _build_col_cleanup 生成的「列名→清洗指令」。传入时，对时间列把 Unix 秒
    展开为可读日期/时刻、对枚举列把码值展开为中文语义，一并追加进检索文本——让 AI 用
    「已删除」「凌晨两点」这类自然语义也能命中原始是 0/1 与整数时间戳的记录。原始
    col_values 不受影响，取证留痕完整。"""
    meta = col_meta or {}
    parts = []
    for k, v in col_vals.items():
        nv = norm_for_search(v)
        if nv:
            parts.append(nv)
        if meta:
            parts.extend(_semantic_tokens(v, meta.get(k)))
    return SEARCH_SEP.join(parts)


def _escape_like(s: str) -> str:
    """转义 SQL LIKE 通配符（% _）与转义符（\\），避免用户/LLM 输入造成超集误匹配。"""
    return s.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


# ---- 会话摘要锚定词表（超大会话全量线索锚定用） ----
# 口径与 autonomous_agent.load_slang_dicts 一致（slang_dict.json 的 keyword+variants
# 优先，回退 *.txt 每行一词、# 注释），但只取词列表，不解析类型名/释义。
# storage 不反向 import autonomous_agent（会循环依赖），此处独立轻实现 + 进程级缓存。
_ANCHOR_WORDS_CACHE: list | None = None




def get_db_path(task_id: str) -> Path:
    """任务对应 SQLite 库文件的路径（存储层事实共有）。"""
    return WORK_DIR / f"task_{task_id}.db"


def _db_path(task_id: str) -> Path:
    return WORK_DIR / f"task_{task_id}.db"


# 只读路径的覆盖索引：RecordStore 打开库时会建，但热读入口（模块树 / 统计 / 检索）
# 走的是一次性裸连接，从不构造 RecordStore——于是改造前解析过的旧库永远拿不到这两条
# 索引，每次算「有效记录数」仍旧整表扫（157k 行 190ms）。这里给出独立的补偿入口：
# 每个库在本进程内只尝试一次，建好即落盘（一次 0.3s，之后同库任何进程都命中索引）。
#
# A2 后台化（20 号方案第 3 批）：历史上 ensure_read_indexes 在读热路径同步执行，
# 进程级 _READ_INDEX_LOCK 让「首个读者」扛全部 DDL（大库 HDD 上 2-20s），且期间
# 其它库的首次读取也被这把全局锁互斥——正是「有时 10 秒以上」的 A2 闸门。现在：
#   - ensure_read_indexes_async：读热路径入口。只做「登记 + 起后台线程」立即返回，
#     首读不建索引照常查（无索引只是整表扫，查询结果不受影响）；DDL 在后台完成，
#     建好落盘后同库后续读者自然命中。
#   - ensure_read_indexes：同步建，只保留给导入链（入库方本来就在写库，DDL 代价
#     可接受且能立刻惠及随后的读取）。
# 锁语义：登记锁只护「查/加 _READ_INDEXED 集合」这一小段（防重复起线程），
# **严禁把 DDL 扩进任何全局锁**——每库一条 SQLite 连接自带库级写锁，互斥已足够。
_READ_INDEX_DDL = (
    "CREATE INDEX IF NOT EXISTS ix_rec_del_occur ON records(deleted, occur_local)",
    "CREATE INDEX IF NOT EXISTS ix_rec_mod_del ON records(module_code, deleted)",
)
_READ_INDEXED: set = set()
_READ_INDEX_LOCK = threading.Lock()
_READ_INDEX_THREADS: set = set()


def _build_read_indexes(db_key: str) -> None:
    """真正执行 DDL：独立连接 + commit；失败只告警，读操作照旧可用。"""
    try:
        conn = sqlite3.connect(db_key, timeout=5)
        try:
            cols = {row[1] for row in conn.execute("PRAGMA table_info(records)")}
            # 未迁移的旧库没有 deleted 列：保持 JSON 兜底口径，不在这里补列。
            if not {"deleted", "occur_local", "module_code"} <= cols:
                return
            for sql in _READ_INDEX_DDL:
                conn.execute(sql)
            conn.commit()
        finally:
            conn.close()
    except Exception as e:  # noqa: BLE001
        logger.warning(f"只读索引补齐失败（不影响查询，只是继续整表扫）: {e}")


def ensure_read_indexes(db_path) -> None:
    """同步补齐只读热路径要用的覆盖索引（导入链用；失败只告警）。"""
    key = str(db_path)
    with _READ_INDEX_LOCK:
        if key in _READ_INDEXED:
            return
        # 先登记再建：建失败（库只读/被锁）也不能让每次读都重试一次 DDL。
        _READ_INDEXED.add(key)
    _build_read_indexes(key)


def ensure_read_indexes_async(db_path) -> None:
    """读热路径入口：登记并起后台线程建索引，立即返回不阻塞首读（A2）。"""
    key = str(db_path)
    with _READ_INDEX_LOCK:
        if key in _READ_INDEXED:
            return
        _READ_INDEXED.add(key)
        # 挂到集合上防线程对象被回收；完成回调里自行摘除。
        t = threading.Thread(target=_build_read_indexes, args=(key,),
                             name=f"read-idx-{Path(key).stem}", daemon=True)
        _READ_INDEX_THREADS.add(t)
    t.start()


# ============================================================
# 模块树计数物化（module_stats）：读路径毫秒级，回退兜底是硬性要求
# ============================================================
# 模块树 _scan_modules 每次缓存 miss 都对 records 做全表 GROUP BY（15 万行
# SSD ~190ms / HDD 数秒）。物化到 module_stats 后读侧直查本表（几十行，毫秒级），
# 并校验 SUM(total)=COUNT(*)（COUNT 走 ix_rec_mod_del 覆盖索引，毫秒级）：
# 校验不过/表缺/查询异常一律回退老 GROUP BY 路径（bridge 侧代码保留不删）。
# 只物化 records 计数（total+deleted）；会话计数维持 chat_conversations 直读。
_MODULE_STATS_DDL = (
    "CREATE TABLE IF NOT EXISTS module_stats ("
    " module_code TEXT PRIMARY KEY,"
    " total    INTEGER NOT NULL,"
    " deleted  INTEGER NOT NULL,"
    " updated  INTEGER NOT NULL)",
)
_MODULE_STATS_LOCK = threading.Lock()
# 防重入：同库同时只允许一个回填/对账线程；线程完成后自行摘除，6 小时对账可重触发。
_MODULE_STATS_ACTIVE: set = set()
_MODULE_STATS_THREADS: set = set()
# 漂移对账周期：物化值超过 6 小时且库有写活动（文件比物化值新）才后台重算一次。
_MODULE_STATS_STALE_SECS = 6 * 3600


def _module_stats_deleted_flag(cols: set) -> str:
    """已删除计数的 SQL 片段：与 _scan_modules 同口径。

    新库/已迁移库走 records.deleted 列；从未迁移的旧库无该列时回退
    json_extract(col_values,'$.H010029')（DELETE_STATUS=1 视为已删除）。
    """
    if "deleted" in cols:
        return "CASE WHEN deleted = 1 THEN 1 ELSE 0 END"
    return "CASE WHEN json_extract(col_values,'$.H010029') = '1' THEN 1 ELSE 0 END"


def _rebuild_module_stats(db_key: str) -> None:
    """全量回填/对账 module_stats：独立连接 + commit；失败只告警，读侧回退老路径。

    先 DELETE 再 INSERT：清库/重入库后消失的模块不留残留行——残留会让读侧
    SUM 校验永远不过、每次都白白回退 GROUP BY。整体一个事务，中途失败读侧
    照旧回退，不会读到半截数据。
    """
    try:
        conn = sqlite3.connect(db_key, timeout=5)
        try:
            conn.execute(_MODULE_STATS_DDL[0])
            cols = {row[1] for row in conn.execute("PRAGMA table_info(records)")}
            if "module_code" not in cols:
                return  # 极早期库连 records 都没有，无物化可言
            flag = _module_stats_deleted_flag(cols)
            conn.execute("DELETE FROM module_stats")
            conn.execute(
                "INSERT OR REPLACE INTO module_stats (module_code, total, deleted, updated) "
                f"SELECT module_code, COUNT(*), COALESCE(SUM({flag}), 0), "
                "CAST(strftime('%s','now') AS INTEGER) "
                "FROM records GROUP BY module_code")
            conn.commit()
        finally:
            conn.close()
    except Exception as e:  # noqa: BLE001
        logger.warning(f"module_stats 回填失败（读侧将回退 GROUP BY）: {e}")


def _module_stats_worker(db_key: str) -> None:
    """后台回填/对账线程主体：干完活自行从 ACTIVE 集合摘除，允许下次重触发。"""
    try:
        _rebuild_module_stats(db_key)
    finally:
        with _MODULE_STATS_LOCK:
            _MODULE_STATS_ACTIVE.discard(db_key)
            _MODULE_STATS_THREADS.discard(threading.current_thread())


def ensure_module_stats_async(db_path) -> None:
    """读热路径入口：模块计数物化表的「登记 + 起后台线程」，立即返回不阻塞首读。

    - 表缺/空：后台全量回填（单条 INSERT…SELECT GROUP BY 扫一遍 records；
      请求路径绝不扛回填——首读仍走 bridge 的 GROUP BY 老路径，回填落盘后
      后续读自然命中物化值）。
    - 表非空但 updated 距今超过 6 小时且库文件比物化值新（有写活动）：
      后台全量重算对账一次，防止长期增量维护累积漂移。
    防重入：同库同时只一个回填线程。本函数自身的每个查询/DDL 都在 try/except
    内，失败只告警——读侧 SUM 校验兜底，最多回退老路径，绝不影响正确性。
    """
    key = str(db_path)
    try:
        conn = sqlite3.connect(key, timeout=5)
        try:
            conn.execute(_MODULE_STATS_DDL[0])
            row = conn.execute(
                "SELECT COUNT(*), COALESCE(MAX(updated), 0) FROM module_stats").fetchone()
        finally:
            conn.close()
        rows, newest = int(row[0] or 0), int(row[1] or 0)
        stale = rows > 0 and (time.time() - newest) > _MODULE_STATS_STALE_SECS
        wrote_lately = False
        if stale:
            # 库有写活动的粗信号：主库或 -wal 文件比物化值新（WAL 下写入先落 -wal）。
            wrote_lately = max(
                (Path(p).stat().st_mtime for p in (key, key + "-wal") if Path(p).exists()),
                default=0.0) > newest
        if not rows or (stale and wrote_lately):
            with _MODULE_STATS_LOCK:
                if key in _MODULE_STATS_ACTIVE:
                    return
                _MODULE_STATS_ACTIVE.add(key)
                t = threading.Thread(target=_module_stats_worker, args=(key,),
                                     name=f"mod-stats-{Path(key).stem}", daemon=True)
                _MODULE_STATS_THREADS.add(t)
            t.start()
    except Exception as e:  # noqa: BLE001
        logger.warning(f"module_stats 回填触发失败（读侧将回退 GROUP BY）: {e}")


def refresh_module_stats_for(conn, module_codes) -> None:
    """入库路径的增量维护：对指定模块按 records 重算一行 module_stats。

    宁重算不臆加：INSERT OR REPLACE 覆盖同 id 行、清库追加等场景下纯增量
    ±N 容易漂，而单模块 COUNT 走 ix_rec_mod_del 覆盖索引毫秒级，重算最稳。
    模块行已无记录时删除物化行（对齐 GROUP BY 口径：无行不出模块）。
    UPSERT 用 ON CONFLICT DO UPDATE——runtime sqlite 3.50.4 ≥ 3.24 已支持
    （引擎里 _CHAT_UNATTRIBUTED_UPSERT 同语法）。不 commit：跟随调用方事务。
    任何异常只告警，不阻断导入；物化错行由读侧 SUM 校验兜底回退。
    """
    codes = sorted({str(c or "") for c in (module_codes or []) if c})
    if not codes:
        return
    try:
        conn.execute(_MODULE_STATS_DDL[0])
        cols = {row[1] for row in conn.execute("PRAGMA table_info(records)")}
        flag = _module_stats_deleted_flag(cols)
        now = int(time.time())
        for code in codes:
            row = conn.execute(
                f"SELECT COUNT(*), COALESCE(SUM({flag}), 0) "
                "FROM records WHERE module_code = ?", (code,)).fetchone()
            total, deleted = int(row[0] or 0), int(row[1] or 0)
            if total <= 0:
                conn.execute("DELETE FROM module_stats WHERE module_code = ?", (code,))
                continue
            conn.execute(
                "INSERT INTO module_stats (module_code, total, deleted, updated) "
                "VALUES (?,?,?,?) "
                "ON CONFLICT(module_code) DO UPDATE SET "
                "total = excluded.total, deleted = excluded.deleted, "
                "updated = excluded.updated", (code, total, deleted, now))
    except Exception as e:  # noqa: BLE001
        logger.warning(f"module_stats 增量维护失败（读侧将回退 GROUP BY）: {e}")


def _record_id(archive_key: str, file_seq: int, row_idx: int, row: list) -> str:
    """行唯一 ID：归档/文件序号/行号#内容哈希。同值不同位置也是不同 ID，且可校验内容。"""
    raw = "\x1f".join(str(c) for c in row)
    h = hashlib.md5(raw.encode("utf-8", "replace")).hexdigest()[:8]
    return f"{archive_key}/{file_seq}/{row_idx}#{h}"


def _deleted_flag(col_vals: dict) -> int:
    """GAB 删除状态标记：DELETE_STATUS(H010029)=1 视为已删除，其余为正常。

    与聊天会话物化表 deleted_count 同口径，保证「含删除N条」统计、会话统计、
    记录级徽标三处一致。未知/空值一律按正常处理，不臆造删除。
    """
    return 1 if str(col_vals.get("H010029") or "").strip() == "1" else 0


# ============================================================
# 聊天未归属行的计数（入库行循环与旧库回填共用同一份口径）
# ============================================================

# 采集端把系统提示写在对方昵称列的几种形态；正文以这些前缀开头的也算。
_SYSTEM_MSG_NICKS = ("系统消息", "系统通知")
_SYSTEM_MSG_PREFIXES = ("<sysmsg", "<revokemsg")
# v2：注册表纳入 030400（私信）后分母变了，旧库按 v1 回填过的统计要重扫一次。
CHAT_UNATTRIBUTED_MARK = "chat_unattributed_v2"
# 物化表已覆盖的聊天模块（逗号分隔）。注册表新增模块时，老库据此只补建缺的那个
# 模块，而不是整表重建——十万行库整表重建要秒级，增量只扫新模块的行。
CHAT_CONV_MODULES_MARK = "chat_conv_modules_v1"

# 入库行循环是热路径：字段名查表而不是每次走函数调用。
_CHAT_PEER_FIELD = {c: m.peer_field for c, m in CHAT_MODULES.items()}
_CHAT_NAME_FIELD = {c: m.name_field for c, m in CHAT_MODULES.items()}
# 会话标题落在累积字典的哪个槽：群聊→grp（群名），私聊→nick（对方昵称）。
_CHAT_NAME_SLOT = {c: ("grp" if m.kind == GROUP else "nick") for c, m in CHAT_MODULES.items()}

_CHAT_UNATTRIBUTED_UPSERT = (
    "INSERT INTO chat_unattributed (module_code, app_code, chat_total, no_peer, no_app, "
    " no_owner, system_msgs, deleted_msgs, first_time, last_time, sample) "
    "VALUES (?,?,?,?,?,?,?,?,?,?,?) "
    "ON CONFLICT(module_code, app_code) DO UPDATE SET "
    " chat_total = chat_unattributed.chat_total + excluded.chat_total, "
    " no_peer = chat_unattributed.no_peer + excluded.no_peer, "
    " no_app = chat_unattributed.no_app + excluded.no_app, "
    " no_owner = chat_unattributed.no_owner + excluded.no_owner, "
    " system_msgs = chat_unattributed.system_msgs + excluded.system_msgs, "
    " deleted_msgs = chat_unattributed.deleted_msgs + excluded.deleted_msgs, "
    " first_time = CASE WHEN chat_unattributed.first_time = '' THEN excluded.first_time "
    "   WHEN excluded.first_time = '' THEN chat_unattributed.first_time "
    "   ELSE MIN(chat_unattributed.first_time, excluded.first_time) END, "
    " last_time = CASE WHEN chat_unattributed.last_time = '' THEN excluded.last_time "
    "   WHEN excluded.last_time = '' THEN chat_unattributed.last_time "
    "   ELSE MAX(chat_unattributed.last_time, excluded.last_time) END, "
    " sample = CASE WHEN chat_unattributed.sample = '' THEN excluded.sample "
    "   ELSE chat_unattributed.sample END")


def _chat_orphan_new() -> dict:
    return {"chat_total": 0, "no_peer": 0, "no_app": 0, "no_owner": 0,
            "system_msgs": 0, "deleted_msgs": 0, "first": "", "last": "", "sample": ""}


def _chat_peer_of(cv: dict, module_code: str) -> str:
    """一条聊天记录的对方账号/群ID，字段由 chat_schema 按模块给出。"""
    return str(cv.get(_CHAT_PEER_FIELD.get(str(module_code or ""), "B060002")) or "").strip()


def _chat_orphan_accumulate(accum: dict, module_code: str, app: str, own: str, peer: str,
                            cv: dict, occur_local) -> None:
    """一行聊天记录记入 模块×应用 的未归属统计。

    ``app``/``own``/``peer`` 必须是调用方已 strip 的值。进树的行（应用码与对方
    账号都非空）只累加总数后返回——这是行循环里的热路径，别往里加东西。
    """
    key = (module_code, app)
    o = accum.get(key)
    if o is None:
        o = accum[key] = _chat_orphan_new()
    o["chat_total"] += 1
    if not own:
        o["no_owner"] += 1
    if app:
        if peer:
            return
        o["no_peer"] += 1
        body = str(cv.get("H040001") or "").lstrip()
        nick = str(cv.get("B060005") or "").strip()
        if nick in _SYSTEM_MSG_NICKS or body.startswith(_SYSTEM_MSG_PREFIXES):
            o["system_msgs"] += 1
        if str(cv.get("H010029") or "").strip() == "1":
            o["deleted_msgs"] += 1
    else:
        o["no_app"] += 1
    ol = str(occur_local or "")[:16]
    if ol:
        if not o["first"] or ol < o["first"]:
            o["first"] = ol
        if ol > o["last"]:
            o["last"] = ol
    if not o["sample"]:
        o["sample"] = str(cv.get("H040001") or "").strip()[:60]


# ============================================================
# 线索质量规则（唯一真源）
# ------------------------------------------------------------
# 同一套判定要服务两条写入路径：引擎自主研判（本模块 save_clues 直接落库）
# 和 bridge 的 _op_save_clue（会话 agent / 人工录入）。规则只写在这里，bridge
# 做薄封装复用——两边各抄一份迟早漂移，而漂移的表现是「同一句正文，人工录
# 的被折起来、引擎产的没折」，比不折更糟。
#
# 判定分两层，目的不同，不要合并：
#   · clue_is_registry_only —— 唯一硬拒项，纯检材登记属性的罗列不算线索；
#   · clue_quality_flags    —— 只打标记，供展示层折叠，不参与是否入库。
# 实测 897 条存量里「核查排除」能让接手的人不重复核查、「数据质量」影响报告
# 口径，都属于该分流而非该丢弃的材料。
# ============================================================
_CLUE_REGISTRY_FIELDS = (
    "检材持有人姓名", "检材持有人证件号码", "检材持有人性别", "检材持有人证件类型",
    "检材唯一标识", "检材类型", "检材编号", "案件名称", "案件编号", "采集时间",
    "设备型号",
)
# 动作词：出现任一即说明正文在讲「谁做了什么」，登记罗列不会出现这些。
_CLUE_ACTION_WORDS = (
    "发送", "接收", "收到", "发出", "转账", "支付", "收款", "提现", "充值",
    "聊天", "通话", "发布", "传播", "购买", "销售", "联系", "引流", "招嫖",
    "下注", "投注", "登录", "注册", "索要", "威胁", "汇款", "扫码", "点击",
    "命中", "涉及", "约定", "安排", "介绍",
)
# 否定/排除词：出现任一即视为「核查结论」，不能当纯登记条目拒掉。
_CLUE_EXCLUSION_WORDS = (
    "未发现", "无交集", "不支持并案", "排除", "不构成", "不成立", "误报",
    "未命中", "不存在", "无关联", "无共同", "应予撤销", "非涉", "更正",
)
# 类型 → 标记：按归并后的闭合枚举分流，比在正文里找否定词可靠——核查排除的
# 正文常带「命中 364 条…系关键词误报」，用词表匹配会被动作词挡住而漏标。
_CLUE_FLAG_BY_TYPE = {
    "数据质量": "data_quality",   # 取证口径与缺陷说明 → 数据质量日志
    "核查排除": "exclusion",      # 已排除的嫌疑方向 → 核查记录，防重复核查
    "复核纠正": "correction",     # 对前案表述的更正 → 核查记录
    "串并比对": "cross_check",    # 串并过程与交集结论 → 核查记录
}


def clue_is_registry_only(evidence: str) -> bool:
    """正文是否只是检材登记属性的罗列（判定为「不是线索」的唯一硬条件）。

    三道同时满足才成立，任何一道不满足都放行——取证场景里误杀一条真线索的
    代价，远高于库里多一条可折叠的元数据。
    """
    text = evidence or ""
    if sum(1 for name in _CLUE_REGISTRY_FIELDS if name in text) < 3:
        return False
    if any(word in text for word in _CLUE_ACTION_WORDS):
        return False
    return not any(word in text for word in _CLUE_EXCLUSION_WORDS)


def clue_quality_flags(clue_type: str, evidence: str, suspicion: str = "") -> list:
    """给一条线索打质量标记（只标注，不参与是否入库的判断）。

    「主体身份」不能按类型一刀切（涉未成年人案里「持有人 17 岁」是关键事实），
    所以登记元数据只能靠正文字段名判断，其余按类型分流。
    """
    text = evidence or ""
    acts = any(word in text for word in _CLUE_ACTION_WORDS)
    flags = []
    matched = _CLUE_FLAG_BY_TYPE.get(str(clue_type or "").strip())
    if matched:
        flags.append(matched)
    elif sum(1 for name in _CLUE_REGISTRY_FIELDS if name in text) >= 2 and not acts:
        flags.append("registry")
    if suspicion == "background" and len(text) < 120:
        flags.append("short_background")
    return flags


# ── 线索分级（闸门2·五维评分）──────────────────────────────────────────────
# 分级的目的不是「筛掉」，是给复核排优先级：写入时算出 A/B/C/D，展示层默认只把
# A/B 推到主视图，C/D 折成「待补查」。**一条都不删**——删条目是人的「排除」动作，
# 不能由分数代劳，因为复核报告是拿 clues 表重组的，删行等于改报告口径。
#
# 满分 100，权重是拿 897 条存量线索的实际分布调出来的：
#   可核查   30 —— 锚点指向真实归档 20 + 时间/账号/路径等可定位特征 10（2 项 10、1 项 5）
#   涉案指向 25 —— direct 25 / suspicious 15 / 未分级 5 / background 0
#   证据强度 20 —— 高可信 20 / 较高 15 / 间接 10 / 低可信 0
#   独立性   15 —— 引用的记录本批还没人用过 15 / 部分重叠 8 / 全重叠 0
#   要素完整 10 —— who/what/when/where 齐 10 / 2-3 项 5 / 更少 0
#
# 否决项不做第二套词表：直接复用 clue_quality_flags 的结果——带标记的条目一律
# 判 D。实测这类条目（尤其「检材登记信息」）锚点是真的，前四维能拿到 70 分以上，
# 只靠分数压不下去；而分级说 A、质量筛选说「不是线索」，同一个页面两套结论，
# 比不分级更乱。
_CLUE_ANCHOR_RE = re.compile(r"^[^\s]+\.zip/\d+/\d+")
# 正文是否以文件扩展名收尾（媒体路径特征之一，配合斜杠判断）。1-6 位字母
# 数字足够覆盖 .amr/.jpg/.pic_thum 这类真实扩展名，又不会把中文句子当路径。
_PATH_TAIL_RE = re.compile(r"\.[A-Za-z0-9]{1,6}\s*$")
_CLUE_FEATURE_RES = (
    re.compile(r"\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}"),               # 时间
    re.compile(r"[A-Za-z]{1,2}\d{4,}|wxid_|@chatroom|\d{6,}"),     # 账号/号码
    re.compile(r"\.zip/|bcp://|模块\s*\d{6}|\b0\d{5}\b"),          # 归档路径/模块
)
_CLUE_TIER_STEPS = ((80, "A"), (60, "B"), (40, "C"))


def clue_quality_grade(clue: dict, seen_records=None) -> dict:
    """五维评分 → {"grade": "A", "score": 82}。只分级，不参与是否入库。

    seen_records 是同批写入里已经用掉的记录 id 集合，用来算「独立性」——一个检材
    里出现 65 条线索全引同一条记录，就是靠这一维暴露的。单条追加（人工录入、会话
    Agent 提交）传 None，按「自成一批」处理。
    """
    text = str(clue.get("evidence") or "")
    rids = [str(r) for r in (clue.get("record_ids") or []) if str(r)]

    # 可核查：锚点能对回归档，且正文里有可定位特征（时间/账号/路径）。
    anchor = 20 if any(_CLUE_ANCHOR_RE.match(r) for r in rids) else 0
    feats = sum(1 for pattern in _CLUE_FEATURE_RES if pattern.search(text))
    locate = 10 if feats >= 2 else (5 if feats == 1 else 0)

    # 涉案指向：与证据可信度正交的第二根轴。
    suspicion = str(clue.get("suspicion") or "").strip()
    intent = {"direct": 25, "suspicious": 15}.get(
        suspicion, 0 if suspicion == "background" else 5)

    # 证据强度：沿用线索可信度标签，不另立标准。
    label = str(clue.get("evidence_grade") or "")
    strength = 20 if ("高可信" in label and "较高" not in label) else (
        15 if "较高" in label else (10 if "间接" in label else 0))

    # 独立性：同方向里「同一条记录被几条线索引用」——与写入顺序无关。
    # 旧口径是「本条之前有没有被用过」，同一批换个顺序等级就变（实测 351 条里
    # 120 条会漂），重跑一次研判等级变一次，复核者没法信这个字母。
    # 分档而不是简单算独有占比：两条线索从不同侧面写同一条记录是正常的，
    # 一条记录被 5 条以上反复包装才是灌水（033813c4 里最多 63 条）。
    # seen_records 传 dict(record_id → 同方向引用条数，含本条) 走新口径；
    # 传 set 保留旧口径，供外部脚本用。
    own = 1.0
    if rids and isinstance(seen_records, dict):
        worst = max((seen_records.get(r, 1) for r in rids), default=1)
        own = 1.0 if worst <= 2 else (0.5 if worst <= 4 else 0.0)
    elif rids and seen_records is not None:
        own = 1 - sum(1 for r in rids if r in seen_records) / len(rids)
    independent = 15 if own >= 1 else (8 if own > 0 else 0)
    # 引用的记录在本方向被反复包装（>4 条）→ 这条没有引入新证据，最多算「待补查」。
    reused_all = bool(rids) and own <= 0

    # 要素完整：三底线 + 时地，齐则满分。
    filled = sum(1 for key in ("who", "what", "when", "where")
                 if str(clue.get(key) or "").strip())
    complete = 10 if filled >= 4 else (5 if filled >= 2 else 0)

    score = anchor + locate + intent + strength + independent + complete

    # 有质量标记（已排除/数据质量/复核纠正/串并过程/登记信息/背景补记）或正文只是
    # 检材登记罗列的，不可能是推送候选，一律判 D——分数照算，用来区分「锚点很硬但
    # 只是元数据」和「本来就没证据」。这一条是必须的：检材登记罗列的锚点是真实记录，
    # 前四维能拿到 70 分以上，不压下去就会出现「卡片标着 A 级、却被另一个筛选器
    # 折在『检材登记信息』里」的自相矛盾。
    flags = clue.get("quality_flags")
    if flags is None:
        flags = clue_quality_flags(clue.get("type"), text,
                                  str(clue.get("suspicion") or ""))
    # 无锚降级条目（引擎待核查观察）：五维里「可核查」一维本来就是 0（无锚
    # 无定位特征），分数大概率落在 C/D，但为防强文本冲到 B 混进推送候选，
    # 显式判 D 并给 note，前端能解释「为什么这条没有分级字母的可信度」。
    if "unanchored" in (flags or []):
        return {"score": int(score), "grade": "D", "note": "unanchored"}

    if flags or clue_is_registry_only(text):
        return {"score": int(score), "grade": "D", "note": "non_lead"}

    grade = next((tier for floor, tier in _CLUE_TIER_STEPS if score >= floor), "D")
    if reused_all and grade in ("A", "B"):
        grade = "C"
        # 分数还在 A/B 区间却判 C，必须能解释，否则复核者会以为评分坏了。
        return {"score": int(score), "grade": grade, "note": "reused"}
    return {"score": int(score), "grade": grade, "note": ""}


def clue_missing_elements(clue: dict) -> list:
    """线索缺哪些要素（who/what/violation 三底线 + when/where 加分）→ 有序列表。

    入库口统一推导（_clue_row 调用），模型不声明——「缺什么」是结构化判断，
    让模型自己填会得到满篇自评「要素齐全」而实际缺时间地点的条目。顺序即
    补证优先级：底线要素（谁/干了什么/违反什么）在前，时地在后。
    """
    missing = [name for name in ("who", "what", "violation")
               if not str(clue.get(name) or "").strip()]
    missing.extend(name for name in ("when", "where")
                   if not str(clue.get(name) or "").strip())
    return missing


# 整表校准（save_clues direction=None）永不触碰的方向：侦查员手工录入（模型研判）、
# 问答沉淀（AI 分析）与会话 Agent 自主研判（Agent 研判）。与桥侧
# bcp_bridge._PRESERVED_DIRECTIONS 同一语义——那边管「快照回填」，这边管
# 「stale 判定」，两处必须一致，改动时同步。
PRESERVED_DIRECTIONS = ("模型研判", "AI 分析", "Agent 研判")


def _clue_identity(direction, clue_type, evidence, record_ids=None) -> tuple:
    """线索的稳定身份：方向 + 类型 + 证据首段（去空白）+ 锚点记录集合摘要。

    与 `_restore_clues` 的判重键同一口径，用途不同：那边判「这条要不要回填」，
    这边判「重写时这一条还是不是原来那条」。命中就原地 UPDATE，id 保持不变——
    id 一旦变，`event_chains.clue_ids` 和页面上的「回溯原文」链接就全指向不存在
    的行（实测 1b753e4a / 69ebe72b / 59deaaad 三个库 38 个链引用 100% 失效）。

    锚点维（2026-11 事故修复）：identity 只取 evidence 前 200 字，LLM 二轮
    校准改写证据文本后新键 ≠ 旧键 → 旧行被判 stale 删除、新行换新 id，链引用
    再次悬空。record_ids（排序后哈希摘要）比文本稳定——同一批证据重写结论，
    锚不变的行仍能对上。键里放短摘要而非全文：identity 是判等键不是存储，
    摘要相等 ≈ 集合相等（sha1 碰撞在此规模可忽略），且避免键元组膨胀。
    纯文本匹配仍然保留：无锚线索（claim_type=INFERENCE）靠它判等。
    """
    ids = sorted({str(r) for r in (record_ids or []) if str(r)})
    anchor = ("#rid:" + hashlib.sha1("\n".join(ids).encode("utf-8", "ignore"))
              .hexdigest()[:16]) if ids else ""
    return (str(direction or ""), str(clue_type or ""),
            re.sub(r"\s+", "", str(evidence or ""))[:200], anchor)


# ── 媒体 Tab（P1 聊天三栏）：聊天窗口按消息类型过滤的 SQL 谓词 ──────────
# 图片/语音/视频按 J050021 媒体类型码过滤——与 chat_conversations 物化计数
# （img/voice/video_count，入库时按同一列累计）同口径，保证「Tab 徽标数 =
# 过滤后条数」逐 Tab 对账一致；文件/转账没有物化列，按 H040001 正文前缀判定
# （与前端 kindOf 的 [文件]/[转账] 前缀同源），按需 COUNT，不加列、不回填。
# TRIM 兜住入库时未归一的前后空白；NULL/空值统一按不匹配处理。
# 聊天窗口单页条数上限（D6）。500 条一页约 240 KB JSON，再大浏览器解析和
# 首屏渲染都会明显掉帧；超过这个值的 limit 一律截到上限，并在响应的
# `applied_limit` / `capped` 里如实说明，绝不静默封顶。
CHAT_PAGE_MAX = 500


def _as_positive_int(value, default: int) -> int:
    """宽容地把请求里的 limit/offset 转成正整数。

    前端与宿主都会做参数清洗，但引擎是对外接口（agent 工具、脚本探针都会
    直接调），`limit=abc` 这种值以前会一路抛 ValueError → 整个 chatTimeline
    500。读接口遇到坏参数应当退回默认值，而不是让页面白屏。
    """
    try:
        parsed = int(str(value).strip())
    except (TypeError, ValueError, AttributeError):
        return default
    return parsed if parsed > 0 else default


_CHAT_MEDIA_PREDICATES = {
    "image": "TRIM(COALESCE(json_extract(col_values,'$.J050021'),'')) = '02'",
    "voice": "TRIM(COALESCE(json_extract(col_values,'$.J050021'),'')) = '03'",
    "video": "TRIM(COALESCE(json_extract(col_values,'$.J050021'),'')) = '04'",
    "file": "TRIM(COALESCE(json_extract(col_values,'$.H040001'),'')) LIKE '[文件]%'",
    "transfer": "(" + " OR ".join(
        "TRIM(COALESCE(json_extract(col_values,'$.H040001'),'')) LIKE '[%s]%%'" % name
        for name in ("转账", "红包", "收款", "付款")) + ")",
}


class RecordStore:
    """单任务的入库存储：建表、落库、查询（一个任务一个实例）。"""

    def __init__(self, task_id: str):
        self.task_id = task_id
        self.path = _db_path(task_id)
        # 厂家机构码（GAB_ZIP_INDEX 的 G020013）：厂家作用域 App 码记忆的 key。
        # 默认空——ingest/bridge_meta 路径会通过 set_manufacturer 注入；老库为空时
        # 判定链自动跳过厂家记忆档（行为与无 registry 版本一致）。
        self.manufacturer_code = ""
        # check_same_thread=False：查询入口会在 asyncio.to_thread 的工作线程里调用，
        # 而连接建在入库线程；默认 True 会抛 "created in a thread can only be used in that same thread"。
        # 配合 _lock 串行化所有连接访问，保证线程安全。
        self._conn = sqlite3.connect(str(self.path), check_same_thread=False)
        import threading as _threading
        self._lock = _threading.RLock()
        self._conn.execute("PRAGMA journal_mode=WAL")
        self._conn.execute("PRAGMA busy_timeout=5000")
        # FTS5 是否可用：建表阶段探测一次（缺 trigram 支持时整库回退 LIKE，不影响功能）
        self._fts_ok = False
        # FTS 表是否实际有数据（空表防线，见 _scan_module_locked）：延迟探测——
        # 打开库时查一次行数，0 行则查询侧把 _fts_ok 拉闸（写入侧由大包降档控制）。
        # 大包降档导入的库 records_fts 恒空，这条是查询正确性的兜底。
        self._fts_has_rows: Optional[bool] = None
        # 大包 FTS 降档（2026-12-02 落库 PoC）：FTS 写入占 store 段 ~2/3，而
        # 10 万行库上 scan_module 的 FTS 与 LIKE 等速、total 口径恒走 LIKE——
        # 超过 FTS_MAX_INGEST_ROWS 的包自动跳过 FTS 写入（-9.4s/10 万行），
        # records_fts 表保持为空，查询层 _fts_ok=False 照常回退 LIKE。0=不降档。
        self._ingest_rows_seen = 0
        # BM25 模块级缓存：按需构建、实例生命周期内复用，避免重复扫库与重复算 IDF。
        # _bm25_docs[module] = [(rid, mcode, lower_search_text)]；_bm25_stat[module] = (N, 总字符数)
        # 有界：模块数 = 检材模块目录大小（几十个量级），本就不会膨胀——上限只防
        # 极端包（数千分片），超限整表重建最旧的模块条目。
        self._bm25_docs: dict = {}
        self._bm25_stat: dict = {}
        # App → {本机账号: 昵称}：对一份检材不变，聊天模块每次打开都要用。
        self._owner_names_cache: dict = {}
        self._create_tables()
        # 厂家机构码（GAB_ZIP_INDEX 的 G020013）：厂家作用域 App 码记忆的 key。
        # 从 bridge_meta 读回；老库/无 meta 时为空 → 判定链自动跳过厂家记忆档。
        self._load_manufacturer()

    def _load_manufacturer(self) -> None:
        """从 bridge_meta 读回本任务的厂家机构码（G020013）。空/无 meta 时留空。"""
        try:
            row = self._conn.execute(
                "SELECT value FROM kv_meta WHERE key='bridge_meta'").fetchone()
            if row:
                meta = json.loads(row[0])
                self.manufacturer_code = str(meta.get("manufacturer_code") or "").strip()
        except Exception:
            pass  # 老库无 kv_meta/bridge_meta——厂家记忆档自动跳过

    def set_manufacturer(self, manufacturer_code: str) -> None:
        """导入链路注入厂家机构码（只设内存属性；持久化由 bridge 的
        _write_bridge_meta 落盘，下次打开经 _load_manufacturer 读回）。"""
        self.manufacturer_code = str(manufacturer_code or "").strip()

    def close(self):
        try:
            self._conn.close()
        except Exception:
            pass

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()

    def _create_tables(self):
        self._conn.executescript("""
        CREATE TABLE IF NOT EXISTS modules (
            module_code TEXT,
            file_seq    INTEGER,
            file_name   TEXT,
            total_rows  INTEGER,
            columns     TEXT,
            schema_json TEXT,
            PRIMARY KEY (module_code, file_seq)
        );
        CREATE TABLE IF NOT EXISTS records (
            id          TEXT PRIMARY KEY,
            module_code TEXT,
            file_seq    INTEGER,
            col_values  TEXT,      -- JSON {列名: 值}（GAB 标准化后键=字段 key）
            search_text TEXT,      -- 值级归一化检索文本（不含列名，见 build_search_text）
            occur_ts    REAL,      -- 主事件时间（绝对 Unix 秒，UTC 锚点、机器无关可比）；无时则 NULL
            occur_local TEXT,      -- 主事件时间本地可读串 'YYYY-MM-DD HH:MM:SS'，供展示
            time_col    TEXT,      -- 主事件时间取自哪个字段名，可溯源
            deleted     INTEGER    -- GAB 删除状态标记：DELETE_STATUS(H010029)=1 已删除 / 0 正常；NULL 表示旧库未回填
        );
        CREATE INDEX IF NOT EXISTS ix_rec_module_seq ON records(module_code, file_seq);
        -- 注：ix_rec_module(module_code) 已删除（2026-12-02 索引审计）。它只是
        -- ix_rec_module_seq 与 ix_rec_mod_del 的最左前缀，任何查询用后者即可满足；
        -- 真实查询集里它从未被选中，却在每行插入时多维护一棵 B 树。旧库由下方
        -- 冗余索引清理段摘除。
        -- 注：ix_rec_occur_ts 不在此处创建——旧库 records 已存在(无该列)时 executescript
        -- 会先于下方 ALTER 执行，报 no such column。改由兼容段在列补齐后统一创建。
        -- 实体关联索引：标识列（手机号/IMEI/账号等 is_id 列）的归一化值 → 记录，
        -- 供「同一实体跨模块/跨任务串联」。值仅取自真实 is_id 列，绝不臆造。
        CREATE TABLE IF NOT EXISTS entities (
            value_norm  TEXT,
            entity_type TEXT,      -- 实体类型标签：phone/mac/idcard/imei/email/account（见 entity_norm）
            module_code TEXT,
            file_seq    INTEGER,
            col_name    TEXT,
            record_id   TEXT
        );
        CREATE INDEX IF NOT EXISTS ix_ent_value ON entities(value_norm);
        CREATE INDEX IF NOT EXISTS ix_ent_rec ON entities(record_id);
        -- 注：ix_ent_type_value 不在此处创建——旧库 entities 已存在(无 entity_type 列)时 executescript
        -- 会先于下方 ALTER 执行，报 no such column。改由兼容段在列补齐后统一创建。
        -- 线索库：分析方向产出的结构化线索（随方向完成实时落库、分析结束全量校准、随时可查）。
        -- 全新表：旧库打开时由 CREATE TABLE IF NOT EXISTS 补建，无 ALTER 兼容问题；
        -- 克隆任务整库拷贝时自动随库复制。
        CREATE TABLE IF NOT EXISTS clues (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            direction   TEXT,      -- 分析方向名
            type        TEXT,      -- 线索类型（LLM 提取的归类标签）
            evidence    TEXT,      -- 证据原文（含可回链的锚点内容）
            source      TEXT,      -- 数据来源（模块名）
            record_ids  TEXT,      -- JSON 数组：绑定的原文记录 ID（点击回溯）
            evidence_grade       TEXT,  -- 线索可信度标签（高可信/较高可信/间接可信/低可信·无直接佐证）
            evidence_reliability TEXT,  -- 机器可靠性（anchored/strong/cross/none）
            extra       TEXT,      -- JSON：level/time/anchor/grade(A·B·C)/reasoning/advice/corroborated_by/evidence_flags
            seq         INTEGER,   -- 同方向内序号（稳定排序）
            created_at  TEXT       -- 写入时间
        );
        CREATE INDEX IF NOT EXISTS ix_clues_dir_type ON clues(direction, type);
        CREATE INDEX IF NOT EXISTS ix_clues_grade ON clues(evidence_grade);
        -- 事件链：多条线索按「人-时-地-事」串联出的完整犯罪事件链（研判产物，供线索库展示）。
        -- JSON 列统一存数组/对象，读取时反序列化；与线索同库，保证引用同一批 record_ids。
        CREATE TABLE IF NOT EXISTS event_chains (
            id          TEXT PRIMARY KEY,
            title       TEXT,
            summary     TEXT,
            persons     TEXT,      -- JSON 数组：涉案人员
            locations   TEXT,      -- JSON 数组：涉案地点
            time_start  TEXT,
            time_end    TEXT,
            actions     TEXT,      -- JSON 数组：行为/事件节点
            clue_ids    TEXT,      -- JSON 数组：构成该链的线索 id
            nodes       TEXT,      -- JSON 数组：{kind: person|place|action|time, label, clue_ids, record_ids}
            links       TEXT,      -- JSON 数组：{from, to, relation, clue_ids}
            corroborating_sources TEXT,  -- JSON 数组：互证的模块码
            confidence  TEXT,
            created_at  TEXT,
            updated_at  TEXT,
            stages      TEXT       -- JSON 数组：叙事阶段 {phase,title,detail,clue_ids}
        );
        CREATE INDEX IF NOT EXISTS ix_chains_created ON event_chains(created_at);
        -- 聊天会话物化摘要表：入库时预聚合每会话统计，聊天浏览查询走此表避免全表扫描 records。
        -- 旧库由 _rebuild_chat_conversations 首次访问聊天记录时一次性重建。
        CREATE TABLE IF NOT EXISTS chat_conversations (
            app_code      TEXT,      -- B040006 App 码
            owner_account TEXT,      -- B040002 本机账号（三方账号维度）
            module_code   TEXT,      -- 020500 私聊 / 020600 群聊
            peer_account TEXT,      -- 私聊=B060002 对方账号 / 群聊=B040017 群组ID
            peer_nickname TEXT,      -- 私聊=B060005 好友昵称 / 群聊=空
            group_name   TEXT,      -- 群聊=B040024 群名 / 私聊=空
            msg_count    INTEGER,
            img_count    INTEGER,
            voice_count  INTEGER,
            video_count  INTEGER,
            deleted_count INTEGER,
            first_time   TEXT,      -- 最早消息时间（occur_local 截16字符）
            last_body    TEXT,      -- 最新一条消息正文预览（截60字符）
            last_time    TEXT,      -- 最新消息时间
            PRIMARY KEY (app_code, owner_account, module_code, peer_account)
        );
        CREATE INDEX IF NOT EXISTS ix_chatconv_app ON chat_conversations(app_code);
        -- 聊天未归属统计：进不了会话树的聊天行（对方账号/群ID 或 应用码为空）。
        -- chat_conversations 只收「应用码 + 对方账号都非空」的行，其余行此前既不进树
        -- 也不计数——实测 6 个真实库 35.7 万条聊天行里 8,678 条（2.4%）就这样消失，
        -- 其中含撤回通知、转账/红包提醒、已删除的群发消息。采集端没记对方账号，
        -- 结构上无法归位，所以这里只如实计数（按 模块×应用），不猜归属。
        -- 入库时由行循环顺手累计；旧库首次访问时 _ensure_chat_unattributed 一次性回填。
        CREATE TABLE IF NOT EXISTS chat_unattributed (
            module_code   TEXT,      -- 020500 私聊 / 020600 群聊
            app_code      TEXT,      -- B040006 App 码；应用码为空的行记在 '' 下
            chat_total    INTEGER,   -- 该 模块×应用 的聊天行总数（分母，用来算进树比例）
            no_peer       INTEGER,   -- 应用码非空但 对方账号/群ID 为空 → 挂不到任何会话
            no_app        INTEGER,   -- 应用码为空 → 挂不到任何应用
            no_owner      INTEGER,   -- 本机账号为空（这些行仍进树，挂在「未命名账号」下）
            system_msgs   INTEGER,   -- no_peer 里昵称为「系统消息」或 <sysmsg/<revokemsg 的
            deleted_msgs  INTEGER,   -- no_peer 里已删除的
            first_time    TEXT,
            last_time     TEXT,
            sample        TEXT,      -- 一条未归属消息的正文预览（截 60 字）
            PRIMARY KEY (module_code, app_code)
        );
        -- 应用归一化结果表：导入完成后由 normalize_all_apps() 批量落库，
        -- 供「涉案应用分布 / 按分类统计 / 归一化质量审计」等分析查询。
        -- 旧库由 CREATE TABLE IF NOT EXISTS 补建；克隆任务整库拷贝时随库复制。
        CREATE TABLE IF NOT EXISTS app_norm (
            app_code      TEXT NOT NULL,
            manufacturer  TEXT NOT NULL DEFAULT '',
            bcp_app       INTEGER,          -- 归一化统一码（命中 bcpapp 字典时）
            disp_name     TEXT NOT NULL,    -- 最终显示名
            app_class     INTEGER NOT NULL DEFAULT -1,
            icon_name     TEXT NOT NULL DEFAULT 'unknown_app',
            icon_category TEXT NOT NULL DEFAULT 'other',
            raw_app_name  TEXT,             -- BCP 行原始应用名（审计/溯源用）
            source        TEXT NOT NULL,    -- static/registry/bcpapp_code/bcpapp_name/score/fallback
            confidence    INTEGER NOT NULL DEFAULT 0,
            updated_at    TEXT NOT NULL,
            PRIMARY KEY (app_code, manufacturer)
        );
        CREATE INDEX IF NOT EXISTS ix_appnorm_disp ON app_norm(disp_name);
        CREATE INDEX IF NOT EXISTS ix_appnorm_source ON app_norm(source);
        -- 模块树计数物化：每模块 (总行数, 已删除数)。读侧 _scan_modules 校验
        -- SUM(total)=COUNT(*) 通过后直读本表（毫秒级），不再每次全表 GROUP BY；
        -- 只物化 records 计数，会话计数维持 chat_conversations 直读。
        -- 入库路径 refresh_module_stats_for 增量维护，后台 6h 漂移对账兜底；
        -- 任何不一致由读侧回退 GROUP BY 老路径，物化错行不影响正确性。
        CREATE TABLE IF NOT EXISTS module_stats (
            module_code TEXT PRIMARY KEY,
            total       INTEGER NOT NULL,   -- 该模块 records 行数（含已删除）
            deleted     INTEGER NOT NULL,   -- 其中 deleted=1 的行数
            updated     INTEGER NOT NULL    -- 物化时间 Unix 秒；超 6h 且库有写活动触发后台对账
        );
        """)
        # 兼容旧任务库：event_chains 缺 stages 列则补齐（叙事阶段 v2）
        ec = [r[1] for r in self._conn.execute("PRAGMA table_info(event_chains)")]
        if ec and "stages" not in ec:
            self._conn.execute("ALTER TABLE event_chains ADD COLUMN stages TEXT")
            self._conn.commit()
            logger.info("event_chains 缺 stages 列，已补齐")
        # 兼容旧任务库：缺 schema_json / search_text 列则补齐
        cc = [r[1] for r in self._conn.execute("PRAGMA table_info(chat_conversations)")]
        if cc and "owner_account" not in cc:
            # 早期物化表没有账号维度，同一 App 下多个账号的同名好友会被并成一个会话。
            # 物化表是 records 的派生数据，直接丢弃，下次访问按新口径重建。
            self._conn.executescript("""
                DROP TABLE IF EXISTS chat_conversations;
                CREATE TABLE chat_conversations (
                    app_code      TEXT,
                    owner_account TEXT,
                    module_code   TEXT,
                    peer_account  TEXT,
                    peer_nickname TEXT,
                    group_name    TEXT,
                    msg_count     INTEGER,
                    img_count     INTEGER,
                    voice_count   INTEGER,
                    video_count   INTEGER,
                    deleted_count INTEGER,
                    first_time    TEXT,
                    last_body     TEXT,
                    last_time     TEXT,
                    PRIMARY KEY (app_code, owner_account, module_code, peer_account)
                );
                CREATE INDEX IF NOT EXISTS ix_chatconv_app ON chat_conversations(app_code);
                CREATE INDEX IF NOT EXISTS ix_chatconv_owner
                    ON chat_conversations(app_code, owner_account);
            """)
            self._conn.commit()
            logger.info("chat_conversations 缺 owner_account，已丢弃等待按账号维度重建")
        # 账号维度索引放在迁移之后建：旧表此刻已被换成新结构。
        self._conn.execute(
            "CREATE INDEX IF NOT EXISTS ix_chatconv_owner "
            "ON chat_conversations(app_code, owner_account)")
        cols = [r[1] for r in self._conn.execute("PRAGMA table_info(modules)")]
        if "schema_json" not in cols:
            self._conn.execute("ALTER TABLE modules ADD COLUMN schema_json TEXT")
        rcols = [r[1] for r in self._conn.execute("PRAGMA table_info(records)")]
        if "search_text" not in rcols:
            self._conn.execute("ALTER TABLE records ADD COLUMN search_text TEXT")
        # Phase1 时间结构化列：旧任务库补齐（旧库已有行 occur_ts 为 NULL，不影响功能，
        # 仅新入库记录填充；检索时间过滤对 NULL 行自然不过滤）。
        if "occur_ts" not in rcols:
            self._conn.execute("ALTER TABLE records ADD COLUMN occur_ts REAL")
        if "occur_local" not in rcols:
            self._conn.execute("ALTER TABLE records ADD COLUMN occur_local TEXT")
        if "time_col" not in rcols:
            self._conn.execute("ALTER TABLE records ADD COLUMN time_col TEXT")
        # 删除状态列：旧库补齐并一次性回填（按 GAB DELETE_STATUS(H010029)=1 标记已删除记录；
        # 新库由 ingest 写入时直接赋值，无需回填）。回填失败仅告警，查询侧有 json_extract 兜底。
        if "deleted" not in rcols:
            self._conn.execute("ALTER TABLE records ADD COLUMN deleted INTEGER")
            try:
                self._conn.execute(
                    "UPDATE records SET deleted = "
                    "CASE WHEN json_extract(col_values,'$.H010029') = '1' THEN 1 ELSE 0 END")
                self._conn.commit()
                # 口径刚从 json_extract 兜底切到实体列：作废计数物化表，让读侧
                # 触发后台回填按新口径重算，避免两套口径混存造成 SUM 校验不过。
                try:
                    self._conn.execute("DELETE FROM module_stats")
                    self._conn.commit()
                except Exception as e:  # noqa: BLE001 - 表不存在/库只读时静默
                    logger.warning(f"module_stats 迁移作废失败（回填时会按新口径重建）: {e}")
            except Exception as e:  # noqa: BLE001
                logger.warning(f"records.deleted 回填失败，将用 json_extract 兜底: {e}")
        self._conn.execute("CREATE INDEX IF NOT EXISTS ix_rec_occur_ts ON records(occur_ts)")
        # 冗余索引清理（2026-12-02 索引审计，见 25 号方案 §3.6）：
        # 三条索引在真实查询集（25 条：列表页/模块树/时间线/证据统计/聊天/实体/
        # FTS/词频/主键/线索）里从未被选中，却是实打实的写入放大——10.4 万行库上
        # 逐条重建耗时 ix_rec_app 483ms、ix_rec_module 41ms、(module_code,deleted)
        # 的重复副本 52ms。索引是纯派生结构，摘除只可能让查询变慢，不会丢数据；
        # 旧库打开时顺手摘掉，新库由上面的建表段直接不再创建。
        for _dead in ("ix_rec_module", "ix_rec_app", "ix_rec_mod_del_group"):
            try:
                self._conn.execute(f"DROP INDEX IF EXISTS {_dead}")
            except Exception as e:  # noqa: BLE001 - 摘除失败只是白留着，不影响功能
                logger.warning(f"冗余索引 {_dead} 摘除失败（继续保留）: {e}")
        # 存活行覆盖索引：证据中心每次进页面都要算「有效记录数」和按天分布，而
        # `deleted = 0` 没有索引可用 → 每算一次就整表扫一遍（159k 行，117ms/次）。
        # 带上 occur_local 做成覆盖索引后，同一条 COUNT 走索引 0.4ms，按天分组
        # 28.6ms → 4.7ms，而索引本身在 97MB 库上建一次 35ms。
        # 审计补充：它同时是列表页（ORDER BY occur_local DESC,id DESC）和时间线
        # （occur_local ASC）的排序来源——实测 0.13ms / 0.38ms，缺了它会退化成
        # 模块索引 + 临时 B 树排序（28.7ms）。**不要**再当它是「按天统计专用」而删掉。
        self._conn.execute(
            "CREATE INDEX IF NOT EXISTS ix_rec_del_occur ON records(deleted, occur_local)")
        # 模块目录的覆盖索引：数据页左树每次都要算「每个模块多少条、其中多少已删除」，
        # 分组本身很快，但每行都要回到主表读 col_values（几十 KB 的 JSON）→ 159k 行
        # 上 29.6ms。改成 (module_code, deleted) 覆盖索引后同一条分组 1.5ms，
        # 顺带让 group_by=module 的统计也不再读主表。
        self._conn.execute(
            "CREATE INDEX IF NOT EXISTS ix_rec_mod_del ON records(module_code, deleted)")
        # 实体类型标签列：旧任务库补齐（旧库已有行 entity_type 为 NULL，不影响按 value_norm 检索）。
        ecols = [r[1] for r in self._conn.execute("PRAGMA table_info(entities)")]
        if "entity_type" not in ecols:
            self._conn.execute("ALTER TABLE entities ADD COLUMN entity_type TEXT")
        self._conn.execute(
            "CREATE INDEX IF NOT EXISTS ix_ent_type_value ON entities(entity_type, value_norm)")
        # 线索人工复核状态列：旧库补齐（旧线索默认 draft，历史数据无需迁移）。
        ccols = [r[1] for r in self._conn.execute("PRAGMA table_info(clues)")]
        if "status" not in ccols:
            self._conn.execute("ALTER TABLE clues ADD COLUMN status TEXT DEFAULT 'draft'")
        # 聊天记录表达式索引：让 json_extract WHERE 过滤走索引而非全表扫描。
        # 百万行 records 上消息翻页从 3-10s 降到毫秒级。旧库打开时自动建（首次慢一次）。
        # 索引表达式必须与查询中 json_extract 完全一致才能被 SQLite 规划器命中（已核对一致）。
        # 注：原 ix_rec_app(json_extract B040006) 单列版已删——聊天过滤一律带
        # module_code（020500/020600），下面两条复合索引的左前缀就能覆盖它，
        # 单列版只会在每行插入时多算一次 json_extract（实测 483ms/10 万行）。
        try:
            self._conn.execute(
                "CREATE INDEX IF NOT EXISTS ix_rec_peer ON records(module_code, "
                "json_extract(col_values,'$.B040006'), "
                "json_extract(col_values,'$.B060002'))")
            self._conn.execute(
                "CREATE INDEX IF NOT EXISTS ix_rec_grp ON records(module_code, "
                "json_extract(col_values,'$.B040006'), "
                "json_extract(col_values,'$.B040017'))")
        except Exception as e:
            logger.warning(f"聊天表达式索引创建失败（不影响功能，查询回退全表扫）: {e}")
        self._conn.commit()

        # FTS5 全文索引（trigram 分词 → 子串匹配，语义等价 LIKE '%kw%'，但走索引提速）。
        # 独立无内容表：仅存 record id + 检索文本，与 records 解耦，旧库无此表时按需建。
        # 建表/写入任一失败即置 _fts_ok=False，查询层自动回退 LIKE，保证功能可用。
        if FTS_ENABLED:
            try:
                self._conn.execute(
                    "CREATE VIRTUAL TABLE IF NOT EXISTS records_fts USING fts5("
                    "id UNINDEXED, module_code UNINDEXED, search_text, "
                    "tokenize='trigram')")
                self._conn.commit()
                # 探测 trigram 真的能用（写一条再删），避免仅建表成功但 MATCH 报错
                self._conn.execute(
                    "INSERT INTO records_fts(id, module_code, search_text) VALUES ('_probe','_p','中')")
                self._conn.execute("SELECT id FROM records_fts WHERE records_fts MATCH '中' LIMIT 1")
                self._conn.execute("DELETE FROM records_fts WHERE id='_probe'")
                self._conn.commit()
                self._fts_ok = True
            except Exception as e:
                logger.warning(f"FTS5(trigram) 不可用，本任务回退 LIKE 检索: {e}")
                self._fts_ok = False
                try:
                    self._conn.rollback()
                except Exception:
                    pass

    # ============================================================
    # 线索库：结构化线索的写入与查询（纯规则存储，不依赖 LLM）
    # 等级标签与 autonomous_agent.EVIDENCE_GRADE_MAP 同口径；此处不反向 import
    # （agent 已 import 本模块，反向会成环），缺失时按同映射兜底。
    # ============================================================
    # 「from / question / category / ai_model / cross_refs」只在 AI 分析录入的
    # 线索上出现：卡片据此标出「AI 分析」来源并能回溯到当时的问题。
    _CLUE_EXTRA_KEYS = ("level", "time", "anchor", "corroborated_by",
                        "evidence_flags", "grade", "reasoning", "advice",
                        "from", "question", "category", "ai_model", "cross_refs",
                        # 产出这条线索的分析会话：把「本轮结论」与「线索库已有的材料」分开。
                        "session_id",
                        # 产出这条线索的专家（C6 溯源埋点）：{expertId, version}。
                        # 效果评估（B2/C7）用它回答「绑了专家的会话产出了多少线索」；
                        # 与 session_id 一样走 extra JSON，读路径 _clue_from_row 自动回传。
                        "expert_binding",
                        # 线索要素结构化（线索价值重构 P1）：三底线 + 四加分。
                        # narrative 是派生的一句话陈述，落库前由桥接生成。
                        "who", "what", "violation", "when", "where",
                        "with_whom", "how", "narrative",
                        # 嫌疑指向分级（与证据可信度正交）：direct/suspicious/
                        # background/process，见 _op_save_clue 的 SUSPICION 枚举。
                        "suspicion",
                        # 事件聚类键（批2）：归一化主体|类型|日期。同键线索在
                        # 线索库聚成一簇（簇头=最高可信度，其余佐证）。
                        "cluster_key",
                        # 质量标记（闸门1）：registry/data_quality/exclusion/
                        # negation/short_background/no_subject。写入时只标注不
                        # 拒收，展示层据此把「有留痕价值但不推动案件」的条目
                        # 折起来，主视图只留真线索。
                        "quality_flags",
                        # 线索分级（闸门2）：五维评分得出的 A/B/C/D 与总分。
                        # 同样是标注不是过滤——C/D 只在展示层折叠，报告照旧全量。
                        # note 说明「分数够但降级」的原因（重复引用 / 非线索材料），
                        # 免得复核者看到一个高分 C 级以为评分坏了。
                        "quality_grade", "quality_score", "quality_note",
                        # 判重命中标记（T3 近重复仍入库）：dup_of 指向语义上
                        # 更早的那条，复核时点开即可比对是否同一件事。
                        "dup_of",
                        # 缺失要素列表（入库口推导，见 _missing_elements_of）：
                        # 「缺什么」直接可读，复核定向补证、会话深挖（二期）都
                        # 以它为准。模型不声明、只在写库时算，改算法不会翻旧账。
                        "missing_elements",
                        # 锚点漂移审计（P1-NEW-01）：anchor_mismatch=做过漂移校验
                        # 且有锚点被摘；anchor_drift_dropped=被摘锚点 id 列表；
                        # unanchored_reason=anchor_mismatch 表示整条因漂移降级；
                        # anchor_audit_note=降级可读说明。供报告与线索库溯源
                        # 「这条为什么没有原文链接/为什么少了一个锚点」。
                        "anchor_mismatch", "anchor_drift_dropped",
                        "unanchored_reason", "anchor_audit_note",
                        # 事实/推断标签（FACT/INFERENCE）：有锚=事实，无锚=推断。
                        # 图谱虚线、报告「待核查」节都按它分流。
                        "claim_type",
                        # 引擎方向挖掘产出的「无锚点发现」降级入库标记（P0 治理
                        # 的续篇：以前直接丢弃，现在以待核查身份可见，黑洞不再）。
                        "unanchored_observation")
    # 可信度排序序（高→低）；未知等级排最后
    _CLUE_GRADE_ORDER = ("CASE COALESCE(evidence_grade,'') "
                         "WHEN '高可信' THEN 0 WHEN '较高可信' THEN 1 "
                         "WHEN '间接可信' THEN 2 ELSE 3 END")

    @staticmethod
    def _clue_grade_of(f: dict) -> str:
        """线索可信度标签：优先取 finding 已标注的 evidence_grade，缺失时按
        evidence_reliability 映射兜底（与 agent 复盘校验同口径）。"""
        g = str(f.get("evidence_grade", "") or "")
        if g:
            return g
        rel = str(f.get("evidence_reliability", "") or "")
        return {"anchored": "高可信", "strong": "较高可信", "cross": "间接可信"}.get(
            rel, "低可信·无直接佐证")

    def _clue_record_counts(self, direction: str) -> dict:
        """同方向已有线索的「记录 → 引用条数」，用于单条追加时算「独立性」。

        只取同方向：方向级重写拿的是本批的同一份统计，单条追加把它当成「这一条
        也算一条」的累计值，两条写入路径得到同一口径。跨方向重复引用是串并案的
        事，交给展示层去重。
        """
        with self._lock:
            rows = self._conn.execute(
                "SELECT record_ids FROM clues WHERE COALESCE(direction,'') = ?",
                (direction,)).fetchall()
        counts: dict = {}
        for (raw,) in rows:
            try:
                for rid in json.loads(raw or "[]"):
                    key = str(rid)
                    counts[key] = counts.get(key, 0) + 1
            except Exception:
                continue
        # 本条即将写入，占比按「含本条」算——新记录 counts=1 即「独有」。
        for key in counts:
            counts[key] += 1
        return counts

    def _clue_row(self, f: dict, seq: int, counts: Optional[dict] = None) -> tuple:
        """finding dict → clues 插入行。主列只留检索高频字段，其余收进 extra JSON。

        质量标记与分级都在这里补算：引擎自主研判产出的 findings 不带这两个字段，
        早先只在 bridge 写入时计算，于是「方向重写即丢标记」（save_clues 按
        direction 先 DELETE 再插，回填又被三元组判重跳过），展示层折叠对引擎线索
        全失效。放在入库口，引擎与 bridge 两条路径一次覆盖；调用方已带标记则原样
        透传（回填/迁移过的数据不必重算，也不必担心算法改版把旧结论改色）。

        counts 是同方向「记录 → 引用条数」（含本条），只在 save_clues / insert_clue
        里传——让「独立性」在同方向的多条线索之间横向可比，与写入顺序无关。
        """
        if not f.get("quality_flags"):
            flags = clue_quality_flags(f.get("type"),
                                       str(f.get("evidence") or ""),
                                       str(f.get("suspicion") or ""))
            if flags:
                f = dict(f, quality_flags=flags)
        if not f.get("quality_grade"):
            # 证据强度这一维用「落库时真正会写进去的可信度标签」（缺 evidence_grade
            # 时按 reliability 映射兜底），否则引擎产出的 findings 全是 0 分。
            graded = clue_quality_grade(
                dict(f, evidence_grade=self._clue_grade_of(f)), counts)
            f = dict(f, quality_grade=graded["grade"],
                     quality_score=graded["score"])
            if graded.get("note"):
                f["quality_note"] = graded["note"]
        elif counts is not None:
            # 调用方自带等级（迁移数据）时不算分；counts 是外部统计好的，不必回写。
            pass
        # 事实/推断（写入口推导，模型不声明）：有锚=事实，无锚=推断。图谱
        # 虚线、报告待核查节按它分流；已在 f 上（引擎降级入库路径预先打了
        # unanchored_observation）的尊重原值。
        if not f.get("claim_type"):
            has_anchor = any(str(r) for r in (f.get("record_ids") or []))
            f = dict(f, claim_type="INFERENCE" if not has_anchor else "FACT")
        if not f.get("missing_elements"):
            f = dict(f, missing_elements=clue_missing_elements(f))
        extra = {k: f.get(k) for k in self._CLUE_EXTRA_KEYS
                 if f.get(k) not in (None, "", [])}
        return (
            str(f.get("direction", "") or ""),
            str(f.get("type", "") or "未分类")[:100],
            str(f.get("evidence", "") or ""),
            str(f.get("source", "") or "")[:100],
            json.dumps([str(r) for r in (f.get("record_ids") or []) if str(r)],
                       ensure_ascii=False),
            self._clue_grade_of(f),
            str(f.get("evidence_reliability", "") or ""),
            json.dumps(extra, ensure_ascii=False),
            seq,
            time.strftime("%Y-%m-%d %H:%M:%S"),
        )

    @staticmethod
    def _clue_from_row(r: tuple) -> dict:
        """clues 行 → 前端可直接消费的 dict（record_ids/extra 反序列化 JSON）。"""
        try:
            rids = json.loads(r[5] or "[]")
        except Exception:
            rids = []
        try:
            extra = json.loads(r[8] or "{}")
        except Exception:
            extra = {}
        d = {"id": r[0], "direction": r[1] or "", "type": r[2] or "未分类",
             "evidence": r[3] or "", "source": r[4] or "", "record_ids": rids,
             "evidence_grade": r[6] or "", "evidence_reliability": r[7] or "",
             "seq": r[9], "created_at": r[10] or "",
             "status": (r[11] if len(r) > 11 and r[11] else "draft")}
        if isinstance(extra, dict):
            d.update(extra)
        return d

    def get_clues(self, clue_type: Optional[str] = None, grade: Optional[str] = None,
                  q: Optional[str] = None, limit: int = 200, offset: int = 0,
                  status: Optional[str] = None,
                  record_id: Optional[str] = None,
                  session_id: Optional[str] = None,
                  min_grade: Optional[str] = None,
                  cluster_key: Optional[str] = None) -> dict:
        """线索库查询：类型/等级/复核状态/原文记录过滤 + 关键词搜索
        （evidence/type/direction LIKE）+ 分页。排序：线索可信度（高→低），同级按方向内序号。

        `session_id` 筛出某一条分析会话产出的线索：它随线索写入 extra，用来把
        「这次研判发现的」与「线索库里已有的」分开——复核时二者含义不同，前者是
        本轮结论，后者是可用来印证的材料。
        返回 {total, clues:[dict]}。"""
        with self._lock:
            where, args = [], []
            if clue_type:
                where.append("type=?")
                args.append(clue_type)
            if grade:
                where.append("evidence_grade=?")
                args.append(grade)
            if status:
                where.append("COALESCE(status,'draft')=?")
                args.append(status)
            if record_id:
                # record_ids 是 JSON 数组文本；按带引号的完整 id 匹配，避免子串误命中。
                where.append("record_ids LIKE ?")
                args.append(f"%{json.dumps(str(record_id), ensure_ascii=False)}%")
            if session_id:
                # extra 是 JSON 文本；按带引号的键值对匹配，避免子串误命中。
                where.append("extra LIKE ?")
                args.append(f'%"session_id": {json.dumps(str(session_id), ensure_ascii=False)}%')
            if min_grade:
                # 五维分级过滤（extra.quality_grade，闸门2 入库口计算）。
                # AB = 推送候选（A 或 B），与前端 TIER_PUSH 同口径。
                grades = ("A", "B") if str(min_grade).upper() == "AB" else (str(min_grade).upper(),)
                marks = ",".join("?" * len(grades))
                where.append(
                    f"COALESCE(json_extract(extra,'$.quality_grade'),'') IN ({marks})")
                args.extend(grades)
            if cluster_key:
                where.append("json_extract(extra,'$.cluster_key') = ?")
                args.append(str(cluster_key))
            if q:
                like = f"%{_escape_like(str(q))}%"
                where.append("(evidence LIKE ? OR type LIKE ? OR direction LIKE ?)")
                args.extend([like, like, like])
            wsql = (" WHERE " + " AND ".join(where)) if where else ""
            total = self._conn.execute(
                f"SELECT COUNT(*) FROM clues{wsql}", args).fetchone()[0]
            rows = self._conn.execute(
                f"SELECT id,direction,type,evidence,source,record_ids,evidence_grade,"
                f"evidence_reliability,extra,seq,created_at,status FROM clues{wsql} "
                f"ORDER BY {self._CLUE_GRADE_ORDER}, seq, id LIMIT ? OFFSET ?",
                args + [max(1, int(limit)), max(0, int(offset))]).fetchall()
        return {"total": total, "clues": [self._clue_from_row(r) for r in rows]}

    def clue_apps(self, clue_ids: list) -> dict:
        """线索 → 其引用记录所属的聊天应用（B040006 → 显示名），跨应用印证用。

        对每个线索抽 record_ids 的首尾各 20 条（单线索几十条引用通常同属一两个
        应用，抽样足够且覆盖最早与最晚的来源），批量查 records 的 App 码并解析
        显示名。返回 {线索id: [应用名…]}，按引用次数降序去重；查不到记录的线索
        不在结果里。"""
        ids = []
        for cid in clue_ids or []:
            try:
                n = int(cid)
            except Exception:
                continue
            if n > 0 and n not in ids:
                ids.append(n)
        if not ids:
            return {}
        with self._lock:
            marks = ",".join("?" * len(ids))
            rows = self._conn.execute(
                f"SELECT id, record_ids FROM clues WHERE id IN ({marks})", ids).fetchall()
        by_id = {}
        for cid, rj in rows:
            try:
                rids = json.loads(rj or "[]")
            except Exception:
                rids = []
            by_id[int(cid)] = [str(r) for r in rids if str(r)][:40]
        # 一次取全部被引记录的应用码：逐线索查库在 200 条线索上要发 200 条
        # 语句、重复读同一批记录（实测 50ms，是线索页第二大开销）。这里先
        # 去重再分批，语句数从「线索数」降到「引用数/900」。
        samples = {}
        wanted = []
        seen_ids = set()
        for cid, rids in by_id.items():
            if not rids:
                continue
            sample = rids[:20] + (rids[-20:] if len(rids) > 40 else [])
            samples[cid] = sample
            for rid in sample:
                if rid not in seen_ids:
                    seen_ids.add(rid)
                    wanted.append(rid)
        if not wanted:
            return {}
        code_of = {}
        with self._lock:
            for i in range(0, len(wanted), 900):
                chunk = wanted[i:i + 900]
                ph = ",".join("?" * len(chunk))
                for rid, code in self._conn.execute(
                        "SELECT id, json_extract(col_values,'$.B040006') FROM records "
                        f"WHERE id IN ({ph})", chunk).fetchall():
                    text = str(code or "").strip()
                    if text:
                        code_of[rid] = text
        out: dict = {}
        for cid, sample in samples.items():
            apps: dict = {}
            for rid in sample:
                code = code_of.get(rid)
                if code:
                    apps[code] = apps.get(code, 0) + 1
            if not apps:
                continue
            names = [self.chat_app_name(code) for code, _ in
                     sorted(apps.items(), key=lambda kv: -kv[1]) if code]
            seen, uniq = set(), []
            for name in names:
                if name and name not in seen:
                    seen.add(name)
                    uniq.append(name)
            if uniq:
                out[cid] = uniq
        return out

    def get_clues_by_ids(self, clue_ids: list) -> list:
        """按 id 批量取线索，保持调用方给定的顺序；缺失的 id 被跳过。"""
        ids = [int(c) for c in (clue_ids or []) if str(c).strip().isdigit()]
        if not ids:
            return []
        marks = ",".join("?" * len(ids))
        with self._lock:
            rows = self._conn.execute(
                f"SELECT id,direction,type,evidence,source,record_ids,evidence_grade,"
                f"evidence_reliability,extra,seq,created_at,status FROM clues "
                f"WHERE id IN ({marks})", ids).fetchall()
        by_id = {int(r[0]): self._clue_from_row(r) for r in rows}
        return [by_id[i] for i in ids if i in by_id]

    def find_duplicate(self, finding: dict) -> dict:
        """三级判重：提交前查同一发现是否已在库里。

        T1 精确：同方向+类型+evidence 归一全同 → 同一条交了两遍（重复点击/
        换措辞重交），直接复用已有行，零信息增量不入库。
        T2 同锚同型：record_ids 集合相等且类型相同 → 同一批证据得到同一结论，
        也算纯重复（「安装 Telegram」被两个方向各写一条就是这种）。
        T3 近重复：同类型且锚点 Jaccard≥0.6 → 不拒，照常入库但打 near_dup
        标记，由展示层折叠；可能确实是补充视角，合并权留给人工复核。

        返回 {"level": "exact"|"anchor"|"near", "clue": 已有线索dict} 或 None。
        只读不写；T1/T2 的「复用」由 insert_clue 执行。
        """
        f = finding or {}
        clue_type = str(f.get("type") or "")
        if not clue_type:
            return None
        new_ids = {str(r) for r in (f.get("record_ids") or []) if str(r)}
        with self._lock:
            rows = self._conn.execute(
                "SELECT id,direction,type,evidence,source,record_ids,evidence_grade,"
                "evidence_reliability,extra,seq,created_at,status FROM clues "
                "WHERE type=?", (clue_type,)).fetchall()
        identity = _clue_identity(str(f.get("direction") or ""), clue_type,
                                  str(f.get("evidence") or ""), new_ids)
        best = None
        for row in rows:
            existing = self._clue_from_row(row)
            same_dir = str(existing.get("direction") or "") == str(f.get("direction") or "")
            if same_dir and _clue_identity(existing.get("direction"), existing.get("type"),
                                           existing.get("evidence"),
                                           existing.get("record_ids")) == identity:
                return {"level": "exact", "clue": existing}
            old_ids = {str(r) for r in (existing.get("record_ids") or []) if str(r)}
            if new_ids and old_ids and new_ids == old_ids:
                return {"level": "anchor", "clue": existing}
            if new_ids and old_ids:
                inter = len(new_ids & old_ids)
                jac = inter / len(new_ids | old_ids)
                if jac >= 0.6 and (best is None or jac > best[0]):
                    best = (jac, existing)
        if best is not None:
            return {"level": "near", "clue": best[1]}
        return None

    def insert_clue(self, finding: dict) -> dict:
        """写入一条人工/模型提交的线索（不参与方向级全量校准），返回落库后的线索。

        与 save_clues 的区别：只追加、绝不删除既有线索，因此不会被后续自主分析
        的方向校准覆盖。direction 由提交方给出（会话 Agent 传「Agent 研判」，
        人工录入缺省为「模型研判」），以便线索库区分来源。
        判重（find_duplicate）：T1 精确 / T2 同锚同型 → 不新增行，返回已有线索
        （幂等语义，调用方拿 duplicate 标记自行决定如何回话）；T3 近重复 → 照常
        入库，extra 打 near_dup + dup_of，由展示层折叠。"""
        f = dict(finding or {})
        f.setdefault("direction", "模型研判")
        # 判重→插入必须在同一把锁内原子完成：find_duplicate 的 SELECT 只锁自己
        # 那一小段，若整体不持锁，并发双插（会话 Agent 与批跑同任务同时提交）可
        # 同时通过判重后各插一条，幂等语义失效。RLock 可重入：find_duplicate/
        # _clue_record_counts 内部再加锁是安全的。
        with self._lock:
            dup = self.find_duplicate(f)
            if dup is not None and dup["level"] in ("exact", "anchor"):
                existing = dict(dup["clue"])
                existing["duplicate"] = dup["level"]
                return existing
            if dup is not None and dup["level"] == "near":
                flags = list(f.get("quality_flags") or [])
                if "near_dup" not in flags:
                    flags.append("near_dup")
                f["quality_flags"] = flags
                f["dup_of"] = int(dup["clue"].get("id") or 0)
            # 单条追加也要算独立性：会话 Agent 是一条一条提交的，一个检材里能提交
            # 几十条都引同一条聊天记录。取「同方向记录→引用条数」并含本条，
            # 与方向级重写用同一份统计口径。
            counts = self._clue_record_counts(str(f.get("direction") or ""))
            row = self._clue_row(f, 0, counts)
            cur = self._conn.execute(
                "INSERT INTO clues(direction,type,evidence,source,record_ids,"
                "evidence_grade,evidence_reliability,extra,seq,created_at,status) "
                "VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                row + (str(f.get("status") or "draft"),))
            self._conn.commit()
            clue_id = int(cur.lastrowid)
            rows = self._conn.execute(
                "SELECT id,direction,type,evidence,source,record_ids,evidence_grade,"
                "evidence_reliability,extra,seq,created_at,status FROM clues WHERE id=?",
                (clue_id,)).fetchall()
        return self._clue_from_row(rows[0])

    def set_clue_status(self, clue_id: int, status: str) -> Optional[dict]:
        """更新一条线索的人工复核状态；线索不存在时返回 None。"""
        with self._lock:
            cur = self._conn.execute(
                "UPDATE clues SET status=? WHERE id=?", (status, int(clue_id)))
            self._conn.commit()
            if cur.rowcount == 0:
                return None
            rows = self._conn.execute(
                "SELECT id,direction,type,evidence,source,record_ids,evidence_grade,"
                "evidence_reliability,extra,seq,created_at,status FROM clues WHERE id=?",
                (int(clue_id),)).fetchall()
        return self._clue_from_row(rows[0])

    # ------------------------------------------------------------------
    # 线索更正/软废弃（11.12 P0）：研判模型发现已入库线索有误时，允许在
    # 留痕的前提下更正或作废——此前模型只能「另落一条更正版 + 报告里声明
    # 旧 id 作废」，错误线索永远留在库/链/报告里误导读者。
    # 纪律：物理删除被禁止（取证留痕）；所有变更写 extra.revision_history。
    # ------------------------------------------------------------------

    _CLUE_UPDATABLE_FIELDS = (
        # (extra 内键, 要求非空)。七何要素与定性可改；type/evidence 改动
        # 影响判重与闸门，走全量字段语义（evidence 变了就是新证据表述，
        # 必须整条重写而不是缝补）。
        ("who", True), ("what", True), ("violation", True),
        ("when", False), ("where", False), ("with_whom", False), ("how", False),
        ("suspicion", False), ("rationale", False), ("narrative", False),
    )

    def update_clue(self, clue_id: int, changes: dict, reason: str,
                    actor: str = "agent") -> tuple[Optional[dict], list]:
        """更正一条线索的内容要素，返回 (更新后线索, 拒绝字段列表)。

        changes 只接受 _CLUE_UPDATABLE_FIELDS 里的键；未知键进拒绝列表
        （调用方把它回给模型，而不是静默丢弃）。reason 必填（调用方已校验），
        与变更前值一起写进 extra.revision_history——每次更正都是一条
        {at, actor, reason, fields: {key: {from, to}}} 记录，可追溯。
        已废弃（extra.retired）的线索禁止内容更正：先恢复才能改。
        """
        rejected: list[str] = []
        clean: dict[str, str] = {}
        for key, value in (changes or {}).items():
            if not any(key == f[0] for f in self._CLUE_UPDATABLE_FIELDS):
                rejected.append(str(key))
                continue
            text = str(value or "").strip()
            if text:
                clean[key] = text
            elif any(key == f[0] and f[1] for f in self._CLUE_UPDATABLE_FIELDS):
                rejected.append(str(key))  # 必填字段不允许清空
        if not clean:
            return None, rejected or ["(no updatable fields provided)"]
        with self._lock:
            rows = self._conn.execute(
                "SELECT id,extra FROM clues WHERE id=?", (int(clue_id),)).fetchone()
            if rows is None:
                return None, rejected
            try:
                extra = json.loads(rows[1] or "{}")
                if not isinstance(extra, dict):
                    extra = {}
            except Exception:
                extra = {}
            if extra.get("retired"):
                return None, rejected + ["(clue retired; restore first)"]
            # 落库：extra 与 evidence 列分开——七何/定性在 extra（JSON 合并），
            # rationale 映射到 reasoning 语义仍存 extra，evidence 本体不在
            # 可改字段里（要改证据表述请 retire 后重落，保证引用闸门一致性）。
            fields_log: dict[str, dict] = {}
            for key, value in clean.items():
                old = extra.get(key)
                if old != value:
                    fields_log[key] = {"from": str(old or ""), "to": value}
                extra[key] = value
            if not fields_log:
                out = self.get_clues_by_ids([int(clue_id)])
                return (out[0] if out else None), rejected
            history = list(extra.get("revision_history") or [])
            history.append({
                "at": time.strftime("%Y-%m-%d %H:%M:%S"),
                "actor": str(actor or "agent"),
                "reason": str(reason or "")[:300],
                "fields": fields_log,
            })
            extra["revision_history"] = history[-20:]  # 防无限膨胀
            self._conn.execute(
                "UPDATE clues SET extra=? WHERE id=?",
                (json.dumps(extra, ensure_ascii=False), int(clue_id)))
            self._conn.commit()
        out = self.get_clues_by_ids([int(clue_id)])
        return (out[0] if out else None), rejected

    def retire_clue(self, clue_id: int, reason: str,
                    superseded_by: int = 0, actor: str = "agent") -> Optional[dict]:
        """软废弃一条线索：不物理删，extra.retired 记录理由与替代线索 id。

        废弃后：get_clues 默认仍返回（前端灰态展示「已作废」），build_chain
        与报告导出按 retired 过滤（bridge 层负责）；restore 用 retire_clue
        传 reason='(restore)' 撤销。"""
        with self._lock:
            rows = self._conn.execute(
                "SELECT id,extra FROM clues WHERE id=?", (int(clue_id),)).fetchone()
            if rows is None:
                return None
            try:
                extra = json.loads(rows[1] or "{}")
                if not isinstance(extra, dict):
                    extra = {}
            except Exception:
                extra = {}
            restore = str(reason or "").strip() == "(restore)"
            history = list(extra.get("revision_history") or [])
            history.append({
                "at": time.strftime("%Y-%m-%d %H:%M:%S"),
                "actor": str(actor or "agent"),
                "action": "restore" if restore else "retire",
                "reason": "" if restore else str(reason or "")[:300],
                "superseded_by": int(superseded_by or 0) or None,
            })
            extra["revision_history"] = history[-20:]
            if restore:
                extra.pop("retired", None)
                extra.pop("retired_at", None)
                extra.pop("superseded_by", None)
            else:
                extra["retired"] = True
                extra["retired_at"] = time.strftime("%Y-%m-%d %H:%M:%S")
                if superseded_by:
                    extra["superseded_by"] = int(superseded_by)
            self._conn.execute(
                "UPDATE clues SET extra=? WHERE id=?",
                (json.dumps(extra, ensure_ascii=False), int(clue_id)))
            self._conn.commit()
        out = self.get_clues_by_ids([int(clue_id)])
        return out[0] if out else None

    @staticmethod
    def _chain_from_row(r: tuple) -> dict:
        """event_chains 行 → dict（JSON 列反序列化，解析失败降级为空值）。"""
        def arr(idx):
            try:
                value = json.loads(r[idx] or "[]")
            except Exception:
                return []
            return value if isinstance(value, list) else []

        return {
            "chain_id": r[0], "title": r[1] or "", "summary": r[2] or "",
            "persons": arr(3), "locations": arr(4),
            "time_start": r[5] or "", "time_end": r[6] or "",
            "actions": arr(7), "clue_ids": arr(8), "nodes": arr(9), "links": arr(10),
            "corroborating_sources": arr(11), "confidence": r[12] or "",
            "created_at": r[13] or "", "updated_at": r[14] or "",
            "stages": arr(15),
        }

    _CHAIN_COLS = ("id,title,summary,persons,locations,time_start,time_end,"
                   "actions,clue_ids,nodes,links,corroborating_sources,"
                   "confidence,created_at,updated_at,stages")

    def save_chain(self, chain: dict) -> dict:
        """新增或覆盖一条事件链（同 id 覆盖），返回落库后的链。"""
        c = dict(chain or {})
        chain_id = str(c.get("chain_id") or c.get("id") or "")
        if not chain_id:
            raise ValueError("chain_id is required")
        now = time.strftime("%Y-%m-%d %H:%M:%S")
        values = (
            chain_id,
            str(c.get("title") or "")[:200],
            str(c.get("summary") or ""),
            json.dumps(c.get("persons") or [], ensure_ascii=False),
            json.dumps(c.get("locations") or [], ensure_ascii=False),
            str(c.get("time_start") or ""),
            str(c.get("time_end") or ""),
            json.dumps(c.get("actions") or [], ensure_ascii=False),
            json.dumps(c.get("clue_ids") or [], ensure_ascii=False),
            json.dumps(c.get("nodes") or [], ensure_ascii=False),
            json.dumps(c.get("links") or [], ensure_ascii=False),
            json.dumps(c.get("corroborating_sources") or [], ensure_ascii=False),
            str(c.get("confidence") or ""),
            str(c.get("created_at") or now),
            now,
            json.dumps(c.get("stages") or [], ensure_ascii=False),
        )
        with self._lock:
            self._conn.execute(
                f"INSERT OR REPLACE INTO event_chains({self._CHAIN_COLS}) "
                f"VALUES({','.join('?' * len(values))})", values)
            self._conn.commit()
            row = self._conn.execute(
                f"SELECT {self._CHAIN_COLS} FROM event_chains WHERE id=?",
                (chain_id,)).fetchone()
        return self._chain_from_row(row)

    def get_chain(self, chain_id: str) -> Optional[dict]:
        """按 id 取一条事件链；不存在时返回 None。"""
        with self._lock:
            row = self._conn.execute(
                f"SELECT {self._CHAIN_COLS} FROM event_chains WHERE id=?",
                (str(chain_id),)).fetchone()
        return self._chain_from_row(row) if row else None

    def query_chains(self, q: Optional[str] = None, limit: int = 50,
                     offset: int = 0, slim: bool = False) -> dict:
        """事件链列表（标题/摘要/人员关键词过滤），新的在前。

        slim=True 返回列表视图投影：丢 links/actions（页面前端从不渲染），
        nodes 只留 kind/label/证据计数。persons/locations/corroborating_sources
        是几十个短字符串，事件链卡直接渲染它们，保留（2026-11 审查 C1：
        之前被误剥导致卡面「人员/地点/互证模块」三行恒空）。
        实测一份 62 链的库 1.35MB → 约 60KB；报告/导出等需要完整
        锚点的消费方传 slim=False。
        """
        where, args = [], []
        if q:
            like = f"%{_escape_like(str(q))}%"
            where.append("(title LIKE ? OR summary LIKE ? OR persons LIKE ? OR actions LIKE ?)")
            args.extend([like, like, like, like])
        wsql = (" WHERE " + " AND ".join(where)) if where else ""
        with self._lock:
            total = self._conn.execute(
                f"SELECT COUNT(*) FROM event_chains{wsql}", args).fetchone()[0]
            rows = self._conn.execute(
                f"SELECT {self._CHAIN_COLS} FROM event_chains{wsql} "
                f"ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?",
                args + [max(1, int(limit)), max(0, int(offset))]).fetchall()
        chains = [self._chain_from_row(r) for r in rows]
        if slim:
            chains = [self._chain_slim(c) for c in chains]
        return {"total": total, "chains": chains}

    @staticmethod
    def _chain_slim(chain: dict) -> dict:
        """列表视图投影：前端只渲染标题/摘要/人员/地点/时间/置信度/节点标签/互证。"""
        nodes = []
        for node in chain.get("nodes") or []:
            if not isinstance(node, dict):
                continue
            nodes.append({
                "kind": node.get("kind") or "",
                "label": node.get("label") or "",
                "record_count": len(node.get("record_ids") or []),
            })
        # clue_ids 只留整数 id（几十个短整数，体积可忽略）：事件还原的「脉络」
        # 要按线索时间排，只有计数排不出来，得拿到 id 再去 clueRefs 补水。
        clue_ids = []
        for value in chain.get("clue_ids") or []:
            try:
                clue_ids.append(int(value))
            except (TypeError, ValueError):
                continue
        return {
            "chain_id": chain.get("chain_id"), "title": chain.get("title") or "",
            "summary": chain.get("summary") or "",
            "persons": chain.get("persons") or [],
            "locations": chain.get("locations") or [],
            "corroborating_sources": chain.get("corroborating_sources") or [],
            "time_start": chain.get("time_start") or "", "time_end": chain.get("time_end") or "",
            "confidence": chain.get("confidence") or "",
            "created_at": chain.get("created_at") or "", "updated_at": chain.get("updated_at") or "",
            "clue_count": len(clue_ids),
            "clue_ids": clue_ids,
            "node_count": len(chain.get("nodes") or []),
            "nodes": nodes,
            # 阶段体积小（标题+id 数组），事件还原卡直接用它渲染阶段化脉络，
            # 不留的话 slim 投影一过前端就只剩平铺回退了。
            "stages": chain.get("stages") or [],
        }

    def get_clue_type_groups(self) -> list:
        """类型分组计数（前端标签页）：[{type, count, directions:[方向名…]}]，按数量降序。
        注意：不随等级/关键词筛选联动（标签页是类型导航），筛选由 get_clues 承担。"""
        with self._lock:
            rows = self._conn.execute(
                "SELECT COALESCE(NULLIF(type,''),'未分类') AS t, direction, COUNT(*) "
                "FROM clues GROUP BY t, direction").fetchall()
        merged: dict = {}
        for t, d, c in rows:
            g = merged.setdefault(t, {"type": t, "count": 0, "directions": []})
            g["count"] += c
            if d and d not in g["directions"]:
                g["directions"].append(d)
        return sorted(merged.values(), key=lambda g: -g["count"])

    def _safe_pragma(self, sql: str, why: str = "") -> bool:
        """执行连接级 PRAGMA，任何情况下都不向上抛异常（失败只告警并沿用当前模式）。

        为什么需要它：Python sqlite3 的 legacy 隐式事务（isolation_level=''）在第一条
        DML 之后就会开启事务，而 SQLite 明确禁止在事务内切换 synchronous / journal_mode
        （抛 "Safety level may not be changed inside a transaction"）。ingest 里的
        `INSERT OR REPLACE INTO modules`、clear_first 的 DELETE 都会开事务，一旦收尾路径
        出现「缓冲区为空、无明细行可落」的情况（0 数据行的空模块在真实 BCP 包里很常见），
        事务就悬挂未提交，此时再切 synchronous 必然抛错，异常一路透到 bridge，整个证据包
        解析失败、任务目录被清掉——一次性能优化项失败毁掉全部取证结果，代价完全不成比例。

        故这里先 commit 收尾未提交的写入再切换：无实际写入时 commit 是空操作，安全；
        **绝不能 rollback**，否则会把刚写进去的 modules 行（以及 clear_first 的语义）丢掉。
        这些 pragma 只是批量入库的性能优化（关 fsync / 内存日志 / 大页缓存），失败就以
        当前模式继续入库，取证功能与数据口径不受影响——与 ingest 开头 journal_mode 那段
        注释是同一个思路。

        返回 True 表示已按目标模式生效；False 表示沿用当前模式（调用方无需处理）。
        """
        try:
            if self._conn.in_transaction:
                self._conn.commit()
            self._conn.execute(sql)
            return True
        except Exception as e:  # noqa: BLE001
            logger.warning(
                f"任务 {self.task_id} 设置 {sql}{('（' + why + '）') if why else ''} "
                f"失败，以当前模式继续: {e}")
            return False

    def restore_journal_mode(self) -> None:
        """把连接从「批量入库模式」（MEMORY 日志 / synchronous=OFF）恢复成常规 WAL。

        为什么单独抽成方法：`_ingest_files` 是**逐文件**调用 `ingest`（59 个文件的包
        就是 59 次），而每次切回 WAL 都要把 MEMORY 回滚日志合并回主库。59 次来回在
        P0-0 的 stage_ms 里量出来是 `store.tail` 1.4 s（占 store 8.9%）纯浪费——整包
        只需要恢复一次。现在循环内传 `restore_journal=False`，由 `_ingest_files` 在
        `finally` 里调用本方法一次。

        **恢复必须发生在 finally**：漏调或失败 = 库长期滞留 MEMORY 模式，进程崩溃/
        断电时已提交事务全部丢失。所以本方法不做"是否还需要恢复"的猜测（重复调用是
        幂等的：已是 WAL 时 journal_mode 切换是空操作），也绝不吞掉失败——三通道
        告警（logger.error + stderr + kv_meta 标记）一条都不能少。
        """
        # 恢复常规写安全配置（切换失败只告警，不影响已入库数据）
        self._safe_pragma("PRAGMA synchronous=NORMAL", "恢复常规写安全")
        try:
            # 事务内禁止切换 journal_mode（同样抛 "Safety level may not be changed inside
            # a transaction"）。execute 前先兜一次 in_transaction 收尾：若上一行 synchronous
            # 切换本身就失败（助手只告警不抛），事务可能仍悬挂，此时直接切换会被误判成
            # 「WAL 恢复失败」而打出数据完整性告警。此处**不**复用 _safe_pragma——WAL 恢复
            # 失败必须醒目上报（logger.error + stderr + kv_meta），不能像性能 pragma 那样吞掉。
            if self._conn.in_transaction:
                self._conn.commit()
            self._conn.execute("PRAGMA journal_mode=WAL")
        except Exception as e:  # noqa: BLE001
            # WAL 恢复失败 = 库长期滞留 MEMORY 模式：进程崩溃/断电时已提交事务
            # 全部丢失（无回滚日志）。取证场景这是数据完整性底线，必须醒目——
            # 只写 logger.warning 会被淹没在入库日志里，打到 stderr 并入库一条
            # 自述告警到 kv_meta，前端 stats/列表能看到「本库非 WAL」的提示。
            import sys
            msg = (f"任务 {self.task_id} 恢复 journal_mode=WAL 失败，"
                   f"库仍处 MEMORY 模式（进程崩溃将丢失已提交数据）: {e}")
            logger.error(msg)
            print(f"[BCP-WAL-ALERT] {msg}", file=sys.stderr, flush=True)
            try:
                # kv_meta 是惰性建表的（见 save_deepdive_log 的
                # CREATE TABLE IF NOT EXISTS），此前这里直接 INSERT，于是在「新建库首次
                # 入库」——恰恰是最该被看见的场景——必抛 no such table: kv_meta，又被
                # 下面的 except 静默吞掉，三通道里「前端可见的告警标记」这条彻底失效。
                # 故先按同一份 DDL 建表再写。DDL 不进 Python sqlite3 的隐式事务
                # （它只对 DML 发 BEGIN），不会给收尾制造悬挂事务。
                self._conn.execute(
                    "CREATE TABLE IF NOT EXISTS kv_meta (key TEXT PRIMARY KEY, value TEXT)")
                self._conn.execute(
                    "INSERT OR REPLACE INTO kv_meta(key, value) VALUES('wal_restore_failed', ?)",
                    (f"{time.strftime('%Y-%m-%d %H:%M:%S')} {e}",))
                self._conn.commit()
            except Exception as e2:  # noqa: BLE001
                # 原本这里静默 pass，正是缺陷藏这么久的原因。仍然只告警不抛：
                # 告警标记写失败不能反过来让已入库的数据「解析失败」。
                logger.warning(f"写入 WAL 告警标记失败（不影响入库）: {e2}")

    def ingest(self, stats_list: list, archive_key: str = "", clear_first: bool = True,
               file_seq_offset: int = 0, timing: dict | None = None,
               restore_journal: bool = True):
        """把所有 FullDatasetStats 落库。stats 之间按 file_seq 区分（同模块码多文件）。

        分批提交：每累计 BATCH_SIZE 行 commit 一次，避免「全部文件塞进一个大事务」导致
        journal_mode=MEMORY 的回滚日志随事务无限增长、大表（百万行级）入库内存峰值失控。
        取证可接受：库为解析产物，损坏可重建，原始 BCP 包不受影响。

        ``timing``（可选，累加毫秒）：传 dict 时回填 head/rows/exec/commit/tail/conv。
        `rows` 是**纯 Python 行循环**（已扣掉 flush 内的 executemany 与 commit），
        与 exec（三表 executemany）/ commit 分开记——104k 行的包 store 段要 15.8 s，
        到底是 json.dumps/实体归一这些 Python 活慢，还是 FTS+索引维护的 DB 写入慢，
        只有分开才答得上来。不传则一个 time.monotonic() 也不多调（`_mark` 直接返回）。

        ``restore_journal=False`` 表示本次不恢复 WAL / 同步档位，由调用方在整批入库
        结束后调 `restore_journal_mode()` 一次（逐文件入库时 59 个文件就有 59 次
        无谓的 MEMORY→WAL 合并，见该方法注释）。**调用方必须保证在 finally 里恢复**。
        """
        def _mark(slot: str, since: float) -> None:
            if timing is not None:
                timing[slot] = int(timing.get(slot, 0)) + int((time.monotonic() - since) * 1000)

        # ---- 批量加载优化：关 fsync + 内存日志 + 大页缓存 ----
        _t_head = time.monotonic()
        # journal_mode 切换需数据库排他锁：并发入库/残留 -shm 时会抛
        # "database is locked"。这里只是性能优化，失败应降级继续（仍以 WAL 入库），
        # 绝不能让整个解析入库挂掉——故单独吞掉异常仅告警。
        # 四个 pragma 统一走 _safe_pragma：多文件包在同一个连接上连续入库，本次调用
        # 入口处连接可能还残留上一次 ingest 的未提交写入；裸 execute 会直接抛
        # "Safety level may not be changed inside a transaction" 而整包失败。
        self._safe_pragma("PRAGMA journal_mode=MEMORY", "内存回滚日志，加速批量入库")
        self._safe_pragma("PRAGMA synchronous=OFF", "批量入库关 fsync")
        self._safe_pragma("PRAGMA temp_store=MEMORY", "临时表走内存")
        # 200MB 页缓存只在「本连接正在批量入库」期间存在，收尾**不需要**恢复：
        # cache_size 是连接级属性（不落库），而 ingest 的唯一调用方
        # `_ingest_files` 用的是临时 RecordStore，finally 里就 close 了。
        # 2026-12-02 实测（.analysis/p0_7/probe_cache.py）：ingest 中该连接
        # cache_size=-200000、进程 RSS 178MB；close 后回落到 48MB；重开新连接
        # 与 8 个常驻查询 store 一律 -2000（2MB），常驻 8 库 RSS 66MB。
        # 所以「每个常驻连接长期持有 200MB」不成立，别照旧方案在这里补
        # PRAGMA cache_size=-20000——那只会让多文件包在文件之间白缩一次缓存。
        # 唯一需要恢复档位的场景：将来把 ingest 挪到 `_store()` 的常驻连接上。
        self._safe_pragma("PRAGMA cache_size=-200000", "约 200MB 页缓存")
        # 未提交写入标记：modules 的 INSERT、clear_first 的 DELETE、FTS 清空都是 DML，
        # 执行即隐式开启事务。若本批最后没有明细行可落（0 数据行的空模块——真实 BCP 包里
        # 很常见），_flush() 会因「缓冲区为空」提前 return 而不提交，事务悬挂到 ingest 出口，
        # 紧接着恢复 synchronous 就抛 "Safety level may not be changed inside a transaction"，
        # 整个包解析失败。故用此标记记账：任何写操作后置位，_flush 的提前 return 条件改为
        # 「缓冲区为空**且**无未提交写入」，并在真提交后清零，保证走到出口时事务必已提交。
        dirty = False
        # 清理旧数据：clear_first=True（首次/全量重入）时清空；逐文件追加入库时传 False，
        # 避免覆盖已入库的其它文件数据。
        if clear_first:
            self._conn.execute("DELETE FROM records")
            self._conn.execute("DELETE FROM modules")
            self._conn.execute("DELETE FROM entities")
            self._conn.execute("DELETE FROM chat_conversations")
            self._conn.execute("DELETE FROM chat_unattributed")
            # 计数物化表同步清空：records 已清，残留物化行会让读侧 SUM 校验
            # 永远不过（每次都白白回退 GROUP BY）。表已由 _create_tables 幂等建好。
            self._conn.execute("DELETE FROM module_stats")
            # kv_meta 是惰性建表的（见 save_deepdive_log）：新建库首次入库时它还不存在，
            # 直接 DELETE 会抛 no such table，把整个解析带崩。先按同一份 DDL 建表。
            self._conn.execute(
                "CREATE TABLE IF NOT EXISTS kv_meta (key TEXT PRIMARY KEY, value TEXT)")
            self._conn.execute(
                "DELETE FROM kv_meta WHERE key IN (?, ?)",
                (CHAT_UNATTRIBUTED_MARK, CHAT_CONV_MODULES_MARK))
            dirty = True
            if self._fts_ok:
                try:
                    self._conn.execute("DELETE FROM records_fts")
                except Exception as e:
                    logger.warning(f"清空 records_fts 失败，停用 FTS 回退 LIKE: {e}")
                    self._fts_ok = False
        _mark("head", _t_head)
        # 聊天会话预聚合：行循环里顺带累积每会话统计，入库结束后一次性写入 chat_conversations，
        # 复用已有行循环零额外扫描，百万行聊天浏览从 30-60s 降到毫秒级。
        conv_accum: dict = {}
        # 进不了会话树的聊天行计数（对方账号/应用码为空）：同一行循环顺手累计，
        # 入库结束后写入 chat_unattributed。见 _chat_orphan_accumulate。
        orphan_accum: dict = {}
        # 本批入库触到的模块码（文件粒度收集）：收口时对这些模块重算 module_stats
        # 增量行。INSERT OR REPLACE 覆盖同 id 行的场景下纯增量 ±N 不可靠，重算最稳。
        module_touched: set[str] = set()
        # 行级分批缓冲：达 BATCH_SIZE 即落盘提交，控制单事务体量与内存峰值
        pending_rec = []
        pending_ent = []
        pending_fts = []
        total_flushed = 0
        # _flush 内部已计入 exec/commit 的毫秒累计；行循环槽位要把它扣掉，
        # 才能得到「纯 Python 逐行处理」的真实开销（见 timing 参数说明）。
        flush_ms = 0

        def _flush():
            """把缓冲的 records/entities/fts 写入并提交，释放内存与事务日志。

            提前 return 的条件必须是「缓冲区为空**且**无未提交写入」：只判缓冲区会在
            「本文件 0 行明细、但有 modules 的 INSERT」时跳过提交，留下悬挂事务（见上方
            dirty 的注释）。缓冲为空而 dirty 为真时，这里只做一次 commit——无新写入可提交，
            commit 仅收尾前序 DML，代价可忽略。
            """
            nonlocal total_flushed, dirty, flush_ms
            if not pending_rec and not pending_ent and not dirty:
                return
            _t_flush = time.monotonic()
            _t_exec = time.monotonic()
            if pending_ent:
                self._conn.executemany(
                    "INSERT INTO entities (value_norm, entity_type, module_code, file_seq, col_name, record_id) "
                    "VALUES (?, ?, ?, ?, ?, ?)", pending_ent)
            if pending_rec:
                self._conn.executemany(
                    "INSERT OR REPLACE INTO records "
                    "(id, module_code, file_seq, col_values, search_text, occur_ts, occur_local, time_col, deleted) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", pending_rec)
                # FTS 索引同步写入（仅 id + module_code + search_text，不含原始 col_values）
                if self._fts_ok:
                    try:
                        self._conn.executemany(
                            "INSERT INTO records_fts (id, module_code, search_text) VALUES (?, ?, ?)",
                            pending_fts)
                    except Exception as e:
                        logger.warning(f"写入 records_fts 失败，停用 FTS 回退 LIKE: {e}")
                        self._fts_ok = False
            _mark("exec", _t_exec)
            _t_commit = time.monotonic()
            self._conn.commit()
            _mark("commit", _t_commit)
            flush_ms += int((time.monotonic() - _t_flush) * 1000)
            dirty = False
            total_flushed += len(pending_rec)
            pending_rec.clear()
            pending_ent.clear()
            pending_fts.clear()

        # file_seq 必须是「该文件在任务全部文件中的全局序号」，与 analyzer/Agent 的
        # all_stats.index(stats) 一致，否则 record_id 会重复(INSERT OR REPLACE 覆盖丢数据)、
        # iter_module_rows 也读不回。逐文件入库时每次仅传 [stats]，故用 file_seq_offset 传全局 idx。
        _t_loop = time.monotonic()
        for _i, stats in enumerate(stats_list):
            file_seq = file_seq_offset + _i
            dataset_code = (getattr(stats, "dataset_code", "") or "").strip()
            # 模块码口径统一走 stats_module_code：GAB 声明优先，无声明才回退文件名
            module_code = stats_module_code(stats)
            module_touched.add(module_code)
            headers = list(getattr(stats, "headers", []) or [])

            # GAB 010015 字段 schema（无 XML 来源时为空串）
            gab_fields = getattr(stats, "gab_fields", None) or []
            schema_json = ""
            if gab_fields:
                schema_json = json.dumps(
                    {"dataset_code": dataset_code, "source": "GAB_ZIP_INDEX.xml", "fields": gab_fields},
                    ensure_ascii=False)

            # 模块概要
            self._conn.execute(
                "INSERT OR REPLACE INTO modules (module_code, file_seq, file_name, total_rows, columns, schema_json) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                (module_code, file_seq, getattr(stats, "file_name", ""),
                 getattr(stats, "total_rows", 0),
                 json.dumps(getattr(stats, "columns", []), ensure_ascii=False),
                 schema_json)
            )
            # 这行 INSERT 已隐式开启事务：本文件若 0 行明细，收尾时必须靠 dirty 触发 commit，
            # 否则事务悬挂到 ingest 出口，恢复 synchronous 时会抛错（见 dirty 的注释）。
            dirty = True

            # 全量明细行
            rows = getattr(stats, "full_rows", []) or []
            # 列清洗指令：每文件（stats）算一次，行循环内复用，避免逐行重复探测枚举字典
            col_meta = _build_col_cleanup(getattr(stats, "columns", []) or [])
            # 本模块的标识列名（is_id）：其值进入 entities 索引，供跨记录/跨任务实体串联
            id_cols = {name for name, m in col_meta.items() if m.get("is_id")}
            # 时间列（按列声明顺序）：入库时取首个可解析有效值作该记录「主事件时间」
            time_cols = [name for name, m in col_meta.items() if m.get("is_ts")]
            # 大包 FTS 降档检查点（文件粒度）：累计行数一旦越过阈值，关闭 FTS 写入。
            # 已写入的行不回删——检索层语义是「FTS 可用则用、不可用回退 LIKE」，
            # 部分 FTS 不影响正确性（MATCH 与 LIKE 的并集语义仍被 total/LIKE 主导），
            # 逐文件累计判定正好在「小包全建 / 大包早停」之间取得平衡。
            # （stats.total_rows 是解析器已给出的行数，不用逐行数。）
            if (FTS_MAX_INGEST_ROWS > 0 and self._fts_ok
                    and self._ingest_rows_seen + (getattr(stats, "total_rows", 0) or 0)
                    > FTS_MAX_INGEST_ROWS):
                self._fts_ok = False
                logger.info(
                    f"累计行数 {self._ingest_rows_seen}+{getattr(stats, 'total_rows', 0)} "
                    f"超过 FTS_MAX_INGEST_ROWS={FTS_MAX_INGEST_ROWS}，"
                    f"本任务停用 FTS 写入（检索自动回退 LIKE，实测等速）")
            self._ingest_rows_seen += (getattr(stats, "total_rows", 0) or 0)
            file_rows = 0
            for row_idx, row in enumerate(rows):
                rid = _record_id(archive_key, file_seq, row_idx, row)
                col_vals = {}
                for ci, cell in enumerate(row):
                    val = str(cell).strip() if cell is not None else ""
                    if ci < len(headers):
                        # 保留空值：可区分「列存在但该行空」与「无此列」，避免取证留痕丢失
                        col_vals[headers[ci]] = val
                        if headers[ci] in id_cols:
                            # 实体归一：开启时按类型（MAC/手机/身份证/IMEI/邮箱/账号）归一并打类型标签，
                            # 同一实体多种写法（横杠/空格/大小写/+86 前缀）归一为同一标准值；关闭时回退
                            # 旧行为（仅小写+去空白，类型标签为空）。空值一律不进索引，绝不臆造。
                            if ENTITY_NORM_ENABLED:
                                nv, etype = normalize_entity(val, headers[ci])
                            else:
                                nv, etype = _norm_entity(val), ""
                            if nv:
                                pending_ent.append(
                                    (nv, etype, module_code, file_seq, headers[ci], rid))
                search_text = build_search_text(col_vals, col_meta)
                # 主事件时间：按 time_cols 声明顺序取首个可解析的有效值（置零/空跳过）。
                # 仅依赖 col_meta 已标注的时间列，不臆造；无时则三列均为 NULL。
                occur_ts = None
                occur_local = None
                time_col = None
                try:
                    for _tc in time_cols:
                        _tv = col_vals.get(_tc, "")
                        if _tv and _tv not in _ZERO_TIME:
                            _ots = parse_time_robust(_tv)
                            if _ots is not None:
                                occur_ts = _ots
                                time_col = _tc
                                occur_local = format_ts(_ots) or None
                                break
                except Exception:
                    occur_ts = occur_local = time_col = None  # 时间解析异常不阻断入库
                pending_rec.append((rid, module_code, file_seq,
                                    json.dumps(col_vals, ensure_ascii=False),
                                    search_text, occur_ts, occur_local, time_col,
                                    _deleted_flag(col_vals)))
                if self._fts_ok:
                    pending_fts.append((rid, module_code, search_text))
                # 聊天会话预聚合：注册表里的聊天模块（020500/020600/030400），复用已解析的 col_vals 零额外 IO
                if module_code in CHAT_MODULES:
                    _app = str(col_vals.get("B040006") or "").strip()
                    # 本机账号同一维度必须落在 key 里：一部手机登过两个微信时，
                    # 两个账号可能有同名好友，只按 (app, module, peer) 聚合会把两人并成一个会话。
                    _own = str(col_vals.get("B040002") or "").strip()
                    _peer = str(col_vals.get(_CHAT_PEER_FIELD[module_code]) or "").strip()
                    # 先记账再决定进不进树：对方账号为空的行挂不到任何会话，
                    # 不记就等于静默消失（含撤回通知、转账提醒、已删除的群发消息）。
                    _chat_orphan_accumulate(orphan_accum, module_code, _app, _own, _peer,
                                            col_vals, occur_local)
                    if _app and _peer:
                        _ckey = (_app, _own, module_code, _peer)
                        g = conv_accum.get(_ckey)
                        if g is None:
                            g = conv_accum[_ckey] = {
                                "msg_count": 0, "img": 0, "voice": 0,
                                "video": 0, "del": 0,
                                "first": "", "last_body": "", "last": "",
                                "nick": "", "grp": ""}
                        g["msg_count"] += 1
                        _mt = str(col_vals.get("J050021") or "").strip()
                        if _mt == "02":
                            g["img"] += 1
                        elif _mt == "03":
                            g["voice"] += 1
                        elif _mt == "04":
                            g["video"] += 1
                        if str(col_vals.get("H010029") or "").strip() == "1":
                            g["del"] += 1
                        _ol = str(occur_local or "")[:16]
                        if _ol:
                            if not g["first"] or _ol < g["first"]:
                                g["first"] = _ol
                            if _ol > g["last"]:
                                g["last"] = _ol
                                g["last_body"] = str(col_vals.get("H040001") or "").strip()[:60]
                        if not g[_CHAT_NAME_SLOT[module_code]]:
                            g[_CHAT_NAME_SLOT[module_code]] = str(
                                col_vals.get(_CHAT_NAME_FIELD[module_code]) or "").strip()
                file_rows += 1
                # 行级分批提交：达 BATCH_SIZE 即落盘，控制单事务体量与内存峰值
                if len(pending_rec) >= BATCH_SIZE:
                    _flush()
            logger.info(f"落库完成: {module_code} (file_seq={file_seq}), {file_rows} 行")

        # 纯 Python 行循环 = 墙钟 − 已单独计入 exec/commit 的 flush 时间。
        # flush_ms 在这里清零：多文件包会在同一连接上多次调用 ingest，不归零
        # 会让第二个文件把第一个文件的 flush 时间重复扣掉。
        if timing is not None:
            timing["rows"] = (int(timing.get("rows", 0))
                              + int((time.monotonic() - _t_loop) * 1000) - flush_ms)
            flush_ms = 0

        _flush()  # 收尾剩余行（含「有写入无明细行」的场景，见 dirty 的注释）
        _t_tail = time.monotonic()
        # 逐文件入库时由调用方在整批结束后恢复一次（restore_journal=False），
        # 避免每个文件都把 MEMORY 日志合并回主库一次——59 个文件的包实测白付 1.4 s。
        if restore_journal:
            self.restore_journal_mode()
        logger.info(f"落库总计: {total_flushed} 行")
        _mark("tail", _t_tail)

        # 聊天会话物化表写入：把行循环累积的 conv_accum 批量写入 chat_conversations。
        # 新任务入库后即时可用，百万行聊天浏览从全表扫描降为物化表直查。
        # 逐文件追加入库时同一会话会跨多次 ingest 出现，必须累加而不是 REPLACE，
        # 否则后一个分片会覆盖前一个分片的统计（会话条数/首末时间失真）。
        if conv_accum:
            _t_conv = time.monotonic()
            try:
                self._conn.executemany(
                    "INSERT INTO chat_conversations "
                    "(app_code, owner_account, module_code, peer_account, peer_nickname, group_name, "
                    " msg_count, img_count, voice_count, video_count, deleted_count, "
                    " first_time, last_body, last_time) "
                    "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) "
                    "ON CONFLICT(app_code, owner_account, module_code, peer_account) DO UPDATE SET "
                    " peer_nickname = CASE WHEN chat_conversations.peer_nickname <> '' "
                    "   THEN chat_conversations.peer_nickname ELSE excluded.peer_nickname END, "
                    " group_name = CASE WHEN chat_conversations.group_name <> '' "
                    "   THEN chat_conversations.group_name ELSE excluded.group_name END, "
                    " msg_count = chat_conversations.msg_count + excluded.msg_count, "
                    " img_count = chat_conversations.img_count + excluded.img_count, "
                    " voice_count = chat_conversations.voice_count + excluded.voice_count, "
                    " video_count = chat_conversations.video_count + excluded.video_count, "
                    " deleted_count = chat_conversations.deleted_count + excluded.deleted_count, "
                    " first_time = CASE "
                    "   WHEN chat_conversations.first_time = '' THEN excluded.first_time "
                    "   WHEN excluded.first_time = '' THEN chat_conversations.first_time "
                    "   ELSE MIN(chat_conversations.first_time, excluded.first_time) END, "
                    " last_time = CASE "
                    "   WHEN chat_conversations.last_time = '' THEN excluded.last_time "
                    "   WHEN excluded.last_time = '' THEN chat_conversations.last_time "
                    "   ELSE MAX(chat_conversations.last_time, excluded.last_time) END, "
                    " last_body = CASE "
                    "   WHEN excluded.last_time = '' THEN chat_conversations.last_body "
                    "   WHEN chat_conversations.last_time = '' "
                    "     OR excluded.last_time >= chat_conversations.last_time "
                    "   THEN excluded.last_body ELSE chat_conversations.last_body END",
                    [(k[0], k[1], k[2], k[3], v["nick"], v["grp"],
                      v["msg_count"], v["img"], v["voice"], v["video"], v["del"],
                      v["first"], v["last_body"], v["last"])
                     for k, v in conv_accum.items()])
                self._conn.commit()
                logger.info(f"聊天会话物化表写入: {len(conv_accum)} 个会话")
            except Exception as e:
                logger.warning(f"chat_conversations 写入失败（不影响入库）: {e}")
            conv_accum.clear()
            _mark("conv", _t_conv)

        # 未归属聊天行计数写入。同包多文件是追加入库，所以用累加 UPSERT；
        # 首次/全量重入时 clear_first 已把表清空。写完落下回填标记：入库产出的
        # 表已是最新，首次访问不必再扫一遍 records。
        if orphan_accum:
            _t_orphan = time.monotonic()
            try:
                self._write_chat_unattributed(orphan_accum)
                self._conn.commit()
                # 逐文件入库时每个带聊天行的文件都会走到这里（59 个文件 = 59 行），
                # 所以不打 INFO；会话物化那条只在首个文件打，口径不同。
                logger.debug(f"聊天未归属统计写入: {len(orphan_accum)} 个 模块×应用")
            except Exception as e:
                logger.warning(f"chat_unattributed 写入失败（不影响入库）: {e}")
            orphan_accum.clear()
            _mark("conv", _t_orphan)

        # 计数物化表增量维护：对本批触到的模块逐个重算（覆盖索引单模块 COUNT
        # 毫秒级）。clear_first 时表已随 records 一起清空，这里只写本批模块行，
        # 物化表从入库起就与 records 一致，首读即可命中快路径、无需等后台回填。
        # 失败只告警不影响入库——读侧 SUM 校验兜底回退 GROUP BY 老路径。
        if module_touched:
            _t_ms = time.monotonic()
            refresh_module_stats_for(self._conn, module_touched)
            try:
                self._conn.commit()
            except Exception as e:
                logger.warning(f"module_stats 增量维护 commit 失败（不影响入库）: {e}")
            module_touched.clear()
            _mark("mstats", _t_ms)

        # 物化表覆盖标记：行循环按注册表全模块聚合，所以首个文件（清库重建）入库
        # 结束时标记「全部模块已覆盖」。多文件追加的后续文件不碰它——它们只带来
        # 本文件的行，没资格替更早的旧数据背书。解析中途失败时标记不会落下
        # （clear_first 已先删），下次访问由 _ensure_chat_conv_modules 补建。
        if clear_first:
            try:
                self._conn.execute(
                    "INSERT OR REPLACE INTO kv_meta (key, value) VALUES (?, ?)",
                    (CHAT_CONV_MODULES_MARK, ",".join(CHAT_CODES)))
                self._conn.commit()
            except Exception as e:
                logger.warning(f"chat_conv_modules 标记写入失败（下次访问会补建）: {e}")

    def _write_chat_unattributed(self, accum: dict) -> None:
        """把 _chat_orphan_accumulate 的累积结果累加写入 chat_unattributed，并落回填标记。

        调用方负责 commit。不带 lock：入库连接是独占的临时连接，查询连接的调用方
        （_ensure_chat_unattributed）已持锁。
        """
        self._conn.executemany(_CHAT_UNATTRIBUTED_UPSERT, [
            (k[0], k[1], v["chat_total"], v["no_peer"], v["no_app"], v["no_owner"],
             v["system_msgs"], v["deleted_msgs"], v["first"], v["last"], v["sample"])
            for k, v in accum.items()])
        self._conn.execute(
            "CREATE TABLE IF NOT EXISTS kv_meta (key TEXT PRIMARY KEY, value TEXT)")
        self._conn.execute(
            "INSERT OR REPLACE INTO kv_meta(key, value) VALUES(?, '1')",
            (CHAT_UNATTRIBUTED_MARK,))

    def _ts_map(self, rids: list) -> dict:
        """批量取 record_id → occur_ts（无时间/未命中则缺键）。分批避免 SQL 变量上限。"""
        out: dict = {}
        rids = [r for r in (rids or []) if r]
        with self._lock:
            for i in range(0, len(rids), 900):
                chunk = rids[i:i + 900]
                ph = ",".join("?" * len(chunk))
                for rid, ts in self._conn.execute(
                        f"SELECT id, occur_ts FROM records WHERE id IN ({ph})", chunk):
                    out[rid] = ts
        return out

    def fetch_window(self, module_codes: list, start_ts: float, end_ts: float,
                     limit_per_module: int = 40) -> list[dict]:
        """取若干模块在 [start_ts, end_ts) 时间窗内的记录（每模块限 limit 条，
        按 occur_ts 升序——事件串联需要时间叙事）。返回 [{id, module_code,
        col_values, occur_ts, occur_local, search_text}]。

        search_text 供调用方做关键词二次命中（与检索层同口径的归一化文本，随行带出
        避免二次查询）。occur_ts 为 NULL 的行（无时间）不参与事件串联，宁可漏不误导。"""
        codes = [c for c in dict.fromkeys(module_codes or []) if c]
        if not codes or start_ts is None or end_ts is None or end_ts <= start_ts:
            return []
        out: list[dict] = []
        with self._lock:
            ph = ",".join("?" * len(codes))
            sql = ("SELECT id, module_code, col_values, occur_ts, occur_local, search_text "
                   f"FROM records WHERE module_code IN ({ph}) "
                   "AND occur_ts IS NOT NULL AND occur_ts >= ? AND occur_ts < ? "
                   "ORDER BY occur_ts LIMIT ?")
            try:
                rows = self._conn.execute(
                    sql, codes + [float(start_ts), float(end_ts), int(limit_per_module)]
                ).fetchall()
            except Exception as e:
                logger.warning(f"fetch_window 查询失败: {e}")
                return []
        for rid, mcode, cj, ts, oloc, stext in rows:
            try:
                cv = json.loads(cj) if cj else {}
            except Exception:
                cv = {}
            out.append({"id": rid, "module_code": mcode, "col_values": cv,
                        "occur_ts": ts, "occur_local": oloc or "",
                        "search_text": (stext or "").lower()})
        return out

    def window_entities(self, record_ids: list) -> dict:
        """批量反查一批 record_ids 挂在 entities 索引上的实体值，按值聚合出
        「值 → {type, channels(模块码集合), count}」。供事件串联识别
        「同一实体出现在多个数据源」的跨通道共现（如聊天对方账号同时是通话号码）。"""
        out: dict = {}
        rids = [r for r in (record_ids or []) if r]
        if not rids:
            return out
        with self._lock:
            for i in range(0, len(rids), 900):
                chunk = rids[i:i + 900]
                ph = ",".join("?" * len(chunk))
                try:
                    rows = self._conn.execute(
                        "SELECT value_norm, entity_type, module_code, record_id "
                        f"FROM entities WHERE record_id IN ({ph})", chunk).fetchall()
                except Exception as e:
                    logger.warning(f"window_entities 查询失败: {e}")
                    break
                for v, etype, mcode, _rid in rows:
                    e = out.setdefault(v, {"type": etype or "", "channels": set(), "count": 0})
                    e["channels"].add(mcode)
                    e["count"] += 1
        for e in out.values():
            e["channels"] = set(e["channels"]) if isinstance(e["channels"], set) else set(e["channels"])
        return out


    def chat_app_name(self, app_code: str) -> str:
        """聊天 App 显示名，四级判定链（2026-12-03 根治方案）：

        1. 静态字典（app_name）——只含跨厂家一致的码，冲突码已被拦回原码；
        2. **厂家记忆**（app_registry，按 G020013 机构码作用域）——同厂家
           之前的包学到的结论直接复用，这是跨包学习层，永不跨厂家污染；
        3. **本包内容计分**（_resolve_app_label）——信号词判体，得出高置信
           结论后自动回写厂家记忆（learn），下个同厂家包免算；
        4. 兜底「应用 <码>」——显示原码不误导定性。

        任何一级失败只影响本码显示名，绝不拖垮整个接口。
        """
        code = str(app_code or "").strip()
        if not code:
            return ""
        known = app_name(code)
        if known and known != code:
            return known
        mc = self.manufacturer_code or ""
        # 第 2 级：厂家记忆（registry 读盘有进程内缓存，毫秒级）
        if mc:
            try:
                from engine.app_registry import lookup
                hit = lookup(mc, code)
            except Exception:
                hit = None
            if hit:
                return str(hit.get("label"))
        # 第 3 级：本包计分（可能为 ''）
        label, strong = self._resolve_app_label_ex(code)
        if label:
            # 学习回写：强信号结论固化到厂家记忆（registry 内部有门槛校验）
            if mc:
                try:
                    from engine.app_registry import learn
                    learn(mc, code, label, evidence=label, strong_score=strong)
                except Exception:
                    pass
            return label
        return f"应用 {code}"

    # ---- 同名 App 跨码合并（2026-12-14 展示修复） ------------------------------
    # 背景：同一物理 App 的数据可能落在两个应用码下（如抖音 1400036 + 计分码
    # 1039999），树上出现两个同名节点，账号/会话被拆在两码名下。合并只发生在
    # 读取层展示视图，不写库、不动 chat_conversations 物化表（铁律 3）；
    # merged_app_codes 保留审计线索，可随时回退。

    @staticmethod
    def _merge_platform_rows(rows: list) -> list:
        """把显示名相同的平台行合并成一行（同名 App 跨码合并）。

        rows 各项已带调用方逐码解析好的 ``app_name``，聚合键就是它（空名/兜底名
        「应用 <码>」各不相同，天然不并）。同名组：代表码取组内 total_messages
        最高的行（输入行序即 msg_count 降序，主码在前），其余码收进新增
        ``merged_app_codes`` 审计字段；total_messages / account_count /
        conversation_count 及已 annotate 的 chat_total / unattributed_messages
        求和；合并后按 total_messages 降序。任何异常整体兜底原样返回——
        永不炸树。
        """
        try:
            groups: dict = {}
            order: list = []
            for item in rows:
                key = str(item.get("app_name") or "")
                if key not in groups:
                    groups[key] = []
                    order.append(key)
                groups[key].append(item)
            out: list = []
            for key in order:
                members = groups[key]
                if len(members) == 1:
                    out.append(members[0])
                    continue
                lead = max(members, key=lambda r: int(r.get("total_messages") or 0))
                merged = dict(lead)
                merged["merged_app_codes"] = [str(r.get("app_code") or "")
                                              for r in members if r is not lead]
                for field in ("total_messages", "account_count", "conversation_count",
                              "chat_total", "unattributed_messages"):
                    if any(field in r for r in members):
                        merged[field] = sum(int(r.get(field) or 0)
                                            for r in members if field in r)
                out.append(merged)
            out.sort(key=lambda r: int(r.get("total_messages") or 0), reverse=True)
            return out
        except Exception:
            return rows

    def _display_app_codes(self, app_code: str) -> list:
        """展示层归属：应显示在 ``app_code`` 名下的全部物理码 ``[代表码, ...]``。

        同名 App 跨码合并后，中栏账号/会话清单要把并入码名下的数据一并列出：
        返回 ``[代表码] + 显示名相同的其余码``。全部聊天码集合取
        ``SELECT DISTINCT app_code FROM chat_conversations``（单列 DISTINCT，
        毫秒级，进程内缓存）；显示名判定按码缓存，避免重复做计分扫描。查询
        失败退回 ``[app_code]``——最坏退回合并前行为，不丢数据也不炸。
        """
        ac = str(app_code or "").strip()
        if not ac:
            return []
        cache: dict = self.__dict__.setdefault("_display_codes_cache", {})
        try:
            codes = cache.get("#codes")
            if codes is None:
                with self._lock:
                    codes = []
                    for (c,) in self._conn.execute(
                            "SELECT DISTINCT app_code FROM chat_conversations "
                            "WHERE app_code IS NOT NULL AND app_code <> ''").fetchall():
                        code = str(c or "").strip()
                        if code:
                            codes.append(code)
                cache["#codes"] = codes
            labels: dict = cache.setdefault("#labels", {})
            want = labels.get(ac)
            if want is None:
                want = self.chat_app_name(ac)
                labels[ac] = want
            out = [ac]
            for code in codes:
                if code == ac:
                    continue
                label = labels.get(code)
                if label is None:
                    try:
                        label = self.chat_app_name(code)
                    except Exception:
                        label = code
                    labels[code] = label
                if label == want:
                    out.append(code)
            return out
        except Exception:
            return [ac]

    def _resolve_app_label(self, app_code: str) -> str:
        """兼容入口：只返回标签。见 _resolve_app_label_ex。"""
        return self._resolve_app_label_ex(app_code)[0]

    def _resolve_app_label_ex(self, app_code: str) -> tuple:
        """按本包内容判定某 App 码的真实身份。返回 (label, strong_score)，
        label == '' 表示无法判定。

        依据 _APP_SIGNALS：强信号 3 分/命中次（平台方系统文案/官方 CDN 域名，
        错不了），弱信号 1 分/命中次（相关词，正文提及其他平台不代表本码就是它）。
        **定名规则（2026-12-03 收紧）**：
        - 有强信号命中 → 强信号分最高且唯一第一者胜出（弱信号只作打破平局）；
        - 无任何强信号 → 直接返回 ('', 0)（弱信号单独不足定名——普通聊天正文
          提一句「微博热搜」就能刷出 4 分误判，显示原码比猜错安全）。
        strong_score 返回胜者的强信号分，供 app_registry.learn 的置信门槛用。
        """
        try:
            sample = self._app_text_sample(app_code)
        except Exception:
            return ("", 0)
        if not sample:
            return ("", 0)
        low = sample.lower()
        scores: dict = {}
        strong_scores: dict = {}
        for label, strong, weak in _APP_SIGNALS:
            s = 0
            s_strong = 0
            for w in strong:
                s_strong += 3 * low.count(w.lower())
            for w in weak:
                s += low.count(w.lower())
            # 快手昵称模式「快手用户+≥8位数字」（正则，强信号）
            if label == "快手" and _APP_KWAI_NICK_RE.search(sample):
                s_strong += 3
            s += s_strong
            if s > 0:
                scores[label] = s
            if s_strong > 0:
                strong_scores[label] = s_strong
        if not scores:
            return ("", 0)
        if strong_scores:
            # 强信号通道：只看强信号分，弱信号仅作打破平局的次序键
            best = max(strong_scores.values())
            winners = [k for k, v in strong_scores.items() if v == best]
            if len(winners) == 1:
                return (winners[0], best)
            # 强信号平局 → 用总分（弱信号）打破；仍平 → 放弃
            best_total = max(scores[k] for k in winners)
            winners2 = [k for k in winners if scores[k] == best_total]
            if len(winners2) == 1:
                return (winners2[0], best)
            return ("", 0)
        # 无任何强信号：弱信号单独不足定名
        return ("", 0)

    def _app_text_sample(self, app_code: str, limit: int = 400) -> str:
        """取一个 App 的短文本样本（昵称/群名/本机昵称/正文/账号），用于按内容
        判定它到底是哪个应用。只抽 020100 与聊天/动态模块的少量行，避免大库上
        做全表拼接。2026-12-03 扩列：B040002 本机账号、B060002 对方账号（快手
        CDN 常在账号/路径字段）。"""
        parts: list = []
        with self._lock:
            cur = self._conn.execute(
                "SELECT json_extract(col_values,'$.B040004'), "
                "       json_extract(col_values,'$.B040024'), "
                "       json_extract(col_values,'$.B060005'), "
                "       json_extract(col_values,'$.B040002'), "
                "       json_extract(col_values,'$.B060002'), "
                "       substr(json_extract(col_values,'$.H040001'),1,60) "
                "FROM records WHERE module_code IN ("
                + ",".join(f"'{c}'" for c in ("020100",) + CHAT_CODES + ("020700",)) + ") "
                "  AND json_extract(col_values,'$.B040006') = ? LIMIT ?", (app_code, int(limit)))
            for row in cur.fetchall():
                parts.extend([str(v) for v in row if v])
        return " ".join(parts)

    def normalize_all_apps(self) -> int:
        """导入完成后批量归一化本任务所有应用，结果落库 app_norm 表。

        取本任务出现过的全部 app_code（聊天会话 + records.B040006），逐个调
        app_normalizer.normalize 落库。应用名样本从应用清单表(090300)的 C020021
        提取，供跨厂家归并使用。

        全包 try/except，单码失败不影响整体；**永不抛**，仅 logger.warning。
        注意：本方法不改 chat_app_name 现有展示行为（第一期零回归），结果仅供
        分析查询与归一化质量审计用。返回落库条数。
        """
        from app_normalizer import normalize
        import time
        mc = self.manufacturer_code or ""
        try:
            codes: set = set()
            # 1) 聊天会话里的应用码
            try:
                with self._lock:
                    cur = self._conn.execute(
                        "SELECT DISTINCT app_code FROM chat_conversations "
                        "WHERE app_code IS NOT NULL AND app_code <> ''")
                    for (c,) in cur.fetchall():
                        if c:
                            codes.add(str(c))
            except Exception:
                pass
            # 2) records 里的 B040006（覆盖非聊天应用：电商/邮件/浏览器等）
            try:
                with self._lock:
                    cur = self._conn.execute(
                        "SELECT DISTINCT json_extract(col_values,'$.B040006') "
                        "FROM records")
                    for (c,) in cur.fetchall():
                        if c:
                            codes.add(str(c))
            except Exception:
                pass
            # 3) 应用名样本：应用清单表(090300)的 C020021，按 B040006 关联，
            #    供 normalize 的应用名归并路径（跨厂家码不同但名相同）使用。
            code_appname: dict = {}
            try:
                with self._lock:
                    cur = self._conn.execute(
                        "SELECT json_extract(col_values,'$.B040006'), "
                        "       json_extract(col_values,'$.C020021') "
                        "FROM records WHERE module_code='090300'")
                    for c, an in cur.fetchall():
                        if an and str(an).strip():
                            code_appname.setdefault(
                                str(c) if c else "", str(an).strip())
            except Exception:
                pass
            now = time.strftime("%Y-%m-%d %H:%M:%S")
            # 先在锁外逐码归一（normalize 内部查询自行加锁；self._lock 是 RLock，
            # 可重入），收集结果后批量 executemany 写入——减少 Python↔SQLite 往返，
            # 并把持锁时间收缩到「纯写入」一段。行为与逐条 INSERT OR REPLACE 等价。
            rows: list = []
            for code in codes:
                try:
                    app_name = code_appname.get(code, "")
                    r = normalize(code, app_name, mc, self)
                    rows.append((r.app_code, mc, r.bcp_app, r.disp_name,
                                 r.app_class, r.icon_name, r.icon_category,
                                 r.raw_app_name, r.source, r.confidence, now))
                except Exception as e:
                    logger.debug("normalize_all_apps 单码失败 %s: %s", code, e)
            if rows:
                with self._lock:
                    self._conn.executemany(
                        "INSERT OR REPLACE INTO app_norm "
                        "(app_code, manufacturer, bcp_app, disp_name, "
                        " app_class, icon_name, icon_category, raw_app_name, "
                        " source, confidence, updated_at) "
                        "VALUES (?,?,?,?,?,?,?,?,?,?,?)", rows)
                    self._conn.commit()
            logger.info("应用归一化落库: %d 条 (manufacturer=%s)",
                        len(rows), mc or "(空)")
            return len(rows)
        except Exception as e:
            logger.warning("应用归一化落库失败（不影响导入）: %s", e)
            return 0

    def _ensure_chat_unattributed(self) -> None:
        """旧库回填：该库入库时尚无 chat_unattributed（缺标记）时扫一遍聊天行补建。

        每个库只跑一次（kv_meta 标记）。回填期间持锁，10 万行聊天约 1 s，发生在
        这份检材升级后第一次打开聊天树时。失败不落标记，下次访问重试；读不到时
        前端只是少显示一格，不影响会话树。**永不抛**。
        """
        try:
            with self._lock:
                self._conn.execute(
                    "CREATE TABLE IF NOT EXISTS kv_meta (key TEXT PRIMARY KEY, value TEXT)")
                if self._conn.execute(
                        "SELECT 1 FROM kv_meta WHERE key=?",
                        (CHAT_UNATTRIBUTED_MARK,)).fetchone():
                    return
                accum: dict = {}
                cur = self._conn.execute(
                    "SELECT module_code, col_values, occur_local FROM records "
                    f"WHERE {CHAT_WHERE}")
                while True:
                    rows = cur.fetchmany(2000)
                    if not rows:
                        break
                    for mod, cj, oloc in rows:
                        try:
                            cv = json.loads(cj) if cj else {}
                        except Exception:
                            cv = {}
                        if not isinstance(cv, dict):
                            continue
                        mod = str(mod or "")
                        _chat_orphan_accumulate(
                            accum, mod,
                            str(cv.get("B040006") or "").strip(),
                            str(cv.get("B040002") or "").strip(),
                            _chat_peer_of(cv, mod), cv, oloc)
                self._conn.execute("DELETE FROM chat_unattributed")
                self._write_chat_unattributed(accum)
                self._conn.commit()
            logger.info("chat_unattributed 旧库回填完成: %d 个 模块×应用", len(accum))
        except Exception as e:
            try:
                self._conn.rollback()
            except Exception:
                pass
            logger.warning(f"chat_unattributed 回填失败（不影响聊天浏览）: {e}")

    def _annotate_unattributed(self, platforms: list) -> None:
        """给平台列表补 chat_total（聊天总行数）与 unattributed_messages（未进树条数）。"""
        try:
            with self._lock:
                rows = self._conn.execute(
                    "SELECT app_code, SUM(chat_total), SUM(no_peer), SUM(no_app) "
                    "FROM chat_unattributed GROUP BY app_code").fetchall()
        except Exception:
            return
        by = {str(a or ""): (int(t or 0), int(p or 0) + int(n or 0)) for a, t, p, n in rows}
        for item in platforms:
            total, missing = by.get(str(item.get("app_code") or ""), (0, 0))
            item["chat_total"] = total
            item["unattributed_messages"] = missing

    def get_chat_unattributed(self) -> dict:
        """进不了会话树的聊天行，按应用汇总（旧库首次访问时回填一次）。

        返回 ``{chat_total, in_tree, unattributed, apps}``：apps 只列确有未归属行的
        应用，每项带 chat_total / no_peer / no_app / system_msgs / deleted_msgs /
        first_time / last_time / sample / by_module。这些行在采集端就没记对方账号，
        **无法归位到具体会话**——所以是计数披露，不是补挂；原文仍可在模块原始
        数据表（020500/020600）里按应用码检索到。
        """
        self._ensure_chat_unattributed()
        with self._lock:
            rows = self._conn.execute(
                "SELECT module_code, app_code, chat_total, no_peer, no_app, no_owner, "
                " system_msgs, deleted_msgs, first_time, last_time, sample "
                "FROM chat_unattributed").fetchall()
        apps: dict = {}
        tot_chat = tot_peer = tot_app = 0
        for mod, ac, total, npeer, napp, nown, sysn, deln, first, last, sample in rows:
            total, npeer, napp = int(total or 0), int(npeer or 0), int(napp or 0)
            tot_chat += total
            tot_peer += npeer
            tot_app += napp
            if npeer == 0 and napp == 0:
                continue
            key = str(ac or "")
            app = apps.get(key)
            if app is None:
                try:
                    label = self.chat_app_name(key) if key else "未识别应用"
                except Exception:
                    label = key
                app = apps[key] = {
                    "app_code": key, "app_name": label, "chat_total": 0,
                    "no_peer": 0, "no_app": 0, "no_owner": 0,
                    "system_msgs": 0, "deleted_msgs": 0,
                    "first_time": "", "last_time": "", "sample": "", "by_module": {}}
            # 按模块码分槽（不是按 private/group）：private 下已有 020500 与 030400
            # 两个模块，按类型归并会让标签数字与落地页对不上。
            kind = kind_of(mod) or PRIVATE
            slot = app["by_module"].setdefault(str(mod or ""), {
                "module_code": str(mod or ""), "kind": kind, "no_peer": 0,
                "no_app": 0, "system_msgs": 0, "deleted_msgs": 0})
            slot["no_peer"] += npeer
            slot["no_app"] += napp
            slot["system_msgs"] += int(sysn or 0)
            slot["deleted_msgs"] += int(deln or 0)
            app["chat_total"] += total
            app["no_peer"] += npeer
            app["no_app"] += napp
            app["no_owner"] += int(nown or 0)
            app["system_msgs"] += int(sysn or 0)
            app["deleted_msgs"] += int(deln or 0)
            first, last = str(first or ""), str(last or "")
            if first and (not app["first_time"] or first < app["first_time"]):
                app["first_time"] = first
            if last and last > app["last_time"]:
                app["last_time"] = last
            if not app["sample"]:
                app["sample"] = str(sample or "")
        out = sorted(apps.values(), key=lambda a: (-(a["no_peer"] + a["no_app"]), a["app_code"]))
        return {"chat_total": tot_chat, "in_tree": tot_chat - tot_peer - tot_app,
                "unattributed": tot_peer + tot_app, "apps": out}

    def get_chat_platforms(self) -> list:
        """按 App 分组统计聊天平台：[{app_code, app_name, total_messages, account_count,
        conversation_count}]。account_count 是本机账号数（B040002），conversation_count
        是会话数。按 total_messages 降序，主流 App 在前。仅统计注册表里的聊天模块。
        优先走 chat_conversations 物化表（毫秒级）；旧库无物化表时回退全表扫描。

        ``total_messages`` 是**进了会话树**的条数；``chat_total`` 是聊天行总数，
        ``unattributed_messages`` = 两者之差（对方账号/应用码为空、挂不到会话的行），
        明细见 get_chat_unattributed。"""
        self._ensure_chat_unattributed()
        with self._lock:
            # 优先走物化表（含「注册表新增模块 → 老库只补建该模块」）
            try:
                self._ensure_chat_conv_modules()
                rows = self._conn.execute(
                    "SELECT app_code, SUM(msg_count) AS cnt, "
                    "  COUNT(DISTINCT owner_account) AS accs, COUNT(*) AS convs "
                    "FROM chat_conversations GROUP BY app_code ORDER BY cnt DESC"
                ).fetchall()
                if rows:
                    result = []
                    for ac, cnt, accs, convs in rows:
                        code = str(ac or "").strip() or "unknown"
                        try:
                            label = self.chat_app_name(code) if code != "unknown" else "未识别应用"
                        except Exception:
                            label = code
                        result.append({
                            "app_code": code,
                            "app_name": label,
                            "total_messages": int(cnt or 0),
                            "account_count": int(accs or 0),
                            "conversation_count": int(convs or 0),
                        })
                    # total_messages 只数进了会话树的行；补上总行数与未进树条数，
                    # 否则「N 条消息」会被读成该应用的全部消息（实测差 2%~5%）。
                    self._annotate_unattributed(result)
                    result = self._merge_platform_rows(result)
                    return result
            except Exception:
                pass  # 物化表不存在（极旧库），回退全表扫描
            # 回退：全表扫描 records（旧库无物化表时）
            rows = self._conn.execute(
                "SELECT "
                "  json_extract(col_values,'$.B040006') AS ac, "
                "  COUNT(*) AS cnt, "
                "  COUNT(DISTINCT json_extract(col_values,'$.B040002')) AS accs "
                f"FROM records WHERE {CHAT_WHERE} "
                "  AND json_extract(col_values,'$.B040006') IS NOT NULL "
                "GROUP BY ac ORDER BY cnt DESC"
            ).fetchall()
        result = []
        for ac, cnt, accs in rows:
            code = str(ac or "").strip() or "unknown"
            try:
                label = self.chat_app_name(code) if code != "unknown" else "未识别应用"
            except Exception:
                label = code
            result.append({
                "app_code": code,
                "app_name": label,
                "total_messages": int(cnt or 0),
                "account_count": int(accs or 0),
                "conversation_count": 0,
            })
        result = self._merge_platform_rows(result)
        return result

    # ============================================================
    # 020700 App 动态帖子（朋友圈/发帖）：帖子 + 评论 + 点赞
    #   字段：H100027=类型(0帖子/2评论/9点赞) H100006=内容 H030008=时间
    #        B060002=发布者账号 B060005=发布者昵称 H100001=帖子ID
    #        H100050=所属帖子ID(评论/点赞指向) H100047=评论数 H100049=点赞数
    #        J050021=媒体类型 H010029=删除状态
    # ============================================================
    _MOMENT_MOD = "020700"

    def get_chat_platforms_raw(self) -> list:
        """get_chat_platforms 的降级版：显示名解析包在 try/except 里（chat_app_name
        万一未预期异常时该码退回原码），聚合本身只用物化表/records 裸码统计。
        chat_app_name 整体失控时，bridge 用本方法兜底保证 chatIndex 仍能返回数据。

        BugFix(2026-12-03)：MA1QEXTX3 包的未收录 App 码（1039999）曾因
        _APP_HINTS 未定义把整个平台列表打炸、UI 聊天汇总空白。本方法是第二道
        保险：任何单码判定异常都不允许炸掉整个列表。
        """
        with self._lock:
            try:
                rows = self._conn.execute(
                    "SELECT app_code, SUM(msg_count) AS cnt, "
                    "  COUNT(DISTINCT owner_account) AS accs, COUNT(*) AS convs "
                    "FROM chat_conversations GROUP BY app_code ORDER BY cnt DESC"
                ).fetchall()
            except Exception:
                rows = []
            if not rows:
                try:
                    rows = self._conn.execute(
                        "SELECT json_extract(col_values,'$.B040006') AS ac, "
                        "  COUNT(*) AS cnt, "
                        "  COUNT(DISTINCT json_extract(col_values,'$.B040002')) AS accs, "
                        "  0 AS convs "
                        f"FROM records WHERE {CHAT_WHERE} "
                        "  AND json_extract(col_values,'$.B040006') IS NOT NULL "
                        "GROUP BY ac ORDER BY cnt DESC"
                    ).fetchall()
                except Exception:
                    rows = []
        result = []
        for ac, cnt, accs, convs in rows:
            code = str(ac or "").strip() or "unknown"
            # 第二道保险语义：单码显示名判定异常只影响该码（退回原码），绝不炸列表
            try:
                label = self.chat_app_name(code) if code != "unknown" else "未识别应用"
            except Exception:
                label = code
            result.append({
                "app_code": code,
                "app_name": label,
                "total_messages": int(cnt or 0),
                "account_count": int(accs or 0),
                "conversation_count": int(convs or 0),
            })
        result = self._merge_platform_rows(result)
        return result

    def get_moment_platforms(self) -> list:
        """按 App 统计动态帖子频道（020700 类型0=帖子）：
        [{app_code, app_name, total_messages, account_count}]，按帖子数降序。"""
        try:
            with self._lock:
                rows = self._conn.execute(
                    "SELECT json_extract(col_values,'$.B040006') AS ac, COUNT(*), "
                    "  COUNT(DISTINCT json_extract(col_values,'$.B060002')) "
                    "FROM records WHERE module_code='020700' "
                    "  AND json_extract(col_values,'$.H100027') = '0' "
                    "  AND json_extract(col_values,'$.B040006') IS NOT NULL "
                    "GROUP BY ac ORDER BY 2 DESC").fetchall()
        except Exception:
            return []
        result = []
        for ac, c, a in rows:
            code = str(ac or "").strip() or "unknown"
            # 冲突码走按包判定（chat_app_name 内部已含静态字典优先）
            try:
                label = self.chat_app_name(code) if code != "unknown" else "未识别应用"
            except Exception:
                label = code
            result.append({"app_code": code,
                           "app_name": f"{label}·朋友圈动态",
                           "total_messages": int(c or 0),
                           "account_count": int(a or 0)})
        return result



    def _ensure_chat_conv_modules(self) -> None:
        """物化表覆盖检查：注册表里有哪些聊天模块还没进 chat_conversations，只补建那些。

        调用方持锁（RLock 可重入）。两种情形都会走到这里：
        · 极旧库：物化表为空、也没有覆盖标记 → 等价于一次性整表重建；
        · 注册表扩容（如纳入 030400 私信）：老库的物化表只有 020500/020600，
          标记里记着已覆盖的模块，差集就是要补建的那一个——只扫它的行，
          不动其他模块已经算好的统计。**永不抛**。
        """
        try:
            self._conn.execute(
                "CREATE TABLE IF NOT EXISTS kv_meta (key TEXT PRIMARY KEY, value TEXT)")
            row = self._conn.execute(
                "SELECT value FROM kv_meta WHERE key=?", (CHAT_CONV_MODULES_MARK,)).fetchone()
            built = {c for c in str(row[0] if row else "").split(",") if c}
            missing = [c for c in CHAT_CODES if c not in built]
            if not missing:
                return
            # 没有标记的老库：物化表里已经有的模块视为已建（旧代码是整表重建，
            # 覆盖了当时的全部聊天模块），不必重算。
            try:
                present = {str(r[0] or "") for r in self._conn.execute(
                    "SELECT DISTINCT module_code FROM chat_conversations")}
            except Exception:
                present = set()
            todo = [c for c in missing if c not in present]
            if todo:
                logger.info(f"chat_conversations 按模块补建: {todo}")
                self._rebuild_chat_conversations(todo)
            self._conn.execute(
                "INSERT OR REPLACE INTO kv_meta (key, value) VALUES (?, ?)",
                (CHAT_CONV_MODULES_MARK, ",".join(CHAT_CODES)))
            self._conn.commit()
        except Exception as e:
            try:
                self._conn.rollback()
            except Exception:
                pass
            logger.warning(f"chat_conversations 按模块补建失败（下次访问重试）: {e}")

    def _rebuild_chat_conversations(self, modules=None):
        """扫描 records 聚合写入 chat_conversations（按模块，可只重建一部分）。

        ``modules`` 为 None 时重建注册表里的全部聊天模块；给定列表时只处理这些
        模块——先删掉它们在物化表里的行再插入，所以重跑是幂等的，其他模块的行
        原样保留。单事务提交，调用方持锁。"""
        mods = tuple(modules) if modules else CHAT_CODES
        mods = tuple(m for m in mods if m in CHAT_MODULES) or CHAT_CODES
        with self._lock:
            self._conn.execute(
                f"DELETE FROM chat_conversations WHERE module_code IN {_ph(mods)}", mods)
            # 流式扫描 records，Python 端聚合（与入库行循环同一口径）
            cur = self._conn.execute(
                "SELECT module_code, col_values, occur_local FROM records "
                f"WHERE module_code IN {_ph(mods)} "
                "  AND json_extract(col_values,'$.B040006') IS NOT NULL "
                "ORDER BY CASE WHEN occur_ts IS NULL THEN 1 ELSE 0 END DESC, occur_ts DESC",
                mods)
            convs: dict = {}
            while True:
                rows = cur.fetchmany(2000)
                if not rows:
                    break
                for mod, cj, oloc in rows:
                    try:
                        cv = json.loads(cj) if cj else {}
                    except Exception:
                        cv = {}
                    mod = str(mod or "")
                    _app = str(cv.get("B040006") or "").strip()
                    if not _app:
                        continue
                    _own = str(cv.get("B040002") or "").strip()
                    _peer = str(cv.get(_CHAT_PEER_FIELD.get(mod, "B060002")) or "").strip()
                    if not _peer:
                        continue
                    _ckey = (_app, _own, mod, _peer)
                    g = convs.get(_ckey)
                    if g is None:
                        g = convs[_ckey] = {
                            "msg_count": 0, "img": 0, "voice": 0, "video": 0, "del": 0,
                            "first": "", "last_body": "", "last": "",
                            "nick": "", "grp": ""}
                    g["msg_count"] += 1
                    _mt = str(cv.get("J050021") or "").strip()
                    if _mt == "02":
                        g["img"] += 1
                    elif _mt == "03":
                        g["voice"] += 1
                    elif _mt == "04":
                        g["video"] += 1
                    if str(cv.get("H010029") or "").strip() == "1":
                        g["del"] += 1
                    _ol = str(oloc or "")[:16]
                    if _ol:
                        if not g["first"] or _ol < g["first"]:
                            g["first"] = _ol
                        if _ol > g["last"]:
                            g["last"] = _ol
                            g["last_body"] = str(cv.get("H040001") or "").strip()[:60]
                    slot = _CHAT_NAME_SLOT.get(mod)
                    if slot and not g[slot]:
                        g[slot] = str(cv.get(_CHAT_NAME_FIELD.get(mod, "")) or "").strip()
            if convs:
                self._conn.executemany(
                    "INSERT OR REPLACE INTO chat_conversations "
                    "(app_code, owner_account, module_code, peer_account, peer_nickname, group_name, "
                    " msg_count, img_count, voice_count, video_count, deleted_count, "
                    " first_time, last_body, last_time) "
                    "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    [(k[0], k[1], k[2], k[3], v["nick"], v["grp"],
                      v["msg_count"], v["img"], v["voice"], v["video"], v["del"],
                      v["first"], v["last_body"], v["last"])
                     for k, v in convs.items()])
                self._conn.commit()
                logger.info(f"chat_conversations 重建完成 ({','.join(mods)}): {len(convs)} 个会话")
            else:
                self._conn.commit()
                logger.info(f"chat_conversations 重建完成 ({','.join(mods)}): 无会话")

    def get_chat_conversations(self, app_code: str, owner_account: str = "",
                               kind: str = "") -> list:
        """某 App（可再限定本机账号）下的会话列表。
        020500/030400 私聊：按对方账号(B060002)分组 → 每个好友一个会话
        020600 群聊：按群组ID(B040017)分组 → 每个群一个会话，群名(B040024)做标题
        优先走 chat_conversations 物化表（毫秒级）；旧库物化表为空时触发一次性重建。
        owner_account 为空表示不限定账号；kind 取 `private`/`group` 时只回该类型。
        标题拿不到时按 _conv_display_label 的回退链处理（资料表 → 如实兜底）。
        返回 [{type, owner_account, module_code, peer_account, peer_nickname, msg_count,
               img_count, voice_count, video_count, deleted_count,
               first_time, last_body, last_time, label, label_fallback,
               clue_count, risk_level, risk_types, clue_snippets}]，按最近活跃时间降序。"""
        ac = str(app_code or "").strip()
        if not ac:
            return []
        own = str(owner_account or "").strip()
        with self._lock:
            # 旧库兼容 / 注册表扩容：物化表缺模块时按模块补建
            self._ensure_chat_conv_modules()
            # 同名 App 跨码合并（读取层展示视图）：并入码名下的会话一并展示；
            # 行内 app_code 保持各自行真实码，定位/线索映射键不变。
            codes = self._display_app_codes(ac)
            # 优先走物化表
            sql = ("SELECT app_code, owner_account, module_code, peer_account, peer_nickname, "
                   "  group_name, msg_count, img_count, voice_count, video_count, deleted_count, "
                   "  first_time, last_body, last_time "
                   f"FROM chat_conversations WHERE app_code IN {_ph(codes)}")
            params = list(codes)
            if own:
                sql += " AND owner_account = ?"
                params.append(own)
            if kind == PRIVATE:
                sql += f" AND module_code IN {PRIVATE_SQL}"
            elif kind == GROUP:
                sql += f" AND module_code IN {GROUP_SQL}"
            rows = self._conn.execute(sql + " ORDER BY last_time DESC", params).fetchall()
            if not rows:
                return []
            # 线索-会话映射：把分析产出的线索按 record_id 归属到会话（风险标签/预览用）
            clue_map = self._clue_conv_map()
            # 标题缺失的会话：到资料表里补一次（020200 好友 / 020300 群资料）
            names = self._conv_names_from_profiles(ac, rows)
        convs = []
        for (a, owner, mod, pa, nick, grp, mc, ic, vc, vidc, dc, ft, lb, lt) in rows:
            is_group = (kind_of(mod) == GROUP)
            g = {
                "type": GROUP if is_group else PRIVATE,
                # 物理应用码：同名 App 跨码合并展示后，同一代表码键下会混着多个
                # 物理码的会话行（同 peer 同 owner 同 module 都可能成对出现）。
                # 前端打开会话必须按行自己的物理码过滤消息，否则标题统计与
                # 消息查询会落到两个不同的会话上（2026-12-15 实证：同群一个
                # 11,934 条、一个 125 条，界面两套数字互相打架）。
                "app_code": str(a or ""),
                "owner_account": str(owner or ""),
                "module_code": str(mod or ""),
                # 模块中文名（私聊/群聊/私信）：同一应用有多个同类模块时前端据此标行
                "module_title": CHAT_MODULES[str(mod or "")].title if is_chat(mod) else "",
                "peer_account": str(pa or ""),
                "peer_nickname": str(nick or ""),
                "group_name": str(grp or ""),
                "msg_count": int(mc or 0),
                "img_count": int(ic or 0),
                "voice_count": int(vc or 0),
                "video_count": int(vidc or 0),
                "deleted_count": int(dc or 0),
                "first_time": str(ft or ""),
                "last_body": str(lb or ""),
                "last_time": str(lt or ""),
            }
            raw = g["group_name"] if is_group else g["peer_nickname"]
            g["label"], g["label_fallback"] = self._conv_display_label(
                g["type"], g["peer_account"], raw, names.get(g["peer_account"], ""))
            info = clue_map.get((ac, g["owner_account"], g["module_code"], g["peer_account"]))
            if info:
                g["clue_count"] = info["count"]
                g["risk_level"] = info["risk"]
                g["risk_types"] = info["types"]
                g["clue_snippets"] = info["snippets"]
            else:
                g["clue_count"] = 0
                g["risk_level"] = ""
                g["risk_types"] = []
                g["clue_snippets"] = []
            convs.append(g)
        return convs

    # ---- 会话标题回退链 ----------------------------------------------------
    # 实测（ff67a818）：1400036 的 484 个私信会话行在消息里完全没有昵称（陌生人私信），
    # 1400026 的群聊 1,158 行没有群名。应用码跨厂家多义，只认码不猜应用名。
    # 标题不能编一个人名出来，只能：
    #   消息行自带的昵称/群名 → 资料表（020200 好友 / 020300 群资料）→ 如实兜底。
    _PROFILE_NAME_MODULES = {GROUP: ("020300", "B040017", "B040024"),
                             PRIVATE: ("020200", "B060002", "B060005")}

    def _conv_names_from_profiles(self, app_code: str, rows) -> dict:
        """给标题为空的会话到资料表里找名字：{peer_account: 名称}。调用方持锁。

        只在确有缺失时才查，且按 App 记忆结果——资料表对一份检材是不变的，
        没必要每点开一个账号就重扫一遍。"""
        want = {GROUP: set(), PRIVATE: set()}
        for (_, _, mod, pa, nick, grp, *_rest) in rows:
            k = kind_of(mod)
            if k and not str((grp if k == GROUP else nick) or "").strip() and str(pa or "").strip():
                want[k].add(str(pa or "").strip())
        if not (want[GROUP] or want[PRIVATE]):
            return {}
        cache = self.__dict__.setdefault("_profile_names_cache", {})
        table = cache.get(app_code)
        if table is None:
            # 缓存整张映射而不只是本次缺的几个：下次换个账号、换一批会话再来，
            # 缺的对象不同，缓存「本次目标」会让后来的对象静默落到兜底。
            table: dict = {}
            for k in (GROUP, PRIVATE):
                mod, key_f, name_f = self._PROFILE_NAME_MODULES[k]
                found: dict = {}
                try:
                    cur = self._conn.execute(
                        f"SELECT json_extract(col_values,'$.{key_f}'), "
                        f"       json_extract(col_values,'$.{name_f}') "
                        f"FROM records WHERE module_code = ? "
                        f"  AND json_extract(col_values,'$.B040006') = ?", (mod, app_code))
                    while True:
                        batch = cur.fetchmany(1000)
                        if not batch:
                            break
                        for key, name in batch:
                            key, name = str(key or "").strip(), str(name or "").strip()
                            if key and name and key not in found:
                                found[key] = name
                except Exception:
                    pass
                table[k] = found
            cache[app_code] = table
        return {p: table[k][p] for k in (GROUP, PRIVATE) for p in want[k] if p in table[k]}

    @staticmethod
    def _conv_display_label(conv_type: str, peer_account: str, raw: str, from_profile: str):
        """会话标题及其来源：``("标题", "profile"|"account"|"")``。

        ``label_fallback`` 非空表示这不是采集到的昵称/群名——前端要把它画得
        弱一些，调查员才知道「对方账号 3402…」是没名字，而不是对方真叫这个。"""
        raw = str(raw or "").strip()
        if raw:
            return raw, ""
        if from_profile:
            return str(from_profile), "profile"
        return fallback_label(conv_type, peer_account), "account"

    def get_chat_accounts(self, app_code: str) -> list:
        """某 App 下的本机账号清单（三方账号维度）。

        返回 [{owner_account, owner_name, msg_count, img_count, voice_count, video_count,
               private_count, group_count, first_time, last_time}]，按消息量降序。
        owner_name 依次取：020100 账号资料昵称(B040004) → 聊天记录里的本机昵称(B040004)。
        """
        ac = str(app_code or "").strip()
        if not ac:
            return []
        with self._lock:
            # 同名 App 跨码合并：并入码名下的本机账号一并展示（读取层，不写库）
            codes = self._display_app_codes(ac)
            rows = self._conn.execute(
                "SELECT owner_account, SUM(msg_count), SUM(img_count), SUM(voice_count), "
                "  SUM(video_count), "
                "  SUM(CASE WHEN module_code IN " + PRIVATE_SQL + " THEN 1 ELSE 0 END), "
                "  SUM(CASE WHEN module_code IN " + GROUP_SQL + " THEN 1 ELSE 0 END), "
                "  MIN(first_time), MAX(last_time) "
                f"FROM chat_conversations WHERE app_code IN {_ph(codes)} "
                "GROUP BY owner_account ORDER BY 2 DESC", list(codes)).fetchall()
            if not rows:
                return []
            names = self._chat_owner_names(ac, [row[0] for row in rows])
        out = []
        for own, mc, ic, vc, vidc, pc, gc, ft, lt in rows:
            acc = str(own or "")
            out.append({
                "owner_account": acc,
                "owner_name": names.get(acc, ""),
                "msg_count": int(mc or 0),
                "img_count": int(ic or 0),
                "voice_count": int(vc or 0),
                "video_count": int(vidc or 0),
                "private_count": int(pc or 0),
                "group_count": int(gc or 0),
                "first_time": str(ft or ""),
                "last_time": str(lt or ""),
            })
        return out

    # 每次进聊天模块都要解析「本机账号 → 昵称」，而这个映射对一份检材是不变的。
    _OWNER_NAME_SCAN_ROWS = 4000

    def _chat_owner_names(self, app_code: str, owners=None) -> dict:
        """本机账号 → 昵称。020100 是账号资料（B040002 账号 / B040004 昵称），
        聊天记录里也带本机昵称；先查资料表，再用消息里的昵称补空。

        消息里补昵称这一步原来是 `SELECT DISTINCT … LIMIT 500`：DISTINCT 要求
        扫遍该 App 的全部聊天记录（微信 11 万条，每次约 100ms），而调用方每进
        一次聊天模块、每点开一条聊天记录都会再问一次。改成流式读 + 拿到目标账号
        就停（最多 `_OWNER_NAME_SCAN_ROWS` 行），并按 App 记忆住结果。

        共享连接纪律：调用方常在锁外（get_chat_locate 主体、autonomous_agent 的
        to_thread），这里自带锁——RLock 可重入，锁内调用方（get_chat_accounts）
        不会死锁。
        """
        key = str(app_code or "")
        with self._lock:
            cached = self._owner_names_cache.get(key)
            if cached is not None:
                return cached
            names: dict = {}
            try:
                cur = self._conn.execute(
                    "SELECT json_extract(col_values,'$.B040002'), "
                    "       json_extract(col_values,'$.B040004') "
                    "FROM records WHERE module_code = '020100' "
                    "  AND json_extract(col_values,'$.B040006') = ?", (app_code,))
                for acc, nick in cur.fetchall():
                    account = str(acc or "").strip()
                    value = str(nick or "").strip()
                    if account and value and account not in names:
                        names[account] = value
            except Exception:
                pass
            wanted = {str(o or "").strip() for o in (owners or []) if str(o or "").strip()}
            # 资料表已经给全了就不必再翻聊天正文。
            if wanted and all(account in names for account in wanted):
                self._owner_names_cache[key] = names
                return names
            try:
                cur = self._conn.execute(
                    "SELECT json_extract(col_values,'$.B040002'), "
                    "       json_extract(col_values,'$.B040004') "
                    f"FROM records WHERE {CHAT_WHERE} "
                    "  AND json_extract(col_values,'$.B040006') = ? "
                    "  AND json_extract(col_values,'$.B040004') IS NOT NULL LIMIT ?",
                    (app_code, self._OWNER_NAME_SCAN_ROWS))
                scanned = 0
                while True:
                    batch = cur.fetchmany(256)
                    if not batch:
                        break
                    scanned += len(batch)
                    for acc, nick in batch:
                        account = str(acc or "").strip()
                        value = str(nick or "").strip()
                        if account and value and account not in names:
                            names[account] = value
                    if wanted and all(account in names for account in wanted):
                        break
                    if scanned >= self._OWNER_NAME_SCAN_ROWS:
                        break
            except Exception:
                pass
            # 只有「目标账号全都拿到」或「扫到上限」时才记忆，避免把不完整的结果固化。
            if not wanted or all(account in names for account in wanted):
                self._owner_names_cache[key] = names
            return names

    def get_chat_locate(self, record_id: str) -> dict:
        """一条记录 → 它所在聊天会话的坐标，用于「线索 / 引用证据 → 原文」定位。

        只有 020500（私聊）与 020600（群聊）能落到聊天窗口；其他模块返回
        chat=False，调用方仍按记录抽屉展示。返回：
        {chat, module_code, app_code, app_name, owner_account, owner_name,
         peer_account, kind, label, time, msg_count}
        peer_account：私聊=好友账号(B060002)，群聊=群组ID(B040017)，与
        get_chat_messages 的过滤口径一致，前端可直接拿去开聊天窗口。"""
        rid = str(record_id or "").strip()
        miss = {"chat": False, "reason": "record_not_found" if rid else "record_id_required"}
        if not rid:
            return miss
        with self._lock:
            row = self._conn.execute(
                "SELECT module_code, col_values, occur_local FROM records WHERE id = ?",
                (rid,)).fetchone()
        if row is None:
            return miss
        mod = str(row[0] or "")
        if not is_chat(mod):
            return {"chat": False, "reason": "not_chat", "module_code": mod}
        try:
            cv = json.loads(row[1]) if row[1] else {}
        except Exception:
            cv = {}
        app = str(cv.get("B040006") or "").strip()
        owner = str(cv.get("B040002") or "").strip()
        kind = kind_of(mod)
        peer = peer_of(cv, mod)
        label = name_of(cv, mod)
        label_fallback = ""
        if not app or not peer:
            return {"chat": False, "reason": "incomplete_chat_fields", "module_code": mod}
        msg_count = 0
        try:
            with self._lock:
                conv = self._conn.execute(
                    "SELECT msg_count, peer_nickname, group_name FROM chat_conversations "
                    "WHERE app_code = ? AND owner_account = ? AND module_code = ? "
                    "  AND peer_account = ?",
                    (app, owner, mod, peer)).fetchone()
        except Exception:
            conv = None
        if conv is not None:
            msg_count = int(conv[0] or 0)
            label = str(conv[2] if kind == GROUP else conv[1]).strip() or label
        if not label:
            # 物化表也没有名字 → 资料表（020200 好友 / 020300 群资料）→ 如实兜底
            try:
                with self._lock:
                    prof = self._conv_names_from_profiles(
                        app, [(None, None, mod, peer, "", "", None)])
            except Exception:
                prof = {}
            label, label_fallback = self._conv_display_label(kind, peer, "", prof.get(peer, ""))
        owner_name = ""
        if owner:
            try:
                owner_name = self._chat_owner_names(app, [owner]).get(owner, "")
            except Exception:
                owner_name = ""
        return {
            "chat": True,
            "module_code": mod,
            "app_code": app,
            "app_name": self.chat_app_name(app),
            "owner_account": owner,
            "owner_name": owner_name,
            "peer_account": peer,
            "kind": kind,
            "label": label,
            "label_fallback": label_fallback,
            "time": str(row[2] or ""),
            "msg_count": msg_count,
        }

    # 线索可信度 → 风险权重（高可信 3 / 较高 2 / 间接 1 / 低 0.5）
    _CLUE_GRADE_WEIGHT = {"高可信": 3.0, "较高可信": 2.0, "间接可信": 1.0, "低可信": 0.5}

    def _clue_conv_map(self) -> dict:
        """把 clues 表线索按 record_ids 归属到会话。
        返回 {(app_code, owner_account, module_code, peer_account): {count, risk, types, snippets}}。
        风险等级：权重和≥4 高风险 / ≥1.5 中风险 / >0 低风险（由线索可信度加权而来）。"""
        try:
            clues = self._conn.execute(
                "SELECT record_ids, evidence, evidence_grade, type FROM clues").fetchall()
        except Exception:
            return {}
        if not clues:
            return {}
        # 展开全部 record id → 所属线索
        rid2clues = {}
        for rids, ev, grade, ctype in clues:
            try:
                ids = json.loads(rids) if rids else []
            except Exception:
                ids = []
            for rid in ids:
                rid2clues.setdefault(str(rid), []).append((ev or "", grade or "", ctype or ""))
        if not rid2clues:
            return {}
        # 批量反查记录归属（id → app/module/peer），按 100 个一组 IN 查询
        out = {}
        rids = list(rid2clues.keys())
        for i in range(0, len(rids), 100):
            chunk = rids[i:i + 100]
            ph = ",".join("?" * len(chunk))
            try:
                cur = self._conn.execute(
                    f"SELECT id, module_code, col_values FROM records WHERE id IN ({ph})", chunk)
            except Exception:
                continue
            while True:
                rows = cur.fetchmany(200)
                if not rows:
                    break
                for rid, mod, cj in rows:
                    try:
                        cv = json.loads(cj) if cj else {}
                    except Exception:
                        cv = {}
                    app = str(cv.get("B040006") or "").strip()
                    own = str(cv.get("B040002") or "").strip()
                    peer = _chat_peer_of(cv, mod)
                    if not peer:
                        continue
                    # 账号维度不能省：同一 App 下两个本机账号可能有同名好友，
                    # 只看 (app, module, peer) 会把线索标签挂到另一个账号的会话上。
                    ent = out.setdefault((app, own, str(mod), peer),
                                         {"count": 0, "score": 0.0,
                                          "types": [], "snippets": [],
                                          "_seen": set()})
                    for ev, grade, ctype in rid2clues[rid]:
                        ent["count"] += 1
                        ent["score"] += self._CLUE_GRADE_WEIGHT.get(
                            str(grade).split("·")[0].strip(), 0.5)
                        if ctype and ctype not in ent["types"]:
                            ent["types"].append(ctype)
                        evk = ev[:60]
                        if ev and evk not in ent["_seen"] and len(ent["snippets"]) < 3:
                            ent["_seen"].add(evk)
                            ent["snippets"].append(
                                {"evidence": ev[:120], "grade": grade, "type": ctype})
        # 权重分 → 风险等级
        for ent in out.values():
            ent["risk"] = "高风险" if ent["score"] >= 4 else \
                ("中风险" if ent["score"] >= 1.5 else "低风险")
            del ent["score"]
            ent.pop("_seen", None)
        return out

    # 资金/交易类问句触发的确定性提取上限（超出截断并说明，防撑爆 LLM 上下文）
    _MONEY_EXTRACT_CAP = 300

    def save_deepdive_log(self, question: str, markdown: str, record_ids: list):
        """追问深挖记录持久化（治「重启/刷新后追问对话丢失」：前端快照仅覆盖
        同一次会话内切视图，重启后由服务端历史重建对话气泡）。追加式存 kv_meta。"""
        try:
            with self._lock:
                self._conn.execute(
                    "CREATE TABLE IF NOT EXISTS kv_meta (key TEXT PRIMARY KEY, value TEXT)")
                row = self._conn.execute(
                    "SELECT value FROM kv_meta WHERE key='deepdive_log'").fetchone()
                logs = json.loads(row[0]) if row and row[0] else []
                logs.append({"q": str(question)[:500], "md": str(markdown),
                             "rids": list(record_ids or [])[:200],
                             "ts": int(time.time())})
                self._conn.execute(
                    "INSERT OR REPLACE INTO kv_meta (key, value) VALUES ('deepdive_log', ?)",
                    (json.dumps(logs, ensure_ascii=False),))
                self._conn.commit()
        except Exception as e:
            logger.warning(f"追问记录落库失败（不影响追问本身）: {e}")


    def extract_money_transfers(self, time_range=None) -> dict:
        """资金交易确定性全量提取（治 LLM 逐词检索漏账：实测同一问题两轮答案不一致）。

        双口径，都是 SQL 直查、逐笔带 rid：
        1) 020500 聊天正文 H040001 内嵌 JSON（H040001 含 amount 字段，部分取证
           导出格式才有）——解析金额/收付方/状态。
        2) 070400 支付转账结构化模块（本工作区三份检材 640~1761 行的主账本）——
           C010007 金额、B040002/B040004 本方、B060002/B060005 对方、H040002
           方向(01=收/02=发)、occur_local 本地时间。sender/receiver 构造成
           "姓名(账号)" 形式并按 H040002 归位：收=对方发给我，发=我发对方，
           让 bridge/前端按「owner 是否在 sender/receiver 里」的既有判定照常工作。
        两口径互斥（070400 的 I010016 附言就是 020500 那条聊天文本，同源），
        020500 JSON 命中行数>0 时跳过 070400，防止同一笔钱双倍计数。
        070700/070800 红包、070600 银行卡文本为编码值，统计行数并入 notes
        提示人工调证。time_range=(start_ts, end_ts) 可选硬过滤。
        返回 {"owner": 本机账号, "rows": [{time, amount, sender, receiver, status, rid}],
              "truncated": bool, "notes": str}"""
        with self._lock:
            sql = ("SELECT id, col_values, occur_local FROM records "
                   "WHERE module_code='020500' "
                   "  AND json_extract(col_values,'$.H040001') LIKE '%\"amount\"%'")
            params: list = []
            if time_range:
                sql += " AND occur_ts >= ? AND occur_ts < ?"
                params += [float(time_range[0]), float(time_range[1]) + 1]
            sql += " ORDER BY occur_ts, id"
            rows_out, seen_tx = [], set()
            truncated = False
            chat_json_hits = 0
            try:
                cur = self._conn.execute(sql, params)
                while True:
                    batch = cur.fetchmany(500)
                    if not batch:
                        break
                    for rid, cj, oloc in batch:
                        try:
                            j = json.loads(json.loads(cj).get("H040001") or "{}")
                        except Exception:
                            continue
                        txid = str(j.get("id") or rid)  # 同一交易双侧记录 id 相同 → 去重
                        if txid in seen_tx:
                            continue
                        seen_tx.add(txid)
                        chat_json_hits += 1
                        if len(rows_out) >= self._MONEY_EXTRACT_CAP:
                            truncated = True
                            break
                        rows_out.append({
                            "time": str(oloc or "")[:19],
                            "amount": str(j.get("amount") or "?"),
                            "sender": f'{j.get("senderName") or j.get("senderAccount") or "?"}({j.get("senderAccount") or "?"})',
                            "receiver": f'{j.get("receiverName") or j.get("receiverAccount") or "?"}({j.get("receiverAccount") or "?"})',
                            "status": str(j.get("dealStatus") or ""),
                            "rid": rid,
                        })
                    if truncated:
                        break
                # 口径2：070400 支付转账模块。只在聊天 JSON 口径颗粒无收时启用——
                # 两边是同一笔钱的两种存法，并行提取会双倍计数。
                # 2026-11-07 修订（用户实检三缺陷，勿退回）：
                #   ① 金额三形态：C010007 结构化 / 附言文本（已支付¥·收款金额·
                #      退款金额·提现金额·已扣费·扣款·金额：）/ 两者皆无（未领取
                #      红包等）→ 不入明细、计数进 notes。消费行 H040002=99 无
                #      C010007，此前全部显示 +0.00（金额在 I010016 文本里）。
                #   ② 同一交易成组：同一转账ID/交易单号出 2~4 条（01/02 双视角
                #      生命周期通知）→ 按单号并组取 1 条；此前收/支各记一次双倍
                #      计数。方向判优：文本语义（你领取了=收/领取了你的=发）
                #      > 02（发出，59deaaad 四组聊天上下文逐一核实为真发出）
                #      > 01；金额组内一致（6b4be391 实测 131/131）。
                #   ③ 方向码不可盲信：99=消费/其他（非收发）；提现系钱包→银行
                #      卡划转、非对手方交易 → 不计收支，计数进 notes。
                if chat_json_hits == 0:
                    notes_parts = []   # 供 070400 路径追加无金额/提现注记（编码模块段在其后拼接）
                    sql2 = ("SELECT id, col_values, occur_local FROM records "
                            "WHERE module_code='070400'")
                    params2: list = []
                    if time_range:
                        sql2 += " AND occur_ts >= ? AND occur_ts < ?"
                        params2 += [float(time_range[0]), float(time_range[1]) + 1]
                    sql2 += " ORDER BY occur_ts, id"
                    cur = self._conn.execute(sql2, params2)
                    entries: list = []
                    while True:
                        batch = cur.fetchmany(500)
                        if not batch:
                            break
                        for rid, cj, oloc in batch:
                            try:
                                j = json.loads(cj)
                            except Exception:
                                continue
                            text = str(j.get("I010016") or "")
                            tag = str(j.get("H040002") or "")
                            # 金额：结构化 C010007 优先，附言文本形态兜底
                            amount = None
                            c007 = j.get("C010007")
                            if c007 not in (None, "", 0):
                                try:
                                    amount = float(str(c007).replace(",", ""))
                                except Exception:
                                    amount = None
                            if amount is None:
                                m_amt = (re.search(r"金额[：:]\s*([\d,]+(?:\.\d+)?)", text)
                                         or re.search(r"已支付[¥￥]\s*([\d,]+(?:\.\d+)?)", text)
                                         or re.search(r"收款金额[：:]\s*([\d,]+(?:\.\d+)?)", text)
                                         or re.search(r"退款金额[¥￥]\s*([\d,]+(?:\.\d+)?)", text)
                                         or re.search(r"提现金额[¥￥]\s*([\d,]+(?:\.\d+)?)", text)
                                         or re.search(r"已扣费[¥￥]\s*([\d,]+(?:\.\d+)?)", text)
                                         or re.search(r"扣款[¥￥]\s*([\d,]+(?:\.\d+)?)", text)
                                         or re.search(r"支付[：:]\s*([\d,]+(?:\.\d+)?)", text))
                                if m_amt:
                                    try:
                                        amount = float(m_amt.group(1).replace(",", ""))
                                    except Exception:
                                        amount = None
                            # 方向：文本语义 > 方向码（99=消费/其他，不可盲信）
                            if "你领取了" in text:
                                direction = "in"      # 我领取了对方发的红包
                            elif "领取了你的" in text:
                                direction = "out"     # 对方领取了我发的红包
                            elif "提现" in text:
                                direction = "wd"      # 钱包→银行卡，非对手方交易
                            elif "退款" in text:
                                direction = "in"      # 退款到账=资金回流
                            elif "退还" in text:
                                # 纯「已被退还/已退还」无单号形态（033813c4 主形态）：
                                # 02=我转出被退（净流零）01=对方转入我退回（净流零），
                                # 不在此定方向——分组阶段按「退回结果」归边。
                                direction = "refund"
                            elif ("已支付" in text or "已扣费" in text
                                    or "扣款" in text or "支付：" in text):
                                direction = "out"     # 消费/商户付款/自动扣费
                            elif "收款金额" in text:
                                direction = "in"      # 品牌红包收款
                            elif tag == "02":
                                direction = "out"
                            elif tag == "01":
                                direction = "in"
                            else:
                                direction = ""
                            m_tx = re.search(r"(?:转账ID|交易单号|支付号)[：:]\s*(\d{8,})", text)
                            # H040006=微信红包/转账单号（033813c4 全部行都有）——
                            # 与文本单号等价的第二并组键；C010007=0 视为无金额
                            # （88 行红包生命周期通知：已被领完/已过期/xx已领取）
                            if not m_tx:
                                h6 = str(j.get("H040006") or "")
                                if len(h6) >= 8:
                                    m_tx = re.match(r"(\d{8,})", h6)
                            if amount == 0.0:
                                amount = None
                            entries.append({
                                "rid": rid, "time": str(oloc or "")[:19],
                                "amount": amount, "dir": direction,
                                "txid": m_tx.group(1) if m_tx else "",
                                "tag": tag, "text": text, "j": j,
                            })

                    def _m_status(text: str, h15) -> str:
                        m = re.search(r"状态[：:]\s*([^\s；;，,]{2,12})", text)
                        if m:
                            return m.group(1)
                        for kw in ("已被接收", "已接收", "已收款", "已被退还", "已退还",
                                   "支付成功", "已到账", "已入账"):
                            if kw in text:
                                return kw
                        return {"3": "已收", "4": "待确认", "9": "已收"}.get(str(h15 or ""), "")

                    def _m_counterpart(text: str, j: dict) -> str:
                        for pat in (r"转账对象[：:]\s*([^\s；;，,]{1,30})",
                                    r"商户名称[：:]?\s*([^\s；;，,]{1,30})",
                                    r"\[([^\[\]]{1,24})\](?:已|退款|收款|扣款|提现)"):
                            m = re.search(pat, text)
                            if m:
                                return m.group(1)
                        return ""

                    def _emit(e: dict, direction: str, amount) -> dict:
                        j = e["j"]
                        who = (_m_counterpart(e["text"], j)
                               or str(j.get("B060005") or j.get("B060002") or "?"))
                        # 账号仅结构化转账行（01/02）追加——消费行的 B060002 是
                        # 微信支付平台 gh_ 号，追加无信息量
                        acct = str(j.get("B060002") or "")
                        if acct and e["tag"] in ("01", "02") and acct not in who:
                            who = f"{who}({acct})"
                        me = f'{j.get("B040004") or j.get("B040002") or "?"}({j.get("B040002") or "?"})'
                        if direction == "out":
                            sender, receiver = me, who
                        else:
                            sender, receiver = who, me
                        return {
                            "time": e["time"],
                            "amount": "%.2f" % amount if amount is not None else "?",
                            "sender": sender, "receiver": receiver,
                            "status": _m_status(e["text"], j.get("H150005")),
                            "rid": e["rid"],
                        }

                    grouped: dict = {}
                    singles: list = []
                    wd_seen: set = set()
                    wd_n, wd_sum = 0, 0.0
                    no_amount = 0
                    for e in entries:
                        if e["dir"] == "wd":
                            if e["amount"] is None or (e["txid"] and e["txid"] in wd_seen):
                                continue
                            if e["txid"]:
                                wd_seen.add(e["txid"])
                            wd_n += 1
                            wd_sum += e["amount"]
                            continue
                        if e["dir"] == "refund":
                            # 「已被退还/已退还」行=未达转账的通知：钱原路回去了，
                            # 净流为零。每行独立跳过（同笔的 01/02 双通知天然双双
                            # 消掉），不配对、不入明细——配对归边会把方向猜错。
                            continue
                        if e["txid"]:
                            grouped.setdefault(e["txid"], []).append(e)   # 无论有无金额：组内保留方向语义
                        elif e["amount"] is None:
                            no_amount += 1       # 无单号且无金额（未领取红包/已删通知等）
                        else:
                            singles.append(e)
                    refund_n = sum(1 for e in entries if e["dir"] == "refund")
                    final_src: list = []
                    seen_struct = set()

                    def _pick_dir(members):
                        """组内方向判优：02(发出)>01(收)>兜底in。导出工具会把
                        付款方通知误标 01（59deaaad 4239 组：01'已被接收'+02
                        '已收款'，聊天上下文确证陈凯华发出——02 才是真语义），
                        99 无方向信息。"""
                        for e in members:
                            if e["dir"] == "out":
                                return e, "out"
                        for e in members:
                            if e["dir"] == "in":
                                return e, "in"
                        return members[0], "in"

                    for members in grouped.values():
                        with_amt = [m for m in members if m["amount"] is not None]
                        if not with_amt:
                            no_amount += 1       # 整组无金额
                            continue
                        # 组内混入「退还」通知（有单号形态）：转账未达净流零，
                        # 整组丢弃，只计数。
                        if any("退还" in m["text"] for m in members):
                            refund_n += len(members)
                            continue
                        pick, direction = _pick_dir(members)
                        row = _emit(pick, direction, with_amt[0]["amount"])
                        row["time"] = min(m["time"] for m in members)
                        final_src.append((row["time"], row))
                    for e in singles:
                        j = e["j"]
                        # 无单号行保底结构去重（同 020500 路径口径：本方|对方|金额|方向|时间）
                        key = "|".join([str(j.get("B040002") or ""), str(j.get("B060002") or ""),
                                        str(e["amount"]), e["tag"], e["time"]])
                        if key in seen_struct:
                            continue
                        seen_struct.add(key)
                        final_src.append((e["time"], _emit(e, e["dir"] or "in", e["amount"])))
                    final_src.sort(key=lambda t: t[0])
                    if len(final_src) > self._MONEY_EXTRACT_CAP:
                        truncated = True
                    for _, row in final_src[:self._MONEY_EXTRACT_CAP]:
                        rows_out.append(row)
                    if no_amount:
                        notes_parts.append(f"另有{no_amount}条流水记录无金额字段（未领取红包/已删通知等），未纳入明细")
                    if refund_n:
                        notes_parts.append(f"退还类通知{refund_n}条（转账未达原路退回，净流为零）未计入收支")
                    if wd_n:
                        notes_parts.append(f"零钱提现{wd_n}笔（¥{wd_sum:.2f}）系钱包→银行卡划转，未计入收支")
                # 红包/银行卡模块：文本为编码值不可读，仅统计行数
                if chat_json_hits > 0:
                    notes_parts = []
                encoded_parts = []
                for mod, label in (("070700", "红包发出"), ("070800", "红包接收"), ("070600", "银行卡")):
                    try:
                        n = self._conn.execute(
                            "SELECT COUNT(*) FROM records WHERE module_code=?", (mod,)).fetchone()[0]
                        if n:
                            encoded_parts.append(f"{label}模块({mod}){n}行")
                    except Exception:
                        pass
                if encoded_parts:
                    notes_parts.append("；".join(encoded_parts) + "文本字段为编码值无法直读，需人工调证")
                notes = "；".join(notes_parts) + ("。" if notes_parts else "")
                owner = self._chat_owner_account("1030036") if self._conn.execute(
                    "SELECT 1 FROM records WHERE module_code IN ('020500','070400') LIMIT 1").fetchone() else ""
            except Exception as e:
                logger.warning(f"extract_money_transfers 失败: {e}")
                return {"owner": "", "rows": [], "truncated": False, "notes": ""}
        return {"owner": owner, "rows": rows_out, "truncated": truncated, "notes": notes}

    # ---- 资金异常扫描（六模型，确定性规则，2026-11-07）----
    # 设计约束（勿退回）：
    #   * 只读：复用 extract_money_transfers 的已清洗明细（退还剔除/同笔并组/
    #     方向判优都在那里做对了），本方法绝不二次解析原始行，避免口径漂移。
    #   * 绝不 raise：任何模型失败降级为跳过该模型，总有一个 summary 返回。
    #   * 确定性叙事：所有句子都是模板槽位填充，不允许 LLM 参与——同一份数据
    #     扫两次必须得到一字不差的结论（研判报告可复现）。
    #   * rid 全程携带：每个数字都能点回原始记录，人工复核走证据链。
    _ANOM_MAX_PER_MODEL = 10      # 每模型最多展开的明细条数（防撑爆会话上下文）
    _FFO_WINDOW = 600            # 快进快出时间窗（秒）
    _FFO_MIN = 500.0             # 快进快出「大额承接」门槛（元）
    _RELAY_MIN = 5               # 红包接力的最小连续笔数（1元红包×N 也是洗钱形态）
    _FAN_IN_MIN = 5              # 分散转入：24h 窗内最少进账人数
    _FAN_IN_AMT = 1000.0         # 分散转入：窗内进账总额门槛（家庭小额红包不算归集）
    _NIGHT_RATIO = 0.40          # 夜间(23-05)收支占比告警线
    _BIG_TX = 10000.0            # 单笔大额提醒线（元）
    _NIGHT_HOURS = frozenset({"23", "00", "01", "02", "03", "04", "05"})

    def anomaly_scan(self, time_range=None) -> dict:
        """资金异常六模型确定性扫描。返回 {owner, total_in, total_out,
        alerts: [{model, label, title, narrative, score, hits: [...], rids}],
        summary, notes}。

        六模型：
          fast_flow      快进快出（大额承接 + 小额红包接力两种形态）
          fan_in_out     分散转入集中转出（24h 窗）
          group_redpack  群红包高频轰炸（070400 红包文本按小时聚桶）
          round_zero     整进零出/尾数刻意（余额形态/888、999 尾数）
          night_active   夜间高频（23-05 点收支占比）
          big_tx         单笔大额（确定性提示，非嫌疑模型）
        score ∈ 0~100 仅代表规则强度（命中率×权重），非概率——
        前端/AI 都只做排序用，定性结论一律由研判人员做出。"""
        empty = {"owner": "", "total_in": 0.0, "total_out": 0.0,
                 "alerts": [], "summary": "资金流水无可分析数据", "notes": ""}
        try:
            base = self.extract_money_transfers(time_range=time_range)
        except Exception as e:
            logger.warning(f"anomaly_scan: extract 失败 {e}")
            return dict(empty)
        rows = base.get("rows") or []
        owner = base.get("owner") or ""
        # 模型⑦ 紧急号码呼出（010600 通话族，与资金流水解耦）：0 命中也要报
        # 「已扫描未发现」，保证覆盖可审计。放在资金空态提前返回之前算好。
        emergency = self.emergency_calls()
        if not rows:
            emg_alert = self._emergency_alert(emergency)
            if emg_alert:
                return {"owner": "", "total_in": 0.0, "total_out": 0.0,
                        "alerts": [emg_alert],
                        "summary": f"资金流水无可分析数据；{emg_alert['title']}",
                        "notes": ""}
            return dict(empty)

        from datetime import datetime as _dt

        def _pt(t: str) -> float:
            try:
                return _dt.strptime(str(t)[:19], "%Y-%m-%d %H:%M:%S").timestamp()
            except Exception:
                return 0.0

        # 归一事件流：本方账号出现在 sender → out；receiver → in；否则 '?'（不可判，不猜）
        evs = []
        tot_in = tot_out = 0.0
        for x in rows:
            try:
                amt = float(str(x.get("amount")))
            except Exception:
                continue
            snd, rcv = str(x.get("sender") or ""), str(x.get("receiver") or "")
            is_out = bool(owner) and owner in snd
            is_in = bool(owner) and owner in rcv
            d = "out" if is_out else ("in" if is_in and not is_out else "?")
            if d == "out":
                tot_out += amt
            elif d == "in":
                tot_in += amt
            evs.append({"t": str(x.get("time") or ""), "ts": _pt(x.get("time") or ""),
                        "amt": amt, "dir": d,
                        "peer": (rcv if d == "out" else snd), "rid": x.get("rid") or ""})
        evs.sort(key=lambda e: e["ts"])
        alerts: list = []

        def _money(v: float) -> str:
            return f"{v:,.2f}"

        # ---- 模型① 快进快出 ----
        try:
            ins = [e for e in evs if e["dir"] == "in"]
            outs = [e for e in evs if e["dir"] == "out"]
            big_pairs, small_chains = [], []
            used_out: set = set()
            for ei in ins:
                if not ei["ts"]:
                    continue
                for eo in outs:
                    if eo["rid"] in used_out or not eo["ts"]:
                        continue
                    gap = eo["ts"] - ei["ts"]
                    if 0 <= gap <= self._FFO_WINDOW:
                        # 大额承接：近全额转出（≥80% 且 ≥_FFO_MIN）
                        if ei["amt"] >= self._FFO_MIN and eo["amt"] >= ei["amt"] * 0.8:
                            big_pairs.append((ei, eo, gap))
                            used_out.add(eo["rid"])
                            break       # 一笔进账只配一次最优出账
                        # 小额接力：同额（±0.01）快速过账，≥_RELAY_MIN 笔成链
                        elif abs(ei["amt"] - eo["amt"]) < 0.011:
                            small_chains.append((ei, eo, gap))
                            used_out.add(eo["rid"])
                            break
            if big_pairs:
                big_pairs.sort(key=lambda p: -p[0]["amt"])
                shown = big_pairs[:self._ANOM_MAX_PER_MODEL]
                hits = [{
                    "text": f"{ei['t']} 收 {_money(ei['amt'])} 元（{ei['peer'][:20]}）→ "
                            f"{int(gap)} 秒后转出 {_money(eo['amt'])} 元（{eo['peer'][:20]}）",
                    "rid": ei["rid"]} for ei, eo, gap in shown]
                tot = sum(ei["amt"] for ei, _, _ in big_pairs)
                alerts.append({
                    "model": "fast_flow", "label": "快进快出",
                    "title": f"账户存在{len(big_pairs)}笔“快进快出”资金过账",
                    "narrative": (f"该账户在收到大额转账后 {self._FFO_WINDOW // 60} 分钟内"
                                  f"即将{_money(tot)}元转出，留存率极低，符合资金中转/过账户特征。"
                                  f"最典型一笔：{_money(big_pairs[0][0]['amt'])}元进账后仅"
                                  f"{int(big_pairs[0][2])}秒即转出。"),
                    "score": min(95, 60 + len(big_pairs) * 5), "hits": hits,
                    "rids": [h["rid"] for h in hits]})
            if small_chains:
                by_day: dict = {}
                for ei, eo, gap in small_chains:
                    by_day.setdefault(ei["t"][:10], []).append((ei, eo, gap))
                # 链长门槛：单笔“收了顺手转给家人”是正常生活，成链才算接力
                hot_days = sorted(
                    ((d, lst) for d, lst in by_day.items()
                     if len(lst) >= self._RELAY_MIN),
                    key=lambda kv: -len(kv[1]))
                if hot_days:
                    top_day, top_list = hot_days[0]
                    shown = top_list[:self._ANOM_MAX_PER_MODEL]
                    hits = [{
                        "text": f"{ei['t'][11:19]} 收 {_money(ei['amt'])} 元（{ei['peer'][:16]}）→ "
                                f"{int(gap)} 秒后原额转出（{eo['peer'][:16]}）",
                        "rid": ei["rid"]} for ei, eo, gap in shown]
                    alerts.append({
                        "model": "fast_flow", "label": "小额快速过账",
                        "title": f"{top_day} 当日{len(top_list)}笔同额资金“秒转”",
                        "narrative": (f"{top_day} 当天出现{len(top_list)}笔“收到即原额转出”"
                                      f"（单笔{_money(top_list[0][0]['amt'])}元级、间隔数十秒），"
                                      f"呈红包接力/跑分过账特征，建议核对当日聊天背景确认资金用途。"),
                        "score": min(85, 50 + len(top_list) * 3), "hits": hits,
                        "rids": [h["rid"] for h in hits]})
        except Exception as e:
            logger.warning(f"anomaly_scan fast_flow 失败(跳过): {e}")

        # ---- 模型② 分散转入集中转出（24h 窗）----
        try:
            win = 86400
            best = None
            for i, ei in enumerate(evs):
                if ei["dir"] != "in":
                    continue
                peers, amt_sum = {}, 0.0
                for ej in evs[i:]:
                    if ej["ts"] - ei["ts"] > win:
                        break
                    if ej["dir"] == "in":
                        peers[ej["peer"]] = peers.get(ej["peer"], 0) + ej["amt"]
                        amt_sum += ej["amt"]
                n_peers = len(peers)
                # 人数与金额双门槛：家庭群小额红包拼人数也能凑够，加金额线滤掉
                if (n_peers >= self._FAN_IN_MIN and amt_sum >= self._FAN_IN_AMT
                        and (best is None or n_peers > best[1])):
                    # 24h 窗内的转出去向集中度
                    out_peers: dict = {}
                    for ej in evs:
                        if ei["ts"] <= ej["ts"] <= ei["ts"] + win and ej["dir"] == "out":
                            out_peers[ej["peer"]] = out_peers.get(ej["peer"], 0) + ej["amt"]
                    best = (ei["t"], n_peers, amt_sum, peers, out_peers)
            if best:
                t0, n_peers, amt_sum, peers, out_peers = best
                top_out = sorted(out_peers.items(), key=lambda kv: -kv[1])[:2]
                out_sum = sum(out_peers.values())
                if out_peers:
                    out_desc = "、".join(f"{k[:14]} {_money(v)}元" for k, v in top_out)
                    out_shape = (f"同期资金去向集中在{len(out_peers)}个对象"
                                 f"（{out_desc}），合计转出{_money(out_sum)}元")
                else:
                    out_shape = f"同期账面无对应转出（资金可能经提现离场，账面缺口{_money(amt_sum - out_sum)}元）"
                hits = [{"text": f"{p[:20]} {_money(v)} 元", "rid": ""}
                        for p, v in sorted(peers.items(), key=lambda kv: -kv[1])
                        [:self._ANOM_MAX_PER_MODEL]]
                alerts.append({
                    "model": "fan_in_out", "label": "分散转入集中转出",
                    "title": f"24小时内{len(peers)}人转入{_money(amt_sum)}元"
                             + (f"，转出集中于{len(out_peers)}个对象" if out_peers else "，账面无对应流出"),
                    "narrative": (f"{t0[:19]} 起 24 小时内，{len(peers)} 个不同来源"
                                  f"分笔转入合计{_money(amt_sum)}元；{out_shape}。"
                                  f"多人归集→少数账户流出（或有账户无流出的归集沉淀）"
                                  f"的漏斗形态常见于收卡/跑分团伙的资金归集环节。"),
                    "score": min(90, 55 + n_peers * 3), "hits": hits, "rids": []})
        except Exception as e:
            logger.warning(f"anomaly_scan fan_in_out 失败(跳过): {e}")

        # ---- 模型③ 群红包高频轰炸（070400 红包文本按小时聚桶）----
        try:
            like = ("SELECT id, col_values, occur_local FROM records "
                    "WHERE module_code='070400' AND ("
                    " json_extract(col_values,'$.I010016') LIKE '%领取了%'"
                    " OR json_extract(col_values,'$.I010016') LIKE '%发出红包%'"
                    " OR json_extract(col_values,'$.I010016') LIKE '%已被接收%')")
            params: list = []
            if time_range:
                like += " AND occur_ts >= ? AND occur_ts < ?"
                params += [float(time_range[0]), float(time_range[1]) + 1]
            hour_bucket: dict = {}
            # 读规范：连接 check_same_thread=False，跨线程访问必须持 _lock
            # 串行化（与全库读方法同一口径），否则与入库线程并发时会撞连接。
            with self._lock:
                cur = self._conn.execute(like, params)
                while True:
                    batch = cur.fetchmany(300)
                    if not batch:
                        break
                    for rid, cj, oloc in batch:
                        try:
                            j = json.loads(cj)
                        except Exception:
                            continue
                        text = str(j.get("I010016") or "")
                        if "红包" not in text and "领取" not in text:
                            continue
                        key = str(oloc or "")[:13]      # YYYY-MM-DD HH
                        if len(key) == 13:
                            hour_bucket.setdefault(key, []).append(
                                {"text": text[:60], "rid": rid})
            rp_hours = sorted(hour_bucket.items(), key=lambda kv: -len(kv[1]))
            RP_PER_HOUR = 20
            burst = [(h, lst) for h, lst in rp_hours if len(lst) >= RP_PER_HOUR]
            if burst:
                h0, lst0 = burst[0]
                shown = lst0[:self._ANOM_MAX_PER_MODEL]
                alerts.append({
                    "model": "group_redpack", "label": "红包高频",
                    "title": f"{h0} 时段 1 小时内收发红包 {len(lst0)} 个",
                    "narrative": (f"{h0}:00 前后一小时内出现{len(lst0)}个红包收发记录"
                                  f"（{len(burst)}个时段达到{RP_PER_HOUR}个/小时的密集线），"
                                  f"红包刷屏式收发常被用于群内跑分结算或赌博分账，"
                                  f"建议结合该时段群聊内容定性。"),
                    "score": min(88, 55 + len(lst0)), "hits": [h for h in shown],
                    "rids": [h["rid"] for h in shown]})
        except Exception as e:
            logger.warning(f"anomaly_scan group_redpack 失败(跳过): {e}")

        # ---- 模型④ 整进零出/尾数刻意 ----
        try:
            nice = [e for e in evs if e["dir"] == "in" and (
                e["amt"] % 100 == 0 or str(f"{e['amt']:.2f}").endswith(("8.88", "88.88", "9.99", "99.99", "888.88")))]
            zero_out = tot_in > 0 and tot_out == 0
            if zero_out and len(nice) >= self._FAN_IN_MIN:
                shown = nice[:self._ANOM_MAX_PER_MODEL]
                hits = [{"text": f"{e['t']} 收 {_money(e['amt'])} 元（{e['peer'][:20]}）",
                         "rid": e["rid"]} for e in shown]
                alerts.append({
                    "model": "round_zero", "label": "整进零出",
                    "title": f"累计流入{_money(tot_in)}元，无任何主动流出，"
                             f"其中{len(nice)}笔为整数/刻意尾数",
                    "narrative": (f"该账户共流入{_money(tot_in)}元（{len(nice)}笔整数"
                                  f"或 8/9 结尾刻意金额），但从未主动转出——只进不出"
                                  f"常见于收款码出租、收卡囤钱的“水房”账户，"
                                  f"资金大概率经提现或其他渠道离场。"),
                    "score": min(80, 50 + len(nice) * 4), "hits": hits,
                    "rids": [h["rid"] for h in hits]})
        except Exception as e:
            logger.warning(f"anomaly_scan round_zero 失败(跳过): {e}")

        # ---- 模型⑤ 夜间高频 ----
        try:
            night = [e for e in evs if e["t"][11:13] in self._NIGHT_HOURS]
            ratio = len(night) / len(evs) if evs else 0
            if ratio > self._NIGHT_RATIO and len(night) >= 5:
                shown = sorted(night, key=lambda e: -e["amt"])[:self._ANOM_MAX_PER_MODEL]
                n_amt = sum(e["amt"] for e in night)
                hits = [{"text": f"{e['t']} {'收' if e['dir'] == 'in' else '支'} "
                                 f"{_money(e['amt'])} 元（{e['peer'][:20]}）",
                         "rid": e["rid"]} for e in shown]
                alerts.append({
                    "model": "night_active", "label": "夜间高频",
                    "title": f"{int(ratio * 100)}% 资金行为发生在夜间(23点-05点)",
                    "narrative": (f"全部{len(evs)}笔收支中有{len(night)}笔"
                                  f"（{int(ratio * 100)}%）发生在深夜至凌晨时段，"
                                  f"夜间金额合计{_money(n_amt)}元。正常生活消费极少"
                                  f"如此集中，规避监管时段操作是洗钱/赌博结算的典型习惯。"),
                    "score": min(75, 45 + int(ratio * 50)), "hits": hits,
                    "rids": [h["rid"] for h in hits]})
        except Exception as e:
            logger.warning(f"anomaly_scan night_active 失败(跳过): {e}")

        # ---- 模型⑥ 单笔大额（确定性提示）----
        try:
            bigs = [e for e in evs if e["amt"] >= self._BIG_TX]
            if bigs:
                bigs.sort(key=lambda e: -e["amt"])
                shown = bigs[:self._ANOM_MAX_PER_MODEL]
                hits = [{"text": f"{e['t']} {'收' if e['dir'] == 'in' else '支'} "
                                 f"{_money(e['amt'])} 元（{e['peer'][:20]}）",
                         "rid": e["rid"]} for e in shown]
                top = bigs[0]
                alerts.append({
                    "model": "big_tx", "label": "单笔大额",
                    "title": f"出现{len(bigs)}笔≥1万元的交易，最大{_money(top['amt'])}元",
                    "narrative": (f"最大一笔为 {top['t']} {'收入' if top['dir'] == 'in' else '支出'}"
                                  f" {_money(top['amt'])} 元（对手方 {top['peer'][:20]}）。"
                                  f"大额交易需核实交易背景与用途，判断是否与案件事实相关。"),
                    "score": min(70, 40 + len(bigs) * 10), "hits": hits,
                    "rids": [h["rid"] for h in hits]})
        except Exception as e:
            logger.warning(f"anomaly_scan big_tx 失败(跳过): {e}")

        # ---- 模型⑦ 紧急号码呼出（110/120/119/122，通话族确定性旁证）----
        # 呼出紧急号码是暴力/紧急事件的强信号（内网实录出现过呼出 110 被六模型
        # 漏掉）。命中时强提示；0 命中也产出说明条目（低分）——「已扫描 N 条
        # 通话、未发现」让覆盖可审计，模型不会臆测「没提=没查」。
        try:
            emg = self._emergency_alert(emergency)
            if emg:
                alerts.append(emg)
        except Exception as e:
            logger.warning(f"anomaly_scan emergency_call 失败(跳过): {e}")

        alerts.sort(key=lambda a: -a.get("score", 0))
        if alerts:
            top = alerts[0]
            if len(alerts) == 1:
                summary = f"资金预警：{top['title']}"
            else:
                summary = (f"资金预警{len(alerts)}项，最需关注：{top['title']}"
                           f"（{alerts[1]['label']}等）")
        else:
            summary = f"资金流水{len(rows)}笔未触发预警模型，暂无明显异常形态"
        return {"owner": owner, "total_in": round(tot_in, 2),
                "total_out": round(tot_out, 2),
                "alerts": alerts, "summary": summary,
                "notes": base.get("notes") or ""}

    def _emergency_alert(self, emergency: dict) -> Optional[dict]:
        """模型⑦ 的告警条目组装（命中与 0 命中两种形态）。

        命中 → score 92（仅次于快进快出的确定性旁证，排序置顶）、逐条带 rid；
        0 命中 → score 1 的说明条目（已扫描 N 条通话、未发现），保证可审计。
        通话族无数据（scanned=0）时不产条目——没有扫描对象就无所谓覆盖。"""
        scanned = int(emergency.get("scanned") or 0)
        hits_raw = emergency.get("hits") or []
        if scanned <= 0:
            return None
        if hits_raw:
            shown = hits_raw[:self._ANOM_MAX_PER_MODEL]
            hits = [{"text": f"{h['time']} 呼出 {h['peer']}", "rid": h["rid"]}
                    for h in shown]
            top = hits_raw[0]
            return {
                "model": "emergency_call", "label": "紧急号码呼出",
                "title": f"检材中存在{len(hits_raw)}次呼出紧急号码"
                         f"（{len(set(h['peer'] for h in hits_raw))}个号码）",
                "narrative": (f"通话记录显示该号码曾{len(hits_raw)}次主动拨打紧急电话"
                              f"（首次 {top['time']} 呼出 {top['peer']}），"
                              f"呼出 110/120/119/122 是当事人遭遇或目击暴力、事故、"
                              f"紧急事件的确定性旁证，与资金模型独立，务必在时间轴上"
                              f"对照同期聊天/通话内容核实事件背景。"),
                "score": 92, "hits": hits,
                "rids": [h["rid"] for h in hits]}
        return {
            "model": "emergency_call", "label": "紧急号码呼出",
            "title": f"已扫描{scanned}条通话记录，未发现呼出紧急号码(110/120/119/122)",
            "narrative": (f"全部{scanned}条通话记录中无呼出 110/120/119/122 的记录，"
                          f"即无「当事人主动报警/求救」类旁证。此为覆盖说明而非异常，"
                          f"无需进一步排查。"),
            "score": 1, "hits": [], "rids": []}

    def _chat_owner_account(self, app_code: str) -> str:
        """取某 App 下消息数最多的 B040002 账号（最可能为被采集人本人）。"""
        with self._lock:
            row = self._conn.execute(
                "SELECT json_extract(col_values,'$.B040002') AS acc, COUNT(*) AS cnt "
                f"FROM records WHERE {CHAT_WHERE} "
                "  AND json_extract(col_values,'$.B040006') = ? "
                "  AND json_extract(col_values,'$.B040002') IS NOT NULL "
                "  AND json_extract(col_values,'$.B040002') != '' "
                "GROUP BY acc ORDER BY cnt DESC LIMIT 1",
                (app_code,)
            ).fetchone()
        return str(row[0] or "").strip() if row else ""

    # 紧急号码白名单：110 报警 / 120 急救 / 119 火警 / 122 交通事故。
    # 呼出本身就是强信号（暴力/紧急事件的确定性旁证），无论案件类型都要显式报出。
    _EMERGENCY_NUMBERS = frozenset({"110", "120", "119", "122"})

    def emergency_calls(self) -> dict:
        """通话族(010600)呼出紧急号码的确定性统计（第七规则数据源）。

        列码为真实检材实测口径（task_033813c4 等 7 个库抽查）：
          B070003 = 对端号码（呼出时即被叫）
          H040002 = 本地动作 01=接收 / 02=发送（gab_dict 同口径）
        只认呼出（02）：呼入是公安机关/医院打回来的回访，语义完全不同。
        返回 {scanned: 通话族活行总数, hits: [{time, peer, module_code, rid}]}，
        hits 按时间正序、全量返回（呼出紧急号码本身低频，无需截断）。
        """
        out = {"scanned": 0, "hits": []}
        try:
            with self._lock:
                out["scanned"] = int(self._conn.execute(
                    "SELECT COUNT(*) FROM records "
                    "WHERE module_code = '010600' AND deleted = 0").fetchone()[0])
                rows = self._conn.execute(
                    "SELECT id, occur_local, json_extract(col_values,'$.B070003') "
                    "FROM records WHERE module_code = '010600' AND deleted = 0 "
                    "AND json_extract(col_values,'$.H040002') = '02' "
                    "AND json_extract(col_values,'$.B070003') IN ('110','120','119','122') "
                    "ORDER BY occur_local ASC").fetchall()
            for rid, oloc, peer in rows:
                out["hits"].append({
                    "time": str(oloc or ""),
                    "peer": str(peer or "").strip(),
                    "module_code": "010600",
                    "rid": str(rid or ""),
                })
        except Exception as e:  # noqa: BLE001 - 与其他读方法同口径：失败降级为空
            logger.warning(f"emergency_calls 失败(跳过): {e}")
        return out

    def get_chat_messages(self, app_code: str, module_code: str = "",
                          peer_account: str = "",
                          limit: int = 100, offset: int = 0,
                          jump_id: str = "", jump_ts: float = 0,
                          owner_account: str = "", media: str = "") -> dict:
        """某 App+会话的消息列表（时间正序，分页），用于微信式聊天窗口渲染。

        私聊(020500)：按 app_code + module_code + 对方账号(B060002) 过滤，
          H040002(本地动作 01=收/02=发)决定方向；接收方显示好友昵称(B060005)。
        群聊(020600)：按 app_code + 群组ID(B040017=peer_account) 过滤，
          发送者(B060002)==本机账号(B040002) → sent(右)，否则 received(左)；
          每条消息的发送者显示 B060005(发送者昵称)。
        jump_id：全局搜索命中消息的 record id（字符串，如 'xxx.zip/13/3966#hash'），
          给定后直接定位其所在页（返回 offset 为实际使用的偏移，前端据此换算页码）。
        jump_ts：时间跳转锚点（UTC Unix 秒）。jump_id 为空时生效——按排序键计算
          目标时间点前消息数换算所在页，并返回 anchor_id（目标时间后第一条消息，
          无则最后一条），供前端滚动居中+高亮。

        返回 {total, owner_account, offset, anchor_id, messages:[{id, module_code, time, sender,
              sender_account, body, direction, deleted, peer_account, peer_nickname}]}。"""
        ac = str(app_code or "").strip()
        mc = str(module_code or "").strip()
        pa = str(peer_account or "").strip()
        if not ac or not mc:
            return {"total": 0, "owner_account": "", "offset": 0, "messages": [],
                    "applied_limit": 0, "capped": False}
        # 单页上限（D6）：超过就截到 CHAT_PAGE_MAX 并在响应里说明，调用方不必
        # 靠「两个 limit 返回字节数一样」去猜自己是不是被静默截断了。
        requested = _as_positive_int(limit, 100)
        lim = max(1, min(requested, CHAT_PAGE_MAX))
        where, params = self._chat_conv_where(ac, mc, pa, owner_account)
        # 媒体 Tab（P1 聊天三栏）：media 非空时按类型过滤。谓词与 chat_conversations
        # 物化计数同口径（图片/语音/视频=J050021 码），保证「Tab 计数 = 过滤后条数」。
        media_pred = _CHAT_MEDIA_PREDICATES.get(str(media or "").strip())
        if media_pred:
            where = f"({where}) AND {media_pred}"
        with self._lock:
            total = self._conn.execute(
                f"SELECT COUNT(*) FROM records WHERE {where}", params
            ).fetchone()[0]
            # 搜索定位：命中消息确属本会话时，按排序键计算其名次并换算为页对齐偏移
            used_offset = max(0, int(offset))
            jid = str(jump_id or "").strip()
            if jid:
                # 注意占位符顺序：id=? 在 where 条件之前，参数须 (jid,) + params
                member = self._conn.execute(
                    f"SELECT 1 FROM records WHERE id = ? AND {where}",
                    (jid,) + params).fetchone()
                # 取目标行的排序键 (NULL尾标记, occur_ts, id)，与 ORDER BY 完全一致
                tgt = self._conn.execute(
                    "SELECT CASE WHEN occur_ts IS NULL THEN 1 ELSE 0 END, "
                    "COALESCE(occur_ts,0), id FROM records WHERE id = ?",
                    (jid,)).fetchone()
                if member and tgt:
                    rank = self._conn.execute(
                        f"SELECT COUNT(*) FROM records WHERE {where} AND "
                        "(CASE WHEN occur_ts IS NULL THEN 1 ELSE 0 END, COALESCE(occur_ts,0), id) < (?,?,?)",
                        params + tuple(tgt)).fetchone()[0]
                    used_offset = (rank // lim) * lim
            # 时间跳转：定位目标时间点附近（jump_id 优先，二选一）
            anchor_id = ""
            if not jid and jump_ts:
                try:
                    jts = float(jump_ts)
                except (TypeError, ValueError):
                    jts = 0
                if jts > 0:
                    # 目标时间前的消息数（排序键与 ORDER BY 一致：NULL 时间排最后）
                    rank = self._conn.execute(
                        f"SELECT COUNT(*) FROM records WHERE {where} AND "
                        "(CASE WHEN occur_ts IS NULL THEN 1 ELSE 0 END, COALESCE(occur_ts,0), id) < (0,?,'')",
                        params + (jts,)).fetchone()[0]
                    # 目标时间晚于全部消息 → 直接落最后一页
                    used_offset = (min(rank, max(total - 1, 0)) // lim) * lim
                    # 锚点消息：目标时间后第一条；无（晚于全部）则取最后一条有效时间消息
                    arow = self._conn.execute(
                        f"SELECT id FROM records WHERE {where} AND occur_ts IS NOT NULL "
                        "AND occur_ts >= ? ORDER BY occur_ts, id LIMIT 1",
                        params + (jts,)).fetchone()
                    if not arow:
                        arow = self._conn.execute(
                            f"SELECT id FROM records WHERE {where} AND occur_ts IS NOT NULL "
                            "ORDER BY occur_ts DESC, id DESC LIMIT 1", params).fetchone()
                    anchor_id = str(arow[0]) if arow else ""
            rows = self._conn.execute(
                f"SELECT id, module_code, col_values, occur_ts, occur_local "
                f"FROM records WHERE {where} "
                f"ORDER BY CASE WHEN occur_ts IS NULL THEN 1 ELSE 0 END, occur_ts, id "
                f"LIMIT ? OFFSET ?",
                params + (lim, used_offset)
            ).fetchall()
        msgs = []
        talks = []   # 与 msgs 同序：H040006 聊天记录ID，用于查 090200 媒体旁证
        peer_acc = pa   # 私聊=好友账号；群聊=群组ID
        peer_nick = ""
        owner_seen = str(owner_account or "").strip()
        for rid, mod, cj, ots, oloc in rows:
            try:
                cv = json.loads(cj) if cj else {}
            except Exception:
                cv = {}
            body = str(cv.get("H040001") or "").strip()
            media = str(cv.get("J050021") or "").strip()   # 01文本 02图片 03语音 04视频
            my_acc = str(cv.get("B040002") or "").strip()    # 本机账号
            my_nick = str(cv.get("B040004") or "").strip()   # 本机昵称
            if my_acc and not owner_seen:
                owner_seen = my_acc
            deleted = str(cv.get("H010029") or "").strip() == "1"
            # 方向由注册表判定：H040002=99 是系统提示，不属于任何一方的发言，
            # 不能画成对方说的话（实测单库 2,570 行撤回/红包/入群提示曾被这样误画）。
            direction = direction_of(cv, mod, my_acc)
            if kind_of(mod) == GROUP:
                # 群聊：B060002=发送者账号 B060005=发送者昵称
                snick = str(cv.get("B060005") or "").strip()
                sacc = str(cv.get("B060002") or "").strip()
            elif direction == "sent":
                # 私聊：发送者即本机账号
                snick, sacc = my_nick, my_acc
            else:
                snick = str(cv.get("B060005") or "").strip()
                sacc = str(cv.get("B060002") or "").strip()
            if direction == "notice":
                snick, sacc = "", ""
            msgs.append({
                "id": str(rid or ""),
                "module_code": str(mod or ""),
                "time": str(oloc or ""),
                # 数值时间戳：时间轴需要把已加载消息映射到轴的数值位置（occur_local 是可读文本）
                "ts": float(ots) if ots is not None else 0.0,
                "sender": snick,
                "sender_account": sacc,
                "body": body,
                # 媒体类型码：图片/语音/视频消息的正文常是附件相对路径，
                # 前端据此画类型块，不必把路径当正文给调查员看。
                "media": media,
                # 媒体落盘信息：{p: 相对路径, name: 显示名, size: 字节, kind: image|voice|video}
                # 落盘过才有值；未导出/未落盘时保持 None，前端维持类型块降级。
                "media_file": None,
                "direction": direction,
                "deleted": deleted,
                "peer_account": peer_acc,
                "peer_nickname": peer_nick,
            })
            talks.append(str(cv.get("H040006") or "").strip())
        self._attach_media_files(msgs, talks)
        return {"total": total, "owner_account": owner_seen, "offset": used_offset,
                "anchor_id": anchor_id, "messages": msgs,
                # D6：实际生效的单页条数与「是否被截断」。前端页码条据此提示
                # 「单页上限 500 条」，API 调用方也不会把 5000 当成已生效。
                "applied_limit": lim, "capped": requested > lim}

    def chat_media_counts(self, app_code: str, module_code: str = "",
                          peer_account: str = "", owner_account: str = "") -> dict:
        """会话内「文件 / 转账类」消息计数（一次扫描同时算两个）。

        图片/语音/视频的计数已在 chat_conversations 物化（img/voice/video_count），
        前端直接用；文件/转账按 H040001 前缀判定（与媒体 Tab 过滤谓词同口径），
        没有物化列，这里按需 COUNT，不加列、不回填。
        """
        ac = str(app_code or "").strip()
        mc = str(module_code or "").strip()
        pa = str(peer_account or "").strip()
        if not ac or not mc:
            return {"file": 0, "transfer": 0}
        where, params = self._chat_conv_where(ac, mc, pa, owner_account)
        with self._lock:
            row = self._conn.execute(
                "SELECT "
                f"SUM(CASE WHEN {_CHAT_MEDIA_PREDICATES['file']} THEN 1 ELSE 0 END), "
                f"SUM(CASE WHEN {_CHAT_MEDIA_PREDICATES['transfer']} THEN 1 ELSE 0 END) "
                f"FROM records WHERE {where}", params).fetchone()
        return {"file": int(row[0] or 0), "transfer": int(row[1] or 0)}

    def chat_transcript(self, app_code: str, module_code: str, peer_account: str,
                        owner_account: str = "", char_budget: int = 24000) -> dict:
        """整个会话的纯文本转录（AI 摘要的输入）。

        与 ``get_chat_messages``（分页、给前端渲染）不同，这里直接产出模型能读的
        「[时间] 说话人: 正文」行：
        · 已识别的语音/图片/视频用转写/描述替换路径，未识别的写 ``[图片·未识别]``
          占位——媒体悄悄缺席会让摘要把「没看到」当「没有」；
        · 超长保头保尾（前 70% + 后 30% 预算），中间插省略标记：摘要既要看得见
          开头的关系背景，也要看得见最近的状态；
        · 撤回/删除的消息标注 ``（已撤回）``，这类行本身是研判信号。
        """
        ac = str(app_code or "").strip()
        mc = str(module_code or "").strip()
        pa = str(peer_account or "").strip()
        if not ac or not mc or not pa:
            return {"total": 0, "text": "", "truncated": False, "owner_account": ""}
        where, params = self._chat_conv_where(ac, mc, pa, owner_account)
        with self._lock:
            total = self._conn.execute(
                f"SELECT COUNT(*) FROM records WHERE {where}", params).fetchone()[0]
            rows = self._conn.execute(
                f"SELECT module_code, col_values, occur_local FROM records WHERE {where} "
                f"ORDER BY CASE WHEN occur_ts IS NULL THEN 1 ELSE 0 END, occur_ts, id",
                params).fetchall()
        vmap = self.voice_texts()
        lines: list[str] = []
        owner_seen = str(owner_account or "").strip()
        for mod, cj, oloc in rows:
            try:
                cv = json.loads(cj) if cj else {}
            except Exception:
                cv = {}
            my_acc = str(cv.get("B040002") or "").strip()
            if my_acc and not owner_seen:
                owner_seen = my_acc
            body = str(cv.get("H040001") or "").strip()
            media = str(cv.get("J050021") or "").strip()
            deleted = str(cv.get("H010029") or "").strip() == "1"
            # 系统提示（H040002=99）不是任何一方的发言：写成「系统提示: …」，
            # 否则摘要把「你撤回了一条消息」记成对方说的话。
            _dir = direction_of(cv, mod, my_acc)
            if _dir == "notice":
                sender = "系统提示"
            elif kind_of(mod) == GROUP:
                sender = str(cv.get("B060005") or "").strip() or "成员"
            else:
                sender = (str(cv.get("B040004") or "").strip() or "我") if _dir == "sent" \
                    else (str(cv.get("B060005") or "").strip() or "对方")
            # 媒体消息：路径换成文字（已识别）或占位（未识别）。
            # 关键闸门：只有「正文确实是媒体引用」才替换——即要么命中
            # media_files 登记（vmap 覆盖全部已登记文件），要么长得像文件
            # 路径。纯文本消息（「给你介绍是钢铛一起用呀」）norm_key 也会
            # 产出非空 key，但 vmap 查不到、也不含路径特征，必须原样保留，
            # 否则整段会话被冒充成 [附件·未识别]，摘要会谎报「没有文字」。
            kind_hint = {"02": "image", "03": "voice", "04": "video"}.get(media, "")
            try:
                from engine import media_store
                if body and not media_store.is_remote(body):
                    key = media_store.norm_key(body)
                else:
                    key = ""
            except Exception:  # noqa: BLE001
                key = ""
            hit = vmap.get(key.lower()) if key else None
            pathish = bool(key) and bool(
                _PATH_TAIL_RE.search(body) or ("/" in body) or ("\\" in body))
            if key and (hit is not None or pathish):
                if hit and hit.get("text"):
                    label = {"voice": "语音", "image": "图片", "video": "视频"}.get(
                        str(hit.get("kind") or ""), "附件")
                    body = f"[{label}·识别] {str(hit['text']).strip()}"
                else:
                    kind = kind_hint or (str(hit.get("kind")) if hit else "") or "file"
                    name = {"image": "图片", "voice": "语音", "video": "视频"}.get(kind, "附件")
                    body = f"[{name}·未识别]"
            if not body:
                continue  # 空行（纯系统占位）对摘要是噪声
            if deleted:
                body += "（已撤回）"
            when = str(oloc or "").strip()
            lines.append(f"[{when}] {sender}: {body}")
        text = "\n".join(lines)
        truncated = False
        budget = max(4000, int(char_budget))
        if len(text) > budget:
            head = int(budget * 0.7)
            tail = budget - head
            cut = text[head:].find("\n")
            head_end = head + cut if cut >= 0 else head
            tail_start = text.rfind("\n", len(text) - tail)
            text = (text[:head_end] + f"\n……[中间省略约 "
                    f"{max(0, total - len(lines))} 条中的大部分消息]……\n"
                    + text[tail_start + 1:])
            truncated = True
        return {"total": int(total), "text": text, "truncated": truncated,
                "owner_account": owner_seen}

    def voice_texts(self) -> dict:
        """``rel_key`` → ``{"text": 正文, "kind": voice|image|video}``。

        引擎的分析链是纯文本的：语音消息在事件块 / 记录取样里只剩一个音频
        文件名，还会被「纯媒体路径」的噪声过滤整行丢掉——听不见的语音对研判
        等于不存在。取正文的地方用这张表把那一行换成真正说的话。

        同一条通道也承载**图片画面描述**和**视频深度分析**（三者共用
        ``media_texts`` 表）：图片只换掉那一行路径，模型就能「看见」图片里的
        文字与物品；视频是音轨 + 抽帧合成的两段。``kind`` 让调用方能标对来源。

        **未识别占位**：已登记但还没有可用描述的媒体（没跑到/静音/解码失败）
        也进表，``text`` 为空——调用方据此显示 ``[图片·未识别]`` 占位而不是
        让路径被噪声过滤丢掉。媒体悄悄消失会让模型误判「没有证据」。
        """
        try:
            with self._lock:
                rows = self._conn.execute(
                    "SELECT rel_key, text, engine FROM media_texts "
                    "WHERE status='ok' AND length(text) > 0").fetchall()
                pending = self._conn.execute(
                    "SELECT f.rel_key, f.ext FROM media_files f "
                    "WHERE NOT EXISTS (SELECT 1 FROM media_texts t "
                    "WHERE t.rel_key = f.rel_key AND t.status='ok' AND length(t.text)>0)"
                ).fetchall()
        except Exception:  # noqa: BLE001 - 旧库没有转写表
            return {}
        out: dict = {}
        for key, text, engine in rows:
            body = str(text or "")
            if not body:
                continue
            tag = str(engine or "")
            if tag.startswith("vision") and "+" in tag:
                kind = "video"
            elif tag.startswith("vision"):
                kind = "image"
            else:
                kind = "voice"
            out[str(key).lower()] = {"text": body, "kind": kind}
        try:
            from engine import media_store
            for key, ext in pending:
                k = str(key).lower()
                if k not in out:
                    out[k] = {"text": "", "kind": media_store.kind_by_ext(str(ext or ""))}
        except Exception:  # noqa: BLE001 - 占位失败只影响显示，不影响已有正文
            pass
        return out

    def media_texts_search(self, query: str, kind: str = "", limit: int = 20) -> dict:
        """检索已识别媒体正文（语音转写 / 图片描述 / 视频摘要）。

        检索本身在 ``media_store.search_texts``（那里说明了「为什么用 LIKE 不建
        FTS」与「只认 status=ok」）；这里只负责**持锁**——task 库只有一根连接
        （``check_same_thread=False`` + ``_lock`` 串行化），旁路直接动 ``_conn``
        会和查询线程撞车。

        @param query - 关键词。
        @param kind - voice/image/video；空 = 全部。
        @param limit - 返回条数（默认 20，上限 100）。
        @returns media_store.search_texts 的结果字典。
        """
        from engine import media_store
        with self._lock:
            return media_store.search_texts(self._conn, query, kind, limit)

    def _attach_media_files(self, msgs: list, talks: list) -> None:
        """给一页消息补媒体落盘信息（两批查询，不逐条查库）。

        定位优先级：正文即包内路径（实测绝大多数媒体消息如此）> 090200 按
        H040006=H010042 的旁证（覆盖正文为空的媒体消息）。两者都取不到就
        保持 None——「没导出」是事实，不能编一个可播的占位。
        """
        if not msgs:
            return
        try:
            from engine import media_store
        except Exception:  # noqa: BLE001
            return
        raw_bodies = [str(m.get("body") or "") for m in msgs]
        # 远程 URL（CDN 下载地址）不是包内成员：留空才会继续走 090200 旁证，
        # 否则「正文是 URL」会把兜底路径挡掉（实测快手包的正文全是 CDN 链接）。
        keys = ["" if media_store.is_remote(b) else media_store.norm_key(b)
                for b in raw_bodies]
        keys = [k if ("/" in k) else "" for k in keys]
        try:
            with self._lock:
                refmap = media_store.refs_by_record(self._conn, talks)
        except Exception:  # noqa: BLE001
            refmap = {}
        for i, key in enumerate(keys):
            if key:
                continue
            for ref in refmap.get(talks[i], []):
                if ref["rel_key"]:
                    keys[i] = ref["rel_key"]
                    break
        try:
            with self._lock:
                files = media_store.lookup_many(self._conn, [k for k in keys if k])
        except Exception:  # noqa: BLE001
            files = {}
        if not files:
            return
        # 语音转写：能播只是「听得见」，研判要的是文字。有转写就一起带出去，
        # 前端画在播放器下方，工具输出也直接当正文用。查不到 = 还没转写。
        try:
            from engine import media_asr
            with self._lock:
                texts = media_asr.lookup_many(self._conn, [k for k in keys if k])
        except Exception:  # noqa: BLE001
            texts = {}
        for i, msg in enumerate(msgs):
            hit = files.get(keys[i].lower()) if keys[i] else None
            if hit is None:
                continue
            kind = media_store.KIND_BY_CODE.get(str(msg.get("media") or ""), "")
            if not kind:
                kind = media_store.kind_by_ext(hit.get("ext") or "")
            msg["media_file"] = {
                "p": hit["local"],
                "name": hit["name"] or hit["local"].rsplit("/", 1)[-1],
                "size": int(hit.get("size") or 0),
                "kind": kind,
                # 扩展名给前端做能力判断：HEIC/HEIF 浏览器不能内嵌解码，
                # 必须提前降级成「下载原文件」，别画一个裂图。
                "ext": str(hit.get("ext") or "").lower(),
                # 1 = 还没落地（视频），首次播放要向服务端要、由它从包里解出来。
                # 前端据此把 <video> 的 preload 关掉，否则一页视频会同时触发
                # 解压，把一次浏览变成十几次大文件解包。
                "lazy": int(hit.get("lazy") or 0),
            }
            # 转写正文单独一层：没有转写时整个键不出现，前端据此区分「没转写」
            # 和「转写了但内容为空」。
            said = texts.get(keys[i].lower()) if keys[i] else None
            if said and said.get("text"):
                msg["media_file"]["text"] = said["text"]
                msg["media_file"]["lang"] = said.get("lang") or ""

    def get_chat_timeline(self, app_code: str, module_code: str, peer_account: str,
                          buckets: int = 200) -> dict:
        """单会话时间轴：消息量/撤回密度分桶 + AI 线索按精确时间打点。

        返回 {start_ts, end_ts, bucket_sec, unknown_time,
              buckets:[{ts,count,deleted}], clues:[{ts,id,level,type,title,exact,record_ids,time_text}]}。
        - start_ts/end_ts：会话首末消息的 occur_ts；无时间消息只计数（unknown_time），不参与分桶。
        - 线索时间以 record_ids 反查的 occur_ts 为准（exact=True）；反查不到时间时 exact=False，
          附 AI 自述时间文本 time_text 供前端降级展示（不猜测时间）。
        - 会话过滤口径与 get_chat_messages 完全一致（复用 _chat_conv_where）。"""
        where, params = self._chat_conv_where(app_code, module_code, peer_account)
        empty = {"start_ts": 0.0, "end_ts": 0.0, "bucket_sec": 0.0,
                 "unknown_time": 0, "buckets": [], "clues": []}
        if not params[0]:
            return empty
        nb = max(1, min(int(buckets or 200), 500))
        with self._lock:
            agg = self._conn.execute(
                f"SELECT MIN(occur_ts), MAX(occur_ts), "
                f"  SUM(CASE WHEN occur_ts IS NULL THEN 1 ELSE 0 END) "
                f"FROM records WHERE {where}", params).fetchone()
            start_ts, end_ts = agg[0], agg[1]
            unknown = int(agg[2] or 0)
            if start_ts is None or end_ts is None:
                empty["unknown_time"] = unknown
                return empty
            span = max(float(end_ts) - float(start_ts), 1.0)
            bucket_sec = max(span / nb, 1.0)
            rows = self._conn.execute(
                f"SELECT CAST((occur_ts - ?) / ? AS INTEGER) AS b, COUNT(*), "
                f"  SUM(CASE WHEN json_extract(col_values,'$.H010029') = '1' THEN 1 ELSE 0 END) "
                f"FROM records WHERE {where} AND occur_ts IS NOT NULL "
                f"GROUP BY b ORDER BY b",
                (float(start_ts), bucket_sec) + params).fetchall()
        return {
            "start_ts": float(start_ts), "end_ts": float(end_ts),
            "bucket_sec": bucket_sec, "unknown_time": unknown,
            "buckets": [{"ts": float(start_ts) + int(b or 0) * bucket_sec,
                         "count": int(c or 0), "deleted": int(d or 0)}
                        for b, c, d in rows],
            "clues": self._clue_points_for_conv(str(app_code or "").strip(),
                                                str(module_code or "").strip(),
                                                str(peer_account or "").strip()),
        }

    def _clue_points_for_conv(self, app_code: str, module_code: str,
                              peer_account: str) -> list:
        """本会话的 AI 线索点（时间轴打点用）。

        线索表无时间列，故按 record_ids 反查 records：先筛出归属本会话（app+模块+peer
        同口径）的记录，取其中最早的 occur_ts 作为线索点位；归属本会话但记录全无
        occur_ts → exact=False（前端画空心点，不猜测时间）。
        风险等级按线索可信度权重折算（与 _CLUE_GRADE_WEIGHT 同表）。
        返回 [{ts, id, level, type, title, exact, record_ids, time_text}]，精确时间在前按升序。"""
        try:
            clues = self._conn.execute(
                "SELECT id, type, evidence, evidence_grade, record_ids, extra "
                "FROM clues").fetchall()
        except Exception:
            return []
        if not clues:
            return []
        rid2clue, meta = {}, {}
        for cid, ctype, ev, grade, rids, extra in clues:
            try:
                ids = json.loads(rids) if rids else []
            except Exception:
                ids = []
            try:
                ex = json.loads(extra) if extra else {}
            except Exception:
                ex = {}
            meta[cid] = {
                "type": ctype or "未分类",
                "evidence": ev or "",
                "grade": str(grade or "").split("·")[0].strip(),
                "record_ids": [str(x) for x in ids if x],
                # 线索的 AI 自述时间（clues.extra.time）；仅作降级展示，不用于定位
                "time_text": str(ex.get("time") or "") if isinstance(ex, dict) else "",
            }
            for rid in ids:
                rid2clue.setdefault(str(rid), []).append(cid)
        if not rid2clue:
            return []
        belongs, best_ts = set(), {}
        rids = list(rid2clue.keys())
        with self._lock:
            for i in range(0, len(rids), 100):
                chunk = rids[i:i + 100]
                ph = ",".join("?" * len(chunk))
                try:
                    cur = self._conn.execute(
                        f"SELECT id, module_code, occur_ts, col_values "
                        f"FROM records WHERE id IN ({ph})", chunk)
                except Exception:
                    continue
                while True:
                    rows = cur.fetchmany(200)
                    if not rows:
                        break
                    for rid, mod, ots, cj in rows:
                        mod = str(mod or "")
                        # 仅注册表里的聊天模块参与会话浏览（020700 是动态，不属会话）
                        if not is_chat(mod) or mod != module_code:
                            continue
                        try:
                            cv = json.loads(cj) if cj else {}
                        except Exception:
                            cv = {}
                        if str(cv.get("B040006") or "").strip() != app_code:
                            continue
                        peer = _chat_peer_of(cv, mod)
                        if peer != peer_account:
                            continue
                        for cid in rid2clue[str(rid)]:
                            belongs.add(cid)
                            if ots is None:
                                continue
                            prev = best_ts.get(cid)
                            if prev is None or float(ots) < prev:
                                best_ts[cid] = float(ots)
        out = []
        for cid in belongs:
            m = meta.get(cid)
            if not m:
                continue
            ts = best_ts.get(cid)
            w = self._CLUE_GRADE_WEIGHT.get(m["grade"], 0.5)
            out.append({
                "id": cid,
                "ts": ts if ts is not None else 0.0,
                "exact": ts is not None,
                "level": "高风险" if w >= 3 else ("中风险" if w >= 2 else "低风险"),
                "type": m["type"],
                "title": m["evidence"][:60],
                "record_ids": m["record_ids"],
                "time_text": m["time_text"],
            })
        out.sort(key=lambda c: (0 if c["exact"] else 1, c["ts"]))
        return out

    _CHAT_SEARCH_MAX = 500  # 搜索单次返回上限（全局默认 200，会话内可取满）

    def search_chat_messages(self, keyword: str, limit: int = 200,
                             app_code: str = "", module_code: str = "",
                             peer_account: str = "") -> dict:
        """聊天记录关键词搜索（020500+020600，按时间倒序）。

        侦查效率设计：
        - 空格分隔多词 = 同条消息须全部包含（AND），如「转账 卡号」逐步收敛；
        - 全部词均安全（≥3 字纯汉字/字母）时先用 FTS5 trigram 收敛候选 id，
          再按原始正文逐词 LIKE 验证——结果口径与纯 LIKE 完全一致，大库提速明显；
        - 可选 app_code/module_code/peer_account 缩小范围（会话内搜索复用本接口）。
        每条结果附带会话上下文（App/群名/对方昵称/发送者/方向），
        供前端展示并可一键跳转到对应会话。
        返回 {total, keyword, words, scoped, results:[{id, module_code, app_code,
              app_name, group_name, group_id, peer_account, peer_nickname,
              sender, sender_account, body, time, direction, deleted}]}。"""
        kw = str(keyword or "").strip()
        words = kw.split()
        if not kw or not words:
            return {"total": 0, "keyword": kw, "words": [],
                    "scoped": False, "results": []}
        limit = max(1, min(int(limit), self._CHAT_SEARCH_MAX))
        # 范围过滤：精确会话 > 模块/App > 全部聊天模块
        ac = str(app_code or "").strip()
        mc = str(module_code or "").strip()
        pa = str(peer_account or "").strip()
        scoped = bool(ac or mc or pa)
        if pa and mc and ac:
            scope_where, scope_params = self._chat_conv_where(ac, mc, pa)
        else:
            conds, sp = [], []
            if is_chat(mc):
                conds.append("module_code = ?")
                sp.append(mc)
            else:
                conds.append(CHAT_WHERE)
            if ac:
                conds.append("json_extract(col_values,'$.B040006') = ?")
                sp.append(ac)
            scope_where, scope_params = " AND ".join(conds), tuple(sp)
        # 逐词构建原始正文 LIKE 验证条件；全部词可安全走 FTS 时叠加候选收敛子查询
        like_conds, like_params = [], []
        fts_words = []
        for w in words:
            esc = w.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
            like_conds.append("json_extract(col_values,'$.H040001') LIKE ? ESCAPE '\\'")
            like_params.append(f"%{esc}%")
            fq = self._fts_safe_query(norm_for_search(w))
            if fq is None:
                fts_words = []   # 任一词不安全 → 整体回退纯 LIKE，保证口径统一
                break
            fts_words.append(fq)
        fts_sub = ""
        fts_params = []
        if fts_words:
            match = " AND ".join(f'"{w}"' for w in fts_words)
            fts_params.append(match)
            sub = "SELECT id FROM records_fts WHERE records_fts MATCH ?"
            if is_chat(mc):
                sub += " AND module_code = ?"
                fts_params.append(mc)
            fts_sub = f"AND id IN ({sub}) "
        rows = []
        with self._lock:
            # COUNT(*) OVER()：单次扫描同时拿到命中总数与当前页行
            sql = ("SELECT id, module_code, col_values, occur_local, "
                   "COUNT(*) OVER() AS _total FROM records "
                   f"WHERE {scope_where} {fts_sub}"
                   f"AND ({' AND '.join(like_conds)}) "
                   "ORDER BY CASE WHEN occur_ts IS NULL THEN 1 ELSE 0 END DESC, "
                   "occur_ts DESC, id DESC LIMIT ?")
            params = scope_params + tuple(fts_params) + tuple(like_params) + (limit,)
            rows = self._conn.execute(sql, params).fetchall()
        total = rows[0][4] if rows else 0
        results = []
        for rid, mod, cj, oloc, _total in rows:
            try:
                cv = json.loads(cj) if cj else {}
            except Exception:
                cv = {}
            mod = str(mod or "")
            my_acc = str(cv.get("B040002") or "").strip()  # 本机账号
            group_id = str(cv.get("B040017") or "").strip()
            group_name = str(cv.get("B040024") or "").strip()
            peer_acc = str(cv.get("B060002") or "").strip()
            peer_nick = str(cv.get("B060005") or "").strip()
            # H040002=99 是系统提示（撤回/红包/拍了拍…），不属于任何一方的发言。
            direction = direction_of(cv, mod, my_acc)
            if kind_of(mod) == GROUP:
                # 群聊：B060002=发送者账号 B060005=发送者昵称
                sacc, snick = peer_acc, peer_nick
                label = group_name or fallback_label(GROUP, group_id)
            else:
                # 私聊：B060002=对方账号；发送者=收发双方
                if direction == "sent":
                    sacc, snick = my_acc, str(cv.get("B040004") or "").strip()
                elif direction == "notice":
                    sacc, snick = "", ""
                else:
                    sacc, snick = peer_acc, peer_nick
                label = peer_nick or fallback_label(PRIVATE, peer_acc)
            results.append({
                "id": str(rid or ""),
                "module_code": mod,
                "app_code": str(cv.get("B040006") or "").strip(),
                "group_name": group_name,
                "group_id": group_id,
                "peer_account": peer_acc,
                "peer_nickname": peer_nick,
                "sender": snick,
                "sender_account": sacc,
                "body": str(cv.get("H040001") or "").strip(),
                "time": str(oloc or ""),
                "direction": direction,
                "deleted": str(cv.get("H010029") or "").strip() == "1",
                "_label": label,
            })
        return {"total": total, "keyword": kw, "words": words,
                "scoped": scoped, "results": results}

    # ============================================================
    # 异常行为统计告警：纯 SQL 聚合，零 LLM 依赖
    # 1) 删除/撤回残留：H010029='1' 的消息按会话聚合
    # 2) 深夜高频：本地时间 0-5 点消息占比异常的会话
    # 3) 单日消息爆发：单日消息量超阈值或超均值 5 倍
    # 4) 高频陌生联系人：消息量 TopN 账号（供研判参考）
    # ============================================================
    _ANOMALY_LATE_NIGHT_HOURS = (0, 1, 2, 3, 4, 5)  # 深夜时段
    _ANOMALY_LATE_MIN = 20        # 深夜消息条数下限
    _ANOMALY_LATE_RATIO = 0.3     # 深夜占比阈值
    _ANOMALY_DAY_BURST = 100      # 单日消息爆发绝对阈值
    _ANOMALY_DAY_MULT = 5.0       # 单日超均值倍数阈值
    _ANOMALY_TOP_CONTACTS = 10    # 高频联系人 TopN

    def get_anomaly_signals(self) -> dict:
        """全库聊天异常信号统计（1.txt 建议二.2：脱离关键词识别反常行为）。
        仅统计注册表里的聊天模块（020700=动态帖子不属于聊天）。
        会话键：群聊=群组ID(B040017)，私聊=对方账号(B060002)。
        返回 {deleted:[...], late_night:[...], day_burst:[...], top_contacts:[...]}，
        每类按严重度降序；无数据返回空列表。"""
        out = {"deleted": [], "late_night": [], "day_burst": [], "top_contacts": []}
        try:
            # 会话键（分组用）：群聊=群组ID，私聊=对方账号（CHAT_WHERE 来自 chat_schema）
            key_sql = (f"CASE WHEN module_code IN {GROUP_SQL} "
                       "THEN COALESCE(json_extract(col_values,'$.B040017'),'') "
                       "ELSE COALESCE(json_extract(col_values,'$.B060002'),'') END")
            # 会话标签（显示用）：群聊=群名/群ID，私聊=对方昵称/账号
            label_sql = (f"CASE WHEN module_code IN {GROUP_SQL} "
                         "THEN COALESCE(NULLIF(json_extract(col_values,'$.B040024'),''), "
                         "json_extract(col_values,'$.B040017'), '未知群聊') "
                         "ELSE COALESCE(NULLIF(json_extract(col_values,'$.B060005'),''), "
                         "json_extract(col_values,'$.B060002'), '未知会话') END")
            with self._lock:
                # ---- 1) 删除/撤回残留（按会话） ----
                rows = self._conn.execute(
                    f"SELECT {label_sql} AS label, module_code, COUNT(*) AS cnt "
                    f"FROM records WHERE {CHAT_WHERE} "
                    f"AND json_extract(col_values,'$.H010029') = '1' "
                    f"GROUP BY {key_sql}, module_code ORDER BY cnt DESC LIMIT 30"
                ).fetchall()
                out["deleted"] = [
                    {"label": str(l or ""), "module_code": str(m or ""), "count": int(c)}
                    for l, m, c in rows]

                # ---- 2) 深夜高频（按会话） ----
                rows = self._conn.execute(
                    f"SELECT {label_sql} AS label, "
                    f"SUM(CASE WHEN CAST(strftime('%H', datetime(occur_ts,'unixepoch','localtime')) AS INTEGER) "
                    f"IN (0,1,2,3,4,5) THEN 1 ELSE 0 END) AS late_cnt, "
                    f"COUNT(*) AS total_cnt "
                    f"FROM records WHERE {CHAT_WHERE} AND occur_ts IS NOT NULL "
                    f"GROUP BY {key_sql} HAVING late_cnt >= ? "
                    f"ORDER BY late_cnt DESC LIMIT 20",
                    (self._ANOMALY_LATE_MIN,)
                ).fetchall()
                out["late_night"] = [
                    {"label": str(l or ""), "late_count": int(lc), "total": int(tc),
                     "ratio": round(lc / tc, 2) if tc else 0}
                    for l, lc, tc in rows
                    if tc and (lc / tc) >= self._ANOMALY_LATE_RATIO]

                # ---- 3) 单日消息爆发（全局按天） ----
                rows = self._conn.execute(
                    f"SELECT date(occur_ts,'unixepoch','localtime') AS d, COUNT(*) AS cnt "
                    f"FROM records WHERE {CHAT_WHERE} AND occur_ts IS NOT NULL "
                    f"GROUP BY d ORDER BY cnt DESC LIMIT 10"
                ).fetchall()
                if rows:
                    avg = self._conn.execute(
                        f"SELECT AVG(cnt) FROM (SELECT COUNT(*) AS cnt FROM records "
                        f"WHERE {CHAT_WHERE} AND occur_ts IS NOT NULL GROUP BY date(occur_ts,'unixepoch','localtime'))"
                    ).fetchone()[0] or 0
                    thr = max(self._ANOMALY_DAY_BURST, avg * self._ANOMALY_DAY_MULT)
                    out["day_burst"] = [
                        {"date": str(d or ""), "count": int(c),
                         "vs_avg": round(c / avg, 1) if avg else None}
                        for d, c in rows if c >= thr]

                # ---- 4) 高频联系人 TopN ----
                # B060002 语义：020500=对方账号（无论收发都指向对方）、020600=发送者账号。
                # 排除群ID（@chatroom 结尾的系统消息发送者）。
                rows = self._conn.execute(
                    "SELECT json_extract(col_values,'$.B060002') AS acc, "
                    "MAX(NULLIF(json_extract(col_values,'$.B060005'),'')) AS nick, COUNT(*) AS cnt "
                    f"FROM records WHERE {CHAT_WHERE} "
                    "AND json_extract(col_values,'$.B060002') IS NOT NULL "
                    "AND json_extract(col_values,'$.B060002') != '' "
                    "AND json_extract(col_values,'$.B060002') NOT LIKE '%@chatroom' "
                    "GROUP BY acc ORDER BY cnt DESC LIMIT ?",
                    (self._ANOMALY_TOP_CONTACTS,)
                ).fetchall()
                out["top_contacts"] = [
                    {"account": str(a or ""), "nickname": str(n or ""), "count": int(c)}
                    for a, n, c in rows]
        except Exception as e:
            logger.warning(f"get_anomaly_signals 失败: {e}")
            out["error"] = str(e)
        return out

    # ============================================================
    # 单会话摘要：调 LLM 对某会话消息生成摘要，结果缓存于 kv_meta
    # 摘要标注【AI 辅助参考，需人工核验原始证据】
    # ============================================================
    _CHAT_SUMMARY_MAX_MSGS = 800   # 喂给 LLM 的最大消息条数（单段）
    _CHAT_SUMMARY_MAX_CHARS = 12000  # 输入文本硬截断（单段）
    # ---- 全量模式：会话整体进入 LLM 视野（不再抽样），按段切片并发摘要后合并 ----
    _CHAT_SUMMARY_FULL_MSGS = 2500    # 全量模式条数上限（超过走锚定+高密度采样）
    _CHAT_SUMMARY_FULL_CHARS = 240000  # 全量模式总字符预算（≈20 段，超预算走大会话模式）
    _CHAT_SUMMARY_MAX_SEGS = 40       # 段数熔断：防超长单条消息把段数撑爆
    _CHAT_SUMMARY_BIG_SEGS = 24       # 超大会话时间等分段数
    _CHAT_SUMMARY_SEG_CONCURRENCY = 4  # 摘要分段并发数（全局 LLM 信号量 6 之上再限，避免占满配额）


    def save_chat_summary(self, app_code: str, module_code: str,
                          peer_account: str, summary: str):
        """缓存会话摘要到 kv_meta。"""
        key = f"chat_summary::{app_code}::{module_code}::{peer_account}"
        try:
            with self._lock:
                self._conn.execute(
                    "CREATE TABLE IF NOT EXISTS kv_meta (key TEXT PRIMARY KEY, value TEXT)")
                self._conn.execute(
                    "INSERT OR REPLACE INTO kv_meta (key, value) VALUES (?, ?)",
                    (key, json.dumps({"summary": summary}, ensure_ascii=False)))
                self._conn.commit()
        except Exception as e:
            logger.warning(f"save_chat_summary 失败: {e}")

    # ---- 会话摘要：全量切片 Map-Reduce（不再抽样）+ 超大会话锚定高密度采样 ----
    # 全量模式(≤_FULL_MSGS 条且 ≤_FULL_CHARS 字符)：整会话按 1.2 万字符切片 →
    #   并发提取线索笔记 → 合并，100% 覆盖；
    # 超大会话(>2500 条或 >24 万字符，如 >10000 条)：黑话词库锚定命中行全取 +
    #   时间等分 24 段、每段采样 ≤800 条 → 并发提取 → 合并，摘要头部标注覆盖率

    def _chat_conv_where(self, app_code: str, module_code: str, peer_account: str,
                         owner_account: str = ""):
        """构建会话过滤 WHERE 子句和参数（与 get_chat_messages 同口径）。
        owner_account 非空时再限定本机账号——同一部手机上登过两个微信账号时，
        两个账号可能有同名好友，不限定就会把两人的消息混在一起。"""
        ac = str(app_code or "").strip()
        mc = str(module_code or "").strip()
        pa = str(peer_account or "").strip()
        own = str(owner_account or "").strip()
        if kind_of(mc) == GROUP:
            where = (f"module_code = ? "
                     "AND json_extract(col_values,'$.B040006') = ? "
                     "AND json_extract(col_values,'$.B040017') = ?")
            params = [mc, ac, pa]
        else:
            where = ("module_code = ? "
                     "AND json_extract(col_values,'$.B040006') = ? "
                     "AND json_extract(col_values,'$.B060002') = ?")
            params = [mc, ac, pa]
        if own:
            where += " AND json_extract(col_values,'$.B040002') = ?"
            params.append(own)
        return where, tuple(params)





    def _rows_to_lines(self, rows: list, is_group: bool) -> list:
        """把 DB 行记录转成 LLM 可读的聊天文本行（时间正序）。"""
        lines = []
        for rid, mod, cj, ots, oloc in rows:
            try:
                cv = json.loads(cj) if cj else {}
            except Exception:
                cv = {}
            body = str(cv.get("H040001") or "").strip()
            if len(body) > 500:  # 超长消息截断，防单条撑爆分段字符预算
                body = body[:500] + "…（截断）"
            t = (oloc or "")[:16]
            if is_group:
                sender = str(cv.get("B060005") or cv.get("B060002") or "")
            else:
                sender = str(cv.get("B060004") or cv.get("B040002") or "")
            my_acc = str(cv.get("B040002") or "").strip()
            sent = (str(cv.get("H040002") or "").strip() == "02") if not is_group \
                else (str(cv.get("B060002") or "").strip() == my_acc)
            direction = "→" if sent else "←"
            lines.append(f"[{t}] {direction} {sender}: {body}")
        return lines

    def _rows_to_chat_lines(self, rows: list, is_group: bool,
                             max_chars: int) -> tuple:
        """把 DB 行记录拼成 LLM 可读的聊天文本，返回 (文本, 实际条数)。
        行按时间正序，超字符预算时不再截尾（截尾会丢最新消息——办案最关注的
        往往是近期对话），改为行级均匀采样并强制保留首尾行。"""
        return self._fit_lines_budget(self._rows_to_lines(rows, is_group), max_chars)

    @staticmethod
    def _fit_lines_budget(lines: list, max_chars: int) -> tuple:
        """行列表适配字符预算：不超预算原样返回；超预算按等距索引采样
        （必含首尾行），个别超长行截断兜底。返回 (文本, 实际保留条数)。"""
        n = len(lines)
        if n == 0:
            return "", 0
        total = sum(len(x) for x in lines)
        if total <= max_chars:
            return "\n".join(lines), n
        # 目标保留条数按平均行估，留 10% 余量防个别超长行挤掉尾行
        avg = total / n
        target = max(2, int(max_chars * 0.9 / max(avg, 1)))
        if target >= n:
            idxs = list(range(n))
        else:
            step = (n - 1) / (target - 1)
            idxs = sorted({min(n - 1, round(i * step)) for i in range(target)})
        kept, used = [], 0
        for i in idxs:
            ln = lines[i]
            if used >= max_chars:
                break
            if used + len(ln) > max_chars:
                ln = ln[:max(0, max_chars - used)] + "…（截断）"
            kept.append(ln)
            used += len(ln)
        return "\n".join(kept), len(kept)

    @staticmethod





    def _apply_time_range(self, ranked: list, time_range, key_field: str = "record_id",
                          limit: int = None) -> list:
        """对【已按相关度降序】的结果按 occur_ts 做时间切片过滤（Phase2）。
        time_range=(start_ts, end_ts) 半开区间，任一端 None 表示不限制；
        无时间(occur_ts 为 NULL)的记录在设置时间窗时被排除。time_range 为空则原样返回。
        在截断前过滤，保证返回尽量多的窗内结果。"""
        if not time_range or not ranked:
            return ranked[:limit] if limit else ranked
        start, end = time_range[0], time_range[1]
        ts_map = self._ts_map([r.get(key_field) for r in ranked])
        out = []
        for r in ranked:
            ts = ts_map.get(r.get(key_field))
            if ts is None:
                continue
            if start is not None and ts < start:
                continue
            if end is not None and ts > end:
                continue
            out.append(r)
            if limit and len(out) >= limit:
                break
        return out

    @staticmethod
    def rrf_fuse(rankings: list, key_field: str = "record_id",
                 weights: list = None, k: float = 60.0,
                 ts_map: dict = None, time_anchor: float = None,
                 time_weight: float = 0.0, time_sigma: float = 86400.0) -> list[dict]:
        """RRF（Reciprocal Rank Fusion）多通道排名融合。借鉴 TrailRAG。

        把多路【各自已按相关性降序】的结果列表融成一个统一榜单：
        score = Σ weight / (k + rank)，同一记录在多个通道都出现则分数叠加、自动置顶。
        纯标准库、零外部依赖；与向量相似度/交叉命中数等原始分尺度无关，只看排名。

        rankings: list[list[dict]]，每个内层是一路排序结果（已降序）。
        weights : 与 rankings 等长的权重（缺省全 1.0），可抬高精确通道等强信号。
        【时间 proximity（Phase2，可选）】：ts_map=rid→occur_ts、time_anchor=目标时间秒，
        则对窗内附近记录加 proximity 加分：time_weight * exp(-(Δt/σ)²)。默认 time_weight=0
        完全不影响既有行为；σ 默认 1 天。
        返回融合后按 fusion_score 降序的 dict 列表，每条带 fusion_score / fusion_sources，
        并保留该 key 在各路中首次出现的原始字段。"""
        import math
        fused: dict[str, dict] = {}
        wlist = weights if weights else [1.0] * len(rankings)
        for rlist, weight in zip(rankings, wlist):
            for rank, item in enumerate(rlist or [], start=1):
                rid = item.get(key_field)
                if not rid:
                    continue
                score = float(weight) / (k + rank)
                node = fused.get(rid)
                if node is None:
                    node = dict(item)
                    node["fusion_score"] = 0.0
                    node["fusion_sources"] = []
                    fused[rid] = node
                node["fusion_score"] += score
                node["fusion_sources"].append(f"ch{rankings.index(rlist)}")
        if time_weight and ts_map and time_anchor is not None:
            for node in fused.values():
                ts = ts_map.get(node.get(key_field))
                if ts is None:
                    continue
                d = (ts - time_anchor) / time_sigma
                node["fusion_score"] += float(time_weight) * math.exp(-(d * d))
        return sorted(fused.values(), key=lambda x: x.get("fusion_score", 0.0), reverse=True)








    def get_field_meta(self, module_codes: list) -> dict:
        """按模块码返回字段元信息（线索原文侧栏的列标签来源）。

        GAB 标准化入库后 col_values 的键是裸字段 key（如 H040001），若前端只靠值形态
        猜测或直接回退裸 key，「线索原文」就看不到 GAB 声明的字段中文备注。这里从
        modules.columns 取每列的 GAB 中文名（gab_chn）与真实表头（name），供前端标注。

        返回 {module_code: {字段key: {chn, name}}}；同模块多文件（多 file_seq）时合并，
        后到的仅补空缺，避免同一字段被不同分片覆盖。
        """
        out = {}
        codes = [c for c in dict.fromkeys(module_codes or []) if c]
        if not codes:
            return out
        CHUNK = 200
        for i in range(0, len(codes), CHUNK):
            chunk = codes[i:i + CHUNK]
            ph = ",".join("?" * len(chunk))
            # 共享连接并发安全：execute+fetchall 必须整体持锁（asyncio.to_thread
            # 工作线程并发调用，无锁 execute 会与入库线程事务交错）
            with self._lock:
                rows = self._conn.execute(
                    f"SELECT module_code, columns FROM modules WHERE module_code IN ({ph})", chunk
                ).fetchall()
            for mcode, cj in rows:
                try:
                    cols = json.loads(cj) if cj else []
                except Exception:
                    cols = []
                bucket = out.setdefault(mcode, {})
                for c in (cols or []):
                    if not isinstance(c, dict):
                        continue
                    key = c.get("gab_key") or c.get("name") or ""
                    if not key:
                        continue
                    chn = (c.get("gab_chn") or "").strip()
                    name = (c.get("name") or "").strip()
                    if not chn and not name:
                        continue
                    # 字段类型标注：dtype/is_enum/is_id/is_timestamp，供前端列标签
                    # 与分析层做类型感知推理（时间可范围检索、枚举可语义检索、标识列可实体关联）
                    type_info = {
                        "dtype": c.get("dtype", ""),
                        "is_enum": bool(c.get("is_enum")),
                        "is_id": bool(c.get("is_id")),
                        "is_timestamp": bool(c.get("is_timestamp")),
                    }
                    cur = bucket.get(key)
                    if cur is None:
                        bucket[key] = {"chn": chn, "name": name, **type_info}
                    else:
                        # 多分片合并：中文备注优先保留非空值；类型标注取首个非空真值
                        if not cur.get("chn") and chn:
                            cur["chn"] = chn
                        for tk, tv in type_info.items():
                            if not cur.get(tk) and tv:
                                cur[tk] = tv
        return out

    def iter_module(self, module_code: str):
        """按需迭代某模块全部记录（生成器，逐行 yield {id, col_values}）。

        改为生成器：调用方（聚类等离线分析）可流式消费，避免一次性 fetchall + 解析
        把超大模块（数万~数十万行）全量载入内存导致 OOM。

        并发注意：连接是共享连接（check_same_thread=False），cursor 绝不能活过
        yield——yield 期间其它线程可在同一连接写入/COMMIT。这里用键集分页
        （records.id 为 TEXT PRIMARY KEY，天然有序）：锁内每批 fetchall 成 list，
        锁外 yield 解析，兼顾流式内存与并发安全。"""
        BATCH = 2000
        last_id = ""
        while True:
            with self._lock:
                rows = self._conn.execute(
                    "SELECT id, col_values FROM records WHERE module_code = ? AND id > ? "
                    "ORDER BY id LIMIT ?",
                    (module_code, last_id, BATCH)).fetchall()
            if not rows:
                return
            for rid, cj in rows:
                try:
                    cols = json.loads(cj)
                except Exception:
                    cols = {}
                yield {"id": rid, "col_values": cols}
            last_id = rows[-1][0]

    def _fts_safe_query(self, nk: str) -> str | None:
        """判断归一化关键词是否适合走 FTS5 MATCH，适合则返回查询串，否则 None（回退 LIKE）。

        采用白名单：仅当关键词全部由「汉字 / 字母 / 数字 / 空格 / _ / -」构成时才走 FTS5。
        含 : / # , . @ | * " ( ) 等 FTS5 特殊字符时（如 MAC「00:60:37」会被解析成
        列过滤报 "no such column"，URL/#标签/逗号会报 syntax error）一律回退 LIKE——
        宁可慢不可错，保证结果正确且不刷警告日志。"""
        if not nk or len(nk) < 3:
            return None
        for ch in nk:
            if not (ch == ' ' or ch == '_' or ch == '-' or
                    '0' <= ch <= '9' or 'A' <= ch <= 'Z' or 'a' <= ch <= 'z' or
                    '\u4e00' <= ch <= '\u9fff'):
                return None
        # 含数字的关键词（编号/手机号/年份/端口等）不走 FTS5：纯数字 token 在 trigram
        # MATCH 下会触发 "no such column" 报错回退并刷警告日志，且子串语义与 LIKE 完全
        # 等价。统一回退 LIKE，既消除日志噪声，又与 count_covered 审计口径一致。
        if any('0' <= ch <= '9' for ch in nk):
            return None
        return nk

    def scan_module(self, module_code: str, keyword: str = None,
                    limit: int = 50, time_range=None) -> dict:
        """按模块码扫描，可选关键词过滤（对值级归一化文本 search_text 做子串匹配）。

        关键点：
        - 匹配 search_text（仅值、已归一化）而非 col_values 原始 JSON —— 避免把「列名」
          也纳入匹配（非 GAB 包中文列名会导致全表误命中），并与分析层 AC 检索同口径。
        - keyword 先经 norm_for_search 归一化，保证「全角/零宽/空格变体」两侧一致。
        - LIKE 通配符（% _）与转义符（\\）做转义，避免 LLM 输入造成超集误匹配。
        - 命中行优先走 FTS5（trigram → 子串匹配，bm25 排序）加速；FTS 不可用/不适用时
          回退 LIKE。命中总数 total 始终用 LIKE 精确计数（审计口径，不受 FTS 召回差异影响）。
        - time_range（Phase3 可选）：对返回行按 occur_ts 时间切片过滤（默认不过滤）。
        返回限定行数 + 命中总数。"""
        # to_thread 工作线程并发调用（_bind_record_ids/_verify_record_content/
        # ToolExecutor），连接为共享连接：整个扫描必须持锁，否则 FTS+回填两条
        # execute 之间的窗口会被入库线程插入。
        with self._lock:
            return self._scan_module_locked(module_code, keyword, limit, time_range)

    def _scan_module_locked(self, module_code: str, keyword: str = None,
                            limit: int = 50, time_range=None) -> dict:
        total = 0
        rows = []
        nk = norm_for_search(keyword) if keyword else ""
        if nk:
            pat = f"%{_escape_like(nk)}%"
            # total 始终 LIKE 精确计数（审计覆盖率依赖此值，必须与 count_covered 同口径）
            total = self._conn.execute(
                "SELECT COUNT(*) FROM records WHERE module_code = ? AND search_text LIKE ? ESCAPE '\\'",
                (module_code, pat)).fetchone()[0]
            # 命中行：FTS 可用且查询安全时走 MATCH（bm25 排序），否则回退 LIKE
            # 空 FTS 表防线（2026-12-02 大包 FTS 降档）：表存在但 0 行时 MATCH 恒空，
            # 会把实际存在的词判成「无命中」（total 仍 LIKE 精确、hits 却 0——行集与
            # 计数互相矛盾）。首次发现空表即整库降档 _fts_ok=False，此后全部走 LIKE。
            #
            # 注意：整段取行逻辑必须留在 `if nk:` 内，与下方 `else:`（无关键词的
            # 模块全表扫描）配对。5.6.1 曾把本段移出 if nk 并错误地塞进
            # `if fq and ... is False`，导致：① 有关键词时落入 else 做全表扫描、
            # 关键词过滤失效且 total 被覆写；② 无关键词时 pat 未定义。
            if self._fts_ok and self._fts_has_rows is None:
                try:
                    self._fts_has_rows = int(self._conn.execute(
                        "SELECT EXISTS(SELECT 1 FROM records_fts LIMIT 1)").fetchone()[0]) > 0
                except Exception:
                    self._fts_has_rows = False
            fq = self._fts_safe_query(nk) if self._fts_ok else None
            if fq and self._fts_has_rows is False:
                # 空表防线：首次发现 FTS 表 0 行即整库降档，本轮也改走 LIKE
                self._fts_ok = False
                fq = None
            cur = None
            if fq:
                try:
                    ids = [r[0] for r in self._conn.execute(
                        "SELECT id FROM records_fts WHERE module_code = ? AND records_fts MATCH ? "
                        "ORDER BY bm25(records_fts) LIMIT ?",
                        (module_code, fq, limit))]
                    if ids:
                        # 按 FTS 命中顺序回填原始 col_values（FTS 表不存原始值）
                        placeholders = ",".join("?" * len(ids))
                        id_pos = {rid: i for i, rid in enumerate(ids)}
                        fetched = self._conn.execute(
                            f"SELECT id, col_values FROM records WHERE id IN ({placeholders})", ids
                        ).fetchall()
                        ordered = sorted(fetched, key=lambda r: id_pos.get(r[0], 1 << 30))
                        rows = [{"id": r[0], "col_values": (json.loads(r[1]) if r[1] else {})}
                                for r in ordered]
                except Exception as e:
                    logger.warning(f"FTS 检索异常，回退 LIKE: {e}")
                    cur = self._conn.execute(
                        "SELECT id, col_values FROM records WHERE module_code = ? AND search_text LIKE ? ESCAPE '\\' LIMIT ?",
                        (module_code, pat, limit))
            if cur is not None or fq is None:
                if fq is None:
                    cur = self._conn.execute(
                        "SELECT id, col_values FROM records WHERE module_code = ? AND search_text LIKE ? ESCAPE '\\' LIMIT ?",
                        (module_code, pat, limit))
                for row in cur:
                    try:
                        cols = json.loads(row[1])
                    except Exception:
                        cols = {}
                    rows.append({"id": row[0], "col_values": cols})
        else:
            total = self._conn.execute(
                "SELECT COUNT(*) FROM records WHERE module_code = ?", (module_code,)).fetchone()[0]
            cur = self._conn.execute(
                "SELECT id, col_values FROM records WHERE module_code = ? LIMIT ?",
                (module_code, limit))
            for row in cur:
                try:
                    cols = json.loads(row[1])
                except Exception:
                    cols = {}
                rows.append({"id": row[0], "col_values": cols})
        # Phase3 可选：按 occur_ts 时间切片过滤返回行（total 保持 LIKE 审计口径不变）
        if time_range and rows:
            rows = self._apply_time_range(rows, time_range, key_field="id")
        return {"module_code": module_code, "total": total, "hits": rows}

    def count_by_module(self) -> dict:
        """各模块行数统计（供审计/覆盖率）。共享连接：全程持锁。"""
        out = {}
        with self._lock:
            for row in self._conn.execute("SELECT module_code, COUNT(*) FROM records GROUP BY module_code"):
                out[row[0]] = row[1]
        return out



    def find_entity(self, value: str, limit: int = 50) -> dict:
        """按标识值（手机号/IMEI/账号等）在本任务内跨模块查找关联记录。

        只匹配 entities 索引中真实存在的归一化值（精确归一匹配为主，未命中再退化为
        子串匹配以兼容带前缀号码），绝不臆造关联。返回按模块聚合的命中计数与样例 record_id。"""
        # 查询值归一化必须与入库同口径（normalize_entity），否则「入库归一为 A、查询归一为 B」
        # 会导致精确匹配查空。无 hint 时按值形态判定，通用账号等价旧 _norm_entity（小写+去空白）。
        nv = normalize_entity(value)[0] if ENTITY_NORM_ENABLED else _norm_entity(value)
        if not nv:
            return {"value": value, "norm": "", "total": 0, "modules": {}}
        with self._lock:
            rows = self._conn.execute(
                "SELECT module_code, col_name, record_id FROM entities WHERE value_norm = ? LIMIT ?",
                (nv, limit * 5)).fetchall()
            if not rows:
                # 精确未命中才退化子串匹配（如 +86 前缀号码），避免无端泛化
                rows = self._conn.execute(
                    "SELECT module_code, col_name, record_id FROM entities "
                    "WHERE value_norm LIKE ? ESCAPE '\\' LIMIT ?",
                    (f"%{_escape_like(nv)}%", limit * 5)).fetchall()
        by_mod = {}
        total = 0
        for mcode, col_name, rid in rows:
            total += 1
            bucket = by_mod.setdefault(mcode, {"col": col_name, "count": 0, "record_ids": []})
            bucket["count"] += 1
            if len(bucket["record_ids"]) < 10:
                bucket["record_ids"].append(rid)
        return {"value": value, "norm": nv, "total": total, "modules": by_mod}

    def group_sender_stats(self, module_code: str, group_account: str = "",
                           sender_keyword: str = "", since: str = "", until: str = "",
                           limit: int = 50) -> dict:
        """群聊记录按 群+发送者 聚合发言统计（群聊类模块，如 020600）。

        回答「某群里谁说话最多 / 某人在某群发了多少条」：按发送者账号(B060002)
        分组 COUNT(*)，昵称(B060005)取该组内任意一条非空值做显示名——账号(wxid)
        是线索可引用的稳定锚点，昵称只是展示。只统计 deleted=0 的群聊记录；
        since/until 过滤 occur_local；sender_keyword 对账号或昵称 LIKE 过滤。
        """
        module_code = str(module_code or "").strip()
        if kind_of(module_code) != GROUP:
            raise ValueError(
                f"group_sender_stats 只支持群聊模块（{'/'.join(CHAT_MODULES[m].code for m in CHAT_CODES if kind_of(m) == GROUP)}），"
                f"收到 {module_code or '(空)'}")
        group_account = str(group_account or "").strip()
        sender_keyword = str(sender_keyword or "").strip()
        since = str(since or "").strip()
        until = str(until or "").strip()
        try:
            limit = int(limit)
        except (TypeError, ValueError):
            limit = 50
        limit = max(1, min(limit, 200))

        # 裸日期归一成整日（口径同 agent_query._norm_time）：since 补 00:00:00、
        # until 补 23:59:59，否则字符串比较会把当天 00:00 之后全部漏掉。
        if since and len(since) == 10:
            since += " 00:00:00"
        if until and len(until) == 10:
            until += " 23:59:59"

        # 群聊聚合要的 (module_code, deleted) 覆盖索引由 _create_tables 统一建好
        # （ix_rec_mod_del），这里只兜底旧库/裸连接建库的读取路径。
        # 原处另建过一条同定义、不同名的 ix_rec_mod_del_group，与 ix_rec_mod_del
        # 完全等价——等于每行插入维护两棵一模一样的 B 树，2026-12-02 索引审计后删除。
        try:
            ensure_read_indexes(self.path)
        except Exception as e:  # noqa: BLE001 - 补索引失败不影响查询
            logger.warning(f"group_sender_stats 索引兜底失败（继续全表扫）: {e}")

        where = ["module_code = ?", "deleted = 0"]
        params: list = [module_code]
        if group_account:
            where.append("json_extract(col_values,'$.B040017') = ?")
            params.append(group_account)
        if sender_keyword:
            where.append(
                "(json_extract(col_values,'$.B060002') LIKE ? ESCAPE '\\' "
                "OR json_extract(col_values,'$.B060005') LIKE ? ESCAPE '\\')")
            esc = _escape_like(sender_keyword)
            params.extend([f"%{esc}%", f"%{esc}%"])
        if since:
            where.append("occur_local >= ?")
            params.append(since)
        if until:
            where.append("occur_local <= ?")
            params.append(until)
        clause = " AND ".join(where)

        with self._lock:
            total_messages = int(self._conn.execute(
                f"SELECT COUNT(*) FROM records WHERE {clause}", params).fetchone()[0])
            rows = self._conn.execute(
                "SELECT json_extract(col_values,'$.B060002') AS acc, "
                "MAX(NULLIF(json_extract(col_values,'$.B060005'),'')) AS nick, "
                "COUNT(*) AS cnt, "
                "MIN(occur_local) AS first_time, MAX(occur_local) AS last_time "
                f"FROM records WHERE {clause} "
                "GROUP BY acc ORDER BY cnt DESC LIMIT ?",
                [*params, limit]).fetchall()
            if group_account:
                groups = 1 if total_messages > 0 else 0
            else:
                groups = int(self._conn.execute(
                    "SELECT COUNT(DISTINCT json_extract(col_values,'$.B040017')) "
                    f"FROM records WHERE {clause}", params).fetchone()[0])
        senders = [
            {
                "sender_account": str(r[0] or "").strip(),
                "sender_nickname": str(r[1] or "").strip(),
                "count": int(r[2]),
                "first_time": str(r[3] or ""),
                "last_time": str(r[4] or ""),
            }
            for r in rows
        ]
        return {
            "module_code": module_code,
            "group_account": group_account,
            "total_messages": total_messages,
            "groups": groups,
            "senders": senders,
            "truncated": len(senders) >= limit and total_messages > sum(s["count"] for s in senders),
        }


def find_entity_across_tasks(value: str, exclude_task_id: str = None,
                             max_tasks: int = 50, limit_per_task: int = 20) -> dict:
    """跨任务查找同一标识值的关联记录（如某手机号在其它案件中是否出现）。

    只读打开 WORK_DIR 下各 task_*.db 的 entities 表查询；不臆造、不修改，只返回真实命中。
    旧库无 entities 表时跳过。"""
    nv = normalize_entity(value)[0] if ENTITY_NORM_ENABLED else _norm_entity(value)
    if not nv:
        return {"value": value, "norm": "", "task_count": 0, "tasks": {}}
    results = {}
    scanned = 0
    for db in sorted(Path(WORK_DIR).glob("task_*.db")):
        if scanned >= max_tasks:
            break
        tid = db.name[len("task_"):-len(".db")]
        if tid == exclude_task_id:
            continue
        scanned += 1
        try:
            conn = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
            try:
                has = conn.execute(
                    "SELECT name FROM sqlite_master WHERE type='table' AND name='entities'"
                ).fetchone()
                if not has:
                    continue
                rows = conn.execute(
                    "SELECT module_code, record_id FROM entities WHERE value_norm = ? LIMIT ?",
                    (nv, limit_per_task)).fetchall()
            finally:
                conn.close()
        except Exception:
            continue
        if rows:
            results[tid] = {
                "count": len(rows),
                "hits": [{"module_code": m, "record_id": r} for m, r in rows],
            }
    return {"value": value, "norm": nv, "task_count": len(results), "tasks": results}




def ingest_document_rows(task_id: str, rows: list[dict], archive_key: str = ""):
    """文档笔录直落通道（markitdown 提取段专用）。

    与 :meth:`RecordStore.ingest` 的差异：调用方给的是已切成块的记录 dict
    （id/module_code/col_values/search_text/...），不是 FullDatasetStats——
    文档没有行列统计语义，这里只做最小落库：modules 概要一行 + records 明细
    + FTS 同步（笔录检索以关键词为主）。
    """
    with RecordStore(task_id) as store:
        conn = store._conn
        record_count = len(rows)
        first = rows[0] if rows else {}
        module_code = str(first.get("module_code") or "990001")
        # 模块概要：一行。columns 给数据页渲染表头用（「文档名/块序/包内路径/正文」）。
        conn.execute(
            "INSERT OR REPLACE INTO modules (module_code, file_seq, file_name, total_rows, columns, schema_json) "
            "VALUES (?, ?, ?, ?, ?, ?)",
            (module_code, 0, f"文档笔录({archive_key})" if archive_key else "文档笔录",
             record_count,
             json.dumps([
                 {"name": "H990002", "chn": "文档名", "dtype": "varchar"},
                 {"name": "H990003", "chn": "块序", "dtype": "varchar"},
                 {"name": "H990004", "chn": "包内路径", "dtype": "varchar"},
                 {"name": "H990005", "chn": "正文", "dtype": "text"},
             ], ensure_ascii=False),
             "")
        )
        pending = []
        fts_ok = getattr(store, "_fts_ok", False)
        for r in rows:
            cv = json.dumps(r.get("col_values") or {}, ensure_ascii=False)
            rid = str(r.get("id") or "")
            mc = str(r.get("module_code") or module_code)
            pending.append((
                rid, mc, int(r.get("file_seq") or 0), cv,
                str(r.get("search_text") or ""),
                str(r.get("occur_ts") or ""), str(r.get("occur_local") or ""),
                str(r.get("time_col") or ""), int(r.get("deleted") or 0),
            ))
        conn.executemany(
            "INSERT OR REPLACE INTO records "
            "(id, module_code, file_seq, col_values, search_text, occur_ts, occur_local, time_col, deleted) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", pending)
        if fts_ok:
            try:
                conn.executemany(
                    "INSERT INTO records_fts (id, module_code, search_text) VALUES (?, ?, ?)",
                    [(r[0], r[1], r[4]) for r in pending])
            except Exception as e:
                logger.warning(f"文档笔录写 FTS 失败，停用 FTS 回退 LIKE: {e}")
                store._fts_ok = False
        # 模块概要 total_rows 以实存行数校正：本函数按文档逐次调用（每次 INSERT OR
        # REPLACE 会覆盖成该次块数），收口用 COUNT(*) 保证与 records 一致。
        conn.execute(
            "UPDATE modules SET total_rows = (SELECT COUNT(*) FROM records WHERE module_code = ?) "
            "WHERE module_code = ?", (module_code, module_code))
        # 计数物化表同步重算该模块行（INSERT OR REPLACE 覆盖同 id 行，重算最稳；
        # 失败只告警，读侧 SUM 校验兜底回退 GROUP BY）。
        refresh_module_stats_for(conn, [module_code])
        conn.commit()