/**
 * Shared vocabulary for the BCP electronic-evidence platform: the analysis-job
 * lifecycle the Host service owns, the evidence-center read model the browser
 * pages consume, and the JSON-lines wire protocol spoken to the embedded Python
 * engine. These types are the contract between the Host service, the
 * model-facing tools, and the engine bridge; keep them free of runtime code.
 * @module @deepseek-ai/dsh-bcp-data-service/types
 */

/** One evidence record's stable pointer back into a parsed module. */
export interface RecordRef {
  /** GAB module code, e.g. `WEIXIN` or `QQ`. */
  module_code: string
  /** Record identity unique within its module. */
  record_id: string
  /** Short human-readable excerpt that anchors the referenced record. */
  excerpt: string
}

/**
 * Clue type label. The engine and investigators use free-form Chinese labels
 * (涉毒、涉赌、涉黄、电诈黑灰产…) rather than a closed enum, so this is a string
 * and the values below are only the conventions the UI recognizes.
 */
export type ClueType = string

/** Evidence strength asserted when a caller files a new clue. */
export type ClueConfidence = 'strong' | 'cross' | 'pending'

/** Human review state of one clue in the clue library. */
export type ClueStatus = 'draft' | 'confirmed' | 'rejected'

/** One evidence package submitted for parsing into an evidence task. */
export interface PrepareRequest {
  /** Absolute path of the uploaded BCP file or archive on the Host. */
  sourcePath: string
  /** Original upload name, used as the archive label and report title. */
  archiveName: string
  /** Optional parser overrides for non-GAB layouts. */
  formatOpts?: Record<string, unknown>
  /**
   * Host-only: the case this package is filed under once parsing succeeds.
   * Stripped before the request reaches the engine, which knows no cases.
   */
  caseId?: string
  /**
   * Host-only: owning account id recorded for ownership checks once parsing
   * succeeds. Stripped like `caseId`; the engine knows no accounts.
   */
  ownerId?: string
}

/** Result of parsing an evidence package into a task db. */
export interface PrepareResult {
  /** Task id the analysis and the evidence center then address. */
  task_id: string
  archive_name: string
  file_count: number
  total_rows: number
  /** Parsed module tree, ready for the evidence-center navigation. */
  modules: ModuleSummary[]
  /**
   * Document extraction status at the moment prepare returned. Almost always
   * `queued`/`running`: extraction runs in the background so it can never run
   * the import into its deadline. A package with no documents reports `none`.
   */
  documents?: DocumentExtractState
}

/** Stable error shape shared by every BCP service and tool surface. */
export interface BcpError {
  code: BcpErrorCode
  message: string
}

/** Codes a caller can act on. */
export type BcpErrorCode =
  | 'task_not_found'
  | 'case_not_found'
  | 'record_not_found'
  /** 检材引用了媒体但包内没有落地文件：内容未随检材提供，不等于不存在。 */
  | 'media_unavailable'
  | 'clue_not_found'
  /** 线索已废弃（retireClue 后引用它）：内容在库但不再参与研判。 */
  | 'clue_retired'
  | 'job_not_found'
  | 'forbidden'
  | 'engine_unavailable'
  | 'engine_protocol_error'
  | 'analysis_busy'
  | 'empty_task'
  | 'invalid_request'
  /** 文档通道（bcp_read_document）：路径为空/非法。 */
  | 'invalid_path'
  | 'file_not_found'
  | 'unsupported_type'
  | 'too_large'
  | 'converter_unavailable'
  | 'convert_failed'
  | 'timeout'
  | 'chain_duplicate'
  | 'cancelled'
  /** 磁盘剩余空间装不下这个包（P0-8 导入前预检）。可操作：先删检材/清缓存。 */
  | 'disk_insufficient'
  | 'internal_error'

/**
 * P0-8 工作区占用的快照（`GET /bcp/api/stats`）。
 *
 * 存在的理由不是「做个统计面板」：导入前预检只回答「这次能不能装下」，而
 * 用户被拒之后必须能回答「那是谁占的、删哪个能腾出来」。没有这张表，孤儿库
 * 和媒体缓存都是隐形的——实测一次超时导入留下 335 MB 的库，任务列表里根本
 * 看不到它，用户连删都无从下手。
 */
export interface DiskSnapshot {
  /** 任务库所在目录（task_*.db 都在这里）。 */
  workDir: string
  /** 解压缓存与媒体文件所在目录。 */
  uploadDir: string
  /** 该卷对当前身份可写的字节数；查不到时为 null（预检会跳过）。 */
  freeBytes: number | null
  /** 该卷总容量；查不到时为 null。 */
  totalBytes: number | null
  /** 全部检材库（含 -wal/-shm）合计。 */
  dbBytes: number
  /** 全部解压缓存/媒体合计。 */
  cacheBytes: number
  /** 逐检材明细，按占用从大到小。 */
  tasks: {
    taskId: string
    archiveName: string
    dbBytes: number
    cacheBytes: number
    /** 磁盘上还有这个库文件。false = 只剩 uploads 下的空解压目录，
     * 任务库本身已经删掉（这类残留占 0 字节，删目录即可）。 */
    hasDb: boolean
    /** 任务列表里查不到这个 id：库里没有 kv_meta 登记，即孤儿或半成品。 */
    orphan: boolean
  }[]
  /** 预检口径，供页面解释「为什么这个包导入不了」。 */
  importBudget: {
    /** 落库体积约为源包的倍数。 */
    diskFactor: number
    /** 导入后必须留出的余量（字节）。 */
    reserveBytes: number
  }
  /** 统计完成的时刻（epoch ms）。 */
  scannedAt: number
}

/** One parsed module with its record count, for the evidence-center tree. */
export interface ModuleSummary {
  module_code: string
  /** Localized module label resolved from the GAB dictionary. */
  label: string
  /** Module family: chat, basic, ecommerce, browser, other. */
  family: string
  /**
   * Catalog domain (P0 tree): comm/location/payment/media/web/device/other,
   * or `app` when the module belongs to an application section. Optional so
   * older bridges (which only populate `family`) keep type-checking.
   */
  domain?: string
  /** Catalog app section: chat/social/posts; empty for plain domains. */
  type?: string
  record_count: number
  /** Deleted records inside this module, when the store tracks them. */
  deleted_count?: number
  /** Chat conversations indexed for this module; 0 for non-chat modules. */
  conversation_count?: number
}

/** One page of parsed records from a single module. */
export interface RecordPage {
  module_code: string
  /** Records in display order. */
  records: RecordView[]
  /** Column descriptors, so the page can render labels instead of raw field keys. */
  columns?: RecordColumn[]
  /** Opaque cursor for the next page; absent at the end. */
  next_cursor?: string | null
  /** Zero-based offset of this page, present when paged by page number. */
  offset?: number
  /** Total rows in the module, present when paged by page number. */
  total?: number
}

/** One column of a parsed module, resolved from the GAB dictionary. */
export interface RecordColumn {
  /** Field key inside {@link RecordView.fields}. */
  key: string
  /** Localized label the table header shows. */
  label: string
  /** Declared storage type, e.g. `varchar`. */
  dtype: string
  /** Identifier column (phone/MAC/account) usable for entity pivoting. */
  is_id: boolean
  /** Enumerated column whose values are localized on read. */
  is_enum: boolean
  /** Timestamp column localized on read. */
  is_timestamp: boolean
}

/** One flattened evidence record as the evidence center renders it. */
export interface RecordView {
  record_id: string
  /** Field name to display value, already normalized for rendering. */
  fields: Record<string, string>
}

/** One record resolved by id, with its module's columns for a complete detail view. */
export interface RecordDetail {
  module_code: string
  record: RecordView
  columns: RecordColumn[]
}

/** A keyword search over one task's parsed evidence. */
export interface SearchRequest {
  taskId: string
  query: string
  /** Optional module-code restriction. */
  module_code?: string
  limit?: number
}

/** One keyword-search hit. */
export interface SearchHit {
  ref: RecordRef
  /** Matched field name within the record. */
  field: string
  /** Snippet around the match. */
  snippet: string
}

/** Result of one keyword search. */
export interface SearchResult {
  total: number
  hits: SearchHit[]
}

/** Comparison an evidence query may apply to one column. */
export type EvidenceQueryOp =
  | 'eq' | 'ne' | 'contains' | 'in' | 'gt' | 'gte' | 'lt' | 'lte' | 'empty' | 'notempty'

/**
 * One typed filter. `column` accepts the column code (I050008), its Chinese
 * label (昵称) or its English name; the engine resolves it against the module
 * schema, so a misspelled column is refused instead of silently matching zero.
 */
export interface EvidenceQueryCondition {
  column: string
  op?: EvidenceQueryOp
  value?: string | number | Array<string | number>
}

