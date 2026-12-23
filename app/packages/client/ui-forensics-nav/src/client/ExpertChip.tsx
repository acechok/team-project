/**
 * ExpertChip — composer tool-row right seat (`conversation.input.right`).
 *
 * Renders the expert currently bound to this session as a small avatar
 * capsule; when nothing is bound it renders a subdued「选择专家」capsule that
 * opens the same picker (the entry stays discoverable so investigators can
 * find the knowledge-ingest flow). Clicking opens a small self-contained menu
 * to re-pick or unbind — same in-place, no-message semantics as the `/expert`
 * command. State follows `boundExpertOf` plus the in-process binding bus
 * (and cross-tab `storage` events), so the capsule stays in sync with
 * `/expert` selections.
 *
 * Quick prompts (C9): a bound expert's `quickPrompts` (≤4) render as chips
 * above the composer row; clicking one fills the composer draft in place
 * (never auto-sends). The row disappears with the binding.
 *
 * Knowledge-ingest surfaces:
 * - menu entry「沉淀本次研判经验」opens the wizard with step 1 pre-filled;
 * - one-click capsule「✨ 归纳本次」(bound + non-trivial transcript) jumps
 *   straight to AI distilling (`autoRunDerive`);
 * - L3 auto-distill: while an expert is bound, poll the transcript; on
 *   meaningful growth (≥200 chars, ≥400 total) and a 30-min per-session
 *   throttle, derive candidates into the server-side pending pool. Nothing
 *   reaches the knowledge base without manual confirmation.
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import {
  IconCheckOutlineRegular,
  IconChevronDownOutlineRegular,
  MenuSurface,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from 'react'
import { createPortal } from 'react-dom'
import { EXPERT_BINDING_KEY, bindExpertToSession, boundExpertOf, lastAnalysisCase, subscribeExpertBinding } from './agent.ts'
import { expertCatalogue, type ExpertRow } from './expertCommand.ts'
import { IngestWizard } from './IngestWizard.tsx'
import { NS } from './locales.ts'

/** Business face the slot machinery hands to the chip (per session). */
export interface ExpertChipInjected {
  /** Read the current binding (localStorage-backed, primitive-valued). */
  bound: () => string | undefined
  /** Re-render signal: in-process bus + cross-tab storage events. */
  subscribe: (listener: () => void) => () => void
  /** Expert catalogue (short cache shared with `/expert`). */
  catalogue: () => Promise<ExpertRow[]>
  /** Bind or unbind (undefined = back to general analysis). */
  bind: (expertId: string | undefined) => void
  /**
   * Recent conversation text (user/assistant messages only) for the AI
   * knowledge-ingest wizard; best-effort, empty when history is unreadable.
   */
  readTranscript: () => string
  /**
   * Fill the composer draft with one quick prompt (C9). Best-effort: a
   * non-retained session scope (composer torn down) resolves to false.
   */
  fillDraft: (text: string) => boolean
}

/** Session event entry shape we need for transcript extraction (loose view). */
interface SessionEntryLike {
  type?: string
  event?: { type?: string, data?: unknown }
}

/** Flatten a message payload (string or content-part array) into plain text. */
function messageText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((block) => {
    if (typeof block === 'string') return block
    const shaped = (block ?? {}) as { text?: unknown }
    return typeof shaped.text === 'string' ? shaped.text : ''
  }).join('')
}

/**
 * Flatten the session's visible user/assistant messages into one transcript
 * block, keeping the most recent tail (the derive prompt caps its input
 * anyway). Non-message events (tool calls, status ticks) are skipped.
 */
function extractTranscript(entries: readonly unknown[]): string {
  const lines: string[] = []
  for (const entry of entries) {
    const record = entry as SessionEntryLike
    if (record?.type !== 'event' || record.event === undefined) continue
    const event = record.event
    const data = (event.data ?? {}) as { content?: unknown }
    if (event.type === 'user/message') {
      const text = messageText(data.content)
      if (text.trim().length > 0) lines.push(`用户：${text}`)
      continue
    }
    if (event.type === 'assistant/message') {
      const text = messageText(data.content)
      if (text.trim().length > 0) lines.push(`助手：${text}`)
    }
  }
  return lines.join('\n').slice(-12_000)
}

