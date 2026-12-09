"""
全量数据解析器 - 解析所有行并计算完整统计
用于大模型分析的数据准备
"""
import os
import re
import csv
import logging
from collections import Counter, defaultdict
from typing import Optional, Any

from engine.bcp_parser import BCPParser
from engine.gab_dict import parse_time_value, load_enum_codes
from config import BATCH_SIZE

logger = logging.getLogger(__name__)

MAX_UNIQUE_TEXT_VALUES = 2000     # 每列最多收集的唯一文本值
MAX_SAMPLE_ROWS = 200             # 保留的样本行数
MAX_COLUMNS_FOR_LLM = 60          # LLM 分析的最大列数
MAX_TOP_TEXT_VALUES = 500         # 普通文本列(枚举值)保留的 top 值数
MAX_TOP_LONG_TEXT_VALUES = 3000   # 长文本列(聊天内容等)保留的原文条数

# 模块码解析统一使用 engine.storage.resolve_module_code（含 config.MODULE_CODE_MAP 兼容与显式告警）


class FullDatasetStats:
    """全量数据统计"""
    def __init__(self):
        self.file_name: str = ""
        self.file_size_mb: float = 0.0
        self.total_rows: int = 0
        self.total_columns: int = 0
        self.headers: list[str] = []
        self.columns: list[dict] = []          # 每列完整统计
        self.sample_rows: list[list[str]] = []  # 代表性样本行
        self.overall_stats: dict = {}           # 全局统计
        self.text_column_unique_values: dict = {}  # {col_name: {value: count}}
        self.full_rows: list[list[str]] = []   # 全量明细行（所有模块保留，供入库与证据输出）
        self.dataset_code: str = ""            # GAB 数据集代码（如 WA_MFORENSICS_020100，来自 A010004）
        self.gab_fields: list = []             # GAB 010015 字段 schema（key/eng/chn/col_name，顺序即列序）
        self.declared_rows: int = 0            # GAB I010034 声明的记录行数（0=未声明）
        self.row_count_mismatch: bool = False  # 声明记录数与实际解析不一致（厂商声明缺陷留痕）
        self.declared_cols_mismatch: bool = False  # 声明/首行列数 < 实际列数（多出列 column_N，留痕）


