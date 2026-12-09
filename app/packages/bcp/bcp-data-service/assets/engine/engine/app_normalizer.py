# -*- coding: utf-8 -*-
"""BCP 应用归一化器（复刻 + 适配火眼 GoldenEyes V4 流程）。

七级判定链（按可信度降序，任一级命中即返回；任何一级异常只降级不抛出）：

  1. 冲突码拦截     CONFLICT_APP_CODES 中的码跳过全局字典（防跨厂家误标），
                    仅走厂家作用域（3/6 级）+ 兜底——与现有 chat_app_name 一致。
  2. 静态字典       gab_dict.app_name —— 跨厂家一致码，最高可信。
  3. 厂家记忆       app_registry.lookup(mc, code) —— 已学习的 (厂家,码)→名。
  4. 按码查 bcpapp  bcpapp.json（2416 条）按 BcpApp 字符串精确命中。
  5. 按应用名归一   应用名标准化后查 Name 反向索引 —— 跨厂家归并核心：
                    厂家 A 码 X = 厂家 B 码 Y，只要应用名相同就归并到同一 BcpApp。
  6. 本包内容计分   store._resolve_app_label_ex —— 现有逻辑，高置信回写记忆。
  7. 兜底           disp_name = app_name or "应用 {code}"，分类 other。

输出 NormalizedApp 结构，source 字段标明命中层级，供 app_norm 表审计与聚合。
本模块**不改**现有 chat_app_name 行为——第一期零回归，结果供落库分析用。
"""
import json
import logging
import os
import threading
from dataclasses import dataclass, field, asdict
from typing import Optional

from gab_dict import app_name, CONFLICT_APP_CODES
from app_class import (
    icon_for_class, classify_by_name, norm_name, build_name_index,
    DEFAULT_APP_CLASS, DEFAULT_ICON,
)

logger = logging.getLogger(__name__)

ENGINE_DIR = os.path.dirname(os.path.abspath(__file__))
BCPAPP_PATH = os.path.join(ENGINE_DIR, "bcpapp.json")

# bcpapp.json 懒加载缓存（进程内）。损坏时回退空字典，绝不拖垮调用链。
_bcpapp_cache: Optional[dict] = None
_name_index_cache: Optional[dict] = None
_cache_lock = threading.Lock()


@dataclass
class NormalizedApp:
    app_code: str
    bcp_app: Optional[int] = None       # 归一化统一码（命中 bcpapp 时）
    disp_name: str = ""                 # 最终显示名
    app_class: int = DEFAULT_APP_CLASS
    icon_name: str = DEFAULT_ICON[0]
    icon_category: str = DEFAULT_ICON[1]
    raw_app_name: str = ""              # 传入的原始应用名（审计用）
    source: str = "fallback"            # static/registry/bcpapp_code/bcpapp_name/score/fallback
    confidence: int = 0                 # 0-100

    def to_dict(self) -> dict:
        return asdict(self)

    def update(self, **kwargs):
        """dict 风格批量赋值，便于判定链逐层级覆盖。"""
        for k, v in kwargs.items():
            if hasattr(self, k):
                setattr(self, k, v)
        return self


def _load_bcpapp() -> tuple:
    """懒加载 bcpapp.json + 构建应用名反向索引。返回 (bcpapp_dict, name_index)。
    文件缺失/损坏返回 ({}, {}) 并告警。"""
    global _bcpapp_cache, _name_index_cache
    if _bcpapp_cache is not None:
        return _bcpapp_cache, _name_index_cache
    with _cache_lock:
        if _bcpapp_cache is not None:
            return _bcpapp_cache, _name_index_cache
        try:
            with open(BCPAPP_PATH, "r", encoding="utf-8") as f:
                raw = json.load(f)
            if not isinstance(raw, dict):
                raise ValueError(f"bcpapp.json 顶层非 dict: {type(raw)}")
            # 过滤元数据键（_schema / _note 等以下划线开头）
            clean = {k: v for k, v in raw.items()
                     if not (isinstance(k, str) and k.startswith("_"))}
            _bcpapp_cache = clean
            _name_index_cache = build_name_index(clean)
            logger.info("bcpapp.json 加载: %d 条, name_index %d 键",
                        len(clean), len(_name_index_cache))
        except Exception as e:
            logger.warning("bcpapp.json 加载失败（按空字典继续）: %s", e)
            _bcpapp_cache = {}
            _name_index_cache = {}
    return _bcpapp_cache, _name_index_cache


def reset_cache() -> None:
    """丢弃缓存（测试/手工改 bcpapp.json 后用）。"""
    global _bcpapp_cache, _name_index_cache
    with _cache_lock:
        _bcpapp_cache = None
        _name_index_cache = None


def _pick_icon(app_class: int) -> tuple:
    return icon_for_class(app_class)