/**
 * One structured read over a task's records. This is not SQL: the engine
 * compiles the spec against the task schema, so the caller cannot reach a table
 * or column the evidence center does not already expose.
 */
export interface EvidenceQuerySpec {
  /** 6-digit module code; required when `where` or `columns` are used. */
  module_code?: string
  /** Substring over the concatenated record text, matched case-insensitively. */
  keyword?: string
  /** Inclusive lower bound, `YYYY-MM-DD` or `YYYY-MM-DD HH:MM:SS`. */
  since?: string
  /** Inclusive upper bound; a bare date means the whole day. */
  until?: string
  where?: EvidenceQueryCondition[]
  /** Columns to return; omission returns the module's columns (capped). */
  columns?: string[]
  order?: 'time_desc' | 'time_asc'
  limit?: number
  offset?: number
}

/** One record returned by an evidence query, ready to cite as a record id. */
export interface EvidenceQueryRow {
  record_id: string
  module_code: string
  module_label: string
  time: string
  /** Column label -> value, already truncated to the engine's excerpt width. */
  values: Record<string, string>
}

/** One page of an evidence query. */
export interface EvidenceQueryResult {
  task_id: string
  /** Every package the read covered, primary first; one entry for a single-package read. */
  task_ids?: string[]
  /** Per-package contribution, so a merged page still says which 检材 matched what. */
  tasks?: EvidenceTaskSlice[]
  /** Rows matching the filter, independent of paging. */
  total: number
  returned: number
  offset: number
  columns: Array<{ key: string; chn: string }>
  rows: EvidenceQueryRow[]
  /** True when more rows match than this page returned. */
  truncated: boolean
}

/** Media kinds the identification queue produces text for. */
export type MediaKind = 'voice' | 'image' | 'video' | 'file'

/** One identified media body that matched a keyword. */
export interface MediaTextMatch {
  /** Normalized in-package reference key (the `media_texts` primary key). */
  rel_key: string
  /** Which kind of media this body came from (derived from the extension). */
  kind: MediaKind
  /** Recognized text: voice transcript, picture description, or video digest. */
  text: string
  /** Keyword occurrences inside the body; bigger = more on-topic. */
  score: number
  /** Detected language (`zh`/`en`/…) when the engine reported one. */
  lang?: string
  /** Audio/video duration in seconds, when known. */
  duration?: number
  /** Package this match came from (only on merged multi-package reads). */
  task_id?: string
}

/** Result of a media-body search (E: 语音转写/图片描述可检索). */
export interface MediaSearchResult {
  /** The keyword that was searched. */
  query: string
  /** Matches before the limit; `matches` may be shorter. */
  total: number
  matches: MediaTextMatch[]
  /**
   * False when this package has no `media_texts` table at all — i.e. nothing was
   * ever identified here, which is different from "identified but no hit".
   */
  available: boolean
  /** Packages covered by a merged read. */
  task_ids?: string[]
}

/** One evidence package inside a merged, multi-package read. */
export interface EvidenceTaskSlice {
  task_id: string
  /** Archive name the package was prepared from; empty when the meta file lacks one. */
  archive_name: string
  /** Rows in this package that matched the filter. */
  total: number
  /** Live rows in this package; present on aggregates. */
  scanned?: number
}

/** How an evidence aggregate groups the task. */
export type EvidenceGroupBy = 'module' | 'hour' | 'day' | 'column' | 'keyword'

/** One aggregate read: orientation (modules/columns) or a distribution. */
export interface EvidenceStatsSpec {
  group_by?: EvidenceGroupBy
  module_code?: string
  keyword?: string
  since?: string
  until?: string
  where?: EvidenceQueryCondition[]
  /** Required by `group_by: 'column'`. */
  column?: string
  /** Used by `group_by: 'keyword'`; each keyword is counted separately. */
  keywords?: string[]
  /** Bucket cap for column/keyword groupings. */
  top?: number
  /** Attach each module's column labels when grouping by module. */
  with_columns?: boolean
}

/** One aggregate bucket. */
export interface EvidenceStatsBucket {
  key: string
  label: string
  count: number
  /** Column labels, present on module buckets when `with_columns` was set. */
  columns?: string[]
}

/** One task aggregate, plus the module catalog when grouping by module. */
export interface EvidenceStatsResult {
  task_id: string
  /** Every package the aggregate covered, primary first. */
  task_ids?: string[]
  /** Per-package contribution of a merged aggregate. */
  tasks?: EvidenceTaskSlice[]
  group_by: EvidenceGroupBy
  /** Rows matching the filter. */
  total: number
  /** Live rows in the task, the denominator of `coverage`. */
  scanned: number
  /** `total / scanned`, 0..1. */
  coverage: number
  buckets: EvidenceStatsBucket[]
  modules?: Array<{ module_code: string; label: string; rows: number }>
  /** Implausible timestamps among live rows; present only when grouping by module. */
  time_quality?: { empty: number; too_old: number; future: number }
}

/**
 * The evidence scope one analysis Session works over.
 *
 * A case is analyzed by several packages at once (串并案), so the scope is an
 * ordered set rather than a single task: the first entry is primary — the one
 * that receives work which cannot be split (a deep sweep job, an event chain).
 */
export interface SessionScope {
  sessionId: string
  /** Case the packages are filed under, when the session's scope names one. */
  caseId?: string
  /** Case display name, for the panel's context header. */
  caseName?: string
  /** Selected packages, primary first. */
  task_ids: string[]
  /** Every package in scope, resolved for the picker. */
  tasks: ScopeTask[]
}

/** One selectable package in the analysis-scope picker. */
export interface ScopeTask {
  task_id: string
  archive_name: string
  record_count: number
  module_count: number
  /** 检材持有人（来自包内登记），空 = 未登记。 */
  holder?: string
  /** True when the task lives under the scope's case and can be co-analyzed. */
  selected: boolean
}

/** One chat platform (App) with its message volume, from the engine's materialized conversations. */
export interface ChatPlatform {
  app_code: string
  app_name: string
  /** **进了会话树**的消息条数；不等于该应用的全部聊天行，见 chat_total。 */
  total_messages: number
  /** Distinct local accounts (B040002) that used this App. */
  account_count: number
  /** Conversations (friend chats + groups) under this App. */
  conversation_count?: number
  /** 该应用的聊天行总数（020500+020600），= total_messages + unattributed_messages。 */
  chat_total?: number
  /** 挂不到任何会话的条数：采集端没记对方账号/群ID，会话视图看不到它们。 */
  unattributed_messages?: number
}

/** 进不了会话树的一个应用（或应用码为空的行）的未归属统计。 */
export interface ChatUnattributedApp {
  /** 应用码；应用码本身为空的行记在 '' 下（app_name=未识别应用）。 */
  app_code: string
  app_name: string
  /** 该应用的聊天行总数。 */
  chat_total: number
  /** 应用码非空但对方账号/群ID 为空。 */
  no_peer: number
  /** 应用码为空。 */
  no_app: number
  /** 本机账号为空（这些行仍进树，挂在未命名账号下；仅作参考）。 */
  no_owner: number
  /** no_peer 里昵称为「系统消息」或正文为 <sysmsg/<revokemsg 的条数。 */
  system_msgs: number
  /** no_peer 里已删除的条数。 */
  deleted_msgs: number
  first_time: string
  last_time: string
  /** 一条未归属消息的正文预览。 */
  sample: string
  /** 按模块码分槽（同一应用可能有 020500 与 030400 两个私聊类模块）。 */
  by_module: Record<string, {
    module_code: string
    kind: 'private' | 'group'
    no_peer: number
    no_app: number
    system_msgs: number
    deleted_msgs: number
  }>
}

/** 一份检材的聊天覆盖：进会话树的条数 vs 挂不到会话的条数。 */
export interface ChatUnattributed {
  chat_total: number
  in_tree: number
  unattributed: number
  /** 只列确有未归属行的应用；全部进树时为空数组。 */
  apps: ChatUnattributedApp[]
}

/** One local account (B040002) inside a chat App. */
export interface ChatAccount {
  owner_account: string
  /** Nickname from the account profile (020100), empty when the package has none. */
  owner_name: string
  msg_count: number
  img_count: number
  voice_count: number
  video_count: number
  private_count: number
  group_count: number
  first_time: string
  last_time: string
}

/** One chat conversation: a private peer (020500) or a group (020600). */
/** One chat tree in a single read: the Apps, each App's accounts and conversations. */
export interface ChatIndex {
  platforms: ChatPlatform[]
  /** App code → its local accounts. */
  accounts: Record<string, ChatAccount[]>
  /** App code → its conversations (friend chats and groups), most recent first. */
  conversations: Record<string, ChatConversation[]>
  /** 挂不到任何会话的聊天行统计；老引擎不返回时为 undefined/null。 */
  unattributed?: ChatUnattributed | null
}

