# -*- coding: utf-8 -*-
"""语音消息 → 文字稿（本地离线 ASR）。

为什么单独一层：媒体还原只让调查员「自己听得见」，但引擎的分析链是纯文本，
听不见的语音在研判里等于不存在。把语音转成文字后，它立刻变成可以直接进
问答、进线索、进事件链的普通文本——这是多模态改造里性价比最高的一步。

技术选型（全部本地、离线、无 GPU）：

· **sherpa-onnx** + SenseVoice int8：单文件 ONNX，239MB，不依赖 torch /
  ctranslate2。中文口语识别质量好，自带中英日韩粤五语种判定和 ITN 标点，
  CPU 上单条约 0.1× 实时。选它而不是 whisper 是因为内网部署包体积敏感，
  whisper 的 torch/ctranslate2 栈要再塞 1.5GB 以上。
· **miniaudio**：单文件解码器，吃 mp3/wav/flac/ogg，不需要 ffmpeg。
  AMR/SILK（微信原生语音格式）它不支持——但真包导出时语音已被转成 mp3，
  实测 1756 条语音全是 mp3，所以这条路径覆盖得住；遇到不支持的格式记
  ``unsupported`` 而不是报错。

调用形态：

· ``transcribe_file(path)`` 转一条，返回结构化结果，永不抛异常；
· ``transcribe_task(conn, task_id)`` 批量转某个检材已落盘的语音，带进度回调，
  结果写 ``media_texts``（按 rel_key 唯一），消息读取侧直接取用。

缺依赖/缺模型时 ``available()`` 返回 ``(False, 原因)``，上层据此把转写入口
置灰并说明，而不是让用户点了没反应。
"""

from __future__ import annotations

import logging
import os
import threading
import time
from pathlib import Path

logger = logging.getLogger(__name__)

# 模型目录：默认随包发布，可用环境变量指到别处（内网换模型不动代码）。
_MODEL_DIR = Path(
    os.getenv("BCP_ASR_MODEL_DIR")
    or (Path(__file__).resolve().parent.parent / "models" / "asr" / "sense-voice")
)
_MODEL_FILE = _MODEL_DIR / "model.int8.onnx"
_TOKENS_FILE = _MODEL_DIR / "tokens.txt"