def parse_bcp_full(file_path: str, format_hint: str = None,
                   delimiter: str = None, encoding: str = None,
                   has_header: bool = None, gab_entry: dict = None) -> FullDatasetStats:
    """
    全量解析 BCP 文件

    gab_entry: GAB_ZIP_INDEX.xml 中该文件的声明（见 engine.gab_index.parse_gab_zip_index）。
    提供时以其为权威：编码/分隔符/起始行取声明值、强制无表头、列名取 010015 字段 key，
    完全跳过猜测式检测；为 None 时回退原有猜测逻辑（向后兼容）。

    Returns:
        FullDatasetStats with complete column statistics
    """
    stats = FullDatasetStats()
    stats.file_name = os.path.basename(file_path)
    stats.file_size_mb = round(os.path.getsize(file_path) / (1024 * 1024), 2)

    # GAB 标准化声明优先于用户 format_opts 与自动检测
    gab_fields = (gab_entry or {}).get("fields") or []
    declared_headers = None
    start_row = 1
    if gab_entry:
        if gab_entry.get("delimiter"):
            delimiter = gab_entry["delimiter"]
        if gab_entry.get("encoding"):
            encoding = gab_entry["encoding"]
        try:
            start_row = max(1, int(gab_entry.get("start_row") or 1))
        except (TypeError, ValueError):
            start_row = 1
        stats.dataset_code = (gab_entry.get("dataset_code") or "").strip()
        stats.gab_fields = gab_fields
        try:
            stats.declared_rows = int(gab_entry.get("declared_rows") or 0)
        except (TypeError, ValueError):
            stats.declared_rows = 0
        if gab_fields:
            declared_headers = [
                f.get("col_name") or f.get("key") or f"column_{i}"
                for i, f in enumerate(gab_fields)
            ]

    # 先用 BCPParser 检测格式（透传 GAB schema 给原生二进制路径，驱动按列序精确解析）
    parser = BCPParser(
        file_path,
        delimiter=delimiter,
        encoding=encoding,
        has_header=has_header,
        gab_fields=gab_fields,
    )
    fmt = parser.detect_format()

    # 如果是二进制原生格式，先提取为文本
    if fmt["format"] in ("native_binary", "unicode_binary") or format_hint in ("native_binary", "unicode_binary"):
        logger.info(
            f"检测到二进制 BCP 格式，进行"
            f"{'schema 驱动' if gab_fields else '启发式'}解析..."
        )
        result = parser.parse()
        # GAB 声明列名优先（schema 驱动路径已用 col_name；无 schema 沿用解析结果）
        native_headers = declared_headers if declared_headers else None
        _fill_from_parse_result(stats, result, headers=native_headers)
        # 全量明细行必须落库：原生路径此前未赋值 full_rows，导致整模块数据被入库层丢弃。
        # 注意区分两条路径：schema 驱动/新版解析返回 rows_data（全量行，可安全落库）；
        # 无 schema 的启发式二进制回退只返回 sample_data（前 N 行采样），此时绝不能把
        # 采样行冒充全量落库——否则行数、值分布、检索全部失真（静默错误）。回退路径
        # 保持 full_rows 为空，Agent 走列统计+样本行的内存分析通道，并显式告警留痕。
        rows_data = result.get("rows_data")
        if rows_data is not None:
            stats.full_rows = rows_data
            stats.total_rows = len(stats.full_rows)
        else:
            sampled = len(result.get("sample_data") or [])
            stats.full_rows = []
            logger.warning(
                f"{stats.file_name}: 二进制启发式解析无全量行（仅 {sampled} 行采样），"
                f"不入库全量明细，证据回链/工具查库对本模块不可用")
            stats.row_count_mismatch = True  # 复用告警留痕：报告提示本模块数据受限
        return stats

    # 确定编码和分隔符
    read_encoding = encoding or fmt.get("encoding", "utf-8")
    if read_encoding == "utf-8-sig":
        read_encoding = "utf-8"
    read_delimiter = delimiter or fmt.get("delimiter", "\t")

    stats.delimiter = read_delimiter

    # 读取所有行，计算完整统计。
    # 单字符分隔符走 csv 语义流式读取：引号字段内的换行/分隔符不再拆行
    # （聊天记录等长文本含换行，会导致物理行数 ≠ GAB 声明的记录数）
    try:
        parsed_rows = []
        with open(file_path, "r", encoding=read_encoding, errors="replace", newline="") as f:
            if start_row > 1:
                # GAB I010038 声明的数据起始行之前的非数据行直接跳过
                for _ in range(start_row - 1):
                    f.readline()
            if len(read_delimiter) == 1:
                for row in csv.reader(f, delimiter=read_delimiter, quotechar='"'):
                    if row and any(c.strip() for c in row):
                        parsed_rows.append([c.strip() for c in row])
            else:
                # 多字符分隔符无法用 csv，退回按行切分
                for line in f:
                    row = _parse_line(line.rstrip("\r\n"), read_delimiter)
                    if row and any(c.strip() for c in row):
                        parsed_rows.append(row)
    except Exception as e:
        logger.error(f"读取文件失败: {e}")
        # 回退到 parser 的采样模式
        result = parser.parse()
        _fill_from_parse_result(stats, result)
        return stats

    if not parsed_rows:
        return stats

    # 检测表头：GAB 标准下 BCP 无表头，列名取 010015 字段 key，绝不猜
    if gab_entry:
        max_cols = max(len(r) for r in parsed_rows)
        stats.headers = list(declared_headers or [])
        if len(stats.headers) < max_cols:
            # 声明列数 < 实际列数：多出列只能命名 column_N，无中文名/字段 key，
            # 语义识别（时间列/正文列）会失效，必须显式告警留痕，不能静默吞掉。
            stats.declared_cols_mismatch = True
            logger.warning(
                f"{stats.file_name}: GAB 声明字段数 {len(stats.headers)} < 实际列数 {max_cols}，"
                f"多出的 {max_cols - len(stats.headers)} 列以 column_N 命名（无中文名/字段 key，语义识别受限）"
            )
        while len(stats.headers) < max_cols:
            stats.headers.append(f"column_{len(stats.headers)}")
        data_rows = parsed_rows
    else:
        detect_has_header = has_header
        if detect_has_header is None:
            detect_has_header = _detect_header_full(parsed_rows[0], parsed_rows[1:])

        if detect_has_header:
            stats.headers = parsed_rows[0]
            data_rows = parsed_rows[1:]
        else:
            max_cols = max(len(r) for r in parsed_rows)
            stats.headers = [f"column_{i}" for i in range(max_cols)]
            data_rows = parsed_rows

    stats.total_rows = len(data_rows)

    # 取证留痕：GAB I010034 声明记录数与实际不符（实测厂商包存在该缺陷），以实际解析为准
    if gab_entry and stats.declared_rows and stats.total_rows != stats.declared_rows:
        stats.row_count_mismatch = True
        logger.warning(
            f"{stats.file_name}: GAB 声明记录行数 {stats.declared_rows} 与实际解析 {stats.total_rows} 不符，"
            f"以实际数据为准"
        )

    if not data_rows:
        return stats

    # 对齐列数
    max_cols = max(len(r) for r in data_rows)
    for row in data_rows:
        while len(row) < max_cols:
            row.append("")

    # 补齐表头
    if len(stats.headers) < max_cols:
        # 非 GAB 猜测路径：首行列数少于实际列数，多出列同样以 column_N 命名并告警留痕
        stats.declared_cols_mismatch = True
        logger.warning(
            f"{stats.file_name}: 表头列数 {len(stats.headers)} < 实际列数 {max_cols}，"
            f"多出列以 column_N 命名（无语义名，识别受限）"
        )
    while len(stats.headers) < max_cols:
        stats.headers.append(f"column_{len(stats.headers)}")

    stats.total_columns = max_cols

    # 全量保留所有模块的明细行（入库 + 证据输出），不再按证据/统计模块过滤
    stats.full_rows = data_rows

    # 计算每列完整统计（gab_fields 供 fmt 优先 dtype / gab_key 标注）
    stats.columns = _compute_full_column_stats(stats.headers, data_rows, gab_fields=gab_fields)

    # 注入 GAB 010015 字段语义（中英文名/备注），供 LLM 与报告使用标准字段含义
    if gab_fields:
        for ci, col in enumerate(stats.columns):
            if ci < len(gab_fields):
                fd = gab_fields[ci]
                col["chn"] = fd.get("chn") or ""
                col["eng"] = fd.get("eng") or ""
                if fd.get("rmk"):
                    col["rmk"] = fd["rmk"]

    # 收集文本列的唯一值
    stats.text_column_unique_values = _collect_text_column_values(stats.columns, data_rows)

    # 选择代表性样本
    stats.sample_rows = data_rows[:MAX_SAMPLE_ROWS]

    # 全局统计
    stats.overall_stats = {
        "total_cells": stats.total_rows * stats.total_columns,
        "total_non_null_cells": sum(c.get("non_null_count", 0) for c in stats.columns),
        "numeric_cols": len([c for c in stats.columns if c["dtype"] in ("integer", "float")]),
        "text_cols": len([c for c in stats.columns if c["dtype"] in ("varchar", "text")]),
        "date_cols": len([c for c in stats.columns if c["dtype"] == "datetime"]),
    }
    stats.overall_stats["null_cells"] = stats.overall_stats["total_cells"] - stats.overall_stats["total_non_null_cells"]
    stats.overall_stats["null_rate"] = round(
        stats.overall_stats["null_cells"] / max(stats.overall_stats["total_cells"], 1) * 100, 1
    )

    logger.info(f"全量解析完成: {stats.file_name}, "
                f"{stats.total_rows} 行 × {stats.total_columns} 列, "
                f"{stats.overall_stats['text_cols']} 文本列, "
                f"缺失率 {stats.overall_stats['null_rate']}%")

    return stats


