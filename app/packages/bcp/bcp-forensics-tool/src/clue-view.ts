/**
 * Projection from the data service's clue read model onto the tool contract.
 *
 * The engine stores presentation extras in the clue's JSON column (`level`,
 * `anchor`, `grade`, `category`, `from`, `ai_model`, …) and merges them back on
 * read. That read model feeds the UI directly, but it is wider than the schema
 * a tool may return — and the tool schema is closed, so passing it through made
 * every `bcp_query_clues` reply fail output validation with
 * `"value" must match exactly one oneOf branch (matched 0)`. The model then
 * retried with other filters and never saw a single clue.
 *
 * The fix is a whitelist: only declared fields cross the model boundary, with
 * types normalized so a `null` column or an unknown status cannot fail
 * validation either. Anything dropped here is UI-only data the agent has no use
 * for; if the model ever needs one, declare it in `CLUE_SCHEMA` and add it here
 * in the same change.
 */

import type { ClueRecord, ClueStatus } from '@deepseek-ai/dsh-bcp-data-service'
import { CLUE_STATUS } from './schema.ts'

/**
 * Normalize one stored clue to the declared tool shape.
 * @param clue - clue exactly as the data service returns it.
 * @returns the same clue with undeclared keys dropped and types coerced.
 */
export function toolClue(clue: ClueRecord): ClueRecord {
  const status = (CLUE_STATUS as readonly string[]).includes(clue.status)
    ? clue.status
    : 'draft'
  const out: ClueRecord = {
    id: Number(clue.id) || 0,
    direction: typeof clue.direction === 'string' ? clue.direction : '',
    type: typeof clue.type === 'string' ? clue.type : '',
    evidence: typeof clue.evidence === 'string' ? clue.evidence : '',
    source: typeof clue.source === 'string' ? clue.source : '',
    record_ids: Array.isArray(clue.record_ids) ? clue.record_ids.map(String) : [],
    evidence_grade: typeof clue.evidence_grade === 'string' ? clue.evidence_grade : '',
    evidence_reliability: typeof clue.evidence_reliability === 'string' ? clue.evidence_reliability : '',
    status: status as ClueStatus,
    seq: Number(clue.seq) || 0,
    created_at: typeof clue.created_at === 'string' ? clue.created_at : '',
  }
  // Optional fields stay absent rather than empty: the schema declares them, and
  // an empty string reads as "the analyzer found nothing" instead of "unknown".
  if (typeof clue.time === 'string' && clue.time.length > 0) out.time = clue.time
  if (typeof clue.reasoning === 'string' && clue.reasoning.length > 0) out.reasoning = clue.reasoning
  if (typeof clue.advice === 'string' && clue.advice.length > 0) out.advice = clue.advice
  if (Array.isArray(clue.corroborated_by) && clue.corroborated_by.length > 0) {
    out.corroborated_by = clue.corroborated_by.map(String)
  }
  // Set only by a merged (串并案) read: which package stores this clue. Without
  // it the model cannot tell libraries apart, and a follow-up save would file
  // the review in the wrong 检材.
  if (typeof clue.task_id === 'string' && clue.task_id.length > 0) out.task_id = clue.task_id
  // Which analysis run produced it, so the Agent can tell its own conclusions
  // from the clues that were already in the library before this run started.
  if (typeof clue.session_id === 'string' && clue.session_id.length > 0) {
    out.session_id = clue.session_id
  }
  // 线索要素（价值重构）：三底线 + 四加分 + narrative。有则透传，空不占位。
  const loose = clue as unknown as Record<string, unknown>
  for (const key of ['who', 'what', 'violation', 'when', 'where',
    'with_whom', 'how', 'narrative', 'suspicion'] as const) {
    const value = loose[key]
    if (typeof value === 'string' && value.length > 0) {
      ;(out as unknown as Record<string, unknown>)[key] = value
    }
  }
  // 五维分级 + 质量标记 + 事件簇键（闸门1/2 下沉到 storage 后每条都算得出，
  // 但存量旧库与异常路径可能缺）——有则透传，缺不占位，与要素字段同口径。
  if (typeof loose.quality_grade === 'string' && loose.quality_grade.length > 0) {
    out.quality_grade = loose.quality_grade
  }
  if (typeof loose.quality_score === 'number' && Number.isFinite(loose.quality_score)) {
    out.quality_score = loose.quality_score
  }
  if (Array.isArray(loose.quality_flags) && loose.quality_flags.length > 0) {
    out.quality_flags = loose.quality_flags.map(String)
  }
  if (typeof loose.cluster_key === 'string' && loose.cluster_key.length > 0) {
    out.cluster_key = loose.cluster_key
  }
  if (typeof loose.dup_of === 'number' && Number.isFinite(loose.dup_of)) {
    out.dup_of = loose.dup_of
  }
  // 缺失要素 + 事实/推断（二期：Agent 定向补证）。有则透传，缺不占位。
  if (Array.isArray(loose.missing_elements) && loose.missing_elements.length > 0) {
    out.missing_elements = loose.missing_elements.map(String)
  }
  if (typeof loose.claim_type === 'string' && loose.claim_type.length > 0) {
    out.claim_type = loose.claim_type
  }
  return out
}
