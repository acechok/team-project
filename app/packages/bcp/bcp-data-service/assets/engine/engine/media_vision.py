# -*- coding: utf-8 -*-
"""图片 / 视频画面 → 文字描述（多模态视觉模型）。

和 ``media_asr`` 并列的一层：那边把声音变成字，这边把画面变成字。两者都写进
同一张 ``media_texts`` 表，研判链看到的只有「这段聊天里出现了什么」的文本，
不必关心它是听出来的还是看出来的。

为什么是「先描述、再分析」而不是直接把图丢给分析模型：

· 分析链是按检材批量跑的，一跑就是几千条记录、几十次模型调用。把几十张图
  塞进每一次调用既超上下文又贵；先离线把每张图压成一句话，之后整条链路
  都不用再碰图片。
· 描述是一次性的、可复用的资产：图谱、事件链、报告都能引用它，而多模态
  推理的中间结果不会重复付费。

端点用 OpenAI 兼容的 ``/chat/completions``（``image_url`` + base64 data URL），
这样内网自建的 Qwen-VL / 通义 / vLLM 都能直接用。**没有显式配置视觉模型时
一律视为不可用**：把图片发给纯文本模型只会得到 400，不如提前说清楚。
"""

from __future__ import annotations

import base64
import hashlib
import json
import logging
import os
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

logger = logging.getLogger(__name__)

# 视觉端点：默认复用引擎的 LLM 端点，但模型必须显式指定（很多部署的文本模型
# 不认图片）。三个都可被环境变量覆盖成另一个内网视觉服务。
def _config() -> dict:
    return {
        "url": (os.getenv("BCP_VISION_API_URL") or os.getenv("LLM_API_URL") or "").rstrip("/"),
        "key": os.getenv("BCP_VISION_API_KEY") or os.getenv("LLM_API_KEY") or "",
        "model": os.getenv("BCP_VISION_MODEL") or "",
        "timeout": float(os.getenv("BCP_VISION_TIMEOUT", "60")),
        # 单条描述的字数上限：压成一句话进分析链才有意义。中文 250 字约 400
        # token，留一倍余量——长聊天截图容易写到上限，留窄了会被截在半句话上。
        "max_tokens": int(os.getenv("BCP_VISION_MAX_TOKENS", "800")),
        # 送进模型的图片长边上限与 JPEG 质量：1568 是多模态模型常见的输入档位，
        # 再大既不提升识别率，只把 base64 体积翻几倍。
        "max_side": int(os.getenv("BCP_VISION_MAX_SIDE", "1568")),
        "jpeg_quality": int(os.getenv("BCP_VISION_JPEG_QUALITY", "85")),
    }


# 原图后缀（相对缩略图）。批量时优先处理这些，缩略图排最后兜底。
IMG_ORIGIN_EXTS = ("jpg", "jpeg", "png", "webp", "gif", "bmp", "heic", "heif", "pic")

# 体积地板：小于 4KB 的图基本是表情包碎片/坏缩略图，描述不出内容还照样烧一次
# 调用。批量时直接标 unsupported 跳过；界面上的单条「重新识别」不受此限。
MIN_DESC_BYTES = int(os.getenv("BCP_VISION_MIN_BYTES", "4096"))

# 可疑关键词：引用这条媒体的聊天正文命中任何一个，就说明这张图大概率长在
# 证据附近（转账截图、证件照、交易暗语……），排进队首先描述。分档只决定
# 顺序，不影响覆盖面——没踩词的媒体照样会被跑到，只是晚一点。
HOT_KEYWORDS = (
    "转账", "收款", "付款", "汇款", "银行卡", "卡号", "身份证", "密码",
    "红包", "借钱", "利息", "裸聊", "裸照", "枪", "毒", "赌", "二维码",
)

# 批量并发路数。视觉调用是纯网络等待（单张 1.5-4 秒里九成时间在等响应）。
# 默认 2：公网免费端点（智谱 glm-4v-flash 实测）4 路就会连吃 429 限频；
# 内网 8 卡推理服务用 BCP_VISION_WORKERS=6 压榨，一万张也能一小时内跑完。
_WORKERS_DEFAULT = int(os.getenv("BCP_VISION_WORKERS", "2"))

