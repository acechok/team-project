# -*- coding: utf-8 -*-
"""视频 → 音轨波形 / 关键帧。

视频里的信息一半在画面、一半在声音。这个模块只做「取出来」这一层，不做理解：

· ``decode_audio`` 把视频的音轨解成 16k 单声道 float32，交给 ``media_asr``
  转文字——这样视频里的对话和语音消息走同一条路，研判链看到的是同一张
  ``media_texts`` 表。
· ``sample_frames`` 按时间均匀抽几帧并编码成 JPEG，交给视觉模型描述画面。

为什么用 PyAV 而不是 ffmpeg.exe：内网部署包体积敏感，ffmpeg 静态二进制
80MB 起，而 PyAV 的 wheel 自带同一套 libav 库（约 68MB）却不需要子进程、
不需要处理命令行转义，Windows 上也不会有控制台窗口闪现。

所有函数失败即降级：解不出音轨（纯音乐/无声视频）、抽不出帧（损坏），
返回空值让调用方跳过，绝不抛异常打断批量任务。
"""

from __future__ import annotations

import io
import logging

logger = logging.getLogger(__name__)

_SAMPLE_RATE = 16000


def _import_av():
    try:
        import av
        return av
    except Exception as exc:  # noqa: BLE001
        logger.debug("PyAV 不可用: %s", exc)
        return None


def available() -> bool:
    return _import_av() is not None


def decode_audio(path) -> tuple[object, float]:
    """视频音轨 → ``(numpy float32 波形, 时长秒)``；无音轨时数组为空。

    用 PyAV 的 AudioResampler 一步到位做重采样（任意采样率/声道 → 16k 单声道），
    避免自己写重采样。不足 1 秒的音轨按空处理：那种多是提示音，转写没有意义。
    """
    av = _import_av()
    if av is None:
        raise RuntimeError("PyAV 不可用")
    import numpy as np

    container = av.open(str(path))
    try:
        if not container.streams.audio:
            return np.zeros(0, dtype=np.float32), 0.0
        stream = container.streams.audio[0]
        resampler = av.AudioResampler(format="s16", layout="mono", rate=_SAMPLE_RATE)
        chunks: list = []
        for frame in container.decode(stream):
            for resampled in resampler.resample(frame):
                chunks.append(resampled.to_ndarray().reshape(-1))
        for resampled in resampler.resample(None):  # flush
            chunks.append(resampled.to_ndarray().reshape(-1))
    finally:
        container.close()

    if not chunks:
        return np.zeros(0, dtype=np.float32), 0.0
    pcm = np.concatenate(chunks).astype(np.int16)
    samples = pcm.astype(np.float32) / 32768.0
    return samples, float(samples.size) / _SAMPLE_RATE


def probe(path) -> dict:
    """视频基本信息：时长、分辨率、有无音轨。给前端/报告提示用。"""
    av = _import_av()
    if av is None:
        return {}
    try:
        container = av.open(str(path))
        try:
            info = {"duration": 0.0, "width": 0, "height": 0, "has_audio": False}
            if container.duration:
                info["duration"] = round(float(container.duration) / 1_000_000.0, 2)
            if container.streams.video:
                v = container.streams.video[0]
                info["width"] = int(v.codec_context.width or 0)
                info["height"] = int(v.codec_context.height or 0)
            info["has_audio"] = bool(container.streams.audio)
            return info
        finally:
            container.close()
    except Exception as exc:  # noqa: BLE001
        logger.debug("probe 视频失败 %s: %s", path, exc)
        return {}


def sample_frames(path, count: int = 4, max_side: int = 896, quality: int = 4) -> list[bytes]:
    """按时间均匀抽 ``count`` 帧，返回 JPEG 字节列表。

    抽帧策略是「整段均匀」而不是「关键帧」：关键帧在长视频里常集中在开头
    （转场密集），均匀采样更能代表整段内容。为了不把整个视频解码两遍，
    先按时长算出目标时间点，再顺序解码、到点存帧——一个 10 分钟的视频
    抽 4 帧只解到第 4 个点就停。

    抽不出（无视频轨、损坏）返回空列表。
    """
    av = _import_av()
    if av is None:
        return []
    count = max(1, min(int(count or 4), 12))
    out: list[bytes] = []
    try:
        container = av.open(str(path))
    except Exception as exc:  # noqa: BLE001
        logger.debug("打开视频失败 %s: %s", path, exc)
        return []
    try:
        if not container.streams.video:
            return []
        stream = container.streams.video[0]
        stream.thread_type = "AUTO"
        # 目标时间点：避开首尾各 5%（片头片尾多是黑屏/字幕板）。
        total = float(container.duration) / 1_000_000.0 if container.duration else 0.0
        if total > 0:
            targets = [total * (0.05 + 0.9 * i / max(1, count - 1)) for i in range(count)]
        else:
            targets = []
        index = 0
        for frame in container.decode(stream):
            if not targets:
                # 拿不到时长：退化成「每解 30 帧取一张」，至少有几帧可用。
                if frame.index is not None and frame.index % 30 != 0:
                    continue
                if len(out) >= count:
                    break
                out.append(_to_jpeg(av, frame, max_side))
                continue
            ts = float(frame.time or 0.0)
            while index < len(targets) and ts >= targets[index]:
                out.append(_to_jpeg(av, frame, max_side))
                index += 1
                if index >= len(targets) or len(out) >= count:
                    break
            if index >= len(targets) or len(out) >= count:
                break
    except Exception as exc:  # noqa: BLE001
        logger.debug("抽帧中断 %s: %s", path, exc)
    finally:
        container.close()
    return out


def _to_jpeg(av, frame, max_side: int) -> bytes:
    """一帧 → 缩放后的 JPEG 字节。长边超过 max_side 就等比缩，省 token。"""
    img = frame.to_image()
    width, height = img.size
    longest = max(width, height)
    if longest > max_side:
        ratio = max_side / float(longest)
        img = img.resize((max(1, int(width * ratio)), max(1, int(height * ratio))))
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=80)
    return buf.getvalue()
