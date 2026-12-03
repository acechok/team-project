/**
 * Case info panel: what the shell shows once a case is opened — the case
 * metadata, its evidence list, and the per-evidence detail. It embeds
 * `/bcp?view=case&case=<id>`; the page owns every interaction.
 */

import type { ReactNode } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
// Type-only: declares the root-scope props (`useSessions`, `usePanelInfo`).
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import { EmbeddedBcpPage } from './EmbeddedBcpPage.tsx'
import { NS } from './locales.ts'

/** Owner share the case info panel receives: the translator, sessions and panel state. */
export type CaseInfoPanelProps = PropsLocale<typeof NS>
  & Pick<PropsRuntime<'root'>, 'useSessions' | 'usePanelInfo'>

/**
 * @param props - composed slot props.
 * @returns the embedded case-info frame.
 */
export function CaseInfoPanel({ t, useSessions, usePanelInfo }: CaseInfoPanelProps): ReactNode {
  return (
    <EmbeddedBcpPage
      view="case"
      panelId="case-info"
      title={t('caseInfo')}
      t={t}
      useSessions={useSessions}
      usePanelInfo={usePanelInfo}
    />
  )
}