PROMPT = (
    "这是一份电子数据取证检材中的画面（聊天里发送的图片，或视频里抽的一帧）。"
    "请用一段连贯的中文、250 字以内描述它，供办案人员研判：先说整体是什么，"
    "再交代人物（人数、性别、大致年龄、在做什么）、画面里所有可见文字（招牌、"
    "单据、证件、聊天截图上的字照抄原文，不要改写）、可辨识的物品与场景；"
    "若出现刀具、枪支、毒品、成沓现金、赌具、伤痕等，指明其位置与形态；"
    "没有就直接跳过，不要说明「没有这些」。"
    "直接写描述，不要编号、不要分点、不要复述这些要求、不要加总结或免责声明。"
    "不要推测画外信息，不要评价人物品行。画面确实没什么可描述时（表情包、纯色、"
    "图标、马赛克），直接说它是什么就行，不要编造细节。"
)


def available() -> tuple[bool, str]:
    """视觉描述是否可用。``(False, 原因)`` 直接展示给用户。"""
    cfg = _config()
    if not cfg["model"]:
        # 这句话会原样展示在检材信息页的「画面识别」条上，必须能照着办：
        # 模型管理页的角色选「视觉识别」，或部署时填 BCP_VISION_MODEL。
        return False, "未配置视觉模型（模型管理页新增「视觉识别」模型，或设置 BCP_VISION_MODEL 后可用）"
    if not cfg["url"]:
        return False, "未配置视觉模型端点（BCP_VISION_API_URL）"
    return True, ""


def model_label() -> str:
    return f"vision:{_config()['model']}"


def _mime_of(path: Path) -> str:
    ext = path.suffix.lower().lstrip(".")
    return {
        "jpg": "image/jpeg", "jpeg": "image/jpeg", "png": "image/png",
        "webp": "image/webp", "gif": "image/gif", "bmp": "image/bmp",
        # HEIC/HEIF 多数服务端不吃，交给上层降级；这里仍给一个正确的 MIME，
        # 免得模型侧因为类型不符报一个看不懂的错。
        "heic": "image/heic", "heif": "image/heif",
    }.get(ext, "image/jpeg")


