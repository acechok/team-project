"""
大模型客户端 - OpenAI 兼容 API
支持本地部署模型（vLLM、Ollama、LM Studio 等）
"""
import asyncio
import contextvars
import json
import logging
import random
import ssl
import aiohttp
from typing import Optional

from config import (
    LLM_API_URL, LLM_API_KEY, LLM_MODEL, LLM_MAX_TOKENS, LLM_CONTEXT_LENGTH,
    LLM_TEMPERATURE, LLM_TIMEOUT, LLM_ENABLED, LLM_MAX_CONCURRENCY,
    LLM_STREAM, LLM_STREAM_CHUNK_TIMEOUT,
    LLM_JSON_MODE, LLM_JSON_DOWNGRADE_AFTER,
)

logger = logging.getLogger(__name__)

# Windows 上 aiohttp 3.7.x 即使传了正确的 SSL 上下文也不生效（OpenSSL BIO 层找不到
# 系统 CA 证书），导致 ClientConnectorSSLError。curl 用 Windows 原生 TLS 没此问题。
# 修复：优先用 certifi CA 包构建 SSL 上下文；若不可用则 ssl=False 关闭验证（内网/已知 API 可接受）。
try:
    import certifi
    _cafile = certifi.where()
    import os
    os.environ["SSL_CERT_FILE"] = _cafile
    os.environ["REQUESTS_CA_BUNDLE"] = _cafile
    _ssl_ctx = ssl.create_default_context(cafile=_cafile)
    # aiohttp 3.7.x 在 Windows 上可能忽略 ssl=SSLContext，用 ssl=False 兜底
    import platform
    if platform.system() == "Windows":
        _ssl_ctx = False  # Windows 上直接关闭验证，避免 BIO 层找不到 CA 的已知问题
except ImportError:
    _ssl_ctx = None  # certifi 未安装时回退默认行为（Linux 一般无需）

# 重试配置（对齐 TrailRAG：429 与"瞬时/读超时"分开判定、全抖动退避防重试风暴）
MAX_RETRIES = 3                       # 5xx/网络瞬时错误最大重试次数
RETRY_BASE_DELAY = 2                  # 指数退避基数(秒)
RETRY_MAX_DELAY = 30                  # 指数退避上限(秒)，防止无限叠加
MAX_429_RETRIES = 3                   # 限流(429)最大额外重试次数
RETRY_429_BASE_DELAY = 2              # 限流退避基数(秒)
RETRY_429_MAX_DELAY = 30              # 限流退避上限(秒)
RETRY_CHAT_DELAY = 1                  # chat() 级空内容重试的固定间隔
INPUT_BUDGET_RATIO = 0.7              # 工具环输入累积预算占上下文窗口比例；超阈值提前收敛，防上下文爆炸
_MAX_TOOL_RESULT = 8000               # 单条工具结果进上下文的字符上限

# 瞬时错误（含"两 chunk 间隔无数据"的读超时）重试次数：长文本生成慢时服务端会节流暂停，
# 重试只是再占槽更久，主修复是流式 + chunk 间隔超时，故只兜底 1 次，避免无效占用并发槽。
_TRANSIENT_MAX_RETRIES = 1

# 429 / 限流特征串
_RATE_LIMIT_MARKERS = ("429", "rate limit", "too many requests", "limit exceeded", "需要稍后")
# 瞬时错误特征串（超时/连接重置等），配合类型判定使用
_TRANSIENT_MARKERS = (
    "timeout", "timed out", "timeout reading data", "read timed out",
    "connection reset", "connection aborted", "broken pipe",
    "connection closed", "cannot connect", "server disconnected", "eof",
)


def _is_rate_limit(exc: BaseException) -> bool:
    msg = str(exc).lower()
    return any(m in msg for m in _RATE_LIMIT_MARKERS)


def _is_transient(exc: BaseException) -> bool:
    if isinstance(exc, (asyncio.TimeoutError, aiohttp.ClientConnectorError,
                        aiohttp.ServerDisconnectedError, aiohttp.ClientPayloadError)):
        return True
    msg = str(exc).lower()
    return any(m in msg for m in _TRANSIENT_MARKERS)


def _full_jitter_backoff(attempt: int, base: float, cap: float) -> float:
    """全抖动指数退避：wait = uniform(0, min(cap, base * 2**attempt))。
    多个任务/方向同时重试时分散时间点，避免同步重试风暴加剧网关限流。"""
    expo = min(cap, base * (2 ** attempt))
    return random.uniform(0, expo)

# 全局 LLM 并发信号量：所有任务、所有方向共享，
# 限制同时发往 API 的请求数，避免多用户并发分析触发 DeepSeek 限流(429)
_llm_semaphore = asyncio.Semaphore(LLM_MAX_CONCURRENCY)

