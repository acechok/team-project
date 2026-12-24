/**
 * Model-facing BCP forensic tools over the Host `ctx.bcp` engine service.
 * Mounting the plugin registers them in the mounting scope, so an agent preset
 * decides which agents receive them. The evidence task is resolved from the
 * calling Agent's Session — the model never names a task — and every tool
 * returns a `oneOf([success, error])` value instead of throwing.
 * @module @deepseek-ai/dsh-bcp-forensics-tool
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { toBcpError } from '@deepseek-ai/dsh-bcp-data-service'
import type {
  BcpError, BuildChainRequest, BuildChainResult, CluePage,
  CorroborateResult, EvidenceQueryCondition, EvidenceQueryResult,
  EvidenceStatsResult, ExportReportResult, KbPage, PriorWork, SavedClue,
  EntityLinkResult, EventWindowResult, MoneyFlowResult, NetworkMiningResult, AnomalyScanResult,
  TermMineResult, GroupSendersResult,
  PivotSpec, PivotResult, AnomalyDetectSpec, AnomalyDetectResult, TimeSeriesSpec, TimeSeriesResult,
  ReadDocumentResult, TimelineSpec, TimelineResult, RunCodeResult,
  KnowledgeEntry,
} from '@deepseek-ai/dsh-bcp-data-service'
import { toolClue } from './clue-view.ts'
import {
  CHAIN_OUTPUT_SCHEMA, CLUE_CONFIDENCE, CLUE_PAGE_OUTPUT_SCHEMA, CLUE_STATUS, ERROR_SCHEMA, KB_SCOPE,
  EVIDENCE_GROUP_BYS, EVIDENCE_QUERY_OPS, PRIOR_WORK_OUTPUT_SCHEMA, QUERY_OUTPUT_SCHEMA,
  STATS_OUTPUT_SCHEMA, KB_SEARCH_OUTPUT_SCHEMA, EXPERT_KB_OUTPUT_SCHEMA, REPORT_OUTPUT_SCHEMA, SAVED_CLUE_OUTPUT_SCHEMA,
  CORROBORATE_OUTPUT_SCHEMA,
  MONEY_FLOW_OUTPUT_SCHEMA, ENTITY_LINK_OUTPUT_SCHEMA, EVENT_WINDOW_OUTPUT_SCHEMA, NETWORK_MINING_OUTPUT_SCHEMA,
  ANOMALY_OUTPUT_SCHEMA, TERM_MINE_OUTPUT_SCHEMA, GROUP_SENDERS_OUTPUT_SCHEMA,
  PIVOT_OUTPUT_SCHEMA, ANOMALY_DETECT_OUTPUT_SCHEMA, TIME_SERIES_OUTPUT_SCHEMA,
  READ_DOCUMENT_OUTPUT_SCHEMA, TIMELINE_OUTPUT_SCHEMA, RUN_CODE_OUTPUT_SCHEMA,
} from './schema.ts'

/** Plugin name registered with the Loader. */
export const name = 'bcp-forensics-tool'

/** Host services this plugin consumes. The `bcp` service is resolved per scope. */
export const inject = ['tools']

const QUERY_CLUES_DESCRIPTION =
  'Query the clue library of the evidence bound to this session (every selected 检材 when several are '
  + 'selected for 串并案). Filter by clue type, credibility grade, '
  + 'review status, keyword or the record a clue cites. Every clue carries record_ids that reopen the original evidence.'

const PRIOR_WORK_DESCRIPTION =
  'Situation card of the clue library BEFORE you start analyzing: quality-grade totals, already-analyzed '
  + 'A/B subject clusters (with representative clue ids), saved event chains, and the module coverage map '
  + '(which record modules carry ZERO clues), and both media identification progress and file availability. '
  + 'Call this FIRST when opening a case: clusters listed here are already analyzed - do not re-file them, '
  + 'extend them only if you find something NEW and say so in the evidence text; blank modules are untouched '
  + 'ground worth a look. In the media section, availability counts REFERENCED media (denominator) while '
  + 'image/video/voice count identified MATERIALIZED files: referenced>0 with 0 materialized means attachments '
  + 'were not shipped with the package - say "资源未随检材提供", never "没有该媒体". The chat section '
  + 'counts instant-message rows per App: in_conversations is what conversation views can open, while '
  + 'not_in_conversations are rows whose 对方账号/群ID was never recorded (mostly deleted-recovered '
  + 'messages and system notices) - bcp_query returns them, no conversation view does, so never assign '
  + 'such a row to a person or a chat and never conclude "该会话里没有这条消息" from a conversation '
  + 'view alone. The card is small; '
  + 'it never replaces bcp_query_clues when you need the full text of a specific clue.'

const SAVE_CLUE_DESCRIPTION =
  'File one clue into the clue library as a prosecutable event statement: WHO did WHAT violating WHAT, '
  + 'plus at least one evidence record that proves it. Cite only record ids observed through the evidence '
  + 'center or returned by bcp_query_clues; unknown ids are refused. '
  + 'Two or more cited modules count as 多证据印证 (cross-corroboration). When the session reads several 检材 '
  + '(串并案), a clue citing records from more than one package is filed in each owner, so every copy stays '
  + 'anchored to records that exist where it is stored; the reply lists them under filed. '
  + 'type should be one of the listed enum values - pick the closest one; if none fits the act (斗殴/伤害/'
  + '寻衅滋事等), a SHORT behavioral label (2-6 chars, e.g. 「涉斗殴」「涉故意伤害」) is accepted verbatim; '
  + 'the tool normalizes anything else and your original wording is kept inside the evidence text, so never '
  + 'write a sentence as the type and never default to 「其他」 when any behavioral label fits. '
  + 'ELEMENTS: who/what/violation are REQUIRED - a statement missing any of them is rejected at the door. '
  + 'when/where/how are optional but each one makes the clue more valuable: look them up in the '
  + 'evidence and fill in as many as you can - never invent content just to fill a slot. '
  + 'with_whom is REQUIRED whenever the cited evidence involves a second person, account or group: it is the '
  + 'only source of relationship-graph edges, so a two-party event filed with it empty leaves the two subjects '
  + 'unconnected on the graph. Separate multiple counterparts with 「、」 or 「；」. '
  + 'The reply may carry missing_elements (what the filed clue still lacks) and the clue may carry claim_type '
  + '(FACT = anchored to records; INFERENCE = model inference, never treat it as established). Deep-dive '
  + 'discipline: when a library clue shows missing_elements, query the archives for exactly those elements '
  + '(missing when -> look for timestamps in chat/call/transfer rows; missing where -> location/car/基站 rows) '
  + 'and resubmit the completed clue - that upgrades it, instead of filing a duplicate.'
  + 'Filing discipline: only case-relevant findings belong here - process observations (数据质量, field '
  + 'completeness, identity verification steps), statistics and intermediate reasoning go in your reply text, '
  + 'NOT into the clue library. '
  + 'COUNTER-EVIDENCE DISCIPLINE (疑点双向建档): when the archive carries BOTH an admission AND a denial/defence '
  + 'of the same act (自认 与 辩解 并存, e.g. 「我砍了人」 alongside 「不是喊了好多人要打死我的」), file a clue for '
  + 'the denial too - type 「核查排除」 or 「复核纠正」, citing the denial records verbatim, with what stating it '
  + 'is the opposing account. One-sided filing hides the defence scenario; a reviewer who later finds the denial '
  + 'in the archive will (rightly) distrust the whole report. '
  + 'TYPE GUIDANCE: 拐卖妇女儿童、收买被拐儿童、买卖儿童议价、借送养收钱等内容必须归「涉拐卖」，'
  + '禁止因涉及儿童归「涉未成年人」、禁止因聊天内容粗俗归「涉黄」. '
  + '财产与经济犯罪：拉人头收入门费的层级计酬归「涉传销」，偷逃税/水客/冻品走私归「涉走私」，'
  + '赃款转移归「涉洗钱」（跑分平台优先「涉洗钱」，一般跑分引流仍可归「电诈黑灰产」），'
  + '以威胁索财归「涉敲诈勒索」；网络犯罪：买卖开盒公民个人信息归「涉侵犯个人信息」，'
  + '木马/勒索病毒/入侵归「涉黑客攻击」（勒索病毒是攻击手法，不归敲诈勒索），'
  + '两卡收卖出借归「涉帮信」；人身权侵害：网暴/人肉搜索归「涉网暴」.'

const BUILD_CHAIN_DESCRIPTION =
  'Dig the FULL story arc out of the saved clues, then assemble one crime-event chain over them: '
  + 'who, where, when and what. Before building, reconstruct the whole flow via bcp_query/bcp_corroborate. '
  + 'THE ARC IS FREE-FORM, NEVER A TEMPLATE: 起因→经过→结果 is merely one example. Split the nodes along '
  + 'the event\'s OWN logic - a trafficking case might be 来源→筛选→运送→交割, a brawl 纠集→实施→逃离→后续, '
  + 'a fraud 引流→话术→收款→洗钱. The goal is to exhaust the complete storyline; do not force a '
  + '三段式 arc the evidence does not call for. '
  + 'NO LABEL PREFIXES anywhere: never start a title with 「性质：」「对话性质：」「作案手法：」 or any '
  + 'category tag followed by a colon - say directly WHO did WHAT in this time span, as one plain '
  + 'narrative generalization, e.g. 「韦石涛长期网购鬼火改装件并在改装群活跃」 「凌晨约出将人砍致重伤后逃离」. '
  + 'For EVERY node, pack as many of the five elements as the evidence allows into detail - '
  + '时间(when, exact span), 地点(where), 人物(who, role), 行为(what exactly was done, how, with what), '
  + '后果/进展(outcome or next move) - as one factual narration, e.g. 「韦石涛（17 岁，龙胜人）自 2025-02 起 '
  + '在拼多多网购鬼火/GY6 改装排气与中缸套件，先后下单 5 次；2024-12-05 23:09 其在私信中向朋友确认 '
  + '次日到派出所签字的时间安排」; an element with no evidence is left out, NEVER guessed. '
  + 'Pass stages[] to shape that flow, ordered strictly by real chronological time (earliest event '
  + 'first - the timeline renders node dates with years and sorts as submitted, so a 2024-12 node must '
  + 'never come after a 2025-02 one): each stage = { phase (the free-form arc label that names THIS '
  + 'case\'s own storyline, e.g. 来源/筛选/运送/交割 - omit stages the evidence does not support, never '
  + 'invent one), title (plain narrative generalization: WHO did WHAT in this time span, NO category '
  + 'label prefix like 「性质：」「作案手法：」 - same rule as above), detail (the element-packed narration above - this renders as the node body, '
  + 'so make it carry 时间/地点/人物/行为 in full prose), clue_ids (the clues proving this node), '
  + 'refs (1-3 verbatim quotes from those clues that best prove this node; each ref = {quote copied '
  + 'character-for-character from the clue evidence - a quote that does not appear verbatim in the '
  + 'referenced clue is rejected, note = your judgement annotation 时间+说话人+这句话证明了什么, '
  + 'e.g. 「09-12 10:31 陈劲生（追踪被贩卖女性运送位置）」}) }. '
  + 'Every node MUST cite its supporting clue ids - quotes live in the nodes, '
  + 'so summary stays a <=3-sentence overall abstract WITHOUT raw quote text. Clues not covered by any '
  + 'node still show up as loose detail, so coverage stays complete. '
  + 'Person/place/time nodes are anchored to the clues that mention them automatically; a node no clue '
  + 'mentions comes back with pending_anchors - query the evidence for it and rebuild, so every node carries its records. '
  + 'Submitting clue ids that overlap an existing chain merges into it (union of clues, wider time range, same chain id) '
  + 'instead of adding a second narrative of the same event. One incident = one chain: pass every clue that belongs '
  + 'to the incident in a single call rather than one story per subset of clues.'

