/** Evidence-center panel: embeds the `/bcp` data browser (module tree + records). */

import type { ReactNode } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
// Type-only: declares the root-scope props (`useSessions`, `usePanelInfo`).
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import { EmbeddedBcpPage } from './EmbeddedBcpPage.tsx'
import { NS } from './locales.ts'

/**
 * Owner share the evidence-center panel receives: the bound locale translator
 * plus the session list, which tells the panel which conversation the centre
 * column currently shows.
 */
export type EvidenceCenterPanelProps = PropsLocale<typeof NS>
  & Pick<PropsRuntime<'root'>, 'useSessions' | 'usePanelInfo'>

/**
 * The evidence center is a separate composition page served under `/bcp`; the
 * panel only chooses the view and forwards the conversation so a selection or
 * an import binds that evidence task to the session.
 * @param props - composed slot props.
 * @returns the embedded data-browser frame.
 */
export function EvidenceCenterPanel({ t, useSessions, usePanelInfo }: EvidenceCenterPanelProps): ReactNode {
  return (
    <EmbeddedBcpPage
      view="data"
      panelId="evidence-center"
      title={t('evidenceCenter')}
      t={t}
      useSessions={useSessions}
      usePanelInfo={usePanelInfo}
    />
  )
}
