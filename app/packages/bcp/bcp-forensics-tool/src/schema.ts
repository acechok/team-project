/**
 * JSON-schema fragments shared by the model-facing BCP tools. Every output is
 * `oneOf([success, error])`, and every explicit object node states
 * `additionalProperties`; these fragments are the single source of that shape.
 * @module @deepseek-ai/dsh-bcp-forensics-tool/schema
 */

import type {
  BcpErrorCode, EvidenceQueryOp, EvidenceGroupBy,
} from '@deepseek-ai/dsh-bcp-data-service'

/** Every error code a BCP tool can return. */
export const ERROR_CODES = [
  'task_not_found',
  'case_not_found',
  'record_not_found',
  'media_unavailable',
  'clue_not_found',
  'clue_retired',
  'job_not_found',
  'forbidden',
  'engine_unavailable',
  'engine_protocol_error',
  'analysis_busy',
  'empty_task',
  'invalid_request',
  'invalid_path',
  'file_not_found',
  'unsupported_type',
  'too_large',
  'converter_unavailable',
  'convert_failed',
  'timeout',
  'chain_duplicate',
  'cancelled',
  'disk_insufficient',
  'internal_error',
] as const satisfies readonly BcpErrorCode[]

/** The stable two-field error envelope every tool may return. */
export const ERROR_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    code: { type: 'string', required: true, enum: ERROR_CODES },
    message: { type: 'string', required: true },
  },
} as const

/** Human review states a clue can hold. */
export const CLUE_STATUS = ['draft', 'confirmed', 'rejected'] as const

/** Evidence strength a caller asserts for a clue. */
export const CLUE_CONFIDENCE = ['strong', 'cross', 'pending'] as const

/** One evidence pointer back into a parsed record. */
const RECORD_REF_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    module_code: { type: 'string', required: true },
    record_id: { type: 'string', required: true },
    excerpt: { type: 'string', required: true },
  },
} as const

/** One persisted clue. */
const CLUE_SCHEMA = {
  type: 'object',
  // 引擎 `_clue_from_row` 把 extra JSON 的任意键 `d.update()` 进 clue dict
  // （判重标记 near_dup/dup_of、锚点 anchor、修订历史 revision_history、五要素
  // 快照等），无法穷举声明——封闭校验会把每次带 extra 附件的真实线索整条拒绝
  // （2026-12-15 会话里 bcp_save_clue 两次 SCHEMA_REJECT 的根因）。这里放开为
  // open object：核心键仍有类型约束，未知扩展键放行。
  additionalProperties: true,
  properties: {
    id: { type: 'number', required: true },
    direction: { type: 'string', required: true },
    type: { type: 'string', required: true },
    evidence: { type: 'string', required: true },
    source: { type: 'string', required: true },
    record_ids: { type: 'array', required: true, items: { type: 'string' } },
    evidence_grade: { type: 'string', required: true },
    evidence_reliability: { type: 'string', required: true },
    status: { type: 'string', required: true, enum: CLUE_STATUS },
    seq: { type: 'number', required: true },
    created_at: { type: 'string', required: true },
    time: { type: 'string' },
    reasoning: { type: 'string' },
    advice: { type: 'string' },
    corroborated_by: { type: 'array', items: { type: 'string' } },
    // 串并案：跨检材读出来的线索要知道自己存在哪份检材里，否则后续入库 /
    // 复核会绑错库。字段可选，单检材线索没有它。
    task_id: { type: 'string' },
    // 产出这条线索的分析会话；引擎批跑与人工录入的线索没有它。Agent 借它区分
    // 「自己这轮刚发现的」与「库里已有的、只能用来印证的」。
    session_id: { type: 'string' },
    // 线索要素（价值重构）：三底线（who/what/violation）+ 四加分（when/where/
    // with_whom/how）+ narrative 串句 + suspicion 嫌疑分级。全部可选——存量线索
    // 与引擎批跑产出没有它们，读取时不占位。
    // 写入侧（bcp_save_clue）另有约束：who 只写一个主体（括号内身份注记保留），
    // with_whom 在有第二方时必填——它是关系图谱边的唯一来源（bcp_bridge
    // _build_graph 只从 who/with_whom 取主体），空着则图上两人不相连。
    who: { type: 'string' },
    what: { type: 'string' },
    violation: { type: 'string' },
    when: { type: 'string' },
    where: { type: 'string' },
    with_whom: { type: 'string' },
    how: { type: 'string' },
    narrative: { type: 'string' },
    suspicion: { type: 'string' },
    // 五维分级（闸门2，入库时由 storage 计算）：A≥80 B≥60 C≥40，其余 D。
    // 引擎方向重写与人工录入的线索都有它，模型据此判断「这是重点结论」。
    quality_grade: { type: 'string' },
    quality_score: { type: 'number' },
    // 质量标记（闸门1）：data_quality/exclusion/correction/cross_check/
    // registry/short_background/near_dup。展示层折叠依据，模型读了能避开
    // 「把已排除的结论再说一遍」。
    quality_flags: { type: 'array', items: { type: 'string' } },
    // 事件聚类键（主体+类型+日桶）。同键线索是同一件事的散条。
    cluster_key: { type: 'string' },
    // 判重命中标记（本条与 id 指向的既有线索近重复，仍已入库）。
    dup_of: { type: 'number' },
    // 缺失要素（入库口推导）：本条还缺 who/what/violation/when/where 中的哪些。
    // Agent 深挖时按它定向补证（缺时间→查通话/定位），补齐后重交即升级。
    missing_elements: { type: 'array', items: { type: 'string' } },
    // 事实/推断（入库口推导）：FACT=有原文锚点可回溯；INFERENCE=纯模型推断
    // （引擎降级入库的待核查观察）。Agent 引用时优先 FACT，INFERENCE 只能
    // 作为线索不能当结论。
    claim_type: { type: 'string' },
  },
} as const

