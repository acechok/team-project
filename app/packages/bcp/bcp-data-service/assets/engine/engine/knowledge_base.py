"""研判知识库：把 backend/knowledge/ 下的标准分析报告（.md/.txt）切片，
存到【全局】knowledge.db，分析聊天时按关键词重叠度检索相关片段注入 prompt，
辅助 AI 理解隐晦表达。

设计要点：
- 全局共享：报告是通用研判知识，不随任务重复建库。
- 内容签名（文件 mtime 哈希）驱动增量：knowledge/ 未变则复用，改文件即自动重建。
- 检索：字符二元组重叠度打分（纯本地计算，零外部依赖），绝不崩溃。
- 线程安全：conn 加锁。"""
import hashlib
import logging
import re
import sqlite3
import threading
from pathlib import Path

from config import (
    KNOWLEDGE_ENABLED, KNOWLEDGE_DIR, KNOWLEDGE_DB, KNOWLEDGE_TOPK, KNOWLEDGE_MAX_CHARS,
)

logger = logging.getLogger(__name__)

_lock = threading.Lock()
_conn: sqlite3.Connection = None
_sig: str = None          # 当前库对应的内容签名；未变则不重建

_EXTS = (".md", ".txt")


def _chunks_from_dir():
    """读 knowledge/ 下所有 .md/.txt → 按空行切段，返回 (chunks, signature)。
    chunks: [(source_file, title, text), ...]。signature 随文件内容/mtime 变化。"""
    KNOWLEDGE_DIR.mkdir(parents=True, exist_ok=True)
    chunks = []
    sig = hashlib.md5()
    try:
        files = sorted(p for p in KNOWLEDGE_DIR.iterdir() if p.suffix.lower() in _EXTS)
    except Exception as e:
        logger.warning(f"知识库目录读取失败 {KNOWLEDGE_DIR}: {e}")
        return chunks, "empty"
    for p in files:
        try:
            txt = p.read_text(encoding="utf-8", errors="ignore")
            sig.update(p.name.encode("utf-8"))
            sig.update(str(p.stat().st_mtime_ns).encode())
            sig.update(txt.encode("utf-8"))
        except Exception as e:
            logger.warning(f"读取知识文件失败 {p.name}: {e}")
            continue
        title = p.stem
        for block in re.split(r"\n\s*\n", txt):
            block = block.strip()
            if len(block) < 4:
                continue
            # 段内首个 # 标题作为子标题，便于注入时标明出处
            m = re.search(r"^#+\s*(.+)$", block, re.M)
            sub = m.group(1).strip()[:40] if m else title
            # 超长段硬切（无重叠），单段不超过 900 字，避免单条过大
            for i in range(0, len(block), 900):
                piece = block[i:i + 900].strip()
                if piece:
                    chunks.append((p.name, sub, piece))
    if not chunks:
        sig.update(b"empty")
    return chunks, sig.hexdigest()


def _open_conn():
    global _conn
    if _conn is not None:
        return
    KNOWLEDGE_DB.parent.mkdir(parents=True, exist_ok=True)
    _conn = sqlite3.connect(str(KNOWLEDGE_DB), check_same_thread=False)
    _conn.execute("CREATE TABLE IF NOT EXISTS knowledge_chunks("
                  "id TEXT, source TEXT, title TEXT, chunk_text TEXT)")


def build(force: bool = False):
    """（重新）构建知识库。内容未变则空转复用。可安全重复调用。"""
    global _sig
    if not KNOWLEDGE_ENABLED:
        return
    chunks, sig = _chunks_from_dir()
    with _lock:
        if not force and _sig == sig:
            return
        _open_conn()
        _conn.execute("DELETE FROM knowledge_chunks")
        rows = []
        for source, title, text in chunks:
            cid = hashlib.md5(f"{source}|{text}".encode("utf-8")).hexdigest()[:16]
            rows.append((cid, source, title, text))
        _conn.executemany("INSERT INTO knowledge_chunks VALUES (?,?,?,?)", rows)
        _conn.commit()
        _sig = sig
        logger.info(f"知识库已构建：{len(rows)} 片段")


def _keyword_search(query: str, top_k: int) -> list:
    """降级检索：按字符二元组重叠度给知识片段打分。"""
    if not query or _conn is None:
        return []
    qgrams = set(query[i:i + 2] for i in range(max(0, len(query) - 1)))
    if not qgrams:
        return []
    out = []
    for cid, source, title, text in _conn.execute(
            "SELECT id, source, title, chunk_text FROM knowledge_chunks"):
        tgrams = set(text[i:i + 2] for i in range(max(0, len(text) - 1)))
        overlap = len(qgrams & tgrams)
        if overlap:
            out.append({"id": cid, "source": source, "title": title,
                        "text": text, "score": overlap / max(1, len(qgrams))})
    out.sort(key=lambda x: x["score"], reverse=True)
    return out[:top_k]


def search_knowledge(query: str, top_k: int = None) -> list:
    """检索与 query 最相关的知识片段。返回 [{id,source,title,text,score}]，按相关度降序。
    按字符二元组重叠度打分；知识库未启用/无内容返回 []。"""
    if not KNOWLEDGE_ENABLED or not query:
        return []
    top_k = top_k or KNOWLEDGE_TOPK
    build()
    return _keyword_search(query, top_k)
