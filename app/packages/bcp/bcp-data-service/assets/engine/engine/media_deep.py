# -*- coding: utf-8 -*-
"""单条媒体的「深度分析」：把一段视频的两条信息合成一段文字。

视频里能取的东西有两层，缺一层就丢一半信息：

· **音轨** —— 谁在说什么、背景里有什么声音。交给 ``media_asr``（SenseVoice）。
· **画面** —— 场景、人物、物品、屏幕上照出来的字。交给 ``media_vision`` 抽帧描述。

两条结果都写进 ``media_texts`` 的同一行（``rel_key`` 是主键，一条媒体只占
一行），用「画面：/音轨：」分段。这样下游（研判链、图谱、报告）拿到的仍然
是一句话的正文，不必知道它来自哪一层，也不会因为一处失败就没有输出。

**任何一层不可用都只降级、不报错**：没配视觉模型就只有音轨文字，视觉模型
超时就保留画面以外的部分。视频是懒加载的（``lazy=1``），分析前先按需解压，
解不出来就说清是「原始包缺失」而不是「模型失败」。
"""

from __future__ import annotations

import logging
import os
import re
import time
from pathlib import Path

logger = logging.getLogger(__name__)


def _local_path(conn, task_id: str, local: str) -> str:
    """拿到本地绝对路径；懒加载视频按需解压。取不到返回空串。"""
    from engine import media_store

    rel = str(local or "").strip().replace("\\", "/").lstrip("/")
    if not rel:
        return ""
    target = media_store.media_root(task_id) / rel.replace("/", os.sep)
    if target.is_file() and target.stat().st_size > 0:
        return str(target)
    try:
        return media_store.materialize(conn, task_id, rel)
    except Exception as exc:  # noqa: BLE001
        logger.warning("视频解压失败 %s: %s", rel, exc)
        return ""


def _compose(vis: dict, asr: dict) -> tuple[str, str, str]:
    """把两层结果合成 ``(正文, 状态, 说明)``。"""
    parts: list[str] = []
    problems: list[str] = []
    seen = False

    vis_text = (vis.get("text") or "").strip()
    if vis_text:
        parts.append(f"画面：{vis_text}")
        seen = True
    elif vis.get("detail"):
        problems.append(f"画面未识别（{vis['detail']}）")

    asr_text = (asr.get("text") or "").strip()
    # 识别模型对静音/极短片段会吐出单个标点（实测有整条只剩「.」的情况）。
    # 那不是内容，当成「没转写出文字」，否则正文里会出现一句「音轨：.」。
    if asr_text and not re.sub(r"[\W_]+", "", asr_text):
        asr_text = ""
    if asr_text:
        parts.append(f"音轨：{asr_text}")
        seen = True
    elif asr.get("detail"):
        problems.append(f"音轨未转写（{asr['detail']}）")

    body = "\n".join(parts)
    if body:
        return body, "ok", "；".join(problems)
    # 两层都没文字：能确认是「本来就是空的」（静音视频 / 纯色画面）就标
    # empty，否则是真失败，让用户能重试。
    both_blank = (vis.get("status") in ("empty", None)) and (asr.get("status") in ("empty", None))
    return "", ("empty" if both_blank else "error"), "；".join(problems) or "没有可提取的内容"


def _engine_tag(vis: dict, asr: dict) -> str:
    from engine import media_asr, media_vision

    tag = []
    if (vis.get("text") or "").strip():
        tag.append(media_vision.model_label())
    if (asr.get("text") or "").strip():
        tag.append(media_asr.model_label())
    return "+".join(tag) or "deep"


def _save(conn, rel_key: str, body: str, status: str, detail: str,
          engine: str, duration: float, elapsed_ms: int) -> None:
    try:
        conn.execute(
            "INSERT OR REPLACE INTO media_texts"
            "(rel_key, text, lang, duration, engine, status, detail, elapsed_ms, updated_at) "
            "VALUES (?,?,?,?,?,?,?,?, datetime('now'))",
            (str(rel_key).lower(), body, "", float(duration or 0.0),
             engine[:60], status, (detail or "")[:300], int(elapsed_ms or 0)),
        )
    except Exception as exc:  # noqa: BLE001
        logger.warning("深度分析入库失败 %s: %s", rel_key, exc)