/**
 * One package's own contribution to a merged read.
 * Merged answers have to stay attributable: adding up several 检材 without
 * saying which number came from where would let a conclusion hide its source.
 */
const TASK_SLICE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    task_id: { type: 'string', required: true },
    archive_name: { type: 'string', required: true },
    total: { type: 'number', required: true },
    scanned: { type: 'number' },
  },
} as const

/** One page of clue-library results. */
export const CLUE_PAGE_OUTPUT_SCHEMA = {
  oneOf: [{
    type: 'object',
    additionalProperties: false,
    properties: {
      total: { type: 'number', required: true },
      clues: { type: 'array', required: true, items: CLUE_SCHEMA },
    },
  }, ERROR_SCHEMA],
} as const

/** A filed clue plus the evidence records it was resolved against. */
export const SAVED_CLUE_OUTPUT_SCHEMA = {
  oneOf: [
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        clue: { ...CLUE_SCHEMA, required: true },
        record_refs: { type: 'array', required: true, items: RECORD_REF_SCHEMA },
        corroborating_sources: { type: 'array', required: true, items: { type: 'string' } },
        // 跨检材线索按归属分别入库，每份副本只锚自己那几个 record；这里列出
        // 写到了哪些检材，便于复核时对得上。单检材入库没有这个字段。
        filed: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              task_id: { type: 'string', required: true },
              clue_id: { type: 'number', required: true },
              record_refs: { type: 'array', required: true, items: RECORD_REF_SCHEMA },
            },
          },
        },
        // 判重命中（insert_clue T1/T2）：没有新增行，clue 就是库里已有的那条。
        // note 提醒模型别再重交，引用这个 id 即可。
        duplicate: { type: 'string' },
        note: { type: 'string' },
        // 缺失要素回显（二期定向补证）：入库口推导。模型按 hard 缺失（who/what/
        // violation）查档补齐后重交；soft 缺失（when/where）尽力补、不编造。
        missing_elements: { type: 'array', items: { type: 'string' } },
        // 引用三道闸的软警告（跨度>48h 等）：线索已入库，但要模型确认没有
        // 把两个事件混进一条线索。无警告时该字段不出现。
        warnings: { type: 'array', items: { type: 'string' } },
      },
    },
    {
      // dry_run=true 的预检响应：不写库，返回组合校验诊断（建议1）。
      type: 'object',
      additionalProperties: false,
      properties: {
        dry_run: { type: 'boolean', required: true },
        ok: { type: 'boolean', required: true },
        blocking_issues: { type: 'array', required: true, items: { type: 'string' },
          description: 'Gates this clue would fail today (missing elements, non-verbatim quote, unknown record ids...). Fix all before filing.' },
        warnings: { type: 'array', items: { type: 'string' } },
        type_normalized: { type: 'string',
          description: 'What the type field normalizes to server-side.' },
        type_changed: { type: 'boolean' },
        // 证据里确无时间时桥恒返 null（键不省略）——必须声明可空，否则整条拒绝。
        when_normalized: { oneOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }],
          description: '{raw, kind, value}: kind is instant/date/range/unspecified/unparsed/absent; null when the evidence carries no time.' },
        cluster_key: { type: 'string' },
        quality_flags: { type: 'array', items: { type: 'string' } },
        resolved_record_ids: { type: 'array', items: { type: 'string' } },
        corroborating_sources: { type: 'array', items: { type: 'string' } },
        duplicate_preview: { type: 'string' },
        missing_soft_elements: { type: 'array', items: { type: 'string' } },
        note: { type: 'string', required: true },
      },
    },
    ERROR_SCHEMA,
  ],
} as const

/** One node of a crime-event chain. */
const CHAIN_NODE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    // 「物」是事件链还原人地事物时里的物：资金、物品、设备、账号等。
    kind: { type: 'string', required: true, enum: ['person', 'place', 'action', 'time', 'object'] },
    label: { type: 'string', required: true },
    clue_ids: { type: 'array', required: true, items: { type: 'number' } },
    record_ids: { type: 'array', required: true, items: { type: 'string' } },
    // 引擎给「没有任何线索提到这个人员/地点」的节点打这个标记，提示模型补查后重建。
    // 必须列在 schema 里：节点带了这个键而 schema 是 additionalProperties:false 时，
    // 整条 bcp_build_chain 输出校验失败——而链在失败前已落库，模型重试又建一条，
    // 实测 62 条链里 20 条含此类节点，正是「同一事件重复建链」的源头。
    pending_anchors: { type: 'boolean' },
  },
} as const

/** One directed relation between chain nodes. */
const CHAIN_LINK_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    from: { type: 'string', required: true },
    to: { type: 'string', required: true },
    relation: { type: 'string', required: true },
    clue_ids: { type: 'array', required: true, items: { type: 'number' } },
  },
} as const

/**
 * One narrative stage of a chain. The arc 起因→经过→结果 is the recommended
 * shape, not an enum: real events rarely have all three, and 经过 usually
 * splits into several ordered sub-stages. phase is therefore free-form
 * (预谋/踩点/实施/销赃/逃离 …) and stages the evidence does not support are
 * simply omitted — the goal is a fully dug flow, not a filled template.
 */
const CHAIN_STAGE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    phase: { type: 'string' },
    title: { type: 'string', required: true },
    detail: { type: 'string' },
    clue_ids: { type: 'array', required: true, items: { type: 'number' } },
    refs: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          quote: { type: 'string', required: true },
          note: { type: 'string' },
        },
      },
    },
  },
} as const

