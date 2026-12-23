/**
 * The composer's `/expert` command — the「＋ → 专家」entry of the AI analysis
 * panel, built on the Host's popupSelect command surface (no custom overlay,
 * no changes to ui-conversation).
 *
 * Registers client-side, available **only while the forensics analysis panel
 * is active**, so an ordinary conversation never sees it. The option list is
 * served from `/bcp/api/experts` (read-open to all signed-in seats); the
 * conversation's current expert is marked active and a leading「通用研判」row
 * unbinds. Picking an expert **binds it in place** — client localStorage for
 * the chip plus a same-origin POST to `/bcp/api/experts/bind` so the Host's
 * system-prompt section picks it up on the next agent step. No message is
 * sent, no new conversation is created, and the full transcript is kept.
 * @module @deepseek-ai/dsh-client-ui-forensics-nav/expertCommand
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { CommandUiContract, SelectOption } from '@deepseek-ai/dsh-client-ui-commands/client'
import type { ClientSessionContext } from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import { IconDataOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { bindExpertToSession, boundExpertOf } from './agent.ts'
import type { ForensicsLocaleKey } from './locales.ts'

/** A catalogue row as returned by the experts API. */
export interface ExpertRow {
  id: string
  name: string
  profession: string
  description: string
  quickPrompts: string[]
  promptMd: string
  match: { moduleFamilies: string[], keywords: string[] }
  builtin: boolean
  /** Auto-distill-on-session-end flag (management panel toggle). */
  autoIngest?: boolean
  /** Pending (unconfirmed) auto-distilled candidates in this expert's pool. */
  pendingCount?: number
}

/** Short-lived catalogue cache: a new admin-created expert shows up within 5 s. */
const CATALOGUE_TTL_MS = 5000
let catalogueCache: { at: number, rows: ExpertRow[] } | undefined

/**
 * Fetch (with a short cache) the expert catalogue; shared with the composer chip.
 * @param families - optional GAB family codes (module_code 前两位口径，如 `02`/`03`):
 * the server stable-sorts matching experts first (C8 推荐排序); omission keeps
 * the default builtin-first/name order.
 */
export async function expertCatalogue(families?: readonly string[]): Promise<ExpertRow[]> {
  const cached = catalogueCache
  if (cached !== undefined && Date.now() - cached.at < CATALOGUE_TTL_MS) {
    return cached.rows
  }
  try {
    const query = families !== undefined && families.length > 0
      ? `?families=${encodeURIComponent([...new Set(families)].join(','))}`
      : ''
    const response = await fetch(`/bcp/api/experts${query}`, { headers: { accept: 'application/json' } })
    if (!response.ok) return catalogueCache?.rows ?? []
    const payload = await response.json() as { experts?: unknown }
    if (!Array.isArray(payload.experts)) return catalogueCache?.rows ?? []
    const rows = payload.experts.filter((item): item is ExpertRow =>
      item !== null && typeof item === 'object'
      && typeof (item as ExpertRow).id === 'string'
      && typeof (item as ExpertRow).name === 'string'
      && typeof (item as ExpertRow).promptMd === 'string')
    catalogueCache = { at: Date.now(), rows }
    return rows
  } catch {
    return catalogueCache?.rows ?? []
  }
}

/** Family codes of the packages a session reads, cached briefly per session. */
const FAMILIES_TTL_MS = 60_000
const familiesCache = new Map<string, { at: number, families: string[] }>()

/** Loose module-summary shape the modules endpoint returns (subset we read). */
interface ModuleSummaryLike {
  module_code?: unknown
}

/**
 * GAB data families of the session's bound evidence (C8): primary task only —
 * the package the session was opened on decides the recommendation skew; a
 * 串并案 fan-out would re-rank on every secondary package. Best-effort: any
 * failure (unbound session, visibility, old server) yields [] and the picker
 * falls back to the default order.
 */
