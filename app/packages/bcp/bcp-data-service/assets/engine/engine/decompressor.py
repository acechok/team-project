"""
压缩包解压引擎
支持 zip, rar, 7z, tar, gz, bz2 等常见压缩格式
"""
import os
import zipfile
import tarfile
import gzip
import bz2
import shutil
import logging
from pathlib import Path
from typing import Optional

from engine.gab_index import is_gab_index_file

logger = logging.getLogger(__name__)

# BCP 相关文件扩展名
BCP_EXTENSIONS = {".bcp", ".txt", ".csv", ".tsv", ".dat", ".out", ".asc"}

# GAB_ZIP_INDEX.xml 是包内 schema 权威来源（GA/T 1054）：
# 后缀白名单不含它，必须按文件名单独保留，供解析/入库链路标准化。

# 支持的压缩格式
ARCHIVE_EXTENSIONS = {".zip", ".rar", ".7z", ".gz", ".bz2", ".tar", ".tgz", ".tar.gz", ".tar.bz2"}

# 防"zip 炸弹"：单次解压累计解出的字节上限（超限即中止）。BCP 档案较大，默认 4GB。
MAX_EXTRACT_TOTAL_BYTES = int(os.getenv("BCP_MAX_EXTRACT_MB", "4096")) * 1024 * 1024
_BLOCK = 1024 * 1024  # 流式拷贝块大小，避免 src.read() 整读到内存


def is_archive(filename: str) -> bool:
    """判断是否为压缩包"""
    name_lower = filename.lower()
    for ext in ARCHIVE_EXTENSIONS:
        if name_lower.endswith(ext):
            return True
    return False


def is_bcp_file(filename: str) -> bool:
    """判断是否为 BCP 相关文件"""
    name_lower = filename.lower()
    # 过滤掉隐藏文件和系统文件
    basename = os.path.basename(filename)
    if basename.startswith(".") or basename.startswith("__"):
        return False
    for ext in BCP_EXTENSIONS:
        if name_lower.endswith(ext):
            return True
    return False


def _copy_capped(src, dst):
    """流式拷贝并累计解压字节，超过总量上限（防 gz/bz2 压缩炸弹）即中止。"""
    total = 0
    while True:
        chunk = src.read(_BLOCK)
        if not chunk:
            break
        total += len(chunk)
        if total > MAX_EXTRACT_TOTAL_BYTES:
            raise RuntimeError(
                f"解压累计大小超过上限 {MAX_EXTRACT_TOTAL_BYTES // (1024 * 1024)}MB，"
                f"疑似异常超大压缩包，已中止"
            )
        dst.write(chunk)
    return total


def _guard_extracted_dir(extract_dir: str) -> None:
    """解压后校验目录内文件总量，超限即清理并中止（防 7z/rar 合包炸弹）。"""
    total = 0
    for root, _dirs, files in os.walk(extract_dir):
        for fname in files:
            try:
                total += os.path.getsize(os.path.join(root, fname))
            except OSError:
                pass
            if total > MAX_EXTRACT_TOTAL_BYTES:
                shutil.rmtree(extract_dir, ignore_errors=True)
                raise RuntimeError(
                    f"解压累计大小超过上限 {MAX_EXTRACT_TOTAL_BYTES // (1024 * 1024)}MB，"
                    f"疑似异常超大压缩包，已中止"
                )


def extract_archive(archive_path: str, extract_dir: str) -> list[str]:
    """
    解压压缩包，返回提取到的 BCP 文件列表
    
    支持:
    - zip: Python 内置
    - tar/tgz/tar.gz/tar.bz2: Python 内置
    - gz: Python 内置 (单文件)
    - bz2: Python 内置 (单文件)
    - 7z: py7zr
    - rar: 尝试使用 unrar 命令行工具
    """
    extracted_bcp_files = []
    archive_lower = archive_path.lower()

    try:
        if archive_lower.endswith(".zip"):
            extracted_bcp_files = _extract_zip(archive_path, extract_dir)

        elif any(archive_lower.endswith(ext) for ext in (".tar", ".tar.gz", ".tgz", ".tar.bz2")):
            extracted_bcp_files = _extract_tar(archive_path, extract_dir)

        elif archive_lower.endswith(".gz") and not archive_lower.endswith(".tar.gz") and not archive_lower.endswith(".tgz"):
            extracted_bcp_files = _extract_gz(archive_path, extract_dir)

        elif archive_lower.endswith(".bz2") and not archive_lower.endswith(".tar.bz2"):
            extracted_bcp_files = _extract_bz2(archive_path, extract_dir)

        elif archive_lower.endswith(".7z"):
            extracted_bcp_files = _extract_7z(archive_path, extract_dir)

        elif archive_lower.endswith(".rar"):
            extracted_bcp_files = _extract_rar(archive_path, extract_dir)

        else:
            logger.warning(f"不支持的压缩格式: {archive_path}")
            return []

    except Exception as e:
        logger.error(f"解压失败: {archive_path}: {e}")
        # 即使解压失败，也返回已提取的文件
        return extracted_bcp_files

    logger.info(f"从 {os.path.basename(archive_path)} 提取了 {len(extracted_bcp_files)} 个 BCP 文件")
    return extracted_bcp_files


