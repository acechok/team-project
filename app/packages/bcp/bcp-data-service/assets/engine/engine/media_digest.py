# -*- coding: utf-8 -*-
"""媒体覆盖度统计：识别进度（coverage）+ 文件可用性（availability）。

两套口径必须分开，混在一起会误导研判：

· **识别进度** ``coverage``：分母只数**已落地**的文件（``media_files``），
  与 bridge 的 ``mediaDescribeState`` 一致（图片带 4KB 体积地板）。它回答
  「能看的图我看了多少」。
· **文件可用性** ``availability``：分母数**检材里的媒体引用**
  （``media_refs``），回答「检材里有多少媒体、其中多少真的随包给了」。
  采集包经常只有引用没有文件（符号链接、只导数据库不导附件），此时
  ``media_files`` 是 0——只看 ``coverage`` 会把「有 3227 条媒体、0 个可读」
  显示成「0 条媒体」，模型据此得出「没有这张图」的结论。

bridge 的 priorWork 与报告都消费 ``coverage``；纯读不改库，任何统计失败
退回零值，绝不阻塞主流程。
"""

from __future__ import annotations

import logging

logger = logging.getLogger(__name__)

# 图片体积地板（与 media_vision.MIN_DESC_BYTES 同值；这里不能 import 它——
# 那会连带读视觉配置，本层必须零依赖可用）。
MIN_IMAGE_BYTES = 4096

# media_refs.kind（采集端媒体类型码）→ 统计口径
_KIND_OF_CODE = {"02": "image", "03": "voice", "04": "video"}
_BUCKETS = ("image", "voice", "video", "other")


def _has_table(conn, name: str) -> bool:
    try:
        return conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
            (name,)).fetchone() is not None
    except Exception:  # noqa: BLE001
        return False


def _availability(conn) -> dict:
    """引用 / 落地 / 缺失 / 已识别 四组计数，按图片·语音·视频拆分。

    以 ``media_refs`` 为分母：同一个文件被转发多次只算一个（DISTINCT
    rel_key），因为问题问的是「缺几个文件」，不是「多少条消息提到它」。
    """
    empty = {b: 0 for b in _BUCKETS}
    out = {
        "referenced": dict(empty, total=0),
        "materialized": dict(empty, total=0),
        "missing": dict(empty, total=0),
        "processed": dict(empty, total=0),
        "has_files": False,
    }
    if not _has_table(conn, "media_refs"):
        return out
    # 兜底建 lower(rel_key) 表达式索引（幂等，~0.1s）：_availability 的三表
    # 连接按 lower(rel_key) 等值连接。旧库可能没走到 media_store.ensure_schema
    # 的新索引段（只读连接/旧代码打开过），缺索引时这条 SQL 是 refs×files×texts
    # 全表嵌套循环，大库上分钟级——在这里补齐，保证任何打开路径都带索引。
    try:
        conn.execute("CREATE INDEX IF NOT EXISTS ix_media_refs_lkey ON media_refs(lower(rel_key))")
        conn.execute("CREATE INDEX IF NOT EXISTS ix_media_files_lkey ON media_files(lower(rel_key))")
        if _has_table(conn, "media_texts"):
            conn.execute("CREATE INDEX IF NOT EXISTS ix_media_texts_lkey ON media_texts(lower(rel_key))")
    except Exception as exc:  # noqa: BLE001 - 只读连接建不了索引时照旧跑（慢但正确）
        logger.debug("lower(rel_key) 索引补建跳过: %s", exc)
    with_texts = _has_table(conn, "media_texts")
    text_join = (
        "LEFT JOIN media_texts t ON lower(t.rel_key) = lower(r.rel_key) "
        "  AND t.status IN ('ok','empty','unsupported')"
        if with_texts else "")
    # 空 kind 的行很少（实测 1/3227），归入 other；比对均按小写，避免
    # norm_key 与落盘键大小写不一致时把已有文件误判成缺失。
    sql = (
        "SELECT COALESCE(r.kind,'') AS k, "
        "  COUNT(DISTINCT lower(r.rel_key)) AS refs, "
        "  COUNT(DISTINCT CASE WHEN f.rel_key IS NOT NULL THEN lower(r.rel_key) END) AS mat, "
        + ("  COUNT(DISTINCT CASE WHEN t.rel_key IS NOT NULL THEN lower(r.rel_key) END) AS proc "
           if with_texts else "  0 AS proc ")
        + "FROM media_refs r "
        "LEFT JOIN media_files f ON lower(f.rel_key) = lower(r.rel_key) "
        + text_join + " "
        "WHERE r.rel_key IS NOT NULL AND r.rel_key <> '' "
        "GROUP BY 1")
    try:
        rows = conn.execute(sql).fetchall()
    except Exception as exc:  # noqa: BLE001
        logger.debug("媒体可用性统计失败: %s", exc)
        return out
    for code, refs, mat, proc in rows:
        bucket = _KIND_OF_CODE.get(str(code or "").strip(), "other")
        n_ref, n_mat, n_proc = int(refs or 0), int(mat or 0), int(proc or 0)
        for key, value in (("referenced", n_ref), ("materialized", n_mat),
                           ("missing", max(0, n_ref - n_mat)), ("processed", n_proc)):
            out[key][bucket] += value
            out[key]["total"] += value
    # 「有落地文件」是整包级别的判断：0 表示附件根本没随检材导出，
    # 此时任何「没识别」都不是识别失败，而是无源可识别。
    out["has_files"] = out["materialized"]["total"] > 0
    return out


def coverage(conn) -> dict:
    """媒体覆盖度。

    返回 ``{image:[done,total], video:[...], voice:[...], availability:{...}}``。
    前三项是**识别进度**（分母=落地文件，口径与 mediaDescribeState 一致，
    图片带体积地板）；前端的进度条只读这三项，语义不变。

    ``availability`` 是**文件可用性**（分母=检材引用），研判上下文必须读它：
    当 ``referenced.total > 0`` 而 ``materialized.total == 0`` 时，正确说法是
    「媒体未随检材导出」，不是「没有媒体」。
    """
    out = {"image": [0, 0], "video": [0, 0], "voice": [0, 0]}
    try:
        img = ("jpg", "jpeg", "png", "webp", "gif", "bmp", "heic", "heif", "pic", "pic_thum")
        vid = ("mp4", "mov", "m4v", "3gp", "avi", "mkv")
        aud = ("amr", "silk", "wav", "mp3", "aac", "m4a", "aud")
        for label, exts, extra in (
            ("image", img, f"AND f.size >= {MIN_IMAGE_BYTES}"),
            ("video", vid, ""),
            ("voice", aud, ""),
        ):
            ph = ",".join("?" * len(exts))
            lazy = "AND f.lazy = 0" if label == "image" else ""
            total = conn.execute(
                f"SELECT COUNT(*) FROM media_files f WHERE lower(f.ext) IN ({ph}) {lazy} {extra}",
                list(exts)).fetchone()[0]
            done = conn.execute(
                "SELECT COUNT(*) FROM media_files f JOIN media_texts t ON t.rel_key = f.rel_key "
                f"WHERE lower(f.ext) IN ({ph}) {lazy} {extra} "
                "AND t.status IN ('ok','empty','unsupported')", list(exts)).fetchone()[0]
            out[label] = [int(done), int(total)]
    except Exception as exc:  # noqa: BLE001
        logger.debug("媒体覆盖度统计失败: %s", exc)
    try:
        out["availability"] = _availability(conn)
    except Exception as exc:  # noqa: BLE001
        logger.debug("媒体可用性附加统计失败: %s", exc)
    return out