/** One assembled crime-event chain. */
const CHAIN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    chain_id: { type: 'string', required: true },
    title: { type: 'string', required: true },
    summary: { type: 'string', required: true },
    persons: { type: 'array', required: true, items: { type: 'string' } },
    locations: { type: 'array', required: true, items: { type: 'string' } },
    time_start: { type: 'string', required: true },
    time_end: { type: 'string', required: true },
    actions: { type: 'array', required: true, items: { type: 'string' } },
    clue_ids: { type: 'array', required: true, items: { type: 'number' } },
    nodes: { type: 'array', required: true, items: CHAIN_NODE_SCHEMA },
    links: { type: 'array', required: true, items: CHAIN_LINK_SCHEMA },
    // 叙事阶段（起因/经过/结果弧线）：旧链没有此字段，展示层回退平铺脉络。
    stages: { type: 'array', items: CHAIN_STAGE_SCHEMA },
    corroborating_sources: { type: 'array', required: true, items: { type: 'string' } },
    confidence: { type: 'string', required: true, enum: ['strong', 'cross', 'pending', ''] },
    created_at: { type: 'string', required: true },
    updated_at: { type: 'string', required: true },
  },
} as const

/** A built chain with the clues and records that support it. */
export const CHAIN_OUTPUT_SCHEMA = {
  oneOf: [{
    type: 'object',
    additionalProperties: false,
    properties: {
      chain: { ...CHAIN_SCHEMA, required: true },
      clues: { type: 'array', required: true, items: CLUE_SCHEMA },
      record_refs: { type: 'array', required: true, items: RECORD_REF_SCHEMA },
    },
  }, ERROR_SCHEMA],
} as const

/** A rendered report on disk. */
export const REPORT_OUTPUT_SCHEMA = {
  oneOf: [{
    type: 'object',
    additionalProperties: false,
    properties: {
      report_id: { type: 'string', required: true },
      format: { type: 'string', required: true, enum: ['markdown', 'json', 'html'] },
      // 按需模式：custom = 文件内容是模型按用户需求撰写的 content（非固定模板），
      // template = 旧的固定线索库报告模板；title 为自定义文档标题。
      mode: { type: 'string' },
      title: { type: 'string' },
      size_bytes: { type: 'number', required: true },
      path: { type: 'string', required: true },
      clue_count: { type: 'number', required: true },
      chain_count: { type: 'number', required: true },
      download_url: { type: 'string', required: true },
      // 可审计封条：内容哈希（报告是否被改过的机检凭据）+ 链引用完整性
      // （chain_refs_broken > 0 = 报告里有链指向的线索已不在库，须在定稿前修复）。
      content_hash: { type: 'string' },
      hash_algorithm: { type: 'string' },
      chain_refs_total: { type: 'number' },
      chain_refs_broken: { type: 'number' },
      // mermaid 预检（html 专用）：块数与降级数，模型据此自行改语法重交。
      mermaid_blocks: { type: 'number' },
      mermaid_demoted: { type: 'number' },
      // 幂等命名（建议7）：被 .stale- 重命名的旧报告文件清单；本导出为当前版。
      superseded_reports: { type: 'array', items: { type: 'string' } },
      warnings: { type: 'array', items: { type: 'string' } },
    },
  }, ERROR_SCHEMA],
} as const

/**
 * One module-family outcome of the corroboration sweep. The bridge answers
 * `families: {chat: {...}, sms: {...}, ...}` — a dynamic map keyed by family
 * name (silent families are values too, not absent keys), so the schema models
 * it as an open object. The old flat `chat/sms/...` declaration with
 * `additionalProperties: false` rejected every real answer (the `families` key
 * was undeclared), which is why all three bcp_corroborate calls in the
 * 「管家亦」 review failed output validation.
 *
 * Exported as the canonical shape reference: the host value-schema DSL cannot
 * inline a per-value schema for an open object (`additionalProperties` is
 * boolean-only), so CORROBORATE_OUTPUT_SCHEMA leaves `families` values
 * unconstrained and this fragment documents the contract toolside.
 */
export const CORROBORATE_FAMILY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    present: { type: 'boolean', required: true },
    hits: { type: 'number', required: true },
    samples: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          record_id: { type: 'string', required: true },
          module_code: { type: 'string', required: true },
          time: { type: 'string', required: true },
          excerpt: { type: 'string', required: true },
        },
      },
    },
    matched_keywords: { type: 'array', items: { type: 'string' } },
  },
} as const

/** Success-or-error output for the cross-module corroboration sweep.
 *
 * 宿主 value-schema DSL 硬约束（2026-12-15 二次实测，读 core/tools/src/schema.ts
 * 编译器源码确认，违者 defineTool 直接抛 JsonSchemaError）：
 *   1. `required` 只接受属性级布尔 `required: true`（编译器 property 任务
 *      292-295 行专门校验并收集）。对象级 `required: ['a','b']` 数组是非法
 *      键——对象节点白名单只有 type/properties/additionalProperties，oneOf
 *      分支节点更是只允许注解键，报错形如 "schema.oneOf[0].required is not
 *      supported by the value schema DSL"。注意：这与他处 HTTP 层用的原生
 *      JSON Schema（required 数组）是两套方言，不可混写。
 *   2. 不支持 `type: ['string','null']` 数组——可空字段用嵌套
 *      `oneOf: [{type:'string'}, {type:'null'}]`。
 *   3. 桥对可选项恒返 `null` 值（键不省略），所以可空字段必须声明成可空，
 *      不能只写 `type:'string'`——否则输出校验 SCHEMA_REJECT（10 次实例的
 *      真根因，修复即此处；布尔 required 方言从来不是问题）。 */