export interface ChatConversation {
  type: 'private' | 'group'
  /** Local account this conversation belongs to (B040002). */
  owner_account?: string
  module_code: string
  /** Module label from the chat registry (私聊/群聊/私信); empty for unknown modules. */
  module_title?: string
  /** Private: peer account. Group: group id. */
  peer_account: string
  peer_nickname: string
  group_name: string
  msg_count: number
  img_count: number
  voice_count: number
  video_count: number
  deleted_count: number
  first_time: string
  last_body: string
  last_time: string
  /** Display title: group name for a group, nickname (or account) for a private peer. */
  label: string
  /** Non-empty when `label` is not a captured nickname/group name:
   *  `profile` = taken from the account/group profile table, `account` = honest
   *  account placeholder because nothing was recorded. */
  label_fallback?: '' | 'profile' | 'account'
  clue_count: number
  risk_level: string
  risk_types: string[]
  clue_snippets: string[]
}

/** One chat message in timeline order. */
export interface ChatMessage {
  /** Record id; also the jump target back into the record table. */
  id: string
  module_code: string
  /** Local display time. */
  time: string
  /** Numeric occurrence timestamp, 0 when unknown. */
  ts: number
  sender: string
  sender_account: string
  body: string
  /** Media type code: `01` text, `02` image, `03` voice, `04` video, `99` other. */
  media?: string
  /** `notice` = system notice (H040002=99: recall/red packet/join/pat…), spoken by
   *  neither side; `sender` is empty and the UI must not render it as the peer's words. */
  direction: 'sent' | 'received' | 'notice'
  deleted: boolean
  peer_account: string
  peer_nickname: string
}

/** One page of a conversation's messages. */
export interface ChatTimeline {
  total: number
  owner_account: string
  offset: number
  /** Record id to scroll to and highlight (time-jump anchor). */
  anchor_id: string
  messages: ChatMessage[]
  /** [文件]/[转账类] 按需计数；仅请求带 media_counts=1 时返回。 */
  media_counts?: { file: number; transfer: number }
}

/**
 * Where one record sits inside the chat read model: the coordinates the data
 * browser needs to reopen the conversation it belongs to. `chat` is false for
 * records outside 020500/020600, which the record drawer keeps handling.
 */
export interface ChatLocate {
  chat: boolean
  /** Why the locate did not resolve a conversation. */
  reason?: 'record_id_required' | 'record_not_found' | 'not_chat' | 'incomplete_chat_fields'
  module_code?: string
  app_code?: string
  app_name?: string
  owner_account?: string
  owner_name?: string
  /** Private: peer account. Group: group id. */
  peer_account?: string
  kind?: 'private' | 'group'
  label?: string
  /** See ChatConversation.label_fallback. */
  label_fallback?: '' | 'profile' | 'account'
  /** Local display time of the message. */
  time?: string
  /** Message count of the conversation, 0 when unknown. */
  msg_count?: number
}

/** One request for a page of a conversation's messages. */
export interface ChatTimelineRequest {
  /** Parsed evidence task the conversation belongs to. */
  taskId: string
  /** Chat App code, e.g. `WEIXIN`. */
  app_code: string
  /** Conversation module: `020500` private or `020600` group. */
  module_code: string
  /** Private: peer account. Group: group id. */
  peer_account: string
  /** Local account (B040002); empty falls back to every account that matches the peer. */
  owner_account?: string
  /** Page size; the engine caps it. */
  limit?: number
  /** Message offset in time order. */
  offset?: number
  /** Record id to center the page on, honoured before `offset`. */
  jump_id?: string
  /** Occurrence timestamp of the jump target, when the id is not enough. */
  jump_ts?: number
  /**
   * 媒体 Tab 类型过滤（P1 聊天三栏）：`image`|`voice`|`video`|`file`|`transfer`。
   * 非空时仅返回该类型消息，`total` 同步变为过滤后条数。
   */
  media?: string
  /**
   * 附带 [文件]/[转账类] 按需计数（一次扫描两个 COUNT）。
   * 图片/语音/视频计数走 chat_conversations 物化列，前端不重复请求。
   */
  media_counts?: boolean
}

/**
 * Background document extraction (Word/PDF/PPT/Excel → 文档笔录) progress.
 *
 * It runs off the import path, so a package is visible before its documents
 * are: `pending` is the honest answer to "why is there no 文档笔录 module yet",
 * and `interrupted` means the previous bridge died mid-extraction (restartable
 * via the `docExtract` op).
 */
export interface DocumentExtractState {
  state: 'none' | 'queued' | 'running' | 'done' | 'failed' | 'aborted' | 'interrupted' | 'off'
  /** True while the bridge still owns work for this package. */
  pending: boolean
  /** Documents converted so far. */
  files: number
  /** 文档笔录 records written so far. */
  records: number
}

/** One prepared evidence task, as the evidence center's task selector lists it. */
export interface TaskSummary {
  task_id: string
  archive_name: string
  total_rows: number
  file_count: number
  module_count: number
  /** Bytes of the package the task was parsed from; 0 when unknown. */
  size_bytes?: number
  /** Absolute path of the imported package; absent for tasks imported elsewhere. */
  source_path?: string
  /** RFC 3339 instant ingestion finished; the task db's mtime for older imports. */
  parsed_at?: string
  /** Wall-clock milliseconds the import took; 0 when unknown. */
  duration_ms?: number
  /** Background document extraction state; absent for packages imported by an
   * older bridge that ran it inline. */
  documents?: DocumentExtractState
  /** 检材持有人（GAB 010100 / B010001），来自证据本身；空 = 包内未登记。 */
  holder?: string
}

// ── cases ────────────────────────────────────────────────────────────────────

/** Lifecycle state of one investigation case. */
export type CaseStatus = 'open' | 'closed' | 'archived'

/**
 * One investigation case: the container every evidence task is filed under.
 * The engine knows nothing about cases — a case is Host-owned metadata that
 * points at engine task ids, so deleting a case never deletes parsed data.
 */
export interface CaseRecord {
  /** Stable Host id, generated on create and never reused. */
  case_id: string
  /** Case name, e.g. `8·15 电信网络诈骗案`. */
  name: string
  /** Case number shown to investigators, e.g. `DZWZ-2026-0815`. */
  case_no: string
  /** Free-form case category, e.g. 电信网络诈骗. */
  case_type: string
  /** Investigator in charge. */
  investigator: string
  /** Where this case's working files live on the Host. */
  save_path: string
  /** Optional narrative shown on the case detail page. */
  description: string
  status: CaseStatus
  /** RFC 3339 instant of creation. */
  created_at: string
  /** RFC 3339 instant of the last write. */
  updated_at: string
  /** Evidence task ids filed under this case, in upload order. */
  task_ids: string[]
  /**
   * Owning account id (multi-user). Absent on legacy cases and on rows the
   * engine knew before the account system existed — those read as "unclaimed"
   * and only admins see them until assigned.
   */
  owner_id?: string
}

/** Fields a caller may supply when opening a case; the rest are derived. */
export interface CaseCreateRequest {
  name: string
  case_no?: string
  case_type?: string
  investigator?: string
  save_path?: string
  description?: string
  /** Owning account id; service fills the caller in when absent. */
  owner_id?: string
}

/** Fields a caller may change on an existing case. */
export interface CaseUpdateRequest {
  name?: string
  case_no?: string
  case_type?: string
  investigator?: string
  save_path?: string
  description?: string
  status?: CaseStatus
}

/** One case plus the evidence tasks that resolve under it, for the case list. */
export interface CaseSummary {
  case: CaseRecord
  /** Resolved task summaries; ids the engine no longer knows are dropped. */
  tasks: TaskSummary[]
  /** Sum of `total_rows` across {@link tasks}. */
  total_rows: number
  /** Sum of `module_count` across {@link tasks}. */
  module_count: number
}

// ── clue library, event chains, report export ────────────────────────────────