def _extract_zip(zip_path: str, extract_dir: str) -> list[str]:
    """解压 zip 文件（含 zip-slip 防护、流式拷贝、按实际解压字节累计防炸弹）。

    仅对 BCP 后缀成员做实际解压，并用 _copy_capped 按实际写出的字节累计上限即中止，
    从而避免「声明 file_size 与实际解压字节不符」的经典/变体 zip 炸弹绕过。
    """
    bcp_files = []
    try:
        with zipfile.ZipFile(zip_path, "r") as zf:
            # 安全检查：防止 zip slip 攻击
            for member in zf.namelist():
                # 跳过目录
                if member.endswith("/") or member.endswith("\\"):
                    continue
                # 提取文件路径（去掉可能的 ../ 路径穿越）
                safe_name = os.path.basename(member)
                if not safe_name:
                    continue
                if is_gab_index_file(safe_name):
                    # 索引文件解出保留，但不作为数据文件返回（schema 来源，非 BCP 数据）
                    dest_path = os.path.join(extract_dir, safe_name)
                    with zf.open(member) as src, open(dest_path, "wb") as dst:
                        _copy_capped(src, dst)
                    continue
                if is_bcp_file(safe_name):
                    dest_path = os.path.join(extract_dir, safe_name)
                    with zf.open(member) as src, open(dest_path, "wb") as dst:
                        # 按实际解压字节累计防炸弹（而非仅看声明 file_size）
                        written = _copy_capped(src, dst)
                    bcp_files.append(dest_path)
    except RuntimeError as e:
        if "超过上限" in str(e):
            shutil.rmtree(extract_dir, ignore_errors=True)
        raise
    return bcp_files


def _extract_tar(tar_path: str, extract_dir: str) -> list[str]:
    """解压 tar/tgz/tar.gz/tar.bz2 文件（流式拷贝 + 总量上限）"""
    bcp_files = []
    total_written = 0
    mode = "r:*"  # 自动检测压缩类型
    with tarfile.open(tar_path, mode) as tf:
        for member in tf.getmembers():
            if member.isfile():
                safe_name = os.path.basename(member.name)
                if not safe_name:
                    continue
                total_written += member.size
                if total_written > MAX_EXTRACT_TOTAL_BYTES:
                    raise RuntimeError(
                        f"解压累计大小超过上限 {MAX_EXTRACT_TOTAL_BYTES // (1024 * 1024)}MB，已中止"
                    )
                if is_gab_index_file(safe_name):
                    # 索引文件解出保留，但不作为数据文件返回（schema 来源，非 BCP 数据）
                    dest_path = os.path.join(extract_dir, safe_name)
                    with tf.extractfile(member) as src, open(dest_path, "wb") as dst:
                        shutil.copyfileobj(src, dst, _BLOCK)
                    continue
                if is_bcp_file(safe_name):
                    dest_path = os.path.join(extract_dir, safe_name)
                    with tf.extractfile(member) as src:
                        with open(dest_path, "wb") as dst:
                            shutil.copyfileobj(src, dst, _BLOCK)
                    bcp_files.append(dest_path)
    return bcp_files


def _extract_gz(gz_path: str, extract_dir: str) -> list[str]:
    """解压 .gz 单文件"""
    # gz 通常只压缩一个文件，输出文件名去掉 .gz
    basename = os.path.basename(gz_path)
    if basename.lower().endswith(".gz"):
        out_name = basename[:-3]
    else:
        out_name = basename + "_extracted"

    if not is_bcp_file(out_name):
        return []

    dest_path = os.path.join(extract_dir, out_name)
    with gzip.open(gz_path, "rb") as src, open(dest_path, "wb") as dst:
        _copy_capped(src, dst)

    return [dest_path]