export const CORROBORATE_OUTPUT_SCHEMA = {
  oneOf: [{
    type: 'object',
    additionalProperties: false,
    properties: {
      keywords: { type: 'array', required: true, items: { type: 'string' } },
      since: { oneOf: [{ type: 'string' }, { type: 'null' }] },
      until: { oneOf: [{ type: 'string' }, { type: 'null' }] },
      families: {
        type: 'object',
        additionalProperties: true,
        required: true,
        description: 'Family name -> {present, hits, samples, matched_keywords}. '
          + 'A present family with hits=0 is SILENT - exclusionary evidence, '
          + 'state it in the chain summary.',
      },
      hit_families: { type: 'array', required: true, items: { type: 'string' } },
      silent_families: { type: 'array', required: true, items: { type: 'string' },
        description: 'Families present in the data but with zero hits - exclusionary evidence.' },
      note: { type: 'string', required: true },
    },
  }, ERROR_SCHEMA],
} as const

/** One already-analyzed subject cluster on the prior-work card. */
const PRIOR_CLUSTER_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    who: { type: 'string', required: true },
    type: { type: 'string', required: true },
    month: { type: 'string', required: true },
    grade: { type: 'string', required: true },
    clues: { type: 'number', required: true },
    clue_ids: { type: 'array', required: true, items: { type: 'number' } },
    headline: { type: 'string', required: true },
  },
} as const

/** One saved event chain, as summarized on the prior-work card. */
const PRIOR_CHAIN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    title: { type: 'string', required: true },
    from: { type: 'string', required: true },
    to: { type: 'string', required: true },
    clues: { type: 'number', required: true },
  },
} as const

/**
 * Situation card: what previous analysis already covered in this scope.
 * Read this BEFORE planning a sweep — clusters listed here are already
 * analyzed (do not re-file them), and blank modules are untouched ground.
 */
export const PRIOR_WORK_OUTPUT_SCHEMA = {
  oneOf: [{
    type: 'object',
    additionalProperties: false,
    properties: {
      scope: { type: 'array', required: true, items: { type: 'string' } },
      totals: {
        type: 'object',
        additionalProperties: false,
        required: true,
        properties: {
          all: { type: 'number', required: true },
          A: { type: 'number', required: true },
          B: { type: 'number', required: true },
          C: { type: 'number', required: true },
          D: { type: 'number', required: true },
          folded: { type: 'number', required: true },
        },
      },
      clusters: { type: 'array', required: true, items: PRIOR_CLUSTER_SCHEMA },
      chains: { type: 'array', required: true, items: PRIOR_CHAIN_SCHEMA },
      modules: {
        type: 'object',
        additionalProperties: false,
        required: true,
        properties: {
          total: { type: 'number', required: true },
          covered: { type: 'number', required: true },
          blank: { type: 'array', required: true, items: { type: 'string' } },
        },
      },
      // 媒体两套口径：image/video/voice 的分母是落地文件，availability 的
      // 分母是检材引用。additionalProperties:true 兼容统计失败时的空对象。
      media: {
        type: 'object',
        additionalProperties: true,
        properties: {
          image: { type: 'array', items: { type: 'number' } },
          video: { type: 'array', items: { type: 'number' } },
          voice: { type: 'array', items: { type: 'number' } },
          availability: {
            type: 'object',
            additionalProperties: true,
            properties: {
              referenced: { type: 'object', additionalProperties: true },
              materialized: { type: 'object', additionalProperties: true },
              missing: { type: 'object', additionalProperties: true },
              processed: { type: 'object', additionalProperties: true },
              has_files: { type: 'boolean' },
            },
          },
        },
      },
      // 聊天覆盖：in_conversations 是会话视图能打开的条数，not_in_conversations 是
      // 采集端没记对方账号/群ID、挂不到任何会话的条数。宽 schema：统计失败时是 {}。
      chat: {
        type: 'object',
        additionalProperties: true,
        properties: {
          chat_rows: { type: 'number' },
          in_conversations: { type: 'number' },
          not_in_conversations: { type: 'number' },
          note: { type: 'string' },
          apps: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: true,
              properties: {
                app: { type: 'string' },
                app_code: { type: 'string' },
                in_conversations: { type: 'number' },
                conversations: { type: 'number' },
                not_in_conversations: { type: 'number' },
                not_in_conversations_detail: {
                  type: 'object',
                  additionalProperties: true,
                  properties: {
                    system_notices: { type: 'number' },
                    deleted: { type: 'number' },
                    first_time: { type: 'string' },
                    last_time: { type: 'string' },
                  },
                },
              },
            },
          },
        },
      },
    },
  }, ERROR_SCHEMA],
} as const

/** Corpora the reference knowledge base exposes. */
export const KB_SCOPE = ['all', 'slang', 'law', 'case', 'platform'] as const

/** One reference-knowledge hit. */
const KB_HIT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    scope: { type: 'string', required: true },
    title: { type: 'string', required: true },
    snippet: { type: 'string', required: true },
    source: { type: 'string', required: true },
    score: { type: 'number', required: true },
  },
} as const

/** One page of reference-knowledge hits. */
export const KB_SEARCH_OUTPUT_SCHEMA = {
  oneOf: [{
    type: 'object',
    additionalProperties: false,
    properties: {
      total: { type: 'number', required: true },
      hits: { type: 'array', required: true, items: KB_HIT_SCHEMA },
    },
  }, ERROR_SCHEMA],
} as const

/** One full expert-knowledge entry returned by bcp_expert_kb (body unclipped). */
const EXPERT_KB_ENTRY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    type: { type: 'string', required: true },
    title: { type: 'string', required: true },
    content: { type: 'string', required: true },
    tags: { type: 'array', required: true, items: { type: 'string' } },
  },
} as const

