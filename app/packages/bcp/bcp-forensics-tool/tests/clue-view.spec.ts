/**
 * Regression guard for the model-facing output contract.
 *
 * The data service's clue read model carries UI-only extras (`level`, `anchor`,
 * `grade`, `category`, `from`, `evidence_flags`, …) merged out of the clue's
 * JSON column. Tool schemas are closed, so letting those through made every
 * `bcp_query_clues` reply fail validation with
 * `"value" must match exactly one oneOf branch (matched 0)` — the investigator
 * saw a wall of red tool errors and the agent never read a single clue.
 *
 * These cases pin the two properties that keep that from coming back: the raw
 * read model really is invalid against the schema, and the projected one is
 * valid for every shape the engine can produce.
 */
import { describe, expect, it } from 'vitest'
import { validateJsonSchemaValue } from '../../../core/tools/src/json-schema.ts'
import { CLUE_PAGE_OUTPUT_SCHEMA } from '../src/schema.ts'
import { toolClue } from '../src/clue-view.ts'

/** The schemas are `as const`; the validator takes the mutable node type. */
const validate = (schema: unknown, value: unknown): string[] =>
  validateJsonSchemaValue(schema as Parameters<typeof validateJsonSchemaValue>[0], value)

/** One clue exactly as the engine returns it, extras included. */
const STORED_CLUE = {
  id: 136,
  direction: '涉诈话术与资金流向排查',
  type: '涉诈话术（虚假购物/刷单客服引流）',
  evidence: '[原文](bcp://137-078172435/0/23#b3496873) 加我领券',
  source: '020500 App 聊天消息记录',
  record_ids: ['137-078172435/0/23#b3496873'],
  evidence_grade: '高可信',
  evidence_reliability: 'anchored',
  status: 'draft',
  seq: 0,
  created_at: '2026-10-22 16:39:21',
  time: '2025-05-24 10:14:06',
  // The fields the engine merges back but the tool contract does not declare.
  level: '疑似',
  anchor: '0/23',
  grade: 'A',
  category: '涉诈话术',
  from: 'ai-ask',
  ai_model: 'deepseek-v4-flash',
  cross_refs: ['020600', '020500'],
  evidence_flags: { contradicted: false },
}

describe('bcp_query_clues output contract', () => {
  it('rejects the raw read model, which is what broke the panel', () => {
    const page = { total: 1, clues: [STORED_CLUE] }
    expect(validate(CLUE_PAGE_OUTPUT_SCHEMA, page)).not.toEqual([])
  })

  it('accepts the projected page', () => {
    const page = { total: 1, clues: [toolClue(STORED_CLUE as never)] }
    expect(validate(CLUE_PAGE_OUTPUT_SCHEMA, page)).toEqual([])
  })

  it('keeps undeclared keys out entirely', () => {
    const projected = toolClue(STORED_CLUE as never)
    for (const key of ['level', 'anchor', 'grade', 'category', 'from', 'ai_model', 'cross_refs', 'evidence_flags']) {
      expect(key in projected).toBe(false)
    }
  })

  it('survives empty columns and an unknown review state', () => {
    const thin = {
      ...STORED_CLUE,
      source: null,
      evidence_grade: null,
      status: null,
      seq: null,
      record_ids: null,
      created_at: null,
      time: '',
    }
    const page = { total: 1, clues: [toolClue(thin as never)] }
    expect(validate(CLUE_PAGE_OUTPUT_SCHEMA, page)).toEqual([])
  })
})