def _ask(images: list[tuple[bytes, str]], prompt: str) -> dict:
    """一次视觉调用。``images`` 是 ``[(字节, mime), ...]``。"""
    cfg = _config()
    content: list[dict] = [{"type": "text", "text": prompt}]
    for blob, mime in images:
        b64 = base64.b64encode(blob).decode("ascii")
        content.append({"type": "image_url", "image_url": {"url": f"data:{mime};base64,{b64}"}})
    payload_in: dict = {
        "model": cfg["model"],
        "messages": [{"role": "user", "content": content}],
        "max_tokens": cfg["max_tokens"],
        "temperature": 0.2,
    }
    # Qwen3.8 / Qwen3 这类混合推理模型默认开着深度思考：思维链会先把 max_tokens
    # 吃干净，正文返回空串，描述变成一片"模型没有返回内容"。看图说话不需要推理，
    # 直接关掉。只对 qwen 系列加，免得别的端点因为未知字段回 400。
    if "qwen" in cfg["model"].lower():
        payload_in["enable_thinking"] = False
        payload_in["chat_template_kwargs"] = {"enable_thinking": False}
    body = json.dumps(payload_in, ensure_ascii=False).encode("utf-8")
    request = urllib.request.Request(
        f"{cfg['url']}/chat/completions", data=body,
        headers={
            "content-type": "application/json",
            "authorization": f"Bearer {cfg['key']}",
        })
    started = time.time()
    # 限流是常态而不是异常：免费额度 / 共享算力的视觉服务经常回 429（智谱是
    # code 1305「访问量过大」），一张图撞上一次就记 error 的话，批量里三成会白丢。
    # 429 与 5xx 退避重试，其余（如 400 图片解析失败）立即返回，重试也没用。
    payload: dict | None = None
    last_error = ""
    for attempt in range(3):
        try:
            with urllib.request.urlopen(request, timeout=cfg["timeout"]) as resp:
                payload = json.loads(resp.read().decode("utf-8"))
            break
        except urllib.error.HTTPError as exc:
            detail = ""
            try:
                detail = exc.read().decode("utf-8", "replace")[:200]
            except Exception:  # noqa: BLE001
                pass
            if exc.code in (429, 500, 502, 503, 504) and attempt < 2:
                last_error = f"视觉模型返回 {exc.code}：{detail}"[:300]
                # 2s/4s：429 时别的并发路还在打，退避太短等于没退
                time.sleep(2.0 * (2 ** attempt))
                continue
            return {"status": "error", "text": "",
                    "detail": f"视觉模型返回 {exc.code}：{detail}"[:300],
                    "elapsed_ms": int((time.time() - started) * 1000)}
        except Exception as exc:  # noqa: BLE001
            return {"status": "error", "text": "",
                    "detail": f"视觉模型调用失败：{exc}"[:300],
                    "elapsed_ms": int((time.time() - started) * 1000)}
    if payload is None:
        return {"status": "error", "text": "", "detail": last_error or "视觉模型无响应",
                "elapsed_ms": int((time.time() - started) * 1000)}
    try:
        message = payload["choices"][0]["message"]
        text = str(message.get("content") or "").strip()
        if not text:
            # 兜底：有些实现即使关了思考也会把正文塞进 reasoning_content，
            # 或者服务端不认 enable_thinking、思维链把正文挤没了。
            text = str(message.get("reasoning_content") or "").strip()
    except Exception:  # noqa: BLE001
        text = ""
    return {
        "status": "ok" if text else "empty",
        "text": text,
        "detail": "" if text else "模型没有返回内容",
        "elapsed_ms": int((time.time() - started) * 1000),
    }


def _to_jpeg(im, max_side: int, quality: int) -> bytes:
    """PIL 图像 → JPEG 字节，长边限制在 max_side 以内。"""
    from io import BytesIO
    from PIL import Image

    im = im.convert("RGB")
    if max(im.size) > max_side:
        im.thumbnail((max_side, max_side), Image.LANCZOS)
    buf = BytesIO()
    im.save(buf, "JPEG", quality=quality, optimize=True)
    return buf.getvalue()


def _decode_heif(target: Path, max_side: int, quality: int) -> bytes:
    """HEIF/HEIC → JPEG。容器里有几十路流（缩略图、深度图、主图），挑面积最大的。

    手机原图几乎都是 HEIC，而视觉接口只认 jpeg/png/webp：不转码这批 500 多张
    最有价值的原图会全部失败（实测一次就 fall through 到 400）。
    """
    import av

    with av.open(str(target)) as container:
        best = None
        for stream in container.streams.video:
            cc = stream.codec_context
            area = (cc.width or 0) * (cc.height or 0)
            if area > 0 and (best is None or area > best[0]):
                best = (area, stream)
        if best is None:
            raise ValueError("HEIF 里没有可解码的图像流")
        frame = next(container.decode(best[1]), None)
        if frame is None:
            raise ValueError("HEIF 解码为空")
        return _to_jpeg(frame.to_image(), max_side, quality)


