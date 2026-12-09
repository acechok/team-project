"""
实体归一化器：把标识列（手机号 / MAC / 身份证 / IMEI / 邮箱 / 账号等）的多种写法
归一为标准形态，并打上实体类型标签。

设计原则：
- 纯正则 + 规则，不依赖 LLM，无 AI 环境依旧生效（入库与查询均纯本地计算）。
- 入库与查询共用本模块，保证两侧归一化口径一致——否则会出现「入库归一为 A、
  查询归一为 B」导致精确匹配查空的口径失真。
- 仅对真实 is_id 列的值做归一与类型判定，绝不臆造实体（不在非标识列里扫描抽取）。
"""
import re
from functools import lru_cache

# 实体类型标签（写入 entities.entity_type）
TYPE_MAC = "mac"          # 网卡 / 蓝牙 MAC 地址
TYPE_PHONE = "phone"      # 手机号 / 电话
TYPE_IDCARD = "idcard"    # 身份证号
TYPE_IMEI = "imei"        # 设备 IMEI
TYPE_EMAIL = "email"      # 邮箱
TYPE_ACCOUNT = "account"  # 账号（QQ / 微信 / 支付宝 / uid 等通用标识）

# ---- 预编译正则 ----
# MAC：冒号 / 横杠 / 空白 分隔的 6 组 2 hex（已去空白形态）
_RE_MAC_SEP = re.compile(r'^[0-9a-fA-F]{2}(?:[:\-][0-9a-fA-F]{2}){5}$')
# Cisco 点分 4.4.4 形态，如 001a.2b3c.4d5e
_RE_MAC_DOT4 = re.compile(r'^[0-9a-fA-F]{4}(?:\.[0-9a-fA-F]{4}){2}$')
# 邮箱
_RE_EMAIL = re.compile(r'^[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}$')
# 身份证：18 位（17 数字 + 末位 数字/X）
_RE_IDCARD = re.compile(r'^\d{17}[\dXx]$')
# 中国大陆手机号：1[3-9] 开头 11 位
_RE_MOBILE = re.compile(r'^1[3-9]\d{9}$')
# IMEI：15 位纯数字
_RE_IMEI = re.compile(r'^\d{15}$')


def _digits(s: str) -> str:
    return re.sub(r'\D', '', s)


def normalize_mac(v: str) -> str:
    """MAC 归一：提取 hex 字符 → 小写 → 无分隔符。
    00:1A:2B:3C:4D:5E / 00-1A-2B-3C-4D-5E / 001a.2b3c.4d5e / 001A2B3C4D5E
    → 001a2b3c4d5e。非 12 hex 返回空串（调用方据此回退通用归一）。"""
    hx = re.sub(r'[^0-9a-fA-F]', '', v).lower()
    return hx if len(hx) == 12 else ""


def normalize_phone(v: str) -> str:
    """电话归一：提取数字；剥离 0086 / 86 国际前缀。"""
    d = _digits(v)
    if d.startswith('0086'):
        d = d[4:]
    elif d.startswith('86') and len(d) > 11:
        d = d[2:]
    return d


def normalize_idcard(v: str) -> str:
    """身份证归一：保留数字与末位 X（X 大写），去除空格 / 横杠。"""
    s = str(v).upper()
    return ''.join(ch for ch in s if ch.isdigit() or ch == 'X')


def normalize_email(v: str) -> str:
    return re.sub(r'\s+', '', v).lower()


def normalize_account(v: str) -> str:
    """账号 / 通用标识归一：小写 + 去全部空白（QQ / 微信 / 支付宝 / uid 等）。
    与历史 _norm_entity 行为一致，保证无类型特征的值零回归。"""
    return re.sub(r'\s+', '', str(v if v is not None else "")).strip().lower()


@lru_cache(maxsize=200000)
def normalize_entity(value, hint: str = ""):
    """把实体标识值归一化并判定类型。

    返回 (value_norm, entity_type)；空值返回 ("", "")。
    hint：列名 / 中文名线索（含 mac / 身份证 / 手机号 等关键词可辅助分类）。
    判定优先级：值形态正则 > 列名提示 > 通用账号归一。

    LRU 缓存：本函数为纯函数，而聊天收发账号/群号等标识列同一值在百万行里重复
    上万次（实测 10 万次调用 0.74s，多为重复正则链匹配）；命中缓存后重复值零正则。
    """
    raw = str(value if value is not None else "").strip()
    if not raw:
        return "", ""
    hint_l = (hint or "").lower()

    # 1) MAC：带分隔符形态直接认；无分隔符但列名提示为 mac 且恰 12 hex 也认
    compact = re.sub(r'\s+', '', raw)
    if _RE_MAC_SEP.match(compact) or _RE_MAC_DOT4.match(compact):
        nv = normalize_mac(raw)
        if nv:
            return nv, TYPE_MAC
    if 'mac' in hint_l:
        nv = normalize_mac(raw)
        if nv:
            return nv, TYPE_MAC

    # 2) 邮箱
    if '@' in raw and _RE_EMAIL.match(compact):
        return normalize_email(raw), TYPE_EMAIL

    # 3) 身份证（18 位，末位可 X）
    idc = normalize_idcard(raw)
    if _RE_IDCARD.match(idc):
        return idc, TYPE_IDCARD

    # 4) 手机号：剥前缀后为大陆 11 位手机；或列名提示为电话且位数合理（座机）
    ph = normalize_phone(raw)
    if _RE_MOBILE.match(ph):
        return ph, TYPE_PHONE
    if ph and any(k in hint for k in ('电话', '手机', '号码')) and 7 <= len(ph) <= 15:
        return ph, TYPE_PHONE

    # 5) IMEI：15 位纯数字（列名提示，或裸 15 位数字）
    dig = _digits(raw)
    if _RE_IMEI.match(dig) and ('imei' in hint_l or raw.isdigit()):
        return dig, TYPE_IMEI

    # 6) 通用账号（QQ / 微信 / 支付宝 / uid 等）：小写 + 去空白
    return normalize_account(raw), TYPE_ACCOUNT