/** One page of the bound expert's knowledge base (bcp_expert_kb). */
export const EXPERT_KB_OUTPUT_SCHEMA = {
  oneOf: [{
    type: 'object',
    additionalProperties: false,
    properties: {
      expert: { type: 'string', required: true },
      version: { type: 'number', required: true },
      total: { type: 'number', required: true },
      entries: { type: 'array', required: true, items: EXPERT_KB_ENTRY_SCHEMA },
    },
  }, ERROR_SCHEMA],
} as const

/** Comparison an evidence query may apply to one column. */
export const EVIDENCE_QUERY_OPS = [
  'eq', 'ne', 'contains', 'in', 'gt', 'gte', 'lt', 'lte', 'empty', 'notempty',
] as const satisfies readonly EvidenceQueryOp[]

/** How an evidence aggregate groups a task. */
export const EVIDENCE_GROUP_BYS = [
  'module', 'hour', 'day', 'column', 'keyword',
] as const satisfies readonly EvidenceGroupBy[]

/** One record returned by `bcp_query`, already carrying its citable id. */
export const QUERY_ROW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    record_id: { type: 'string', required: true },
    module_code: { type: 'string', required: true },
    module_label: { type: 'string', required: true },
    time: { type: 'string', required: true },
    values: { type: 'object', additionalProperties: true },
  },
} as const

/** One page of records plus the projection the engine resolved. */
export const QUERY_OUTPUT_SCHEMA = {
  oneOf: [{
    type: 'object',
    additionalProperties: false,
    properties: {
      task_id: { type: 'string', required: true },
      task_ids: { type: 'array', items: { type: 'string' } },
      tasks: { type: 'array', items: TASK_SLICE_SCHEMA },
      total: { type: 'number', required: true },
      returned: { type: 'number', required: true },
      offset: { type: 'number', required: true },
      columns: {
        type: 'array',
        required: true,
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            key: { type: 'string', required: true },
            chn: { type: 'string', required: true },
          },
        },
      },
      rows: { type: 'array', required: true, items: QUERY_ROW_SCHEMA },
      truncated: { type: 'boolean', required: true },
      // 重复查询提示（建议6）：同关键词本会话已查过时出现，模型应换新词。
      repeat_hint: { type: 'string' },
      repeat_count: { type: 'number' },
    },
  }, ERROR_SCHEMA],
} as const

/** One aggregate bucket, optionally carrying a module's column labels. */
export const STATS_BUCKET_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    key: { type: 'string', required: true },
    label: { type: 'string', required: true },
    count: { type: 'number', required: true },
    columns: { type: 'array', items: { type: 'string' } },
  },
} as const

/** One task aggregate, with the module catalog when grouping by module. */
export const STATS_OUTPUT_SCHEMA = {
  oneOf: [{
    type: 'object',
    additionalProperties: false,
    properties: {
      task_id: { type: 'string', required: true },
      task_ids: { type: 'array', items: { type: 'string' } },
      tasks: { type: 'array', items: TASK_SLICE_SCHEMA },
      group_by: { type: 'string', required: true, enum: EVIDENCE_GROUP_BYS },
      total: { type: 'number', required: true },
      scanned: { type: 'number', required: true },
      coverage: { type: 'number', required: true },
      buckets: { type: 'array', required: true, items: STATS_BUCKET_SCHEMA },
      time_quality: {
        type: 'object',
        additionalProperties: false,
        properties: {
          empty: { type: 'number' },
          too_old: { type: 'number' },
          future: { type: 'number' },
        },
        description: 'Implausible timestamps among live rows: empty (no time), too_old (before 1995), future (beyond next year). When any bucket is large, treat hour/day findings with care and prefer re-anchoring on records with sane times.',
      },
      modules: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            module_code: { type: 'string', required: true },
            label: { type: 'string', required: true },
            rows: { type: 'number', required: true },
          },
        },
      },
    },
  }, ERROR_SCHEMA],
} as const

// ── 确定性分析工具输出（money_flow / entity_link / event_window / network_mining）──

/** Success-or-error output for the deterministic money-transfer extraction. */
export const MONEY_FLOW_OUTPUT_SCHEMA = {
  oneOf: [{
    type: 'object',
    additionalProperties: false,
    properties: {
      owner: { type: 'string', description: 'The device owner account, when known.' },
      total_extracted: { type: 'number', required: true, description: 'Transfers the engine extracted (dedup).' },
      total_matched: { type: 'number', required: true, description: 'Transfers that passed the filter.' },
      total_in: { type: 'number', required: true, description: 'Sum received by the owner.' },
      total_out: { type: 'number', required: true, description: 'Sum sent by the owner.' },
      top_counterparties: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            name: { type: 'string', required: true },
            amount: { type: 'number', required: true },
          },
        },
      },
      rows: {
        type: 'array',
        required: true,
        // No `maxItems` here: the host value-schema DSL rejects that keyword,
        // and one unsupported row used to fail the whole tool registration —
        // blinding the analyst of every bcp_* tool. The engine caps rows at
        // 120 before answering, so the cap is real without the keyword.
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            time: { type: 'string', required: true },
            amount: { type: 'string', required: true },
            sender: { type: 'string', required: true },
            receiver: { type: 'string', required: true },
            status: { type: 'string', required: true },
            rid: { type: 'string', required: true, description: 'Record id to cite via bcp_save_clue.' },
          },
        },
      },
      truncated: { type: 'boolean', required: true },
      notes: { type: 'string', description: 'Encoded modules (红包/银行卡) needing manual调证.' },
    },
  }, ERROR_SCHEMA],
} as const

