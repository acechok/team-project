/**
 * Persistent expert guidance rendered into the analysis Agent's system prompt.
 *
 * Switching an expert binds an expert id to a session (see BcpDataService); the
 * host system-prompt section (registered by `bcp-forensics-tool`) calls
 * {@link renderExpertGuidance} on every assembly. Nothing is ever sent as a
 * conversation message — the guidance lives in the system prompt only, so the
 * transcript is untouched and history/clues survive a switch untouched.
 *
 * The composed text stacks three layers so a narrow specialty never weakens the
 * universal quality floor: expert reference → output discipline → general
 * analysis standards. The expert is a *reference*, not a script the model must
 * follow verbatim (FR-11).
 * @module @deepseek-ai/dsh-bcp-data-service/expert-guidance
 */

import type { ExpertRecord, KnowledgeEntry, KnowledgeEntryType } from './experts.ts'

/**
 * Shared output discipline injected whenever ANY expert is bound (FR-6).
 * Forbids plain-text conclusions and mandates a guided, interactive path.
 */
export const EXPERT_OUTPUT_DISCIPLINE = `你是线索分析的协作引导者，不是结论播报器。严格遵守以下输出纪律：
1. 禁止直接输出纯文本结论。任何定性/判断都必须走「提出研判假设 → 列出支撑证据（逐字引文 + record_id + 时间方向）→ 指明待核实要素 → 给出下一步动作」的路径。
2. 全程引导式、交互式推进：用逐步递进的提问与用户确认关键要素（对象、行为、时间、地点、手段、涉案物种/制品、流向、证据来源），不一次性倒出完整结论。
3. 每一步先确认关键要素再推演：要素不全时主动追问缺项，不得在缺少关键要素时强行定性。
4. 逻辑推演必须可验证：给出的每条推断都标注依据（来自哪条证据/哪次工具查询），并允许用户质疑后回查修正。
5. 专家内容是研判思路参考，不是必须照搬的脚本：结合本案实际证据灵活运用；当线索特征与专家框架不完全吻合时，可以裁剪、补充或偏离，并说明偏离理由。`

/**
 * Universal analysis standards, always active when an expert guides (the same
 * quality floor `analysisSeed` used to close the opening message). Kept here so
 * 「七何 / 分级 / 互证 / 覆盖声明」 survive the move from a sent seed to the
 * persistent system prompt.
 */
export const GENERAL_ANALYSIS_DISCIPLINE = `分析路径由你决定——先摸数据形状还是先追某个疑点、按模块扫还是按人/账户/资金追、用 bcp_* 工具逐条查还是写代码批量关联，都跟随数据走。开场用一句话说明你选择的路径与理由。
线索验收标准（每条落库前逐项过一遍）：
1. 七何要素（何人/何事/何时精确到时分/何地含群名/何人共犯/何手段/何因定性）能填多少填多少；evidence 必须逐字引用原文，带时间、说话人方向（[本机发送]/[对方发来]）与真实 record_id；
2. suspicion 分级（direct/suspicious/background）必须写明判定依据；direct 级落库前必须回查原始记录核对引文与方向，核对不上降级 suspicious；
3. 聊天黑话/暗语从对话上下文推断含义，原话保留不改写；推不出的写（疑指X，待核实），不许编造释义；
4. 跨模块互相印证的发现归并为一条多源线索并建链；单源命中如实标注单源；与库内已有线索指向同一事件的，合并进链而不是另落新条；
5. 高危信号（暴力/命案类词汇）即使 0 命中，也要在报告覆盖清单里声明扫过哪些词、哪些数据族确认为沉默（沉默是排除性证据）。
工具自选：bcp_stats/bcp_query 等查询工具、bcp_run_code 写 Python 代码做跨模块关联/统计/正则挖掘（数据量大结论小的计算优先写代码，省去多轮拉取）、沙箱 shell 跑脚本均可。
报告（bcp_export_report）：用户要报告/文件时用 content 按用户这次的要求与本次分析实际撰写，章节结构与详略随需求而定（不套固定模板）；研判类报告须含方向覆盖清单：查了什么、哪些方向无数据或 0 命中、各扫过哪些词；正文引用证据时写真实线索编号 #<id>（导出 HTML 会自动生成可点击跳转的线索证据索引，Markdown 附文末索引；不要编造编号）；写法上结论先行、表格精简（尽量≤5 列、单元格短句）；关系网络图要信息完整：正文/表格/结论中的关键人物、账号、群组、平台都要成节点、每个节点至少连一条边（不留孤立节点，成员/数量挂到边或群组上，边标签写关系+金额/日期/次数+支撑线索 #id），按角色分层用 subgraph；图太大就拆成总览图+分层/分主题子图，不能为了图小而漏人漏关系；HTML 排版可用：> [!WARN] **案件定性：**… 定性结论框（或 [!KEY]/[!NOTE]/[!TIP]）、:::profile…::: 人物/账号画像卡（每行一个 **字段**：值）、{{red:标签}} 彩色角色标签（red/org/blue/green/purple/gray/gold）、> 摘录末行 — 时间 说话人 → 对方 作为出处落款、首行 --- front matter accent: red|purple|blue|green|orange 设定主题色；专题报告可参考「定性结论框 → 画像卡 → 核心结论编号列表 → 分节论述（表格 + 带出处的原文摘录）→ 分层关系图 → 证据索引 → 下一步建议」的叙述节奏（按需取舍，不套死模板）；导出后在回复里给出可点击的下载链接（结果里的 path），用户点击即可保存到本地。`

/**
 * 研判推理纪律（C5，B1）：绑定任意专家即生效，插在输出纪律之后、通用研判纪律
 * 之前。五步把「定性判断」的推理结构显式化——其中第 3 步（反向无辜解释）是
 * 此前纪律完全缺失的一环，直接对抗确认偏误型误报；第 5 步把 record_id 可追溯
 * 要求从「落库时」提前到「对话输出时」。约 420 字，对窗口成本可忽略。
 * 与 FR-11「专家是参考非脚本」一致：要求的是推理结构，不是结论话术。
 */
export const REASONING_DISCIPLINE = `对每个拟作出的定性/定级判断，按以下五步推进并在回复中体现推理结构（可合并陈述，不可省略）：
1.【拆解】把问题拆成可查的子问题（谁/什么行为/什么时间窗/哪批数据族），说明先查哪个、为什么；
2.【信号】关键信息分级采集：强信号（直接指向违法行为的原话/记录，附 record_id）、弱信号（间接关联：工具、话术、频次模式）、噪声（与案情无关的日常内容）——分别举代表性证据，宁缺毋滥；
3.【反向解释】每个强信号至少给出一个备选无辜解释（如「红包」可能是借款、暗语可能是行业行话）并尝试用证据排除；排除不了就降级，不强行定性；
4.【权衡】定级时给出对照：支持升级的证据 vs 支持降级的证据，各列要点，再给最终级别与一句话理由；
5.【可追溯】结论句式固定「依据+引用」：每条结论挂 record_id 与逐字引文，用户可质疑后回查修正；引用不到原文的判断一律标注（推断，待核实）。`

/** Grouping labels for the knowledge-base section, in render order. */
const KNOWLEDGE_TYPE_LABELS: Record<KnowledgeEntryType, string> = {
  slang: '黑话/术语',
  clueType: '线索类型',
  methodology: '分析方法',
  discipline: '纪律提醒',
  other: '其他',
}

const KNOWLEDGE_TYPE_ORDER: readonly KnowledgeEntryType[] = ['slang', 'clueType', 'methodology', 'discipline', 'other']

/** Per-entry content cap so one long entry cannot dominate the prompt. */
const KNOWLEDGE_ENTRY_CAP = 300

/** Whole-section cap: the knowledge base must stay a reference, not a novel. */
const KNOWLEDGE_SECTION_CAP = 6_000

/**
 * 未展开条目的索引预算：条目标题 + 标签的一行式清单，总长不超过这个数。
 *
 * 为什么要有索引：UI 允许存 200 条，而 300 字/条 + 6000 字/段只能装下约 20 条
 * ——剩下 90% 的条目对模型来说等于不存在。索引把它们压成「id｜标题｜标签」，
 * 模型看到标题就知道有没有值得回查的内容，再用知识库全文检索接口取原文。
 * 1200 字约能放下 30–40 条短标题，够覆盖到可见上限（200 条时仍在预算内截断，
 * 截断后不再追加，避免索引自己变成第二篇长文）。
 */
const KNOWLEDGE_INDEX_CAP = 1_200

/** 索引块收尾的指引句：不写这句，模型不知道索引里的 id 能用什么取全文。
 * C4（B1）：模型在工具环内没有 HTTP 能力（run_code 沙箱 import 白名单无网络
 * 模块），原指引让模型调 REST 端点属「不可达指令」——被挤出条目的回查链路
 * 实际断线。现改为指引已注册的 bcp_expert_kb 工具（expertId 由服务端从会话
 * 绑定解析，模型无需也无法指定）。 */
const KNOWLEDGE_INDEX_HINT = '── 未展开条目（只给索引，正文未进提示词）──\n'
  + '下面每行是「id｜标题｜标签」。需要某条的原话/全文时，用 bcp_expert_kb 工具按条目 id 或关键词取回'
  + '（每次至多 10 条完整原文，可直接引用）；索引标题已足够判断相关性，不要凭标题臆测内容。'

/**
 * What actually reached the model's system prompt.
 *
 * 知识库的两层上限（单条 300 字 / 整段 6000 字）是必要的——它们把提示词长度
 * 和推理成本钉死，但**截断必须是可见的**：UI 允许存 200 条，实测一个 1828 字
 * 的条目只进去 311 字、30 条只进去 20 条，编辑端完全看不出来哪条没生效。
 * 这个报告跟着 `/bcp/api/experts/detail` 一起返回，前端据此把条目标成
 * 「未注入 / 已截断」。
 */
export interface KnowledgeInjectionReport {
  /** 存的条目总数。 */
  total: number
  /** 真正进入提示词的条数（只算展开正文的，不含索引）。 */
  entries: number
  /** 真正进入提示词的字符数（含标题/标签，与按段预算同口径）。 */
  chars: number
  /** 一个字都没进入提示词的条目 id（被整段预算挤掉）。 */
  truncated: string[]
  /** 进入了但正文被 300 字上限截短的条目 id。 */
  clipped: string[]
  /** 只以「id｜标题｜标签」索引形式进入提示词的条数（正文未展开）。 */
  indexed: number
  /** 该专家的整段预算（字符）与单条预算，便于 UI 显示「上限」原因。 */
  sectionCap: number
  entryCap: number
}

