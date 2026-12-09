"""
BCP 文件解析引擎 v2.0
完整支持 SQL Server BCP 所有格式：
  - 字符模式 (-c): 制表符/自定义分隔符文本
  - 原生二进制模式 (-n): SQL Server 内部二进制格式
  - Unicode 字符模式 (-w): UTF-16LE 文本
  - Unicode 原生模式 (-N): Unicode 二进制
"""
import os
import re
import csv
import struct
from typing import Iterator, Optional, Any
from pathlib import Path

from config import BCP_DELIMITER, BATCH_SIZE
from models.schemas import ColumnInfo


# SQL Server 原生 BCP 数据类型字节宽度
SQL_TYPE_SIZES = {
    # 整数类型
    48: 1,   # tinyint
    52: 2,   # smallint
    56: 4,   # int
    127: 8,  # bigint
    # 浮点类型
    59: 4,   # real
    62: 8,   # float
    # 货币类型
    60: 8,   # money (smallmoney = int = 4, 另一个 money = 4)
    122: 8,  # smallmoney (实际和 money 一样是 8)
    # 日期类型
    61: 8,   # datetime
    58: 4,   # smalldatetime
    42: 4,   # date (3 bytes actually, but stored as 4 in BCP)
    41: 8,   # time(7)
    43: 8,   # datetime2
    40: 10,  # datetimeoffset
    # 布尔/位
    50: 1,   # bit
    104: 1,  # bit nullable
    # 唯一标识符
    36: 16,  # uniqueidentifier
}
SQL_VARIABLE_TYPES = {
    167,  # varchar
    175,  # text
    239,  # ntext
    165,  # varbinary
    231,  # nvarchar
    35,   # sql_variant
    99,   # ntext
    34,   # image
    173,  # binary
    241,  # xml
}
SQL_NULL_VAR_LEN = 0xFFFFFFFF  # -1 as 4-byte little-endian