const EXPORT_REPORT_DESCRIPTION =
  'Write a report file (HTML or Markdown) for the user. THE CONTENT IS YOURS TO AUTHOR for the request at hand: '
  + 'pass `content` = the complete report body in Markdown written from your analysis, shaped by what the user actually asked '
  + '(e.g. 资金流向专题 / 某人行为核查 / 某事件时间线 / 综合研判 / 某问题专项说明). Headings, sections, length, tables, '
  + 'tone and emphasis follow that request — NEVER fall back to a fixed 「电子数据线索分析报告」 skeleton, and do not dump '
  + 'the whole clue library unless the user asked for a full-library report. Cite supporting evidence inline with '
  + 'the REAL clue id as `#<id>` (e.g. 线索 #14, 见 #1 #6) wherever a statement rests on a clue: the exported HTML '
  + 'automatically appends a 线索证据索引 (each #id becomes a clickable jump to that clue\'s original evidence + record '
  + 'locators), Markdown appends the same index; cite only ids that actually exist in the clue library, never invent one. '
  + 'Include ```mermaid diagrams when helpful. '
  + 'Make it READABLE at a glance: open with a short 核心结论/要点 summary (3–5 bullets) before the detailed sections; '
  + 'use descriptive headings and short paragraphs; keep tables to ≤5 columns with short headers and concise cells '
  + '(move long quotes to bullets below the table instead of cramming every fact into one cell; split very long tables); '
  + 'bold key findings. '
  + 'Relationship/network diagrams (```mermaid) must be COMPLETE and self-explanatory: every key person, account, group, '
  + 'company or platform you name in the tables/conclusions must appear as a node — do NOT drop entities to keep the '
  + 'diagram small; every node must be connected by at least one edge to the network (no floating/orphan nodes: attach '
  + 'group members to the group/owner, and put member counts or sums in edge labels instead of leaving them isolated); '
  + 'node labels = 姓名/名称 + 账号/号码/标识 + 一句角色或关键事实; edge labels = 关系 + 关键金额/日期/次数 + 可支撑的线索编号 '
  + '`#<id>`; group by role tier with subgraphs. If the full network is too large for one legible picture, split it '
  + 'into an overview diagram plus per-layer / per-topic sub-diagrams so each stays readable WITHOUT omitting key nodes '
  + 'or edges (never compress into an unreadable tiny graph). Use simple TB/LR flowchart syntax with short labels. '
  + 'STYLING (authored in the same content; HTML renders it, Markdown stays readable): '
  + 'one-line characterization/conclusion box `> [!WARN] **案件定性：** …` (also [!KEY] key judgment, [!NOTE] note, [!TIP] suggestion); '
  + '`:::profile` … `:::` for a key person/account profile card — one `**字段**：值` per line (`:::meta` for case/data-scope facts, `:::note` for a note panel); '
  + 'inline colored tags `{{red:核心中介}}` (red/org/blue/green/purple/gray/gold) to mark roles or conclusions inside sentences and table cells; '
  + 'in a `>` excerpt, put provenance on the last line `— 2024-09-27 机主 → 越溪笔谈` so it renders as a muted attribution line, and keep the quoted text verbatim; '
  + 'leading front matter `---` / `accent: red|purple|blue|green|orange|teal|slate` / `---` switches the accent color. '
  + 'For 专题/研判 reports, a reference-grade flow is: 定性结论框 → 人物/账号画像卡 → 核心结论编号列表 → 分节论述（表格 + 带时间/方向出处的原文摘录）→ 分层关系图 → 证据索引 → 下一步建议 — adapt freely, never a rigid skeleton. '
  + 'Relationship diagrams: mermaid is the default; when a hand-layered diagram reads better (subject at center, upstream/downstream columns, colored tier boxes, labeled edges, a transport/flow chain), you may use a ```svg fence with a valid viewBox, rounded rects + 2–3 centered text lines per node, labeled connectors and an arrow marker — plain SVG only (no scripts, styles or external images), coordinates inside the viewBox. '
  + '`title` sets the document title (optional; otherwise the first heading is used). '
  + '`format`: "html" for a deliverable a person reads (self-contained styled page, opens offline, Ctrl+P → PDF), '
  + '"markdown" for pasting into Word/mail, "json" for machine use. '
  + 'LEGACY TEMPLATE MODE (only when `content` is omitted): the engine renders a fixed review-ready report from the clue '
  + 'library + event chains; conclusion/recommendations/clue_ids/chain_ids apply ONLY to that mode — prefer `content` in '
  + 'conversation unless the user explicitly asks for the standard clue-library report. '
  + 'The result returns `path` and `download_url` (attachment download). In your reply, give the user a clickable download '
  + 'link as Markdown, e.g. `[下载报告](<path>)` using the exact returned path — clicking downloads the file to their computer.'

const CORROBORATE_DESCRIPTION =
  'Sweep one event hint (person, account, amount, place, phrase) across EVERY data family of a package '
'(chat, SMS, calls, transfers, contacts, location, media, browser, apps) and return a corroboration '
'matrix: which families have hits, which are SILENT. Silence on a present family is exclusionary '
'evidence - report it in the chain summary so the reviewer sees what was checked and found empty, '
'not just what was found. Run this for each event node BEFORE bcp_build_chain; for 串并案 call it '
'per package and compare matrices. 1-6 keywords; narrow with since/until when the hint has a time window.'

const KB_SEARCH_DESCRIPTION =
  'Search the reference knowledge base for interpretation aid: slang meanings, criminal-law summaries, '
  + 'case-experience notes and platform data notes. Reference material only - it is not case evidence and '
  + 'must never be cited as a record; use it to understand what you observe in the evidence.'

const EXPERT_KB_DESCRIPTION =
  'Look up the reference manual of the expert CURRENTLY BOUND to this session (涉鸟/诈骗等专项研判经验, distilled '
  + 'from past case reviews). The system prompt carries the manual directory (chapter → entries: id｜title｜triggers) '
  + 'plus a small always-on 必读 excerpt - use this tool BEFORE making classification/typology judgments to fetch '
  + 'the FULL text of the entries you need by chapter, trigger keyword, or entry id. Pass chapter to browse or '
  + 'restrict to one chapter (e.g. 定性红线); omit it to search every chapter. Returns complete entry bodies '
  + '(with chapter/triggers/scenario/pitfall). Cite entries as 手册：条目 id 标题. Reference material only, never '
  + 'case evidence. Unbound sessions return a hint to bind an expert first.'

const MONEY_FLOW_DESCRIPTION =
  'Extract EVERY money transfer deterministically (engine SQL over the transfer JSON, dedup by transfer id) - '
  + 'NEVER simulate fund flows with bcp_query keyword sweeps: two sweeps of the same question have been measured '
  + 'to disagree; this extraction does not. Returns per-transfer rows (time/amount/sender/receiver/status, each with '
  + 'the record_id a clue can cite), sums in/out of the device owner, and top counterparties. Filter with '
  + 'time window / min_amount / counterparty / status to keep the reply small; unfiltered, it still answers (rows '
  + 'cap at 120, totals cover everything). Modules whose text is encoded (红包/银行卡) come back as notes - tell the '
  + 'user they need manual调证 instead of guessing amounts.'

const ANOMALY_DESCRIPTION =
  'Run the SEVEN-MODEL anomaly scan (deterministic rules, zero LLM - same data always yields the same '
  + 'sentences): fast_flow (big in -> out within 10 minutes, or same-amount relay chains), fan_in_out (many senders '
  + 'converging on few receivers in 24h), group_redpack (red-packet bursts per hour), round_zero (all-in-never-out '
  + 'with round/88/99 amounts), night_active (23:00-05:00 share of activity), big_tx (single transfers >= 10k, '
  + 'informational), emergency_call (outbound calls to 110/120/119/122 - hard corroboration of violence/urgency; '
  + 'always reported, "0 hits scanned N calls" means checked-and-clear). Each alert carries a plain-language '
  + 'narrative, evidence lines with record_ids, and a rule '
  + 'score 0-100 for ordering only - you never invent numbers: quote the narrative, then verify the cited records '
  + 'with bcp_query and file findings via bcp_save_clue. Run it once per package before deep money analysis; an '
  + 'empty alerts list means no model triggered - say so plainly instead of digging for drama.'

const ENTITY_LINK_DESCRIPTION =  'Trace ONE identifier (phone number, IMEI, account, wxid) across every data module of the evidence: contacts, '
  + 'SMS, calls, chats, transfers, media. Deterministic over the engine entity index - it never invents relations; '
  + 'an identifier that appears nowhere says so. Returns per-module hit counts with sample record_ids, so you can '
  + 'chain SMS -> call -> chat -> transfer for one person, then cite them via bcp_save_clue. across_tasks=true also '
  + 'searches OTHER prepared packages (串并案 deconfliction): the same phone in two cases is exactly what a joint '
  + 'analysis is for. Prefer this over keyword sweeps for entity tracing.'

const EVENT_WINDOW_DESCRIPTION =
  'Open a cross-source time window around one anchor moment (a key chat message, a transfer, a location ping) '
  + 'and pull EVERY data channel that has rows inside it: chat, calls, bluetooth(car), location, trips, photo GPS, '
  + 'funds. This is the recon step BEFORE bcp_build_chain: rows across channels plus the cross_entities block '
  + '(same identifier in >=2 channels - the strongest corroboration) give you the timeline to narrate. Keyword '
  + 'hits are flagged per row. Single-source windows are reported honestly (no invented cross-source corroboration).'

const NETWORK_MINING_DESCRIPTION =
  'Local gang/network mining over the package, zero LLM: (a) gang circles - contact identifiers co-occurring in '
  + 'the same group chats/records, union-find components (the device owner is excluded so groups stay fine-grained); '
  + '(b) late-night abnormal contacts (22:00-05:00 activity ratio); (c) deleted/withdrawn message residue per chat; '
  + '(d) single-day message bursts. Use it as the entry point for 串并案/团伙 analysis and to find subjects the '
  + 'keyword-driven passes never named. Output is deterministic statistics - cite the labels, not record ids.'

const MEDIA_LOOK_DESCRIPTION =
  'Look at ONE picture, voice clip or video that the text evidence points to, and get its content as text. '
  + 'Pass the in-package path you saw in a message body (path, preferred) or the record id the media hangs '
  + 'on (record_id). Already-identified media answers instantly from its stored description (cached); '
  + 'bcp_prior_work reports how many referenced media actually ship with the package. A NOT-yet-identified '
  + 'media costs one fresh recognition call (vision for image/video, ASR for voice), and a session may only '
  + 'afford 8 fresh looks - spend them on media that matters to a finding (e.g. a screenshot next to a '
  + 'transfer message), never on bulk inspection or curiosity. The reply carries kind (image|voice|video) '
  + 'and status. If the tool returns media_unavailable, the package references the file but did not ship it: '
  + 'say "资源未随检材提供，无法核验", NEVER "没有这张图/这段录音". Machine-recognized text is an '
  + 'inferred description, not the original evidence text - label it as such when saving a clue.'

/**
 * 每会话「现场识别」预算：付费回看（未描述过的媒体）每会话限 8 次。缓存命中
 * 不占额度——但工具层在预算耗尽后一律拒绝，因为免费与否要到引擎侧查过库才
 * 知道，不能让「多问几句」变成无限次的隐性调用。跨会话不共享。
 */
const LOOK_BUDGET = 8
const lookBudget = new Map<string, number>()

/**
 * 每会话「自写代码分析」预算：bcp_run_code 每会话限 12 次。代码执行是
 * CPU 密集操作且能跑满墙钟，预算把「写代码试错」变成有意识的决策——
 * 预设工具（bcp_query/bcp_stats/bcp_pivot…）能表达的查询不应落到这里。
 * 缓存不涉及（每次执行都是新代码），跨会话不共享。
 */
const RUN_CODE_BUDGET = 12
const runCodeBudget = new Map<string, number>()

const RUN_CODE_DESCRIPTION =
  'Write and run a short Python analysis over the evidence bound to this session - the '
  + 'escalation path when the preset tools cannot express the question (custom regex over '
  + 'message bodies, multi-step statistics, cross-column joins, fuzzy nickname clustering). '
  + 'The code runs in a RESTRICTED read-only interpreter: the variable `db` is a read-only '
  + 'sqlite3 connection to the package database (tables: records(id, module_code, '
  + 'occur_local, col_values JSON, deleted, search_text), modules(module_code, file_name, '
  + 'total_rows, schema_json)); helpers: `rows(sql, params)` -> list[dict] for SELECT/WITH '
  + 'only, `q(sql, params)` -> raw rows, `catalog` -> {module_code: {label, rows, fields}}, '
  + '`open_task(other_task_id)` -> a second read-only connection for 串并案 comparisons; '
  + 'imports limited to json, re, math, statistics, datetime, collections, itertools, '
  + 'unicodedata, hashlib, base64 and similar pure-analysis modules - open/os/subprocess/'
  + 'network do not exist here. Two data-shape facts that save whole retry loops: '
  + '(1) records.col_values keys are COLUMN CODES (B040004, H040001...), never Chinese labels - '
  + 'parse the JSON and address by code; the code-to-label map lives in catalog[module]["fields"]; '
  + '(2) records.search_text covers chat bodies and message fields only, it does NOT include '
  + 'recognized media text - to find records carrying a picture by its content, search the '
  + 'recognized-text corpus (recognized media text lives in its own corpus keyed by in-package '
  + "media path) and then locate carrier rows with search_text LIKE '%' || <file stem> || '%' "
  + '(e.g. 1781230945). '
  + 'Assign the final answer to the variable `result` (JSON-'
  + 'serializable); print() output is capped at ~20k chars and the run at 20 s, so '
  + 'aggregate instead of materializing full tables. When several 检材 are selected '
  + '(串并案), the snippet runs once per package and the reply carries per-package slices '
  + 'plus a failed list - write schema-tolerant code (missing columns happen across '
  + 'packages). Cite findings via bcp_save_clue with record ids you SELECTed, never from '
  + 'memory.'

