/**
 * AI knowledge-ingest wizard (plan 2026-12, step ②③ of the expert iteration
 * loop): three steps — source confirmation → candidate review → ingest result.
 *
 * Opened from two entry points that share this component:
 * - the Experts admin panel button (no session context; user pastes text);
 * - the ExpertChip conversation menu (session + case ids and the recent
 *   transcript arrive pre-filled).
 *
 * Step 1 posts `/bcp/api/experts/derive` (one-shot server-side LLM call, the
 * endpoint is the deployment's own chat route). Step 2 lets the user tick,
 * retype, re-type and re-classify each candidate before posting
 * `/bcp/api/experts/ingest`; type+title duplicates come back and the wizard
 * returns to step 2 with those cards flagged instead of failing. Every
 * ingested entry carries `{caseId, sessionId}` provenance for traceability.
 * @module @deepseek-ai/dsh-client-ui-forensics-nav/ingest-wizard
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import type { ForensicsLocaleKey } from './locales.ts'

/** Expert row as returned by `GET /bcp/api/experts` (subset the wizard needs). */
interface ExpertRow {
  id: string
  name: string
  builtin: boolean
}

/** Knowledge entry type union — mirrors the server's KnowledgeEntryType. */
type KnowledgeType = 'slang' | 'clueType' | 'methodology' | 'discipline' | 'other'

/** One editable candidate card in step 2. */
interface CandidateDraft {
  key: string
  included: boolean
  conflict: boolean
  type: KnowledgeType
  title: string
  content: string
  tags: string[]
  /** Short quote from the transcript backing this candidate (traceability). */
  evidence?: string
}

export interface IngestWizardProps {
  open: boolean
  onClose: () => void
  /** locale face shared with the rest of the forensics surfaces. */
  t: (key: ForensicsLocaleKey) => string
  /** Conversation the wizard was opened from (provenance only, may be absent). */
  sessionId?: string
  /** Case under analysis (provenance only, may be absent). */
  caseId?: string
  /** Recent conversation text pre-extracted by the chip; editable in step 1. */
  transcript?: string
  /** Pre-select this expert when it exists (chip entry already knows the bound expert). */
  initialExpertId?: string
  /** One-click mode: skip step 1 and start AI distilling as soon as data is seeded. */
  autoRunDerive?: boolean
}

const KNOWLEDGE_TYPE_OPTIONS: ReadonlyArray<{ value: KnowledgeType, zh: string }> = [
  { value: 'slang', zh: '黑话/术语' },
  { value: 'clueType', zh: '线索类型' },
  { value: 'methodology', zh: '分析方法' },
  { value: 'discipline', zh: '纪律提醒' },
  { value: 'other', zh: '其他' },
]

const TRANSCRIPT_PRELOAD_CAP = 12_000

async function callApi(path: string, init?: RequestInit): Promise<Record<string, unknown>> {
  const response = await fetch(path, {
    headers: { 'content-type': 'application/json', accept: 'application/json', ...(init?.headers ?? {}) },
    ...init,
  })
  const payload = await response.json().catch(() => ({})) as Record<string, unknown>
  if (!response.ok || payload.error !== undefined) {
    const error = payload.error as { message?: string } | undefined
    throw new Error(error?.message ?? `HTTP ${response.status}`)
  }
  return payload
}

const post = (path: string, body: unknown): Promise<Record<string, unknown>> =>
  callApi(path, { method: 'POST', body: JSON.stringify(body ?? {}) })

