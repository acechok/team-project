"""聊天模块注册表：哪些模块码算「聊天」、各自的会话键/名称字段、方向判定。

为什么要有这张表
----------------
storage.py / bcp_bridge.py / browse.js 里曾有三十多处 ``'020500'``/``'020600'``
硬编码。后果是 030400（抖音等 App 的私信记录）虽然字段形态与 020500 完全同构
（B060002=对方账号、B060005=对方昵称、H040001=正文、J050021=媒体类型），
却在会话树、定位、搜索、摘要里全部缺席——实测 fx_4591ac8c3e 包 2,170 条私信
一条也看不到。模块码只应在这一个文件里出现，其余代码一律问注册表。

实证依据（2026-12-04，6 个真实库）
----------------------------------
* 三个模块的字段语义一致；差异只在「群」多一个群ID(B040017)与群名(B040024)。
* ``H040002``（本地动作）除 01=收 / 02=发 外还会出现 99：撤回、红包、拍了拍、
  入群、火花、打招呼这类**系统提示**。把 99 当「接收」会把提示画成对方说的话，
  所以单列 ``notice``。
* B060002 为空的行，B060004 从未补上过（6 库 0 次命中），所以对方账号**不做**
  备用字段兜底——空就是空，交给未归属统计如实计数。
"""

from typing import NamedTuple

PRIVATE = "private"
GROUP = "group"

# 本地动作码（H040002）
DIR_RECV = "01"
DIR_SEND = "02"
DIR_NOTICE = "99"


class ChatModule(NamedTuple):
    """一个聊天模块的形态描述。"""
    code: str
    kind: str          # PRIVATE / GROUP
    peer_field: str    # 会话键：私聊=对方账号，群聊=群ID
    name_field: str    # 会话标题来源字段
    title: str         # 中文标签（提示词/日志用）


_MODULES = (
    ChatModule("020500", PRIVATE, "B060002", "B060005", "私聊"),
    ChatModule("020600", GROUP, "B040017", "B040024", "群聊"),
    ChatModule("030400", PRIVATE, "B060002", "B060005", "私信"),
)

CHAT_MODULES = {m.code: m for m in _MODULES}
CHAT_CODES = tuple(m.code for m in _MODULES)
CHAT_BY_KIND = {
    PRIVATE: tuple(m.code for m in _MODULES if m.kind == PRIVATE),
    GROUP: tuple(m.code for m in _MODULES if m.kind == GROUP),
}
CHAT_VERSION = "v1"

# ---- SQL 片段（模块码只在上面出现一次，下面全部派生） -----------------------
CHAT_SQL = "(" + ",".join(f"'{c}'" for c in CHAT_CODES) + ")"
PRIVATE_SQL = "(" + ",".join(f"'{c}'" for c in CHAT_BY_KIND[PRIVATE]) + ")"
GROUP_SQL = "(" + ",".join(f"'{c}'" for c in CHAT_BY_KIND[GROUP]) + ")"
CHAT_WHERE = "module_code IN " + CHAT_SQL
PRIVATE_WHERE = "module_code IN " + PRIVATE_SQL
GROUP_WHERE = "module_code IN " + GROUP_SQL


def _ph(items):
    """占位符列表 ``(?,?,...)``：给 ``module_code IN {...}`` 这类按模块过滤的 SQL 用。"""
    return "(" + ",".join("?" for _ in items) + ")"


def is_chat(module_code) -> bool:
    return str(module_code or "") in CHAT_MODULES


def kind_of(module_code) -> str:
    """'private' / 'group'；非聊天模块返回 ''。"""
    m = CHAT_MODULES.get(str(module_code or ""))
    return m.kind if m else ""


def peer_field_of(module_code) -> str:
    """会话键字段名；非聊天模块按私聊口径返回 B060002（调用方应先 is_chat）。"""
    m = CHAT_MODULES.get(str(module_code or ""))
    return m.peer_field if m else "B060002"


def peer_of(cv: dict, module_code) -> str:
    """一条聊天记录的对方账号/群ID（已 strip）。"""
    key = peer_field_of(module_code)
    return str((cv or {}).get(key) or "").strip()


def name_of(cv: dict, module_code) -> str:
    """会话标题的原始来源：私聊=对方昵称，群聊=群名（已 strip，可为空）。"""
    m = CHAT_MODULES.get(str(module_code or ""))
    if m is None:
        return ""
    return str((cv or {}).get(m.name_field) or "").strip()


def direction_of(cv: dict, module_code, my_account: str = "") -> str:
    """一条消息的方向：``sent`` / ``received`` / ``notice``。

    * 群聊：发送者(B060002) == 本机账号 → sent，否则 received；
    * 私聊：H040002 01=收 02=发；
    * 两类模块里 H040002=99 都是系统提示（撤回/红包/拍了拍/入群…），不属于
      任何一方的发言 → notice。调用方必须把它画成中性提示，不能当作对方发言。
    * 采集端合成的系统消息（B060004 以 ``systemmsg_`` 开头）没有真实发送者
      （B060002 空）也没有正文（H040001 空），且不是本机发出（H040002≠02）——
      这种行画成「对方收到的空气泡」是错的，同样归 notice（2026-12-14）。
      四条件同时成立才判，正常带正文的系统消息不受影响。
    """
    cv = cv or {}
    raw = str(cv.get("H040002") or "").strip()
    if raw == DIR_NOTICE:
        return "notice"
    if kind_of(module_code) == GROUP:
        # 采集端合成的系统消息（B060004 以 ``systemmsg_`` 开头）没有真实发送者
        # （B060002 空）也没有正文（H040001 空），H040002 又被误写成 '01'——
        # 这种行画成「对方收到的空气泡」是错的，归 notice（2026-12-14）。
        # 仅群聊分支：私聊 02=本机发出是权威语义，不被前缀覆盖。
        # 四条件同时成立才判，正常带正文的系统消息不受影响。
        body = str(cv.get("H040001") or "").strip()
        sys_acc = str(cv.get("B060004") or "").strip()
        if (raw != DIR_SEND
                and body == ""
                and sys_acc.startswith("systemmsg_")
                and str(cv.get("B060002") or "").strip() == ""):
            return "notice"
        sacc = str(cv.get("B060002") or "").strip()
        mine = str(my_account or cv.get("B040002") or "").strip()
        return "sent" if sacc and mine and sacc == mine else "received"
    return "sent" if raw == DIR_SEND else "received"


def fallback_label(kind: str, peer_account: str) -> str:
    """昵称/群名都拿不到时的诚实标题：写明是兜底，并保留可回查的账号尾号。

    实测（ff67a818）1400036 的 2,657 行私信在行内任何字段都没有对方昵称（陌生人
    私信），1400026 的 1,158 行群聊没有群名——这些不是「忘了取」，是采集端没记。
    应用码跨厂家多义，这里只认码不猜应用名。标题不能编一个人名，只能如实写成
    「对方账号 …」/「群聊 · 尾号 …」。
    """
    acc = str(peer_account or "").strip()
    tail = acc[-4:] if len(acc) > 4 else acc
    if kind == GROUP:
        return f"群聊 · 尾号{tail}" if tail else "群聊 · 未知群ID"
    return f"对方账号 {acc}" if acc else "对方账号未知"