def _parse_line(line: str, delimiter: str) -> list[str]:
    """解析一行 BCP 数据"""
    import csv
    try:
        reader = csv.reader([line], delimiter=delimiter, quotechar='"')
        for row in reader:
            return [c.strip() for c in row]
    except Exception:
        pass
    return [c.strip().strip('"').strip("'") for c in line.split(delimiter)]


def _detect_header_full(first_row: list[str], rest: list[list[str]]) -> bool:
    """检测第一行是否为表头"""
    if not rest or not first_row:
        return False

    first_all_text = all(not _is_numeric_v(c) for c in first_row)
    if rest:
        second_has_num = any(_is_numeric_v(c) for c in rest[0])
        if first_all_text and second_has_num:
            return True

    first_avg_len = sum(len(c) for c in first_row) / max(len(first_row), 1)
    if rest:
        second_avg_len = sum(len(c) for c in rest[0]) / max(len(rest[0]), 1)
        if first_avg_len < second_avg_len * 0.5:
            return True

    return False


def _is_numeric_v(s: str) -> bool:
    try:
        float(s.strip().replace(",", "").replace(" ", ""))
        return True
    except (ValueError, TypeError):
        return False


# 标识列强关键词（命中即认，不必看唯一性）：号/账号/证件/设备/社交账号等
_ID_STRONG = ("号码", "账号", "卡号", "身份证", "护照", "邮箱", "imei", "imsi",
              "qq", "微信", "支付宝", "uid", "account", "phone", "email", "mac", "imsi")