const overlayStyle: React.CSSProperties = {
  position: 'fixed', inset: 0, zIndex: 900, background: 'rgba(0,0,0,.4)',
  display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24,
}
const cardStyle: React.CSSProperties = {
  width: 'min(720px, 94vw)', maxHeight: '86vh', boxSizing: 'border-box', overflow: 'auto', background: 'var(--bg-primary,#fff)',
  color: 'var(--fg-primary,#111)', borderRadius: 12, boxShadow: '0 18px 48px rgba(0,0,0,.25)',
  padding: '22px 24px', display: 'flex', flexDirection: 'column', gap: 14,
}
const inputStyle: React.CSSProperties = {
  border: '1px solid var(--border-default,rgba(0,0,0,.16))', borderRadius: 8, boxSizing: 'border-box',
  padding: '7px 10px', fontSize: 13, outline: 'none', background: 'transparent', color: 'inherit', width: '100%',
}
const primaryButton: React.CSSProperties = {
  height: 32, border: 'none', borderRadius: 8, padding: '0 16px', fontSize: 13,
  background: 'var(--accent,#2563eb)', color: '#fff', cursor: 'pointer', whiteSpace: 'nowrap',
}
const ghostButton: React.CSSProperties = {
  height: 30, border: '1px solid var(--border-default,rgba(0,0,0,.2))', borderRadius: 8,
  padding: '0 12px', fontSize: 12, background: 'transparent', color: 'inherit', cursor: 'pointer', whiteSpace: 'nowrap',
}
const labelStyle: React.CSSProperties = { fontSize: 12, fontWeight: 600, color: 'var(--fg-secondary,#6b7280)' }
const cardBorderStyle: React.CSSProperties = {
  border: '1px solid var(--border-default,rgba(0,0,0,.14))', borderRadius: 10, padding: 12,
  display: 'flex', flexDirection: 'column', gap: 8,
}

function normalizeTags(value: string): string[] {
  return value
    .split(/[,,、;;\s]+/u)
    .map(tag => tag.trim())
    .filter(tag => tag.length > 0)
    .slice(0, 8)
}