def normalize(app_code: str, app_name: str = "",
              manufacturer_code: str = "", store=None) -> NormalizedApp:
    """应用归一化主入口。

    Args:
        app_code: BCP 应用编码（B040006），可能是厂家码或统一码。
        app_name: BCP 行里的原始应用名（C020021/YiY_MC 等），跨厂家归并的关键；
                  无则传 ""，仅按码归一。
        manufacturer_code: G020013 厂家机构码，厂家记忆作用域；无则传 ""。
        store: RecordStore 实例，提供本包内容计分（_resolve_app_label_ex）；
               传 None 则跳过第 3(registry 仍可用) 和第 6 级，用于离线 dry-run。

    Returns:
        NormalizedApp，source 标明命中层级；任何异常都降级为兜底，绝不抛出。
    """
    code = str(app_code or "").strip()
    raw_name = str(app_name or "").strip()
    mc = str(manufacturer_code or "").strip()
    result = NormalizedApp(app_code=code, raw_app_name=raw_name)
    if not code:
        result.disp_name = raw_name or ""
        return result

    bcpapp, name_index = _load_bcpapp()
    # 冲突码：跳过所有全局字典（static/bcpapp_code/bcpapp_name），仅靠厂家作用域。
    skip_global = code in CONFLICT_APP_CODES

    # ── 1. 静态字典（gab_dict.app_name 对冲突码返回原码，天然跳过）──
    if not skip_global:
        try:
            known = app_name(code)
            if known and known != code:
                cls = classify_by_name(known)
                icon = _pick_icon(cls)
                result.update(disp_name=known, app_class=cls,
                               icon_name=icon[0], icon_category=icon[1],
                               source="static", confidence=100)
                return result
        except Exception as e:
            logger.debug("normalize static 级异常（降级）: %s", e)

    # ── 2. 厂家记忆（registry 内部有进程缓存，毫秒级）──
    if mc:
        try:
            from app_registry import lookup
            hit = lookup(mc, code)
            if hit and hit.get("label"):
                label = str(hit.get("label"))
                cls = classify_by_name(label)
                icon = _pick_icon(cls)
                result.update(disp_name=label, app_class=cls,
                               icon_name=icon[0], icon_category=icon[1],
                               source="registry", confidence=90)
                return result
        except Exception as e:
            logger.debug("normalize registry 级异常（降级）: %s", e)

    # ── 3. 按码查 bcpapp.json（key 是 BcpApp 字符串）──
    if not skip_global:
        try:
            rec = bcpapp.get(code)
            if isinstance(rec, dict):
                disp = rec.get("Name") or rec.get("DispName") or code
                bcp_app = rec.get("BcpApp")
                try:
                    bcp_app_int = int(bcp_app) if bcp_app is not None else None
                except (TypeError, ValueError):
                    bcp_app_int = None
                cls = classify_by_name(disp)
                icon = _pick_icon(cls)
                result.update(disp_name=str(disp), bcp_app=bcp_app_int,
                               app_class=cls, icon_name=icon[0],
                               icon_category=icon[1],
                               source="bcpapp_code", confidence=85)
                return result
        except Exception as e:
            logger.debug("normalize bcpapp_code 级异常（降级）: %s", e)

    # ── 4. 按应用名归一（跨厂家归并核心）──
    if not skip_global and raw_name:
        try:
            nk = norm_name(raw_name)
            hits = name_index.get(nk) if nk else None
            if hits:
                # 多命中（同名多 BcpApp，如"淘宝"→4 个）：取最小 BcpApp 作主码，
                # 降置信度；唯一命中高置信。消歧策略保守，不武断。
                bcp_app_int = min(int(x) for x in hits)
                multi = len(hits) > 1
                cls = classify_by_name(raw_name)
                icon = _pick_icon(cls)
                result.update(disp_name=raw_name, bcp_app=bcp_app_int,
                               app_class=cls, icon_name=icon[0],
                               icon_category=icon[1],
                               source="bcpapp_name",
                               confidence=30 if multi else 80)
                return result
            # 应用名未归并到字典，但仍可作显示名 + 推分类（优于兜底"应用 xxx"）
            cls = classify_by_name(raw_name)
            icon = _pick_icon(cls)
            result.update(disp_name=raw_name, app_class=cls,
                           icon_name=icon[0], icon_category=icon[1],
                           source="bcpapp_name", confidence=25)
            return result
        except Exception as e:
            logger.debug("normalize bcpapp_name 级异常（降级）: %s", e)

    # ── 5. 本包内容计分（store 提供；高置信回写厂家记忆，与 chat_app_name 一致）──
    if store is not None:
        try:
            label, strong = store._resolve_app_label_ex(code)
            if label:
                cls = classify_by_name(label)
                icon = _pick_icon(cls)
                conf = min(60 + int(strong or 0) * 5, 95)
                result.update(disp_name=str(label), app_class=cls,
                               icon_name=icon[0], icon_category=icon[1],
                               source="score", confidence=conf)
                if mc:
                    try:
                        from app_registry import learn
                        learn(mc, code, str(label), evidence=str(label),
                              strong_score=int(strong or 0))
                    except Exception:
                        pass
                return result
        except Exception as e:
            logger.debug("normalize score 级异常（降级）: %s", e)

    # ── 6. 兜底 ──
    disp = raw_name or f"应用 {code}"
    cls = classify_by_name(raw_name) if raw_name else DEFAULT_APP_CLASS
    icon = _pick_icon(cls)
    result.update(disp_name=disp, app_class=cls,
                   icon_name=icon[0], icon_category=icon[1],
                   source="fallback", confidence=0)
    return result