# 弱关键词（仅高唯一性时认，避免把「任务编号/记录编号」等低基数列误标为实体标识）
_ID_WEAK = ("编号",)
# 命中即排除的语义（时间/计量列，即便含 id 字样也不是实体标识）
_ID_EXCLUDE = ("时间", "日期", "时长", "数量", "次数", "金额", "价格", "大小", "长度", "宽度")


def _is_id_field(name: str, chn: str, unique_rate: float, non_null: int) -> bool:
    """判定标识列（实体关联键）。供跨记录/跨任务按手机号/IMEI/账号等串联实体。

    判定口径：强标识关键词命中即认；「编号」类弱关键词需 unique_rate≥80% 兜底，
    避免把低基数的任务/记录编号误标为实体标识；时间/计量语义直接排除。"""
    if not non_null:
        return False
    text = f"{name} {chn}".lower()
    if any(k in text for k in _ID_EXCLUDE):
        return False
    if any(k in text for k in _ID_STRONG):
        return True
    if any(k in text for k in _ID_WEAK):
        return unique_rate >= 80.0
    return False


def _compute_full_column_stats(headers: list[str], rows: list[list[str]], gab_fields: list = None) -> list[dict]:
    """计算所有列的完整统计

    gab_fields: GAB 010015 字段声明（顺序即列序）。
    - 列携带 gab_key（GAB 字段 key，供枚举字典翻译）
    - dtype：fmt 声明（dn=日期时间/d8=日期）优先；n/c 及无声明回退值特征推断
      （本地实测包均无 fmt，值特征探测是主路径，fmt 是厂商规范包的加速/权威路径）
    - is_timestamp：GAB 声明优先（fmt=dn/d8 或中文名含时间语义，全空列也照标），
      无声明才回退值特征探测（≥70% 样本可解析为 2000~2100 年时间戳）；
      统一写布尔值（不再 None/True 混用），命中后全列扫出 time_min_ts/time_max_ts（秒级），
      供模块时间范围与展示转换
    """
    num_cols = len(headers)
    non_null_counts = [0] * num_cols
    unique_sets = [set() for _ in range(num_cols)]
    int_ok = [True] * num_cols
    float_ok = [True] * num_cols
    min_vals = [None] * num_cols
    max_vals = [None] * num_cols
    sum_vals = [0.0] * num_cols
    numeric_safe = [True] * num_cols  # 该列数值是否都能安全转 float
    all_values = [[] for _ in range(num_cols)]  # 采样子集
    sample_factor = max(1, len(rows) // 1000)

    for ri, row in enumerate(rows):
        for ci in range(num_cols):
            val = row[ci].strip() if ci < len(row) else ""
            if val:
                non_null_counts[ci] += 1
                unique_sets[ci].add(val.lower() if len(val) < 200 else val)

                # 数值推断（统一转 float 统计，超大整数标记为不可安全统计）
                # 列级短路：某列一旦出现非 int/float 值，后续行不再重复尝试
                # （聊天正文等文本列 5000 行 ×2 次必抛异常，是纯浪费；统计口径不变）
                if int_ok[ci]:
                    try:
                        n = int(val)
                        if numeric_safe[ci]:
                            try:
                                f = float(n)
                                min_vals[ci] = f if min_vals[ci] is None else min(min_vals[ci], f)
                                max_vals[ci] = f if max_vals[ci] is None else max(max_vals[ci], f)
                                sum_vals[ci] += f
                            except OverflowError:
                                numeric_safe[ci] = False
                                min_vals[ci] = max_vals[ci] = None
                                sum_vals[ci] = 0.0
                    except (ValueError, TypeError):
                        int_ok[ci] = False
                if not int_ok[ci] and float_ok[ci]:
                    try:
                        f = float(val.replace(",", "").replace(" ", ""))
                        if numeric_safe[ci]:
                            min_vals[ci] = f if min_vals[ci] is None else min(min_vals[ci], f)
                            max_vals[ci] = f if max_vals[ci] is None else max(max_vals[ci], f)
                            sum_vals[ci] += f
                    except (ValueError, TypeError, OverflowError):
                        float_ok[ci] = False

                # 采样用于类型推断
                if ri % sample_factor == 0 and len(all_values[ci]) < 500:
                    all_values[ci].append(val)

    columns = []
    for ci in range(num_cols):
        nn = non_null_counts[ci]
        null_count = len(rows) - nn

        # 推断数据类型：GAB fmt 声明优先（dn/d8），其余回退值特征推断
        gf = gab_fields[ci] if (gab_fields and ci < len(gab_fields)) else None
        fmt = ((gf or {}).get("fmt") or "").strip().lower()
        if fmt == "dn":
            dtype = "datetime"
        elif fmt == "d8":
            dtype = "date"
        else:
            dtype = _infer_dtype_full(all_values[ci], int_ok[ci], float_ok[ci])

        col = {
            "index": ci,
            "name": headers[ci],
            "dtype": dtype,
            "non_null_count": nn,
            "null_count": null_count,
            "null_rate": round(null_count / max(len(rows), 1) * 100, 1),
            "unique_count": len(unique_sets[ci]),
            "unique_rate": round(len(unique_sets[ci]) / max(nn, 1) * 100, 1),
            "sample_values": list(all_values[ci][:5]),
        }
        if gf:
            col["gab_key"] = gf.get("key") or ""
            col["gab_chn"] = gf.get("chn") or ""

        # 时间戳列探测：fmt 声明直接命中；GAB 声明 chn 次之（字段中文名是权威来源，
        # 可防数字串假阳性——B040003「用户ID」16 位数字串曾被 70% 值探测误标时间列）；
        # 无声明时回退值特征（≥70% 采样可解析为有效时间）。
        # 命中后全列扫 min/max（列少值短，成本可控），供模块时间范围与「0=未填写」转换。
        is_ts = fmt in ("dn", "d8")
        vals = all_values[ci]
        chn = ((gf or {}).get("chn") or "")
        # chn 含 ID/编号/账号/号码/卡号等 → 明确非时间列，跳过值探测
        chn_ban = any(k in chn for k in ("ID", "编号", "账号", "号码", "卡号", "数量", "次数"))
        chn_time = bool(chn) and not chn_ban and any(k in chn for k in ("时间", "日期", "时刻")) and "时长" not in chn
        if not is_ts and chn_time:
            # GAB 中文名是权威声明，不受 dtype 限制：全空列 dtype 会退化为 unknown，
            # 若跟着 dtype 一起被跳过，「删除时间」这类空时间列就永远识别不出来
            if vals:
                # 声明命中时间语义：放宽容忍（≥30% 可解析即可，如大量置零的时间列）
                ok = sum(1 for v in vals if parse_time_value(v) is not None)
                is_ts = ok >= max(1, int(len(vals) * 0.3))
            else:
                # 全空列无样本可验，但声明已是权威 → 无条件标为时间列
                is_ts = True
        elif not is_ts and not chn and vals and dtype in ("integer", "varchar", "datetime", "date"):
            # 无 GAB 声明（非 GAB 数据）才用纯值特征探测
            parsed_ts = [parse_time_value(v) for v in vals]
            ok = sum(1 for t in parsed_ts if t is not None)
            if ok >= max(3, int(len(vals) * 0.7)):
                # 收紧：纯 10 位数字串是「Unix 秒」与「业务ID/编号」的高危同形形态，
                # 仅当命中率极高（≥90%）且时间跨度合理（≤20年）时才认定为时间列，
                # 防止 10 位 ID 被 70% 阈值误标为时间戳。
                dig10 = sum(1 for v in vals if re.fullmatch(r"\d{10}", v))
                if dig10 >= len(vals) * 0.9:
                    good = [t for t in parsed_ts if t is not None]
                    span = (max(good) - min(good)) if len(good) >= 2 else 0
                    is_ts = (ok >= len(vals) * 0.9) and span <= 20 * 365 * 86400
                else:
                    is_ts = True
        # is_timestamp 统一写布尔值：原先仅命中时写 True、其余列缺键（None），
        # 下游既用 `if col.get(...)` 也可能用 `is None` 判断，缺键与 False 语义应一致
        col["is_timestamp"] = bool(is_ts)
        if is_ts:
            tmin = tmax = None
            for row in rows:
                v = row[ci].strip() if ci < len(row) else ""
                if not v or v == "0":
                    continue  # 厂商未填写置零值，不参与时间范围统计
                ts = parse_time_value(v)
                if ts is not None:
                    tmin = ts if tmin is None else min(tmin, ts)
                    tmax = ts if tmax is None else max(tmax, ts)
            if tmin is not None:
                col["time_min_ts"] = tmin
                col["time_max_ts"] = tmax

        if dtype in ("integer", "float") and nn > 0 and numeric_safe[ci] and min_vals[ci] is not None:
            col["min_value"] = min_vals[ci]
            col["max_value"] = max_vals[ci]
            col["mean_value"] = round(sum_vals[ci] / nn, 4)

        # 字段类型标注（单一事实源，随 modules.columns 持久化，入库/分析/前端共用）：
        #  is_enum：gab_key 命中枚举字典 → 码值可翻译为中文语义（入库值清洗、概览枚举分布共用）
        #  is_id  ：标识列 → 供跨记录/跨任务按手机号/IMEI/账号等串联实体
        gab_key_val = (col.get("gab_key") or "").strip()
        col["is_enum"] = bool(gab_key_val) and gab_key_val in load_enum_codes()
        col["is_id"] = _is_id_field(headers[ci], chn, col.get("unique_rate", 0.0), nn)

        columns.append(col)

    return columns


def _infer_dtype_full(samples: list[str], int_ok: bool, float_ok: bool) -> str:
    """从样本推断数据类型"""
    if not samples:
        return "unknown"
    if int_ok:
        return "integer"
    if float_ok:
        return "float"

    # 检测日期
    date_pats = [
        r"^\d{4}-\d{2}-\d{2}$",
        r"^\d{4}/\d{2}/\d{2}$",
        r"^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}$",
        r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}",
    ]
    date_count = 0
    for v in samples:
        for pat in date_pats:
            if re.match(pat, v):
                date_count += 1
                break
    if date_count > len(samples) * 0.7:
        return "datetime"

    avg_len = sum(len(v) for v in samples) / max(len(samples), 1)
    if avg_len > 200:
        return "text"
    return "varchar"