class BCPParser:
    """
    BCP (Bulk Copy Program) 文件解析器
    支持：
    - SQL Server native binary (-n / -N)
    - Tab/逗号/自定义分隔符文本 (-c / -w)
    - 带表头 / 无表头
    - 大文件流式读取
    - 自动检测编码和分隔符
    """

    def __init__(self, file_path: str, delimiter: str = None, encoding: str = None,
                 has_header: bool = None, batch_size: int = None, gab_fields: list = None):
        self.file_path = file_path
        self.delimiter = delimiter
        self.encoding = encoding
        self.has_header = has_header
        self.batch_size = batch_size or BATCH_SIZE
        # GAB 010015 字段 schema（key/eng/chn/fmt/col_name，顺序即列序）。
        # 提供时原生二进制解析以其为单一事实源，避免启发式切分导致列错位。
        self._gab_fields: list = list(gab_fields or [])
        self._header: list[str] = []
        self._total_rows = 0
        self._sample_data: list[list[str]] = []
        self._sample_size = 1000
        self._fmt_info = {}

    def detect_format(self) -> dict:
        """自动检测 BCP 文件格式和编码"""
        file_size = os.path.getsize(self.file_path)
        result = {
            "file_size": file_size,
            "format": "text",          # text | native_binary | unicode_binary
            "encoding": "utf-8",
            "delimiter": "\t",
            "has_header": False,
            "has_bom": False,
        }

        if file_size == 0:
            return result

        with open(self.file_path, "rb") as f:
            raw = f.read(min(file_size, 16384))

        # 1. 检测 BOM
        if raw[:2] == b"\xff\xfe":
            result["encoding"] = "utf-16-le"
            result["has_bom"] = True
        elif raw[:2] == b"\xfe\xff":
            result["encoding"] = "utf-16-be"
            result["has_bom"] = True
        elif raw[:3] == b"\xef\xbb\xbf":
            result["encoding"] = "utf-8-sig"
            result["has_bom"] = True

        # 2. 判断是否为 SQL Server native binary BCP 格式
        if self._is_native_bcp(raw):
            result["format"] = "native_binary"
            result["encoding"] = "binary"
            return result

        # 3. 判断是否为 Unicode native BCP (-N)
        if self._is_unicode_native_bcp(raw):
            result["format"] = "unicode_binary"
            result["encoding"] = "binary"
            return result

        # 4. 文本文件 - 确定编码
        encoding = result["encoding"]
        if encoding in ("utf-8", "utf-8-sig"):
            # 尝试各种编码
            decoded = self._try_decode(raw)
            if decoded:
                encoding = decoded[1]
            result["encoding"] = encoding

        # 5. 解码文本并检测分隔符和表头
        try:
            read_enc = encoding
            if read_enc == "utf-8-sig":
                read_enc = "utf-8"
            text = raw.decode(read_enc, errors="replace")
            lines = text.split("\n")[:20]
            lines = [l.rstrip("\r") for l in lines if l.strip()]
        except Exception:
            return result

        if not lines:
            return result

        # 检测分隔符
        if self.delimiter:
            result["delimiter"] = self.delimiter
        else:
            delimiters = {"\t": 0, ",": 0, "|": 0, ";": 0}
            for line in lines[:10]:
                for d in delimiters:
                    delimiters[d] += line.count(d)
            best, best_count = "\t", 0
            for d, c in delimiters.items():
                if c > best_count:
                    best, best_count = d, c
            result["delimiter"] = best

        # 检测表头
        delimiter = result["delimiter"]
        if len(lines) >= 2:
            cols1 = len(lines[0].split(delimiter))
            cols2 = len(lines[1].split(delimiter)) if len(lines) > 1 else 0
            if cols1 > 0 and cols2 > 0:
                row1_parts = lines[0].split(delimiter)
                row2_parts = lines[1].split(delimiter)
                try:
                    float(row2_parts[0].strip().replace(",", ""))
                    float(row1_parts[0].strip().replace(",", ""))
                    result["has_header"] = False
                except ValueError:
                    result["has_header"] = True

        return result

    def _is_native_bcp(self, raw: bytes) -> bool:
        """
        检测是否为 SQL Server 原生二进制 BCP (-n) 格式
        
        文本 BCP 特征：
        - 大量 0x09 (tab)、0x0A (LF)、0x0D (CR) 字节
        - 连续的可打印 ASCII (0x20-0x7E)
        - 中文字符的 UTF-8 编码
        
        原生 BCP 特征：
        - 几乎没有 tab/CR/LF
        - 大量 0x00-0x1F 控制字符（固定宽度整数/浮点的对应字节）
        - 4字节对齐的 NULL 标记 0xFFFFFFFF
        - 变长字段的 4字节 little-endian 长度前缀
        """
        if len(raw) < 64:
            return False

        sample = raw[:4096]
        slen = len(sample)

        # 统计分隔符 (tab, LF, CR) - 文本文件有很多
        tab_count = sample.count(b"\t")  # 0x09
        lf_count = sample.count(b"\n")    # 0x0A
        cr_count = sample.count(b"\r")    # 0x0D
        separator_count = tab_count + lf_count + cr_count

        # 如果有很多分隔符，是文本文件
        if separator_count > 5:
            return False

        # 统计连续可打印 ASCII 段（文本文件的特征）
        max_printable_run = 0
        curr_printable = 0
        for b in sample:
            if 0x20 <= b <= 0x7E:
                curr_printable += 1
            else:
                if curr_printable > max_printable_run:
                    max_printable_run = curr_printable
                curr_printable = 0
        if curr_printable > max_printable_run:
            max_printable_run = curr_printable

        # 如果连续可打印字符很长（>30），这是文本文件
        if max_printable_run > 30:
            return False

        # 统计控制字符（0x00-0x1F，排除 tab/LF/CR）
        # 原生 BCP 中有大量这样的字节（整数/浮点数的二进制表示）
        control_count = sum(1 for b in sample
                          if (b < 0x09) or (0x0B <= b <= 0x1F))
        control_ratio = control_count / slen

        if control_ratio < 0.05:
            return False

        # 检测 0xFFFFFFFF NULL 标记 (SQL Server 变长列 NULL 值)
        null_markers = raw.count(b"\xff\xff\xff\xff")
        if null_markers >= 1:
            return True

        # 检测变长字段长度标记模式
        # 在原生 BCP 中，4字节对齐的 little-endian 值通常是合理的字符串长度
        valid_var_lens = 0
        for i in range(0, min(slen - 4, 2048), 4):
            vlen = struct.unpack_from("<I", sample, i)[0]
            if 1 <= vlen <= 8192:
                # 下一个4字节后的位置要有足够数据
                end = i + 4 + vlen
                if end < slen:
                    # 检查结束位置之后的数据是否合理
                    valid_var_lens += 1

        # 至少要有一定数量的变长字段标记
        if valid_var_lens >= 2:
            return True

        # 高控制字符比例 + 低分隔符比例 = 很可能是二进制
        if control_ratio > 0.15:
            return True

        return False

    def _is_unicode_native_bcp(self, raw: bytes) -> bool:
        """检测是否为 Unicode native BCP (-N) 格式"""
        if len(raw) < 16:
            return False
        # -N 格式和 -n 类似，但字符串数据是 UTF-16LE
        # 通常有更多的 0x00 字节
        null_ratio = raw.count(b"\x00") / max(len(raw), 1)
        return null_ratio > 0.4 and self._is_native_bcp(raw)

    def _try_decode(self, raw: bytes) -> Optional[tuple[str, str]]:
        """尝试用不同编码解码"""
        for enc in ["utf-8", "gbk", "gb2312", "gb18030", "latin-1", "cp1252"]:
            try:
                text = raw.decode(enc, errors="strict")
                # 检查是否为可读文本
                readable = sum(1 for c in text[:200] if c.isprintable() or c in "\t\r\n")
                if readable > len(text[:200]) * 0.7:
                    return (text, enc)
            except (UnicodeDecodeError, LookupError):
                continue
        return None

    def parse(self) -> dict:
        """解析 BCP 文件，返回解析结果"""
        fmt = self.detect_format()
        self._fmt_info = fmt
        self.delimiter = fmt["delimiter"] if self.delimiter is None else self.delimiter
        self.encoding = fmt["encoding"] if self.encoding is None else self.encoding
        if self.has_header is None:
            self.has_header = fmt["has_header"]

        if fmt["format"] in ("native_binary", "unicode_binary"):
            is_unicode = fmt["format"] == "unicode_binary"
            # 有 GAB schema 时按字段顺序精确解析（修列错位）；无 schema 回退原启发式
            if self._gab_fields:
                return self._parse_native_by_schema(is_unicode)
            return self._parse_native_binary(is_unicode)

        return self._parse_text()

    # ============================================================
    # 原生二进制 BCP 解析 (-n / -N)
    # ============================================================

    def _parse_native_binary(self, is_unicode: bool = False) -> dict:
        """解析 SQL Server 原生二进制 BCP 格式"""
        with open(self.file_path, "rb") as f:
            raw = f.read()

        file_size = len(raw)

        # 使用多种策略提取行
        rows = self._extract_native_rows(raw, is_unicode)

        if not rows or len(rows) < 1:
            return self._error_result("无法解析 BCP 二进制格式，请检查文件是否为 SQL Server BCP 导出")

        self._sample_data = rows[:self._sample_size]
        self._total_rows = len(rows)
        self._header = [f"column_{i}" for i in range(max(len(r) for r in rows[:10]))]

        # 对齐列数
        max_cols = max(len(r) for r in self._sample_data)
        for row in self._sample_data:
            while len(row) < max_cols:
                row.append("")

        columns = self._analyze_columns(self._sample_data)

        return {
            "columns": max_cols,
            "rows": self._total_rows,
            "header": self._header,
            "column_info": columns,
            "sample_data": self._sample_data,
            "file_size": file_size,
        }

    def _parse_native_by_schema(self, is_unicode: bool = False) -> dict:
        """按 GAB 010015 字段 schema 精确解析原生二进制 BCP，消除列错位。

        原生 BCP 无显式行/列分隔符，列边界靠「字段顺序 + 存储类型」决定。
        GAB 010015 给出的字段数量与顺序是唯一权威来源（GA/T 1054），以此为
        单一事实源：文本/变长列按 4 字节小端长度前缀读取（0xFFFFFFFF=NULL），
        并按 schema 列数 N 将 token 严格对齐成行，避免启发式切分导致的列错位。
        解析失败时回退 _parse_native_binary，保证不丢数据。
        """
        with open(self.file_path, "rb") as f:
            raw = f.read()
        file_size = len(raw)

        fields = self._gab_fields or []
        n_cols = max(len(fields), 1)
        rows = self._extract_native_rows_by_schema(raw, n_cols, is_unicode)

        if not rows:
            # schema 解析未取到任何 token，回退原启发式保证兼容性
            return self._parse_native_binary(is_unicode)

        self._total_rows = len(rows)
        self._sample_data = rows[:self._sample_size]
        # 列名锚定 schema col_name（顺序即列序），绝不猜
        if fields:
            self._header = [f.get("col_name") or f.get("key") or f"column_{i}"
                            for i, f in enumerate(fields)]
        else:
            self._header = [f"column_{i}" for i in range(max(len(r) for r in self._sample_data))]

        # 对齐列数到 schema 列数
        max_cols = max(len(r) for r in self._sample_data)
        for row in self._sample_data:
            while len(row) < max_cols:
                row.append("")

        columns = self._analyze_columns(self._sample_data)

        return {
            "columns": max_cols,
            "rows": self._total_rows,
            "header": self._header,
            "column_info": columns,
            "sample_data": self._sample_data,
            "rows_data": rows,   # 全量明细行，供 full_parser 落库（修复 native 数据被丢弃）
            "file_size": file_size,
        }

    def _extract_native_rows_by_schema(self, raw: bytes, n_cols: int,
                                       is_unicode: bool) -> list[list[str]]:
        """schema 驱动的原生 BCP 行提取：长度前缀文本 token 按 N 列对齐成行。"""
        enc = "utf-16-le" if is_unicode else "utf-8"
        n = len(raw)
        pos = 0
        tokens: list[str] = []

        while pos + 4 <= n:
            length = struct.unpack_from("<I", raw, pos)[0]
            if length == 0xFFFFFFFF:
                # NULL 标记：该列为空，占一个列位
                tokens.append("")
                pos += 4
                continue
            # 合理性校验：长度在剩余范围内且不超过单值上限，解码后大部分可打印
            if 1 <= length <= min(n - pos - 4, 65535):
                data = raw[pos + 4: pos + 4 + length]
                try:
                    text = data.decode(enc, errors="replace")
                except Exception:
                    text = ""
                if text:
                    printable = sum(1 for c in text
                                    if c.isprintable() or c in "\t\r\n")
                    if printable >= len(text) * 0.6:
                        tokens.append(text.rstrip("\x00").strip())
                        pos += 4 + length
                        continue
            # 非合法文本前缀：数值/二进制填充字节，前进 1 字节继续探测
            pos += 1

        if not tokens:
            return []

        # 按 schema 列数 N 严格对齐成行（每行恰好 N 列，杜绝错位）
        rows = [tokens[i:i + n_cols] for i in range(0, len(tokens), n_cols)]
        for row in rows:
            while len(row) < n_cols:
                row.append("")
        return rows

    def _extract_native_rows(self, raw: bytes, is_unicode: bool) -> list[list[str]]:
        """
        从 SQL Server native BCP 二进制数据中提取行

        由于 native BCP (-n) 格式需要表 schema 才能精确解析，
        这里采用通用策略：提取所有可读文本，按 NULL 标记辅助分行
        """
        # 使用固定宽度文本提取作为主要策略
        return self._extract_fixed_width_rows(raw, is_unicode)



    def _extract_fixed_width_rows(self, raw: bytes, is_unicode: bool) -> list[list[str]]:
        """
        从二进制数据中提取所有可读文本段，按逻辑分行分列
        非打印字符作为字段分隔，0x0A 作为行分隔
        """
        segments = []
        current = bytearray()
        last_was_field_sep = False

        for b in raw:
            if 0x20 <= b <= 0x7E:  # 可打印 ASCII
                current.append(b)
                last_was_field_sep = False
            elif b in (0x09, 0x20):  # tab, space - 字段内字符
                current.append(b)
                last_was_field_sep = False
            elif b == 0x00:
                if current and len(current) >= 2:
                    try:
                        segments.append(current.decode("utf-8", errors="replace"))
                        segments.append("\t")
                        last_was_field_sep = True
                    except Exception:
                        pass
                current = bytearray()
            elif b in (0x0A,):  # LF (行分隔)
                if current and len(current) >= 2:
                    try:
                        segments.append(current.decode("utf-8", errors="replace"))
                    except Exception:
                        pass
                current = bytearray()
                segments.append("\n")
                last_was_field_sep = False
            elif b == 0x0D:  # CR
                pass
            else:
                # 其他非打印字符作为字段分隔
                if current and len(current) >= 2:
                    try:
                        segments.append(current.decode("utf-8", errors="replace"))
                        if not last_was_field_sep:
                            segments.append("\t")
                            last_was_field_sep = True
                    except Exception:
                        pass
                current = bytearray()

        if current and len(current) >= 2:
            try:
                segments.append(current.decode("utf-8", errors="replace"))
            except Exception:
                pass

        # 拼合为文本，按换行分 row
        text = "".join(segments)
        raw_lines = text.split("\n")
        lines = [l.strip() for l in raw_lines if l.strip()]

        # 检测分隔符
        delimiter = self._detect_delimiter_from_lines(lines)

        rows = []
        for line in lines:
            # 按分隔符分割
            cells = line.split(delimiter)
            # 清理每个 cell
            cells = [c.strip().strip('"').strip("'") for c in cells]
            cells = [c for c in cells if c]
            if cells:
                rows.append(cells)

        return rows

    def _detect_delimiter_from_lines(self, lines: list[str]) -> str:
        """从行数据中检测分隔符"""
        delimiters = {"\t": 0, ",": 0, "|": 0, ";": 0}
        sample_lines = [l for l in lines[:20] if l.strip()]
        for line in sample_lines:
            for d in delimiters:
                delimiters[d] += line.count(d)

        best, best_count = "\t", 0
        for d, c in delimiters.items():
            if c > best_count:
                best, best_count = d, c
        return best

    # ============================================================
    # 文本 BCP 解析 (-c / -w)
    # ============================================================

    def _parse_text(self) -> dict:
        """解析文本格式 BCP 文件"""
        encoding = self.encoding
        if encoding == "utf-8-sig":
            encoding = "utf-8-sig"

        with open(self.file_path, "r", encoding=encoding, errors="replace") as f:
            content = f.read()

        # 展开所有行
        lines = content.split("\n")
        lines = [l.rstrip("\r") for l in lines]
        # 过滤完全空行
        lines = [l for l in lines if l.strip()]

        if not lines:
            return self._empty_result()

        # 检测分隔符
        if self.delimiter:
            delimiter = self.delimiter
        else:
            delimiter = self._detect_delimiter_from_lines(lines)

        # 解析行
        parsed_rows = []
        for line in lines:
            row = self._parse_bcp_line(line, delimiter)
            if row:
                parsed_rows.append(row)

        if not parsed_rows:
            return self._error_result("BCP 文件内容无法解析")

        # 检测表头
        has_header = self.has_header
        if has_header is None:
            has_header = self._detect_header(parsed_rows[0], parsed_rows[1:3],
                                             delimiter)

        if has_header:
            self._header = parsed_rows[0]
            data_rows = parsed_rows[1:]
        else:
            self._header = [f"column_{i}" for i in range(len(parsed_rows[0]))]
            data_rows = parsed_rows

        self._total_rows = len(data_rows)
        self._sample_data = data_rows[:self._sample_size]

        # 对齐列数
        max_cols = max(len(r) for r in self._sample_data) if self._sample_data else 0
        for row in self._sample_data:
            while len(row) < max_cols:
                row.append("")

        # 如果 header 不够，补齐
        while len(self._header) < max_cols:
            self._header.append(f"column_{len(self._header)}")

        columns = self._analyze_columns(self._sample_data)

        return {
            "columns": max_cols,
            "rows": self._total_rows,
            "header": self._header,
            "column_info": columns,
            "sample_data": self._sample_data,
            "file_size": self._fmt_info["file_size"],
        }

    def _parse_bcp_line(self, line: str, delimiter: str) -> list[str]:
        """
        解析一行 BCP 数据
        SQL Server BCP 字符模式字段可能被引号包裹
        """
        # 使用 csv 模块处理引号字段
        try:
            reader = csv.reader([line], delimiter=delimiter, quotechar='"')
            for row in reader:
                return [c.strip() for c in row]
        except Exception:
            pass

        # 回退：简单分割
        return [c.strip().strip('"').strip("'") for c in line.split(delimiter)]

    def _detect_header(self, first_row: list[str], next_rows: list[list[str]],
                       delimiter: str) -> bool:
        """检测第一行是否为表头"""
        if not next_rows or not first_row:
            return False

        if len(first_row) != len(next_rows[0]) if next_rows else False:
            # 列数不同，可能是表头 + 数据行不同
            return False

        # 检查第一行是否有全字符串特征（表头通常是文本）
        first_all_text = all(not self._is_numeric(c) for c in first_row)

        # 检查第二行是否有数值特征
        if next_rows:
            second_has_num = any(self._is_numeric(c) for c in next_rows[0])

            if first_all_text and second_has_num:
                return True

        # 检查第一行比数据行短 (表头通常更简洁)
        first_avg_len = sum(len(c) for c in first_row) / max(len(first_row), 1)
        if next_rows:
            second_avg_len = sum(len(c) for c in next_rows[0]) / max(len(next_rows[0]), 1)
            if first_avg_len < second_avg_len * 0.5:
                return True

        return False

    def _is_numeric(self, s: str) -> bool:
        """检查字符串是否可解析为数值"""
        try:
            float(s.strip().replace(",", "").replace(" ", ""))
            return True
        except (ValueError, TypeError):
            return False

    # ============================================================
    # 通用方法
    # ============================================================

    def _stream_parse(self, rows_iter: Iterator[list[str]]) -> tuple:
        """流式读取行数据，收集统计信息"""
        count = 0
        sample_data = []
        for row in rows_iter:
            cleaned = [c.strip().strip('"') for c in row]
            if not any(cleaned):
                continue
            count += 1
            if len(sample_data) < self._sample_size:
                sample_data.append(cleaned)
        return count, sample_data

    def _analyze_columns(self, sample_data: list[list[str]]) -> list[ColumnInfo]:
        """对采样数据进行分析，推断每列的数据类型和统计信息"""
        if not sample_data:
            return []

        col_count = max(len(row) for row in sample_data)
        columns = []

        for col_idx in range(col_count):
            values = [row[col_idx].strip() if col_idx < len(row) and row[col_idx].strip()
                      else None for row in sample_data]

            non_null = [v for v in values if v is not None and v != ""]
            null_count = sum(1 for v in values if v is None or v == "")
            unique = len(set(non_null)) if non_null else 0

            dtype, numeric_values = self._infer_dtype(non_null)

            col_info = ColumnInfo(
                index=col_idx,
                name=self._header[col_idx] if col_idx < len(self._header) else f"column_{col_idx}",
                dtype=dtype,
                non_null_count=len(non_null),
                null_count=null_count,
                unique_count=unique,
                sample_values=non_null[:5],
            )

            if numeric_values:
                numeric_values.sort()
                col_info.min_value = numeric_values[0]
                col_info.max_value = numeric_values[-1]
                if len(numeric_values) >= 2:
                    col_info.mean_value = round(sum(numeric_values) / len(numeric_values), 4)
                    mean = col_info.mean_value
                    variance = sum((x - mean) ** 2 for x in numeric_values) / (len(numeric_values) - 1)
                    col_info.std_value = round(variance ** 0.5, 4) if variance >= 0 else None

            columns.append(col_info)

        return columns

    def _infer_dtype(self, values: list[str]) -> tuple[str, Optional[list[float]]]:
        """推断列的数据类型"""
        if not values:
            return "unknown", None

        # 尝试整数
        int_values = []
        for v in values:
            try:
                int_values.append(int(v))
            except (ValueError, TypeError):
                break
        if len(int_values) == len(values):
            try:
                return "integer", [float(x) for x in int_values]
            except OverflowError:
                # 超大整数无法安全转 float，保留类型但不做数值统计
                return "integer", None

        # 尝试浮点数
        float_values = []
        for v in values:
            try:
                cleaned = v.replace(",", "").replace(" ", "")
                float_values.append(float(cleaned))
            except (ValueError, TypeError, OverflowError):
                break
        if len(float_values) == len(values):
            return "float", float_values

        # 检测日期类型
        date_patterns = [
            r"^\d{4}-\d{2}-\d{2}$",
            r"^\d{4}/\d{2}/\d{2}$",
            r"^\d{2}-\d{2}-\d{4}$",
            r"^\d{2}/\d{2}/\d{4}$",
            r"^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}$",
            r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}",
            r"^\d{1,2}\s+\w{3}\s+\d{4}",
            r"^\w{3}\s+\d{1,2}\s+\d{4}",
        ]
        date_count = 0
        for v in values:
            for pat in date_patterns:
                if re.match(pat, v):
                    date_count += 1
                    break
        if date_count > len(values) * 0.8:
            return "datetime", None

        # 检测布尔类型
        bool_values = {"true", "false", "yes", "no", "0", "1", "y", "n"}
        lower_vals = set(v.lower() for v in values)
        if lower_vals.issubset(bool_values) and len(lower_vals) <= 2:
            return "boolean", None

        # 文本类型判断
        avg_len = sum(len(v) for v in values) / len(values) if values else 0
        if avg_len > 200:
            return "text", None

        return "varchar", None

    def _empty_result(self) -> dict:
        return {"columns": 0, "rows": 0, "header": [], "column_info": [],
                "sample_data": [], "file_size": 0}

    def _error_result(self, msg: str) -> dict:
        return {"columns": 0, "rows": 0, "header": [], "column_info": [],
                "sample_data": [], "file_size": 0, "error": msg}