def analyze_video(conn, task_id: str, rel_key: str, local: str, frames: int = 4) -> dict:
    """视频：音轨转写 + 抽帧描述，合并入库。永不抛异常。"""
    from engine import media_asr, media_video, media_vision

    started = time.time()
    path = _local_path(conn, task_id, local)
    if not path:
        return {"status": "error", "text": "", "detail": "媒体文件不在本地（原始包缺失）",
                "elapsed_ms": 0}

    # 先探一下能不能解。采集包里大量 `fragmentvideo_*.mov` 是录制过程中的
    # 分片碎片，没有完整文件头，解码器直接拒绝。这类标 unsupported 而不是
    # error：换解码器也救不回来，不该每轮批量都重试一遍。
    info = media_video.probe(path) if media_video.available() else {}
    logger.info("视频 %s probe %.2fs %s", rel_key, time.time() - started, info)
    if media_video.available() and (not info or (not info.get("has_audio") and not info.get("width"))):
        detail = "视频无法解码（可能是采集分片或无有效音视频流）"
        elapsed = int((time.time() - started) * 1000)
        _save(conn, rel_key, "", "unsupported", detail, "deep", 0.0, elapsed)
        return {"status": "unsupported", "text": "", "detail": detail, "elapsed_ms": elapsed}

    if media_vision.available()[0]:
        step = time.time()
        try:
            vis = media_vision.describe_video(path, frames=frames)
        except Exception as exc:  # noqa: BLE001
            vis = {"status": "error", "text": "", "detail": f"画面描述失败：{exc}"}
        logger.info("视频 %s 画面 %.2fs status=%s", rel_key, time.time() - step, vis.get("status"))
    else:
        vis = {"status": "error", "text": "", "detail": media_vision.available()[1]}

    step = time.time()
    try:
        asr = media_asr.transcribe_file(path)
    except Exception as exc:  # noqa: BLE001
        asr = {"status": "error", "text": "", "detail": f"音轨转写失败：{exc}"}
    logger.info("视频 %s 音轨 %.2fs status=%s", rel_key, time.time() - step, asr.get("status"))

    body, status, detail = _compose(vis, asr)
    elapsed = int((time.time() - started) * 1000)
    _save(conn, rel_key, body, status, detail, _engine_tag(vis, asr),
          float(asr.get("duration") or 0.0), elapsed)
    if status == "ok":
        logger.info("视频深度分析完成 %s：画面 %d 字 / 音轨 %d 字，耗时 %.1fs",
                    rel_key, len((vis.get("text") or "")),
                    len((asr.get("text") or "")), elapsed / 1000.0)
    return {"status": status, "text": body, "detail": detail, "elapsed_ms": elapsed,
            "vision_text": (vis.get("text") or ""), "audio_text": (asr.get("text") or "")}


def analyze_one(conn, task_id: str, rel_key: str, local: str, kind: str) -> dict:
    """统一入口：视频走两层合成，图片只走画面描述。"""
    if kind == "video":
        return analyze_video(conn, task_id, rel_key, local)
    from engine import media_vision

    return media_vision.describe_one(conn, task_id, rel_key, local, kind)


def analyze_task_videos(conn, task_id: str, limit: int = 0,
                        progress=None, should_stop=None, pause=None) -> dict:
    """批量：把所有视频（含懒加载的）跑一遍深度分析。

    视频解压 + 抽帧 + 转写比语音重得多（单条 5-15 秒），所以**串行**跑：并发
    解压会让同一张盘互相抢 IO，而且 per-key 锁之外还有整包中央目录的读取，
    并行收益远低于图片那类纯网络等待。想要更快只能加机器，不是加线程。

    ``should_stop`` 中途取消；``pause`` 返回 True 时原地等待（不丢队列位置）。
    """
    from engine import media_asr

    media_asr.ensure_schema(conn)
    exts = [e.lower() for e in media_asr.VIDEO_EXTS]
    placeholders = ",".join("?" * len(exts))
    sql = (
        "SELECT f.rel_key, f.local FROM media_files f "
        f"WHERE lower(f.ext) IN ({placeholders}) AND f.size >= 8192 "
        # 只要分析过一次就不再进批量队列（不论成败）：失败的多是静音或碎片，
        # 每批重试一遍会把「分析下 3 条」永远卡在同一批上。要重跑就点那一条。
        "AND NOT EXISTS (SELECT 1 FROM media_texts t WHERE t.rel_key = f.rel_key) "
        "ORDER BY f.size ASC"
    )
    args: list = list(exts)
    if limit > 0:
        sql += " LIMIT ?"
        args.append(int(limit))
    try:
        rows = [(str(r[0]), str(r[1])) for r in conn.execute(sql, args).fetchall()]
    except Exception as exc:  # noqa: BLE001
        logger.warning("收集待分析视频失败: %s", exc)
        return {"total": 0, "done": 0, "ok": 0, "error": 0, "unsupported": 0,
                "detail": str(exc)[:200]}
    stats = {"total": len(rows), "done": 0, "ok": 0, "error": 0, "unsupported": 0, "detail": ""}
    notes: list[str] = []
    for rel_key, local in rows:
        if should_stop is not None and should_stop():
            stats["detail"] = "已取消"
            break
        while pause is not None and pause() and not (should_stop is not None and should_stop()):
            time.sleep(0.4)
        info = analyze_video(conn, task_id, rel_key, local)
        stats["done"] += 1
        status = info.get("status") or "error"
        if status == "ok":
            stats["ok"] += 1
        elif status == "unsupported":
            # 采集分片/无有效流：不算失败，但要让人知道跳过了几条。
            stats["unsupported"] += 1
        else:
            stats["error"] += 1
            if info.get("detail") and len(notes) < 2:
                notes.append(f"{rel_key.rsplit('/', 1)[-1][:16]}：{str(info['detail'])[:60]}")
        try:
            conn.commit()
        except Exception:  # noqa: BLE001
            pass
        if progress is not None:
            try:
                progress(dict(stats))
            except Exception:  # noqa: BLE001
                pass
    stats["detail"] = "；".join(notes) or stats["detail"]
    return stats
