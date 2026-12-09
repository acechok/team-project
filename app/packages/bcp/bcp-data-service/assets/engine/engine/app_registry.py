# -*- coding: utf-8 -*-
"""App 码厂家知识库（app_code_registry）—— 跨包学习的持久层。

解决的根本问题：BCP（GA/T 1054）统一了容器与字段名，但 B040006（App 类型码）
的**取值语义是各厂家自定义空间**——同一码 1039999 在龙信(MA1QEXTX3)=小红书、
05110896X=快手、397625067=抖音。静态字典必然误标一部分厂家；按包内容判定
(_resolve_app_label) 正确但每个包都要重算。

本模块提供**厂家作用域的记忆**：
- key = (manufacturer_code, app_code)，即「龙信家的 1039999」而不是全局 1039999；
- value = label + 证据（命中信号/样本数） + 时间戳；
- 判定链优先级：静态字典（无冲突码）→ 本厂家记忆 → 包内计分 → 原码；
- 包内计分得出高置信结论后自动回写本厂家记忆，下个同厂家包直接命中。

存储：config.WORK_DIR / app_code_registry.json（单文件、人类可读、可手工修订；
写原子替换，并发写靠进程内锁——bridge 是单进程多线程模型）。
文件损坏时整体放弃（返回空库）并告警，绝不拖垮导入/查询链路。
"""
import json
import logging
import os
import threading
import time
from typing import Optional

logger = logging.getLogger(__name__)

_LOCK = threading.Lock()
_CACHE: Optional[dict] = None  # {manufacturer_code: {app_code: entry}}
_SCHEMA_VERSION = 1

# 计分判定回写的最低置信门槛（强信号计分和）：低于此值不回写，
# 避免把弱结论固化成「记忆」。
LEARN_MIN_STRONG_SCORE = 3


def _registry_path() -> str:
    from config import WORK_DIR
    return os.path.join(str(WORK_DIR), "app_code_registry.json")


def _load() -> dict:
    """读盘（带进程内缓存）；文件不存在/损坏返回 {}。"""
    global _CACHE
    if _CACHE is not None:
        return _CACHE
    path = _registry_path()
    try:
        if not os.path.exists(path):
            _CACHE = {}
            return _CACHE
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        if not isinstance(data, dict) or data.get("_schema") != _SCHEMA_VERSION:
            logger.warning("app_code_registry.json 结构不符（schema=%r），忽略重建",
                           (data or {}).get("_schema") if isinstance(data, dict) else None)
            _CACHE = {}
            return _CACHE
        vendors = data.get("vendors")
        _CACHE = vendors if isinstance(vendors, dict) else {}
    except Exception as e:
        logger.warning("app_code_registry.json 读取失败（忽略，按空库继续）: %s", e)
        _CACHE = {}
    return _CACHE


def _save_locked(vendors: dict) -> None:
    """原子写盘。调用方必须已持有 _LOCK。"""
    path = _registry_path()
    tmp = path + ".tmp"
    payload = {
        "_schema": _SCHEMA_VERSION,
        "_note": "厂家作用域 App 码映射。key=G020013 厂家机构码，value={app_code: entry}。"
                 "entry.label 判定名 / entry.evidence 证据摘要 / entry.learned_at ISO 时间。"
                 "可手工修订；删除某个 entry 即回退为按包自动判定。",
        "vendors": vendors,
    }
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=1)
    os.replace(tmp, path)


def lookup(manufacturer_code: str, app_code: str) -> Optional[dict]:
    """查某厂家某 App 码的记忆。返回 {label, evidence, learned_at} 或 None。"""
    if not manufacturer_code or not app_code:
        return None
    vendors = _load()
    entry = (vendors.get(str(manufacturer_code)) or {}).get(str(app_code))
    if isinstance(entry, dict) and entry.get("label"):
        return entry
    return None


def learn(manufacturer_code: str, app_code: str, label: str,
          evidence: str = "", strong_score: int = 0) -> bool:
    """回写一条厂家记忆（强信号计分达门槛才落盘）。返回是否真正写入。"""
    if not manufacturer_code or not app_code or not label:
        return False
    if strong_score < LEARN_MIN_STRONG_SCORE:
        return False
    mc, ac = str(manufacturer_code), str(app_code)
    with _LOCK:
        vendors = _load()
        bucket = vendors.setdefault(mc, {})
        prev = bucket.get(ac) or {}
        # 同结论幂等（刷新证据/时间），异结论覆盖（后学优先——新包更新）
        bucket[ac] = {
            "label": label,
            "evidence": evidence or prev.get("evidence") or "",
            "strong_score": int(strong_score),
            "learned_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
        }
        try:
            _save_locked(vendors)
        except Exception as e:
            logger.warning("app_code_registry 写盘失败（本包内存忆不落盘）: %s", e)
            return False
    if prev.get("label") != label:
        logger.info("app_code_registry: %s 的 %s => %s（evidence=%s）",
                    mc, ac, label, evidence or "-")
    return True


def forget(manufacturer_code: str, app_code: str) -> bool:
    """删除一条厂家记忆（人工纠错用）。返回是否删除了条目。"""
    mc, ac = str(manufacturer_code), str(app_code)
    with _LOCK:
        vendors = _load()
        bucket = vendors.get(mc) or {}
        if ac not in bucket:
            return False
        bucket.pop(ac, None)
        if not bucket:
            vendors.pop(mc, None)
        try:
            _save_locked(vendors)
        except Exception as e:
            logger.warning("app_code_registry 删除写盘失败: %s", e)
            return False
    return True


def snapshot() -> dict:
    """全量快照（admin 查看/导出用）。"""
    with _LOCK:
        return json.loads(json.dumps(_load(), ensure_ascii=False))


def reset_cache() -> None:
    """丢弃进程内缓存（测试/手工改文件后用）。"""
    global _CACHE
    with _LOCK:
        _CACHE = None