# 每任务 LLM 配额信号量（contextvar）：一个分析任务在入口处 set 自己的配额信号量，
# 该任务内所有并发方向/分片共享它，从而"单任务最多占用 X 个全局并发槽"，
# 避免一个重任务占满全部全局并发、拖垮其他用户任务。子任务(contextvars 传播)自动继承。
_llm_task_quota = contextvars.ContextVar("bcp_llm_task_quota", default=None)


def set_task_llm_quota(quota: Optional["asyncio.Semaphore"]) -> None:
    """任务入口调用：绑定本任务专属的 LLM 配额信号量（None 表示不限制单任务并发）。"""
    _llm_task_quota.set(quota)


async def _acquire_llm_slots():
    """双层获取并发允许：先取"本任务配额"（若有），再取"全局并发"。返回释放用的槽位列表。"""
    quota = _llm_task_quota.get()
    if quota is not None:
        await quota.acquire()
    await _llm_semaphore.acquire()
    return quota


def _release_llm_slots(quota) -> None:
    if quota is not None:
        try:
            quota.release()
        except (ValueError, RuntimeError):
            pass
    try:
        _llm_semaphore.release()
    except (ValueError, RuntimeError):
        pass


# 进程级共享 HTTP 会话：复用 TCP 连接（keep-alive）。原先每次 chat/completions 请求都
# 新建 aiohttp.ClientSession，意味着每次都重做 TCP 三次握手 + TLS 握手；一次分析含
# 几十上百次 LLM 调用（分片提取/漏网复核/工具环/汇总），内网 HTTPS 下累计耗时可观。
# 会话按事件循环绑定：Web 服务主循环内全局复用；若循环已关闭/切换则惰性重建。
_shared_session: Optional[aiohttp.ClientSession] = None
_shared_session_loop = None


async def _get_shared_session() -> aiohttp.ClientSession:
    global _shared_session, _shared_session_loop
    loop = asyncio.get_running_loop()
    if _shared_session is not None and not _shared_session.closed and _shared_session_loop is loop:
        return _shared_session
    # 旧会话绑定在其它/已结束循环上，不能跨循环关闭，直接解除引用（GC 回收）
    _shared_session = aiohttp.ClientSession(
        connector=aiohttp.TCPConnector(
            limit=max(LLM_MAX_CONCURRENCY * 2, 16),
            limit_per_host=max(LLM_MAX_CONCURRENCY * 2, 16),
            keepalive_timeout=120,
            enable_cleanup_closed=True,
            ssl=_ssl_ctx,
        ),
    )
    _shared_session_loop = loop
    return _shared_session