/** One persisted clue. Fields after `created_at` come from the engine's extra JSON. */
export interface ClueRecord {
  id: number
  /** Analysis direction that produced the clue, or 模型研判 for a filed one. */
  direction: string
  type: string
  /** The evidence text, verbatim from the record. */
  evidence: string
  /** Data source label, e.g. the module label. */
  source: string
  /** Evidence record ids; every id reopens the original record. */
  record_ids: string[]
  /** Localized credibility label, e.g. 高可信. */
  evidence_grade: string
  /** Machine reliability: anchored / strong / cross / none. */
  evidence_reliability: string
  status: ClueStatus
  seq: number
  created_at: string
  /** Optional time anchor the analyzer extracted. */
  time?: string
  level?: string
  anchor?: string
  grade?: string
  /** Why the clue is believed. */
  reasoning?: string
  advice?: string
  /** Source labels that corroborate this clue. */
  corroborated_by?: string[]
  evidence_flags?: unknown
  /** Package the clue is stored under, when the read spanned several. */
  task_id?: string
  /**
   * Analysis session that produced this clue. Absent for clues filed by the
   * engine's own sweep or by hand, which is exactly how a review tells this
   * run's conclusions apart from the material already in the library.
   */
  session_id?: string
  /** 线索要素（线索价值重构）：三底线必填 + 四加分，narrative 为串句。 */
  who?: string
  what?: string
  violation?: string
  when?: string
  where?: string
  with_whom?: string
  how?: string
  narrative?: string
  /** 嫌疑指向分级：direct / suspicious / background / process。 */
  suspicion?: string
  /** 五维分级（闸门2，storage 入库口计算）：A / B / C / D。 */
  quality_grade?: string
  quality_score?: number
  quality_note?: string
  /** 质量标记（闸门1）：data_quality / exclusion / correction / cross_check / registry / short_background / near_dup。 */
  quality_flags?: string[]
  /** 事件聚类键（归一主体+类型+日桶）。 */
  cluster_key?: string
  /** 判重命中：本条与该 id 的既有线索近重复（仍已入库）。 */
  dup_of?: number
  /** 缺失要素（入库口推导）：who/what/violation/when/where 的子集。 */
  missing_elements?: string[]
  /** 事实/推断（入库口推导）：FACT=有原文锚点；INFERENCE=无锚推断（待核查观察）。 */
  claim_type?: string
  /**
   * 引擎 `_clue_from_row` 把 extra JSON 的任意键 `d.update()` 进线索 dict
   * （判重标记 near_dup、锚点 anchor、修订历史 revision_history 等，且随
   * 业务演进新增）——索引签名声明这一事实，让工具层 open-object 校验
   * （`additionalProperties: true` → `& Record<string, JsonValue>`）能接住
   * 真实返回。`any` 而非 JsonValue：线索 extra 里出现过非法 JSON 值的兜底
   * 路径（`json.loads` 异常吞掉后整段丢弃），这里只保证 TS 结构兼容。
   */
  [extraKey: string]: any
}

/** Query over one task's clue library. */
export interface ClueQuery {
  taskId: string
  type?: string
  grade?: string
  status?: ClueStatus
  q?: string
  /** Only clues citing this record id. */
  record_id?: string
  /** Only clues produced by this analysis session; omission returns every clue. */
  session_id?: string
  /** Five-dimension quality floor (extra.quality_grade): 'A' | 'AB' (A+B) | 'B'. */
  min_grade?: string
  /** Only clues in this event cluster (subject+type+day bucket). */
  cluster_key?: string
  limit?: number
  offset?: number
}

/** One already-analyzed subject cluster on the prior-work card. */
export interface PriorCluster {
  who: string
  type: string
  month: string
  grade: 'A' | 'B'
  clues: number
  clue_ids: number[]
  headline: string
}

/** One saved event chain, as summarized on the prior-work card. */
export interface PriorChain {
  id: string
  title: string
  from: string
  to: string
  clues: number
}

/** Situation card: what previous analysis already covered in this scope. */
/** 媒体识别进度与文件可用性：分母不同，绝不能混为一谈。 */
export interface PriorWorkMedia {
  // 工具层 schema 的 additionalProperties:true 会推断成 Record<string, JsonValue>，
  // 这里补索引签名让结构化字段与透传字段都能对上。
  [key: string]: any
  /** [已处理, 落地文件总数]，分母只数媒体文件。 */
  image: [number, number]
  video: [number, number]
  voice: [number, number]
  /** 分母是检材里的媒体引用（media_refs），回答「多少文件真的随包给了」。 */
  availability: {
    referenced: Record<string, number>
    materialized: Record<string, number>
    missing: Record<string, number>
    processed: Record<string, number>
    has_files: boolean
  }
}

export interface PriorWork {
  scope: string[]
  totals: { all: number; A: number; B: number; C: number; D: number; folded: number }
  clusters: PriorCluster[]
  chains: PriorChain[]
  modules: { total: number; covered: number; blank: string[] }
  /** 可选：桥接统计失败时不挡态势卡，因此不是必填。 */
  media?: PriorWorkMedia
  /** 聊天覆盖：会话视图能打开的条数 vs 挂不到会话的条数。宽 schema，统计失败时是 {}。 */
  chat?: PriorWorkChat
}

/** 态势卡里的聊天覆盖（bcp_prior_work.chat）。 */
export interface PriorWorkChat {
  [key: string]: any
  chat_rows?: number
  in_conversations?: number
  not_in_conversations?: number
  note?: string
  apps?: Array<{
    app: string
    app_code: string
    in_conversations: number
    conversations: number
    not_in_conversations: number
    not_in_conversations_detail?: {
      system_notices: number
      deleted: number
      first_time: string
      last_time: string
    }
  }>
}

/** One page of clues. */
export interface CluePage {
  total: number
  clues: ClueRecord[]
}

/** A new clue filed by the model or an investigator. */
export interface ClueDraft {
  type: string
  evidence: string
  confidence: ClueConfidence
  /** Evidence records the clue is anchored to; at least one is required. */
  record_ids: string[]
  source?: string
  /** Why the clue holds, shown next to the evidence. */
  rationale?: string
  status?: ClueStatus
  /** Origin of the clue, so the library can tell a session agent apart from a human filing. */
  direction?: string
  /**
   * Session the clue belongs to, recorded so a review can separate this run's
   * conclusions from the clues already in the library. Filled by the tool from
   * its own execution context; a caller cannot attribute a clue to another run.
   */
  session_id?: string
  /**
   * The expert that produced this clue (C6 溯源埋点), `{expertId, version}` —
   * filled by the tool from the session's expert binding, never by the model.
   * Effect evaluation (B2/C7) reads it to attribute filed clues to experts.
   */
  expert_binding?: { expertId: string; version?: number }
  /** 线索要素：三底线（who/what/violation，桥接校验缺一拒收）+ 四加分。 */
  who?: string
  what?: string
  violation?: string
  when?: string
  where?: string
  with_whom?: string
  how?: string
  /** 嫌疑指向分级：direct / suspicious / background。缺省 suspicious。 */
  suspicion?: string
  /**
   * PRECHECK MODE（建议1·预检合并）：true 时跑完全部入库校验但不写库，
   * 返回组合诊断（blocking_issues/warnings/type_normalized/...）。模型先预检
   * 补齐再真交，替代「交→拒→补→再交」的逐要素试错。桥端实现。
   */
  dry_run?: boolean
}

/** A filed clue plus the resolved record references. */
export interface SavedClue {
  clue: ClueRecord
  record_refs: RecordRef[]
  /** Distinct modules the cited records come from; two or more means 多证据印证. */
  corroborating_sources: string[]
  /**
   * One entry per package a multi-package filing wrote to. A clue whose cited
   * records span packages is filed once in each owner, so every copy stays
   * anchored to records that exist in its own task and can be reopened there.
   */
  filed?: Array<{ task_id: string; clue_id: number; record_refs: RecordRef[] }>
  /** 引用三道闸的软警告（如所引记录时间跨度>48h）；无警告时缺省。 */
  warnings?: string[]
}

/**
 * The dry_run=true precheck answer (建议1): every gate evaluated, nothing filed.
 * Separate interface because it shares no fields with a real filing.
 */
export interface CluePrecheck {
  dry_run: true
  ok: boolean
  /** Gates this submission would fail today; empty means it would pass. */
  blocking_issues: string[]
  /** Soft advisories (fuzzy when, >48h citation span). */
  warnings: string[]
  /** The type after server-side normalization. */
  type_normalized: string
  type_changed: boolean
  /** {raw, kind, value} for the when field. */
  when_normalized: { raw: string; kind: string; value: string }
  cluster_key?: string
  quality_flags?: string[]
  resolved_record_ids: string[]
  corroborating_sources: string[]
  /** Present when find_duplicate already knows this finding. */
  duplicate_preview?: string
  /** when/where when absent — soft elements worth looking up. */
  missing_soft_elements: string[]
  note: string
}

/** Kinds of node a crime-event chain is built from. */
/**
 * Kinds of node a crime-event chain is built from.
 * `object` is the 物 of 人地事物时 — money, goods, devices, accounts.
 */
export type ChainNodeKind = 'person' | 'place' | 'action' | 'time' | 'object'

/** One node of an event chain. */
export interface ChainNode {
  kind: ChainNodeKind
  label: string
  clue_ids: number[]
  record_ids: string[]
}

/** One directed relation between two chain nodes. */
export interface ChainLink {
  from: string
  to: string
  relation: string
  clue_ids: number[]
}

