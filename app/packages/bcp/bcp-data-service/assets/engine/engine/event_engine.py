"""
跨数据源事件时间窗的共享语汇与渲染层。

历史上这里还有「锚点扩展 → 事件发现」主算法（discover_events），已随
跑批链路退役删除；宿主会话的 event_window（bridge _op_event_window）直接
组合 storage 原语（fetch_window/window_entities），但通道清单、行渲染、
显示名反查仍复用本模块：

- EVENT_CHANNELS / _PER_CHANNEL_LIMIT / _ROWS_SHOWN_PER_CHANNEL / _row_text
  / _display_names / _generic_vals / _fmt_time —— bridge ee.* 消费面。
"""
import json
import logging
from datetime import datetime

from gab_dict import app_name

logger = logging.getLogger(__name__)

# 事件通道：通道名 → 参与串联的模块码（GAB 6位码，与 gab_dict.DATASET_DESC 实测口径一致）
EVENT_CHANNELS = [
    ("聊天", ("020500", "020600", "030400")),   # 私聊/群聊/私信（微信/QQ/抖音私信等）
    ("通话", ("010600",)),
    ("蓝牙", ("080200",)),                       # 蓝牙设备列表/车机连接
    ("定位", ("060200",)),                       # 位置轨迹点
    ("出行", ("060300",)),                       # 行程（火车票等强轨迹证据）
    ("照片GPS", ("090400",)),                    # 照片地理位置
    ("资金", ("070400", "070700", "070800")),    # 支付转账/红包发出/红包接收（电诈场景"聊天→转账"事件链）
]

# 每通道窗口内最多拉取的行数（定位轨迹点多给一些，其余按证据密度配置）
_PER_CHANNEL_LIMIT = {"聊天": 60, "通话": 40, "蓝牙": 40, "定位": 150,
                      "出行": 10, "照片GPS": 30, "资金": 40}

# 注入 prompt 的单事件行数上限（每通道），超过部分计数留痕
_ROWS_SHOWN_PER_CHANNEL = 12


def _row_text(r: dict) -> str:
    """把窗口记录渲染成紧凑可读的一行（供 prompt / 工具返回）。"""
    cv = r.get("col_values") or {}
    m = r.get("module_code") or ""
    # 微信转账内嵌 JSON 必须最先判定：它挂在 020500 聊天正文 H040001 上，
    # 若先走下方聊天分支会整体 return，转账金额/收付方就丢失了。
    # 口径与 storage.extract_money_transfers 一致（H040001 可能双重转义）。
    if m == "020500":
        _h = str(cv.get("H040001") or "")
        if '"amount"' in _h:
            try:
                j = json.loads(_h)
                if not isinstance(j, dict):
                    j = json.loads(str(j))
                if isinstance(j, dict):
                    amt = str(j.get("amount") or "?")
                    sender = str(j.get("senderName") or j.get("senderAccount") or "?")
                    receiver = str(j.get("receiverName") or j.get("receiverAccount") or "?")
                    status = str(j.get("dealStatus") or "")
                    return f"[微信转账] 金额:{amt[:20]} {sender[:20]}→{receiver[:20]} 状态:{status[:20]}"[:150]
            except Exception:
                pass  # JSON 解析失败回退通用聊天渲染
    if m in ("020500", "020600", "030400"):
        # 聊天行有权威字段：App名·对方昵称/群名: 正文
        # app_name 对跨厂商冲突码（1039999 等，见 gab_dict.CONFLICT_APP_CODES）
        # 退回原码——这是正确行为：逐行渲染无库上下文做内容判定（性能考量），
        # 显示「1039999」不误导定性，猜错 App 名才会。冲突码的显示名判定
        # 在平台树/账号链路（storage.chat_app_name 按包计分）完成。
        app = app_name(cv.get("B040006"))
        peer = str(cv.get("B060005") or cv.get("B040024") or cv.get("B060002") or "").strip()
        body = str(cv.get("H040001") or "").strip()
        head = app + (f"·{peer}" if peer else "")
        text = (head + ": " if head else "") + (body[:100] if body else _generic_vals(cv, 3))
        return text[:150]
    if m in ("070400", "070700", "070800"):
        # 资金行：金额/对方/状态是叙事核心，优先渲染权威字段
        kind = {"070400": "转账", "070700": "红包发出", "070800": "红包接收"}.get(m, "资金")
        parts = [f"[{kind}]"]
        # 金额字段按各模块实测口径：070400=价格/PRICE，070700/070800=红包金额相关
        for key in ("PRICE", "PRICE_" , "AMOUNT", "MONEY", "RED_ENVELOPES_MONEY"):
            v = str(cv.get(key) or "").strip()
            if v:
                parts.append(f"金额:{v[:20]}")
                break
        peer = str(cv.get("OTHER_ACCOUNT") or cv.get("RECEIVE_USER")
                   or cv.get("SEND_USER") or cv.get("RECEIVER")
                   or cv.get("B010001") or "").strip()
        if peer:
            parts.append(f"对方:{peer[:30]}")
        desc = str(cv.get("DETAIL") or cv.get("STATUS") or cv.get("TITLE")
                   or cv.get("REMARKS") or "").strip()
        if desc:
            parts.append(desc[:60])
        if len(parts) > 1:
            return " ".join(parts)[:150]
        return f"[{kind}] " + _generic_vals(cv, 4)
    return _generic_vals(cv, 4)


def _generic_vals(cv: dict, n: int = 4, width: int = 150) -> str:
    """通用渲染：取前 n 个非空字段值竖线拼接（无列名语义时保底可读）。"""
    parts = []
    for v in cv.values():
        s = str(v).strip()
        if not s:
            continue
        parts.append(s[:40])
        if len(parts) >= n:
            break
    return " | ".join(parts)[:width]


def _fmt_time(ts: float) -> str:
    try:
        return datetime.fromtimestamp(ts).strftime("%Y-%m-%d %H:%M")
    except Exception:
        return ""


def _display_names(channels: dict) -> dict:
    """从窗口行的聊天字段反查「归一化实体值 → 原始显示名 + 昵称」。

    归一化值（wx_12345678）适合机器比对，报告里民警看到的是"W老师"——
    这里把两者接起来：扫描窗口行 col_values 的账号/昵称字段，登记
    norm → (原始写法, 昵称)。供 cross_entities 渲染用。"""
    ACCT_KEYS = ("B060002", "B060001", "B040017", "B040002")   # 对方账号/账号/群ID/本机账号
    NICK_KEYS = ("B060005", "B040024")                          # 昵称/群名
    out: dict[str, dict] = {}
    for rows in channels.values():
        for r in rows:
            cv = r.get("col_values") or {}
            from engine.storage import normalize_entity
            for k in ACCT_KEYS:
                v = str(cv.get(k) or "").strip()
                if not v:
                    continue
                try:
                    nv, _t = normalize_entity(v)
                except Exception:
                    nv = v.lower()
                if not nv:
                    continue
                e = out.setdefault(nv, {"raw": v, "nick": ""})
                if e["raw"] == nv:      # 归一化没改动 → 原样即最佳显示
                    e["raw"] = v
                nick = ""
                for nk in NICK_KEYS:
                    nick = str(cv.get(nk) or "").strip()
                    if nick:
                        break
                if nick and not e["nick"]:
                    e["nick"] = nick
    return out
