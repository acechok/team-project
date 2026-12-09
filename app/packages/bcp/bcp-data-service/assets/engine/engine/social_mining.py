"""关系挖掘（从 autonomous_agent.py 的 AutonomousAnalyzer._social_mining 迁出）。

跑批主链路退役后该文件计划整体删除，但 bridge 的 networkMining 工具
（bcp_bridge.py `_op_network_mining`）仍以「借实例旁路」的方式消费这段纯统计
逻辑——迁移前它借的是 LLMAnalyzer 的壳，而该方法根本不在那个类上，实际是
ImportError/AttributeError 被吞后恒返回空串的死导入。本模块把它改成
task_id 驱动的模块级纯函数，bridge 直接调用，缺陷随之修复。

两条统计线（与原口径逐字一致，不额外调 LLM）：
  A) 关联人群/疑似团伙圈——据「同一群组聊天/同一记录中多个外部联系人间共现」
     构建 union-find 连通分量，找出联系人间互有联系的群体，供串案/团伙研判；
  B) 深夜异常活跃联系人——按联系人的交互时钟小时直方统计，识别高频集中于
     深夜(22-5点)的异常联系人（悲情夜间工作/飙车/赌博等作息线索）。
刻意把「机主本人号码」从成员里去重，避免『机主↔每个联系人』的星形边把所有人
并成一个巨型连通分量从而丧失同伙细粒度（与桥接逻辑中裁掉泛化标识符同理）。
"""
import collections
import json
import logging
import re
import sqlite3

from config import (SOCIAL_MIN_CLUSTER_SIZE, SOCIAL_MIN_NIGHT_ITEMS,
                    SOCIAL_MAX_SCAN)
from engine.storage import get_db_path

logger = logging.getLogger(__name__)

# 联系人/通话/短信/群组等含"外部人员"信号的模块
_PERSON_MODULES = {"010400", "010500", "020100", "020200", "020300", "020400",
                   "020500", "020600", "020700", "090200", "090300", "090400"}
# 机主本人号码候选模块
_OWNER_MODULES = {"010100", "010200", "010300", "010500", "110100"}
_PHONE_RE = re.compile(r'\b1[3-9][0-9]{9}\b')
_WXID_RE = re.compile(r'wxid_[0-9a-zA-Z]+')
_TIME_RE = re.compile(r'(?:^|[^0-9])([01]?[0-9]|2[0-3]):[0-5][0-9]')


