"""黑话词典加载与释义查询（从 autonomous_agent.py 迁出）。

跑批主链路（AutonomousAnalyzer 八阶段）退役后，autonomous_agent.py 计划整体
删除；但黑话词典能力仍被两条活链路消费：
  - bridge kbSearch（bcp_bridge.py `_kb_slang_hits`）：按词/释义匹配词典；
  - analyzer.py：构造方向关键词时注入 slang_dicts。
故连同 `_dict_type_name` 帮助函数一起迁入本模块，接口与原实现逐字一致，
消费方仅需把 import 来源从 engine.autonomous_agent 换成 engine.slang。

双格式词典（与原口径一致）：
  1) 结构化 slang_dict.json（优先）：{keyword,category,meaning,variants}，
     keyword+variants 展开为检索词、meaning 建释义表（供 slang_meaning 注入 LLM）；
  2) *.txt（回退，主力维护格式）：每行一词，支持『词<TAB>释义』，# 注释；
     类型名取首行注释（# xx类黑话）回退文件名 stem。
带进程级缓存：json 与 txt 任一 mtime 变化才重读，避免每任务重复读盘。
"""
import json
import logging
import re

from config import SLANG_DIR, SLANG_JSON
from engine.storage import norm_for_search as _norm_for_search

logger = logging.getLogger(__name__)

# 黑话词典库进程级缓存：(目录 mtime 戳, 加载结果)
_SLANG_CACHE_STAMP = None
_SLANG_CACHE_DICT: dict = {}
# 黑话释义缓存：归一化词 -> 业务释义（keyword 与 variants 同释义）。供 LLM 语义识别注入。
_SLANG_CACHE_MEANING: dict = {}


def slang_meaning(word: str) -> str:
    """取黑话词的业务释义（无则空串）。命中的核心词把『词=释义』注入 LLM，
    让模型真正理解暗语语义（如『上分=给博彩账户充值』）。无 AI 环境不调用，零成本。"""
    if not word:
        return ""
    return _SLANG_CACHE_MEANING.get(_norm_for_search(word) or word, "")


def _dict_type_name(fallback_stem: str, header_line: str) -> str:
    """黑话词典类型名：优先取首行注释（形如 `# 赌博类黑话...`），回退文件名 stem。

    不依赖文件名可根治「文件名编码损坏(mojibake) → 类型名错乱 → _match_slang_types /
    模板 @引用 全部静默失效」的问题：即使文件名再次乱码，只要首行注释正确仍能取到正确类型名。"""
    m = re.match(r"^#\s*([^（(]+)", (header_line or "").strip())
    if not m:
        return fallback_stem
    name = re.sub(r"(?:类?黑话|黑灰产|词库|词典)+$", "", m.group(1).strip()).strip()
    if not name or not re.fullmatch(r"[\w\u4e00-\u9fff-]{1,32}", name):
        return fallback_stem
    if name != fallback_stem:
        logger.info(f"黑话词典类型名取自首行注释: {name}（文件名 stem 为 {fallback_stem}）")
    return name