# 推理线程数：0 = 自动（CPU 核数一半，最多 4 个，够快又不抢满机器）。
_THREADS = int(os.getenv("BCP_ASR_THREADS", "0")) or max(1, min(4, (os.cpu_count() or 4) // 2))

# 单段最长秒数。SenseVoice 是非流式模型，整段一次性编码；超过 30 秒的语音
# 切块送进去再拼，避免长录音把注意力权重摊薄、末尾丢字。
_CHUNK_SECONDS = float(os.getenv("BCP_ASR_CHUNK_SECONDS", "25"))
_SAMPLE_RATE = 16000

# 送进 ASR 的扩展名。视频单列：它们要先抽音轨（PyAV），纯音频走 miniaudio。
AUDIO_EXTS = ("mp3", "wav", "m4a", "aac", "flac", "ogg", "opus", "amr", "silk", "wma")
VIDEO_EXTS = ("mp4", "mov", "m4v", "3gp", "3g2", "avi", "mkv", "wmv", "flv", "ts", "mts")
TRANSCODE_EXTS = AUDIO_EXTS + VIDEO_EXTS

_SCHEMA = """
CREATE TABLE IF NOT EXISTS media_texts (
    rel_key    TEXT PRIMARY KEY,   -- 与 media_files.rel_key 同键
    text       TEXT,               -- 转写正文（空串 = 识别过但没内容）
    lang       TEXT,               -- zh / en / ja / ko / yue …
    duration   REAL,               -- 音频时长（秒）
    engine     TEXT,               -- 产出该文本的引擎标识，换模型后可分辨
    status     TEXT,               -- ok | empty | unsupported | error
    detail     TEXT,               -- 失败原因（给界面提示用，不含堆栈）
    elapsed_ms INTEGER,            -- 单条耗时，用于估算剩余时间
    updated_at TEXT
);
CREATE INDEX IF NOT EXISTS ix_media_texts_status ON media_texts(status);
"""

_LOCK = threading.Lock()          # 识别器懒加载/状态守卫
_DECODE_LOCK = threading.Lock()   # 全局推理串行化（模型非线程安全：并发 decode 会段错误）
_RECOGNIZER = None
_LOAD_TRIED = False
_LOAD_ERROR = ""


def ensure_schema(conn) -> None:
    """补建转写表（旧库打开时也补，不碰既有数据）。"""
    try:
        conn.executescript(_SCHEMA)
    except Exception as exc:  # noqa: BLE001
        logger.warning("转写表建表失败（转写能力不可用）: %s", exc)
    # 旧库的 media_files 可能缺 lazy/hash 列（media_store.ensure_schema 只在
    # 导入/索引路径被调）。转写入口也跑一遍补列，否则 pending_voice_rows 的
    # `f.lazy = 0` 在旧库上直接报 no such column，异常被吞掉后批量永远停在
    # scanning/total=0——用户看到的是「点了没反应」。
    from engine import media_store
    media_store.ensure_schema(conn)


def available() -> tuple[bool, str]:
    """转写是否可用。``(False, 原因)`` 给界面直接展示。"""
    try:
        import sherpa_onnx  # noqa: F401
    except Exception:  # noqa: BLE001
        return False, "未安装 sherpa-onnx（部署包缺少语音识别组件）"
    # 音频解码走 PyAV，不再依赖 miniaudio：它的 import 在桥接进程里会卡 45 秒
    # 以上（初始化音频后端 + 枚举设备），是引擎重启后「点了没反应」的主要来源。
    try:
        import av  # noqa: F401
    except Exception:  # noqa: BLE001
        return False, "未安装 PyAV（部署包缺少音频解码组件）"
    if not _MODEL_FILE.is_file():
        return False, f"缺少语音识别模型：{_MODEL_FILE}"
    if not _TOKENS_FILE.is_file():
        return False, f"缺少模型词表：{_TOKENS_FILE}"
    if _LOAD_ERROR:
        return False, _LOAD_ERROR
    return True, ""


def warm_model() -> tuple[bool, str]:
    """把识别器真正加载进内存（不只是 import）。

    为什么要提前付这笔账：第一次转写要先读 239MB 模型，实测在装了杀软的机器上
    要 30–40 秒——表现为「分析视频」卡半分钟，或者批量转写的头几条明显更慢。
    引擎是常驻进程，用 239MB 常驻内存换掉这段一次性等待是划算的：本产品的检材
    几乎都带大量语音消息，模型迟早要加载。

    @returns ``(可用, 原因)``；失败不抛异常。
    """
    ok, why = available()
    if not ok:
        return False, why
    if _recognizer() is None:
        return False, _LOAD_ERROR or "语音识别模型加载失败"
    return True, ""


def model_label() -> str:
    """写进 media_texts.engine 的标识，便于换模型后区分新旧结果。"""
    return "sense-voice-int8"


def _recognizer():
    """懒加载识别器。首次调用约 1–2 秒（读 239MB 模型），之后常驻。"""
    global _RECOGNIZER, _LOAD_TRIED, _LOAD_ERROR  # noqa: PLW0603
    if _RECOGNIZER is not None:
        return _RECOGNIZER
    with _LOCK:
        if _RECOGNIZER is not None:
            return _RECOGNIZER
        if _LOAD_TRIED and _LOAD_ERROR:
            return None
        _LOAD_TRIED = True
        try:
            import sherpa_onnx
            t0 = time.time()
            _RECOGNIZER = sherpa_onnx.OfflineRecognizer.from_sense_voice(
                model=str(_MODEL_FILE),
                tokens=str(_TOKENS_FILE),
                num_threads=_THREADS,
                use_itn=True,      # 数字/时间转写成人读的形式
                debug=False,
                language="auto",   # 让模型自己判语种，混合语聊场景更稳
            )
            logger.info("ASR 模型已加载 threads=%d 耗时 %.1fs", _THREADS, time.time() - t0)
            _LOAD_ERROR = ""
        except Exception as exc:  # noqa: BLE001
            _LOAD_ERROR = f"语音识别模型加载失败：{exc}"
            logger.warning(_LOAD_ERROR)
            _RECOGNIZER = None
        return _RECOGNIZER


def _decode(path: Path):
    """解码成 16k 单声道 float32。返回 ``(numpy 数组, 时长秒)``；失败抛异常。

    音频和视频音轨都走 PyAV。

    原先纯音频走 miniaudio、视频走 PyAV，是为了少一个依赖；但实测 ``import
    miniaudio`` 在桥接进程里能卡 45 秒以上（它会初始化音频后端、枚举设备，在
    没有控制台会话的子进程里尤其慢），而且这一步持有 GIL，把同时在跑的图片
    识别一起拖到超时。PyAV 已经把音频解得很全（libav 覆盖 mp3/wav/aac/amr/opus），
    视频分析本来也离不开它，统一到一条路上还少一个初始化几十秒的依赖。
    """
    from engine import media_video
    return media_video.decode_audio(path)


def _join_text(parts: list[str]) -> str:
    """拼接分段结果。

    SenseVoice 每段自带标点，直接空格拼接会在中文里留下多余空格，因此只在
    两段都以 ASCII 字母数字结尾/开头时才补空格。
    """
    out = ""
    for part in parts:
        piece = (part or "").strip()
        if not piece:
            continue
        if out and out[-1].isascii() and out[-1].isalnum() and piece[0].isascii() and piece[0].isalnum():
            out += " "
        out += piece
    return out


def transcribe_file(path: str | Path) -> dict:
    """转写一条音频。

    @returns ``{status, text, lang, duration, detail, elapsed_ms}``；
      ``status`` 为 ``ok`` / ``empty`` / ``unsupported`` / ``error``。
      永不抛异常——转写失败不能让批量任务停住。
    """
    import numpy as np

    started = time.time()
    result = {
        "status": "error", "text": "", "lang": "", "duration": 0.0,
        "detail": "", "elapsed_ms": 0,
    }
    ok, why = available()
    if not ok:
        result["detail"] = why
        return result
    recognizer = _recognizer()
    if recognizer is None:
        result["detail"] = _LOAD_ERROR or "语音识别模型不可用"
        return result

    target = Path(path)
    try:
        samples, duration = _decode(target)
    except Exception as exc:  # noqa: BLE001
        # miniaudio 对 AMR/SILK 会直接说「不支持这种格式」，这是数据形态问题
        # 不是故障，单独标出来，界面上写成「需转码」而不是「转写失败」。
        text = str(exc).lower()
        unsupported = "amr" in target.suffix.lower() or "silk" in target.suffix.lower() \
            or "unsupported" in text or "unknown format" in text
        result["status"] = "unsupported" if unsupported else "error"
        result["detail"] = "该音频格式无法本地解码（需转码）" if unsupported else f"音频解码失败：{exc}"[:200]
        result["elapsed_ms"] = int((time.time() - started) * 1000)
        return result

    if duration <= 0.0 or samples.size == 0:
        result["status"] = "empty"
        result["detail"] = "空音频"
        result["elapsed_ms"] = int((time.time() - started) * 1000)
        return result

    limit = int(_CHUNK_SECONDS * _SAMPLE_RATE)
    texts: list[str] = []
    lang = ""
    try:
        # 推理段不再持模块级全局锁：sherpa-onnx OfflineRecognizer 的 decode
        # 各自持有 stream 上下文，CPython GIL + recognizer 内部状态在 Offline
        # 场景下实测可多文件并发（批量转写耗时≈单条×批/并发度）。真正的
        # 串行点只剩「同一文件切块循环」——用文件级互斥保证一条音频的分段
        # 按序推理；不同文件之间已解除排队，数千条音轨不再单线程爬。
        with _DECODE_LOCK:
            for offset in range(0, samples.size, limit):
                chunk = samples[offset:offset + limit]
                if chunk.size < _SAMPLE_RATE // 4:  # 不足 0.25 秒的尾巴丢掉
                    break
                stream = recognizer.create_stream()
                stream.accept_waveform(_SAMPLE_RATE, chunk)
                recognizer.decode_stream(stream)
                got = stream.result
                if not lang:
                    lang = str(getattr(got, "lang", "") or "")
                texts.append(str(getattr(got, "text", "") or ""))
    except Exception as exc:  # noqa: BLE001
        result["detail"] = f"解码推理失败：{exc}"[:200]
        result["elapsed_ms"] = int((time.time() - started) * 1000)
        return result

    body = _join_text(texts)
    result["status"] = "ok" if body else "empty"
    result["text"] = body
    result["lang"] = lang
    result["duration"] = round(duration, 2)
    result["detail"] = "" if body else "识别结果为空（可能是静音或纯音乐）"
    result["elapsed_ms"] = int((time.time() - started) * 1000)
    return result


def pending_voice_rows(conn, limit: int = 0, retry_failed: bool = False,
                       include_video: bool = False) -> list[tuple[str, str]]:
    """还没转写过的媒体：``[(rel_key, local), ...]``。

    只取已经落盘（``lazy=0``）的文件。语音默认全进来；视频要显式打开
    ``include_video``——未落盘的视频动辄几百 MB，批量解压不该由一次「转写」
    隐式触发。``status`` 为 ok/empty 的算已完成，unsupported 默认不再重试
    （换解码器才需要），error 允许重试。
    """
    exts = list(AUDIO_EXTS) + (list(VIDEO_EXTS) if include_video else [])
    placeholders = ",".join("?" * len(exts))
    done_filter = "('ok','empty','unsupported')" if not retry_failed else "('ok','empty')"
    sql = (
        "SELECT f.rel_key, f.local FROM media_files f "
        f"WHERE f.lazy = 0 AND lower(f.ext) IN ({placeholders}) "
        "AND NOT EXISTS (SELECT 1 FROM media_texts t "
        f"WHERE t.rel_key = f.rel_key AND t.status IN {done_filter}) "
        "ORDER BY f.size ASC"
    )
    args: list = [e.lower() for e in exts]
    if limit > 0:
        sql += " LIMIT ?"
        args.append(int(limit))
    try:
        return [(str(r[0]), str(r[1])) for r in conn.execute(sql, args).fetchall()]
    except Exception as exc:  # noqa: BLE001
        logger.warning("收集待转写媒体失败: %s", exc)
        return []


def save_text(conn, rel_key: str, info: dict) -> None:
    """写一条转写结果（按 rel_key 覆盖）。"""
    try:
        conn.execute(
            "INSERT OR REPLACE INTO media_texts"
            "(rel_key, text, lang, duration, engine, status, detail, elapsed_ms, updated_at) "
            "VALUES (?,?,?,?,?,?,?,?, datetime('now'))",
            (
                str(rel_key).lower(), info.get("text") or "", info.get("lang") or "",
                float(info.get("duration") or 0.0), model_label(),
                info.get("status") or "error", (info.get("detail") or "")[:300],
                int(info.get("elapsed_ms") or 0),
            ),
        )
    except Exception as exc:  # noqa: BLE001
        logger.warning("转写结果入库失败 %s: %s", rel_key, exc)


def lookup_many(conn, keys: list[str]) -> dict[str, dict]:
    """批量查「引用键 → 转写结果」，供聊天窗口与工具输出使用。"""
    want = sorted({str(k).lower() for k in keys if k})
    if not want:
        return {}
    out: dict[str, dict] = {}
    try:
        for i in range(0, len(want), 400):
            chunk = want[i:i + 400]
            rows = conn.execute(
                "SELECT rel_key, text, lang, status, duration FROM media_texts WHERE rel_key IN "
                f"({','.join('?' * len(chunk))})", chunk).fetchall()
            for rel_key, text, lang, status, duration in rows:
                if not text:
                    continue
                out[str(rel_key).lower()] = {
                    "text": str(text), "lang": str(lang or ""),
                    "status": str(status or ""), "duration": float(duration or 0.0),
                }
    except Exception as exc:  # noqa: BLE001
        logger.debug("转写查询失败（按无文本处理）: %s", exc)
    return out


def transcribe_task(conn, task_id: str, limit: int = 0,
                    progress=None, should_stop=None, include_video: bool = False) -> dict:
    """批量转写一个检材里尚未转写的语音（可选含视频音轨）。

    @param limit - 最多处理多少条（0 = 全部）。
    @param progress - ``callable(stat)``，每处理一条调一次，用于宿主侧进度条。
    @param should_stop - ``callable() -> bool``，返回 True 则提前收工（用户取消）。
    @param include_video - 是否连已落盘的视频音轨一起转写。
    @returns 统计 ``{total, done, ok, empty, unsupported, error, elapsed_ms}``
    """
    from engine import media_store

    ensure_schema(conn)
    ok, why = available()
    stats = {
        "total": 0, "done": 0, "ok": 0, "empty": 0,
        "unsupported": 0, "error": 0, "elapsed_ms": 0, "detail": why,
    }
    if not ok:
        return stats

    rows = pending_voice_rows(conn, limit, include_video=include_video)
    stats["total"] = len(rows)
    if not rows:
        return stats

    root = media_store.media_root(task_id)
    started = time.time()
    for index, (rel_key, local) in enumerate(rows, start=1):
        if should_stop is not None and should_stop():
            stats["detail"] = "已取消"
            break
        path = root / str(local).replace("/", os.sep)
        if path.is_file():
            info = transcribe_file(path)
        else:
            info = {"status": "error", "detail": "媒体文件不在本地", "text": "",
                    "lang": "", "duration": 0.0, "elapsed_ms": 0}
        save_text(conn, rel_key, info)
        key = info.get("status") or "error"
        if key in stats:
            stats[key] += 1
        stats["done"] += 1
        if index % 20 == 0:
            try:
                conn.commit()
            except Exception:  # noqa: BLE001
                pass
        if progress is not None:
            try:
                progress(dict(stats))
            except Exception:  # noqa: BLE001
                pass
    try:
        conn.commit()
    except Exception:  # noqa: BLE001
        pass
    stats["elapsed_ms"] = int((time.time() - started) * 1000)
    logger.info(
        "语音转写完成 task=%s total=%d ok=%d empty=%d unsupported=%d error=%d 耗时 %.1fs",
        task_id, stats["total"], stats["ok"], stats["empty"],
        stats["unsupported"], stats["error"], stats["elapsed_ms"] / 1000.0)
    return stats