/** One crime-event chain: persons, places, actions and time over saved clues. */
export interface EventChain {
  chain_id: string
  title: string
  summary: string
  persons: string[]
  locations: string[]
  time_start: string
  time_end: string
  actions: string[]
  clue_ids: number[]
  nodes: ChainNode[]
  links: ChainLink[]
  corroborating_sources: string[]
  confidence: ClueConfidence | ''
  created_at: string
  updated_at: string
  /** Narrative stages (v2): absent on chains built before the stages column. */
  stages?: ChainStage[]
}

/**
 * One verbatim quote ref inside a stage: 摘录原话 + 研判批注
 * （e.g. 「09-12 10:31 陈劲生（追踪被贩卖女性运送位置）」）.
 * The bridge guarantees quote is a substring of a linked clue's evidence.
 */
export interface ChainStageRef {
  quote: string
  note?: string
}

/** Input form of a stage ref; the bridge sanitizes missing/invalid quote. */
export interface ChainStageRefInput {
  quote?: string
  note?: string
}

/** One narrative stage of a chain (起因/经过/结果 arc, free-form phase label).
 * Fields stay optional to mirror the tool-schema inference under
 * exactOptionalPropertyTypes; the bridge sanitizes missing title/clue_ids. */
export interface ChainStageInput {
  phase?: string
  title?: string
  detail?: string
  clue_ids?: number[]
  refs?: ChainStageRefInput[]
}

/** A sanitized stage as stored: the bridge guarantees title and clue_ids. */
export interface ChainStage {
  phase?: string
  title: string
  detail?: string
  clue_ids: number[]
  refs?: ChainStageRef[]
}

/** Request to assemble one event chain over already-saved clues. */
export interface BuildChainRequest {
  taskId: string
  clue_ids: number[]
  title?: string
  summary?: string
  persons?: string[]
  locations?: string[]
  actions?: string[]
  stages?: ChainStageInput[]
  time_range?: { start?: string; end?: string }
}

/** A built chain plus the clues and records it rests on. */
export interface BuildChainResult {
  chain: EventChain
  clues: ClueRecord[]
  record_refs: RecordRef[]
}

/** One page of event chains. */
export interface ChainPage {
  total: number
  chains: EventChain[]
}

/** Request to render a review-ready report. */
export interface ExportReportRequest {
  taskId: string
  /** `html` is the delivery format (self-contained, print-ready); markdown/json stay for tooling. */
  format?: 'markdown' | 'json' | 'html'
  /**
   * Full report body in Markdown, authored for the user's actual request.
   *
   * When non-empty the exported file contains exactly this content (no fixed
   * sections, no automatic clue-library dump): markdown is written as-is,
   * `format: 'html'` wraps it in a self-contained styled page, `json` stores
   * `{ title, content }`. The legacy template mode below only applies when
   * this field is omitted.
   */
  content?: string
  /** Document title for custom content (prepended as H1 when content has none). */
  title?: string
  /** Restrict the (legacy template) report to these clues; omission exports the whole library. */
  clue_ids?: number[]
  chain_ids?: string[]
  /**
   * Overall conclusion written into the template report's 「分析结论」 section.
   * Only used in legacy template mode (when {@link content} is omitted).
   */
  conclusion?: string
  /** Investigative next steps rendered under 侦查建议 (legacy template mode). */
  recommendations?: string[]
}

/** A rendered report on disk, reachable through the evidence-center download route. */
export interface ExportReportResult {
  report_id: string
  format: 'markdown' | 'json' | 'html'
  size_bytes: number
  path: string
  clue_count: number
  chain_count: number
  download_url: string
  /** `custom` when the file carries model-authored content; omitted for template mode. */
  mode?: 'custom' | 'template'
  /** Document title for custom exports. */
  title?: string
}

/** Location of a rendered report, resolved for the download route. */
export interface ReportFile {
  path: string
  size_bytes: number
  format: 'markdown' | 'json' | 'html'
}

// ── reference knowledge base ────────────────────────────────────────────────

/** Corpus a knowledge hit is drawn from. */
export type KbScope = 'all' | 'slang' | 'law' | 'case' | 'platform'

/** One reference-knowledge query: slang, law, case experience or platform notes. */
export interface KbSearchRequest {
  /** Keyword or phrase to look up. */
  query: string
  /** Restrict to one corpus; omission means every corpus. */
  scope?: KbScope
  /** Maximum hits; the engine caps it. */
  limit?: number
}

/** One reference-knowledge hit. */
export interface KbHit {
  id: string
  scope: string
  title: string
  /** Bounded excerpt of the matched passage. */
  snippet: string
  /** File or dictionary the hit came from. */
  source: string
  score: number
}

/** One page of reference-knowledge hits. */
export interface KbPage {
  total: number
  hits: KbHit[]
}

/** Cross-module corroboration request: one event hint swept across data families. */
export interface CorroborateRequest {
  /** Task to sweep; single-package op (the tool fans out per package). */
  taskId: string
  /** 1-6 search terms: person, account, amount, place or phrase. */
  keywords: string[]
  /** Optional time window (local time strings the engine normalises). */
  since?: string
  until?: string
  /** Max sample rows kept per family; 1-10, default 5. */
  limit?: number
}

/** Per-family outcome; silence on a present family is exclusionary evidence. */
/**
 * Type alias (not interface) so the shape carries an implicit string index
 * signature: the forensics-tool output schema models `families` as an open
 * object (`Record<string, JsonValue>`), and only aliases — never interfaces —
 * are assignable to that record.
 */
export type CorroborateFamily = {
  present: boolean
  hits: number
  samples: { record_id: string; module_code: string; time: string; excerpt: string }[]
  matched_keywords: string[]
}

export interface CorroborateResult {
  keywords: string[]
  since?: string
  until?: string
  families: Record<string, CorroborateFamily>
  hit_families: string[]
  silent_families: string[]
  note: string
}

/** Filters over the deterministic money-transfer extraction. */
export interface MoneyFlowFilter {
  /** Inclusive lower bound, `YYYY-MM-DD` or `YYYY-MM-DD HH:MM:SS`. */
  time_start?: string
  /** Inclusive upper bound; omission means now. */
  time_end?: string
  /** Keep transfers of at least this amount. */
  min_amount?: number
  /** Substring matched against sender and receiver. */
  counterparty?: string
  /** Substring matched against the transfer status. */
  status?: string
}

/** One transfer row, exactly as the engine parsed it (amount stays a string). */
export interface MoneyFlowRow {
  time: string
  amount: string
  sender: string
  receiver: string
  status: string
  /** Record id a clue can cite. */
  rid: string
}

export interface MoneyFlowResult {
  /** The device owner's account, when the chat module names one. */
  owner: string
  /** Rows the engine extracted before filtering (dedup by transfer id). */
  total_extracted: number
  /** Rows that passed the caller's filter. */
  total_matched: number
  /** Sum of matched transfers out of / into the owner account (full filtered set,
   *  NOT just the 120 rows returned). */
  total_in: number
  total_out: number
  /** Top counterparties by summed amount (owner side only). */
  top_counterparties: { name: string; amount: number }[]
  rows: MoneyFlowRow[]
  truncated: boolean
  /** Engine notes about modules whose text is encoded (needs manual调证). */
  notes: string
}

/** One evidence-backed detail line inside an anomaly alert (deterministic
 *  template output — same data always yields the same sentences). */
export interface AnomalyHit {
  /** Human-readable one-line description with amounts/peers filled in. */
  text: string
  /** Record id the line's numbers can be traced back to (empty when the
   *  line aggregates several records). */
  rid: string
}

/** One triggered anomaly model (rule-based scan, score is rule strength
 *  0-100 for ranking — NOT a probability; human analysts decide). */
export interface AnomalyAlert {
  /** Model key: fast_flow | fan_in_out | group_redpack | round_zero |
   *  night_active | big_tx | emergency_call. */
  model: string
  /** Chinese label shown in the UI badge. */
  label: string
  /** One-sentence headline (template-filled). */
  title: string
  /** 2-3 sentence plain-language narrative (template-filled). */
  narrative: string
  /** Rule strength 0-100, ordering only. */
  score: number
  /** Evidence lines (capped per model). */
  hits: AnomalyHit[]
  /** Flat record-id list for save_clue / graph jump. */
  rids: string[]
}

/** Result of the seven-model deterministic anomaly scan (six money models plus
 *  the emergency-call corroboration, which reports even at zero hits). */
export interface AnomalyScanResult {
  owner: string
  /** Owner-side totals over the scanned window (same口径 as the rows). */
  total_in: number
  total_out: number
  /** Triggered alerts, sorted by score desc. Empty = no anomaly triggered. */
  alerts: AnomalyAlert[]
  /** One-sentence banner summary (readability rule #1: say it plainly). */
  summary: string
  /** Engine notes carried over from the extraction (encoded modules etc). */
  notes: string
}