const QUERY_DESCRIPTION =
  'Read raw evidence records from the task bound to this session, filtered by module, keyword, '
  + 'time window and typed column conditions. Use it to verify a claim against the underlying rows, '
  + 'to count or sample first-hand, and to pull the context around a clue - not to restate the '
  + "analyst's conclusions (bcp_query_clues already does that). Every row returns record_id, so a "
  + 'finding can cite it through bcp_save_clue. Column names accept the code (I050008), the Chinese '
  + 'label (昵称) or the English name; run bcp_stats with group_by=module and with_columns=true first '
  + 'to learn which modules and columns this evidence has. Max 200 rows per call, 8 conditions. '
  + 'When several 检材 are selected for this session (串并案) the read spans all of them: totals and '
  + 'buckets are the sum, each row still names the package it came from, and task_ids narrows one call '
  + 'to part of the selection. '
  + 'Chat rows carry a synthetic first value 方向 ("[本机发送] 昵称:" / "[对方发来] 昵称:") - read who '
  + 'said a line from it, never infer the speaker from tone or content, and cite that speaker name in clues.'

const STATS_DESCRIPTION =
  'Aggregate the evidence bound to this session to decide where to look — every selected 检材 when several are '
  + 'selected for 串并案, where each number is the sum and each package\'s share stays visible. group_by=module lists every '
  + 'module with row counts, and with_columns=true adds its column labels; group_by=hour or day shows '
  + 'when activity concentrates; group_by=column counts one column\'s distinct values; group_by=keyword '
  + 'counts a keyword set in one pass. The same filters as bcp_query (module_code, keyword, since, '
  + 'until, where) apply to every bucket, and coverage reports the share of live rows that matched.'

/** Deterministic model content for every canonical BCP value. */
function renderValue(_args: unknown, value: unknown): ContentBlock[] {
  return [{ type: 'text', text: JSON.stringify(value) }]
}

/** Separators the model uses when it passes a list as one raw string. */
const ARRAY_SPLIT = /[,，;；\n\t]/

function splitStringArray(text: string): string[] {
  return text.split(ARRAY_SPLIT).map(part => part.trim()).filter(part => part !== '')
}

/**
 * Tolerant array coercion: the model sometimes passes a JSON array as a raw
 * string ("a,b" or '["a","b"]'). Accept arrays as-is; strings are JSON.parse'd
 * first, then fall back to splitting on common separators.
 */
export function coerceStringArray(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined
  if (Array.isArray(value)) return value.map(item => String(item)).filter(item => item !== '')
  if (typeof value === 'string') {
    const text = value.trim()
    if (text === '') return undefined
    try {
      const parsed: unknown = JSON.parse(text)
      if (Array.isArray(parsed) && parsed.every(item => typeof item === 'string')) {
        return (parsed).filter(item => item !== '')
      }
      // 非全 string 的数组按解析失败处理，走分隔符降级。
    } catch { /* not JSON - fall through to separator split */ }
    return splitStringArray(text)
  }
  return [String(value)]
}

/**
 * Same tolerance for arrays of arbitrary JSON values (typed conditions etc.).
 * A parsed value is accepted only when it is a real array; when parsing fails
 * on what looks like an object array there is no sane split to fall back to,
 * so the caller keeps the original value and the schema reports the original
 * error instead of a silently wrong array.
 */
export function coerceJsonArray(value: unknown): unknown[] | undefined {
  if (value === undefined || value === null) return undefined
  if (Array.isArray(value)) return value
  if (typeof value === 'string') {
    const text = value.trim()
    if (text === '') return undefined
    try {
      const parsed: unknown = JSON.parse(text)
      return Array.isArray(parsed) ? parsed : undefined
    } catch {
      // 含结构字符的文本几乎肯定是想传对象/对象数组：救不回来，让 schema 报原始错。
      if (text.includes('{') || text.includes('[')) return undefined
      return splitStringArray(text)
    }
  }
  return [value]
}

/**
 * Same tolerance for `clue_ids`-style parameters whose elements are NUMBERS.
 * A plain {@link coerceStringArray} pass would turn an intact `number[]` into
 * strings, which the Python bridge then compares against stored int ids and
 * misses. Number arrays pass through untouched; strings split as usual and
 * must parse to finite numbers, otherwise the caller keeps the original value
 * so the schema reports the original error.
 */
export function coerceNumberArray(value: unknown): number[] | undefined {
  if (value === undefined || value === null) return undefined
  if (Array.isArray(value)) {
    const numbers = value.map(item => Number(item))
    return numbers.every(Number.isFinite) ? numbers : undefined
  }
  if (typeof value === 'string') {
    const text = value.trim()
    if (text === '') return undefined
    try {
      const parsed: unknown = JSON.parse(text)
      if (Array.isArray(parsed)) {
        const numbers = parsed.map(item => Number(item))
        return numbers.every(Number.isFinite) ? numbers : undefined
      }
      // 非数组的 JSON 标量按解析失败处理，走分隔符降级。
    } catch { /* not JSON - fall through to separator split */ }
  }
  const parts = coerceStringArray(value)
  if (parts === undefined) return undefined
  const numbers = parts.map(part => Number(part))
  return numbers.every(Number.isFinite) ? numbers : undefined
}

/** Stable error for failures not safe to expose. */
function internalError(): BcpError {
  return { code: 'internal_error', message: 'The BCP operation failed.' }
}

/**
 * 每个错误码一条「下一步怎么办」。模型看到可执行的建议才会自查或换路重试，
 * 否则只会拿着原始红字原样重交（历史上 schema 校验失败就是这么刷屏的）。
 */
const ERROR_HINTS: Record<BcpError['code'], string> = {
  task_not_found: '',        // resolveTaskId 已给出完整可执行指引，不再追加
  case_not_found: '先调 bcp_cases 列出案件，引用返回的 case_id，不要凭记忆拼 id。',
  record_not_found: '确认 task_id 与记录 id 后用 bcp_query 重查；跨检材记录要用对应检材的 task。',
  media_unavailable: '媒体未随检材提供：这是文件缺失，不是内容不存在。报告里写「资源未随检材提供，无法核验」，'
    + '不要写「没有这张图/这段录音」；换用其他证据或请用户补齐附件。',
  clue_not_found: '线索 id 可能已被收尾重写：用 bcp_query_clues 重新取当前 id，别复用旧结果里的 id。',
  job_not_found: '该研判任务已结束或被清理：线索已落库的不受影响，用 bcp_query_clues 查看线索库。',
  forbidden: '该检材/案件不在你的权限范围：列出自己的案件换一个 task_id，或请管理员把检材分配给你；不要重试同一 id。',
  engine_unavailable: '引擎/桥未就绪（可能正在启动）：等待几秒重试一次；连续失败就告知用户重启证据中心，不要连环重试。',
  engine_protocol_error: '引擎响应格式异常：原样重试一次；再次失败把 message 原文告知用户并停止重试。',
  analysis_busy: '已有一份研判在跑：等当前会话轮次跑完再发起新的，不要并发。',
  empty_task: '该检材解析后无有效数据行：换其他检材，或确认导入是否成功后再试。',
  invalid_request: '按 message 修正参数后重试；参数名与取值以本工具的入参 schema 为准。',
  // 文档通道（bcp_read_document）错误码族：按 message 里的自述修正即可。
  invalid_path: 'path 必须是会话附件消息里 [File ...saved at "路径"] 中的只读路径，原样复制（含方括号内的完整字符），不要手写或凭记忆拼。',
  file_not_found: '路径不存在或已被清理：从会话附件消息里重新复制原样路径。',
  unsupported_type: '该后缀不在支持列表（.docx/.pdf/.pptx/.xlsx 等）：请用户换受支持格式或粘贴正文。',
  too_large: '文档超过单文件上限：请用户拆分后分次上传。',
  converter_unavailable: '服务端缺 markitdown 依赖，文档转换通道暂不可用：告知用户联系管理员安装，改用其它证据推进。',
  convert_failed: '文档解析失败（常为加密/扫描件无文本层）：告知用户无法提取，请其粘贴关键段落。',
  timeout: '文档转换超时（文件过大或格式复杂）：请用户拆分后重试；不要原样重交同一文件。',
  chain_duplicate: '同一事件链已存在：直接引用返回的已有链 id，不要重建。',
  cancelled: '任务已被取消（用户操作或超时）。如需继续，等用户确认后重新发起。',
  clue_retired: '该线索已被废弃：引用线索库里仍然活跃的线索，或用 bcp_query_clues 重新确认现状。',
  disk_insufficient: '磁盘剩余空间不够解压+落库这一个包：告知用户需要多少、还差多少，先删除不用的检材再导入；不要反复重试同一个包。',
  internal_error: '未知内部错误：重试一次；再失败就告知用户并换其他工具推进。',
}

/** Error hints specific to bcp_run_code failures the model can act on. */
const RUN_CODE_ERROR_HINT: Record<string, string> = {
  invalid_request: '按提示修正代码（多为 import 越界、SQL 非 SELECT、输出超限），修正后重试；'
    + '注意每次执行消耗会话额度。',
  task_not_found: '会话未绑定检材：先在证据数据中心选择检材再执行代码。',
  engine_unavailable: '引擎未就绪：等几秒重试一次，连续失败告知用户重启证据中心。',
  cancelled: '代码执行被取消（超时或用户中止）：拆小代码块后重试。',
}

/** Tool-surface error: stable envelope + one actionable hint the model can follow. */
function toolError(error: unknown, extraHints?: Record<string, string>): BcpError {
  const base = toBcpError(error)
  const hint = extraHints?.[base.code] ?? ERROR_HINTS[base.code]
  if (hint === undefined || hint === '' || base.message.includes(hint)) return base
  return { code: base.code, message: `${base.message}（建议：${hint}）` }
}

/**
 * The caller's evidence task id, or the refusal the model can act on.
 *
 * A conversation usually binds from the evidence center (opening the page and
 * selecting a package writes the binding). When nothing is bound yet, one
 * prepared package is unambiguous and binds here; several force an explicit
 * choice, and the refusal names them so the model can tell the user which
 * packages exist instead of only reporting a missing task.
 */
async function resolveTaskId(ctx: Context, agent: Agent | undefined): Promise<string | BcpError> {
  if (agent === undefined) return internalError()
  const sessionId = agent.session.id
  const bound = ctx.bcp.taskForSession(sessionId)
  if (bound !== undefined) return bound
  const tasks = await ctx.bcp.tasks().catch(() => [])
  const [only] = tasks
  if (tasks.length === 1 && only !== undefined) {
    ctx.bcp.bindTask(sessionId, only.task_id)
    return only.task_id
  }
  if (tasks.length > 1) {
    const listed = tasks.slice(0, 10).map(task => `${task.task_id} (${task.archive_name})`).join('; ')
    return {
      code: 'task_not_found',
      message: `No evidence package is bound to this session. Open 证据数据中心 in the sidebar and select one — the selection binds it to this conversation. Prepared packages: ${listed}`,
    }
  }
  return {
    code: 'task_not_found',
    message: 'No evidence package is bound to this session and none is prepared yet. Open 证据数据中心 in the sidebar, import a package, and it binds to this conversation automatically.',
  }
}

/**
 * Every evidence package this conversation reads.
 *
 * 串并案 means one case is analyzed over several packages at once, so the
 * session binding is a set: reads span all of them and each answer keeps the
 * per-package split visible. A session with nothing bound yet falls through to
 * {@link resolveTaskId}, which binds when exactly one package exists.
 * @param ctx - scope that resolved the `bcp` service.
 * @param agent - the calling agent's session.
 * @returns the packages in scope, primary first, or the refusal to surface.
 */
async function resolveScope(ctx: Context, agent: Agent | undefined): Promise<string[] | BcpError> {
  if (agent === undefined) return internalError()
  const bound = ctx.bcp.tasksForSession(agent.session.id)
  if (bound.length > 0) return bound
  const single = await resolveTaskId(ctx, agent)
  return typeof single === 'string' ? [single] : single
}

/**
 * The expert bound to this session, as a `ClueDraft.expert_binding` spread —
 * C6 溯源埋点: filed clues carry `{expertId, version}` so effect evaluation can
 * attribute output to the bound specialist. Resolved from the session binding
 * (the same prompt-authoritative source as the guidance section); the model can
 * neither name nor forge it, and an unbound/deleted expert spreads nothing.
 */
function expertBindingFor(
  ctx: Context,
  sessionId: string,
): { expert_binding?: { expertId: string; version: number } } {
  if (sessionId.length === 0) return {}
  const expertId = ctx.bcp.boundExpertId(sessionId)
  if (expertId === undefined) return {}
  const expert = ctx.bcp.experts.get(expertId)
  if (expert === undefined) return {}
  return { expert_binding: { expertId: expert.id, version: expert.version } }
}

/**
 * Narrow a session's scope to a subset the model named.
 *
 * The model may ask for `task_ids` to compare two packages; it must never use
 * that to reach outside the case its session is bound to, so anything not in
 * the binding is refused instead of read.
 * @param scope - packages the session is bound to.
 * @param requested - ids the tool call asked for.
 * @returns the narrowed scope, or the refusal to surface.
 */
