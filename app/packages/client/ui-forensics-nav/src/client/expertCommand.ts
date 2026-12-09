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

/** Fetch (with a short cache) the expert catalogue; shared with the composer chip. */
export async function expertCatalogue(): Promise<ExpertRow[]> {
  if (catalogueCache !== undefined && Date.now() - catalogueCache.at < CATALOGUE_TTL_MS) {
    return catalogueCache.rows
  }
  try {
    const response = await fetch('/bcp/api/experts', { headers: { accept: 'application/json' } })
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
          const rows = await expertCatalogue()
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
