/**
 * Case library panel: the application home. Embeds the `/bcp?view=cases` list,
 * where cases are created, opened and deleted; the page owns every interaction
 * so this panel is only a frame plus the shared skeleton.
 */

import type { ReactNode } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
// Type-only: declares the root-scope props (`useSessions`, `usePanelInfo`).
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import { EmbeddedBcpPage } from './EmbeddedBcpPage.tsx'
import { NS } from './locales.ts'

/** Owner share the case panel receives: the translator, sessions and panel state. */
export type CaseListPanelProps = PropsLocale<typeof NS>
  & Pick<PropsRuntime<'root'>, 'useSessions' | 'usePanelInfo'>

/**
 * @param props - composed slot props.
 * @returns the embedded case-list frame.
 */
export function CaseListPanel({ t, useSessions, usePanelInfo }: CaseListPanelProps): ReactNode {
  return (
    <EmbeddedBcpPage
      view="cases"
      panelId="case-library"
      title={t('caseLibrary')}
      t={t}
      useSessions={useSessions}
      usePanelInfo={usePanelInfo}
    />
  )
}