/** Success-or-error output for the six-model money anomaly scan. */
export const ANOMALY_OUTPUT_SCHEMA = {
  oneOf: [{
    type: 'object',
    additionalProperties: false,
    properties: {
      owner: { type: 'string', description: 'The device owner account, when known.' },
      total_in: { type: 'number', required: true, description: 'Sum received by the owner.' },
      total_out: { type: 'number', required: true, description: 'Sum sent by the owner.' },
      alerts: {
        type: 'array',
        required: true,
        // No `maxItems`: the DSL rejects it (see MONEY_FLOW rows). The engine
        // caps per-model detail lines at 10 before answering.
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            model: { type: 'string', required: true, description: 'fast_flow | fan_in_out | group_redpack | round_zero | night_active | big_tx | emergency_call.' },
            label: { type: 'string', required: true, description: 'Chinese badge text.' },
            title: { type: 'string', required: true, description: 'One-sentence headline.' },
            narrative: { type: 'string', required: true, description: '2-3 sentence plain-language narrative (template output, deterministic).' },
            score: { type: 'number', required: true, description: 'Rule strength 0-100, ordering only - NOT a probability.' },
            hits: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  text: { type: 'string', required: true },
                  rid: { type: 'string', required: true, description: 'Record id behind the numbers; empty for aggregates.' },
                },
              },
            },
            rids: { type: 'array', items: { type: 'string' }, description: 'Flat record-id list for bcp_save_clue.' },
          },
        },
      },
      summary: { type: 'string', required: true, description: 'One-sentence banner: the first thing to tell the user.' },
      notes: { type: 'string', description: 'Encoded modules (红包/银行卡) needing manual调证.' },
    },
  }, ERROR_SCHEMA],
} as const

/** Success-or-error output for high-frequency unusual-term mining. */
export const TERM_MINE_OUTPUT_SCHEMA = {
  oneOf: [{
    type: 'object',
    additionalProperties: false,
    properties: {
      terms: {
        type: 'array',
        required: true,
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            term: { type: 'string', required: true, description: 'The mined fragment (normalized form).' },
            count: { type: 'number', required: true, description: 'Total occurrences.' },
            docs: { type: 'number', required: true, description: 'Distinct records containing it.' },
            modules: { type: 'array', items: { type: 'string' }, description: 'Module codes where it appears.' },
            sample_record_id: { type: 'string', description: 'First record id containing it; query it for context.' },
          },
        },
      },
      scanned_modules: { type: 'array', items: { type: 'string' }, required: true },
      total_grams: { type: 'number', required: true, description: 'Distinct n-grams counted (candidate space size).' },
      notes: { type: 'string', required: true, description: 'What to do with the terms (judge semantics, scan variants, report coverage).' },
    },
  }, ERROR_SCHEMA],
} as const

/** Success-or-error output for the cross-module entity link. */
export const ENTITY_LINK_OUTPUT_SCHEMA = {
  oneOf: [{
    type: 'object',
    additionalProperties: false,
    properties: {
      value: { type: 'string', required: true },
      norm: { type: 'string', required: true, description: 'Normalised form matched on.' },
      total: { type: 'number', required: true },
      modules: {
        type: 'object',
        additionalProperties: true,
        description: 'module_code -> {col, count, record_ids (samples)}.',
      },
      across_tasks: {
        type: 'object',
        additionalProperties: true,
        description: 'Present with across_tasks: other packages where this identifier appears.',
      },
    },
  }, ERROR_SCHEMA],
} as const

/** Success-or-error output for the cross-source event window. */
export const EVENT_WINDOW_OUTPUT_SCHEMA = {
  oneOf: [{
    type: 'object',
    additionalProperties: false,
    properties: {
      time: { type: 'string', required: true },
      window: { type: 'string', required: true, description: 'Human-readable window, e.g. -30min ~ +60min.' },
      channels: {
        type: 'array',
        required: true,
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            channel: { type: 'string', required: true },
            count: { type: 'number', required: true },
            rows: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  time: { type: 'string', required: true },
                  rid: { type: 'string', required: true },
                  text: { type: 'string', required: true },
                  keyword_hits: { type: 'array', items: { type: 'string' } },
                },
              },
            },
          },
        },
      },
      total_rows: { type: 'number', required: true },
      channel_count: { type: 'number', required: true },
      cross_entities: {
        type: 'array',
        required: true,
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            value: { type: 'string', required: true },
            type: { type: 'string', required: true },
            channels: { type: 'array', items: { type: 'string' }, required: true },
            count: { type: 'number', required: true },
            display: { type: 'string', required: true, description: 'Readable name (nick wins).' },
          },
        },
      },
      single_source: { type: 'boolean', required: true, description: 'True when fewer than 2 channels have rows.' },
    },
  }, ERROR_SCHEMA],
} as const

/** Success-or-error output for gang mining + anomaly signals. */
export const NETWORK_MINING_OUTPUT_SCHEMA = {
  oneOf: [{
    type: 'object',
    additionalProperties: false,
    properties: {
      task_id: { type: 'string', required: true },
      signals: {
        type: 'object',
        additionalProperties: true,
        description: 'deleted / late_night / day_burst / top_contacts, each a list.',
      },
      social_mining_markdown: {
        type: 'string',
        required: true,
        description: 'Gang circles + late-night contacts as report-style markdown; empty when nothing qualifies.',
      },
    },
  }, ERROR_SCHEMA],
} as const

/** Success-or-error output for group-chat sender aggregation (020600). */
export const GROUP_SENDERS_OUTPUT_SCHEMA = {
  oneOf: [{
    type: 'object',
    additionalProperties: false,
    properties: {
      module_code: { type: 'string', required: true },
      group_account: { type: 'string', required: true, description: "Echoed group filter; '' = all groups." },
      total_messages: { type: 'number', required: true, description: 'Non-deleted messages matching the filter.' },
      groups: { type: 'number', required: true, description: 'Distinct group ids covered.' },
      senders: {
        type: 'array',
        required: true,
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            sender_account: { type: 'string', required: true, description: 'Citable wxid.' },
            sender_nickname: { type: 'string', required: true, description: 'Display name (any non-empty B060005 in the group).' },
            count: { type: 'number', required: true, description: 'Messages in the filtered window.' },
            first_time: { type: 'string', description: 'Earliest message time.' },
            last_time: { type: 'string', description: 'Latest message time.' },
          },
        },
      },
      truncated: { type: 'boolean', required: true, description: 'More senders exist beyond the limit cut.' },
    },
    description: 'use to answer who-said-what-volume in a group; sender_account is the citable wxid, sender_nickname the display name',
  }, ERROR_SCHEMA],
} as const

/** Success-or-error output for the pivot lens (v5.6.0 M3). */
export const PIVOT_OUTPUT_SCHEMA = {
  oneOf: [{
    type: 'object',
    additionalProperties: false,
    properties: {
      task_id: { type: 'string', required: true, description: 'Package the pivot ran over.' },
      module_code: { type: 'string', required: true },
      group_by: { type: 'string', required: true, description: 'Chinese label of the group-by column.' },
      column_by: { type: 'string', description: 'Chinese label of the split dimension, when used.' },
      agg: { type: 'string', required: true, description: 'count | sum | avg | min | max.' },
      total_rows: { type: 'number', required: true },
      groups: {
        type: 'array',
        required: true,
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            key: { type: 'string', required: true, description: 'Group display value.' },
            count: { type: 'number', required: true },
            value: { type: 'number', description: 'Aggregate value (null when no numeric data).' },
            numeric_rows: { type: 'number', description: 'Rows with a numeric value (sum/avg).' },
            split: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  key: { type: 'string', required: true },
                  count: { type: 'number', required: true },
                },
              },
            },
          },
        },
      },
      truncated: { type: 'boolean', required: true },
    },
    description: 'use to answer "who/how much/which group ranks first" in ONE call instead of paging raw rows',
  }, ERROR_SCHEMA],
} as const

/** Success-or-error output for deterministic outlier detection (v5.6.0 M3). */
export const ANOMALY_DETECT_OUTPUT_SCHEMA = {
  oneOf: [{
    type: 'object',
    additionalProperties: false,
    properties: {
      task_id: { type: 'string', required: true, description: 'Package the scan ran over.' },
      module_code: { type: 'string', required: true },
      method: { type: 'string', required: true, description: 'iqr | zscore | mean_shift.' },
      column: { type: 'string', required: true, description: 'Chinese label of the numeric column.' },
      numeric_rows: { type: 'number', required: true },
      total_rows: { type: 'number', description: 'All rows in the scanned scope (numeric + non-numeric).' },
      portrait: {
        type: 'object',
        additionalProperties: false,
        properties: {
          mean: { type: 'number', required: true },
          median: { type: 'number', required: true },
          q1: { type: 'number', required: true },
          q3: { type: 'number', required: true },
          stdev: { type: 'number', required: true },
          min: { type: 'number', required: true },
          max: { type: 'number', required: true },
        },
      },
      threshold: {
        type: 'object',
        additionalProperties: false,
        properties: {
          low: { type: 'number' },
          high: { type: 'number' },
        },
      },
      outliers: {
        type: 'array',
        required: true,
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            record_id: { type: 'string', required: true, description: 'Cite via bcp_save_clue after reading the original.' },
            time: { type: 'string', required: true },
            value: { type: 'number', required: true },
            side: { type: 'string', required: true, description: 'high | low.' },
          },
        },
      },
      outlier_total: { type: 'number', description: 'All outliers found before the top cut.' },
      truncated: { type: 'boolean' },
      note: { type: 'string', description: 'Present when detection was refused (too few rows, zero variance).' },
    },
    description: 'use to find THE unusual transfers/amounts without paging; statistical deviation is NOT guilt - read originals before filing clues',
  }, ERROR_SCHEMA],
} as const

/** Success-or-error output for the time-series trend lens (v5.6.0 M3). */
export const TIME_SERIES_OUTPUT_SCHEMA = {
  oneOf: [{
    type: 'object',
    additionalProperties: false,
    properties: {
      task_id: { type: 'string', required: true, description: 'Package the series was computed over.' },
      module_code: { type: 'string', description: 'Drilled module, null = whole task.' },
      granularity: { type: 'string', required: true, description: 'hour | day | week | month.' },
      agg: { type: 'string', required: true, description: 'count | sum | avg.' },
      total_rows: { type: 'number', required: true },
      no_time_rows: { type: 'number', required: true, description: 'Rows with no usable timestamp - weight conclusions accordingly.' },
      points: {
        type: 'array',
        required: true,
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            bucket: { type: 'string', required: true },
            count: { type: 'number', required: true },
            value: { type: 'number', description: 'Aggregate value (sum/avg); omitted for plain counts.' },
          },
        },
      },
      point_count: { type: 'number', required: true },
      truncated: { type: 'boolean', required: true },
      trend: {
        type: 'object',
        additionalProperties: false,
        properties: {
          direction: { type: 'string', required: true, description: 'up | down (relative slope >= 2%).' },
          slope_per_bucket: { type: 'number', required: true },
          note: { type: 'string', required: true },
        },
        description: 'Present only when the series is steep enough to claim a direction (relative slope >= 2%) - its absence means "too flat/short, do not invent one".',
      },
      note: { type: 'string', required: true, description: 'Reading hint: a time concentration is a lead, not a conclusion - pull verbatim records via bcp_query before filing clues.' },
    },
    description: 'use to answer "when were they active / how did amounts move over time" in ONE call',
  }, ERROR_SCHEMA],
} as const