class LLMClient:
    """OpenAI 兼容的异步 LLM 客户端"""

    def __init__(self):
        self.api_url = LLM_API_URL.rstrip("/")
        self.api_key = LLM_API_KEY
        self.model = LLM_MODEL
        self.max_tokens = LLM_MAX_TOKENS
        self.context_length = LLM_CONTEXT_LENGTH
        self.temperature = LLM_TEMPERATURE
        self.timeout = LLM_TIMEOUT
        self.enabled = LLM_ENABLED
        self.stream = LLM_STREAM                 # SSE 流式接收开关
        # 最近一次调用失败的"人话"原因（空内容预算耗尽/HTTP 状态等）。桥接
        # 层把 llm_failed 带上它，让界面显示真实原因而不是「模型未返回内容」。
        self.last_error = ""
        # 非流式路径的推理预算上调建议值（_extract_content 检测到时设置，
        # _chat_once 重放一次后清零）。
        self._pending_budget_boost = 0
        self.chunk_timeout = LLM_STREAM_CHUNK_TIMEOUT   # 两个 chunk 间隔超时(秒)
        # 结构化输出（response_format={"type":"json_object"}）开关。
        # 仅对「要求纯 JSON 输出」的提取类调用生效，把"靠 prompt 约束"升级为
        # "服务端强制"，显著降低 JSON 解析失败率。
        self.json_mode = LLM_JSON_MODE
        # 降级标记：并非所有 OpenAI 兼容服务都支持 response_format。
        # 连续 JSON_MODE_DOWNGRADE_AFTER 次带参调用失败后，判定该服务不支持，
        # 永久回退为不带参（仅提示词约束），避免每次都白跑一轮。
        self._json_unsupported = False
        self._json_fail_streak = 0

    def _fit_max_tokens(self, messages: list[dict]) -> int:
        """根据输入长度动态调整输出上限，避免超出模型上下文窗口"""
        total_chars = sum(len(str(m.get("content", ""))) for m in messages)
        # 保守估算：中文场景 1 字符 ≈ 1 token（最坏情况）
        estimated_input_tokens = total_chars
        # 预留 1024 token 安全余量
        headroom = self.context_length - estimated_input_tokens - 1024
        effective = min(self.max_tokens, max(1024, headroom))
        if effective != self.max_tokens:
            logger.warning(
                f"输入约 {estimated_input_tokens} tokens，输出上限由 {self.max_tokens} 调整为 {effective}"
            )
        return effective

    def _fit_messages(self, messages: list[dict], reserve: int = 2048) -> list[dict]:
        """若输入消息总字符数超过上下文窗口，则硬切最后一条 user 内容到安全范围。

        仅缩输出(_fit_max_tokens)无法缓解"输入本身就超窗口"，故在发送前直接截断输入，
        避免模型因请求超限返回 4xx 错误。
        """
        hard_limit = self.context_length - reserve
        total = sum(len(str(m.get("content", "")) or "") for m in messages)
        if total <= hard_limit:
            return messages
        logger.warning(f"输入超上下文({total}>{hard_limit})，硬截断最后一条 user 内容")
        out = [dict(m) for m in messages]
        for i in range(len(out) - 1, -1, -1):
            if out[i].get("role") == "user":
                c = str(out[i].get("content", "") or "")
                allow = max(1, hard_limit - (total - len(c)))
                if len(c) > allow:
                    out[i]["content"] = c[:allow] + "\n...(输入已截断：超出模型上下文上限)"
                break
        return out

    async def _post(self, payload: dict) -> Optional[dict]:
        """发送一次 chat/completions 请求（非流式，返回 JSON）。含分类重试：429 全抖动退避、5xx 指数退避、
        瞬时错误(连接/读超时)兜底重试、全局并发信号量。成功返回 JSON data，失败返回 None。
        注：主要分析路径(chat)走流式 _post_stream，本方法供工具环等需要完整 JSON(含 tool_calls)的场景用。"""
        headers = {
            "Content-Type": "application/json",
            "Authorization": f"Bearer {self.api_key}",
        }
        url = f"{self.api_url}/chat/completions"
        # 总尝试数上限，避免死循环
        max_total_attempts = MAX_429_RETRIES + MAX_RETRIES + _TRANSIENT_MAX_RETRIES + 2
        quota = await _acquire_llm_slots()
        try:
            attempt = 0
            rate_retries = 0
            while attempt < max_total_attempts:
                attempt += 1
                try:
                    timeout = aiohttp.ClientTimeout(
                        total=self.timeout,
                        connect=30,
                        sock_connect=30,
                        sock_read=self.timeout,
                    )
                    # 共享 keep-alive 会话；timeout 按请求覆盖，语义与逐次新建会话一致
                    session = await _get_shared_session()
                    async with session.post(url, json=payload, headers=headers, timeout=timeout) as resp:
                        if resp.status == 200:
                            return await resp.json()
                        if resp.status == 429:
                            if rate_retries < MAX_429_RETRIES:
                                rate_retries += 1
                                wait = _full_jitter_backoff(rate_retries, RETRY_429_BASE_DELAY, RETRY_429_MAX_DELAY)
                                logger.warning(
                                    f"LLM 触发限流(429)，第{rate_retries}/{MAX_429_RETRIES}次，全抖动退避{wait:.1f}s后重试...")
                                await asyncio.sleep(wait)
                                continue
                            logger.error(f"LLM 限流(429)重试{MAX_429_RETRIES}次仍失败")
                            return None
                        body = await resp.text()
                        if resp.status >= 500:
                            if attempt <= MAX_RETRIES:
                                wait = _full_jitter_backoff(attempt, RETRY_BASE_DELAY, RETRY_MAX_DELAY)
                                logger.warning(
                                    f"LLM 服务端错误 HTTP {resp.status}，全抖动退避{wait:.1f}s后重试 {attempt}/{MAX_RETRIES}...")
                                await asyncio.sleep(wait)
                                continue
                            logger.error(f"LLM 服务端错误 HTTP {resp.status} 重试仍失败 - {body[:300]}")
                            return None
                        logger.error(f"LLM 调用失败: HTTP {resp.status} - {body[:300]}")
                        return None
                except (aiohttp.ClientError, asyncio.TimeoutError, OSError) as e:
                    if _is_transient(e) and attempt <= _TRANSIENT_MAX_RETRIES:
                        wait = _full_jitter_backoff(attempt, RETRY_BASE_DELAY, RETRY_MAX_DELAY)
                        logger.warning(
                            f"LLM 瞬时错误({type(e).__name__}: {e})，全抖动退避{wait:.1f}s后兜底重试 {attempt}/{_TRANSIENT_MAX_RETRIES}...")
                        await asyncio.sleep(wait)
                        continue
                    if attempt > 1:
                        logger.warning(f"LLM 网络错误已重试{attempt - 1}次仍失败({type(e).__name__}: {e})")
                    else:
                        logger.error(f"LLM 网络错误: {e}")
                    return None
                except Exception as e:
                    logger.error(f"LLM 调用异常: {e}")
                    return None
            return None
        finally:
            _release_llm_slots(quota)

    async def _post_stream(self, payload: dict, headers: dict,
                           _retried_budget: bool = False) -> Optional[str]:
        """流式接收单个 chat/completions 响应：SSE 逐 chunk 收集 content。

        chunk 间隔超时(self.chunk_timeout)：服务端"长时间完全没有新数据"才判超时，
        只要还在吐 token 就永不超时——从机制上根治长生成被整次硬超时误杀的问题。
        成功返回完整文本，失败返回 None（原因留痕 self.last_error）。

        推理模型预算自适应：推理型模型（deepseek-r*/v4-flash 等）会先在
        ``reasoning_content`` 里写思维链、最后才产出 content，而思维链同样计入
        max_tokens。小 max_tokens 的调用（方向提取 900、AI 摘要 1600）会被
        思维链整段烧光（finish_reason=length、正文 0 字）。检测到这种"预算被
        推理吃光"的形态时，把输出上限提到安全值自动重放一次——只重放一次，
        防止思维链确实巨长时无限翻倍。
        """
        url = f"{self.api_url}/chat/completions"
        # 总超时兜底防挂死：chunk 间隔超时为主判定，但若服务端建立连接后始终不吐数据
        # （也不触发 sock_read 断开），需一个硬上限避免方向永久挂起。给足 10 分钟。
        timeout = aiohttp.ClientTimeout(
            total=max(600, self.chunk_timeout * 4),
            connect=30,
            sock_connect=30,
            sock_read=self.chunk_timeout,
        )
        # 流式同样受双层并发限流（任务配额 + 全局），防止流式路径绕过并发限制、
        # 单任务并发无限膨胀占满全部全局并发槽。
        quota = await _acquire_llm_slots()
        try:
            # 共享 keep-alive 会话；timeout 按请求覆盖，语义与逐次新建会话一致
            session = await _get_shared_session()
            async with session.post(url, json=payload, headers=headers, timeout=timeout) as resp:
                if resp.status != 200:
                    body = await resp.text()
                    if resp.status == 429:
                        raise aiohttp.ClientResponseError(
                            resp.request_info, resp.history, status=429,
                            message=f"HTTP 429 rate limit: {body[:300]}")
                    self.last_error = f"HTTP {resp.status} - {body[:200]}"
                    logger.error(f"LLM 流式调用失败: HTTP {resp.status} - {body[:300]}")
                    return None
                parts: list[str] = []
                reasoning_chars = 0
                finish = None
                usage = None
                async for line in resp.content:
                    if not line.startswith(b"data:"):
                        continue
                    data = line[len(b"data:"):].strip()
                    if not data or data == b"[DONE]":
                        continue
                    try:
                        chunk = json.loads(data)
                    except json.JSONDecodeError:
                        continue
                    if isinstance(chunk.get("usage"), dict):
                        usage = chunk["usage"]
                    choices = chunk.get("choices") or [{}]
                    delta = choices[0].get("delta", {}) or {}
                    text = delta.get("content") or ""
                    if text:
                        parts.append(text)
                    rc = delta.get("reasoning_content") or ""
                    if rc:
                        reasoning_chars += len(rc)
                    if choices[0].get("finish_reason"):
                        finish = choices[0]["finish_reason"]
                full = "".join(parts)
                if not full.strip():
                    # 推理模型预算被思维链烧光：finish=length 且全部产出都是
                    # reasoning。把输出上限提到安全值重放一次。
                    if (finish == "length" and reasoning_chars > 0
                            and not _retried_budget):
                        requested = int(payload.get("max_tokens") or 0)
                        boosted = max(requested * 4, 4096,
                                      min(self.max_tokens or 0, 8192))
                        boosted = max(boosted, requested)  # 不降不该降的
                        if boosted != requested:
                            logger.warning(
                                "推理模型输出预算耗尽于思维链"
                                f"（max_tokens={requested}，reasoning {reasoning_chars} 字符、"
                                f"正文 0 字符，finish=length），提高到 {boosted} 重放一次")
                            retry_payload = dict(payload)
                            retry_payload["max_tokens"] = boosted
                            return await self._post_stream(
                                retry_payload, headers, _retried_budget=True)
                    if reasoning_chars > 0:
                        self.last_error = (
                            f"模型只输出了思维链（reasoning {reasoning_chars} 字符）"
                            "没有正文——输出预算(max_tokens)被推理耗尽")
                    else:
                        self.last_error = "流式响应正文为空（0 字符）"
                    logger.error("LLM 流式返回空内容(0字符)，视为异常将重试")
                    return None
                logger.info(f"LLM 调用成功(流式): {len(full)} 字符")
                return full
        except (aiohttp.ClientError, asyncio.TimeoutError, OSError) as e:
            self.last_error = f"{type(e).__name__}: {e}"
            raise  # 交由调用方 _chat_once 分类重试判定类型
        except Exception as e:
            self.last_error = f"{type(e).__name__}: {e}"
            logger.error(f"LLM 流式调用异常: {e}")
            return None
        finally:
            _release_llm_slots(quota)

    def _extract_content(self, data: dict, payload: Optional[dict] = None) -> Optional[str]:
        """从 data 提取文本内容；空响应视为异常返回 None。

        推理模型预算耗尽检测（非流式路径）：finish=length 且思维链有产出而
        正文为空 = max_tokens 被推理烧光。此时把建议上调值记到
        ``self._pending_budget_boost``，由 _chat_once 重放一次（与流式路径
        _post_stream 的内置重放对齐）。
        """
        self._pending_budget_boost = 0
        if not data:
            return None
        try:
            choice = data["choices"][0]
            content = choice["message"]["content"] or ""
        except (KeyError, IndexError):
            return None
        if not content.strip():
            reasoning = str((choice.get("message") or {}).get("reasoning_content") or "")
            finish = choice.get("finish_reason")
            if finish == "length" and reasoning and payload is not None:
                requested = int(payload.get("max_tokens") or 0)
                boosted = max(requested * 4, 4096,
                              min(self.max_tokens or 0, 8192), requested)
                if boosted != requested and not payload.get("_budget_retried"):
                    self._pending_budget_boost = boosted
                    logger.warning(
                        "推理模型输出预算耗尽于思维链"
                        f"（max_tokens={requested}，reasoning {len(reasoning)} 字符、"
                        f"正文 0 字符，finish=length），建议上调到 {boosted} 重放")
                else:
                    self.last_error = "输出预算(max_tokens)被推理耗尽，上调重放后仍无正文"
            elif reasoning:
                self.last_error = f"模型只输出了思维链（reasoning {len(reasoning)} 字符）没有正文"
            else:
                self.last_error = "模型返回正文为空（0 字符）"
            logger.error("LLM 返回空内容(0字符)，视为异常将重试")
            return None
        return content

    async def _chat_once(self, messages: list[dict], response_format: Optional[dict] = None,
                         max_output: Optional[int] = None) -> Optional[str]:
        """单次 LLM 调用（内部含分类重试：429/瞬时错误）。max_output 可额外硬性限制输出上限。"""
        if not self.enabled:
            logger.warning("LLM 未启用（未配置 LLM_API_KEY），无法调用")
            return None

        messages = self._fit_messages(messages)
        mt = self._fit_max_tokens(messages)
        if max_output is not None:
            mt = min(mt, max_output)
        payload = {
            "model": self.model,
            "messages": messages,
            "max_tokens": mt,
            "temperature": self.temperature,
        }
        if response_format:
            payload["response_format"] = response_format

        if self.stream:
            headers = {
                "Content-Type": "application/json",
                "Authorization": f"Bearer {self.api_key}",
            }
            payload["stream"] = True
            payload["stream_options"] = {"include_usage": True}
            rate_retries = 0
            attempt = 0
            # 总尝试上限：429 + 瞬时各分配独立计数器
            max_total_attempts = MAX_429_RETRIES + _TRANSIENT_MAX_RETRIES + 2
            transient_retries = 0
            while attempt < max_total_attempts:
                attempt += 1
                try:
                    result = await self._post_stream(payload, headers)
                    if result is not None:
                        return result
                    return None  # 非瞬时/非429的确定性失败(如HTTP 4xx)，不再重试
                except asyncio.CancelledError:
                    # 批跑取消/任务中止依赖 CancelledError 逐层传播；吞掉它会把
                    # 「取消」变成「等完整 HTTP 超时后才返回 None」（BaseException
                    # 兜底的另一面事故）。必须原样上抛。
                    raise
                except BaseException as e:  # 网络/429 由 _post_stream re-raise
                    if _is_rate_limit(e):
                        if rate_retries < MAX_429_RETRIES:
                            rate_retries += 1
                            wait = _full_jitter_backoff(rate_retries, RETRY_429_BASE_DELAY, RETRY_429_MAX_DELAY)
                            logger.warning(f"LLM 流式触发限流(429)，第{rate_retries}/{MAX_429_RETRIES}次，全抖动退避{wait:.1f}s后重试...")
                            await asyncio.sleep(wait)
                            continue
                        logger.error(f"LLM 流式限流(429)重试{MAX_429_RETRIES}次仍失败")
                        return None
                    if _is_transient(e):
                        if transient_retries < _TRANSIENT_MAX_RETRIES:
                            transient_retries += 1
                            wait = _full_jitter_backoff(transient_retries, RETRY_BASE_DELAY, RETRY_MAX_DELAY)
                            logger.warning(f"LLM 流式瞬时错误({type(e).__name__}: {e})，全抖动退避{wait:.1f}s后兜底重试 {transient_retries}/{_TRANSIENT_MAX_RETRIES}...")
                            await asyncio.sleep(wait)
                            continue
                        logger.warning(f"LLM 流式瞬时错误重试{_TRANSIENT_MAX_RETRIES}次仍失败({type(e).__name__}: {e})")
                        return None
                    logger.error(f"LLM 流式调用异常: {e}")
                    return None
            return None

        data = await self._post(payload)
        content = self._extract_content(data, payload)
        if content is not None:
            logger.info(f"LLM 调用成功: {len(content)} 字符")
            return content
        # 推理模型预算耗尽：按建议上调值重放一次（仅一次，防无限翻倍）
        boost = getattr(self, "_pending_budget_boost", 0)
        if boost:
            self._pending_budget_boost = 0
            retry_payload = dict(payload)
            retry_payload["max_tokens"] = boost
            retry_payload["_budget_retried"] = True
            logger.info(f"推理预算耗尽，上调 max_tokens 到 {boost} 重放一次")
            data2 = await self._post(retry_payload)
            content2 = self._extract_content(data2, retry_payload)
            if content2 is not None:
                logger.info(f"LLM 调用成功(预算上调重放): {len(content2)} 字符")
                return content2
        return None

    async def chat(self, messages: list[dict], response_format: Optional[dict] = None,
                   max_retries: int = MAX_RETRIES, max_output: Optional[int] = None) -> Optional[str]:
        """
        发送消息到 LLM，带重试（指数退避）
        
        Args:
            messages: [{"role": "system/user/assistant", "content": "..."}]
            response_format: {"type": "json_object"} 用于结构化输出
            max_retries: 最大重试次数
            max_output: 额外硬性输出上限(token)。用于「方向提取」等场景防止模型写入超长文本
                        （输入小时 _fit_max_tokens 会放行到全窗口，可能产出 16 万字符导致极慢）。
        
        Returns:
            LLM 响应文本，失败返回 None
        """
        # 结构化输出自动降级：调用方只声明"我要 JSON"（json_mode=True），
        # 是否真的把 response_format 发出去由本方法按服务实际能力决定。
        use_rf = None
        if response_format:
            if not self.json_mode or self._json_unsupported:
                use_rf = None
            else:
                use_rf = response_format

        last_error = None
        for attempt in range(max_retries):
            if attempt > 0:
                # 固定短间隔：网络/429/5xx 的指数退避已在 _post 内完成，这里仅兜底空内容重试
                logger.warning(f"LLM 重试 {attempt}/{max_retries - 1}，等待 {RETRY_CHAT_DELAY}s...")
                await asyncio.sleep(RETRY_CHAT_DELAY)

            result = await self._chat_once(messages, use_rf, max_output)
            if result is not None:
                self._json_fail_streak = 0      # 成功即清零，偶发失败不会误判为不支持
                return result
            last_error = f"第{attempt + 1}次尝试失败"

            # 带 response_format 失败：可能是服务端不支持该参数（HTTP 400 确定性失败），
            # 而非模型真的没产出。降级为不带参再走一轮重试，仍失败才算真失败。
            if use_rf is not None:
                self._json_fail_streak += 1
                if self._json_fail_streak >= max(1, LLM_JSON_DOWNGRADE_AFTER):
                    self._json_unsupported = True
                    logger.warning(
                        "LLM 结构化输出(response_format)连续失败，判定当前服务不支持，"
                        "后续提取调用永久回退为纯提示词约束（如需重新探测请重启服务）")
                else:
                    logger.warning(
                        f"LLM 结构化输出调用失败({self._json_fail_streak}/"
                        f"{LLM_JSON_DOWNGRADE_AFTER})，本次降级为不带 response_format 重试")
                use_rf = None

        logger.error(f"LLM 调用最终失败: {last_error}")
        return None

    async def chat_with_tools(self, messages: list[dict], tools: list[dict],
                              tool_executor, max_steps: int = 5,
                              audit: object = None) -> Optional[str]:
        """工具调用环：模型可主动调用工具收集信息，最终返回结论文本。

        Args:
            messages: 初始对话（通常最后一条是含任务+可用工具说明的 user 消息）
            tools: OpenAI 函数工具 schema 列表
            tool_executor: async callable(name, args) -> str，执行某个工具并返回结果文本
            max_steps: 工具调用步数上限（防模型乱查/死循环消耗预算）
            audit: 可选，具备审计(name, args, result) 或 .log(tool_name, args, result) 的记录器
        Returns:
            模型最终结论文本；失败返回 None
        """
        if not self.enabled:
            logger.warning("LLM 未启用（未配置 LLM_API_KEY），无法调用")
            return None

        working = list(messages)
        used_tools = set()

        # 输入累积预算：工具环消息只增不减，超阈值即提前收敛（_fit_max_tokens 只收缩输出，不截输入）
        def _m_size(m):
            s = len(str(m.get("content", "") or ""))
            for tc in (m.get("tool_calls") or []):
                s += len(str(tc))
            return s

        used_chars = sum(_m_size(m) for m in working)
        char_budget = int(self.context_length * INPUT_BUDGET_RATIO)

        async def _record(name, args, result):
            try:
                if audit is not None:
                    if callable(getattr(audit, "log", None)):
                        await audit.log(name, args, result)
                    elif callable(audit):
                        await audit(name, args, result)
            except Exception:
                pass

        for _ in range(max_steps):
            # 输入可能随工具结果逐步增长，每步发送前都按窗口回收：截断超长消息，避免第一步即因超窗口 4xx（4xx 不重试）
            working = self._fit_messages(working)
            payload = {
                "model": self.model,
                "messages": working,
                "max_tokens": self._fit_max_tokens(working),
                "temperature": self.temperature,
                "tools": tools,
            }
            data = await self._post(payload)
            if not data:
                logger.error("工具环：LLM 请求失败，中止")
                return None
            try:
                msg = data["choices"][0]["message"]
            except (KeyError, IndexError):
                return None
            tool_calls = msg.get("tool_calls") or []
            content = msg.get("content") or ""

            # 模型给出最终结论（无工具调用）
            if not tool_calls:
                if content.strip():
                    return content
                # 空内容且无工具调用 = 异常
                logger.error("工具环：模型返回空结论，中止")
                return None

            # 有工具调用 → 记录 assistant 消息原样（含 tool_calls）
            working.append({
                "role": "assistant",
                "content": content,
                "tool_calls": tool_calls,
            })
            used_chars += len(content) + sum(len(str(tc)) for tc in tool_calls)
            for tc in tool_calls:
                if not isinstance(tc, dict):
                    working.append({
                        "role": "tool",
                        "tool_call_id": "",
                        "content": "(无效工具调用，已忽略)",
                    })
                    continue
                func = tc.get("function") or {}
                name = func.get("name") if isinstance(func, dict) else None
                call_id = tc.get("id", "")
                if not name:
                    logger.warning(f"工具环：忽略残缺的 tool_call 条目: {str(tc)[:120]}")
                    working.append({
                        "role": "tool",
                        "tool_call_id": call_id,
                        "content": "(该工具调用缺少函数名，已忽略)",
                    })
                    continue
                try:
                    args = json.loads(tc.get("function", {}).get("arguments") or "{}")
                    if not isinstance(args, dict):
                        args = {}
                except Exception:
                    args = {}
                # 重复工具调用检测：同工具+同参数不再执行，直接回空，防死循环
                sig = (name, str(args))
                if sig in used_tools:
                    result = "(该工具调用已执行过，结果相同，不再重复)"
                else:
                    used_tools.add(sig)
                    try:
                        result = await tool_executor(name, args)
                    except Exception as e:
                        result = f"工具执行异常: {e}"
                tool_content = str(result)[:_MAX_TOOL_RESULT]
                working.append({
                    "role": "tool",
                    "tool_call_id": call_id,
                    "content": tool_content,
                })
                used_chars += len(tool_content)
                await _record(name, args, str(result)[:300])
                logger.info(f"工具环: tool={name} args={str(args)[:120]}")

            # 输入累积达预算 → 提前收敛（复用下方"信息收齐"分支生成结论）
            if used_chars >= char_budget:
                logger.warning(
                    f"工具环：输入已达预算({used_chars}字符 >= {char_budget})，提前收敛")
                break

        # 步数上限或输入预算已达：移除 tools，请模型基于已收集信息给出最终结论。
        # 措辞不含"预算耗尽"：早前文案被模型原样转述给用户，读起来像系统在报
        # "tokens 要耗尽"故障；此处只是流程性收尾指令，行为不变。
        working.append({
            "role": "user",
            "content": "工具查询阶段到此为止。请基于以上工具结果直接给出最终结论，尽量简短；若证据不足明确说明。",
        })
        payload = {
            "model": self.model,
            "messages": self._fit_messages(working),
            "max_tokens": self._fit_max_tokens(working),
            "temperature": self.temperature,
        }
        data = await self._post(payload)
        content = self._extract_content(data)
        if content is not None:
            logger.info(f"工具环(预算耗尽)收敛为结论: {len(content)} 字符")
        return content

    async def analyze_data(self, system_prompt: str, user_prompt: str) -> Optional[dict]:
        """
        发送数据分析请求，尝试返回 JSON 结构
        
        Args:
            system_prompt: 系统提示词
            user_prompt: 用户请求（包含数据摘要）
        
        Returns:
            解析后的 JSON 字典，失败返回 None
        """
        if not self.enabled:
            return None

        messages = [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_prompt},
        ]

        response_text = await self.chat(messages)
        # 某些服务商不支持 response_format，改为在 prompt 中要求 JSON

        if not response_text:
            return None

        # 多层 JSON 解析恢复
        import re

        # 1) 直接解析
        try:
            return json.loads(response_text)
        except json.JSONDecodeError:
            pass

        # 2) 提取 {} 之间的内容
        match = re.search(r'\{[\s\S]*\}', response_text)
        if match:
            text = match.group(0)
            try:
                return json.loads(text)
            except json.JSONDecodeError:
                pass

            # 3) 尝试修复截断的 JSON（粗粒度回退，见 try_parse_truncated_json）
            repaired = try_parse_truncated_json(
                text,
                closers=['"}', '"}]}', ']}"}', '"}]}"}', '"},\n}]}'],
                window=500,
            )
            if repaired is not None:
                return repaired

        logger.error(f"LLM 返回非 JSON 格式: {response_text[:300]}")
        return {"error": "response_not_json", "raw": response_text[:500]}


