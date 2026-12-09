"""
配置 v2.0 - 支持大模型配置
"""
import json
import os
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent

UPLOAD_DIR = Path(os.getenv("BCP_UPLOAD_DIR", BASE_DIR / "uploads"))
UPLOAD_DIR.mkdir(parents=True, exist_ok=True)

LOG_DIR = Path(os.getenv("BCP_LOG_DIR", BASE_DIR / "logs"))
LOG_DIR.mkdir(parents=True, exist_ok=True)

WORK_DIR = Path(os.getenv("BCP_WORK_DIR", BASE_DIR / "workspace"))
WORK_DIR.mkdir(parents=True, exist_ok=True)

# 黑话词典库：每个 txt 对应一种案件类型（文件名=类型名），分析方向自动匹配检索
SLANG_DIR = Path(os.getenv("BCP_SLANG_DIR", BASE_DIR / "slang_dicts"))
SLANG_DIR.mkdir(parents=True, exist_ok=True)
# 结构化黑话词典（优先于 *.txt）：[{keyword,category,meaning,variants}]。
# 无 LLM 时 variants 展开进精确/BM25 检索扩大召回；有 LLM 时 meaning 注入做语义识别。
# 文件缺失则自动回退读取 slang_dicts/*.txt（旧纯词格式），保证向后兼容。
SLANG_JSON = Path(os.getenv("BCP_SLANG_JSON", SLANG_DIR / "slang_dict.json"))

# 文本检索变体归一（黑话变体识别）：在 norm_for_search 基础上额外剥离 emoji / 分隔标点，
# 并按同音/形近字映射表归一，使『上汾』『上/分』『上分💰』都能命中词典词『上分』。
# 纯规则、不依赖 LLM；对索引侧与查询侧同口径生效，现有库无需重入库。默认开，设 0 回退旧行为。
TEXT_NORM_VARIANT = os.getenv("BCP_TEXT_NORM_VARIANT", "1").lower() in ("1", "true", "yes", "on")
# 同音/形近字归一映射：默认小集合（常见黑话变体），可在 slang_dicts/variant_map.json 扩展/覆盖。
_HOMOPHONE_DEFAULT = {"汾": "分", "份": "分", "仩": "上", "亻分": "分"}
HOMOPHONE_MAP = dict(_HOMOPHONE_DEFAULT)
try:
    _vm = SLANG_DIR / "variant_map.json"
    if _vm.exists():
        _extra = json.loads(_vm.read_text(encoding="utf-8"))
        if isinstance(_extra, dict):
            HOMOPHONE_MAP.update({str(k): str(v) for k, v in _extra.items()})
            print(f"[config] 已加载变体映射 variant_map.json: +{len(_extra)} 项")
except Exception as e:
    print(f"[config] 加载 variant_map.json 失败，使用默认映射: {e}")

# 模块码解析映射：当导出文件名不含主流的 MFORENSICS_XXXXXX 前缀时（不同取证工具/版本），
# 用 {文件名子串: 6位模块码} 显式指定，避免所有行被静默归并到 unknown 模块。
# 例：{"通联记录": "020500", "蓝牙": "080200"}；也可用环境变量 BCP_MODULE_CODE_MAP(JSON) 注入。
MODULE_CODE_MAP = {}
try:
    import json as _json
    _map_raw = os.getenv("BCP_MODULE_CODE_MAP", "")
    if _map_raw:
        MODULE_CODE_MAP = {str(k): str(v) for k, v in _json.loads(_map_raw).items()}
except Exception:
    MODULE_CODE_MAP = {}

BCP_DELIMITER = os.getenv("BCP_DELIMITER", "\t")
BATCH_SIZE = int(os.getenv("BCP_BATCH_SIZE", 50000))

