/**
 * One-shot OpenAI-compatible chat call used by the AI knowledge-ingest
 * wizard (`POST /bcp/api/experts/derive`).
 *
 * The endpoint is ALWAYS the deployment's own chat route (`seats.baseRoute`,
 * assembled from the service env in routes.ts) — never a client-supplied
 * URL. That keeps the SSRF surface identical to the main chat engine: the
 * base URL is admin config, the API key lives in `process.env[keyEnv]` and
 * never reaches the browser.
 *
 * The call is best-effort: a busy/offline model endpoint returns a friendly
 * `{ error }` and the wizard falls back to manual entry editing.
 * @module @deepseek-ai/dsh-bcp-data-service/llm
 */

import { KNOWLEDGE_LIMITS, KNOWLEDGE_TYPES, type KnowledgeEntryType } from './experts'

/** Chat route picked from the service seats (same shape as AccountSeats.baseRoute). */
export interface ChatRoute {
  baseUrl: string
  model: string
  /**
   * Env var holding the API key for the env-based fallback route. Unused
   * when {@link ChatRoute.apiKey} carries the key directly (admin profile).
   */
  keyEnv?: string
  /**
   * Cleartext key straight from an admin model profile (ModelConfigStore).
   * Present → it wins over `process.env[keyEnv]`; keeps "switch the model in
   * the admin UI" effective for derivation without a service restart.
   */
  apiKey?: string
}

/** Client-provided context for the derivation run. */
export interface DeriveInput {
  /** Session transcript (last messages joined by the caller, ≤ 8k chars here). */
  transcript: string
  /** Existing entry keys (type+title) so the model avoids dupes up front. */
  existing: { type: string; title: string }[]
  /** Optional extra instruction from the user ("重点看话术套路"). */
  instruction?: string
}

/** A normalized candidate — already shaped like a KnowledgeEntry minus id/dates/source. */
export interface DerivedCandidate {
  type: KnowledgeEntryType
  title: string
  content: string
  tags: string[]
  /**
   * Short quote from the transcript that backs this entry ("为什么提取这条").
   * Best-effort: the model may omit it, in which case the UI shows nothing.
   */
  evidence?: string
}

export type DeriveResult = { candidates: DerivedCandidate[] } | { error: string }

/** Hard budget for the one-shot derivation call. */
const DERIVE_TIMEOUT_MS = 60_000

/** Transcript fed to the model is capped so the prompt stays bounded. */
const TRANSCRIPT_CAP = 8_000

/** Per-entry content cap for AI output (store allows 2000, derivation stays terse). */
const DERIVED_CONTENT_CAP = 500

/** Strip ```json fences / stray prose and pull the outermost JSON value. */
function parseModelJson(text: string): unknown {
  let body = text.trim()
  const fence = body.match(/```(?:json)?\s*([\s\S]*?)```/u)
  if (fence?.[1] !== undefined) body = fence[1].trim()
  const start = Math.min(...['{', '['].map((ch) => {
    const at = body.indexOf(ch)
    return at < 0 ? Number.POSITIVE_INFINITY : at
  }))
  const end = Math.max(body.lastIndexOf('}'), body.lastIndexOf(']'))
  if (!Number.isFinite(start) || end <= start) return undefined
  try {
    return JSON.parse(body.slice(start, end + 1))
  } catch {
    return undefined
  }
}

function normalizeCandidate(raw: unknown): DerivedCandidate | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  const rawType = typeof record.type === 'string' ? record.type : 'other'
  const type = (KNOWLEDGE_TYPES as readonly string[]).includes(rawType) ? rawType as KnowledgeEntryType : 'other'
  const title = typeof record.title === 'string' ? record.title.trim() : ''
  const content = typeof record.content === 'string' ? record.content.trim() : ''
  if (title.length === 0 || content.length === 0) return undefined
  const tags = Array.isArray(record.tags)
    ? record.tags
      .filter((tag): tag is string => typeof tag === 'string')
      .map(tag => tag.trim())
      .filter(tag => tag.length > 0)
      .slice(0, 8)
    : []
  // Evidence quote: optional, capped, shown in the confirm step so the
  // analyst can see where each candidate came from.
  const evidence = typeof record.evidence === 'string' && record.evidence.trim().length > 0
    ? record.evidence.trim().slice(0, 120)
    : undefined
  return {
    type,
    title: title.slice(0, KNOWLEDGE_LIMITS.titleLength),
    content: content.slice(0, DERIVED_CONTENT_CAP),
    tags,
    ...(evidence !== undefined ? { evidence } : {}),
  }
}

const TYPE_GUIDE = [
  '- slang: 黑话/暗语/行话术语（含含义解释）',
  '- clueType: 新识别的犯罪线索类型或特征模式',
  '- methodology: 分析思路、研判方法、办案流程经验',
  '- discipline: 输出规范、研判纪律、易错点提醒',
  '- other: 不宜归入以上四类的知识',
].join('\n')