/** POST JSON and unwrap `{error:{message}}` into a thrown Error. */
async function postJson(path: string, body: unknown): Promise<Record<string, unknown>> {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(body ?? {}),
  })
  const payload = await response.json().catch(() => ({}) as Record<string, unknown>) as Record<string, unknown>
  if (!response.ok || payload.error !== undefined) {
    const error = payload.error as { message?: string } | undefined
    throw new Error(error?.message ?? `HTTP ${response.status}`)
  }
  return payload
}

type ExpertChipProps = ExpertChipInjected
  & PropsLocale<typeof NS>
  & Pick<PropsRuntime<'conversation.input.right'>, 'sessionId'>

const VIEW_MARGIN = 12
const MEASURE_STYLE: CSSProperties = { visibility: 'hidden' }

const styles = {
  root: {
    position: 'relative',
    display: 'inline-flex',
    flexShrink: 0,
  } satisfies CSSProperties,
  trigger: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    maxWidth: 200,
    height: 28,
    padding: '0 8px 0 4px',
    border: 'none',
    borderRadius: 'var(--dsw-radius-sm)',
    background: 'transparent',
    color: 'var(--dsw-alias-label-primary)',
    font: 'inherit',
    fontSize: 12,
    lineHeight: '16px',
    cursor: 'pointer',
  } satisfies CSSProperties,
  avatar: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 20,
    height: 20,
    flexShrink: 0,
    borderRadius: '50%',
    background: 'var(--dsw-alias-state-business-primary)',
    color: '#fff',
    fontSize: 12,
    fontWeight: 600,
    lineHeight: '20px',
    userSelect: 'none',
  } satisfies CSSProperties,
  chevron: {
    width: 12,
    height: 12,
    flexShrink: 0,
    color: 'var(--dsw-alias-label-tertiary)',
    transition: 'transform var(--dsw-motion-fast, 150ms) ease',
  } satisfies CSSProperties,
  menu: {
    // MenuSurface defaults to position:relative for in-flow use; the portal
    // placement below speaks in viewport coordinates, so pin it fixed.
    position: 'fixed',
    display: 'flex',
    flexDirection: 'column',
    gap: 4,
    width: 280,
    maxHeight: 320,
    padding: 8,
    overflow: 'auto',
    zIndex: 1100,
  } satisfies CSSProperties,
  option: {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    width: '100%',
    padding: '6px 8px',
    border: 'none',
    borderRadius: 'var(--dsw-radius-sm)',
    background: 'transparent',
    color: 'var(--dsw-alias-label-primary)',
    font: 'inherit',
    textAlign: 'left',
    cursor: 'pointer',
  } satisfies CSSProperties,
  optionActive: {
    background: 'var(--dsw-alias-interactive-bg-hover)',
  } satisfies CSSProperties,
  optionCopy: {
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
    minWidth: 0,
    flex: 1,
  } satisfies CSSProperties,
  optionName: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    fontSize: 13,
    lineHeight: '18px',
    fontWeight: 500,
    overflow: 'hidden',
    whiteSpace: 'nowrap',
    textOverflow: 'ellipsis',
  } satisfies CSSProperties,
  optionDetail: {
    fontSize: 12,
    lineHeight: '16px',
    color: 'var(--dsw-alias-label-secondary)',
    overflow: 'hidden',
    whiteSpace: 'nowrap',
    textOverflow: 'ellipsis',
  } satisfies CSSProperties,
  badge: {
    flexShrink: 0,
    padding: '0 4px',
    borderRadius: 'var(--dsw-radius-sm)',
    background: 'var(--dsw-alias-interactive-bg-hover)',
    color: 'var(--dsw-alias-label-secondary)',
    fontSize: 11,
    lineHeight: '16px',
  } satisfies CSSProperties,
  check: {
    display: 'inline-flex',
    width: 16,
    height: 16,
    flexShrink: 0,
    color: 'var(--dsw-alias-label-primary)',
  } satisfies CSSProperties,
  empty: {
    padding: '12px 8px',
    color: 'var(--dsw-alias-label-tertiary)',
    fontSize: 12,
    lineHeight: '18px',
  } satisfies CSSProperties,
  quick: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    height: 24,
    marginLeft: 6,
    padding: '0 10px',
    border: 'none',
    borderRadius: 999,
    background: 'var(--dsw-alias-state-business-primary)',
    color: '#fff',
    font: 'inherit',
    fontSize: 12,
    lineHeight: '16px',
    cursor: 'pointer',
    whiteSpace: 'nowrap',
    flexShrink: 0,
  } satisfies CSSProperties,
  dot: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    minWidth: 16,
    height: 16,
    padding: '0 4px',
    borderRadius: 999,
    background: '#d97706',
    color: '#fff',
    fontSize: 10,
    lineHeight: '16px',
    flexShrink: 0,
  } satisfies CSSProperties,
  avatarSuggest: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 20,
    height: 20,
    flexShrink: 0,
    borderRadius: '50%',
    background: 'transparent',
    border: '1px dashed var(--dsw-alias-label-tertiary)',
    color: 'var(--dsw-alias-label-tertiary)',
    fontSize: 12,
    lineHeight: '18px',
    userSelect: 'none',
  } satisfies CSSProperties,
  // C9 快捷指令：chip 绝对定位悬浮在工具行上方（root 是 position:relative），
  // 第 N 枚向下错开 30px 形成纵向队列；不挤占工具行布局。
  quickChip: {
    position: 'absolute',
    bottom: '100%',
    left: 0,
    zIndex: 5,
    display: 'inline-flex',
    alignItems: 'center',
    maxWidth: 420,
    height: 24,
    padding: '0 10px',
    border: '1px solid var(--dsw-alias-line-secondary, rgba(0,0,0,.12))',
    borderRadius: 999,
    background: 'var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.04))',
    color: 'var(--dsw-alias-label-secondary)',
    font: 'inherit',
    fontSize: 12,
    lineHeight: '16px',
    cursor: 'pointer',
    overflow: 'hidden',
    whiteSpace: 'nowrap',
    textOverflow: 'ellipsis',
  } satisfies CSSProperties,
} as const

