"""
GAB_ZIP_INDEX.xml 解析模块 —— BCP 取证包（GA/T 1054）的"目录/模式说明书"。

该 XML 是包内唯一的 schema 权威来源，按它解析数据文件不需要任何猜测：
- WA_COMMON_010013 下每个平级 DATA 块声明一个数据集：
  * I010032 列分隔符（转义字面量，如 "\\t"）、I010033 行分隔符（"\\n"）
  * I010038 数据起始行（默认 1）、I010039 编码（默认 UTF-8）
  * A010004 数据集代码（如 WA_MFORENSICS_020100）
  * B050016 数据来源 / G020013 厂商机构码 / F010008 采集地
  * 嵌套 WA_COMMON_010014：H010020 文件名（与解压后文件名一致）、I010034 记录数
  * 嵌套 WA_COMMON_010015：字段 schema（key/eng/chn 属性，出现顺序即列序）

输出：{文件名: 数据集声明}，供解析/入库链路标准化（列名=字段 key，绝不猜）。
XML 缺失或解析失败时返回 {}，调用方回退原有猜测式解析（向后兼容）。
"""
import os
import logging
import xml.etree.ElementTree as ET
from typing import Optional

logger = logging.getLogger(__name__)

GAB_INDEX_FILENAME = "GAB_ZIP_INDEX.xml"

# 分隔符转义字面量 → 真实字符（XML 中写的是反斜杠转义形式，如 "\t" 是两个字符）
_SEP_ESCAPES = {
    "\\t": "\t",
    "\\n": "\n",
    "\\r": "\r",
    "\\1": "\x01",
}

# 厂商可能用中文/描述性写法声明编码（实测存在 "UTF-8无BOM"、全角字符 "UTF-８" 等）
_ENC_ALIASES = {
    "utf-8": "utf-8", "utf8": "utf-8",
    "utf-8无bom": "utf-8", "utf8无bom": "utf-8", "utf-8（无bom）": "utf-8",
    "utf-8-sig": "utf-8-sig", "utf-8bom": "utf-8-sig", "utf-8有bom": "utf-8-sig",
    "gbk": "gbk", "gb2312": "gb2312", "gb18030": "gb18030", "ansi": "gbk",
}


def _normalize_encoding(raw: Optional[str]) -> str:
    """把 GAB 声明的编码名规范化为 Python 可识别的编码；无法识别时回退 utf-8。"""
    import codecs
    s = (raw or "utf-8").strip().lower().replace(" ", "").replace("\u3000", "")
    # 全角字母/数字/横线转半角（厂商输入法缺陷，如 UTF-８无BOM）
    s = s.translate({
        0xFF01 + i: 0x21 + i for i in range(0x5E)   # ！～ → !-~
    })
    if s in _ENC_ALIASES:
        return _ENC_ALIASES[s]
    try:
        codecs.lookup(s)
        return s
    except (LookupError, TypeError):
        logger.warning("GAB 声明的编码 %r 无法识别，回退 utf-8", raw)
        return "utf-8"

# 010013 直接 ITEM 的 key → 输出字段名映射
_DATASET_ITEM_KEYS = {
    "A010004": "dataset_code",
    "I010039": "encoding",
    "I010032": "delimiter",
    "I010033": "row_delimiter",
    "I010038": "start_row",
    "B050016": "source_org",
    "G020013": "manufacturer_code",
    "F010008": "collect_region",
}


def is_gab_index_file(filename: str) -> bool:
    """按文件名（非后缀）判断是否为 GAB_ZIP_INDEX.xml（大小写不敏感）。"""
    return os.path.basename(filename or "").upper() == GAB_INDEX_FILENAME.upper()


def _unescape_sep(raw: Optional[str]) -> Optional[str]:
    """把 XML 中转义形式的分隔符字面量还原为真实字符。"""
    if raw is None:
        return None
    s = raw.strip()
    if not s:
        return None
    return _SEP_ESCAPES.get(s, s)


def _item_val(item) -> str:
    return (item.get("val") or "").strip()


