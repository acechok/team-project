/** Sidebar panel entry icons; the sidebar owns the button, label, and selected state around them. */

import type { ReactNode } from 'react'
import {
  IconArchiveOutlineRegular,
  IconBranchOutlineRegular,
  IconDataOutlineRegular,
  IconFolderOpenOutlineRegular,
  IconLightOutlineRegular,
  IconListPenOutlineRegular,
  IconNewChatOutlineRegular,
  IconSettingsOutlineRegular,
  IconUserOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'

/** Smart conversation glyph. */
export function ConversationIcon({ size }: PropsRuntime<'sidebar.panellist'>): ReactNode {
  return <IconNewChatOutlineRegular size={size} />
}

/** Case library glyph. */
export function CaseLibraryIcon({ size }: PropsRuntime<'sidebar.panellist'>): ReactNode {
  return <IconArchiveOutlineRegular size={size} />
}

/** Opened-case info glyph. */
export function CaseInfoIcon({ size }: PropsRuntime<'sidebar.panellist'>): ReactNode {
  return <IconFolderOpenOutlineRegular size={size} />
}

/** Clue library glyph: the mined findings of one case. */
export function ClueLibraryIcon({ size }: PropsRuntime<'sidebar.panellist'>): ReactNode {
  return <IconLightOutlineRegular size={size} />
}

/** Relationship graph glyph. */
export function GraphIcon({ size }: PropsRuntime<'sidebar.panellist'>): ReactNode {
  return <IconBranchOutlineRegular size={size} />
}

/** Evidence center glyph. */
export function EvidenceCenterIcon({ size }: PropsRuntime<'sidebar.panellist'>): ReactNode {
  return <IconDataOutlineRegular size={size} />
}

/** Analysis reports glyph. */
export function ReportsIcon({ size }: PropsRuntime<'sidebar.panellist'>): ReactNode {
  return <IconListPenOutlineRegular size={size} />
}

/** User management glyph (admin-only entry). */
export function UsersIcon({ size }: PropsRuntime<'sidebar.panellist'>): ReactNode {
  return <IconUserOutlineRegular size={size} />
}

/** Model configuration glyph (admin-only entry). */
export function ModelsIcon({ size }: PropsRuntime<'sidebar.panellist'>): ReactNode {
  return <IconSettingsOutlineRegular size={size} />
}