function narrowScope(scope: readonly string[], requested: string[] | undefined): string[] | BcpError {
  if (requested === undefined || requested.length === 0) return [...scope]
  const asked = [...new Set(requested.filter(id => typeof id === 'string' && id.length > 0))]
  const foreign = asked.filter(id => !scope.includes(id))
  if (foreign.length > 0) {
    return {
      code: 'task_not_found',
      message: `检材不在本次分析范围内：${foreign.join(', ')}。会话可读的检材：${scope.join(', ')}`,
    }
  }
  // The primary keeps first place: work that cannot be split (deep sweep,
  // chains, reports) belongs to the evidence the session was opened on.
  return [...asked].sort((left, right) => scope.indexOf(left) - scope.indexOf(right))
}

/**
 * Register one tool, naming the offender when its definition is rejected.
 * The host value-schema DSL throws at `defineTool`/`register` time on
 * unsupported JSON-Schema keywords (e.g. an object-level `required` array);
 * a bare loop over `ctx.tools.register` then loses EVERY bcp_* tool to one
 * bad schema — the analyst goes blind with no signal why. defineTool is
 * INSIDE the try via the thunk argument: a compile failure must stay
 * contained per tool, the way it reads. Per-tool containment keeps the
 * remaining tools serving while the failure is logged loudly (console.error
 * reaches server.log through the shell redirection, unlike cordis warn).
 */
function registerTool(ctx: Context, define: () => ReturnType<typeof defineTool>): void {
  try {
    ctx.tools.register(define())
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error)
    console.error(`[bcp-forensics-tool] register failed: ${detail}`)
  }
}

