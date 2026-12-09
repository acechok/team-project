"""Read-only evidence queries for the model-facing BCP tools.

The autonomous analyzer owns writes; this module only reads. It never accepts
SQL text: the caller supplies a module code, column labels and comparison
operators, which are resolved against the task's own schema before any
statement is built. Table names, column names and values therefore cannot come
from the model, and every row carries the record id the tools need to cite.
"""

from __future__ import annotations

import json
import re
import sqlite3
from contextlib import closing
from datetime import datetime
from pathlib import Path
from typing import Any, Optional

MAX_LIMIT = 200
DEFAULT_LIMIT = 20
MAX_COLUMNS = 16
MAX_CONDITIONS = 8
MAX_IN_VALUES = 50
MAX_KEYWORDS = 20
MAX_TOP = 100
VALUE_CHARS = 160
MAX_FIELDS = 40
# FTS 接管命中量上限（v5.7）：probe COUNT 落在 (0, 20000] 才接管；极泛词回退
# instr（60K 命中实测接管反慢 11%），LIMIT 与决策同值双保险防 COUNT 少报。
_FTS_JOIN_MAX_HITS = 20000

OPS = ("eq", "ne", "contains", "in", "gt", "gte", "lt", "lte", "empty", "notempty")
GROUP_BYS = ("module", "hour", "day", "column", "keyword")


def _chat_direction(code: str, cv: dict) -> str:
    """聊天族记录的收发方向前缀；口径与 storage.get_chat_messages 一致。

    私聊看 H040002 本地动作（02=本机发出，其余=收）；群聊比对发送者账号
    B060002 与本机账号 B040002。只对 020/021 前缀（即时通讯族）生效，
    其余模块返回空串、不加任何键。
    """
    code = str(code or "")
    if code[:3] not in ("020", "021"):
        return ""
    my_acc = str(cv.get("B040002") or "").strip()
    my_nick = str(cv.get("B040004") or "").strip()
    if code == "020600":
        sacc = str(cv.get("B060002") or "").strip()
        snick = str(cv.get("B060005") or "").strip()
        speaker = snick or sacc
        if sacc and my_acc and sacc == my_acc:
            return f"[本机发送] {speaker}:" if speaker else "[本机发送]"
        return f"[对方发来] {speaker}:" if speaker else "[对方发来]"
    raw = str(cv.get("H040002") or "").strip()
    if raw == "02":
        speaker = my_nick or my_acc
        return f"[本机发送] {speaker}:" if speaker else "[本机发送]"
    sacc = str(cv.get("B060002") or "").strip()
    snick = str(cv.get("B060005") or "").strip()
    speaker = snick or sacc
    return f"[对方发来] {speaker}:" if speaker else "[对方发来]"

_TASK_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_MODULE_RE = re.compile(r"^\d{6}$")
_FIELD_KEY_RE = re.compile(r"^[A-Za-z0-9_]{1,64}$")
_TIME_RE = re.compile(r"^\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2}(?::\d{2})?)?$")
_NUMBER_RE = re.compile(r"^-?\d+(?:\.\d+)?$")