# ============================================================
# 大模型配置（OpenAI 兼容 API）
# ============================================================
LLM_API_URL = os.getenv("LLM_API_URL", "https://api.deepseek.com")
# API Key 一律从环境变量读取，默认留空。禁止在源码/脚本中硬编码真实 key。
LLM_API_KEY = os.getenv("LLM_API_KEY", "").strip()
LLM_MODEL = os.getenv("LLM_MODEL", "deepseek-flash")
LLM_MAX_TOKENS = int(os.getenv("LLM_MAX_TOKENS", 131072))  # 单次输出上限（llm_client 会按上下文动态收缩）
# 「方向提取」单次输出硬上限(token)：输入小时 _fit_max_tokens 会放行到全窗口(如 65536)，
# 模型可能产出 16 万+字符超长文本导致单方向极慢（已实测赌博方向 1301s 卡 16 万字符输出）。
# 设为一个小而够用的值(如 8192)即可整合一个方向的有效线索，同时卡住这种写满行为。
LLM_MAX_CONCURRENCY = int(os.getenv("BCP_LLM_CONCURRENCY", 6))  # 全局 LLM 并发上限：所有任务共享，平衡多用户吞吐与 API 限流(429)
# 单个分析任务最多占用的 LLM 并发槽数：让一个重任务(多方向×分片)不会把全局并发槽全部占满，
# 给其他用户/任务留有并发余地（多用户公平性）。须小于等于 LLM_MAX_CONCURRENCY。
# 默认 6（原 3）：方向分析与事实查证是 LLM 网络 I/O 密集，单任务并发翻倍≈墙钟近线性下降。
# 若你的 API 限流偏紧（频繁 429），用环境变量 BCP_LLM_PER_TASK_CONCURRENCY 调回 3~4。须 <= LLM_MAX_CONCURRENCY。
LLM_CONTEXT_LENGTH = int(os.getenv("LLM_CONTEXT_LENGTH", 1000000))  # 模型上下文上限：环境变量优先，env.bat 部署默认 100 万；未加载 env.bat 时的兜底默认值
LLM_TEMPERATURE = float(os.getenv("LLM_TEMPERATURE", 0.3))
LLM_TIMEOUT = int(os.getenv("LLM_TIMEOUT", 900))
# 流式接收（SSE）：生成慢的网关不再因整次请求"硬超时"被误杀——超时判定改为"两个 token 间隔"，
# 只要还在吐字就永不超时，从机制上根治长生成超时。默认开，调 0 可一键回退为非流式。
LLM_STREAM = os.getenv("LLM_STREAM", "1").lower() in ("1", "true", "yes", "on")
# chunk 间隔超时（秒）：服务端"长时间完全没有新数据"才算超时（对齐 TrailRAG EXTRACTION_*_CHUNK_TIMEOUT）
LLM_STREAM_CHUNK_TIMEOUT = int(os.getenv("LLM_STREAM_CHUNK_TIMEOUT", 300))
# 结构化输出：对"要求纯 JSON"的提取类 LLM 调用附带 response_format={"type":"json_object"}，
# 由服务端强制输出合法 JSON，替代"仅靠提示词约束"——直接降低线索提取的 JSON 解析失败率。
# 默认开。若所用 OpenAI 兼容服务不支持该参数，客户端会自动探测并永久降级（见 llm_client），
# 无需手工关闭；确需强制关闭可设 0。
LLM_JSON_MODE = os.getenv("LLM_JSON_MODE", "1").lower() in ("1", "true", "yes", "on")
# 连续 N 次带 response_format 调用失败后，判定服务不支持并永久回退（避免每次白跑一轮）
LLM_JSON_DOWNGRADE_AFTER = int(os.getenv("LLM_JSON_DOWNGRADE_AFTER", "2"))

# 没有配置 API Key（或仍为占位符）时降级为本地规则分析，避免误用占位符/空值调起真实请求
LLM_DEFAULT_PLACEHOLDERS = {"", "your-api-key", "sk-xxxxxxxx", "sk-your-api-key",
                            "REPLACE_ME", "CHANGE_ME", "none", "null", "changeme"}
LLM_ENABLED = bool(LLM_API_KEY) and LLM_API_KEY.lower() not in LLM_DEFAULT_PLACEHOLDERS