/** One mined high-frequency unusual term (not in preset lists). */
export interface MinedTerm {
  term: string
  /** Total occurrences across the corpus. */
  count: number
  /** Distinct records containing it (deduped). */
  docs: number
  /** Module codes where it appears (up to 6). */
  modules: string[]
  /** First record id containing it — query this for context. */
  sample_record_id: string
}

/** High-frequency unusual-term mining result (pure stats, no LLM). */
export interface TermMineResult {
  terms: MinedTerm[]
  /** Module codes actually scanned. */
  scanned_modules: string[]
  /** Distinct n-grams counted (size of the candidate space). */
  total_grams: number
  /** Guidance for the model on what to do with the terms. */
  notes: string
}

/** ===== v5.6.0 M3: numeric drill-down (pivot / anomaly / time series) ===== */

/** Spec of a pivot: group one module by a dimension, aggregate, optional split. */
export interface PivotSpec {
  module_code: string
  /** Column (code/chn/eng) to group by. */
  group_by?: string
  /** Optional second dimension for top slices per group. */
  column_by?: string
  agg?: 'count' | 'sum' | 'avg' | 'min' | 'max'
  /** Numeric column for sum/avg/min/max. */
  value?: string
  order?: 'asc' | 'desc'
  /** Max groups returned (default 20, max 200). */
  top?: number
  /** Same record filters as bcp_query. */
  keyword?: string
  since?: string
  until?: string
}

/** Spec of a deterministic outlier detection over one numeric column. */
export interface AnomalyDetectSpec {
  module_code: string
  /** Numeric column (code/chn/eng) to scan. */
  value: string
  method?: 'iqr' | 'zscore' | 'mean_shift'
  /** Cut-off multiplier for zscore/mean_shift. */
  z?: number
  /** Max outlier rows returned (default 20, max 100). */
  top?: number
  keyword?: string
  since?: string
  until?: string
}

/** Spec of a time-bucketed trend over the filtered scope. */
export interface TimeSeriesSpec {
  granularity?: 'hour' | 'day' | 'week' | 'month'
  agg?: 'count' | 'sum' | 'avg'
  /** Numeric column for sum/avg. */
  value?: string
  /** Module to drill; omission spans the whole task. */
  module_code?: string
  /** Max buckets returned (default 400, min 7). */
  top?: number
  keyword?: string
  since?: string
  until?: string
}

/** One grouped aggregate row of a pivot (with optional second-dimension split). */
export interface PivotGroup {
  /** Display value of the group-by column. */
  key: string
  /** Record count in this group. */
  count: number
  /** Aggregate value; count agg always has it, numeric aggs omit it when no numeric data. */
  value?: number
  /** Rows that carried a numeric value (sum/avg only). */
  numeric_rows?: number
  /** Rows skipped for being non-numeric (sum only). */
  skipped_non_numeric?: number
  /** Top slices of the second dimension (column_by), count desc. */
  split?: { key: string; count: number }[]
}

/** Pivot result: one module grouped by a dimension, optionally split by a second. */
export interface PivotResult {
  task_id: string
  module_code: string
  /** Chinese label of the group-by column. */
  group_by: string
  /** Chinese label of the second dimension; omitted when not used. */
  column_by?: string
  agg: 'count' | 'sum' | 'avg' | 'min' | 'max'
  total_rows: number
  groups: PivotGroup[]
  /** True when groups were cut by the top limit. */
  truncated: boolean
}

/** One outlier row of an anomaly detection run. */
export interface AnomalyOutlier {
  record_id: string
  time: string
  value: number
  side: 'high' | 'low'
}

/** Statistical portrait of the numeric column under detection. */
export interface AnomalyPortrait {
  mean: number
  median: number
  q1: number
  q3: number
  stdev: number
  min: number
  max: number
}

/** Deterministic outlier detection result (no LLM; statistical cuts only). */
export interface AnomalyDetectResult {
  task_id: string
  module_code: string
  method: 'iqr' | 'zscore' | 'mean_shift'
  /** Chinese label of the numeric column. */
  column: string
  numeric_rows: number
  total_rows?: number
  portrait?: AnomalyPortrait
  threshold?: { low?: number; high?: number }
  outliers: AnomalyOutlier[]
  outlier_total?: number
  truncated?: boolean
  /** Present when detection was refused (too few rows, zero variance...). */
  note?: string
}

/** One time bucket of a series. */
export interface SeriesPoint {
  bucket: string
  count: number
  /** Aggregate value when agg is sum/avg; omitted for empty avg buckets and count agg. */
  value?: number
}

/** Time-bucketed trend result with a linear direction hint. */
export interface TimeSeriesResult {
  task_id: string
  /** Drilled module; omitted when the series spans the whole task. */
  module_code?: string
  granularity: 'hour' | 'day' | 'week' | 'month'
  agg: 'count' | 'sum' | 'avg'
  total_rows: number
  /** Rows excluded for having no usable occur_local. */
  no_time_rows: number
  points: SeriesPoint[]
  point_count: number
  truncated: boolean
  /** Linear-slope direction hint; omitted when the series is too flat/short to claim one. */
  trend?: { direction: 'up' | 'down'; slope_per_bucket: number; note: string }
  note: string
}

/** Request: convert one session-attached document (interrogation transcript etc.) to text. */
export interface ReadDocumentRequest {
  /** Verbatim read-only path from the attachment handle text in the session message. */
  path: string
}

/** Result: markitdown-converted Markdown of one session-attached document. */
export interface ReadDocumentResult {
  /** Display filename of the converted document. */
  file_name: string
  /** Exact stored byte length. */
  bytes: number
  /** Converted character count. */
  chars: number
  /** Converted line count. */
  lines: number
  /** Full converted Markdown text. */
  content: string
}

/** Spec: one merged cross-source timeline (event-restoration backbone tool). */
export interface TimelineSpec {
  /** Full-text term, same matching as bcp_query (normalized search_text). */
  keyword?: string
  /** Inclusive lower time bound (YYYY-MM-DD or with time). */
  since?: string
  /** Inclusive upper time bound. */
  until?: string
  /** Comma-separated six-digit codes (≤12, e.g. "020600,070500"); omission spans every module. */
  module_codes?: string
  /** Max events returned (default 200, max 500); earliest rows are kept. */
  limit?: number
}

/** Result: restricted code execution over one task db (v5.7 code interpreter). */
export interface RunCodeResult {
  task_id: string
  /** Wall-clock cost of the snippet, in milliseconds. */
  elapsed_ms: number
  /** Whatever the snippet printed (capped; truncation is flagged). */
  stdout: string
  /** JSON rendering of the snippet's `result` variable (capped). */
  result: string
  /** True when stdout or result hit the output cap. */
  truncated: boolean
}

/** One event row on the merged timeline. */
export interface TimelineEvent {
  /** Citable record id for clue evidence and reopening the original record. */
  record_id: string
  module_code: string
  /** Localized module label resolved from the GAB dictionary. */
  module_label: string
  /** occur_local (YYYY-MM-DD HH:MM:SS), ascending across the whole timeline. */
  time: string
  /** Head of the normalized search text (deterministic digest of the row). */
  summary?: string
  /** Chat direction plus priority columns (sender/counterpart/amount). */
  key_values?: Record<string, string>
}

/** Result: one ascending cross-source timeline with per-module counts. */
export interface TimelineResult {
  task_id: string
  /** Total matching rows before the limit cut. */
  total: number
  /** Events actually returned. */
  returned: number
  /** True when more matching rows exist beyond the limit cut. */
  truncated: boolean
  /** Per-module event counts; zero-count modules are silent (exclusionary evidence). */
  module_breakdown: Record<string, number>
  /** Ascending events — the model assembles the arc from these verbatim. */
  events: TimelineEvent[]
  /** Workflow note; lists silent sources when any. */
  note: string
}

/** One group-chat sender's volume, keyed by the citable account (wxid). */
export interface GroupSenderStat {
  /** Sender account (wxid) — the stable anchor a clue can cite. */
  sender_account: string
  /** Display name taken from any non-empty B060005 within the group. */
  sender_nickname: string
  /** Message count over the filtered window. */
  count: number
  /** Earliest message time (occur_local) in the group. */
  first_time: string
  /** Latest message time (occur_local) in the group. */
  last_time: string
}

/** Group-chat sender aggregation result (020600 only, deleted rows excluded). */
export interface GroupSendersResult {
  /** Echoed module code (always '020600'). */
  module_code: string
  /** Echoed group filter, '' when aggregating across all groups. */
  group_account: string
  /** Total non-deleted messages matching the filter. */
  total_messages: number
  /** Distinct group ids covered (1 when group_account was given). */
  groups: number
  /** Per-sender stats, count desc. */
  senders: GroupSenderStat[]
  /** True when more senders exist beyond the limit cut. */
  truncated: boolean
}