def try_parse_truncated_json(text: str, closers, window: int = 500,
                             fine_chars: int = 64, step: int = 16) -> Optional[dict]:
    """尝试修复截断的 JSON：从尾部回退截断点，拼接候选收尾符后解析。

    旧的字符级逐位回退是 window × closers 次同步 json.loads（最多 2500 次），
    跑在 async 事件循环里会卡住整个引擎进程。这里改混合步长：尾部 fine_chars
    字符内仍逐位回退（最小截断点 = 最可能的真实截断处，优先命中正确修复），
    更深处按 step 粗粒度跳（深截断本就只能猜）。最坏 ~455 次 loads，降 5 倍+。
    成功返回解析结果（dict），失败返回 None，绝不 raise。
    """
    lo = max(len(text) - window, 0)
    cut = len(text)
    while cut >= lo:
        chunk = text[:cut]
        try:
            chunk.encode('utf-8')
        except UnicodeEncodeError:
            # 含代理对等非法编码：继续回退跳过坏字符（前缀性质，更小 cut 同样会踩）
            cut -= 1 if (len(text) - cut) < fine_chars else step
            continue
        for closer in closers:
            try:
                return json.loads(chunk + closer)
            except json.JSONDecodeError:
                continue
        cut -= 1 if (len(text) - cut) < fine_chars else step
    return None