def _extract_bz2(bz2_path: str, extract_dir: str) -> list[str]:
    """解压 .bz2 单文件"""
    basename = os.path.basename(bz2_path)
    if basename.lower().endswith(".bz2"):
        out_name = basename[:-4]
    else:
        out_name = basename + "_extracted"

    if not is_bcp_file(out_name):
        return []

    dest_path = os.path.join(extract_dir, out_name)
    with bz2.open(bz2_path, "rb") as src, open(dest_path, "wb") as dst:
        _copy_capped(src, dst)

    return [dest_path]


def _extract_7z(seven_z_path: str, extract_dir: str) -> list[str]:
    """解压 7z 文件"""
    bcp_files = []
    try:
        import py7zr
        with py7zr.SevenZipFile(seven_z_path, "r") as zf:
            file_list = zf.getnames()
            # 解压到临时目录
            temp_dir = os.path.join(extract_dir, "_7z_temp")
            os.makedirs(temp_dir, exist_ok=True)
            zf.extractall(temp_dir)
            _guard_extracted_dir(temp_dir)  # 超总量上限自动清理并中止（防炸弹）

            # 搜索 BCP 文件
            for root, dirs, files in os.walk(temp_dir):
                for fname in files:
                    if is_gab_index_file(fname):
                        # 索引文件移到顶层保留（schema 来源），不作为数据文件返回
                        dest_path = os.path.join(extract_dir, fname)
                        if not os.path.exists(dest_path):
                            shutil.move(os.path.join(root, fname), dest_path)
                        continue
                    if is_bcp_file(fname):
                        src_path = os.path.join(root, fname)
                        # 移到 extract_dir 顶层
                        dest_path = os.path.join(extract_dir, fname)
                        # 处理重名
                        counter = 1
                        while os.path.exists(dest_path):
                            name_parts = os.path.splitext(fname)
                            dest_path = os.path.join(
                                extract_dir,
                                f"{name_parts[0]}_{counter}{name_parts[1]}"
                            )
                            counter += 1
                        shutil.move(src_path, dest_path)
                        bcp_files.append(dest_path)
            
            # 清理临时目录
            shutil.rmtree(temp_dir, ignore_errors=True)

    except ImportError:
        logger.warning("py7zr 未安装，尝试使用 7z 命令行")
        bcp_files = _extract_with_7z_cmd(seven_z_path, extract_dir)
    except Exception as e:
        logger.error(f"7z 解压失败: {e}")
        # 尝试命令行
        bcp_files = _extract_with_7z_cmd(seven_z_path, extract_dir)

    return bcp_files


def _extract_rar(rar_path: str, extract_dir: str) -> list[str]:
    """解压 rar 文件（需要 unrar 命令行工具）"""
    bcp_files = []

    # 尝试使用 unrar 命令行
    try:
        import subprocess
        cmd = ["unrar", "x", "-o+", rar_path, extract_dir + os.sep]
        result = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
        
        if result.returncode == 0:
            _guard_extracted_dir(extract_dir)  # 超总量上限自动清理并中止（防炸弹）
            for root, dirs, files in os.walk(extract_dir):
                for fname in files:
                    if is_bcp_file(fname):
                        bcp_files.append(os.path.join(root, fname))
        else:
            logger.warning(f"unrar 命令失败: {result.stderr}")
    except FileNotFoundError:
        logger.warning("unrar 命令行工具未找到，无法解压 rar 文件")
    except Exception as e:
        logger.error(f"rar 解压失败: {e}")

    return bcp_files


def _extract_with_7z_cmd(archive_path: str, extract_dir: str) -> list[str]:
    """使用 7z 命令行工具解压（回退方案）"""
    bcp_files = []
    try:
        import subprocess
        # 尝试常见的 7z 路径
        cmd = ["7z", "x", f"-o{extract_dir}", "-y", archive_path]
        result = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
        
        if result.returncode == 0:
            _guard_extracted_dir(extract_dir)  # 超总量上限自动清理并中止（防炸弹）
            for root, dirs, files in os.walk(extract_dir):
                for fname in files:
                    if is_bcp_file(fname):
                        bcp_files.append(os.path.join(root, fname))
    except FileNotFoundError:
        logger.warning("7z 命令行工具未找到")
    except Exception as e:
        logger.error(f"7z 命令行解压失败: {e}")

    return bcp_files