/** Cross-module entity link: one identifier across the evidence modules. */
export interface EntityLinkResult {
  value: string
  /** Normalised form the engine matched on. */
  norm: string
  total: number
  /** module_code → hits with sample record ids. */
  modules: Record<string, { col: string; count: number; record_ids: string[] }>
  /** Present with `across_tasks`: the same identifier in other packages. */
  across_tasks?: {
    task_count: number
    tasks: Record<string, { count: number; modules: string[] }>
  }
}

/** Cross-source event window request around one anchor time. */
export interface EventWindowRequest {
  /** Anchor, `YYYY-MM-DD HH:MM`. */
  time: string
  /** Minutes before the anchor (5-240, default 30). */
  pre_minutes?: number
  /** Minutes after the anchor (5-240, default 60). */
  post_minutes?: number
  /** Terms highlighted on the rows that mention them. */
  keywords?: string[]
}

/** One channel's rows inside the event window. */
export interface EventWindowChannel {
  channel: string
  count: number
  rows: { time: string; rid: string; text: string; keyword_hits: string[] }[]
}

export interface EventWindowResult {
  time: string
  window: string
  channels: EventWindowChannel[]
  total_rows: number
  channel_count: number
  /** Entities seen in ≥2 channels — the strongest corroboration. */
  cross_entities: { value: string; type: string; channels: string[]; count: number; display: string }[]
  /** True when only one data source has rows (no cross-source corroboration). */
  single_source: boolean
}

/** Gang mining + anomaly signals for one package (all local statistics). */
export interface NetworkMiningResult {
  task_id: string
  signals?: {
    deleted: { label: string; module_code: string; count: number }[]
    late_night: { label: string; late_count: number; total: number; ratio: number }[]
    day_burst: { date: string; count: number }[]
    top_contacts: { label: string; count: number }[]
  }
  /** Markdown: gang circles + late-night contacts, as the report section renders. */
  social_mining_markdown: string
}

/** One subject in the relationship graph, merged across packages by anchors. */
export interface GraphNode {
  key: string
  label: string
  type: string
  tasks: string[]
  clue_count: number
  anchors: string[]
  suspicion_top: string
  /** Relation facets this subject appears in (fund/crime/social/call/place/asset/other). */
  kinds: string[]
  /** Other wordings of the same subject merged into this node. */
  aliases: string[]
  /** Coarse role for card styling: owner / person / group / account. */
  role: string
  /** Edge count, so the canvas can size cards without recomputing. */
  degree: number
  /** A few clue references (task + id) behind this subject, for the drill-down. */
  clue_refs: { task: string; id: number }[]
  cross_task?: boolean
}

/** One relationship edge; cross-task edges merge the same pair in two packages. */
export interface GraphEdge {
  a: string
  b: string
  /** transfer = money moved, co-occur = contact/co-presence. */
  type: string
  weight: number
  clue_ids: number[]
  tasks: string[]
  /** Relation facets of the clues behind this edge. */
  kinds: string[]
  /** Highest suspicion among those clues. */
  suspicion: string
  /** One narrative sample, so the edge can be read without opening the library. */
  sample: string
  /** Same pair seen in more than one package. */
  cross_task?: boolean
}

/** Graph over one case's checked tasks: nodes, edges and same-name hints. */
export interface GraphResult {
  tasks: string[]
  nodes: GraphNode[]
  edges: GraphEdge[]
  same_name_hints: { label: string; tasks: string[] }[]
  merged_anchors: number
  /** Edge count per relation facet, for the filter chips. */
  kinds: { key: string; edges: number }[]
}

/** One clue pulled back by (task, id) — the graph's node drill-down. */
export interface GraphClue {
  task: string
  id: number
  direction: string
  type: string
  evidence: string
  source: string
  grade: string
  status: string
  narrative: string
  who: string
  what: string
  when: string
  where: string
  with_whom: string
  violation: string
  suspicion: string
}

// ── composed report (the 报告 panel) ────────────────────────────────────────

/** One clue behind a report subject or event; narrative may fall back to raw evidence. */
export interface ReportEvidence {
  task: string
  id: number
  narrative: string
  /** Raw evidence text, used when the clue was never structured into who/what. */
  evidence: string
  grade: string
  when: string
  suspicion: string
  what: string
  violation: string
  /** False when the clue only has raw evidence (early extraction format). */
  structured: boolean
}

/** One package as it appears in the report's evidence-inventory section. */
export interface ReportTask {
  task_id: string
  archive_name: string
  files: number
  records: number
  modules: number
  clues: number
  chains: number
  time_from: string
  time_to: string
}

/** One key subject, ordered by clue volume; carries a few supporting clues. */
export interface ReportSubject {
  key: string
  label: string
  aliases: string[]
  anchors: string[]
  role: string
  clue_count: number
  degree: number
  kinds: string[]
  suspicion_top: string
  tasks: string[]
  cross_task: boolean
  evidence: ReportEvidence[]
}

/** One event inside a day: a cluster of clues about one subject and one type. */
export interface ReportEventItem {
  subject: string
  type: string
  count: number
  suspicion: string
  grade: string
  structured: boolean
  narrative: string
  tasks: string[]
  refs: { task: string; id: number }[]
}

/** One day on the timeline, with its strongest events. */
export interface ReportDay {
  /** YYYY-MM-DD; empty string when no clue carried a usable date. */
  date: string
  clue_count: number
  event_count: number
  suspicion: string
  items: ReportEventItem[]
}

/** One saved evidence chain. */
export interface ReportChain {
  id: string
  title: string
  summary: string
  persons: string[]
  time_start: string
  time_end: string
  confidence: string
  clue_count: number
  /** 其中指向已不存在线索的条数（线索库重建后旧 id 悬空）。 */
  stale_clues?: number
  task: string
}

/** One data gap the report must surface before it can be signed off. */
export interface ReportGap {
  kind: string
  label: string
  count: number
  detail: string
}

/** A review-ready report assembled from the current clue library. */
export interface ReportResult {
  generated_at: string
  tasks: ReportTask[]
  overview: {
    records: number
    clues: number
    subjects: number
    relations: number
    events: number
    chains: number
    cross_task_subjects: number
    grades: { key: string; count: number }[]
    suspicion: { key: string; count: number }[]
    status: { key: string; count: number }[]
    types: { key: string; count: number }[]
    time_from: string
    time_to: string
  }
  subjects: ReportSubject[]
  events: ReportDay[]
  chains: ReportChain[]
  gaps: ReportGap[]
}

// ── media & chat read model ─────────────────────────────────────────────────

/** 浏览页「AI 摘要」的返回：六段模板文本 + 元信息。 */
export interface ChatSummary {
  empty?: boolean
  error?: string
  detail?: string
  summary?: string
  model?: string
  msg_total?: number
  elapsed_ms?: number
  created_at?: string
  cached?: boolean
  total?: number
  peer?: string
}

export interface MediaTranscribeState {
  available: boolean
  reason: string
  running: boolean
  phase: 'idle' | 'scanning' | 'done' | 'error'
  total: number
  done: number
  ok: number
  empty: number
  unsupported: number
  error: number
  percent: number
  detail: string
  elapsed_ms: number
  /** Voice files already on disk in this package. */
  voice_total: number
  /** Voice files that already have a transcript (or a settled failure). */
  voice_done: number
  voice_with_text: number
}

/**
 * Whether picture/video description is usable here, and how much of the corpus
 * already has one.
 *
 * A deployment without a vision model reports `available=false` with a reason
 * instead of letting the user press a button that can only fail.
 */
export interface MediaDescribeState {
  available: boolean
  reason: string
  /** Vision model id, empty when unavailable. */
  model: string
  image_total: number
  image_done: number
  video_total: number
  video_done: number
  /** Live progress of the background batch (idle when never started). */
  job?: MediaDescribeJob
}

/** Progress of the background image/video description batch. */
export interface MediaDescribeJob {
  available: boolean
  reason: string
  /** `image` | `video` — which queue this snapshot belongs to. */
  kind: string
  running: boolean
  /** Paused means the thread is alive but parked; `resume` continues in place. */
  paused: boolean
  /** `idle` | `scanning` | `done` | `paused` | `error`. */
  phase: string
  total: number
  done: number
  ok: number
  empty: number
  unsupported: number
  error: number
  percent: number
  pending: number
  detail: string
  elapsed_ms: number
  /** Concurrency actually used (vision calls in flight). */
  workers: number
}