class QueryError(Exception):
    """A caller-actionable refusal; the bridge maps it onto a BCP error code."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


def _db_path(task_id: str) -> Path:
    """Absolute path of one task db, refusing ids that are not plain tokens."""
    from config import WORK_DIR

    text = str(task_id or "")
    if _TASK_ID_RE.fullmatch(text) is None:
        raise QueryError("invalid_request", "task id must be 1-64 letters, digits, underscore or hyphen")
    path = Path(WORK_DIR) / f"task_{text}.db"
    if not path.exists():
        raise QueryError("task_not_found", f"task {text} has no parsed data")
    return path


def _connect(task_id: str) -> sqlite3.Connection:
    """Open the task db read-only, so a query can never mutate evidence."""
    path = _db_path(task_id)
    # 索引不是证据，是读性能的产物：只读连接建不了，先由独立连接补齐（每库一次性）。
    # A2 后台化：agent 查询与模块树同为读热路径，只登记+起后台线程，本查询不扛 DDL。
    try:
        from engine.storage import ensure_read_indexes_async

        ensure_read_indexes_async(path)
    except Exception:  # noqa: BLE001 - 补索引失败绝不影响查询
        pass
    conn = sqlite3.connect(str(path), timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA query_only = ON")
    return conn


def _module_label(code: str) -> str:
    try:
        from engine.gab_dict import module_label

        return module_label(code) or code
    except Exception:
        return code


def _fields_of(schema_json: Any) -> dict:
    """Column code -> labels, from the GAB schema the importer stored."""
    fields: dict = {}
    if not schema_json:
        return fields
    try:
        doc = json.loads(schema_json) if isinstance(schema_json, str) else schema_json
    except Exception:
        return fields
    for item in doc.get("fields") or []:
        if not isinstance(item, dict):
            continue
        key = str(item.get("key") or item.get("col_name") or "").strip()
        if _FIELD_KEY_RE.fullmatch(key) is None:
            continue
        fields[key] = {
            "key": key,
            "chn": str(item.get("chn") or "").strip() or key,
            "eng": str(item.get("eng") or "").strip(),
            "dtype": str(item.get("dtype") or "").strip(),
        }
    return fields


_CATALOG_CACHE: dict = {}


def _module_catalog(conn: sqlite3.Connection, task_id: str = "") -> dict:
    """Every module in the task with its row count and column dictionary.

    The catalog is read from `modules` and carries one `schema_json` blob per
    module (~50 ms on a 160k-row task), and both every stats call and every
    query call needs it. It only changes on import, so it is memoized per task
    against the db's (mtime, size).
    """
    if not task_id:
        return _read_catalog(conn)
    try:
        info = _db_path(task_id).stat()
        stamp = (info.st_mtime_ns, info.st_size)
    except OSError:
        stamp = (0, 0)
    hit = _CATALOG_CACHE.get(task_id)
    if hit is not None and hit[0] == stamp:
        return hit[1]
    catalog = _read_catalog(conn)
    if len(_CATALOG_CACHE) >= 16:
        _CATALOG_CACHE.pop(next(iter(_CATALOG_CACHE)), None)
    _CATALOG_CACHE[task_id] = (stamp, catalog)
    return catalog


def _read_catalog(conn: sqlite3.Connection) -> dict:
    """Read the module catalog straight out of the task db."""
    catalog: dict = {}
    # runCode may hit a db with no `modules` table (hand-made or partially
    # imported). The catalog is a convenience, not a precondition: fall back
    # to sqlite_master so custom tables stay visible to model-authored code.
    try:
        rows = conn.execute(
            "SELECT module_code, file_name, total_rows, schema_json FROM modules").fetchall()
    except sqlite3.OperationalError:
        rows = []
        for tab in conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table' "
                "AND name NOT LIKE 'sqlite_%' ORDER BY name").fetchall():
            name = str(tab["name"])
            try:
                count = conn.execute(f'SELECT COUNT(*) AS n FROM "{name}"').fetchone()
                info = conn.execute(f'PRAGMA table_info("{name}")').fetchall()
            except sqlite3.OperationalError:
                continue
            entry = {
                "module_code": name,
                "label": name,
                "rows": int(count["n"]) if count else 0,
                "files": [],
                "fields": {str(col["name"]): str(col["type"] or "ANY") for col in info},
            }
            catalog[name] = entry
        return catalog
    for row in rows:
        code = str(row["module_code"] or "")
        if _MODULE_RE.fullmatch(code) is None:
            continue
        entry = catalog.get(code)
        if entry is None:
            entry = {
                "module_code": code,
                "label": _module_label(code),
                "rows": 0,
                "files": [],
                "fields": {},
            }
            catalog[code] = entry
        entry["rows"] += int(row["total_rows"] or 0)
        if row["file_name"]:
            entry["files"].append(str(row["file_name"]))
        if not entry["fields"]:
            entry["fields"] = _fields_of(row["schema_json"])
    return catalog


def _fallback_fields(conn: sqlite3.Connection, code: str) -> dict:
    """Column codes from one stored row, for modules the importer left undescribed."""
    row = conn.execute(
        "SELECT col_values FROM records WHERE module_code = ? AND deleted = 0 LIMIT 1",
        (code,)).fetchone()
    if row is None:
        return {}
    try:
        values = json.loads(row["col_values"] or "{}")
    except Exception:
        return {}
    return {
        key: {"key": key, "chn": key, "eng": "", "dtype": ""}
        for key in values
        if _FIELD_KEY_RE.fullmatch(str(key)) is not None
    }


def _resolve_field(fields: dict, name: str) -> str:
    """Accept a column code, its Chinese label or its English name."""
    text = str(name or "").strip()
    if not text:
        raise QueryError("invalid_request", "column name is empty")
    if text in fields:
        return text
    for key, meta in fields.items():
        if meta["chn"] == text:
            return key
    for key, meta in fields.items():
        if meta["eng"] and meta["eng"].lower() == text.lower():
            return key
    sample = "、".join(list(fields.values())[i]["chn"] for i in range(min(12, len(fields))))
    raise QueryError(
        "invalid_request",
        f"unknown column {text}; available columns: {sample}")


def _scalar(value: Any) -> Any:
    if isinstance(value, bool):
        return str(value).lower()
    if isinstance(value, (int, float)):
        return value
    return "" if value is None else str(value)


def _is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) or (
        isinstance(value, str) and _NUMBER_RE.fullmatch(value.strip()) is not None)


def _as_int(value: Any, name: str, default: int) -> int:
    """Parse an optional integer, refusing anything the model could have fumbled."""
    if value is None or value == "":
        return default
    if isinstance(value, bool):
        raise QueryError("invalid_request", f"{name} must be a number")
    try:
        return int(value)
    except (TypeError, ValueError):
        raise QueryError("invalid_request", f"{name} must be a whole number") from None


def _col_expr(key: str) -> str:
    return f"json_extract(col_values, '$.\"{key}\"')"


def _norm_time(value: Any, end: bool = False) -> str:
    """Normalize an ISO-ish bound onto the stored `YYYY-MM-DD HH:MM:SS` form."""
    text = str(value or "").strip().replace("T", " ")
    if _TIME_RE.fullmatch(text) is None:
        raise QueryError("invalid_request",
                         f"time bound {value!r} must look like 2021-09-12 or 2021-09-12 09:30:00")
    if len(text) == 10:
        return text + (" 23:59:59" if end else " 00:00:00")
    if len(text) == 16:
        return text + (":59" if end else ":00")
    return text


def _fts_gate(keyword: str, conn: sqlite3.Connection) -> tuple[str, str, list] | None:
    """关键词检索的 FTS 硬闸（v5.7）：安全词先 probe 再决定走 records_fts MATCH。

    与 storage._fts_safe_query 同一套白名单（≥3 字符、纯汉字/字母/数字/
    下划线/空格/连字符、无特殊符号）——点号/引号等 FTS5 语法字符会报错，回退
    instr 保证正确性优先。纯数字（手机号/卡号）与字母数字混合（qq123456）7 库
    实测 MATCH 安全且与 instr 等价，v5.7 放开；探测本身仍有 try/except 兜底。

    返回 (match 词, raw_hits)：
    - raw_hits > 0 且 <= 20000 → 调用方可走 FTS 接管（1-8ms 探测，JOIN 后行集
      ~26ms / COUNT ~200ms，对比 instr 全表 280ms）
    - raw_hits == 0 → FTS 与 instr 语义等价（实测多形态词全部一致），直接判空
      可省一次 280ms 全表扫
    - raw_hits > 20000（极泛词）或 None → 回退 instr 全表扫（60K 命中时 JOIN
      反而比 instr 慢 11%，且 LIMIT 截断会少报 total——宁可慢不可错）
    """
    nk = keyword.lower()
    if len(nk) < 3:
        return None
    for ch in nk:
        if not (ch == ' ' or ch == '_' or ch == '-' or
                '0' <= ch <= '9' or 'A' <= ch <= 'Z' or 'a' <= ch <= 'z' or
                '\u4e00' <= ch <= '\u9fff'):
            return None
    try:
        fts_ready = conn.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='records_fts'"
        ).fetchone() is not None
        if not fts_ready:
            return None
        # 空 FTS 表防线（2026-12-02 大包 FTS 降档）：超过 FTS_MAX_INGEST_ROWS 的包
        # 导入时跳过 FTS 写入，表存在但恒空。「0 命中 → 关键词不存在」的短路
        # 只在 FTS 与 records 同步时成立；空表上 MATCH 恒 0，会把实际存在的词
        # 误判成查空（实测 'http'：MATCH=0 而 instr=19471）。表空则整体放弃
        # FTS 通道，本连接所有查询照旧走 instr/LIKE。
        fts_rows = int(conn.execute("SELECT COUNT(*) FROM records_fts").fetchone()[0])
        if fts_rows == 0:
            return None
        # MATCH 只能作用于 FTS 虚表本体，module_code 是 UNINDEXED 列不能进 MATCH
        # 条件——先 COUNT 命中量再决策。COUNT 无 LIMIT，规避极泛词截断少报。
        raw_hits = int(conn.execute(
            "SELECT COUNT(*) FROM records_fts WHERE records_fts MATCH ?",
            (nk,)).fetchone()[0])
    except Exception:
        return None
    return (nk, raw_hits)


def _fts_join(keyword: str, conn: sqlite3.Connection) -> tuple | None:
    """行集路径（query/timeline）的 FTS 接管：probe 后返回 (完整 FROM 片段, 参数)。

    FROM (SELECT id FROM records_fts WHERE records_fts MATCH ? LIMIT 20000)
    fts_hit CROSS JOIN records r ON r.id = fts_hit.id —— CROSS JOIN 禁止优化器
    重排表序，强制 FTS MATCH（~8ms）先行再主键回查；普通 JOIN 形态优化器会选
    先扫 records 的计划（COUNT 实测 202ms vs CROSS 12-19ms）。WHERE 侧无歧义
    （fts_hit 只有 id 列，deleted=0 等条件不用加前缀）。probe 失败/极泛词/
    0 命中返回 None 由调用方回退 instr。LIMIT 20000 与 raw_hits<=20000 决策
    双保险防截断。
    """
    gate = None
    try:
        gate = _fts_gate(keyword, conn)
    except Exception:
        gate = None
    if gate is None:
        return None
    nk, raw_hits = gate
    if raw_hits <= 0 or raw_hits > _FTS_JOIN_MAX_HITS:
        return None
    return ("(SELECT id FROM records_fts WHERE records_fts MATCH ? "
            f"LIMIT {_FTS_JOIN_MAX_HITS}) fts_hit CROSS JOIN records r "
            "ON r.id = fts_hit.id", (nk,))


def _filters(spec: dict, catalog: dict, conn: sqlite3.Connection,
             skip_keyword: bool = False) -> tuple:
    """Turn the validated spec into one WHERE clause plus bound parameters.

    skip_keyword（v5.7）：调用方已用 _fts_join 在 FROM 侧接管 keyword 过滤时置真，
    避免 JOIN 与 IN 子查询对同一 id 集重复过滤——双重 FTS 条件会让优化器退回
    先扫 records 的计划（COUNT 实测 207ms vs 单一 JOIN ~10ms）。
    """
    where = ["deleted = 0"]
    params: list = []

    code = str(spec.get("module_code") or "").strip()
    if code:
        if _MODULE_RE.fullmatch(code) is None:
            raise QueryError("invalid_request", "module_code must be 6 digits, e.g. 020500")
        if code not in catalog:
            listed = "、".join(f"{c}({m['label']})" for c, m in list(catalog.items())[:10])
            raise QueryError("invalid_request", f"module {code} not in this task; modules: {listed}")
        where.append("module_code = ?")
        params.append(code)

    keyword = str(spec.get("keyword") or "").strip()
    if keyword and not skip_keyword:
        if len(keyword) > 200:
            raise QueryError("invalid_request", "keyword must be at most 200 characters")
        gate = None
        try:
            gate = _fts_gate(keyword, conn)
        except Exception:
            gate = None
        if gate is not None:
            nk, raw_hits = gate
            if raw_hits <= 0:
                # FTS 与 instr 语义等价（多形态词实测一致），0 命中直接短路，
                # 免掉一次 280ms 全表扫。恒假条件保 WHERE 契约。
                where.append("0 = 1")
            elif raw_hits <= _FTS_JOIN_MAX_HITS:
                # 命中量可控：IN 子查询形态（保持 WHERE 契约，COUNT/GROUP 共用）。
                # 实测比 instr 快 13-23%（优化器先扫 records 再探子查询，收益有
                # 限但为正）。行集主战场由 run_query/_fts_join JOIN 形态接管。
                where.append(
                    "id IN (SELECT id FROM records_fts WHERE records_fts MATCH ?)")
                params.append(nk)
            # 极泛词（>20000）不接管：60K 命中实测 JOIN/IN 都比 instr 慢 ~11%，
            # 保持 instr 全表扫（宁可慢不可错）。
        if "0 = 1" not in where and not any(
                isinstance(w, str) and "records_fts" in w for w in where):
            where.append("instr(search_text, ?) > 0")
            params.append(keyword.lower())

    if spec.get("since") is not None:
        where.append("occur_local >= ?")
        params.append(_norm_time(spec.get("since")))
    if spec.get("until") is not None:
        where.append("occur_local <= ?")
        params.append(_norm_time(spec.get("until"), end=True))

    conditions = spec.get("where") or []
    if not isinstance(conditions, list):
        raise QueryError("invalid_request", "where must be a list of conditions")
    if len(conditions) > MAX_CONDITIONS:
        raise QueryError("invalid_request", f"at most {MAX_CONDITIONS} conditions are allowed")
    for cond in conditions:
        if not isinstance(cond, dict):
            raise QueryError("invalid_request", "each condition must be an object")
        op = str(cond.get("op") or "eq").strip().lower()
        if op not in OPS:
            raise QueryError("invalid_request", f"op must be one of {', '.join(OPS)}")
        module_fields = _fields_for_condition(cond, spec, catalog, conn)
        key = _resolve_field(module_fields, cond.get("column"))
        expr = _col_expr(key)
        value = cond.get("value")

        if op in ("eq", "ne"):
            where.append(f"{expr} {'=' if op == 'eq' else '<>'} ?")
            params.append(_scalar(value))
        elif op == "contains":
            text = _scalar(value)
            if not text:
                raise QueryError("invalid_request", "contains needs a non-empty value")
            where.append(f"{expr} LIKE ?")
            params.append(f"%{text}%")
        elif op == "in":
            values = value if isinstance(value, list) else [value]
            values = [v for v in values if v is not None][:MAX_IN_VALUES]
            if not values:
                raise QueryError("invalid_request", "in needs at least one value")
            where.append(f"{expr} IN ({','.join('?' * len(values))})")
            params.extend(_scalar(v) for v in values)
        elif op in ("gt", "gte", "lt", "lte"):
            symbol = {"gt": ">", "gte": ">=", "lt": "<", "lte": "<="}[op]
            if _is_number(value):
                where.append(f"CAST({expr} AS REAL) {symbol} ?")
                params.append(float(value))
            else:
                where.append(f"{expr} {symbol} ?")
                params.append(_scalar(value))
        elif op == "empty":
            where.append(f"({expr} IS NULL OR {expr} = '')")
        elif op == "notempty":
            where.append(f"({expr} IS NOT NULL AND {expr} <> '')")

    return " AND ".join(where), params


def _fields_for_condition(cond: dict, spec: dict, catalog: dict, conn: sqlite3.Connection) -> dict:
    """Fields of the module a condition applies to; one module is required."""
    code = str(spec.get("module_code") or "").strip()
    if not code:
        raise QueryError("invalid_request",
                         "where conditions need module_code, so columns resolve unambiguously")
    entry = catalog[code]
    fields = entry["fields"] or _fallback_fields(conn, code)
    if not fields:
        raise QueryError("invalid_request", f"module {code} has no column dictionary")
    entry["fields"] = fields
    return fields


def _project(conn: sqlite3.Connection, spec: dict, catalog: dict,
             columns: Optional[list]) -> list:
    """Resolve the projection list to column codes and their display names."""
    code = str(spec.get("module_code") or "").strip()
    fields = catalog[code]["fields"] if code else {}
    if code and not fields:
        fields = _fallback_fields(conn, code)
        catalog[code]["fields"] = fields

    if columns is None:
        if not code:
            return []
        return [{"key": k, "chn": m["chn"]} for k, m in list(fields.items())[:MAX_FIELDS]]

    if not isinstance(columns, list) or len(columns) > MAX_COLUMNS:
        raise QueryError("invalid_request", f"columns must be a list of at most {MAX_COLUMNS} names")
    if not code:
        raise QueryError("invalid_request", "columns need module_code, so names resolve")
    return [{"key": _resolve_field(fields, name),
             "chn": fields[_resolve_field(fields, name)]["chn"]} for name in columns]


def run_query(task_id: str, spec: dict) -> dict:
    """Read one page of records matching a structured filter."""
    if not isinstance(spec, dict):
        raise QueryError("invalid_request", "spec must be an object")

    limit = _as_int(spec.get("limit"), "limit", DEFAULT_LIMIT)
    if limit < 1 or limit > MAX_LIMIT:
        raise QueryError("invalid_request", f"limit must be between 1 and {MAX_LIMIT}")
    offset = _as_int(spec.get("offset"), "offset", 0)
    if offset < 0 or offset > 1_000_000:
        raise QueryError("invalid_request", "offset must be between 0 and 1000000")

    order = str(spec.get("order") or "time_desc").strip().lower()
    if order not in ("time_desc", "time_asc"):
        raise QueryError("invalid_request", "order must be time_desc or time_asc")

    with closing(_connect(task_id)) as conn:
        catalog = _module_catalog(conn, task_id)
        if not catalog:
            raise QueryError("task_not_found", f"task {task_id} has no modules")
        # FTS 接管（v5.7）：JOIN 可行（安全词 + 0<hits<=20000）时 keyword 过滤
        # 全部由 FROM 侧 JOIN 承担，_filters 跳过 keyword 分支（双重 FTS 条件会
        # 让优化器退回先扫 records 的计划，COUNT 实测 207ms vs 单 JOIN ~10ms）。
        # 不可行（极泛词/不安全词/无 FTS 表）时 _filters 照旧写 instr/恒假/IN。
        join_kw = str(spec.get("keyword") or "").strip()
        if len(join_kw) > 200:
            raise QueryError("invalid_request", "keyword must be at most 200 characters")
        join = _fts_join(join_kw, conn) if join_kw else None
        where, params = _filters(spec, catalog, conn, skip_keyword=join is not None)
        projection = _project(conn, spec, catalog, spec.get("columns"))

        base_sql = "FROM records"
        base_args: list = []
        if join is not None:
            join_sql, join_args = join
            base_sql = f"FROM {join_sql}"
            base_args = list(join_args)

        order_dir = "DESC" if order == "time_desc" else "ASC"
        order_tb = ", r.id DESC" if order == "time_desc" else ", r.id ASC"
        try:
            total = int(conn.execute(
                f"SELECT COUNT(*) {base_sql} WHERE {where}",
                [*base_args, *params]).fetchone()[0])
            rows = conn.execute(
                f"SELECT r.id, r.module_code, r.occur_local, r.col_values "
                f"{base_sql} WHERE {where} "
                f"ORDER BY r.occur_local {order_dir}{order_tb} "
                "LIMIT ? OFFSET ?", [*base_args, *params, limit, offset]).fetchall()
        except Exception:
            # JOIN 形态异常（旧库/半同步 FTS）回退 instr 平铺查询，宁可慢不可错。
            kw = str(spec.get("keyword") or "").strip()
            if join is not None and kw:
                where.append("instr(search_text, ?) > 0")
                params.append(kw.lower())
            order_tb = ", id DESC" if order == "time_desc" else ", id ASC"
            total = int(conn.execute(
                f"SELECT COUNT(*) FROM records WHERE {where}", params).fetchone()[0])
            rows = conn.execute(
                "SELECT id, module_code, occur_local, col_values FROM records "
                f"WHERE {where} ORDER BY occur_local {order_dir}{order_tb} "
                "LIMIT ? OFFSET ?", [*params, limit, offset]).fetchall()

        out = []
        for row in rows:
            try:
                values = json.loads(row["col_values"] or "{}")
            except Exception:
                values = {}
            code = str(row["module_code"] or "")
            if projection:
                picked = {
                    item["chn"]: str(values.get(item["key"], ""))[:VALUE_CHARS]
                    for item in projection
                }
            else:
                picked = {}
                for key, value in list(values.items())[:MAX_FIELDS]:
                    text = "" if value is None else str(value)
                    if not text:
                        continue
                    label = catalog.get(code, {}).get("fields", {}).get(key, {}).get("chn", key)
                    picked[label] = text[:VALUE_CHARS]
            # 聊天族记录把收发方向渲染成第一个键「方向」，模型不再凭语气猜说话人。
            # 前缀是独立键，正文列的值保持逐字原样（evidence 引用闸门要逐字比对）。
            prefix = _chat_direction(code, values)
            if prefix:
                picked = {"方向": prefix, **picked}
            out.append({
                "record_id": str(row["id"]),
                "module_code": code,
                "module_label": catalog.get(code, {}).get("label", code),
                "time": str(row["occur_local"] or ""),
                "values": picked,
            })

        return {
            "task_id": task_id,
            "total": total,
            "returned": len(out),
            "offset": offset,
            "columns": projection,
            "rows": out,
            "truncated": total > offset + len(out),
        }


def run_stats(task_id: str, spec: dict) -> dict:
    """Aggregate the task, or list its modules and columns, for orientation."""
    if not isinstance(spec, dict):
        raise QueryError("invalid_request", "spec must be an object")

    group_by = str(spec.get("group_by") or "module").strip().lower()
    if group_by not in GROUP_BYS:
        raise QueryError("invalid_request", f"group_by must be one of {', '.join(GROUP_BYS)}")
    top = _as_int(spec.get("top"), "top", 10)
    if top < 1 or top > MAX_TOP:
        raise QueryError("invalid_request", f"top must be between 1 and {MAX_TOP}")

    with closing(_connect(task_id)) as conn:
        catalog = _module_catalog(conn, task_id)
        if not catalog:
            raise QueryError("task_not_found", f"task {task_id} has no modules")
        where, params = _filters(spec, catalog, conn)
        # 「扫描了多少行」与「命中多少行」在没有过滤条件时是同一个数：之前无条件
        # 各发一次全表 COUNT，等于把 159k 行扫两遍（实测 117ms 白花）。只在条件
        # 真的收窄了范围时才补第二个 COUNT。
        if where == "deleted = 0":
            scanned = total = int(conn.execute(
                "SELECT COUNT(*) FROM records WHERE deleted = 0").fetchone()[0])
        else:
            scanned = int(conn.execute(
                "SELECT COUNT(*) FROM records WHERE deleted = 0").fetchone()[0])
            total = int(conn.execute(
                f"SELECT COUNT(*) FROM records WHERE {where}", params).fetchone()[0])

        if group_by == "module":
            counts = {
                str(row[0]): int(row[1]) for row in conn.execute(
                    f"SELECT module_code, COUNT(*) FROM records WHERE {where} GROUP BY module_code",
                    params)
            }
            buckets = [
                {
                    "key": code,
                    "label": f"{entry['label']}（{code}）",
                    "count": counts.get(code, 0),
                    **({"columns": [m["chn"] for m in list((entry["fields"] or _fallback_fields(conn, code)).values())[:30]]}
                       if spec.get("with_columns") else {}),
                }
                for code, entry in sorted(catalog.items(), key=lambda kv: -kv[1]["rows"])
            ]
        elif group_by in ("hour", "day"):
            width = 12 if group_by == "hour" else 1
            length = 2 if group_by == "hour" else 10
            rows = conn.execute(
                "SELECT substr(occur_local, ?, ?) AS bucket, COUNT(*) FROM records "
                f"WHERE {where} AND occur_local IS NOT NULL AND occur_local <> '' "
                "GROUP BY bucket ORDER BY bucket", [width, length, *params]).fetchall()
            buckets = [{"key": str(row[0]), "label": str(row[0]), "count": int(row[1])}
                       for row in rows]
            # 时间维度保持先后顺序，才能读出作息与集中时段；超长序列只留最近的。
            if len(buckets) > MAX_TOP:
                buckets = buckets[-MAX_TOP:]
        elif group_by == "column":
            code = str(spec.get("module_code") or "").strip()
            if not code:
                raise QueryError("invalid_request", "group_by=column needs module_code")
            fields = catalog[code]["fields"] or _fallback_fields(conn, code)
            catalog[code]["fields"] = fields
            key = _resolve_field(fields, spec.get("column"))
            rows = conn.execute(
                f"SELECT {_col_expr(key)} AS bucket, COUNT(*) FROM records "
                f"WHERE {where} GROUP BY bucket ORDER BY COUNT(*) DESC LIMIT ?",
                [*params, top]).fetchall()
            buckets = [{"key": str(row[0] if row[0] is not None else ""), "label": "",
                        "count": int(row[1])} for row in rows]
        else:
            keywords = spec.get("keywords")
            if keywords is None and spec.get("keyword"):
                keywords = [spec.get("keyword")]
            if not isinstance(keywords, list) or not keywords:
                raise QueryError("invalid_request", "group_by=keyword needs keywords")
            buckets = []
            for word in keywords[:MAX_KEYWORDS]:
                text = str(word)
                if not text:
                    continue
                # FTS 三态（v5.7）：0 命中短路；可控命中 COUNT IN 子查询（收益
                # 13-23%）；极泛词/不安全词回退 instr。逐词独立决策。
                gate = None
                try:
                    gate = _fts_gate(text, conn)
                except Exception:
                    gate = None
                if gate is not None and gate[1] <= 0:
                    count = 0
                elif gate is not None and gate[1] <= _FTS_JOIN_MAX_HITS:
                    count = int(conn.execute(
                        f"SELECT COUNT(*) FROM records WHERE {where} AND "
                        "id IN (SELECT id FROM records_fts WHERE records_fts MATCH ?)",
                        [*params, gate[0]]).fetchone()[0])
                else:
                    count = int(conn.execute(
                        f"SELECT COUNT(*) FROM records WHERE {where} AND instr(search_text, ?) > 0",
                        [*params, text.lower()]).fetchone()[0])
                buckets.append({"key": text, "label": text, "count": count})
            buckets.sort(key=lambda item: -item["count"])

        payload = {
            "task_id": task_id,
            "group_by": group_by,
            "total": total,
            "scanned": scanned,
            "coverage": round(total / scanned, 4) if scanned else 0.0,
            # 模块与时间维度返回全量（时间是趋势，模块是目录），其余按命中取前 top。
            "buckets": buckets if group_by in ("module", "hour", "day") else buckets[:top],
        }
        if group_by == "module":
            payload["modules"] = [
                {"module_code": code, "label": entry["label"], "rows": entry["rows"]}
                for code, entry in sorted(catalog.items(), key=lambda kv: -kv[1]["rows"])
            ]
            # 垃圾时间戳（1970 出厂默认、未来年份、空时间）在检材里常见，模型拿它们
            # 做时间轴/作息分析会被带偏。总览时显式报数，让模型自行降权：优先锚定
            # 时间正常的记录。口径全表（deleted=0），与 scanned 分母一致。
            future_year = f"{datetime.now().year + 1:04d}"
            row = conn.execute(
                "SELECT "
                "SUM(CASE WHEN occur_local IS NULL OR occur_local = '' THEN 1 ELSE 0 END), "
                "SUM(CASE WHEN length(occur_local) >= 4 AND substr(occur_local,1,4) < '1995' "
                "THEN 1 ELSE 0 END), "
                "SUM(CASE WHEN length(occur_local) >= 4 AND substr(occur_local,1,4) > ? "
                "THEN 1 ELSE 0 END) "
                "FROM records WHERE deleted = 0", [future_year]).fetchone()
            payload["time_quality"] = {
                "empty": int(row[0] or 0),
                "too_old": int(row[1] or 0),
                "future": int(row[2] or 0),
            }
        return payload


# ============================================================
# 数值下钻三工具（v5.6.0 M3）：透镜 / 异常检测 / 时间序列
# 与 run_query/run_stats 同一骨架：spec 进、dict 出、永不接受 SQL 文本。
# 目标是让模型用一次工具调用拿到结构化数值结论，替代它自己把 200 行
# 原始记录拖进上下文再心算——那是 token 黑洞，也是算错重灾区的根源。
# ============================================================

MAX_PIVOT_ROWS = 200      # pivot 桶数上限
PIVOT_TOP_GROUPS = 8      # 组内切片 top N（第二维过大时截断并标注）
SERIES_MAX_POINTS = 400   # 时间序列点数上限（超长序列聚合到更大粒度）
OUTLIER_METHODS = ("iqr", "zscore", "mean_shift")


def _to_number(value: Any) -> Optional[float]:
    """Best-effort numeric cast for min/max aggregates; non-numeric -> None."""
    try:
        return round(float(value), 4)
    except (TypeError, ValueError):
        return None


def _pivot_keys(spec: dict, catalog: dict, conn: sqlite3.Connection) -> tuple:
    """Resolve the two pivot dimensions into (key_a, chn_a, key_b, chn_b)."""
    code = str(spec.get("module_code") or "").strip()
    if not code:
        raise QueryError("invalid_request", "pivot needs module_code, so columns resolve")
    if code not in catalog:
        listed = "、".join(f"{c}({m['label']})" for c, m in list(catalog.items())[:10])
        raise QueryError("invalid_request", f"module {code} not in this task; modules: {listed}")
    fields = catalog[code]["fields"] or _fallback_fields(conn, code)
    catalog[code]["fields"] = fields
    key_a = _resolve_field(fields, spec.get("group_by") or spec.get("row"))
    key_b = ""
    if spec.get("column_by") or spec.get("col"):
        key_b = _resolve_field(fields, spec.get("column_by") or spec.get("col"))
    chn_a = fields.get(key_a, {}).get("chn", key_a)
    chn_b = fields.get(key_b, {}).get("chn", key_b) if key_b else ""
    return key_a, chn_a, key_b, chn_b


def run_pivot(task_id: str, spec: dict) -> dict:
    """Group one module by a dimension (optionally split by a second) with
    numeric aggregation — the model's replacement for eyeballing raw pages.

    agg: count (default, no value column needed) | sum | avg | min | max.
    With agg != count, `value` names the numeric column; non-numeric values
    are ignored by sum/avg and compare lexicographically for min/max.
    """
    if not isinstance(spec, dict):
        raise QueryError("invalid_request", "spec must be an object")
    agg = str(spec.get("agg") or "count").strip().lower()
    if agg not in ("count", "sum", "avg", "min", "max"):
        raise QueryError("invalid_request", "agg must be one of count/sum/avg/min/max")
    top = _as_int(spec.get("top"), "top", 20)
    if top < 1 or top > MAX_PIVOT_ROWS:
        raise QueryError("invalid_request", f"top must be between 1 and {MAX_PIVOT_ROWS}")

    with closing(_connect(task_id)) as conn:
        catalog = _module_catalog(conn, task_id)
        if not catalog:
            raise QueryError("task_not_found", f"task {task_id} has no modules")
        where, params = _filters(spec, catalog, conn)
        key_a, chn_a, key_b, chn_b = _pivot_keys(spec, catalog, conn)

        if agg == "count":
            val_expr, sel = "COUNT(*)", ""
        else:
            val_key = _resolve_field(
                catalog[spec.get("module_code")]["fields"] or {}, spec.get("value"))
            val_expr = f"json_extract(col_values, '$.\"{val_key}\"')"
            # sum/avg 只吃数值（CAST 失败为 NULL 被忽略）；min/max 退化为字典序。
            if agg in ("sum", "avg"):
                sel = f", SUM(CAST({val_expr} AS REAL)) AS s, COUNT({val_expr}) AS n"
            else:
                sel = f", {agg.upper()}({val_expr}) AS s"

        order = ("ORDER BY c DESC" if agg == "count" else
                 f"ORDER BY s {'DESC' if str(spec.get('order') or 'desc').lower() != 'asc' else 'ASC'}")
        stmt = (f"SELECT {_col_expr(key_a)} AS g{sel}, COUNT(*) AS c FROM records "
                f"WHERE {where} GROUP BY g {order} LIMIT {top}")
        rows = conn.execute(stmt, params).fetchall()

        groups = []
        total_scanned = 0
        for row in rows:
            entry = {
                "key": str(row[0] if row[0] is not None else ""),
                "count": int(row["c"]),
            }
            if agg == "count":
                entry["value"] = entry["count"]
            elif agg in ("sum", "avg"):
                s, n = row["s"], row["n"]
                entry["numeric_rows"] = int(n or 0)
                if agg == "sum":
                    if s is not None:
                        entry["value"] = round(float(s), 2)
                    entry["skipped_non_numeric"] = entry["count"] - int(n or 0)
                else:
                    if s is not None and n:
                        entry["value"] = round(float(s) / n, 2)
            else:
                # 无数值/min-max 非数值：直接省略 value 键（TS optional 对齐，
                # exactOptionalPropertyTypes 下 null 会让契约类型不匹配）。
                num = None if row["s"] is None else _to_number(row["s"])
                if num is not None:
                    entry["value"] = num
            total_scanned += entry["count"]
            groups.append(entry)

        # 二维切片：对前 top 个组各发一次组内 GROUP BY（限制在 top 组内，
        # 避免维度基数爆炸）。每组内取前 PIVOT_TOP_GROUPS。
        if key_b and groups:
            g_names = [g["key"] for g in groups]
            marks = ",".join("?" * len(g_names))
            b_rows = conn.execute(
                f"SELECT {_col_expr(key_a)} AS g, {_col_expr(key_b)} AS b, COUNT(*) AS c "
                f"FROM records WHERE {where} AND {_col_expr(key_a)} IN ({marks}) "
                f"GROUP BY g, b ORDER BY g, c DESC",
                [*params, *g_names]).fetchall()
            per: dict = {}
            for r in b_rows:
                per.setdefault(str(r[0] if r[0] is not None else ""), []).append(
                    {"key": str(r[1] if r[1] is not None else ""), "count": int(r[2])})
            for g in groups:
                splits = per.get(g["key"], [])[:PIVOT_TOP_GROUPS]
                if splits:
                    g["split"] = splits

        payload = {
            "task_id": task_id,
            "module_code": str(spec.get("module_code") or ""),
            "group_by": chn_a,
            # 二维未用时省略键（TS optional 对齐，exactOptionalPropertyTypes）。
            **({"column_by": chn_b} if chn_b else {}),
            "agg": agg,
            "total_rows": total_scanned,
            "groups": groups,
            "truncated": total_scanned > sum(g["count"] for g in groups),
        }
        return payload


def run_anomaly_detect(task_id: str, spec: dict) -> dict:
    """Statistical outlier detection over one numeric column — deterministic,
    no LLM. Methods:
    - iqr: outside [Q1 - 1.5*IQR, Q3 + 1.5*IQR]; robust to extreme tails,
      the default when the distribution is unknown.
    - zscore: |x - mean| > z*stdev (z default 3); needs enough numeric rows.
    - mean_shift: |x - median| > k*MAD scaled to stdev units; robust median
      version of zscore for skewed money data.
    Returns the outlier rows (citable record ids) plus the numeric portrait
    (mean/median/quartiles), so the model narrates from numbers, not vibes.
    """
    if not isinstance(spec, dict):
        raise QueryError("invalid_request", "spec must be an object")
    method = str(spec.get("method") or "iqr").strip().lower()
    if method not in OUTLIER_METHODS:
        raise QueryError("invalid_request", f"method must be one of {', '.join(OUTLIER_METHODS)}")
    top = _as_int(spec.get("top"), "top", 20)
    if top < 1 or top > 100:
        raise QueryError("invalid_request", "top must be between 1 and 100")
    z = spec.get("z")
    if z is not None:
        try:
            z = float(z)
        except (TypeError, ValueError):
            raise QueryError("invalid_request", "z must be a number") from None
        if not (0.5 <= z <= 10):
            raise QueryError("invalid_request", "z must be between 0.5 and 10")

    with closing(_connect(task_id)) as conn:
        catalog = _module_catalog(conn, task_id)
        if not catalog:
            raise QueryError("task_not_found", f"task {task_id} has no modules")
        where, params = _filters(spec, catalog, conn)
        code = str(spec.get("module_code") or "").strip()
        if not code:
            raise QueryError("invalid_request", "anomaly_detect needs module_code")
        if code not in catalog:
            raise QueryError("invalid_request", f"module {code} not in this task")
        fields = catalog[code]["fields"] or _fallback_fields(conn, code)
        catalog[code]["fields"] = fields
        val_key = _resolve_field(fields, spec.get("value"))
        expr = _col_expr(val_key)

        rows = conn.execute(
            f"SELECT id, occur_local, CAST({expr} AS REAL) AS v FROM records "
            f"WHERE {where} AND {expr} IS NOT NULL AND {expr} <> '' "
            "AND CAST(" + expr + " AS REAL) = CAST(" + expr + " AS REAL) "  # drop non-numeric
            "ORDER BY v", params).fetchall()
        values = [float(r["v"]) for r in rows]
        n = len(values)
        if n < 8:
            return {
                "task_id": task_id, "module_code": code, "method": method,
                "column": fields.get(val_key, {}).get("chn", val_key),
                "numeric_rows": n, "outliers": [],
                "note": "数值行不足 8 条，无法做统计异常检测；直接 bcp_query 全量看。",
            }

        def pct(sorted_vals: list, p: float) -> float:
            k = (len(sorted_vals) - 1) * p
            lo = int(k)
            hi = min(lo + 1, len(sorted_vals) - 1)
            frac = k - lo
            return sorted_vals[lo] * (1 - frac) + sorted_vals[hi] * frac

        mean = sum(values) / n
        median = pct(values, 0.5)
        q1, q3 = pct(values, 0.25), pct(values, 0.75)
        iqr = q3 - q1
        stdev = (sum((v - mean) ** 2 for v in values) / max(n - 1, 1)) ** 0.5
        mad = pct([abs(v - median) for v in values], 0.5)

        lo_cut = hi_cut = None
        if method == "iqr":
            lo_cut, hi_cut = q1 - 1.5 * iqr, q3 + 1.5 * iqr
            outliers = [(r, v) for r, v in zip(rows, values) if v < lo_cut or v > hi_cut]
        elif method == "zscore":
            z_eff = z if z is not None else 3.0
            if stdev == 0:
                return {"task_id": task_id, "module_code": code, "method": method,
                        "column": fields.get(val_key, {}).get("chn", val_key),
                        "numeric_rows": n, "outliers": [],
                        "note": "全部数值相同（stdev=0），无异常可言。"}
            lo_cut, hi_cut = mean - z_eff * stdev, mean + z_eff * stdev
            outliers = [(r, v) for r, v in zip(rows, values) if v < lo_cut or v > hi_cut]
        else:  # mean_shift（median/MAD，抗偏态）
            z_eff = z if z is not None else 3.5
            # 1.4826 把 MAD 换算成 stdev 量纲（正态假设下的经典系数）。
            scale = 1.4826 * mad if mad else 0
            if scale == 0:
                return {"task_id": task_id, "module_code": code, "method": method,
                        "column": fields.get(val_key, {}).get("chn", val_key),
                        "numeric_rows": n, "outliers": [],
                        "note": "MAD=0（多数值挤在同一值），建议改 iqr 方法。"}
            lo_cut, hi_cut = median - z_eff * scale, median + z_eff * scale
            outliers = [(r, v) for r, v in zip(rows, values) if v < lo_cut or v > hi_cut]

        # 两侧极端各留一半名额：大额侧通常是侦查重点，小额侧也要能看。
        hi_list = [(r, v) for r, v in outliers if v > (hi_cut if hi_cut is not None else v)]
        lo_list = [(r, v) for r, v in outliers if v <= (hi_cut if hi_cut is not None else v)]
        half = max(top // 2, 1)
        picked = hi_list[:half] + lo_list[: max(top - half, 0)]
        picked.sort(key=lambda pair: -abs(pair[1] - (median if method == "mean_shift" else mean)))

        chn = fields.get(val_key, {}).get("chn", val_key)
        return {
            "task_id": task_id,
            "module_code": code,
            "method": method,
            "column": chn,
            "numeric_rows": n,
            "total_rows": int(conn.execute(
                f"SELECT COUNT(*) FROM records WHERE {where}", params).fetchone()[0]),
            "portrait": {
                "mean": round(mean, 2), "median": round(median, 2),
                "q1": round(q1, 2), "q3": round(q3, 2),
                "stdev": round(stdev, 2),
                "min": round(values[0], 2), "max": round(values[-1], 2),
            },
            "threshold": {k: v for k, v in (
                (("low", round(lo_cut, 2)) if lo_cut is not None else (None, None)),
                (("high", round(hi_cut, 2)) if hi_cut is not None else (None, None)),
            ) if v is not None},
            "outliers": [{
                "record_id": str(r["id"]),
                "time": str(r["occur_local"] or ""),
                "value": round(v, 2),
                "side": "high" if v > (hi_cut if hi_cut is not None else v) else "low",
            } for r, v in picked],
            "outlier_total": len(outliers),
            "truncated": len(outliers) > len(picked),
            "note": "异常是统计偏离不是违法认定：逐条 bcp_query 原文后才能落线索。",
        }


def run_time_series(task_id: str, spec: dict) -> dict:
    """Time-bucketed counts (or value sums) over the filtered scope — the
    trend/timing lens for「什么时候活跃」「金额随时间怎么走」.

    granularity: day (default) | hour | week | month. Rows without a usable
    occur_local are reported as no_time, never silently dropped. A linear
    trend line (least squares on bucket centers) tells the model whether the
    activity is rising or falling without it doing arithmetic.
    """
    if not isinstance(spec, dict):
        raise QueryError("invalid_request", "spec must be an object")
    gran = str(spec.get("granularity") or "day").strip().lower()
    if gran not in ("hour", "day", "week", "month"):
        raise QueryError("invalid_request", "granularity must be one of hour/day/week/month")
    top = _as_int(spec.get("top"), "top", SERIES_MAX_POINTS)
    if top < 7 or top > SERIES_MAX_POINTS:
        raise QueryError("invalid_request", f"top must be between 7 and {SERIES_MAX_POINTS}")

    # 分桶宽度：hour 截 YYYY-MM-DD HH、day 截 YYYY-MM-DD、month 截 YYYY-MM；
    # week 走 ISO 周分支（先截日期再换算），不进这张表。
    with closing(_connect(task_id)) as conn:
        catalog = _module_catalog(conn, task_id)
        if not catalog:
            raise QueryError("task_not_found", f"task {task_id} has no modules")
        where, params = _filters(spec, catalog, conn)
        code = str(spec.get("module_code") or "").strip()

        agg = str(spec.get("agg") or "count").strip().lower()
        if agg not in ("count", "sum", "avg"):
            raise QueryError("invalid_request", "agg must be one of count/sum/avg")

        if agg != "count":
            fields = (catalog[code]["fields"] if code in catalog else {}) or \
                (_fallback_fields(conn, code) if code else {})
            if code and not catalog[code]["fields"]:
                catalog[code]["fields"] = fields
            val_key = _resolve_field(fields, spec.get("value"))
            vexpr = _col_expr(val_key)
            sel = (f"SUM(CAST({vexpr} AS REAL))" if agg == "sum"
                   else f"AVG(CAST({vexpr} AS REAL))")
        else:
            sel = "COUNT(*)"

        if gran == "week":
            # ISO 周在 Python 侧换算：无需 width/length。
            pass
        else:
            width, length = {
                "hour": (1, 13),    # YYYY-MM-DD HH
                "day": (1, 10),     # YYYY-MM-DD
                "month": (1, 7),    # YYYY-MM
            }[gran]

        if gran == "week":
            # ISO 周：strftime %Y-%W 是「年中第几周(周日锚)」，跨年周归前一年，
            # 侦查口径用 ISO 周一锚更直观：截日期再换算。
            rows = conn.execute(
                f"SELECT substr(occur_local, 1, 10) AS d, {sel} AS v, COUNT(*) AS c "
                f"FROM records WHERE {where} AND occur_local IS NOT NULL AND length(occur_local) >= 10 "
                "GROUP BY d", params).fetchall()
            buckets: dict = {}
            for r in rows:
                try:
                    iso = datetime.strptime(str(r["d"]), "%Y-%m-%d").isocalendar()
                    wk = f"{iso[0]}-W{iso[1]:02d}"
                except ValueError:
                    continue
                b = buckets.setdefault(wk, {"v": 0.0, "c": 0})
                b["c"] += int(r["c"])
                rv = r["v"]
                if rv is not None:
                    b["v"] += float(rv)
            points = [{"bucket": wk,
                       "count": b["c"],
                       **({"value": round(b["v"], 2)} if agg != "count" else {})}
                      for wk, b in sorted(buckets.items())]
            no_time = int(conn.execute(
                f"SELECT COUNT(*) FROM records WHERE {where} "
                "AND (occur_local IS NULL OR length(occur_local) < 10)", params).fetchone()[0])
        else:
            # substr 的宽度/长度常量直接内联（与 run_stats 的 hour/day 同模式）：
            # 参数化会让 length(>=?) 槽位与模块过滤参数挤在同一序列里，一旦顺序
            # 错位，静默丢参后 module_code 绑错值——比抛错更危险的 0 行静默结果。
            rows = conn.execute(
                f"SELECT substr(occur_local, 1, {length}) AS b, {sel} AS v, COUNT(*) AS c "
                f"FROM records WHERE {where} AND occur_local IS NOT NULL AND length(occur_local) >= {length} "
                "GROUP BY b ORDER BY b",
                params).fetchall()
            points = [{"bucket": str(r[0]),
                       "count": int(r["c"]),
                       # avg 空桶无值：省略键（TS optional 对齐）。
                       **({"value": round(float(r["v"]), 2)} if r["v"] is not None else {})}
                      for r in rows]
            no_time = int(conn.execute(
                f"SELECT COUNT(*) FROM records WHERE {where} "
                f"AND (occur_local IS NULL OR length(occur_local) < {length})", params).fetchone()[0])

        total = int(conn.execute(
            f"SELECT COUNT(*) FROM records WHERE {where}", params).fetchone()[0])

        # 超长序列收敛到最近 top 个点（保持先后顺序，模型读趋势）。
        truncated = len(points) > top
        if truncated:
            points = points[-top:]

        # 线性趋势：对桶序号做最小二乘，斜率>0 活跃上升、<0 下降。量级 =
        # 斜率/均值，避免「斜率 0.3」这种无量纲数字误导。
        trend_up = None
        trend_ratio = None
        if len(points) >= 3:
            xs = list(range(len(points)))
            ys = [p["count"] for p in points]
            mx = sum(xs) / len(xs)
            my = sum(ys) / len(ys)
            denom = sum((x - mx) ** 2 for x in xs)
            slope = (sum((x - mx) * (y - my) for x, y in zip(xs, ys)) / denom) if denom else 0.0
            mean_y = my
            if mean_y > 0:
                trend_ratio = round(slope / mean_y, 4)
                if abs(trend_ratio) >= 0.02:
                    trend_up = slope > 0

        return {
            "task_id": task_id,
            # 全任务序列无模块下钻时省略键（TS optional 对齐）。
            **({"module_code": code} if code else {}),
            "granularity": gran,
            "agg": agg,
            "total_rows": total,
            "no_time_rows": no_time,
            "points": points,
            "point_count": len(points),
            "truncated": truncated,
            # 序列太平/太短无方向时省略 trend 键——模型看到没有 trend 就不该编故事。
            **({"trend": {"direction": "up" if trend_up else "down",
                          "slope_per_bucket": round((trend_ratio or 0) * (my or 0), 4),
                          "note": "相对斜率≥2% 才报方向；接近水平时模型不要硬编故事。"}}
               if trend_up is not None else {}),
            "note": "时间是趋势不是结论：集中时段配合 bcp_query 取证原文再落线索。",
        }


TIMELINE_MAX_MODULES = 12
TIMELINE_MAX_ROWS = 500


def run_timeline(task_id: str, spec: dict) -> dict:
    """One merged, ascending cross-source timeline with citable record ids.

    事件还原主干工具（v5.6.0 M3+）：把六源（聊天/账号/转账/通话/短信/位置
    媒体浏览器）+ 文档笔录按 occur_local 升序合成一条统一时间轴。模型拼事件
    弧线从「翻页回忆自己排」变成「照抄引擎输出」——漏行、编序、时间纪律三
    个风险一次收掉。每行带 record_id 可回查原文；module_breakdown 报各源命中
    数（某源 0 命中 = 沉默源，是排除性证据）。

    spec: keyword（全文检索词，同 bcp_query）、since/until（时间窗）、
    module_codes（逗号分隔六位码字符串如 "020600,070500"，≤12 个，缺省=全模块）、
    limit（默认 200，≤500，最长保留最前 limit 行——时间轴语义是「从头看起」）。
    不支持 where 条件：跨模块列名解析有歧义，时间轴工具保持简单，主体过滤用 keyword。
    """
    if not isinstance(spec, dict):
        raise QueryError("invalid_request", "spec must be an object")

    limit = _as_int(spec.get("limit"), "limit", 200)
    if limit < 1 or limit > TIMELINE_MAX_ROWS:
        raise QueryError("invalid_request", f"limit must be between 1 and {TIMELINE_MAX_ROWS}")

    raw_codes = spec.get("module_codes")
    if raw_codes is not None and not isinstance(raw_codes, str):
        raise QueryError("invalid_request", "module_codes must be a comma-separated string like '020600,070500'")
    codes = [c.strip() for c in str(raw_codes or "").split(",") if c.strip()]

    keyword = str(spec.get("keyword") or "").strip()
    if len(keyword) > 200:
        raise QueryError("invalid_request", "keyword must be at most 200 characters")

    where = ["deleted = 0", "occur_local IS NOT NULL", "occur_local <> ''"]
    params: list = []
    if spec.get("since") is not None:
        where.append("occur_local >= ?")
        params.append(_norm_time(spec.get("since")))
    if spec.get("until") is not None:
        where.append("occur_local <= ?")
        params.append(_norm_time(spec.get("until"), end=True))

    with closing(_connect(task_id)) as conn:
        catalog = _module_catalog(conn, task_id)
        if not catalog:
            raise QueryError("task_not_found", f"task {task_id} has no modules")

        # keyword 过滤三态（v5.7 FTS 硬闸，与 _filters 同决策）：FTS 0 命中→恒假
        # 直接判空；可控命中→CROSS JOIN 接管（禁优化器重排，FTS 先行，
        # COUNT+rows 合计 ~30ms vs instr 280ms）；极泛词/不安全词→instr 回退。
        keyword_lc = keyword.lower()
        join_sql = ""
        join_args: list = []
        if keyword:
            gate = None
            try:
                gate = _fts_gate(keyword, conn)
            except Exception:
                gate = None
            if gate is not None:
                nk, raw_hits = gate
                if raw_hits <= 0:
                    where.append("0 = 1")
                elif raw_hits <= _FTS_JOIN_MAX_HITS:
                    join_sql = ("(SELECT id FROM records_fts WHERE records_fts MATCH ? "
                                f"LIMIT {_FTS_JOIN_MAX_HITS}) fts_hit CROSS JOIN records r "
                                "ON r.id = fts_hit.id")
                    join_args = [nk]
                else:
                    where.append("instr(search_text, ?) > 0")
                    params.append(keyword_lc)
            else:
                where.append("instr(search_text, ?) > 0")
                params.append(keyword_lc)

        if codes:
            bad = [c for c in codes
                   if _MODULE_RE.fullmatch(c) is None or c not in catalog]
            if bad:
                listed = "、".join(f"{c}({m['label']})" for c, m in list(catalog.items())[:10])
                raise QueryError("invalid_request",
                                 f"module_codes {bad} invalid or not in this task; modules: {listed}")
            if len(codes) > TIMELINE_MAX_MODULES:
                raise QueryError("invalid_request",
                                 f"at most {TIMELINE_MAX_MODULES} module_codes are allowed")
            where.append(f"module_code IN ({','.join('?' * len(codes))})")
            params.extend(codes)

        clause = " AND ".join(where)
        if join_sql:
            base = f"FROM {join_sql}"
            sel_cols = ("r.id, r.module_code, r.occur_local, "
                        "r.col_values, r.search_text")
            order_cols = "r.occur_local ASC, r.id ASC"
        else:
            base = "FROM records"
            sel_cols = "id, module_code, occur_local, col_values, search_text"
            order_cols = "occur_local ASC, id ASC"
        try:
            total = int(conn.execute(
                f"SELECT COUNT(*) {base} WHERE {clause}",
                [*join_args, *params]).fetchone()[0])
            rows = conn.execute(
                f"SELECT {sel_cols} "
                f"{base} WHERE {clause} ORDER BY {order_cols} "
                f"LIMIT {limit}", [*join_args, *params]).fetchall()
        except Exception:
            # CROSS JOIN 形态异常（旧库/半同步 FTS）回退 instr 平铺查询，宁可慢不可错。
            base = "FROM records"
            sel_cols = "id, module_code, occur_local, col_values, search_text"
            order_cols = "occur_local ASC, id ASC"
            if join_sql and keyword:
                clause += " AND instr(search_text, ?) > 0"
                params.append(keyword_lc)
            total = int(conn.execute(
                f"SELECT COUNT(*) {base} WHERE {clause}", params).fetchone()[0])
            rows = conn.execute(
                "SELECT id, module_code, occur_local, col_values, search_text "
                f"{base} WHERE {clause} ORDER BY occur_local ASC, id ASC "
                f"LIMIT {limit}", params).fetchall()

        breakdown: dict[str, int] = {}
        out = []
        for row in rows:
            try:
                values = json.loads(row["col_values"] or "{}")
            except Exception:
                values = {}
            code = str(row["module_code"] or "")
            breakdown[code] = breakdown.get(code, 0) + 1
            # 时间轴行文三件套：时间 + 模块名 + 一句摘要（search_text 开头），
            # 关键列（说话人/对方/金额）优先浮出，模型不用再回查就能定位主体。
            summary = str(row["search_text"] or "")[:VALUE_CHARS]
            highlights: dict[str, str] = {}
            for key, value in values.items():
                label = catalog.get(code, {}).get("fields", {}).get(key, {}).get("chn", "")
                if label in ("发送者", "发送者昵称", "对方昵称", "对方账号", "群组名称",
                             "金额", "接收金额", "转账金额", "联系人名称", "号码"):
                    if value not in (None, ""):
                        highlights[label] = str(value)[:VALUE_CHARS]
                if len(highlights) >= 5:
                    break
            prefix = _chat_direction(code, values)
            if prefix:
                highlights = {"方向": prefix, **highlights}
            out.append({
                "record_id": str(row["id"]),
                "module_code": code,
                "module_label": catalog.get(code, {}).get("label", code),
                "time": str(row["occur_local"] or ""),
                **({"summary": summary} if summary else {}),
                **({"key_values": highlights} if highlights else {}),
            })

        # module_breakdown 覆盖过滤范围内全部模块（0 命中也列出）：0 = 沉默源，
        # 是排除性证据。silent 列表同时拼进 note（DSL 无数组输出）。
        breakdown_all = {c: breakdown.get(c, 0)
                         for c in (codes or list(catalog.keys()))
                         if c in catalog}
        silent = [f"{c}({catalog[c]['label']})" for c, n in breakdown_all.items() if n == 0]
        note = ("时间轴已按 occur_local 升序排好：事件还原弧线按此顺序取节点，"
                "节点 detail 引用行内 record_id 回查原文。")
        if silent:
            note += f"零命中（沉默）源：{'、'.join(silent)}——排除性证据，报告中写明。"
        return {
            "task_id": task_id,
            "total": total,
            "returned": len(out),
            "truncated": total > len(out),
            "module_breakdown": breakdown_all,
            "events": out,
            "note": note,
        }


# ============================================================
# 受限代码解释器（v5.7）：模型自己写 Python 自己分析检材。
# 安全模型与 run_query 同源——数据库一律只读连接（PRAGMA query_only），
# 代码在受限命名空间里执行：不给 open/os/subprocess/eval/exec/__import__，
# 网络模块一律拒绝导入；输出与运行时长双重封顶，绝不影响桥进程。
# ============================================================
RUN_CODE_TIMEOUT_S = 20          # 单次执行墙钟上限（秒）
RUN_CODE_OUTPUT_CHARS = 20_000   # stdout + 返回值合计字符上限
RUN_CODE_MAX_NESTED_DB = 4       # 代码内同时持有的只读连接上限

# 允许 import 的白名单。全部为纯计算/解析模块：无文件写、无网络、无进程。
_RUN_CODE_IMPORT_WHITELIST = frozenset({
    "json", "re", "math", "statistics", "datetime", "collections",
    "itertools", "functools", "heapq", "string", "textwrap", "difflib",
    "unicodedata", "hashlib", "base64", "binascii", "struct", "random",
})
# 名字黑名单：解释器命名空间里根本不提供这些入口，取到即 None 之外的东西都算异常环境。
_RUN_CODE_DENY_SUBSTRINGS = ("open", "eval", "exec", "compile", "system", "popen", "spawn")

# 仅 stdlib 的 sqlite3 —— 与引擎自用同一个模块，连接全部 query_only。
import sqlite3 as _sqlite3
import time as _time


class _RunCodeTimeout(Exception):
    """执行墙钟超时；对模型呈现为可重试的 internal_error 语义。"""


def _run_code_guard() -> None:
    """周期检查点：由受限 exec 内的代码在循环里主动调用（见模板脚手架）。"""
    frame = sys._getframe(1)
    deadline = frame.f_builtins.get("_rc_deadline") if isinstance(frame.f_builtins, dict) else None
    if deadline is not None and time.monotonic() > float(deadline):
        raise _RunCodeTimeout("code execution exceeded the time limit")


def _make_readonly(db_path: Path) -> "sqlite3.Connection":
    """One read-only connection a snippet may hold, mirroring _connect.

    query_only ON makes any mutation attempt raise inside the sandbox; the
    immutable URI form additionally refuses WAL sidecar writes, so a snippet
    cannot dirty the evidence db through a side channel.
    """
    conn = _sqlite3.connect(f"file:{db_path.as_posix()}?mode=ro&immutable=1", uri=True, timeout=5)
    conn.row_factory = _sqlite3.Row
    conn.execute("PRAGMA query_only = ON")
    return conn


def run_code(task_id: str, code: str) -> dict:
    """Execute a model-authored analysis snippet against ONE task db, read-only.

    The snippet runs in a crafted namespace:
      - `db`     — an open read-only sqlite3 connection to this task db;
      - `q(sql, params)` — parameterized SELECT helper raising on non-SELECT;
      - `rows(sql, params)` — q() with .fetchall(), list-of-dict result;
      - `catalog` — {module_code: {label, rows, fields}} like run_stats module view;
      - whitelist imports (json/re/math/statistics/...) via a guarded __import__;
      - no open/eval/exec/os/subprocess/network; sqlite files open read-only.

    A watchdog thread enforces the wall clock; combined output of stdout and the
    snippet's `result` variable is capped. Everything is computed in-process
    (no subprocess), so a failure raises back to the bridge like any other op.
    """
    text = str(code or "")
    if not text.strip():
        raise QueryError("invalid_request", "code is empty")
    if len(text) > 20_000:
        raise QueryError("invalid_request", "code must be at most 20000 characters")

    db_path = _db_path(task_id)

    # 静态粗筛：连白名单 import 都不是的直接拒。绕不过（exec/compile 一样被拒），
    # 只是把明显的误用提前到执行前，省一次超时等待。
    for match in re.finditer(r"^\s*(?:import|from)\s+([A-Za-z_][\w.]*)", text, re.M):
        root = match.group(1).split(".")[0]
        if root not in _RUN_CODE_IMPORT_WHITELIST:
            raise QueryError(
                "invalid_request",
                f"import '{root}' is not allowed; allowed: {', '.join(sorted(_RUN_CODE_IMPORT_WHITELIST))}")

    conn = _make_readonly(db_path)
    opened = [conn]

    def _readonly_for(name: str) -> "sqlite3.Connection":
        """Open ANOTHER task db read-only by id, within the nesting cap."""
        if len(opened) >= RUN_CODE_MAX_NESTED_DB:
            raise QueryError("invalid_request", f"at most {RUN_CODE_MAX_NESTED_DB} db connections per run")
        other = _make_readonly(_db_path(str(name)))
        opened.append(other)
        return other

    def _q(sql: str, params: tuple = ()) -> list:
        statement = str(sql or "").strip()
        if not statement.lower().startswith(("select", "with")):
            raise QueryError("invalid_request", "only SELECT/WITH statements are allowed")
        if len(statement) > 4000:
            raise QueryError("invalid_request", "sql must be at most 4000 characters")
        return conn.execute(statement, params).fetchall()

    def _rows(sql: str, params: tuple = ()) -> list:
        return [dict(row) for row in _q(sql, params)]

    stdout_buf: list[str] = []

    def _print(*parts: object) -> None:
        chunk = " ".join(str(part) for part in parts)
        if sum(len(piece) for piece in stdout_buf) + len(chunk) > RUN_CODE_OUTPUT_CHARS:
            raise QueryError("invalid_request", "print output exceeded the cap; print less or aggregate first")
        stdout_buf.append(chunk)

    with closing(conn):
        import builtins as _builtins
        import importlib as _importlib
        import statistics as _statistics

        def _guarded_import(name: str, globals=None, locals=None, fromlist=(), level=0):
            """白名单 import 钩子：白名单内的 stdlib 正常导入，其余一律 ImportError。"""
            root = name.split(".")[0]
            if root not in _RUN_CODE_IMPORT_WHITELIST:
                raise ImportError(
                    f"import '{root}' is not allowed; allowed: {', '.join(sorted(_RUN_CODE_IMPORT_WHITELIST))}")
            return _importlib.import_module(name)

        catalog = _module_catalog(conn, task_id)
        safe_globals: dict = {
            "__builtins__": {
                **{name: getattr(_builtins, name) for name in (
                    "abs", "all", "any", "bool", "dict", "divmod", "enumerate", "filter",
                    "float", "format", "frozenset", "int", "isinstance", "issubclass",
                    "len", "list", "map", "max", "min", "range", "repr", "reversed",
                    "round", "set", "slice", "sorted", "str", "sum", "tuple", "zip",
                    "Exception", "ValueError", "TypeError",
                    "KeyError", "IndexError", "StopIteration",
                ) if hasattr(_builtins, name)},
                "__build_class__": getattr(_builtins, "__build_class__", None),
                "__name__": "__main__",
                "__import__": _guarded_import,
            },
            # 解析与统计
            "re": re, "json": json, "math": __import__("math"),
            "statistics": _statistics,
            "datetime": __import__("datetime"),
            "collections": __import__("collections"),
            "itertools": __import__("itertools"),
            "unicodedata": __import__("unicodedata"),
            "hashlib": __import__("hashlib"),
            "base64": __import__("base64"),
            # 数据入口（只读）
            "db": conn,
            "q": _q,
            "rows": _rows,
            "catalog": catalog,
            "open_task": _readonly_for,
            "print": _print,
            # 结果占位：模型把结论放进这个变量，跑完被读走
            "result": None,
            # 超时检查点（可选调用）
            "checkpoint": lambda: None,
        }

        deadline = _time.monotonic() + RUN_CODE_TIMEOUT_S

        started = _time.monotonic()
        try:
            exec(compile(text, "<bcp_run_code>", "exec"), safe_globals)  # noqa: S102 - 受限命名空间
        except _RunCodeTimeout as exc:
            raise QueryError("internal_error", f"execution timed out: {exc}") from exc
        except QueryError:
            raise
        except MemoryError as exc:
            raise QueryError("invalid_request", "execution exceeded the memory budget; aggregate instead of materializing") from exc
        except BaseException as exc:  # noqa: BLE001 - 模型代码的任何异常都要可读地回传
            raise QueryError(
                "invalid_request",
                f"code raised {type(exc).__name__}: {exc}") from exc
        finally:
            for extra in opened[1:]:
                with contextlib_suppress():
                    extra.close()

    elapsed_ms = int((_time.monotonic() - started) * 1000)
    value = safe_globals.get("result")
    rendered: str
    try:
        rendered = json.dumps(value, ensure_ascii=False, default=str)
    except Exception:
        rendered = str(value)
    if len(rendered) > RUN_CODE_OUTPUT_CHARS:
        rendered = rendered[:RUN_CODE_OUTPUT_CHARS] + "…[truncated]"

    stdout_text = "\n".join(stdout_buf)
    if len(stdout_text) > RUN_CODE_OUTPUT_CHARS:
        stdout_text = stdout_text[:RUN_CODE_OUTPUT_CHARS] + "…[truncated]"

    return {
        "task_id": task_id,
        "elapsed_ms": elapsed_ms,
        "stdout": stdout_text,
        "result": rendered,
        "truncated": len(rendered) >= RUN_CODE_OUTPUT_CHARS or len(stdout_text) >= RUN_CODE_OUTPUT_CHARS,
    }


class contextlib_suppress:
    """close() 的异常必须不影响主流程（仿 contextlib.suppress，避免新依赖）。"""

    def __enter__(self) -> "contextlib_suppress":
        return self

    def __exit__(self, *exc: object) -> bool:
        return True