def _parse_dataset_block(data) -> dict:
    """解析 WA_COMMON_010013 下单个 DATA 块（一个数据集声明）。"""
    info = {
        "dataset_code": "",
        "encoding": "utf-8",
        "delimiter": "\t",
        "row_delimiter": "\n",
        "start_row": 1,
        "source_org": "",
        "manufacturer_code": "",
        "collect_region": "",
        "fields": [],
        "_files": [],
    }
    for item in data.findall("ITEM"):
        key = (item.get("key") or "").strip()
        attr = _DATASET_ITEM_KEYS.get(key)
        if attr:
            info[attr] = _item_val(item)

    info["encoding"] = _normalize_encoding(info["encoding"])
    info["delimiter"] = _unescape_sep(info["delimiter"]) or "\t"
    info["row_delimiter"] = _unescape_sep(info["row_delimiter"]) or "\n"
    try:
        info["start_row"] = max(1, int((info["start_row"] or "1").strip() or 1))
    except ValueError:
        info["start_row"] = 1

    # 嵌套数据集：010014 文件信息（可多个）/ 010015 字段结构
    for sub in data.findall("DATASET"):
        sub_name = sub.get("name") or ""
        for sdata in sub.findall("DATA"):
            if sub_name == "WA_COMMON_010014":
                finfo = {"file_name": "", "file_path": "", "declared_rows": None}
                for item in sdata.findall("ITEM"):
                    k = (item.get("key") or "").strip()
                    v = _item_val(item)
                    if k == "H010020":
                        finfo["file_name"] = os.path.basename(v)
                    elif k == "H040003":
                        finfo["file_path"] = v
                    elif k == "I010034":
                        try:
                            finfo["declared_rows"] = int(v)
                        except ValueError:
                            pass
                info["_files"].append(finfo)
            elif sub_name == "WA_COMMON_010015":
                for item in sdata.findall("ITEM"):
                    # 空 key 也必须保留：字段出现顺序即列序，丢弃会导致后续列错位
                    # （实测厂商包存在 key="" 但 eng 有值的声明，如 019700 的 APP_ID/CASEITEM_ID）
                    # fmt（值格式声明：dn=日期时间/d8=日期/n=数值/c=文本）部分厂商才声明，
                    # 本地包实测均无；有则供 dtype 归一优先采用，无则空串回退值特征探测。
                    info["fields"].append({
                        "key": (item.get("key") or "").strip(),
                        "eng": (item.get("eng") or "").strip(),
                        "chn": (item.get("chn") or "").strip(),
                        "rmk": (item.get("rmk") or "").strip(),
                        "fmt": (item.get("fmt") or "").strip(),
                    })

    # 列名生成与去重：XML 中同 key 可能重复出现（厂商缺陷，如 H020001 出现两次），
    # 入库 col_values JSON 的键必须唯一。列名锚点：key → eng → column_N（均为 XML 声明，绝不猜），
    # 重复时依次编号为 #2、#3…
    seen = {}
    for i, f in enumerate(info["fields"]):
        base = f["key"] or f["eng"] or f"column_{i}"
        n = seen.get(base, 0) + 1
        seen[base] = n
        f["col_name"] = base if n == 1 else f"{base}#{n}"
    return info


def parse_gab_zip_index(xml_path: str) -> dict:
    """解析 GAB_ZIP_INDEX.xml。

    Returns:
        {文件名(H010020): {
            dataset_code, encoding, delimiter(已反转义), row_delimiter(已反转义),
            start_row, source_org, manufacturer_code, collect_region,
            declared_rows, declared_path,
            fields: [{key, eng, chn, rmk, col_name}]  # 顺序即列序
        }}
        解析失败返回 {}，调用方回退猜测式解析。
    """
    try:
        root = ET.parse(xml_path).getroot()
    except Exception as e:
        logger.warning("解析 %s 失败: %s（将回退为猜测式解析）", xml_path, e)
        return {}

    index: dict = {}
    for ds in root.iter("DATASET"):
        if (ds.get("name") or "") != "WA_COMMON_010013":
            continue
        for data in ds.findall("DATA"):
            block = _parse_dataset_block(data)
            files = block.pop("_files") or []
            for finfo in files:
                fname = finfo["file_name"]
                if not fname:
                    continue
                entry = dict(block)
                entry["declared_rows"] = finfo["declared_rows"]
                entry["declared_path"] = finfo["file_path"]
                if fname in index:
                    logger.warning("GAB 索引中文件 %r 被声明多次，以后者为准", fname)
                index[fname] = entry

    logger.info("GAB_ZIP_INDEX 解析完成: %s → %d 个数据文件声明", os.path.basename(xml_path), len(index))
    return index


def find_gab_index(search_dir: str) -> Optional[str]:
    """在解压目录（含子目录）中定位 GAB_ZIP_INDEX.xml，找不到返回 None。"""
    for root, _dirs, files in os.walk(search_dir):
        for fname in files:
            if fname.upper() == GAB_INDEX_FILENAME.upper():
                return os.path.join(root, fname)
    return None