def social_mining_markdown(task_id: str) -> str:
    """在单一 BCP 包内跑两条纯本地统计线，返回渲染好的 markdown 素材。

    供报告『七、关联人群与活动模式发现』章节如实引用；素材为空返回空串。
    """
    if not task_id:
        return ""
    db_path = get_db_path(task_id)
    if db_path is None or not db_path.exists():
        return ""

    conn = None
    try:
        conn = sqlite3.connect(f"file:{db_path.as_posix()}?mode=ro", uri=True, check_same_thread=False)
        conn.row_factory = sqlite3.Row

        # 0) 机主本人号码
        owner_ids = set()
        for code in _OWNER_MODULES:
            # 流式迭代（不 fetchall）：owner_modules 含聊天大模块，整表加载会 OOM
            for cj in conn.execute("SELECT col_values FROM records WHERE module_code=?",
                                   (code,)):
                try:
                    cv = json.loads(cj["col_values"])
                except Exception:
                    continue
                for v in cv.values():
                    m = re.match(r'\s*(1[3-9][0-9]{9})\s*$', str(v or ""))
                    if m:
                        owner_ids.add(m.group(1))

        def scan_persons(cv):
            out = set()
            if isinstance(cv, dict):
                vals = cv.values()
            elif isinstance(cv, (list, tuple)):
                vals = cv
            else:
                vals = (cv,)
            for v in vals:
                sv = str(v or "")
                for p in (_PHONE_RE, _WXID_RE):
                    for mm in p.finditer(sv):
                        out.add(mm.group(0))
            return out

        # A1 连通分量：同一记录内 ≥2 个"非机主"外部标识符 → 两两建边
        parent = {}

        def find(x):
            parent.setdefault(x, x)
            while parent[x] != x:
                parent[x] = parent[parent[x]]
                x = parent[x]
            return x

        def union(a, b):
            ra, rb = find(a), find(b)
            if ra != rb:
                parent[rb] = ra

        edge_count = collections.Counter()      # frozenset pair -> 出现次数
        member_mods = collections.defaultdict(set)  # id -> 出现的模块
        member_appear = collections.defaultdict(int)  # id -> 记录数
        scanned = 0
        cur = conn.execute(
            "SELECT module_code, col_values FROM records WHERE module_code IN (%s)"
            % ",".join("?" * len(_PERSON_MODULES)), tuple(_PERSON_MODULES))
        for row in cur:
            if (row["col_values"] or "") == "":
                continue
            try:
                cv = json.loads(row["col_values"])
            except Exception:
                continue
            code = row["module_code"]
            ids = scan_persons(cv) - owner_ids
            for i in ids:
                member_appear[i] += 1
                member_mods[i].add(code)
            idsl = list(ids)
            if len(idsl) >= 2:
                for a in range(len(idsl)):
                    for b in range(a + 1, len(idsl)):
                        union(idsl[a], idsl[b])
                        edge_count[frozenset((idsl[a], idsl[b]))] += 1
            scanned += 1
            if scanned >= SOCIAL_MAX_SCAN:
                break

        # 汇总连通分量
        comps = {}
        for i in parent:
            r = find(i)
            comps.setdefault(r, []).append(i)
        clusters = []
        for root, members in comps.items():
            if len(members) < max(2, SOCIAL_MIN_CLUSTER_SIZE):
                continue
            # 该群体内部共现次数 = 群体内成员之间的边权重和
            mset = set(members)
            internal = sum(w for e, w in edge_count.items()
                           if all(x in mset for x in e))
            if internal < 2:
                continue
            # 覆盖模块数 = 群体成员出现过的模块并集
            mods = set()
            for m in members:
                mods |= member_mods.get(m, set())
            clusters.append({"members": members, "size": len(members),
                             "internal": internal, "mods": mods})
        clusters.sort(key=lambda c: (-c["size"], -c["internal"]))

        # B 深夜异常：按时钟小时统计每个联系人的交互分布
        htotal = collections.defaultdict(int)
        hnight = collections.defaultdict(int)
        hhour_hist = collections.defaultdict(collections.Counter)  # id -> {hour:count}
        cur2 = conn.execute(
            "SELECT col_values FROM records WHERE module_code IN (%s)"
            % ",".join("?" * len(_PERSON_MODULES)), tuple(_PERSON_MODULES))
        for row in cur2:
            if (row["col_values"] or "") == "":
                continue
            try:
                cv = json.loads(row["col_values"])
            except Exception:
                continue
            ids = scan_persons(cv) - owner_ids
            if not ids:
                continue
            hour = None
            for v in cv.values():
                tm = _TIME_RE.search(str(v or ""))
                if tm:
                    hour = int(tm.group(1))
                    break
            for i in ids:
                htotal[i] += 1
                if hour is not None:
                    hhour_hist[i][hour] += 1
                    if hour >= 22 or hour < 5:
                        hnight[i] += 1
        night_anom = []
        for i, tot in htotal.items():
            if tot < max(2, SOCIAL_MIN_NIGHT_ITEMS):
                continue
            nites = hnight.get(i, 0)
            ratio = nites / tot
            # 深夜占比高 且 深夜交互绝对量≥2，才视为异常活跃（避免一两跳噪声）
            if ratio >= 0.6 and nites >= 2:
                hist = hhour_hist.get(i)
                peak = max(hist, key=hist.get) if hist else -1
                night_anom.append((i, tot, ratio, nites, peak))
        night_anom.sort(key=lambda x: (-x[2], -x[3]))

        # 组装 markdown 素材
        parts = []
        if clusters:
            cl = ["## 关联人群（疑似团伙圈）——据同一群组聊天/多联系人共现聚合，仅供报告『七、关联人群与活动模式发现』引用"]
            for idx, c in enumerate(clusters[:5], 1):
                mods_s = "、".join(sorted(c["mods"])[:4])
                members_s = "、".join(c["members"][:8])
                more = f" 等{c['size']}人" if c["size"] > 8 else ""
                cl.append(f"- 关联人群#{idx}（成员 {c['size']} 人，相互共现 {c['internal']} 次）：{members_s}{more}")
                cl.append(f"  覆盖模块：{mods_s}")
            parts.append("\n".join(cl))
        if night_anom:
            na = ["## 深夜异常活跃联系人——按联系人交互时钟分布识别，仅供报告『七、关联人群与活动模式发现』引用"]
            for idx, (i, tot, ratio, nites, peak) in enumerate(night_anom[:5], 1):
                na.append(f"- {i}：共交互 {tot} 次，其中深夜(22点-5点){nites} 次(占比{ratio:.0%})，峰值时段 {peak}:00")
            parts.append("\n".join(na))
        return ("\n\n" + "\n\n".join(parts)) if parts else ""
    except Exception as e:
        logger.warning(f"关系挖掘失败: {e}")
        return ""
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass
