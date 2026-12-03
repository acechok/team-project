/** Sidebar brand seats for the electronic data analysis system. */

import type { ReactNode } from 'react'
import { IconDataOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  SidebarBrandMarkOwnerProps,
  SidebarBrandNameOwnerProps,
} from '@deepseek-ai/dsh-client-ui-sidebar/client'

/** Render the data-analysis mark at the size the sidebar asks for. */
export function ForensicsBrandMark({ size }: SidebarBrandMarkOwnerProps): ReactNode {
  return <IconDataOutlineRegular size={size} />
}

/** Render the system name artwork; the mark is slotted separately. */
export function ForensicsBrandName(_props: SidebarBrandNameOwnerProps): ReactNode {
  return (
    <span style={{ fontSize: 15, fontWeight: 600, lineHeight: 1.2, whiteSpace: 'nowrap' }}>
      电子数据分析系统
    </span>
  )
}