def _prepare_image(target: Path) -> tuple[bytes, str]:
    """任意图片 → 视觉模型收得下的 ``(字节, mime)``。

    统一压到长边 1568 的 JPEG：检材里 6MB 的 iPhone 原图 base64 后有 8MB，
    每张都这么传既慢又容易踩到接口的体积上限；压完通常只有几十 KB，描述质量
    不受影响（模型本来也会缩放）。PIL 打不开的（损坏、罕见封装）原样上传，
    让服务端自己报错，不在这里假装成功。
    """
    cfg = _config()
    ext = target.suffix.lower().lstrip(".")
    try:
        from PIL import Image
    except ImportError:  # 没有 PIL 就退回原文件
        return target.read_bytes(), _mime_of(target)
    if ext in ("heic", "heif"):
        try:
            return _decode_heif(target, cfg["max_side"], cfg["jpeg_quality"]), "image/jpeg"
        except Exception as exc:  # noqa: BLE001 - 交给服务端判定，别静默丢图
            logger.debug("HEIF 解码失败 %s: %s", target, exc)
            return target.read_bytes(), _mime_of(target)
    try:
        with Image.open(target) as im:
            im.load()
            return _to_jpeg(im, cfg["max_side"], cfg["jpeg_quality"]), "image/jpeg"
    except Exception as exc:  # noqa: BLE001
        logger.debug("图片转码失败 %s: %s", target, exc)
        return target.read_bytes(), _mime_of(target)


def describe_image(path: str | Path, hint: str = "") -> dict:
    """描述一张图片。永不抛异常。"""
    ok, why = available()
    if not ok:
        return {"status": "error", "text": "", "detail": why, "elapsed_ms": 0}
    target = Path(path)
    try:
        blob, mime = _prepare_image(target)
    except Exception as exc:  # noqa: BLE001
        return {"status": "error", "text": "", "detail": f"读不到文件：{exc}"[:200], "elapsed_ms": 0}
    if not blob:
        return {"status": "empty", "text": "", "detail": "空文件", "elapsed_ms": 0}
    prompt = PROMPT if not hint else f"{PROMPT}\n补充背景：{hint}"
    return _ask([(blob, mime)], prompt)


def describe_video(path: str | Path, frames: int = 4) -> dict:
    """描述一段视频：抽帧后一次多图请求，让模型把画面串成一段。

    一次请求带多张帧，模型能自行比较「前后发生了什么」，比逐帧描述再拼接
    更省调用、也更连贯。音轨交由 ``media_asr`` 单独转写。
    """
    ok, why = available()
    if not ok:
        return {"status": "error", "text": "", "detail": why, "elapsed_ms": 0}
    try:
        from engine import media_video
        blobs = media_video.sample_frames(path, count=frames)
    except Exception as exc:  # noqa: BLE001
        return {"status": "error", "text": "", "detail": f"抽帧失败：{exc}"[:200], "elapsed_ms": 0}
    if not blobs:
        return {"status": "empty", "text": "", "detail": "没有抽到画面（无视频轨）", "elapsed_ms": 0}
    prompt = (
        PROMPT
        + f"\n注意：这是同一段视频按时间顺序抽出的 {len(blobs)} 帧，请合并成一段描述，"
          "说明画面发生了什么变化，不要逐帧罗列。"
    )
    return _ask([(blob, "image/jpeg") for blob in blobs], prompt)


def save_text(conn, rel_key: str, info: dict) -> None:
    """把描述写进 media_texts（与语音转写共用一张表）。"""
    try:
        conn.execute(
            "INSERT OR REPLACE INTO media_texts"
            "(rel_key, text, lang, duration, engine, status, detail, elapsed_ms, updated_at) "
            "VALUES (?,?,?,?,?,?,?,?, datetime('now'))",
            (
                str(rel_key).lower(), info.get("text") or "", "",
                float(info.get("duration") or 0.0), model_label(),
                info.get("status") or "error", (info.get("detail") or "")[:300],
                int(info.get("elapsed_ms") or 0),
            ),
        )
    except Exception as exc:  # noqa: BLE001
        logger.warning("图片描述入库失败 %s: %s", rel_key, exc)


def describe_one(conn, task_id: str, rel_key: str, local: str, kind: str) -> dict:
    """描述一条媒体（图片或视频），写库并返回结果。"""
    from engine import media_store

    path = media_store.media_root(task_id) / str(local).replace("/", os.sep)
    if not path.is_file():
        return {"status": "error", "text": "", "detail": "媒体文件不在本地", "elapsed_ms": 0}
    info = describe_video(path) if kind == "video" else describe_image(path)
    save_text(conn, rel_key, info)
    return info