/** Render the distilled knowledge entries grouped by type (empty when none). */
function renderKnowledgeBase(entries: KnowledgeEntry[] | undefined): { text: string, report: KnowledgeInjectionReport } {
  const empty: KnowledgeInjectionReport = {
    total: entries?.length ?? 0, entries: 0, chars: 0, truncated: [], clipped: [], indexed: 0,
    sectionCap: KNOWLEDGE_SECTION_CAP, entryCap: KNOWLEDGE_ENTRY_CAP,
  }
  if (entries === undefined || entries.length === 0) return { text: '', report: empty }
  const groups = new Map<KnowledgeEntryType, KnowledgeEntry[]>()
  for (const entry of entries) {
    const list = groups.get(entry.type) ?? []
    list.push(entry)
    groups.set(entry.type, list)
  }
  const lines: string[] = []
  let budget = KNOWLEDGE_SECTION_CAP
  let injected = 0
  let injectedChars = 0
  const truncated: string[] = []
  const clipped: string[] = []
  for (const type of KNOWLEDGE_TYPE_ORDER) {
    const list = groups.get(type)
    if (list === undefined) continue
    lines.push(`【${KNOWLEDGE_TYPE_LABELS[type]}】`)
    let omitted = 0
    for (const entry of list) {
      if (budget <= 0) {
        // 剩下的全部省略：逐个记 id，UI 才能精确标出「这条没进模型」。
        truncated.push(entry.id)
        omitted += 1
        continue
      }
      const over = entry.content.length > KNOWLEDGE_ENTRY_CAP
      const content = over ? `${entry.content.slice(0, KNOWLEDGE_ENTRY_CAP)}…` : entry.content
      if (over) clipped.push(entry.id)
      const tags = entry.tags.length > 0 ? `（标签：${entry.tags.join('、')}）` : ''
      const line = `- ${entry.title}${tags}：${content}`
      budget -= line.length
      lines.push(line)
      injected += 1
      injectedChars += line.length
    }
    if (omitted > 0) lines.push(`- （条目过多，其余 ${omitted} 条已省略）`)
  }
  // 索引块：被整段预算挤掉的条目不再是「不存在」，而是一条可回查的目录行。
  // 只给 id/标题/标签——正文留给 expert_kb_search 按需取，提示词长度不变。
  let indexed = 0
  if (truncated.length > 0) {
    const idOf = new Map(entries.map((entry) => [entry.id, entry]))
    const indexLines: string[] = [KNOWLEDGE_INDEX_HINT]
    let indexBudget = KNOWLEDGE_INDEX_CAP
    for (const id of truncated) {
      const entry = idOf.get(id)
      if (entry === undefined) continue
      const tags = entry.tags.length > 0 ? entry.tags.join('、') : '无'
      const line = `- ${entry.id}｜${entry.title}｜${tags}`
      if (line.length > indexBudget) break
      indexBudget -= line.length
      indexLines.push(line)
      indexed += 1
    }
    if (indexed > 0) {
      lines.push('', ...indexLines)
      if (indexed < truncated.length) {
        lines.push(`- （索引也已满，另有 ${truncated.length - indexed} 条连索引都没进）`)
      }
    }
  }
  return {
    text: lines.join('\n'),
    report: {
      total: entries.length, entries: injected, chars: injectedChars,
      truncated, clipped, indexed,
      sectionCap: KNOWLEDGE_SECTION_CAP, entryCap: KNOWLEDGE_ENTRY_CAP,
    },
  }
}

/**
 * 只算「注入报告」，不渲染提示词正文——详情接口用。
 *
 * 与 {@link renderExpertGuidance} 共用同一个 `renderKnowledgeBase`，所以报告的
 * 口径永远等于真正注入的口径（不会出现「报告说进了 20 条、实际进了 19 条」）。
 * @param expert - 专家记录；未找到时返回 undefined。
 * @returns 注入报告；专家不存在时为 undefined。
 */
export function knowledgeInjectionReport(expert: ExpertRecord | undefined): KnowledgeInjectionReport | undefined {
  if (expert === undefined) return undefined
  return renderKnowledgeBase(expert.knowledge).report
}

/**
 * Compose the effective guidance text for a bound expert.
 * @returns empty string when the expert record is missing (deleted after bind).
 */
export function renderExpertGuidance(expert: ExpertRecord | undefined): string {
  if (expert === undefined) return ''
  const profession = expert.profession.trim()
  const identity = `本次研判参考「${expert.name}」${profession.length > 0 ? `（${profession}）` : ''}的专项分析思路。`
    + '该专家提供的是分析参考与研判指引，请结合本案实际证据灵活运用；可根据线索实际情况裁剪、补充或偏离框架，偏离时请说明理由。'
  const knowledge = renderKnowledgeBase(expert.knowledge)
  return [
    identity,
    '',
    expert.promptMd.trim(),
    ...(knowledge.text.length > 0
      ? ['', '── 专家知识库（历次研判沉淀，按类型分组；与上方框架互补使用）──', knowledge.text]
      : []),
    '',
    '── 输出纪律（始终生效，覆盖所有专项专家）──',
    EXPERT_OUTPUT_DISCIPLINE,
    '',
    '── 研判推理纪律（始终生效）──',
    REASONING_DISCIPLINE,
    '',
    '── 通用研判纪律（始终生效）──',
    GENERAL_ANALYSIS_DISCIPLINE,
  ].join('\n')
}