# 全局单例
llm_client = LLMClient()


async def probe() -> dict:
    """LLM 连通性探针：用【当前单例配置】发一次最小 chat/completions 请求。
    返回 {enabled, model, api_url, latency_ms, ok, error}，绝不回显 key。
    用于设置页「模型连通性检测」。未启用时 ok=False 并说明原因。"""
    import time
    inst = llm_client
    base = {
        "enabled": bool(getattr(inst, "enabled", False)),
        "model": getattr(inst, "model", ""),
        "api_url": getattr(inst, "api_url", ""),
        "latency_ms": None, "ok": False, "error": None,
    }
    if not base["enabled"]:
        if not base["api_url"]:
            base["error"] = "未配置 LLM 地址"
        elif not base["model"]:
            base["error"] = "未配置 LLM 模型"
        else:
            base["error"] = "未配置 LLM API Key（或为占位符）"
        return base
    url = f"{inst.api_url}/chat/completions"
    headers = {"Content-Type": "application/json",
               "Authorization": f"Bearer {inst.api_key}"}
    payload = {"model": inst.model, "messages": [{"role": "user", "content": "ping"}],
               "max_tokens": 1, "stream": False}
    timeout = aiohttp.ClientTimeout(total=min(60, max(10, inst.timeout or 60)),
                                    connect=20, sock_read=60)
    t0 = time.perf_counter()
    try:
        async with aiohttp.ClientSession(timeout=timeout,
                                         connector=aiohttp.TCPConnector(ssl=_ssl_ctx)) as session:
            async with session.post(url, json=payload, headers=headers) as resp:
                dt = (time.perf_counter() - t0) * 1000
                base["latency_ms"] = round(dt, 1)
                if resp.status == 200:
                    base["ok"] = True
                else:
                    body = await resp.text()
                    base["error"] = f"HTTP {resp.status}: {body[:160]}"
    except Exception as e:
        base["error"] = f"{type(e).__name__}: {e}"
        base["latency_ms"] = round((time.perf_counter() - t0) * 1000, 1)
    return base