export const READ_DOCUMENT_OUTPUT_SCHEMA = {
  oneOf: [{
    type: 'object',
    additionalProperties: false,
    properties: {
      file_name: { type: 'string', required: true, description: 'Converted document display name.' },
      bytes: { type: 'number', required: true },
      chars: { type: 'number', required: true },
      lines: { type: 'number', required: true },
      content: {
        type: 'string',
        required: true,
        description: 'Full converted Markdown. Extract people/times/methods/amounts as '
          + 'leads, then verify each against the evidence packages via bcp_query - '
          + 'a transcript is a self-interested narrative, not proof.',
      },
    },
    description: 'converted text of one session-attached document (transcript-first workflow)',
  }, ERROR_SCHEMA],
} as const

export const TIMELINE_OUTPUT_SCHEMA = {
  oneOf: [{
    type: 'object',
    additionalProperties: false,
    properties: {
      total: { type: 'number', required: true, description: 'Matching rows before the limit cut.' },
      returned: { type: 'number', required: true },
      truncated: { type: 'boolean', required: true, description: 'More rows exist - narrow with since/until/module_codes/keyword.' },
      module_breakdown: { type: 'object', additionalProperties: true, description: 'Per-module event counts; zero-count modules are SILENT sources - exclusionary evidence, state them in the report.' },
      events: {
        type: 'array',
        required: true,
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            record_id: { type: 'string', required: true },
            module_code: { type: 'string', required: true },
            module_label: { type: 'string', required: true },
            time: { type: 'string', required: true, description: 'Ascending across the whole timeline.' },
            summary: { type: 'string', description: 'Head of the row text - digest, read the full record via bcp_query.' },
            key_values: { type: 'object', additionalProperties: true, description: 'Chat direction plus priority columns (sender/counterpart/amount).' },
          },
        },
      },
      note: { type: 'string', required: true },
    },
    description: 'one merged ascending cross-source timeline: assemble the event-arc '
      + 'from these events verbatim, cite record_id per node',
  }, ERROR_SCHEMA],
} as const

export const RUN_CODE_OUTPUT_SCHEMA = {
  oneOf: [{
    type: 'object',
    additionalProperties: false,
    properties: {
      task_id: { type: 'string', required: true, description: 'Package the snippet ran against (the primary when several).' },
      elapsed_ms: { type: 'number', required: true },
      stdout: { type: 'string', required: true, description: 'What the snippet printed (capped).' },
      result: {
        type: 'string',
        required: true,
        description: 'JSON rendering of the snippet\'s `result` variable; for 串并案 runs this is '
          + '{"per_task":[{task_id, archive_name, result, stdout_head}]} with one slice per package.',
      },
      truncated: { type: 'boolean', required: true, description: 'Output hit the cap - print less or aggregate first.' },
      tasks: {
        type: 'array',
        description: 'Per-package slices when the run covered several packages (串并案).',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            task_id: { type: 'string', required: true },
            result: { type: 'string', required: true },
            stdout: { type: 'string', required: true },
            elapsed_ms: { type: 'number', required: true },
          },
        },
      },
      failed: {
        type: 'array',
        description: 'Packages whose run failed (schema differences across packages are expected in 串并案).',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            task_id: { type: 'string', required: true },
            message: { type: 'string', required: true },
          },
        },
      },
    },
    description: 'read-only restricted code execution over the bound evidence; '
      + 'aggregations the preset tools cannot express belong here',
  }, ERROR_SCHEMA],
} as const

/**
 * Media kinds a recognized body can belong to. `file` covers an attachment whose
 * extension is not a known media type (the body then came from a nested digest);
 * it is rare but must stay representable — an unknown kind is not a bug to hide.
 */
export const MEDIA_KINDS = ['voice', 'image', 'video', 'file'] as const

/** One identified media body that matched the keyword. */
const MEDIA_MATCH_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    rel_key: { type: 'string', required: true, description: 'In-package media path (cite it as the source).' },
    kind: { type: 'string', required: true, enum: MEDIA_KINDS, description: 'voice = 语音转写, image = 图片描述, video = 视频摘要, file = 扩展名无法归类的附件正文.' },
    text: { type: 'string', required: true, description: 'The recognized text itself (capped at 800 chars).' },
    score: { type: 'number', required: true, description: 'Keyword occurrences in this body; bigger = more on-topic.' },
    lang: { type: 'string', description: 'Detected language when the engine reported one.' },
    duration: { type: 'number', description: 'Audio/video duration in seconds when known.' },
    task_id: { type: 'string', description: 'Package this match came from (only on 串并案 reads).' },
  },
} as const

/** Result of `bcp_media_search`: identified media bodies matching a keyword. */
export const MEDIA_SEARCH_OUTPUT_SCHEMA = {
  oneOf: [{
    type: 'object',
    additionalProperties: false,
    properties: {
      query: { type: 'string', required: true },
      total: { type: 'number', required: true, description: 'Matches before the limit.' },
      matches: { type: 'array', required: true, items: MEDIA_MATCH_SCHEMA },
      available: {
        type: 'boolean',
        required: true,
        description: 'false = no media was ever identified in this package (nothing transcribed/described yet); '
          + 'it does NOT mean the answer is "no".',
      },
      task_ids: { type: 'array', items: { type: 'string' } },
    },
  }, ERROR_SCHEMA],
} as const