export async function sessionFamilies(sessionId: string): Promise<string[]> {
  const cached = familiesCache.get(sessionId)
  if (cached !== undefined && Date.now() - cached.at < FAMILIES_TTL_MS) {
    return cached.families
  }
  try {
    const scopeResponse = await fetch(`/bcp/api/scope?session=${encodeURIComponent(sessionId)}`,
      { headers: { accept: 'application/json' } })
    if (!scopeResponse.ok) return cached?.families ?? []
    const scope = await scopeResponse.json() as { task_ids?: unknown }
    const taskIds = Array.isArray(scope.task_ids)
      ? scope.task_ids.filter((id): id is string => typeof id === 'string' && id.length > 0)
      : []
    const primary = taskIds[0]
    if (primary === undefined) return cached?.families ?? []
    const modulesResponse = await fetch(`/bcp/api/modules?task=${encodeURIComponent(primary)}`,
      { headers: { accept: 'application/json' } })
    if (!modulesResponse.ok) return cached?.families ?? []
    const payload = await modulesResponse.json() as { modules?: unknown }
    const modules = Array.isArray(payload.modules) ? payload.modules as ModuleSummaryLike[] : []
    // 口径：module_code 前 2 位 = GAB 族号（020500 → '02'）；ModuleSummary.family
    // 是 legacy 五族字符串，与 expert.moduleFamilies 不同口径，不可混用。
    const families = [...new Set(modules
      .map(module => typeof module.module_code === 'string' ? module.module_code.slice(0, 2) : '')
      .filter(code => code.length === 2))]
    familiesCache.set(sessionId, { at: Date.now(), families })
    return families
  } catch {
    return cached?.families ?? []
  }
}

/**
 * Register the `/expert` popupSelect command. Called from the nav plugin's
 * `apply()` once; the returned disposer is kept by cordis `ctx.effect`.
 */
export function registerExpertCommand(ctx: ClientContext, t: (key: ForensicsLocaleKey) => string): void {
  ctx.inject(['commandUi'], (scope: ClientContext) => {
    const command = scope.get('commandUi') as CommandUiContract
    scope.effect(() => command.register({
      name: 'expert',
      label: () => t('expertCommandLabel' as ForensicsLocaleKey),
      description: () => t('expertCommandHint' as ForensicsLocaleKey),
      icon: IconDataOutlineRegular,
      // Only inside the forensics analysis panel — an ordinary conversation
      // keeps its original「＋」menu byte-for-byte.
      available: () => {
        try {
          return scope.layout.panelInfo.getSnapshot().activePanelId === 'ai-analysis'
        } catch {
          return false
        }
      },
      ui: {
        kind: 'popupSelect',
        searchMode: 'fuzzy-label',
        searchLabels: () => ({
          placeholder: t('expertSearchPlaceholder' as ForensicsLocaleKey),
          empty: t('expertEmpty' as ForensicsLocaleKey),
          noResults: t('expertNoResult' as ForensicsLocaleKey),
        }),
        options: async (session: ClientSessionContext) => {
          // C8 推荐排序：按本会话检材的数据族把对口专家排前（失败静默回退原序）。
          const [rows] = await Promise.all([
            expertCatalogue(await sessionFamilies(session.sessionId)),
          ])
          const bound = boundExpertOf(session.sessionId)
          const general: SelectOption = {
            id: '__general__',
            label: t('expertGeneral' as ForensicsLocaleKey),
            detail: t('expertGeneralHint' as ForensicsLocaleKey),
            active: bound === undefined,
          }
          const experts: SelectOption[] = rows.map(row => ({
            id: row.id,
            label: row.name,
            detail: row.profession || row.description,
            ...(row.builtin ? { badge: t('expertBuiltin' as ForensicsLocaleKey) } : {}),
            active: bound === row.id,
          }))
          return [general, ...experts]
        },
        onSelect: async (option: SelectOption, session: ClientSessionContext) => {
          const sid = session.sessionId
          if (option.id === '__general__') {
            // Unbind in place: no message, no new conversation — history kept.
            bindExpertToSession(sid, undefined)
            return
          }
          if (boundExpertOf(sid) === option.id) return
          const rows = await expertCatalogue()
          const row = rows.find(item => item.id === option.id)
          if (row === undefined) return
          // In-place bind: client localStorage (chip) + Host system-prompt
          // section (via /bcp/api/experts/bind). Sends no message, starts no
          // run, creates no conversation — the investigator types or presses
          // 研判 to begin. Silent switch, <1 s, full transcript preserved.
          bindExpertToSession(sid, row.id)
        },
      },
    }), 'forensics-nav: /expert contribution')
  })
}