def pending_rows(conn, limit: int = 0, kinds: tuple[str, ...] = ("image", "video")) -> list[tuple]:
    """还没描述过的媒体，按取证价值分档排序：``[(rel_key, local, kind), ...]``。

    图片取常见位图格式；视频只取已落盘的（lazy=0）——未落盘的视频解出来要
    几百 MB，不能由一次「批量描述」隐式触发。

    **价值分档（cost-aware triage）**——额度有限时，先跑最可能出证据的：

    1. 被聊天引用、且引用记录正文命中可疑关键词（转账/收款/枪/毒…）；
    2. 被聊天引用（聊天窗口点得到的）；
    3. 仅文件登记（相册原图等，界面不消费）。

    同档内原图先于缩略图（`pic_thum` 往往多一个数量级且只有百来像素）、
    小图先于大图。分档只决定顺序不影响覆盖面，没踩词的照样跑到。
    小于 ``MIN_DESC_BYTES`` 的不进队列（describe_task 会把它们标成
    unsupported，避免一直挂在 pending 计数里）。

    error 也排除：失败一条就永久失败的话会一直占据队首，批量调用每次都拿
    同一张坏图重试、永远推进不了（实测停在第一张 HEIC 上打转）。要重跑单张
    走界面上的「重新识别」，那条路径直接调 describe_one，不经过这个队列。
    """
    from engine import media_store

    exts = ["jpg", "jpeg", "png", "webp", "gif", "bmp", "heic", "heif", "pic", "pic_thum"]
    if "video" in kinds:
        exts += ["mp4", "mov", "m4v", "3gp", "avi", "mkv"]
    placeholders = ",".join("?" * len(exts))
    origin_rank = ",".join("?" * len(IMG_ORIGIN_EXTS))
    sql = (
        "SELECT f.rel_key, f.local, f.ext, f.size FROM media_files f "
        f"WHERE f.lazy = 0 AND lower(f.ext) IN ({placeholders}) "
        "AND f.size >= ? "
        "AND NOT EXISTS (SELECT 1 FROM media_texts t "
        "WHERE t.rel_key = f.rel_key AND t.status IN ('ok','empty','unsupported','error'))"
    )
    args: list = list(exts) + [MIN_DESC_BYTES]
    try:
        rows = [(str(r[0]), str(r[1]), str(r[2] or "").lower(), int(r[3] or 0))
                for r in conn.execute(sql, args).fetchall()]
    except Exception as exc:  # noqa: BLE001
        logger.warning("收集待描述媒体失败: %s", exc)
        return []
    if not rows:
        return []
    hot_keys, ref_keys = media_store.reference_tiers(conn, HOT_KEYWORDS)

    def tier(row: tuple) -> int:
        key = row[0].lower()
        if key in hot_keys:
            return 3
        if key in ref_keys:
            return 2
        return 1

    rows.sort(key=lambda row: (-tier(row),
                               0 if row[2] in IMG_ORIGIN_EXTS else 1,
                               row[3]))
    if limit > 0:
        rows = rows[:limit]
    return [(k, local, ext) for k, local, ext, _size in rows]