/** Distill-knowledge wizard (see module docs for the step contract). */
export function IngestWizard(props: IngestWizardProps): ReactNode {
  const { open, onClose, t } = props
  const [step, setStep] = useState<'source' | 'review' | 'done'>('source')
  const [experts, setExperts] = useState<ExpertRow[]>([])
  const [expertId, setExpertId] = useState('')
  const [transcript, setTranscript] = useState('')
  const [instruction, setInstruction] = useState('')
  const [candidates, setCandidates] = useState<CandidateDraft[]>([])
  const [addedCount, setAddedCount] = useState(0)
  const [busy, setBusy] = useState<'derive' | 'ingest' | undefined>(undefined)
  const [error, setError] = useState('')
  const [tagDraft, setTagDraft] = useState<Record<string, string>>({})

  // Reset whenever the sheet reopens; re-seed the transcript from the entry point.
  useEffect(() => {
    if (!open) return
    setStep('source')
    setExperts([])
    const seed = (props.transcript ?? '').slice(0, TRANSCRIPT_PRELOAD_CAP)
    setTranscript(seed)
    setExpertId(props.initialExpertId ?? '')
    setInstruction('')
    setCandidates([])
    setAddedCount(0)
    setError('')
    setTagDraft({})
    void callApi('/bcp/api/experts')
      .then(payload => {
        const rows = Array.isArray(payload['experts']) ? payload['experts'] as ExpertRow[] : []
        setExperts(rows)
        const preferred = props.initialExpertId !== undefined && rows.some(row => row.id === props.initialExpertId)
          ? props.initialExpertId
          : rows[0]?.id ?? ''
        setExpertId(preferred)
        // One-click entry: jump straight into AI distilling with the seeded source.
        if (props.autoRunDerive && preferred.length > 0 && seed.trim().length > 0) {
          void runDerive(preferred, seed)
        }
      })
      .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason)))
  }, [open, props.transcript, props.initialExpertId, props.autoRunDerive])

  const included = useMemo(() => candidates.filter(item => item.included), [candidates])
  const conflictCount = useMemo(() => candidates.filter(item => item.conflict).length, [candidates])
  const transcriptTruncated = useMemo(() => (props.transcript?.length ?? 0) > TRANSCRIPT_PRELOAD_CAP, [props.transcript])

  const patchCandidate = (key: string, patch: Partial<CandidateDraft>): void => {
    setCandidates(list => list.map(item => {
      if (item.key !== key) return item
      const next = { ...item, ...patch }
      // Editing a card clears its conflict flag: the user addressed the dupe.
      return item.conflict && patch.title !== undefined && patch.title.trim() !== item.title.trim()
        ? { ...next, conflict: false }
        : next
    }))
  }

  const addManual = (): void => {
    setCandidates(list => [...list, {
      key: `manual-${Date.now()}-${list.length}`,
      included: true, conflict: false, type: 'other', title: '', content: '', tags: [],
    }])
  }

  const runDerive = async (overrideExpertId?: string, overrideTranscript?: string): Promise<void> => {
    const expert = overrideExpertId ?? expertId
    const text = overrideTranscript ?? transcript
    if (expert.length === 0) { setError(t('ingestNeedExpert')); return }
    if (text.trim().length === 0) { setError(t('ingestNeedTranscript')); return }
    setBusy('derive'); setError('')
    try {
      const payload = await post('/bcp/api/experts/derive', {
        expertId: expert,
        transcript: text,
        ...(instruction.trim().length > 0 ? { instruction: instruction.trim() } : {}),
      })
      const raw = Array.isArray(payload['candidates']) ? payload['candidates'] : []
      const drafts: CandidateDraft[] = raw.map((item, index) => {
        const record = (item ?? {}) as Record<string, unknown>
        const type = typeof record['type'] === 'string' ? record['type'] as KnowledgeType : 'other'
        return {
          key: `ai-${Date.now()}-${index}`,
          included: true,
          conflict: false,
          type: KNOWLEDGE_TYPE_OPTIONS.some(option => option.value === type) ? type : 'other',
          title: typeof record['title'] === 'string' ? record['title'] : '',
          content: typeof record['content'] === 'string' ? record['content'] : '',
          tags: Array.isArray(record['tags'])
            ? (record['tags'] as unknown[]).filter((tag): tag is string => typeof tag === 'string').slice(0, 8)
            : [],
          evidence: typeof record['evidence'] === 'string' ? record['evidence'] : '',
        }
      })
      setCandidates(drafts)
      setStep('review')
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(undefined)
    }
  }

  const runIngest = async (): Promise<void> => {
    if (expertId.length === 0 || included.length === 0) return
    const valid = included.filter(item => item.title.trim().length > 0 && item.content.trim().length > 0)
    if (valid.length === 0) { setError(t('ingestNeedTranscript')); return }
    setBusy('ingest'); setError('')
    try {
      const payload = await post('/bcp/api/experts/ingest', {
        id: expertId,
        entries: valid.map(item => ({
          type: item.type,
          title: item.title.trim(),
          content: item.content.trim(),
          // Merge an unconfirmed tag draft so a typed-but-not-added tag is not lost.
          tags: [...new Set([...item.tags, ...normalizeTags(tagDraft[item.key] ?? '')])].slice(0, 8),
        })),
        source: {
          ...(props.caseId !== undefined && props.caseId.length > 0 ? { caseId: props.caseId } : {}),
          ...(props.sessionId !== undefined && props.sessionId.length > 0 ? { sessionId: props.sessionId } : {}),
          note: 'AI 归纳（经人工确认）',
        },
      })
      const added = Array.isArray(payload['added']) ? payload['added'] : []
      const duplicates = Array.isArray(payload['duplicates'])
        ? payload['duplicates'] as Array<{ title?: unknown }>
        : []
      setAddedCount(count => count + added.length)
      if (duplicates.length > 0) {
        // Keep the conflicting cards (flagged) so the user renames or unticks;
        // successful ones leave the list.
        const dupeTitles = new Set(duplicates.map(item => typeof item.title === 'string' ? item.title.trim().toLowerCase() : ''))
        setCandidates(list => list
          .filter(item => !item.included || dupeTitles.has(item.title.trim().toLowerCase()) || item.title.trim().length === 0)
          .map(item => dupeTitles.has(item.title.trim().toLowerCase()) ? { ...item, included: true, conflict: true } : item))
        return
      }
      setCandidates([])
      setStep('done')
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(undefined)
    }
  }

  if (!open) return null
  const steps: Array<{ id: 'source' | 'review' | 'done', label: string }> = [
    { id: 'source', label: t('ingestStepSource') },
    { id: 'review', label: t('ingestStepReview') },
    { id: 'done', label: t('ingestStepDone') },
  ]
  return (
    <div style={overlayStyle} onClick={onClose} role='presentation'>
      {/* stop propagation so clicking inside the card never closes the wizard */}
      <div style={cardStyle} onClick={event => event.stopPropagation()} role='dialog' aria-modal='true' aria-label={t('ingestTitle')}>
        <header style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
          <strong style={{ fontSize: 16 }}>{t('ingestTitle')}</strong>
          <button type='button' style={ghostButton} onClick={onClose}>{t('expertClose')}</button>
        </header>
        <div style={{ display: 'flex', gap: 8, fontSize: 12, color: 'var(--fg-secondary,#6b7280)' }}>
          {steps.map(item => (
            <span key={item.id} style={{
              padding: '3px 10px', borderRadius: 999,
              background: step === item.id ? 'var(--accent,#2563eb)' : 'transparent',
              color: step === item.id ? '#fff' : 'inherit',
              border: '1px solid var(--border-default,rgba(0,0,0,.14))',
            }}>{item.label}</span>
          ))}
        </div>
        {error.length > 0 && (
          <div role='alert' style={{ fontSize: 12, color: '#b91c1c', background: 'rgba(220,38,38,.08)', borderRadius: 8, padding: '8px 10px' }}>
            {error}
          </div>
        )}

        {step === 'source' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ fontSize: 12, color: 'var(--fg-secondary,#6b7280)', background: 'rgba(37,99,235,.06)', border: '1px solid rgba(37,99,235,.18)', borderRadius: 8, padding: '8px 10px', lineHeight: 1.6 }}>
              {t('ingestGuide')}
            </div>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span style={labelStyle}>{t('ingestExpert')}</span>
              <select style={inputStyle} value={expertId} onChange={event => setExpertId(event.target.value)}>
                {experts.length === 0 && <option value=''>…</option>}
                {experts.map(row => (
                  <option key={row.id} value={row.id}>{row.name}{row.builtin ? '（内置）' : ''}</option>
                ))}
              </select>
            </label>
            {(props.caseId !== undefined || props.sessionId !== undefined) && (
              <div style={{ fontSize: 12, color: 'var(--fg-secondary,#6b7280)' }}>
                {t('ingestSourceHint')}
                {props.caseId !== undefined && props.caseId.length > 0 ? ` · 案件 ${props.caseId}` : ''}
                {props.sessionId !== undefined && props.sessionId.length > 0 ? ` · 会话 ${props.sessionId.slice(0, 8)}` : ''}
              </div>
            )}
            <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span style={labelStyle}>
                {t('ingestTranscript')}
                {transcript.length > 0 && (
                  <span style={{ fontWeight: 400 }}>（{transcript.length} 字{transcriptTruncated ? ` · ${t('ingestTruncated')}` : ''}）</span>
                )}
              </span>
              <textarea
                style={{ ...inputStyle, minHeight: 180, resize: 'vertical', lineHeight: 1.5 }}
                value={transcript}
                placeholder={t('ingestTranscriptPlaceholder')}
                onChange={event => setTranscript(event.target.value)}
              />
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span style={labelStyle}>{t('ingestInstruction')}</span>
              <input
                style={inputStyle}
                value={instruction}
                placeholder={t('ingestInstructionPlaceholder')}
                onChange={event => setInstruction(event.target.value)}
              />
            </label>
            <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
              <button type='button' style={primaryButton} disabled={busy !== undefined} onClick={() => void runDerive()}>
                {busy === 'derive' ? t('ingestAiRunning') : t('ingestRunAi')}
              </button>
              <button
                type='button' style={ghostButton} disabled={busy !== undefined}
                onClick={() => { addManual(); setStep('review') }}
              >{t('ingestAddManually')}</button>
            </div>
          </div>
        )}

        {step === 'review' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {conflictCount > 0 && (
              <div style={{ fontSize: 12, color: '#b45309', background: 'rgba(217,119,6,.1)', borderRadius: 8, padding: '8px 10px' }}>
                {t('ingestConflictBanner')}（{conflictCount}）
              </div>
            )}
            {candidates.length === 0 && (
              <div style={{ fontSize: 13, color: 'var(--fg-secondary,#6b7280)' }}>{t('ingestEmptyCandidates')}</div>
            )}
            {candidates.map(item => (
              <div key={item.key} style={{ ...cardBorderStyle, borderColor: item.conflict ? 'rgba(217,119,6,.55)' : undefined }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 12 }}>
                    <input
                      type='checkbox'
                      checked={item.included}
                      onChange={event => patchCandidate(item.key, { included: event.target.checked })}
                    />
                    {t('ingestInclude')}
                  </label>
                  {item.conflict && <span style={{ fontSize: 11, color: '#b45309' }}>⚠</span>}
                  <select
                    style={{ ...inputStyle, width: 130 }}
                    value={item.type}
                    aria-label={t('ingestTypeLabel')}
                    onChange={event => patchCandidate(item.key, { type: event.target.value as KnowledgeType })}
                  >
                    {KNOWLEDGE_TYPE_OPTIONS.map(option => (
                      <option key={option.value} value={option.value}>{option.zh}</option>
                    ))}
                  </select>
                  <input
                    style={{ ...inputStyle, flex: 1 }}
                    value={item.title}
                    placeholder={t('ingestTitleLabel')}
                    aria-label={t('ingestTitleLabel')}
                    onChange={event => patchCandidate(item.key, { title: event.target.value })}
                  />
                  <button
                    type='button' style={ghostButton}
                    onClick={() => setCandidates(list => list.filter(other => other.key !== item.key))}
                  >×</button>
                </div>
                <textarea
                  style={{ ...inputStyle, minHeight: 64, resize: 'vertical', lineHeight: 1.5 }}
                  value={item.content}
                  placeholder={t('ingestContentLabel')}
                  aria-label={t('ingestContentLabel')}
                  onChange={event => patchCandidate(item.key, { content: event.target.value })}
                />
                {item.evidence !== undefined && item.evidence.length > 0 && (
                  <div style={{ fontSize: 11, color: 'var(--fg-secondary,#6b7280)', background: 'var(--bg-secondary,rgba(0,0,0,.04))', borderRadius: 6, padding: '5px 8px', lineHeight: 1.5 }}>
                    📎 {t('ingestEvidenceLabel')}：{item.evidence}
                  </div>
                )}
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  {item.tags.map(tag => (
                    <span
                      key={tag}
                      style={{ fontSize: 11, padding: '2px 8px', borderRadius: 999, background: 'var(--bg-secondary,rgba(0,0,0,.05))', cursor: 'pointer' }}
                      onClick={() => patchCandidate(item.key, { tags: item.tags.filter(other => other !== tag) })}
                      title={t('ingestTagsLabel')}
                    >{tag} ×</span>
                  ))}
                  <input
                    style={{ ...inputStyle, width: 160, height: 26, fontSize: 12 }}
                    value={tagDraft[item.key] ?? ''}
                    placeholder={t('ingestTagsLabel')}
                    onChange={event => setTagDraft(draft => ({ ...draft, [item.key]: event.target.value }))}
                    onKeyDown={event => {
                      if (event.key !== 'Enter') return
                      event.preventDefault()
                      const tags = normalizeTags(tagDraft[item.key] ?? '')
                      if (tags.length === 0) return
                      patchCandidate(item.key, { tags: [...new Set([...item.tags, ...tags])].slice(0, 8) })
                      setTagDraft(draft => ({ ...draft, [item.key]: '' }))
                    }}
                  />
                </div>
              </div>
            ))}
            <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
              <button
                type='button' style={primaryButton}
                disabled={busy !== undefined || included.length === 0}
                onClick={() => void runIngest()}
              >
                {busy === 'ingest' ? t('ingestSubmitting') : `${t('ingestSubmit')}（${included.length}）`}
              </button>
              <button type='button' style={ghostButton} disabled={busy !== undefined} onClick={() => { setStep('source') }}>
                {t('ingestBack')}
              </button>
              <button type='button' style={ghostButton} disabled={busy !== undefined} onClick={addManual}>
                {t('ingestAddEntry')}
              </button>
            </div>
          </div>
        )}

        {step === 'done' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12, alignItems: 'flex-start' }}>
            <div style={{ fontSize: 14 }}>
              ✓ {t('ingestDoneText')}：{addedCount} {t('expertKnowledgeCount')}
            </div>
            <div style={{ fontSize: 12, color: 'var(--fg-secondary,#6b7280)', background: 'rgba(22,163,74,.07)', border: '1px solid rgba(22,163,74,.25)', borderRadius: 8, padding: '8px 10px', lineHeight: 1.6 }}>
              {t('ingestDoneHint')}
            </div>
            <button type='button' style={primaryButton} onClick={onClose}>{t('expertClose')}</button>
          </div>
        )}
      </div>
    </div>
  )
}