def _collect_text_column_values(columns: list[dict], rows: list[list[str]]) -> dict:
    """收集文本列的唯一值及频次（用于 LLM 分析）
    长文本列（聊天内容等）保留更多原文，避免聊天证据遗漏。
    GAB 枚举码列（gab_key 命中枚举字典）与时间戳列不拘 dtype 一并收集——
    它们多为 integer（01/02 码值、Unix 秒），原逻辑只收 varchar/text
    导致概览 top 值缺枚举分布与「0=未填写」时间语义。"""
    enum_keys = load_enum_codes()
    result = {}
    for col in columns:
        is_enum = bool(col.get("gab_key")) and col.get("gab_key") in enum_keys
        is_ts_col = bool(col.get("is_timestamp"))
        if col["dtype"] not in ("varchar", "text") and not (is_enum or is_ts_col):
            continue
        ci = col["index"]
        is_long_text = col["dtype"] == "text"
        # 长文本列（聊天原文每条唯一）保留更多，枚举列保持原上限
        max_unique = MAX_UNIQUE_TEXT_VALUES * 3 if is_long_text else MAX_UNIQUE_TEXT_VALUES
        top_n = MAX_TOP_LONG_TEXT_VALUES if is_long_text else MAX_TOP_TEXT_VALUES

        counter = Counter()
        for row in rows:
            val = row[ci].strip() if ci < len(row) else ""
            if val:
                counter[val] += 1
                if len(counter) > max_unique:
                    break
        if counter:
            result[col["name"]] = dict(counter.most_common(top_n))
    return result