def describe_task(conn, task_id: str, limit: int = 40,
                  progress=None, should_stop=None, pause=None,
                  workers: int = 0) -> dict:
    """批量描述一个检材的图片。

    默认限额（40 条）而不是全量：视觉调用是按张计费的，一个包能有上万张图。
    调用方（工具/界面）显式给 ``limit`` 才放开，避免一次点击把额度烧光。

    **分档与去重**：队列顺序见 ``pending_rows``（价值分档）；同字节文件
    （sha256 相同，群里反复转发很常见）只调一次模型，其余直接复用描述文本。

    **并发**：视觉调用是纯网络等待，串行跑 1 万张要几小时。``workers`` 控制
    并发路数（默认读 ``BCP_VISION_WORKERS``，8 卡推理服务可以给 6）。工作线程
    只做「读文件 + 调模型」这段纯计算，**写库全部回到调用线程**——sqlite3
    连接不能跨线程用，这是并发版唯一必须守住的约束。

    **暂停**：``pause`` 返回 True 时在收集循环里原地等待，已提交的图片照常
    跑完（最多 ``workers`` 张），不会丢进度也不会重跑。``should_stop`` 才是
    真取消，会取消队列里还没开始的 future。

    只处理图片；视频走 ``media_deep.analyze_task_videos``（要解压 + 抽帧，
    重型 IO，串行更稳）。
    """
    from engine import media_store
    from engine.media_asr import ensure_schema

    ensure_schema(conn)
    ok, why = available()
    stats = {"total": 0, "done": 0, "ok": 0, "empty": 0, "error": 0,
             "dedup": 0, "tiny": 0,
             "elapsed_ms": 0, "detail": why}
    if not ok:
        return stats
    # 体积地板：小于 MIN_DESC_BYTES 的直接标 unsupported（不走模型），让它们
    # 从 pending 计数里消失，而不是永远挂在「待处理」里显得没跑完。
    try:
        cur = conn.execute(
            "INSERT INTO media_texts(rel_key, text, lang, duration, engine, status, "
            "detail, elapsed_ms, updated_at) "
            "SELECT f.rel_key, '', '', 0, 'size-floor', 'unsupported', "
            "'文件过小（<4KB），无识别价值', 0, datetime('now') FROM media_files f "
            "WHERE f.lazy = 0 AND f.size < ? AND lower(f.ext) IN "
            "('jpg','jpeg','png','webp','gif','bmp','heic','heif','pic','pic_thum') "
            "AND NOT EXISTS (SELECT 1 FROM media_texts t "
            "WHERE t.rel_key = f.rel_key AND t.status IN ('ok','empty','unsupported','error'))",
            (MIN_DESC_BYTES,))
        stats["tiny"] = int(cur.rowcount or 0)
        conn.commit()
    except Exception as exc:  # noqa: BLE001
        logger.debug("体积地板标记失败（不影响批次）: %s", exc)

    rows = pending_rows(conn, limit, kinds=("image",))
    stats["total"] = len(rows)
    if not rows:
        return stats
    started = time.time()
    # 同字节去重：库里已描述过的 hash 预热进来，批次内新描述的即时入册。
    # dict + 锁：并发工作线程共用；sqlite 连接不跨线程，不能在工作线程里查库判重。
    dedup = {"ok": media_store.described_by_hash(conn), "lock": threading.Lock()}
    n_workers = int(workers or _WORKERS_DEFAULT)
    n_workers = max(1, min(n_workers, 8))
    if n_workers == 1:
        _describe_serial(conn, task_id, rows, stats, progress, should_stop, dedup)
    else:
        _describe_parallel(conn, task_id, rows, stats, progress, should_stop,
                           pause, n_workers, dedup)
    try:
        conn.commit()
    except Exception:  # noqa: BLE001
        pass
    stats["elapsed_ms"] = int((time.time() - started) * 1000)
    logger.info("画面描述完成 task=%s total=%d ok=%d empty=%d error=%d dedup=%d tiny=%d 并发=%d 耗时 %.1fs",
                task_id, stats["total"], stats["ok"], stats["empty"], stats["error"],
                stats["dedup"], stats["tiny"], n_workers, stats["elapsed_ms"] / 1000.0)
    return stats