/** Build the derivation prompt: fixed schema, dedupe list, capped transcript. */
function buildPrompt(input: DeriveInput): string {
  const existing = input.existing.length > 0
    ? `【该专家已有知识条目（type::title），禁止重复】\n${input.existing.map(item => `- ${item.type}::${item.title}`).join('\n')}\n`
    : ''
  const instruction = input.instruction !== undefined && input.instruction.trim().length > 0
    ? `\n【用户补充要求】${input.instruction.trim().slice(0, 200)}\n`
    : ''
  return [
    '你是公安反诈/涉网犯罪研判知识库的整理助手。下面是一段案件分析/BCP 包研判的会话记录。',
    '请从中提炼值得沉淀为专家知识库条目的新增知识（新的分析思路、黑话术语、犯罪线索类型、纪律提醒等）。',
    '',
    '要求：',
    '1. 只提炼记录中真实出现、且已有条目未覆盖的知识；没有新增就返回空数组。',
    `2. 每条 content 用简体中文写 1-3 句话（不超过 ${DERIVED_CONTENT_CAP} 字），自包含、可直接指导研判。`,
    '3. type 只能是 slang/clueType/methodology/discipline/other 之一，分类参考：',
    TYPE_GUIDE,
    `4. 最多输出 ${KNOWLEDGE_LIMITS.ingestBatch} 条；tags 每条不超过 8 个短标签。`,
    '5. 每条附 evidence：从记录中摘一句能支撑该条目的原话（不超过 120 字，没有就省略该字段）。',
    '6. 只输出 JSON，不要任何解释或 markdown 围栏，格式：',
    '   {"entries":[{"type":"...","title":"...","content":"...","tags":["..."],"evidence":"..."}]}',
    '',
    instruction,
    existing,
    `【会话记录（可截断）】\n${input.transcript.slice(0, TRANSCRIPT_CAP)}`,
  ].join('\n')
}

/** One-shot derivation call. Never throws — all failures come back as `{ error }`. */
export async function deriveKnowledgeCandidates(route: ChatRoute, input: DeriveInput): Promise<DeriveResult> {
  // Key resolution: admin profile key first, then the launch env. An empty
  // key used to be sent as a headerless request (upstream 401 riddles);
  // now it fails fast with the fix spelled out.
  const keyEnv = route.keyEnv ?? 'DEEPSEEK_API_KEY'
  const apiKey = route.apiKey !== undefined && route.apiKey.trim().length > 0
    ? route.apiKey.trim()
    : process.env[keyEnv] ?? ''
  if (apiKey.length === 0) {
    return {
      error: `未配置模型 API Key：模型管理中没有默认分析模型，且环境变量 ${keyEnv} 为空。` +
        '请在「模型管理」添加并启用一个分析模型（设为默认），或在 config.cmd 配置 LLM_API_KEY 后重启服务',
    }
  }
  const transcript = input.transcript.trim()
  if (transcript.length === 0) return { error: '会话内容为空，无法归纳' }
  let url: URL
  try {
    url = new URL(`${route.baseUrl.replace(/\/+$/u, '')}/chat/completions`)
  } catch {
    return { error: '模型端点配置不合法' }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { error: '模型端点配置不合法' }
  const controller = new AbortController()
  const timer = setTimeout(() =>{  controller.abort() }, DERIVE_TIMEOUT_MS)
  try {
    const response = await fetch(url.toString(), {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: route.model,
        messages: [{ role: 'user', content: buildPrompt(input) }],
        stream: false,
        temperature: 0.2,
      }),
    })
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      return { error: `模型端点返回 HTTP ${response.status}${text.length > 0 ? `：${text.slice(0, 200)}` : ''}` }
    }
    const payload = await response.json().catch(() => undefined) as Record<string, unknown> | undefined
    const choices = Array.isArray(payload?.choices) ? payload.choices : []
    const message = choices.length > 0 ? (choices[0] as Record<string, unknown> | undefined)?.message : undefined
    const text = message !== null && typeof message === 'object' && typeof (message as Record<string, unknown>).content === 'string'
      ? (message as { content: string }).content
      : ''
    if (text.trim().length === 0) return { error: '模型未返回内容' }
    const parsed = parseModelJson(text)
    const container = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>).entries
      : parsed
    const rawEntries = Array.isArray(container) ? container : []
    const candidates = rawEntries
      .map(normalizeCandidate)
      .filter((item): item is DerivedCandidate => item !== undefined)
      .slice(0, KNOWLEDGE_LIMITS.ingestBatch)
    return { candidates }
  } catch (error: unknown) {
    const aborted = error instanceof Error && error.name === 'AbortError'
    return { error: aborted ? '模型响应超时（60 秒），请稍后重试或手动填写' : `模型调用失败：${error instanceof Error ? error.message : String(error)}` }
  } finally {
    clearTimeout(timer)
  }
}