# ============================================================
# 事实表工具环（Phase 2）开关
# ============================================================
# 是否启用 FTS5 全文检索加速 scan_module（trigram 分词，子串匹配语义同 LIKE）。
# 关掉则全程走 LIKE（精确但无索引，大表慢）。SQLite 缺 trigram 支持时自动回退 LIKE。
FTS_ENABLED = os.getenv("BCP_FTS_ENABLED", "1").lower() in ("1", "true", "yes", "on")
# 大包 FTS 写入降档阈值（2026-12-02 落库 PoC，.analysis/poc_store/）：
# ingest 实测 FTS(trigram) 写入占 store 段 ~2/3（exec 5.7s→1.8s、整包 19.5s→10.1s），
# 而 scan_module 在 10 万行库上 FTS 与 LIKE 等速（~230ms）、召回 unbounded 集合逐 id 一致，
# count/total 口径本就恒走 LIKE——大包跳过 FTS 写入是纯收益。超过阈值的包导入时
# 自动 _fts_ok=False（records_fts 表保持为空，查询层照常回退 LIKE），小包仍建 FTS。
# 设 0 关闭该降档（所有包都写 FTS）；环境变量 BCP_FTS_MAX_ROWS 覆盖。
FTS_MAX_INGEST_ROWS = int(os.getenv("BCP_FTS_MAX_ROWS", "50000"))
# 是否在方向分析后对"可疑清单/未覆盖"做一轮模型工具查证（增加 LLM 调用次数/成本）
# 单次分析最多跑多少批事实查证（每批=1次 LLM 工具环）。CHUNK=2 × 默认150批=300条事实上限；
# 用此封顶把单次分析的事实查证 LLM 调用数锁在预算内，超出部分保留"待验证"不丢失、下次仍可补。
# 设 0 = 不封顶（保持旧行为）。环境变量 BCP_FACT_SWEEP_MAX_CHUNKS 覆盖。
# 深挖(deep_dive)工具环每轮的工具调用上限