def _describe_pure(task_id: str, local: str, dedup: dict | None = None) -> dict:
    """工作线程里跑的纯计算：读文件 + 调视觉模型，不碰数据库。

    ``dedup`` 是批次级去重册 ``{"ok": {sha256: 描述文本}, "lock": Lock()}``：
    读文件时顺带算 sha256，命中已描述过的同字节文件直接复用文本，一次模型
    调用都不发（群里同一张图转发十次很常见）。返回 dict 里带 ``hash``，写库
    线程拿它回填 ``media_files.hash``。
    """
    from engine import media_store

    path = media_store.media_root(task_id) / str(local).replace("/", os.sep)
    if not path.is_file():
        return {"status": "error", "text": "", "detail": "媒体文件不在本地", "elapsed_ms": 0}
    try:
        sha = hashlib.sha256(path.read_bytes()).hexdigest()
    except Exception:  # noqa: BLE001 - 算不了哈希就当没有，绝不因此拒描
        sha = ""
    if dedup is not None and sha:
        with dedup["lock"]:
            cached = dedup["ok"].get(sha)
        if cached:
            return {"status": "ok", "text": cached, "hash": sha,
                    "detail": "同字节文件复用已有描述", "elapsed_ms": 0}
    info = describe_image(path)
    if sha:
        info["hash"] = sha
        if dedup is not None and info.get("status") == "ok" and (info.get("text") or "").strip():
            with dedup["lock"]:
                dedup["ok"].setdefault(sha, info["text"])
    return info


def _tally(stats: dict, info: dict) -> None:
    key = info.get("status") or "error"
    if key in stats:
        stats[key] += 1
    stats["done"] += 1


def _mark_hash(conn, rel_key: str, info: dict) -> None:
    """描述成功后把 sha256 回填 media_files，供后续批次按 hash 去重。"""
    sha = str(info.get("hash") or "")
    if sha:
        try:
            from engine import media_store
            media_store.set_hash(conn, rel_key, sha)
        except Exception:  # noqa: BLE001
            pass


def _describe_serial(conn, task_id: str, rows: list, stats: dict,
                     progress, should_stop, dedup: dict | None = None) -> None:
    for index, (rel_key, local, _ext) in enumerate(rows, start=1):
        if should_stop is not None and should_stop():
            stats["detail"] = "已取消"
            break
        info = _describe_pure(task_id, local, dedup)
        if info.get("detail") == "同字节文件复用已有描述":
            stats["dedup"] += 1
        save_text(conn, rel_key, info)
        _mark_hash(conn, rel_key, info)
        _tally(stats, info)
        if index % 5 == 0:
            try:
                conn.commit()
            except Exception:  # noqa: BLE001
                pass
        if progress is not None:
            try:
                progress(dict(stats))
            except Exception:  # noqa: BLE001
                pass


def _describe_parallel(conn, task_id: str, rows: list, stats: dict,
                       progress, should_stop, pause, workers: int,
                       dedup: dict | None = None) -> None:
    """并发版：N 个工作线程取图，主线程写库 + 汇报进度 + 处理暂停/取消。"""
    from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait

    executor = ThreadPoolExecutor(max_workers=workers, thread_name_prefix="vision")
    try:
        pending = {executor.submit(_describe_pure, task_id, local, dedup): rel_key
                   for rel_key, local, _ext in rows}
        while pending:
            if should_stop is not None and should_stop():
                for fut in pending:
                    fut.cancel()
                stats["detail"] = "已取消"
                break
            # 暂停：原地等，在飞的那几张跑完就停在原地。用短轮询而不是 Event，
            # 是为了让「继续」在任何时刻都能立刻生效，不需要跨线程握手。
            while (pause is not None and pause()
                   and not (should_stop is not None and should_stop())):
                time.sleep(0.4)
            done, _ = wait(set(pending), timeout=0.3, return_when=FIRST_COMPLETED)
            for fut in done:
                rel_key = pending.pop(fut)
                try:
                    info = fut.result()
                except BaseException as exc:  # noqa: BLE001 - 线程池异常不外泄
                    info = {"status": "error", "text": "",
                            "detail": f"描述失败：{exc}"[:200], "elapsed_ms": 0}
                if info.get("detail") == "同字节文件复用已有描述":
                    stats["dedup"] += 1
                save_text(conn, rel_key, info)
                _mark_hash(conn, rel_key, info)
                _tally(stats, info)
                if stats["done"] % 10 == 0:
                    try:
                        conn.commit()
                    except Exception:  # noqa: BLE001
                        pass
                if progress is not None:
                    try:
                        progress(dict(stats))
                    except Exception:  # noqa: BLE001
                        pass
    finally:
        executor.shutdown(wait=False, cancel_futures=True)