/** Register the BCP analysis tools in the scope that resolved the `bcp` service. */
function registerBcpTools(ctx: Context): void {
  registerTool(ctx, () => defineTool({
    name: 'bcp_prior_work',
    description: PRIOR_WORK_DESCRIPTION,
    parameters: {
      task_ids: {
        type: 'array',
        items: { type: 'string' },
        description: 'Narrow the card to one of the packages in scope (串并案); omission reads the primary.',
      },
    },
    output: { schema: PRIOR_WORK_OUTPUT_SCHEMA, render: renderValue },
    async execute(args, exec): Promise<PriorWork | BcpError> {
      const scope = await resolveScope(ctx, exec.agent)
      if (!Array.isArray(scope)) return scope
      const narrowed = narrowScope(scope, coerceStringArray(args.task_ids) ?? args.task_ids)
      if (!Array.isArray(narrowed)) return narrowed
      if (exec.signal.aborted) return { code: 'cancelled', message: 'bcp_prior_work was cancelled.' }
      const primary = narrowed[0]
      if (primary === undefined) {
        return { code: 'task_not_found', message: '会话未绑定任何检材，无法读取态势卡。' }
      }
      try {
        // 卡片按主检材出：串并案时要看另一份，用 task_ids 指名。
        return await ctx.bcp.priorWork(primary)
      } catch (error: unknown) {
        return toolError(error)
      }
    },
  }))

  registerTool(ctx, () => defineTool({
    name: 'bcp_query_clues',
    description: QUERY_CLUES_DESCRIPTION,
    parameters: {
      clue_type: {
        type: 'string',
        description: 'Exact clue-type label, e.g. 涉毒、涉赌、涉黄、电诈黑灰产.',
      },
      grade: {
        type: 'string',
        description: 'Credibility label, e.g. 高可信、较高可信、间接可信、低可信·无直接佐证.',
      },
      status: {
        type: 'string',
        enum: CLUE_STATUS,
        description: 'Human review state: draft, confirmed or rejected.',
      },
      keyword: {
        type: 'string',
        description: 'Keyword matched against the clue text, type and analysis direction.',
      },
      record_id: {
        type: 'string',
        description: 'Only return clues citing this evidence record id.',
      },
      min_grade: {
        type: 'string',
        enum: ['A', 'AB', 'B'],
        description: 'Five-dimension quality floor: A (>=80), AB (A+B push candidates), B (>=60). Use AB to review only the conclusions worth pushing.',
      },
      cluster_key: {
        type: 'string',
        description: 'Only return clues in this event cluster (subject+type+day bucket), e.g. to enumerate one incident across the library.',
      },
      limit: { type: 'number', description: 'Page size; omission means 200.' },
      offset: { type: 'number', description: 'Page offset; omission means 0.' },
      task_ids: {
        type: 'array',
        items: { type: 'string' },
        description: 'Narrow this call to some of the packages selected for this session (串并案); omission reads all of them.',
      },
    },
    output: { schema: CLUE_PAGE_OUTPUT_SCHEMA, render: renderValue },
    async execute(args, exec): Promise<CluePage | BcpError> {
      const scope = await resolveScope(ctx, exec.agent)
      if (!Array.isArray(scope)) return scope
      const narrowed = narrowScope(scope, coerceStringArray(args.task_ids) ?? args.task_ids)
      if (!Array.isArray(narrowed)) return narrowed
      if (exec.signal.aborted) return { code: 'cancelled', message: 'bcp_query_clues was cancelled.' }
      try {
        const page = await ctx.bcp.scopedQueryClues(narrowed, {
          ...(args.clue_type === undefined ? {} : { type: args.clue_type }),
          ...(args.grade === undefined ? {} : { grade: args.grade }),
          ...(args.status === undefined ? {} : { status: args.status }),
          ...(args.keyword === undefined ? {} : { q: args.keyword }),
          ...(args.record_id === undefined ? {} : { record_id: args.record_id }),
          ...(args.min_grade === undefined ? {} : { min_grade: args.min_grade }),
          ...(args.cluster_key === undefined ? {} : { cluster_key: args.cluster_key }),
          ...(args.limit === undefined ? {} : { limit: args.limit }),
          ...(args.offset === undefined ? {} : { offset: args.offset }),
        })
        return { total: Number(page.total) || 0, clues: page.clues.map(toolClue) }
      } catch (error: unknown) {
        return toolError(error)
      }
    },
  }))

  registerTool(ctx, () => defineTool({
    name: 'bcp_save_clue',
    description: SAVE_CLUE_DESCRIPTION,
    parameters: {
      type: {
        type: 'string',
        required: true,
        enum: [
          '涉赌', '涉黄', '涉拐卖', '涉毒', '电诈黑灰产', '涉盗窃', '涉枪', '涉危险驾驶',
          '涉传销', '涉走私', '涉洗钱', '涉敲诈勒索', '涉网暴', '涉侵犯个人信息',
          '涉黑客攻击', '涉帮信',
          '涉未成年人', '资金异常', '账号归属', '可疑应用', '社会关系', '场所轨迹',
          '主体身份', '数据质量', '串并比对', '核查排除', '复核纠正', '其他',
        ],
        description: 'Clue-type label. Pick the closest category from the enum; '
          + 'free-text types are normalized server-side and the original wording moves into the evidence text. '
          + '当枚举确实没有贴合的类别时（如斗殴/故意伤害/寻衅滋事等侵犯人身权行为），'
          + '可以写一个简短的行为定性标签（2-6 字，如「涉斗殴」「涉故意伤害」「涉寻衅滋事」「涉抢劫」）：'
          + '服务端原样保留短标签，事件链行为节点与类型筛选都用它。'
          + '绝不要把「其他」当默认兜底，也不要把整句话写成 type。',
      },
      evidence: {
        type: 'string',
        required: true,
        description: 'The evidence text supporting the clue, quoted from the records.',
      },
      confidence: {
        type: 'string',
        required: true,
        enum: CLUE_CONFIDENCE,
        description: 'strong (direct), cross (corroborated across sources) or pending (to verify).',
      },
      record_ids: {
        type: 'array',
        required: true,
        items: { type: 'string' },
        description: 'Evidence record ids the clue is anchored to; at least one, all must exist.',
      },
      who: {
        type: 'string',
        required: true,
        description: '行为主体：谁干了这件事——只写一个主体，用主名。'
          + '身份注记放在括号里紧跟名字（如 韦石涛（17 岁机主）/ 韦石涛（微信号 ttyy928L））：'
          + '括号内是跨线索把同一人归并成同一个节点的依据，不要为了“干净”删掉它。'
          + '多人共同实施时这里写主名或「甲等 3 人」，其余参与者逐个写进 with_whom；'
          + '绝不要用「与」「及」「、」在这里串第二个人——写成「甲与乙」会让图谱把两个人画成一个点。'
          + '主体不明时写「未知主体（本机号码 …）」。REQUIRED.',
      },
      what: {
        type: 'string',
        required: true,
        description: '干了什么：行为事实的一句话动词短语（持续接收博彩引流短信 / 向多人转账归集资金）。REQUIRED.',
      },
      violation: {
        type: 'string',
        required: true,
        description: '违反了什么：违法行为定性或涉嫌条文；定性未明时写「待定性：<行为指向>」如「待定性：赌博引流触达」。REQUIRED.',
      },
      when: {
        type: 'string',
        description: '何时：事件时间或区间。可机读形态：精确时刻「YYYY-MM-DD HH:MM」、'
          + '纯日期「YYYY-MM-DD」、区间「A ~ B」（如「2026-05-16 ~ 2026-05-17」）；'
          + '证据里确无时间时写「未载明」。服务端归一为 instant/date/range 三态'
          + '（记入 when_normalized），自由散文（「4-5 月」「04-09、04-20」）保留'
          + '原文但标记 unparsed。optional but valuable - 取引用记录的时间字段，不编造。',
      },
      where: {
        type: 'string',
        description: '何地：物理或网络空间（台球厅 / 微信群 / 某平台），optional but valuable.',
      },
      with_whom: {
        type: 'string',
        description: '与谁：本条线索里与 who 相对的另一方（被打的人 / 对手账号 / 同伙 / 涉事群组）。'
          + '只要 who 之外还有一个具体的人、账号或群，就必须填这里——它是关系图谱上那条线的唯一来源，'
          + '空着等于告诉图谱「这件事只有一个人」。多个人用「、」或「；」分隔'
          + '（如「梦泪（mlcmlc110623cs）、小歪」），这两个分隔符就是图谱拆人名的依据。'
          + '只写本条证据里出现的主体：不补背景关系，不把机主自己写进来。',
      },
      how: {
        type: 'string',
        description: '怎么干的：手段或路径（引流话术 / 转账归集 / 短链跳转），optional but valuable.',
      },
      suspicion: {
        type: 'string',
        enum: ['direct', 'suspicious', 'background'],
        description: '嫌疑指向分级：direct=直接涉案（主体+行为+定性齐），suspicious=关联可疑，background=背景信息。Omission defaults to suspicious.',
      },
      source: {
        type: 'string',
        description: 'Optional data-source label; omission derives it from the cited modules.',
      },
      rationale: {
        type: 'string',
        description: 'Optional reasoning that explains why the evidence establishes the clue.',
      },
      status: {
        type: 'string',
        enum: CLUE_STATUS,
        description: 'Initial review state; omission means draft.',
      },
      dry_run: {
        type: 'boolean',
        description: 'PRECHECK MODE: run every gate (elements, type normalization, '
          + 'verbatim-quote check, record existence, duplicate preview) and return the '
          + 'combined diagnosis WITHOUT filing. Nothing is written; the answer lists '
          + 'blocking_issues + warnings + type_normalized + when_normalized + '
          + 'duplicate_preview. Use it when unsure whether the clue will pass - one '
          + 'precheck replaces the submit-reject-fix loop (each rejected submit costs '
          + 'a full turn). Resubmit identical args with dry_run=false to file for real.',
      },
    },
    output: { schema: SAVED_CLUE_OUTPUT_SCHEMA, render: renderValue },
    async execute(args, exec): Promise<SavedClue | BcpError> {
      const scope = await resolveScope(ctx, exec.agent)
      if (!Array.isArray(scope)) return scope
      if (exec.signal.aborted) return { code: 'cancelled', message: 'bcp_save_clue was cancelled.' }
      try {
        const saved = await ctx.bcp.scopedSaveClue(scope, {
          type: args.type,
          evidence: args.evidence,
          confidence: args.confidence,
          // 容错取值：裸字符串 id 列表在这里被纠正；coerce 失败保留原值让 schema 报原始错。
          record_ids: coerceStringArray(args.record_ids) ?? args.record_ids,
          // 会话里的 agent 与人工录入要能区分：线索库按 direction 分组展示，
          // 复核时不能把 agent 的推断当成调查员自己填的结论。
          direction: 'Agent 研判',
          // 要素结构化：三底线（工具层已 required）+ 加分要素透传。
          who: args.who,
          what: args.what,
          violation: args.violation,
          ...(args.when === undefined ? {} : { when: args.when }),
          ...(args.where === undefined ? {} : { where: args.where }),
          ...(args.with_whom === undefined ? {} : { with_whom: args.with_whom }),
          ...(args.how === undefined ? {} : { how: args.how }),
          ...(args.suspicion === undefined ? {} : { suspicion: args.suspicion }),
          // 归属这条会话：复核时才能把「本轮结论」与「线索库已有材料」分开。
          // 取自工具自身的执行上下文，调用方无法冒充别的会话。
          ...(exec.agent === undefined ? {} : { session_id: String(exec.agent.session.id) }),
          // 溯源到产出这条线索的专家（C6 效果评估埋点）：同样取自执行上下文
          // 的会话绑定，模型无法声明或伪造。未绑定专家时自然缺省。
          ...expertBindingFor(ctx, exec.agent?.session.id ?? ''),
          ...(args.source === undefined ? {} : { source: args.source }),
          ...(args.rationale === undefined ? {} : { rationale: args.rationale }),
          ...(args.status === undefined ? {} : { status: args.status }),
          ...(args.dry_run === undefined ? {} : { dry_run: args.dry_run }),
        })
        // 预检响应没有 clue 字段，原样透传（schema 走 oneOf 分支）。
        if ((saved as { dry_run?: boolean }).dry_run === true) return saved
        return { ...saved, clue: toolClue(saved.clue) }
      } catch (error: unknown) {
        return toolError(error)
      }
    },
  }))

  registerTool(ctx, () => defineTool({
    name: 'bcp_update_clue',
    description: 'Correct content fields of an already-saved clue IN PLACE (11.12). '
      + 'When you discover a filed clue is wrong - speaker direction reversed, '
      + 'elements missing after deeper query, grading off - update it instead of '
      + 'filing a near-duplicate "corrected version": duplicates pollute chains '
      + 'and reports. reason is REQUIRED and logged with before/after values. '
      + 'evidence/type are NOT updatable: retire the clue and file a fresh one '
      + 'when the evidence text itself must change.',
    parameters: {
      clue_id: {
        type: 'number',
        required: true,
        description: 'The numeric id of the clue to correct (from bcp_query_clues).',
      },
      reason: {
        type: 'string',
        required: true,
        description: 'WHY this correction: what was wrong and why the new value is right. Logged permanently.',
      },
      changes: {
        type: 'object',
        required: true,
        additionalProperties: false,
        description: 'Field->new-value map. Allowed keys: who, what, violation, when, '
          + 'where, with_whom, how, suspicion, rationale. Unknown keys are rejected with a list.',
      },
    },
    output: { schema: SAVED_CLUE_OUTPUT_SCHEMA, render: renderValue },
    async execute(args, exec): Promise<SavedClue | BcpError> {
      const taskId = await resolveTaskId(ctx, exec.agent)
      if (typeof taskId !== 'string') return taskId
      if (exec.signal.aborted) return { code: 'cancelled', message: 'bcp_update_clue was cancelled.' }
      try {
        const changes: Record<string, string> = {}
        for (const [k, v] of Object.entries((args.changes ?? {}) as Record<string, unknown>)) {
          if (typeof v === 'string') changes[k] = v
          else if (v !== null && v !== undefined) changes[k] = String(v)
        }
        const saved = await ctx.bcp.updateClue(
          taskId, Number(args.clue_id), changes, String(args.reason ?? ''))
        return { ...saved, clue: toolClue(saved.clue) }
      } catch (error: unknown) {
        return toolError(error)
      }
    },
  }))

  registerTool(ctx, () => defineTool({
    name: 'bcp_retire_clue',
    description: 'Soft-retire a saved clue WITHOUT deleting it (11.12): the row stays '
      + 'in the library for the audit trail but is excluded from new chains and '
      + 'report listings, and the UI greys it out as voided. Use when the conclusion '
      + 'is overturned (wrong speaker, wrong records cited, material from another '
      + 'event mixed in). If you have filed (or will file) a corrected replacement, '
      + 'pass its id as superseded_by so the UI shows "voided, see #N". Retired '
      + 'clues are refused by bcp_build_chain. Restore with action="restore".',
    parameters: {
      clue_id: {
        type: 'number',
        required: true,
        description: 'The numeric id of the clue to retire/restore.',
      },
      reason: {
        type: 'string',
        required: true,
        description: 'WHY it is being retired (>=4 chars). Pass exactly "(restore)" to undo a retirement.',
      },
      superseded_by: {
        type: 'number',
        description: 'Id of the corrected replacement clue, when one exists.',
      },
      action: {
        type: 'string',
        enum: ['retire', 'restore'],
        description: 'retire (default) or restore.',
      },
    },
    output: { schema: SAVED_CLUE_OUTPUT_SCHEMA, render: renderValue },
    async execute(args, exec): Promise<SavedClue | BcpError> {
      const taskId = await resolveTaskId(ctx, exec.agent)
      if (typeof taskId !== 'string') return taskId
      if (exec.signal.aborted) return { code: 'cancelled', message: 'bcp_retire_clue was cancelled.' }
      try {
        const saved = await ctx.bcp.retireClue(taskId, Number(args.clue_id), args.reason, {
          ...(args.action === undefined ? {} : { action: args.action }),
          ...(args.superseded_by === undefined ? {} : { supersededBy: Number(args.superseded_by) }),
        })
        return { ...saved, clue: toolClue(saved.clue) }
      } catch (error: unknown) {
        return toolError(error)
      }
    },
  }))

  registerTool(ctx, () => defineTool({
    name: 'bcp_build_chain',
    description: BUILD_CHAIN_DESCRIPTION,
    parameters: {
      clue_ids: {
        type: 'array',
        required: true,
        items: { type: 'number' },
        description: 'Ids of the saved clues that jointly establish the event, in event order.',
      },
      title: { type: 'string', description: 'Optional chain title.' },
      summary: { type: 'string', description: 'Optional narrative summary of the event.' },
      persons: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional involved persons, as established by the clues.',
      },
      locations: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional involved locations, as established by the clues.',
      },
      actions: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional per-clue action labels; omission uses each clue type.',
      },
      stages: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            phase: {
              type: 'string',
              description: 'Free-form arc label from THIS event\'s own logic (来源/筛选/运送/交割 or 纠集/实施/逃离/后续…); 起因/经过/结果 is just one example shape - never force a template.',
            },
            title: { type: 'string', required: true, description: 'Plain narrative generalization of this node: WHO did WHAT in this time span (e.g. 「韦石涛长期网购鬼火改装件并在改装群活跃」); NO category label prefix like 「性质：」「作案手法：」.' },
            detail: {
              type: 'string',
              required: true,
              description: 'Element-packed narration (什么时间/什么地点/什么人/干了什么/后果) rendered as the node body; leave out what has no evidence, never guess.',
            },
            clue_ids: { type: 'array', required: true, items: { type: 'number' }, description: 'Clue ids proving this node.' },
            refs: {
              type: 'array',
              description: '1-3 verbatim quotes proving this node; quote must appear character-for-character in the referenced clue evidence.',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  quote: { type: 'string', required: true, description: 'Verbatim excerpt from a clue of this node.' },
                  note: { type: 'string', description: 'Judgement annotation: 时间+说话人+证明了什么.' },
                },
              },
            },
          },
        },
        description: 'Narrative nodes of the dug story arc in strict chronological order, earliest event first (free-form arc, NOT 起因→经过→结果 template); each carries its own logic label, a plain narrative title, the element-packed detail narration, and verbatim quote refs.',
      },
      time_start: { type: 'string', description: 'Optional event start, local time string.' },
      time_end: { type: 'string', description: 'Optional event end, local time string.' },
    },
    output: { schema: CHAIN_OUTPUT_SCHEMA, render: renderValue },
    async execute(args, exec): Promise<BuildChainResult | BcpError> {
      const taskId = await resolveTaskId(ctx, exec.agent)
      if (typeof taskId !== 'string') return taskId
      if (exec.signal.aborted) return { code: 'cancelled', message: 'bcp_build_chain was cancelled.' }
      try {
        const ranged = args.time_start !== undefined || args.time_end !== undefined
        const built = await ctx.bcp.buildChain({
          taskId,
          clue_ids: coerceNumberArray(args.clue_ids) ?? args.clue_ids,
          ...(args.title === undefined ? {} : { title: args.title }),
          ...(args.summary === undefined ? {} : { summary: args.summary }),
          ...(args.persons === undefined ? {} : { persons: coerceStringArray(args.persons) ?? args.persons }),
          ...(args.locations === undefined ? {} : { locations: coerceStringArray(args.locations) ?? args.locations }),
          ...(args.actions === undefined ? {} : { actions: coerceStringArray(args.actions) ?? args.actions }),
          ...(args.stages === undefined ? {} : { stages: (coerceJsonArray(args.stages) ?? args.stages) as NonNullable<BuildChainRequest['stages']> }),
          ...(ranged ? {
            time_range: {
              ...(args.time_start === undefined ? {} : { start: args.time_start }),
              ...(args.time_end === undefined ? {} : { end: args.time_end }),
            },
          } : {}),
        })
        return { ...built, clues: built.clues.map(toolClue) }
      } catch (error: unknown) {
        return toolError(error)
      }
    },
  }))

  registerTool(ctx, () => defineTool({
    name: 'bcp_export_report',
    description: EXPORT_REPORT_DESCRIPTION,
    parameters: {
      title: {
        type: 'string',
        description: 'Document title for the report (optional; when content has no top-level heading it is '
          + 'prepended as the H1; also used as the HTML <title>).',
      },
      content: {
        type: 'string',
        description: 'The complete report body in Markdown, authored for the user\'s actual request — this is the '
          + 'content of the file, not limited to any fixed template. Structure, headings, length and style follow '
          + 'what the user asked. Cite evidence inline as `#<real clue id>` so the exporter builds the clickable '
          + '证据索引. Make it readable: conclusions first (3–5 bullet summary), descriptive headings, '
          + 'tables ≤5 columns with concise cells. Mermaid relationship graphs must be complete (all key '
          + 'entities/accounts, no orphan nodes, facts on edges) — split into overview + per-layer diagrams '
          + 'instead of omitting nodes. When provided, '
          + 'format only chooses the container (markdown as-is / styled HTML page / JSON with {title, content}); '
          + 'the fixed clue-library template is NOT used. Omit only when the user explicitly wants the standard '
          + 'full-library report.',
      },
      format: {
        type: 'string',
        enum: ['html', 'markdown', 'json'],
        description: 'Delivery format. "html" for a person to read (styled, print-ready); '
          + '"markdown" to paste into Word/mail; "json" for machine use. Omission means markdown.',
      },
      conclusion: {
        type: 'string',
        description: 'Legacy template mode only (ignored when content is provided): overall conclusion for the '
          + 'fixed 分析结论 section.',
      },
      recommendations: {
        type: 'array',
        items: { type: 'string' },
        description: 'Legacy template mode only (ignored when content is provided): next investigative steps, one per item.',
      },
      clue_ids: {
        type: 'array',
        items: { type: 'number' },
        description: 'Legacy template mode only: restrict the generated template report to these clues; omission exports the whole library.',
      },
      chain_ids: {
        type: 'array',
        items: { type: 'string' },
        description: 'Legacy template mode only: restrict the generated template report to these event chains; omission exports all.',
      },
    },
    output: { schema: REPORT_OUTPUT_SCHEMA, render: renderValue },
    async execute(args, exec): Promise<ExportReportResult | BcpError> {
      const taskId = await resolveTaskId(ctx, exec.agent)
      if (typeof taskId !== 'string') return taskId
      if (exec.signal.aborted) return { code: 'cancelled', message: 'bcp_export_report was cancelled.' }
      try {
        return await ctx.bcp.exportReport({
          taskId,
          ...(args.format === undefined ? {} : { format: args.format }),
          ...(args.title === undefined ? {} : { title: args.title }),
          ...(args.content === undefined ? {} : { content: args.content }),
          ...(args.clue_ids === undefined ? {} : { clue_ids: coerceNumberArray(args.clue_ids) ?? args.clue_ids }),
          ...(args.chain_ids === undefined ? {} : { chain_ids: coerceStringArray(args.chain_ids) ?? args.chain_ids }),
          ...(args.conclusion === undefined ? {} : { conclusion: args.conclusion }),
          ...(args.recommendations === undefined ? {} : { recommendations: coerceStringArray(args.recommendations) ?? args.recommendations }),
        })
      } catch (error: unknown) {
        return toolError(error)
      }
    },
  }))

  registerTool(ctx, () => defineTool({
    name: 'bcp_kb_search',
    description: KB_SEARCH_DESCRIPTION,
    parameters: {
      query: {
        type: 'string',
        required: true,
        description: 'Word, phrase or question to look up, e.g. 上分 or 贩卖毒品罪构成要件.',
      },
      scope: {
        type: 'string',
        enum: KB_SCOPE,
        description: 'Restrict to slang, law, case or platform; omission searches every corpus.',
      },
      limit: { type: 'number', description: 'Maximum hits; omission means 10.' },
    },
    output: { schema: KB_SEARCH_OUTPUT_SCHEMA, render: renderValue },
    async execute(args, exec): Promise<KbPage | BcpError> {
      if (exec.signal.aborted) return { code: 'cancelled', message: 'bcp_kb_search was cancelled.' }
      try {
        return await ctx.bcp.kbSearch({
          query: args.query,
          ...(args.scope === undefined ? {} : { scope: args.scope }),
          ...(args.limit === undefined ? {} : { limit: args.limit }),
        })
      } catch (error: unknown) {
        return toolError(error)
      }
    },
  }))

  registerTool(ctx, () => defineTool({
    name: 'bcp_expert_kb',
    description: EXPERT_KB_DESCRIPTION,
    parameters: {
      query: {
        type: 'string',
        required: true,
        description: 'Keyword, trigger word, entry id from the manual directory (e.g. k1a2b3c4…), or short phrase. Empty string browses the given chapter.',
      },
      chapter: {
        type: 'string',
        description: 'Optional chapter name (or substring, e.g. 定性红线) to browse or restrict the lookup to one chapter.',
      },
      limit: {
        type: 'number',
        description: 'Maximum entries to return; omission means 10 (hard cap). Each entry is returned in FULL.',
      },
    },
    output: { schema: EXPERT_KB_OUTPUT_SCHEMA, render: renderValue },
    async execute(args, exec): Promise<
      { expert: string; version: number; total: number; entries: KnowledgeEntry[] } | BcpError
    > {
      if (exec.signal.aborted) return { code: 'cancelled', message: 'bcp_expert_kb was cancelled.' }
      const sessionId = exec.agent?.session.id ?? ''
      if (sessionId.length === 0) {
        return { code: 'invalid_request', message: '无法定位当前分析会话。' }
      }
      const query = typeof args.query === 'string' ? args.query : ''
      const chapter = typeof args.chapter === 'string' ? args.chapter.trim() : ''
      if (query.trim().length === 0 && chapter.length === 0) {
        return { code: 'invalid_request', message: 'query 与 chapter 不能同时为空：提供关键词/条目 id，或提供章名浏览该章。' }
      }
      try {
        const result = ctx.bcp.expertKbSearch(sessionId, query, args.limit, chapter.length > 0 ? chapter : undefined)
        if ('error' in result) {
          return { code: 'invalid_request', message: result.error }
        }
        return result
      } catch (error: unknown) {
        return toolError(error)
      }
    },
  }))

  registerTool(ctx, () => defineTool({
    name: 'bcp_corroborate',
    description: CORROBORATE_DESCRIPTION,
    parameters: {
      task_id: {
        type: 'string',
        required: true,
        description: 'Package to sweep; narrow with bcp task_ids when 串并案 (call per package).',
      },
      keywords: {
        type: 'array',
        required: true,
        items: { type: 'string' },
        description: '1-6 search terms: person name, account, amount, place or distinctive phrase.',
      },
      since: { type: 'string', description: 'Window start (local time), e.g. 2026-07-22 00:00.' },
      until: { type: 'string', description: 'Window end (local time).' },
      limit: { type: 'number', description: 'Sample rows kept per family, 1-10; default 5.' },
    },
    output: { schema: CORROBORATE_OUTPUT_SCHEMA, render: renderValue },
    async execute(args, exec): Promise<CorroborateResult | BcpError> {
      if (exec.signal.aborted) return { code: 'cancelled', message: 'bcp_corroborate was cancelled.' }
      try {
        return await ctx.bcp.corroborate({
          taskId: args.task_id,
          keywords: coerceStringArray(args.keywords) ?? args.keywords,
          ...(args.since === undefined ? {} : { since: args.since }),
          ...(args.until === undefined ? {} : { until: args.until }),
          ...(args.limit === undefined ? {} : { limit: args.limit }),
        })
      } catch (error: unknown) {
        return toolError(error)
      }
    },
  }))

  registerTool(ctx, () => defineTool({
    name: 'bcp_money_flow',
    description: MONEY_FLOW_DESCRIPTION,
    parameters: {
      task_id: {
        type: 'string',
        description: 'Package to extract; narrow with bcp task_ids when 串并案 (call per package).',
      },
      time_start: { type: 'string', description: 'Inclusive lower bound, YYYY-MM-DD or YYYY-MM-DD HH:MM:SS.' },
      time_end: { type: 'string', description: 'Inclusive upper bound; omission means now.' },
      min_amount: { type: 'number', description: 'Keep transfers of at least this amount.' },
      counterparty: {
        type: 'string',
        description: 'Substring matched against sender and receiver (name or account).',
      },
      status: { type: 'string', description: 'Substring matched against the transfer status.' },
    },
    output: { schema: MONEY_FLOW_OUTPUT_SCHEMA, render: renderValue },
    async execute(args, exec): Promise<MoneyFlowResult | BcpError> {
      const taskId = await resolveTaskId(ctx, exec.agent)
      if (typeof taskId !== 'string') return taskId
      if (exec.signal.aborted) return { code: 'cancelled', message: 'bcp_money_flow was cancelled.' }
      try {
        return await ctx.bcp.moneyFlow(taskId, {
          ...(args.time_start === undefined ? {} : { time_start: args.time_start }),
          ...(args.time_end === undefined ? {} : { time_end: args.time_end }),
          ...(args.min_amount === undefined ? {} : { min_amount: args.min_amount }),
          ...(args.counterparty === undefined ? {} : { counterparty: args.counterparty }),
          ...(args.status === undefined ? {} : { status: args.status }),
        })
      } catch (error: unknown) {
        return toolError(error)
      }
    },
  }))

  registerTool(ctx, () => defineTool({
    name: 'bcp_anomaly',
    description: ANOMALY_DESCRIPTION,
    parameters: {
      task_id: {
        type: 'string',
        description: 'Package to scan; narrow with bcp task_ids when 串并案 (call per package).',
      },
      time_start: { type: 'string', description: 'Inclusive lower bound, YYYY-MM-DD or YYYY-MM-DD HH:MM:SS.' },
      time_end: { type: 'string', description: 'Inclusive upper bound; omission means now.' },
    },
    output: { schema: ANOMALY_OUTPUT_SCHEMA, render: renderValue },
    async execute(args, exec): Promise<AnomalyScanResult | BcpError> {
      const taskId = await resolveTaskId(ctx, exec.agent)
      if (typeof taskId !== 'string') return taskId
      if (exec.signal.aborted) return { code: 'cancelled', message: 'bcp_anomaly was cancelled.' }
      try {
        return await ctx.bcp.anomalyScan(
          taskId,
          args.time_start === undefined ? undefined : args.time_start,
          args.time_end === undefined ? undefined : args.time_end,
        )
      } catch (error: unknown) {
        return toolError(error)
      }
    },
  }))

  registerTool(ctx, () => defineTool({
    name: 'bcp_term_mine',
    description: 'Mine HIGH-FREQUENCY UNUSUAL TERMS from the corpus (11.12, pure '
      + 'statistics — no LLM call, costs nothing). Returns terms that appear '
      + 'often but exist in NO preset slang/direction list: unrecorded criminal '
      + 'jargon, circle code words, new-style scam vocabulary. This is how '
      + 'direction coverage escapes the fixed keyword lists — a mass-fight case '
      + 'whose chats never mention your keywords still surfaces its own vocabulary '
      + 'here. Workflow: mine terms early (once, after bcp_stats) -> for each '
      + 'suspicious term bcp_query the sample record to judge its meaning -> '
      + 'scan its variants via bcp_query -> report per term: mined -> meaning -> '
      + 'hits (benign verdicts count as covered too). Rerun with module_code to '
      + 'drill one module.',
    parameters: {
      task_id: {
        type: 'string',
        description: 'Package to mine; narrow with bcp task_ids when 串并案 (call per package).',
      },
      top: { type: 'number', description: 'Max terms returned (default 40, max 100).' },
      min_docs: { type: 'number', description: 'Min distinct records containing the term (default 3). Raise to 10+ for big packages.' },
      module_code: { type: 'string', description: 'Drill one module only (e.g. the chat module code).' },
    },
    output: { schema: TERM_MINE_OUTPUT_SCHEMA, render: renderValue },
    async execute(args, exec): Promise<TermMineResult | BcpError> {
      const taskId = await resolveTaskId(ctx, exec.agent)
      if (typeof taskId !== 'string') return taskId
      if (exec.signal.aborted) return { code: 'cancelled', message: 'bcp_term_mine was cancelled.' }
      try {
        return await ctx.bcp.termMine(taskId, {
          ...(args.top === undefined ? {} : { top: Number(args.top) }),
          ...(args.min_docs === undefined ? {} : { minDocs: Number(args.min_docs) }),
          ...(args.module_code === undefined ? {} : { moduleCode: String(args.module_code) }),
        })
      } catch (error: unknown) {
        return toolError(error)
      }
    },
  }))

  registerTool(ctx, () => defineTool({
    name: 'bcp_pivot',
    description: 'PIVOT LENS: group one module by a column and aggregate in ONE call '
      + '(v5.6.0). Answers "which group/who/which day ranks first" without paging raw '
      + 'rows - the model-side arithmetic trap disappears because the engine returns '
      + 'ready numbers. agg: count (default) or sum/avg/min/max over a numeric column '
      + '(e.g. 金额). Add column_by to split each group into top slices (who inside '
      + 'which group). Every row count comes with citable record context via bcp_query '
      + 'on the group key. Prefer this over repeated bcp_query + mental math.',
    parameters: {
      task_id: {
        type: 'string',
        description: 'Package to drill; narrow with bcp task_ids when 串并案 (call per package).',
      },
      module_code: { type: 'string', required: true, description: 'Six-digit module code.' },
      group_by: { type: 'string', description: 'Column name (Chinese label or code), e.g. 群组ID / 对手户名.' },
      column_by: { type: 'string', description: 'Optional second column for top slices inside each group.' },
      agg: { type: 'string', description: 'count (default) | sum | avg | min | max.' },
      value: { type: 'string', description: 'Numeric column for sum/avg/min/max, e.g. 金额.' },
      order: { type: 'string', description: 'asc | desc (default desc by aggregate).' },
      top: { type: 'number', description: 'Max groups (default 20, max 200).' },
      keyword: { type: 'string', description: 'Same text filter as bcp_query.' },
      since: { type: 'string', description: 'Inclusive lower time bound.' },
      until: { type: 'string', description: 'Inclusive upper time bound.' },
    },
    output: { schema: PIVOT_OUTPUT_SCHEMA, render: renderValue },
    async execute(args, exec): Promise<PivotResult | BcpError> {
      const taskId = await resolveTaskId(ctx, exec.agent)
      if (typeof taskId !== 'string') return taskId
      if (exec.signal.aborted) return { code: 'cancelled', message: 'bcp_pivot was cancelled.' }
      try {
        const spec: PivotSpec = {
          module_code: String(args.module_code),
          ...(args.group_by === undefined ? {} : { group_by: String(args.group_by) }),
          ...(args.column_by === undefined ? {} : { column_by: String(args.column_by) }),
          ...(args.agg === undefined ? {} : { agg: args.agg as NonNullable<PivotSpec['agg']> }),
          ...(args.value === undefined ? {} : { value: String(args.value) }),
          ...(args.order === undefined ? {} : { order: args.order as NonNullable<PivotSpec['order']> }),
          ...(args.top === undefined ? {} : { top: Number(args.top) }),
          ...(args.keyword === undefined ? {} : { keyword: String(args.keyword) }),
          ...(args.since === undefined ? {} : { since: String(args.since) }),
          ...(args.until === undefined ? {} : { until: String(args.until) }),
        }
        return await ctx.bcp.pivot(taskId, spec)
      } catch (error: unknown) {
        return toolError(error)
      }
    },
  }))

  registerTool(ctx, () => defineTool({
    name: 'bcp_anomaly_detect',
    description: 'STATISTICAL OUTLIER SCAN over one numeric column of one module '
      + '(v5.6.0, deterministic - no LLM): iqr (robust, default), zscore, or '
      + 'mean_shift (median/MAD for skewed money data). Returns the numeric '
      + 'portrait (mean/median/quartiles), the cut-off thresholds, and the outlier '
      + 'rows WITH citable record ids. This finds "the transfers unlike all others" '
      + 'in one call - complements bcp_anomaly (which scans preset behavior rules) '
      + 'by surfacing purely statistical deviations. Statistical deviation is NOT '
      + 'an offense: read each outlier via bcp_query before filing it as a clue.',
    parameters: {
      task_id: {
        type: 'string',
        description: 'Package to scan; narrow with bcp task_ids when 串并案 (call per package).',
      },
      module_code: { type: 'string', required: true, description: 'Six-digit module code.' },
      value: { type: 'string', required: true, description: 'Numeric column (Chinese label or code), e.g. 金额.' },
      method: { type: 'string', description: 'iqr (default) | zscore | mean_shift.' },
      z: { type: 'number', description: 'Cut-off multiplier for zscore/mean_shift (default 3 / 3.5).' },
      top: { type: 'number', description: 'Max outlier rows returned (default 20, max 100).' },
      keyword: { type: 'string', description: 'Same text filter as bcp_query.' },
      since: { type: 'string', description: 'Inclusive lower time bound.' },
      until: { type: 'string', description: 'Inclusive upper time bound.' },
    },
    output: { schema: ANOMALY_DETECT_OUTPUT_SCHEMA, render: renderValue },
    async execute(args, exec): Promise<AnomalyDetectResult | BcpError> {
      const taskId = await resolveTaskId(ctx, exec.agent)
      if (typeof taskId !== 'string') return taskId
      if (exec.signal.aborted) return { code: 'cancelled', message: 'bcp_anomaly_detect was cancelled.' }
      try {
        const spec: AnomalyDetectSpec = {
          module_code: String(args.module_code),
          value: String(args.value),
          ...(args.method === undefined ? {} : { method: args.method as NonNullable<AnomalyDetectSpec['method']> }),
          ...(args.z === undefined ? {} : { z: Number(args.z) }),
          ...(args.top === undefined ? {} : { top: Number(args.top) }),
          ...(args.keyword === undefined ? {} : { keyword: String(args.keyword) }),
          ...(args.since === undefined ? {} : { since: String(args.since) }),
          ...(args.until === undefined ? {} : { until: String(args.until) }),
        }
        return await ctx.bcp.anomalyDetect(taskId, spec)
      } catch (error: unknown) {
        return toolError(error)
      }
    },
  }))

  registerTool(ctx, () => defineTool({
    name: 'bcp_time_series',
    description: 'TIME TREND LENS: bucket the evidence by hour/day/week/month and '
      + 'return counts (or sums) per bucket with a linear trend hint (v5.6.0). '
      + 'Answers "when were they active / how did volume move" in ONE call - '
      + 'replaces paging dozens of pages to sketch a timeline by hand. Rows '
      + 'without usable timestamps are reported as no_time_rows (garbage device '
      + 'clocks are common) - weight conclusions accordingly. The trend direction '
      + 'is claimed only when the relative slope >= 2%; do not invent trends it '
      + 'stays silent about. Follow up with bcp_event_window on any spike.',
    parameters: {
      task_id: {
        type: 'string',
        description: 'Package to scan; narrow with bcp task_ids when 串并案 (call per package).',
      },
      granularity: { type: 'string', description: 'hour | day (default) | week | month.' },
      agg: { type: 'string', description: 'count (default) | sum | avg.' },
      value: { type: 'string', description: 'Numeric column for sum/avg, e.g. 金额.' },
      module_code: { type: 'string', description: 'Drill one module; omission spans the whole task.' },
      top: { type: 'number', description: 'Max buckets (default 400, min 7); longest series keeps the LATEST buckets.' },
      keyword: { type: 'string', description: 'Same text filter as bcp_query.' },
      since: { type: 'string', description: 'Inclusive lower time bound.' },
      until: { type: 'string', description: 'Inclusive upper time bound.' },
    },
    output: { schema: TIME_SERIES_OUTPUT_SCHEMA, render: renderValue },
    async execute(args, exec): Promise<TimeSeriesResult | BcpError> {
      const taskId = await resolveTaskId(ctx, exec.agent)
      if (typeof taskId !== 'string') return taskId
      if (exec.signal.aborted) return { code: 'cancelled', message: 'bcp_time_series was cancelled.' }
      try {
        const spec: TimeSeriesSpec = {
          ...(args.granularity === undefined ? {} : { granularity: args.granularity as NonNullable<TimeSeriesSpec['granularity']> }),
          ...(args.agg === undefined ? {} : { agg: args.agg as NonNullable<TimeSeriesSpec['agg']> }),
          ...(args.value === undefined ? {} : { value: String(args.value) }),
          ...(args.module_code === undefined ? {} : { module_code: String(args.module_code) }),
          ...(args.top === undefined ? {} : { top: Number(args.top) }),
          ...(args.keyword === undefined ? {} : { keyword: String(args.keyword) }),
          ...(args.since === undefined ? {} : { since: String(args.since) }),
          ...(args.until === undefined ? {} : { until: String(args.until) }),
        }
        return await ctx.bcp.timeSeries(taskId, spec)
      } catch (error: unknown) {
        return toolError(error)
      }
    },
  }))

  registerTool(ctx, () => defineTool({
    name: 'bcp_timeline',
    description: 'EVENT-RESTORATION BACKBONE: one merged, time-ascending timeline '
      + 'across every source (chat/transfers/calls/SMS/location/media/documents) '
      + '(v5.6.0). Assemble the event-arc stages FROM THESE EVENTS VERBATIM - the '
      + 'engine already sorted them, so never re-order by your own memory and never '
      + 'invent nodes that are not on this list. Each event carries record_id: cite '
      + 'it in stage refs and reopen the full record with bcp_query before writing '
      + 'detail narratives. module_breakdown shows which sources contributed; '
      + 'silent_modules are the sources with ZERO events under the filter - that '
      + 'silence is exclusionary evidence ("said they transferred, but no banking '
      + 'rows in this window") - state it in the report. Filter with keyword (same '
      + 'matching as bcp_query), since/until windows, or module_codes; narrow big '
      + 'hits with these instead of paging. Follow up spikes with bcp_event_window.',
    parameters: {
      task_id: {
        type: 'string',
        description: 'Package to span; narrow with bcp task_ids when 串并案 (call per package).',
      },
      keyword: { type: 'string', description: 'Full-text term, same matching as bcp_query (e.g. a person, account, or slang term).' },
      since: { type: 'string', description: 'Inclusive lower time bound (YYYY-MM-DD or with time).' },
      until: { type: 'string', description: 'Inclusive upper time bound.' },
      module_codes: { type: 'string', description: 'Comma-separated six-digit codes to drill (e.g. "020600,070500"); omission spans every module.' },
      limit: { type: 'number', description: 'Max events (default 200, max 500); earliest kept - narrow big windows instead of paging.' },
    },
    output: { schema: TIMELINE_OUTPUT_SCHEMA, render: renderValue },
    async execute(args, exec): Promise<TimelineResult | BcpError> {
      const taskId = await resolveTaskId(ctx, exec.agent)
      if (typeof taskId !== 'string') return taskId
      if (exec.signal.aborted) return { code: 'cancelled', message: 'bcp_timeline was cancelled.' }
      try {
        const spec: TimelineSpec = {
          ...(args.keyword === undefined ? {} : { keyword: String(args.keyword) }),
          ...(args.since === undefined ? {} : { since: String(args.since) }),
          ...(args.until === undefined ? {} : { until: String(args.until) }),
          ...(args.module_codes === undefined ? {} : { module_codes: String(args.module_codes) }),
          ...(args.limit === undefined ? {} : { limit: Number(args.limit) }),
        }
        return await ctx.bcp.timeline(taskId, spec)
      } catch (error: unknown) {
        return toolError(error)
      }
    },
  }))

  registerTool(ctx, () => defineTool({
    name: 'bcp_read_document',
    description: 'READ A SESSION DOCUMENT: convert a document the user uploaded into '
      + 'this conversation (interrogation transcript 笔录, complaint letter, contract, '
      + 'etc.) into readable Markdown text (v5.6.0). DSH stores every chat attachment '
      + 'as a read-only file and shows its path in the attachment handle text '
      + '([File "..." saved at "..."] or <attachment>...</attachment>) - pass that '
      + 'path verbatim. Transcript-first workflow: read the transcript FIRST, extract '
      + 'its claims (people / times / methods / amounts) as an investigation outline, '
      + 'then verify each claim against the evidence packages via bcp_query - the '
      + 'transcript is a self-interested narrative, treat it as leads, not as proof. '
      + 'This tool reads the session file only; it never touches case databases.',
    parameters: {
      path: {
        type: 'string',
        required: true,
        description: 'Verbatim read-only path of the uploaded file, copied from the '
          + 'attachment handle text in the conversation. Supports .docx / .pdf / '
          + '.pptx / .xlsx (text layer only; scanned PDFs without text fail).',
      },
    },
    output: { schema: READ_DOCUMENT_OUTPUT_SCHEMA, render: renderValue },
    async execute(args, exec): Promise<ReadDocumentResult | BcpError> {
      if (exec.signal.aborted) return { code: 'cancelled', message: 'bcp_read_document was cancelled.' }
      if (typeof args?.path !== 'string' || !args.path.trim()) {
        return { code: 'invalid_request', message: 'path is required: copy the verbatim path from the attachment handle text.' }
      }
      try {
        return await ctx.bcp.readDocument({ path: args.path })
      } catch (error: unknown) {
        return toolError(error)
      }
    },
  }))

  registerTool(ctx, () => defineTool({
    name: 'bcp_entity_link',
    description: ENTITY_LINK_DESCRIPTION,
    parameters: {
      value: {
        type: 'string',
        required: true,
        description: 'The identifier to trace: phone number, IMEI, account id or wxid.',
      },
      across_tasks: {
        type: 'boolean',
        description: 'Also search OTHER prepared packages (串并案); omission stays in this one.',
      },
    },
    output: { schema: ENTITY_LINK_OUTPUT_SCHEMA, render: renderValue },
    async execute(args, exec): Promise<EntityLinkResult | BcpError> {
      const taskId = await resolveTaskId(ctx, exec.agent)
      if (typeof taskId !== 'string') return taskId
      if (exec.signal.aborted) return { code: 'cancelled', message: 'bcp_entity_link was cancelled.' }
      try {
        return await ctx.bcp.entityLink(taskId, args.value, args.across_tasks === true)
      } catch (error: unknown) {
        return toolError(error)
      }
    },
  }))

  registerTool(ctx, () => defineTool({
    name: 'bcp_event_window',
    description: EVENT_WINDOW_DESCRIPTION,
    parameters: {
      time: {
        type: 'string',
        required: true,
        description: 'Anchor moment, YYYY-MM-DD HH:MM - the time of the key message/transfer/ping.',
      },
      pre_minutes: { type: 'number', description: 'Minutes before the anchor (5-240); omission means 30.' },
      post_minutes: { type: 'number', description: 'Minutes after the anchor (5-240); omission means 60.' },
      keywords: {
        type: 'array',
        items: { type: 'string' },
        description: 'Terms flagged on rows that mention them (person, account, place).',
      },
    },
    output: { schema: EVENT_WINDOW_OUTPUT_SCHEMA, render: renderValue },
    async execute(args, exec): Promise<EventWindowResult | BcpError> {
      const taskId = await resolveTaskId(ctx, exec.agent)
      if (typeof taskId !== 'string') return taskId
      if (exec.signal.aborted) return { code: 'cancelled', message: 'bcp_event_window was cancelled.' }
      try {
        return await ctx.bcp.eventWindow(taskId, {
          time: args.time,
          ...(args.pre_minutes === undefined ? {} : { pre_minutes: args.pre_minutes }),
          ...(args.post_minutes === undefined ? {} : { post_minutes: args.post_minutes }),
          ...(args.keywords === undefined ? {} : { keywords: coerceStringArray(args.keywords) ?? args.keywords }),
        })
      } catch (error: unknown) {
        return toolError(error)
      }
    },
  }))

  registerTool(ctx, () => defineTool({
    name: 'bcp_network_mining',
    description: NETWORK_MINING_DESCRIPTION,
    parameters: {},
    output: { schema: NETWORK_MINING_OUTPUT_SCHEMA, render: renderValue },
    async execute(_args, exec): Promise<NetworkMiningResult | BcpError> {
      const taskId = await resolveTaskId(ctx, exec.agent)
      if (typeof taskId !== 'string') return taskId
      if (exec.signal.aborted) return { code: 'cancelled', message: 'bcp_network_mining was cancelled.' }
      try {
        return await ctx.bcp.networkMining(taskId)
      } catch (error: unknown) {
        return toolError(error)
      }
    },
  }))

  registerTool(ctx, () => defineTool({
    name: 'bcp_group_senders',
    description: 'Aggregate GROUP-CHAT senders (020600): who talks the most in a group, '
      + 'how many messages one person sent in one group, and the wxid + nickname mapping '
      + 'for clue citations. Every group message only carries a display nickname; this '
      + 'tool is how you answer 「某人某群里共说了什么量级」 and cite the stable '
      + 'sender_account (wxid) instead of guessing from nicknames. Deleted messages are '
      + 'excluded. Filter by group (group_account), by sender (sender_keyword matches '
      + 'account OR nickname), by time (since/until); senders return count desc. '
      + 'Drill into one sender\'s messages afterwards with bcp_query on the group module.',
    parameters: {
      module_code: {
        type: 'string',
        required: true,
        description: 'Group-chat module code, always 020600 (other modules are refused).',
      },
      group_account: {
        type: 'string',
        description: 'One group id (B040017) to aggregate; omission covers every group in the module.',
      },
      sender_keyword: {
        type: 'string',
        description: 'Only senders whose wxid or nickname contains this text (LIKE).',
      },
      since: { type: 'string', description: 'Inclusive lower time bound, YYYY-MM-DD or full timestamp.' },
      until: { type: 'string', description: 'Inclusive upper time bound; a bare date means the whole day.' },
      limit: { type: 'number', description: 'Max senders returned (default 50, max 200).' },
    },
    output: { schema: GROUP_SENDERS_OUTPUT_SCHEMA, render: renderValue },
    async execute(args, exec): Promise<GroupSendersResult | BcpError> {
      const taskId = await resolveTaskId(ctx, exec.agent)
      if (typeof taskId !== 'string') return taskId
      if (exec.signal.aborted) return { code: 'cancelled', message: 'bcp_group_senders was cancelled.' }
      try {
        return await ctx.bcp.groupSenders(taskId, {
          moduleCode: String(args.module_code),
          ...(args.group_account === undefined ? {} : { groupAccount: String(args.group_account) }),
          ...(args.sender_keyword === undefined ? {} : { senderKeyword: String(args.sender_keyword) }),
          ...(args.since === undefined ? {} : { since: String(args.since) }),
          ...(args.until === undefined ? {} : { until: String(args.until) }),
          ...(args.limit === undefined ? {} : { limit: Number(args.limit) }),
        })
      } catch (error: unknown) {
        return toolError(error)
      }
    },
  }))

  registerTool(ctx, () => defineTool({
    name: 'bcp_query',
    description: QUERY_DESCRIPTION,
    parameters: {
      module_code: {
        type: 'string',
        description: '6-digit module code, e.g. 020500. Required when where or columns are used.',
      },
      keyword: {
        type: 'string',
        description: 'Substring over the record\'s concatenated text, matched case-insensitively.',
      },
      since: {
        type: 'string',
        description: 'Inclusive lower time bound, YYYY-MM-DD or YYYY-MM-DD HH:MM:SS.',
      },
      until: {
        type: 'string',
        description: 'Inclusive upper time bound; a bare date means the whole day.',
      },
      where: {
        type: 'array',
        description: 'Typed conditions ANDed together; needs module_code so column names resolve.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            column: {
              type: 'string',
              required: true,
              description: 'Column code, Chinese label or English name.',
            },
            op: {
              type: 'string',
              enum: EVIDENCE_QUERY_OPS,
              description: 'Comparison; omission means eq.',
            },
            value: {
              type: 'json',
              description: 'Right-hand side; pass an array when op is in.',
            },
          },
        },
      },
      columns: {
        type: 'array',
        description: 'Columns to return (max 16). Omission returns the module\'s columns.',
        items: { type: 'string' },
      },
      order: {
        type: 'string',
        enum: ['time_desc', 'time_asc'],
        description: 'Row order by record time; omission is newest first.',
      },
      limit: { type: 'number', description: 'Rows to return, 1-200; omission means 20.' },
      offset: { type: 'number', description: 'Rows to skip, for paging a large result.' },
      task_ids: {
        type: 'array',
        items: { type: 'string' },
        description: 'Narrow this call to some of the packages selected for this session (串并案); omission reads all of them.',
      },
    },
    output: { schema: QUERY_OUTPUT_SCHEMA, render: renderValue },
    async execute(args, exec): Promise<EvidenceQueryResult | BcpError> {
      const scope = await resolveScope(ctx, exec.agent)
      if (!Array.isArray(scope)) return scope
      const narrowed = narrowScope(scope, coerceStringArray(args.task_ids) ?? args.task_ids)
      if (!Array.isArray(narrowed)) return narrowed
      if (exec.signal.aborted) return { code: 'cancelled', message: 'bcp_query was cancelled.' }
      try {
        return await ctx.bcp.scopedQueryRecords(narrowed, {
          ...(args.module_code === undefined ? {} : { module_code: args.module_code }),
          ...(args.keyword === undefined ? {} : { keyword: args.keyword }),
          ...(args.since === undefined ? {} : { since: args.since }),
          ...(args.until === undefined ? {} : { until: args.until }),
          ...(args.where === undefined
            ? {}
            : { where: (coerceJsonArray(args.where) ?? args.where) as EvidenceQueryCondition[] }),
          ...(args.columns === undefined ? {} : { columns: coerceStringArray(args.columns) ?? args.columns }),
          ...(args.order === undefined
            ? {}
            : { order: args.order }),
          ...(args.limit === undefined ? {} : { limit: args.limit }),
          ...(args.offset === undefined ? {} : { offset: args.offset }),
        }, exec.signal)
      } catch (error: unknown) {
        return toolError(error)
      }
    },
  }))

  registerTool(ctx, () => defineTool({
    name: 'bcp_stats',
    description: STATS_DESCRIPTION,
    parameters: {
      group_by: {
        type: 'string',
        enum: EVIDENCE_GROUP_BYS,
        description: 'Dimension to aggregate; omission means module.',
      },
      module_code: {
        type: 'string',
        description: 'Restrict to one 6-digit module, e.g. 020500.',
      },
      keyword: {
        type: 'string',
        description: 'Restrict to records containing this substring.',
      },
      since: { type: 'string', description: 'Inclusive lower time bound.' },
      until: { type: 'string', description: 'Inclusive upper time bound.' },
      column: {
        type: 'string',
        description: 'Column to count distinct values of; required by group_by=column.',
      },
      keywords: {
        type: 'array',
        description: 'Keyword set counted one by one; required by group_by=keyword.',
        items: { type: 'string' },
      },
      where: {
        type: 'array',
        description: 'Same typed conditions as bcp_query, applied before bucketing.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            column: { type: 'string', required: true, description: 'Column code, label or English name.' },
            op: { type: 'string', enum: EVIDENCE_QUERY_OPS, description: 'Comparison; omission means eq.' },
            value: { type: 'json', description: 'Right-hand side; pass an array when op is in.' },
          },
        },
      },
      top: { type: 'number', description: 'Bucket cap for column/keyword groupings, 1-100.' },
      with_columns: {
        type: 'boolean',
        description: 'Attach each module\'s column labels when grouping by module.',
      },
      task_ids: {
        type: 'array',
        items: { type: 'string' },
        description: 'Narrow this call to some of the packages selected for this session (串并案); omission reads all of them.',
      },
    },
    output: { schema: STATS_OUTPUT_SCHEMA, render: renderValue },
    async execute(args, exec): Promise<EvidenceStatsResult | BcpError> {
      const scope = await resolveScope(ctx, exec.agent)
      if (!Array.isArray(scope)) return scope
      const narrowed = narrowScope(scope, coerceStringArray(args.task_ids) ?? args.task_ids)
      if (!Array.isArray(narrowed)) return narrowed
      if (exec.signal.aborted) return { code: 'cancelled', message: 'bcp_stats was cancelled.' }
      try {
        return await ctx.bcp.scopedRecordStats(narrowed, {
          ...(args.group_by === undefined
            ? {}
            : { group_by: args.group_by }),
          ...(args.module_code === undefined ? {} : { module_code: args.module_code }),
          ...(args.keyword === undefined ? {} : { keyword: args.keyword }),
          ...(args.since === undefined ? {} : { since: args.since }),
          ...(args.until === undefined ? {} : { until: args.until }),
          ...(args.column === undefined ? {} : { column: args.column }),
          ...(args.keywords === undefined ? {} : { keywords: coerceStringArray(args.keywords) ?? args.keywords }),
          ...(args.where === undefined
            ? {}
            : { where: (coerceJsonArray(args.where) ?? args.where) as EvidenceQueryCondition[] }),
          ...(args.top === undefined ? {} : { top: args.top }),
          ...(args.with_columns === undefined ? {} : { with_columns: args.with_columns }),
        }, exec.signal)
      } catch (error: unknown) {
        return toolError(error)
      }
    },
  }))

  registerTool(ctx, () => defineTool({
    name: 'bcp_media_look',
    description: MEDIA_LOOK_DESCRIPTION,
    parameters: {
      path: {
        type: 'string',
        description: 'The in-package media path seen in a message body (res/... or Att\\...). Preferred; wins over record_id.',
      },
      record_id: {
        type: 'string',
        description: 'Library record id (as returned by bcp_query or cited by a clue) whose attached media to look at.',
      },
    },
    output: {
      schema: {
        oneOf: [{
          type: 'object',
          additionalProperties: false,
          properties: {
            rel: { type: 'string' },
            kind: { type: 'string', description: 'image | video | voice.' },
            status: { type: 'string', description: 'ok | empty | unsupported | error.' },
            cached: { type: 'boolean', description: 'True when answered from the stored offline description.' },
            text: { type: 'string' },
            detail: { type: 'string' },
            note: { type: 'string', description: 'Remaining fresh-look budget and citation guidance.' },
          },
        }, ERROR_SCHEMA],
      },
      render: renderValue,
    },
    async execute(args, exec): Promise<Record<string, unknown> | BcpError> {
      const taskId = await resolveTaskId(ctx, exec.agent)
      if (typeof taskId !== 'string') return taskId
      const sid = exec.agent?.session.id ?? ''
      const hasInput = (args.path !== undefined && args.path !== '')
        || (args.record_id !== undefined && args.record_id !== '')
      if (!hasInput) {
        return { code: 'invalid_request', message: 'path 与 record_id 至少给一个。' }
      }
      if ((lookBudget.get(sid) ?? 0) >= LOOK_BUDGET) {
        return {
          code: 'invalid_request',
          message: `本会话的 ${LOOK_BUDGET} 次现场识别额度已用完。已识别媒体可直接引用既有文字；`
            + '确有必要更多回看时，告知用户在数据中心跑批量识别后再继续。',
        }
      }
      if (exec.signal.aborted) return { code: 'cancelled', message: 'bcp_media_look was cancelled.' }
      try {
        const out = await ctx.bcp.mediaLook(taskId, args.record_id ?? '', args.path ?? '')
        if (!out.cached) lookBudget.set(sid, (lookBudget.get(sid) ?? 0) + 1)
        const left = LOOK_BUDGET - (lookBudget.get(sid) ?? 0)
        const note = out.cached
          ? '来自离线识别缓存（未消耗现场额度）。'
          : `现场识别完成，本会话剩余额度 ${left} 次。`
        return {
          rel: out.rel, kind: out.kind, status: out.status, cached: out.cached,
          text: out.text, detail: out.detail ?? '', note,
        }
      } catch (error: unknown) {
        return toolError(error)
      }
    },
  }))

  registerTool(ctx, () => defineTool({
    name: 'bcp_run_code',
    description: RUN_CODE_DESCRIPTION,
    parameters: {
      code: {
        type: 'string',
        required: true,
        description: 'Python source. Must assign the final answer to the variable `result`; '
          + 'use rows(sql, params) for queries and print() sparingly (output is capped). '
          + 'At most 20000 characters; only whitelisted imports pass.',
      },
    },
    output: { schema: RUN_CODE_OUTPUT_SCHEMA, render: renderValue },
    async execute(args, exec): Promise<RunCodeResult | BcpError> {
      const scope = await resolveScope(ctx, exec.agent)
      if (!Array.isArray(scope)) return scope
      const sid = exec.agent?.session.id ?? ''
      if ((runCodeBudget.get(sid) ?? 0) >= RUN_CODE_BUDGET) {
        return {
          code: 'invalid_request',
          message: `本会话的 ${RUN_CODE_BUDGET} 次自写代码执行额度已用完。请把问题拆回 `
            + 'bcp_query / bcp_stats / bcp_pivot / bcp_corroborate 表达，或告知用户重启会话继续。',
        }
      }
      const code = args.code
      if (typeof code !== 'string' || code.trim().length === 0) {
        return { code: 'invalid_request', message: 'code 必须是非空 Python 源码，并把结论赋给 result 变量。' }
      }
      if (code.length > 20_000) {
        return { code: 'invalid_request', message: 'code 超过 20000 字符上限，请拆分成多次执行。' }
      }
      if (exec.signal.aborted) return { code: 'cancelled', message: 'bcp_run_code was cancelled.' }
      try {
        const out = await ctx.bcp.scopedRunCode(scope, code, exec.signal)
        runCodeBudget.set(sid, (runCodeBudget.get(sid) ?? 0) + 1)
        const left = RUN_CODE_BUDGET - (runCodeBudget.get(sid) ?? 0)
        const note = `本会话剩余自写代码额度 ${left} 次。结论落库仍走 bcp_save_clue（引用 SELECT 到的 record_id）。`
        return { ...out, stdout: `${out.stdout}\n${note}`.trim() }
      } catch (error: unknown) {
        return toolError(error, RUN_CODE_ERROR_HINT)
      }
    },
  }))
}

