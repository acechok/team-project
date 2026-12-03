import { describe, expect, it } from 'vitest'
// Direct source import (same pattern as clue-view.spec.ts): tsconfig paths
// resolve workspace deps, so the helpers are exercised as the tool uses them.
import { coerceJsonArray, coerceNumberArray, coerceStringArray } from '../src/index.ts'

describe('coerceStringArray', () => {
  it('returns undefined for undefined / null / empty / blank strings', () => {
    expect(coerceStringArray(undefined)).toBeUndefined()
    expect(coerceStringArray(null)).toBeUndefined()
    expect(coerceStringArray('')).toBeUndefined()
    expect(coerceStringArray('   ')).toBeUndefined()
  })

  it('splits a raw string on common separators, trimming and dropping empties', () => {
    expect(coerceStringArray('a,b，c')).toEqual(['a', 'b', 'c'])
    expect(coerceStringArray('x;y\nz\tw')).toEqual(['x', 'y', 'z', 'w'])
    expect(coerceStringArray(' 昵称 , ,金额, ')).toEqual(['昵称', '金额'])
  })

  it('prefers a JSON array when the string parses to one of strings', () => {
    expect(coerceStringArray('["x","y"]')).toEqual(['x', 'y'])
  })

  it('treats a JSON value with non-string elements as a parse failure and falls back to split', () => {
    expect(coerceStringArray('[1,2]')).toEqual(['[1', '2]'])
  })

  it('passes an existing array through, mapping elements to strings and dropping empties', () => {
    expect(coerceStringArray(['a', 'b'])).toEqual(['a', 'b'])
    expect(coerceStringArray([1, 2])).toEqual(['1', '2'])
    expect(coerceStringArray([])).toEqual([])
  })

  it('wraps other scalars into a single-element array', () => {
    expect(coerceStringArray(42)).toEqual(['42'])
    expect(coerceStringArray(true)).toEqual(['true'])
  })
})

describe('coerceJsonArray', () => {
  it('returns undefined for undefined / null / empty string', () => {
    expect(coerceJsonArray(undefined)).toBeUndefined()
    expect(coerceJsonArray(null)).toBeUndefined()
    expect(coerceJsonArray('')).toBeUndefined()
  })

  it('accepts an existing array as-is', () => {
    const where = [{ column: '昵称', op: 'eq', value: 'x' }]
    expect(coerceJsonArray(where)).toEqual(where)
  })

  it('accepts a string that JSON.parse into an array (object conditions included)', () => {
    expect(coerceJsonArray('[{"column":"金额","op":"gt","value":100}]'))
      .toEqual([{ column: '金额', op: 'gt', value: 100 }])
  })

  it('splits plain separator text as a string-element fallback', () => {
    expect(coerceJsonArray('a,b')).toEqual(['a', 'b'])
  })

  it('returns undefined when structured text fails to parse, so the schema reports the original error', () => {
    expect(coerceJsonArray('{column: 金额')).toBeUndefined()
    expect(coerceJsonArray('[{"a":1}')).toBeUndefined()
  })

  it('returns undefined when JSON.parse yields a non-array scalar', () => {
    expect(coerceJsonArray('"just a string"')).toBeUndefined()
  })

  it('wraps other scalars into a single-element array', () => {
    expect(coerceJsonArray(7)).toEqual([7])
  })
})

describe('coerceNumberArray', () => {
  it('passes an intact number array through untouched', () => {
    expect(coerceNumberArray([3, 1, 4])).toEqual([3, 1, 4])
  })

  it('parses raw id strings into numbers', () => {
    expect(coerceNumberArray('12, 15')).toEqual([12, 15])
    expect(coerceNumberArray('[12,15]')).toEqual([12, 15])
  })

  it('returns undefined when any part is not a finite number, so the original value is kept for the schema', () => {
    expect(coerceNumberArray('12,abc')).toBeUndefined()
  })

  it('returns undefined for undefined / null / empty', () => {
    expect(coerceNumberArray(undefined)).toBeUndefined()
    expect(coerceNumberArray(null)).toBeUndefined()
    expect(coerceNumberArray('')).toBeUndefined()
  })
})