/** Register the expert capsule into the composer tool-row right seat. */
export function registerExpertChip(ctx: ClientContext): void {
  ctx.inject(['slots'], (scope: ClientContext) => {
    scope.slots.inject('conversation.input.right', () => scope.slots.register({
      name: 'conversation.input.right',
      id: 'forensics-expert-chip',
      locale: NS,
      inject: (sessionId: SessionId): ExpertChipInjected => ({
        bound: () => boundExpertOf(sessionId),
        subscribe: (listener: () => void): (() => void) => {
          const offBus = subscribeExpertBinding(listener)
          const onStorage = (event: StorageEvent): void => {
            if (event.key === EXPERT_BINDING_KEY + String(sessionId)) listener()
          }
          window.addEventListener('storage', onStorage)
          return () => {
            offBus()
            window.removeEventListener('storage', onStorage)
          }
        },
        catalogue: () => expertCatalogue(),
        bind: expertId => bindExpertToSession(sessionId, expertId),
        readTranscript: (): string => {
          try {
            // The conversation event window lives on the binding itself
            // (SessionBinding.eventSource), not on the session face.
            const binding = scope.sessions?.binding(sessionId)
            const eventSource = binding?.eventSource as {
              getSnapshot?: () => { entries?: readonly unknown[] }
            } | undefined
            return extractTranscript(eventSource?.getSnapshot?.().entries ?? [])
          } catch {
            return ''
          }
        },
        fillDraft: (text: string): boolean => {
          try {
            // The composer draft lives on the conversation service's per-session
            // input facade; resolve through the retained session binding.
            const binding = scope.sessions?.binding(sessionId)
            if (binding === undefined) return false
            scope.conversation.input.for(binding.ctx).setDraft(text)
            return true
          } catch {
            return false
          }
        },
      }),
    }, ExpertChip))
  })
}