def _fill_from_parse_result(stats: FullDatasetStats, result: dict, headers: list = None):
    """从 BCPParser 的采样结果填充 stats（二进制格式回退）。

    headers：传入时用声明列名覆盖解析结果（GAB schema 驱动场景，保证列名权威）。"""
    stats.total_rows = result.get("rows", 0)
    stats.total_columns = result.get("columns", 0)
    stats.headers = headers if headers is not None else result.get("header", [])
    cols = result.get("column_info", [])
    stats.columns = [
        {
            "index": c.index,
            "name": c.name,
            "dtype": c.dtype,
            "non_null_count": c.non_null_count,
            "null_count": c.null_count,
            "null_rate": round(c.null_count / max(c.null_count + c.non_null_count, 1) * 100, 1),
            "unique_count": c.unique_count,
            "sample_values": c.sample_values[:5],
            "min_value": c.min_value,
            "max_value": c.max_value,
            "mean_value": c.mean_value,
        }
        for c in cols
    ]
    stats.sample_rows = result.get("sample_data", [])[:MAX_SAMPLE_ROWS]
    stats.overall_stats = {
        "total_cells": stats.total_rows * stats.total_columns,
        "numeric_cols": sum(1 for c in stats.columns if c["dtype"] in ("integer", "float")),
        "text_cols": sum(1 for c in stats.columns if c["dtype"] in ("varchar", "text")),
        "date_cols": sum(1 for c in stats.columns if c["dtype"] == "datetime"),
    }
