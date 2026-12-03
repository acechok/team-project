/**
 * The composer's `/expert` command — the「＋ → 专家」entry of the AI analysis
 * panel, built on the Host's popupSelect command surface (no custom overlay,
 * no changes to ui-conversation).
 *
 * The command registers client-side and is available **only while the
 * forensics analysis panel is active**, so an ordinary conversation never
 * sees it. Its option list is served from `/bcp/api/experts` (read-open to all
 * signed-in seats), with the conversation's current expert marked active and
 * a leading 「通用研判」row to unbind. The pick either binds the current blank
 * conversation (the「空对话自选」path the investigator asked for) or opens a
 * new conversation under that expert (the「存量对话不重注入」rule).
 * @module @deepseek-ai/dsh-client-ui-forensics-nav/expertCommand
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { CommandUiContract, SelectOption } from '@deepseek-ai/dsh-client-ui-commands/client'
import type { ClientSessionContext } from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { IconDataOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import {
  bindExpertAndStart, bindExpertToSession, boundExpertOf, createCaseConversation,
  type ExpertSeed,
} from './agent.ts'
import { getAnalysisCaseId } from './bridge.ts'
import type { ForensicsLocaleKey } from './locales.ts'

/** A catalogue row as returned by the experts API. */
interface ExpertRow {
  id: string
  name: string
  profession: string
  description: string
  quickPrompts: string[]
  promptMd: string
  match: { moduleFamilies: string[], keywords: string[] }
  builtin: boolean
}

/** Short-lived catalogue cache: a new admin-created expert shows up within 5 s. */
const CATALOGUE_TTL_MS = 5000
let catalogueCache: { at: number, rows: ExpertRow[] } | undefined

async function catalogue(): Promise<ExpertRow[]> {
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

function seedOf(row: ExpertRow): ExpertSeed {
  return { id: row.id, name: row.name, profession: row.profession, promptMd: row.promptMd }
}

/** Whether a Session has no turns yet — the only case we may bind in place. */
function isBlank(ctx: ClientContext, sessionId: SessionId): boolean {
  try {
    const state = ctx.sessions.list.getSnapshot().byId[sessionId]
    return state?.blank === true
  } catch {
    return false
  }
}

/** Labels of the case's current scope, for the seed subject line. */
function scopeLabels(): string[] {
  // The analysis scope lives in the panel's own store (bridge/useAnalysisScope);
  // reading it here would couple the command to a React hook. The seed subject
  // falls back to 「当前检材」 when no labels are supplied — the tools still
  // bind the real scope server-side, so the analysis is never mis-scoped.
  return []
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
          const rows = await catalogue()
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
            // Unbind only: the conversation keeps its transcript untouched.
            bindExpertToSession(sid, undefined)
            return
          }
          const rows = await catalogue()
          const row = rows.find(item => item.id === option.id)
          if (row === undefined) return
          if (boundExpertOf(sid) === row.id) return
          const labels = scopeLabels()
          if (isBlank(ctx, sid)) {
            // Fresh/blank conversation: bind here and send the opening seed.
            await bindExpertAndStart(ctx, sid, seedOf(row), labels)
            return
          }
          // Non-blank conversation: a new thread under this expert, so the
          // existing context is never re-seeded (不静默替换/不重注入).
          const caseId = getAnalysisCaseId()
          const stamp = new Date()
          const title = `${row.name} · ${stamp.getMonth() + 1}/${stamp.getDate()} ${String(stamp.getHours()).padStart(2, '0')}:${String(stamp.getMinutes()).padStart(2, '0')}`
          const created = await createCaseConversation(ctx, caseId, title, () => {
            try { scope.layout.selectPanel('ai-analysis' as Parameters<typeof scope.layout.selectPanel>[0]) } catch { /* best effort */ }
          })
          if (created) {
            // createCaseConversation opens the session; read the main view id
            // to write the binding on the fresh thread it just created.
            const state = ctx.sessions.list.getSnapshot()
            const current = state.ids.find(id => (state.byId[id]?.retainedBy.mainView ?? 0) > 0)
            if (current !== undefined) bindExpertToSession(current, row.id)
          }
        },
      },
    }), 'forensics-nav: /expert contribution')
  })
}
