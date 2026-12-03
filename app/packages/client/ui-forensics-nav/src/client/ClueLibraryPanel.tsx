/**
 * Clue library panel: every clue the mining run persisted for the open case,
 * filterable by evidence grade, mining direction, evidence file and review
 * state. It embeds `/bcp?view=clues&case=<id>&task=<id>`; the page owns the
 * facet rail, the cards and the review actions.
 */

import type { ReactNode } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
// Type-only: declares the root-scope props (`useSessions`, `usePanelInfo`).
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import { EmbeddedBcpPage } from './EmbeddedBcpPage.tsx'
import { NS } from './locales.ts'

/** Owner share the clue panel receives: the translator, sessions and panel state. */
export type ClueLibraryPanelProps = PropsLocale<typeof NS>
  & Pick<PropsRuntime<'root'>, 'useSessions' | 'usePanelInfo'>

/**
 * @param props - composed slot props.
 * @returns the embedded clue library frame.
 */
export function ClueLibraryPanel({ t, useSessions, usePanelInfo }: ClueLibraryPanelProps): ReactNode {
  return (
    <EmbeddedBcpPage
      view="clues"
      panelId="clue-library"
      title={t('clueLibrary')}
      t={t}
      useSessions={useSessions}
      usePanelInfo={usePanelInfo}
    />
  )
}