/** Result of describing one picture or video frame set. */
export interface MediaDescribeResult {
  available: boolean
  reason: string
  /** Normalised media key the description was stored under. */
  rel: string
  /** `image` | `video` — decided by the file extension, not the message type. */
  kind?: string
  /** `ok` | `empty` | `unsupported` | `error`. */
  status: string
  text: string
  detail: string
  /** Vision layer of a video (empty for still pictures). */
  vision_text?: string
  /** Audio-track transcript of a video (empty for still pictures). */
  audio_text?: string
}

/** One on-demand media look (`bcp_media_look`): cache-first, vision as fallback. */
export interface MediaLookResult {
  /** Normalised media key the content lives under. */
  rel: string
  /** `image` | `video` | `voice`. */
  kind: string
  /** `ok` | `empty` | `unsupported` | `error`. */
  status: string
  /** True when answered from the stored description without a model call. */
  cached: boolean
  text: string
  /** Why a fresh vision call failed (empty on success / cache hits). */
  detail?: string
}

// ── engine wire protocol (newline-delimited JSON over the managed child) ─────

/** Operations the Host service sends to the engine bridge. */
export type BridgeRequest =
  | { id: number; op: 'ping' }
  | { id: number; op: 'prepareTask'; request: PrepareRequest; runTag?: string }
  /**
   * P0-5b: ask a running import to stop at its next file boundary. Sent
   * fire-and-forget after the host's own deadline expired — the engine keeps
   * ingesting otherwise, and the package would land (or half-land) after the
   * page already reported a timeout.
   *
   * `runTag` is the identity the host minted when it submitted the import;
   * `taskId` is a fallback for callers that already know the task. A cancel
   * that arrives too late answers `cancelled: false` and changes nothing.
   */
  | { id: number; op: 'prepareCancel'; runTag?: string; taskId?: string }
  | { id: number; op: 'priorWork'; taskId: string }
  | { id: number; op: 'modules'; taskId: string }
  | { id: number; op: 'search'; request: SearchRequest }
  | { id: number; op: 'browse'; taskId: string; module_code: string; cursor?: string; limit?: number; offset?: number; query?: string; orphan?: string }
  | { id: number; op: 'locate'; taskId: string; record_id: string }
  | { id: number; op: 'queryRecords'; taskId: string; spec: EvidenceQuerySpec }
  /**
   * E1: search recognized media bodies (voice transcripts / picture descriptions
   * / video digests) in one package. `queryRecords` cannot do this: a media
   * record only carries the in-package path in `col_values`.
   */
  | { id: number; op: 'mediaSearch'; taskId: string; query: string; kind?: string; limit?: number }
  | { id: number; op: 'recordStats'; taskId: string; spec: EvidenceStatsSpec }
  | { id: number; op: 'pivot'; taskId: string; spec: PivotSpec }
  | { id: number; op: 'anomalyDetect'; taskId: string; spec: AnomalyDetectSpec }
  | { id: number; op: 'timeSeries'; taskId: string; spec: TimeSeriesSpec }
  | { id: number; op: 'readDocument'; path: string }
  | { id: number; op: 'timeline'; taskId: string; spec: TimelineSpec }
  | { id: number; op: 'runCode'; taskId: string; code: string }
  | { id: number; op: 'listTasks' }
  | { id: number; op: 'chatPlatforms'; taskId: string }
  | { id: number; op: 'chatIndex'; taskId: string }
  | { id: number; op: 'chatAccounts'; taskId: string; app_code: string }
  | {
    id: number
    op: 'chatConversations'
    taskId: string
    app_code: string
    /** Local account filter; empty means every account of the App. */
    owner_account?: string
    /** `private` / `group` narrows the list to friend chats or group chats. */
    kind?: string
  }
  | {
    id: number
    op: 'chatTimeline'
    taskId: string
    app_code: string
    module_code: string
    peer_account: string
    limit?: number
    offset?: number
    jump_id?: string
    jump_ts?: number
    /** 媒体 Tab 类型过滤（P1）：image|voice|video|file|transfer。 */
    media?: string
    /** 附带 [文件]/[转账类] 按需计数。 */
    media_counts?: boolean
  }
  | { id: number; op: 'chatLocate'; taskId: string; record_id: string }
  | { id: number; op: 'mediaMaterialize'; taskId: string; rel: string }
  | {
    id: number
    op: 'mediaTranscribe'
    taskId: string
    action: 'start' | 'status' | 'cancel'
    limit?: number
  }
  | {
    id: number
    op: 'mediaDescribe'
    taskId: string
    path: string
    limit?: number
    /** `video` = batch video deep analysis (audio transcript + sampled frames). */
    kinds?: string
  }
  | { id: number; op: 'mediaDescribeState'; taskId: string }
  | { id: number; op: 'mediaCoverage'; taskId: string }
  | { id: number, op: 'chatSummary', taskId: string, appCode: string, moduleCode: string
    peer: string, owner: string, refresh: boolean }
  | {
    id: number
    op: 'mediaLook'
    taskId: string
    /** The library record id the model saw; resolved to its media when given. */
    recordId?: string
    /** The in-package media path as seen in a message body; wins over recordId. */
    path?: string
  }
  | {
    id: number
    op: 'visionEnv'
    /** Live vision-endpoint override from the admin model page. */
    env: Record<string, string>
  }
  | {
    id: number
    op: 'mediaDescribeCtl'
    taskId: string
    /** `start` begins a background batch; `pause`/`resume` stop and continue it
     *  in place; `cancel` drops the queued remainder; `status` only reads. */
    action: string
    kinds?: string
    limit?: number
  }
  | {
    id: number
    op: 'queryClues'
    taskId: string
    type?: string
    grade?: string
    status?: ClueStatus
    q?: string
    record_id?: string
    limit?: number
    offset?: number
  }
  | { id: number; op: 'saveClue'; taskId: string; request: ClueDraft }
  | {
    id: number
    op: 'updateClue'
    taskId: string
    request: { clue_id: number; changes: Record<string, string>; reason: string }
  }
  | {
    id: number
    op: 'retireClue'
    taskId: string
    request: { clue_id: number; reason: string; action?: 'retire' | 'restore'; superseded_by?: number }
  }
  | { id: number; op: 'updateClueStatus'; taskId: string; clue_id: number; status: ClueStatus }
  | {
    id: number
    op: 'buildChain'
    taskId: string
    request: Omit<BuildChainRequest, 'taskId'>
  }
  | { id: number; op: 'queryChains'; taskId: string; q?: string; limit?: number; offset?: number; full?: boolean }
  | {
    id: number
    op: 'exportReport'
    taskId: string
    request: Omit<ExportReportRequest, 'taskId'>
  }
  | {
    id: number
    op: 'reportPath'
    taskId: string
    reportId: string
    format: 'markdown' | 'json' | 'html'
  }
  | { id: number; op: 'kbSearch'; query: string; scope?: KbScope; limit?: number }
  | { id: number, op: 'corroborate', taskId: string, keywords: string[]
    since?: string, until?: string, limit?: number }
  | { id: number; op: 'moneyFlow'; taskId: string } & MoneyFlowFilter
  | {
    id: number
    op: 'termMine'
    taskId: string
    min_len?: number
    max_len?: number
    top?: number
    min_docs?: number
    module_code?: string
  }
  | { id: number; op: 'anomalyScan'; taskId: string; time_start?: string; time_end?: string }
  | {
    id: number
    op: 'groupSenders'
    taskId: string
    moduleCode: string
    groupAccount?: string
    senderKeyword?: string
    since?: string
    until?: string
    limit?: number
  }
  | { id: number; op: 'entityLink'; taskId: string; value: string; across_tasks?: boolean }
  | { id: number, op: 'eventWindow', taskId: string, time: string
    pre_minutes?: number, post_minutes?: number, keywords?: string[] }
  | { id: number; op: 'networkMining'; taskId: string }
  | { id: number; op: 'graph'; taskIds: string[] }
  | { id: number; op: 'cluesByIds'; refs: { task: string; id: number }[] }
  | { id: number; op: 'composeReport'; taskIds: string[]; min_grade?: '' | 'A' | 'AB' }
  | { id: number; op: 'recordSummaries'; taskId: string; record_ids: string[] }
  | { id: number; op: 'deleteTask'; taskId: string }

/**
 * One outbound operation without the correlation id the client assigns.
 * `Omit` does not distribute over a union, so it is applied per variant here.
 */
export type BridgeCall = BridgeRequest extends infer T
  ? T extends { id: number }
    ? Omit<T, 'id'>
    : never
  : never

/** A reply to exactly one {@link BridgeRequest}, correlated by `id`. */
export interface BridgeResponse {
  id: number
  ok: boolean
  result?: unknown
  error?: BcpError
}

/** Unsolicited progress the engine streams between replies. */
export interface BridgeEvent {
  event: 'progress'
  jobId: string
  phase: string
  percent: number
  latest_finding?: string
  report_id?: string
  clue_count?: number
}