def load_slang_dicts() -> dict:
    """加载黑话词典库（slang_dicts 目录）：{类型名: [黑话词, ...]}。

    双格式：优先读结构化 slang_dict.json（{keyword,category,meaning,variants}），
    把 keyword+variants 展开为检索词、meaning 建释义表（供 slang_meaning 注入 LLM）；
    缺失/解析失败回退读 *.txt（旧纯词格式，每行一词、# 注释，类型名取首行注释或文件名 stem）。
    返回结构对消费方完全兼容（仍是 {类型名: [词]}），variants 自动并入词表扩大召回。
    带进程级缓存：json 与 txt 任一 mtime 变化才重读，避免每任务重复读盘。"""
    global _SLANG_CACHE_STAMP
    global _SLANG_CACHE_DICT
    global _SLANG_CACHE_MEANING
    # 缓存戳同时覆盖 slang_dict.json 与 *.txt，任一变更都触发重读
    stamp = None
    if SLANG_DIR.exists():
        try:
            stamps = [f.stat().st_mtime_ns for f in SLANG_DIR.glob("*.txt")]
            if SLANG_JSON.exists():
                stamps.append(SLANG_JSON.stat().st_mtime_ns)
            stamp = max(stamps, default=0)
        except Exception:
            stamp = None
    if stamp is not None and _SLANG_CACHE_STAMP == stamp:
        return _SLANG_CACHE_DICT
    result = {}
    meaning_map = {}  # 归一化词 -> 业务释义（keyword 与 variants 同释义）

    def _add_words(cat: str, words: list):
        if cat not in result:
            result[cat] = []
        seen = set(result[cat])
        for w in words:
            if w and w not in seen:
                result[cat].append(w)
                seen.add(w)

    # 1) 结构化词典 slang_dict.json（优先）：keyword+variants 展开为检索词，meaning 建释义表
    if SLANG_JSON.exists():
        try:
            data = json.loads(SLANG_JSON.read_text(encoding="utf-8"))
            n = 0
            for e in data or []:
                if not isinstance(e, dict):
                    continue
                kw = str(e.get("keyword", "")).strip()
                cat = str(e.get("category", "")).strip() or "未分类"
                if not kw:
                    continue
                meaning = str(e.get("meaning", "")).strip()
                variants = [str(v).strip() for v in (e.get("variants") or []) if str(v).strip()]
                _add_words(cat, [kw] + variants)
                if meaning:
                    for w in [kw] + variants:
                        meaning_map.setdefault(_norm_for_search(w) or w, meaning)
                n += 1
            logger.info(f"加载结构化黑话词典 {SLANG_JSON.name}: {n} 条，释义 {len(meaning_map)} 条")
        except Exception as e:
            logger.warning(f"解析黑话词典 {SLANG_JSON.name} 失败，回退 txt: {e}")

    # 2) *.txt（主力维护格式，向后兼容）：支持『词<TAB>释义』，无释义为纯词。
    #    类型名取首行注释（# xx类黑话）回退文件名 stem。txt 释义与 JSON 共享同一释义表，
    #    JSON 已有的释义优先（setdefault 不覆盖），故 txt 中与 JSON 同词自动继承释义（B）。
    if SLANG_DIR.exists():
        for f in sorted(SLANG_DIR.glob("*.txt")):
            try:
                text = f.read_text(encoding="utf-8", errors="ignore")
            except Exception as e:
                logger.warning(f"读取黑话词典 {f.name} 失败: {e}")
                continue
            words, header = [], ""
            for line in text.splitlines():
                raw = line.strip()
                if not raw:
                    continue
                if raw.startswith("#"):
                    if not header:
                        header = raw          # 首个注释行即类型名来源
                    continue
                parts = raw.split("\t", 1)    # A: 支持『词<TAB>释义』，无 tab 即纯词
                w = parts[0].strip()
                if not w:
                    continue
                words.append(w)
                if len(parts) == 2 and parts[1].strip():
                    meaning_map.setdefault(_norm_for_search(w) or w, parts[1].strip())
            if words:
                tname = _dict_type_name(f.stem, header)
                _add_words(tname, words)
                # C: 类型名容错告警——注释无法解析/命名不规范时提醒，避免整份 txt 匹配不到方向而静默失效
                if header and tname == f.stem:
                    logger.warning(
                        f"黑话词典 {f.name} 首行注释未能解析出类型名（需形如 '# 网络赌博类黑话'），"
                        f"已回退用文件名 '{tname}'，可能匹配不到分析方向")
                elif not re.fullmatch(r"[\w\u4e00-\u9fff-]{1,32}", tname or ""):
                    logger.warning(f"黑话词典 {f.name} 类型名 '{tname}' 不规范，可能匹配不到分析方向")
    _SLANG_CACHE_MEANING.clear()
    _SLANG_CACHE_MEANING.update(meaning_map)
    _SLANG_CACHE_STAMP, _SLANG_CACHE_DICT = stamp, result
    return result