# ============================================================
# 期3 增强开关（默认关，配置开，便于回退验证）
# ============================================================
# Phase3：查询时间理解。默认开——仅当用户问题里解析出【明确时间表达】时才对检索做时间窗硬过滤，
# 无时间表达的查询完全不受影响（零回归）。设为 0 可整体关闭时间解析。
# 期3.4：证据标识符多跳串联（隐式图，P1-A）。默认关，避免影响未配置环境的行为与耗时
# 期3.5：事件时间线重建（P1-C）。默认关，需时间列探测，开关可裁掉对未含时间列数据的影响
# 可信度复核（阶段2.9）：线索汇总报告前，自动执行一轮证据约束反思——
# ① 给每条线索打线索可信度标签（高可信/较高可信/间接可信/低可信·无直接佐证），无 record_id 支撑的
#    强制标注【低可信·无直接佐证】；② 规则校验矛盾证据（线索引用的实体在库中查无此人→标矛盾待核）；
# ③ 模块遗漏自检（分析了聊天却没读通讯录等高价值互补模块→报告提示）。纯正则/规则，失败静默跳过。
# 默认开。设 0 关闭整轮复盘校验。
# 矛盾深检（可选 LLM）：结构型矛盾用规则已覆盖；开启后对规则疑似冲突的线索再交 LLM 做语义复核，
# 会增加 LLM 调用与耗时。默认关，取证严谨度要求高时可开（BCP_AGENT_REVIEW_LLM=1）。
# 实体归一化：入库时对 is_id 列（手机号/MAC/身份证/IMEI/账号等）按类型做格式归一，
# 并写入 entities.entity_type 标签，使同一实体多种写法（带横杠/空格/大小写/+86 前缀）
# 归一为同一标准值，避免被识别为不同实体。纯正则+规则，无 AI 依赖。默认开，设 0 回退
# 旧行为（仅小写+去空白，不打类型标签）。
ENTITY_NORM_ENABLED = os.getenv("BCP_ENTITY_NORM", "1").lower() in ("1", "true", "yes", "on")
# 期3.6：聊天盲扫（堵『命中关键词后只给命中行』导致的非关键词线条漏检）。
# 默认开：本地采样未命中关键词的聊天行，并入现有分片提取（不额外调 LLM，成本低）。
# 聊天模块行缓存上限：方向分析时同一聊天模块会被多方向重复全表扫+逐行 json 解析，
# 缓存解析后的原始行一次、跨方向复用，消除 N-1 次重复扫库。超过此行数的超大模块不缓存
# （回退为每方向自扫），避免单模块把内存撑爆。0=不缓存。环境变量 BCP_CHAT_ROWS_CACHE_MAX 覆盖。
# 聊天行缓存的模块条数上限（内存护栏第二层）：每条最多 CHAT_ROWS_CACHE_MAX 行 ×
# 每行一个 dict，模块目录极端包（数千分片）能把 _chat_rows_cache 推到十几 GB。
# 有界：超限时丢最早缓存的模块（dict 保序即 LRU），被丢模块回退每方向自扫。
# 聊天对话上下文窗口：命中关键词的聊天行，额外带上同会话时间线前后各 N 条相邻行，
# 让 LLM 理解『谁对谁说、前后语境』（如『上分不』结合『转我500』才显赌博）。
# 仅在已持有模块全量行（缓存命中）时生效，不额外扫库；0=禁用。环境变量 BCP_CHAT_CONTEXT_WINDOW 覆盖。
# 上下文窗口追加的相邻行总数上限（防 token 膨胀）；环境变量 BCP_CHAT_CONTEXT_MAX 覆盖。
# 期4.1：未覆盖区漏网复核。把「未被任何方向关键词命中」的行聚成代表簇交 LLM 判读，
# 主动回收审计 gap 里的线索（堵黑话变体/新词/无关键词记录永不进上下文的洞）。
# 默认开：本地聚类 + 一次 LLM 判读，成本可控；失败静默跳过。
# 触发阈值：整体未覆盖率低于此值时跳过漏网复核（覆盖已充分，不值得再花一次聚类+LLM）。
# 置 0 表示无条件执行。判断本身走 SQL 计数，成本远低于聚类。
# 期4：关系挖掘（Reference 社群发现+行为异常）。纯本地统计、不额外调 LLM，默认开。
SOCIAL_MIN_CLUSTER_SIZE = int(os.getenv("BCP_SOCIAL_MIN_CLUSTER", 3))   # 关联人群最少成员数才报告
SOCIAL_MIN_NIGHT_ITEMS = int(os.getenv("BCP_SOCIAL_MIN_NIGHT", 4))       # 深夜异常至少交互数
SOCIAL_MAX_SCAN = int(os.getenv("BCP_SOCIAL_MAX_SCAN", 300000))           # 关系挖掘最多扫描的记录数(护栏)
# 期4.5：搜索索引对聊天/长文本列做『无损收集』(含单条低频暗语，杜绝顶N截断漏检)，
# 用字符数护栏兜底防超大包 OOM；超护栏后对新增唯一值等距抽样。默认 4000000 字符。

# ============================================================
# 研判知识库（标准分析报告 → 案例知识库，辅助 AI 理解隐晦聊天）
# ============================================================
# 把 .md/.txt 报告丢进 KNOWLEDGE_DIR，系统切片存全局 knowledge.db，
# 分析聊天时按关键词重叠度检索相关片段注入 prompt，绝不崩溃。
KNOWLEDGE_ENABLED = os.getenv("BCP_KNOWLEDGE_ENABLED", "1").lower() in ("1", "true", "yes", "on")
KNOWLEDGE_DIR = Path(os.getenv("BCP_KNOWLEDGE_DIR", str(BASE_DIR / "knowledge")))
KNOWLEDGE_TOPK = int(os.getenv("BCP_KNOWLEDGE_TOPK", "5"))         # 每次分析注入的相关片段数
KNOWLEDGE_MAX_CHARS = int(os.getenv("BCP_KNOWLEDGE_MAX_CHARS", "2500"))  # 注入字符上限防爆
KNOWLEDGE_DB = Path(os.getenv("BCP_KNOWLEDGE_DB", str(BASE_DIR / "knowledge.db")))