/** Avatar capsule for the bound expert; hidden when none is bound. */
export function ExpertChip({ bound, subscribe, catalogue, bind, readTranscript, fillDraft, sessionId, t }: ExpertChipProps) {
  const id = useId()
  const current = useSyncExternalStore(subscribe, bound, bound)
  const [rows, setRows] = useState<readonly ExpertRow[]>([])
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState<CSSProperties | undefined>(undefined)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const catalogueRef = useRef(catalogue)
  useLayoutEffect(() => { catalogueRef.current = catalogue })
  // AI 归纳向导：打开那一刻定格 transcript 与案件来源，避免后续重渲染重置。
  // expertId 预选绑定专家；autoRun=true 时直达 AI 提炼（一键归纳入口）。
  const [wizard, setWizard] = useState<{
    open: boolean, transcript: string, caseId?: string, expertId?: string, autoRun?: boolean,
  }>({ open: false, transcript: '' })
  const wizardRef = useRef(wizard)
  useLayoutEffect(() => { wizardRef.current = wizard }, [wizard])
  const rowsRef = useRef<readonly ExpertRow[]>([])
  useLayoutEffect(() => { rowsRef.current = rows }, [rows])
  const readTranscriptRef = useRef(readTranscript)
  useLayoutEffect(() => { readTranscriptRef.current = readTranscript })
  const backoffRef = useRef(0)
  const [transcriptLen, setTranscriptLen] = useState(0)
  const activeRow = rows.find(item => item.id === current)

  const refresh = (): void => {
    void catalogueRef.current().then(list => setRows(list)).catch(() => {})
  }
  useEffect(() => { refresh() }, [])

  // L3 auto-distill: derive the grown transcript into the pending pool.
  // Best-effort — failures back off for 10 minutes instead of hammering.
  const autoDistill = async (expertId: string, text: string, throttleKey: string): Promise<void> => {
    try {
      const derived = await postJson('/bcp/api/experts/derive', { expertId, transcript: text })
      const raw = Array.isArray(derived['candidates']) ? derived['candidates'] : []
      const entries = raw.map((item: unknown) => {
        const record = (item ?? {}) as Record<string, unknown>
        return {
          type: typeof record['type'] === 'string' ? record['type'] : 'other',
          title: typeof record['title'] === 'string' ? record['title'] : '',
          content: typeof record['content'] === 'string' ? record['content'] : '',
          tags: Array.isArray(record['tags'])
            ? (record['tags'] as unknown[]).filter((tag): tag is string => typeof tag === 'string').slice(0, 8)
            : [],
          ...(typeof record['evidence'] === 'string' && record['evidence'].length > 0 ? { evidence: record['evidence'] } : {}),
        }
      }).filter(entry => entry.title.trim().length > 0 && entry.content.trim().length > 0)
      // Nothing distilled (or all duplicates): still count as a round so the
      // 30-min throttle is respected.
      window.localStorage.setItem(throttleKey, String(Date.now()))
      if (entries.length === 0) return
      await postJson('/bcp/api/experts/pending', {
        id: expertId,
        op: 'add',
        entries,
        source: { sessionId: String(sessionId) },
      })
      refresh()
    } catch {
      backoffRef.current = Date.now() + 10 * 60 * 1000
    }
  }

  // Poll the transcript while an expert is bound: keep the one-click badge
  // fresh and fire L3 auto-distill on meaningful growth (30-min throttle).
  useEffect(() => {
    if (current === undefined) {
      setTranscriptLen(0)
      return
    }
    const throttleKey = `bcp.expert.autoDerive.${String(sessionId)}`
    let lastLen = readTranscriptRef.current().length
    setTranscriptLen(lastLen)
    const timer = window.setInterval(() => {
      const text = readTranscriptRef.current()
      setTranscriptLen(text.length)
      const row = rowsRef.current.find(item => item.id === current)
      if (row === undefined || row.autoIngest === false) return
      if (wizardRef.current.open) return
      if (text.length < 400 || text.length - lastLen < 200) return
      lastLen = text.length
      const now = Date.now()
      if (now < backoffRef.current) return
      const last = Number(window.localStorage.getItem(throttleKey) ?? 0)
      if (Number.isFinite(last) && last > 0 && now - last < 30 * 60 * 1000) return
      void autoDistill(current, text, throttleKey)
    }, 20_000)
    return () => { window.clearInterval(timer) }
  }, [current, sessionId])

  const openWizard = (autoRun: boolean): void => {
    setOpen(false)
    const caseId = lastAnalysisCase()
    setWizard({
      open: true,
      transcript: readTranscript(),
      ...(current !== undefined ? { expertId: current } : {}),
      ...(autoRun ? { autoRun: true } : {}),
      ...(caseId !== undefined ? { caseId } : {}),
    })
  }

  // Portal menu placement: above the capsule (composer sits at the bottom),
  // flipping below when there is no headroom, and re-placed on scroll/resize.
  useLayoutEffect(() => {
    if (!open) {
      setPos(undefined)
      return
    }
    const place = (): void => {
      const rect = triggerRef.current?.getBoundingClientRect()
      if (rect === undefined) return
      const height = menuRef.current?.offsetHeight ?? 0
      const width = menuRef.current?.offsetWidth ?? 280
      const left = Math.min(Math.max(rect.left, VIEW_MARGIN), Math.max(window.innerWidth - width - VIEW_MARGIN, VIEW_MARGIN))
      const top = height > 0 && height <= rect.top - VIEW_MARGIN
        ? rect.top - 8 - height // fits above: pop up
        : Math.max(Math.min(rect.bottom + 8, window.innerHeight - height - VIEW_MARGIN), VIEW_MARGIN) // else drop below, clamped
      setPos({ left, top })
    }
    place()
    window.addEventListener('scroll', place, true)
    window.addEventListener('resize', place)
    const menu = menuRef.current
    const observer = menu !== null && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(place) : undefined
    if (menu !== null) observer?.observe(menu)
    const focusable = menu?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')
    const active = Array.from(focusable ?? []).find(button => button.getAttribute('aria-checked') === 'true')
    ;(active ?? focusable?.[0])?.focus()
    return () => {
      observer?.disconnect()
      window.removeEventListener('scroll', place, true)
      window.removeEventListener('resize', place)
    }
  }, [open, rows, current])

  // Dismiss on outside mousedown.
  useEffect(() => {
    if (!open) return
    const onMousedown = (event: MouseEvent): void => {
      const target = event.target as Node | null
      if (triggerRef.current?.contains(target) === true) return
      if (menuRef.current?.contains(target) === true) return
      setOpen(false)
    }
    document.addEventListener('mousedown', onMousedown)
    return () => { document.removeEventListener('mousedown', onMousedown) }
  }, [open])

  const choose = (expertId: string | undefined): void => {
    setOpen(false)
    if (expertId !== current) bind(expertId)
  }
  const onKeyDown = (event: React.KeyboardEvent): void => {
    if (event.key === 'Escape') {
      event.stopPropagation()
      setOpen(false)
      triggerRef.current?.focus()
      return
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    const buttons = menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')
    if (buttons === undefined || buttons.length === 0) return
    event.preventDefault()
    const list = Array.from(buttons)
    const index = list.indexOf(document.activeElement as HTMLButtonElement)
    const next = event.key === 'ArrowDown'
      ? list[index + 1] ?? list[0]
      : list[index - 1] ?? list[0]
    if (next !== undefined) next.focus()
  }

  return (
    <div style={styles.root} onKeyDown={onKeyDown}>
      {/* C9 快捷指令：绑定专家的 quickPrompts（≤4）以 chips 悬浮在工具行上方，
          点击填充草稿不发送；未绑定或专家无 quickPrompts 时不渲染。 */}
      {(activeRow?.quickPrompts ?? []).slice(0, 4).map((prompt, index) => (
        prompt.trim().length === 0 ? null : (
          <button
            key={`quick-${index}`}
            type='button'
            style={{ ...styles.quickChip, bottom: `calc(100% + ${(3 - index) * 30}px)` } as CSSProperties}
            title={prompt}
            onClick={() => { fillDraft(prompt) }}
          >{prompt}</button>
        )
      ))}
      <button
        ref={triggerRef}
        type='button'
        style={{ ...styles.trigger, ...(open ? styles.optionActive : undefined) }}
        aria-haspopup='menu'
        aria-expanded={open}
        aria-controls={open ? `${id}-menu` : undefined}
        title={current === undefined ? t('chipSuggestBind') : t('expertChipAria')}
        onClick={() => {
          if (open) {
            setOpen(false)
            return
          }
          refresh()
          setOpen(true)
        }}
      >
        {current === undefined ? (
          <span aria-hidden='true' style={styles.avatarSuggest}>＋</span>
        ) : (
          <span aria-hidden='true' style={styles.avatar}>{activeRow?.name.trim().charAt(0) ?? '…'}</span>
        )}
        <span
          style={{
            overflow: 'hidden',
            whiteSpace: 'nowrap',
            textOverflow: 'ellipsis',
            color: current === undefined ? 'var(--dsw-alias-label-tertiary)' : 'var(--dsw-alias-label-secondary)',
          }}
        >
          {current === undefined ? t('chipSuggestBind') : activeRow?.name ?? t('loading')}
        </span>
        <span aria-hidden='true' style={{ ...styles.chevron, transform: open ? 'rotate(180deg)' : undefined }}>
          <IconChevronDownOutlineRegular />
        </span>
      </button>
      {current !== undefined && transcriptLen >= 400 && (
        <button
          type='button'
          style={styles.quick}
          title={t('chipIngestNow')}
          onClick={() => { openWizard(true) }}
        >{t('chipIngestNow')}</button>
      )}
      {open && createPortal(
        <MenuSurface
          ref={menuRef}
          id={`${id}-menu`}
          role='menu'
          aria-label={t('expertChipAria')}
          style={{ ...styles.menu, ...(pos ?? MEASURE_STYLE) }}
        >
          <button
            type='button'
            role='menuitemradio'
            aria-checked={current === undefined}
            style={{ ...styles.option, ...(current === undefined ? styles.optionActive : undefined) }}
            onClick={() => { choose(undefined) }}
          >
            <span style={styles.optionCopy}>
              <span style={styles.optionName}>{t('expertGeneral')}</span>
              <span style={styles.optionDetail}>{t('expertGeneralHint')}</span>
            </span>
            <span style={styles.check}>{current === undefined ? <IconCheckOutlineRegular /> : null}</span>
          </button>
          {rows.map(item => (
            <button
              key={item.id}
              type='button'
              role='menuitemradio'
              aria-checked={current === item.id}
              style={{ ...styles.option, ...(current === item.id ? styles.optionActive : undefined) }}
              title={item.description}
              onClick={() => { choose(item.id) }}
            >
              <span style={styles.optionCopy}>
                <span style={styles.optionName}>
                  {item.name}
                  {item.builtin ? <span style={styles.badge}>{t('expertBuiltin')}</span> : null}
                  {(item.pendingCount ?? 0) > 0 && (
                    <span style={styles.dot} title={t('pendingTitle')}>{item.pendingCount}</span>
                  )}
                </span>
                <span style={styles.optionDetail}>{item.profession || item.description}</span>
              </span>
              <span style={styles.check}>{current === item.id ? <IconCheckOutlineRegular /> : null}</span>
            </button>
          ))}
          {rows.length === 0 && <div style={styles.empty}>{t('expertEmpty')}</div>}
          <div style={{ height: 1, flexShrink: 0, background: 'var(--dsw-alias-line-secondary, rgba(0,0,0,.08))' }} />
          <button
            type='button'
            role='menuitem'
            style={styles.option}
            onClick={() => { openWizard(false) }}
          >
            <span style={styles.optionCopy}>
              <span style={styles.optionName}>{t('ingestTitle')}</span>
              <span style={styles.optionDetail}>{t('ingestSourceHint')}</span>
            </span>
          </button>
        </MenuSurface>,
        document.body,
      )}
      <IngestWizard
        open={wizard.open}
        onClose={() => setWizard(wizard0 => ({ ...wizard0, open: false }))}
        t={t}
        sessionId={String(sessionId)}
        {...(wizard.caseId !== undefined ? { caseId: wizard.caseId } : {})}
        {...(wizard.expertId !== undefined ? { initialExpertId: wizard.expertId } : {})}
        {...(wizard.autoRun === true ? { autoRunDerive: true } : {})}
        transcript={wizard.transcript}
      />
    </div>
  )
}