/**
 * Register the BCP tools once the `bcp` service is available in this scope.
 * A registration failure names the offending tool instead of failing the
 * whole set silently — one bad schema must not blind the analyst of the
 * remaining tools.
 * @param ctx - context owning the `tools` registry.
 */
export function apply(ctx: Context): void {
  // Startup probe: console.error reaches server.log via the start.cmd shell
  // redirection, unlike cordis logger.warn (no console exporter on this
  // profile). Three lines mark apply entry, tool registration start and
  // completion, so a silent partial mount is diagnosable from server.log.
  console.error('[bcp-forensics-tool] apply entered: registering inject watchers')
  ctx.inject(['bcp'], (bcpCtx) => {
    console.error('[bcp-forensics-tool] bcp service resolved: registering tools now')
    registerBcpTools(bcpCtx)
    console.error('[bcp-forensics-tool] tools registered: done')
  })
  // Persistent expert guidance: bound per session and rendered into the system
  // prompt on every assembly. Switching an expert only updates the session
  // binding (POST /bcp/api/experts/bind) — this section never sends a message,
  // so the transcript, history and confirmed clues survive a switch untouched.
  ctx.inject(['systemPrompt', 'bcp'], (scope) => {
    scope.effect(() => scope.systemPrompt.section({
      name: 'bcp:expert-guidance',
      // After the deployment persona prefix (0), before plan policy (500): the
      // specialist is part of the analysis identity/stance for this session.
      order: 100,
      text: (context) => {
        const sessionId = context.agent?.session?.id
        if (sessionId === undefined) return ''
        return scope.bcp.expertGuidanceForSession(sessionId)
      },
    }), 'bcp.expertGuidance')
  })
}
