/**
 * Middle column of the analysis panel: the Host's own Agent conversation.
 *
 * The forensic workbench is three columns, but the analysis itself must stay
 * dsh-native, so this column is not a hand-rolled chat. It renders
 * ui-conversation's `conversation.content` factory — the same content the
 * ordinary conversation panel shows, including the session header, the
 * thinking and tool-call trail, and the composer. Everything downstream
 * (model, system prompt, skills, tool loop) therefore follows the Host.
 *
 * The phase calculation mirrors `ConversationMainPanel`: the factory needs to
 * know whether to stage the hero (a blank session) or the docked composer (an
 * active one), and guessing wrong flashes the wrong layout for a round trip.
 */

import { useEffect, useRef } from 'react'
import type { ReactNode } from 'react'
import type { PropsRenderFactories, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'

/**
 * Full props of the middle column: session-scoped, with factory rendering.
 *
 * The conversation header is deliberately not rendered here: it belongs to
 * ui-conversation, which declares the slot, and a slot may only be declared
 * once. The panel puts its own context line (the selected 检材 scope) above
 * this column instead.
 */
export type AnalysisConversationPaneProps =
  PropsRuntime<'forensics.analysis.conversation'>
  & PropsRenderFactories

/**
 * Keep a toggled disclosure row's header on screen.
 *
 * Collapsing/expandable rows (thinking, tool calls) sit inside the scroll
 * body; clicking one can leave its 24px header scrolled out of view — above
 * the viewport when expanding a long body pushes earlier content down. The
 * toggle still works, but the user sees only the body and reads it as "cannot
 * collapse". A capture-phase listener re-anchors the header right after the
 * click, without touching the shared DisclosureRow component.
 * @param hostRef - the middle column element to listen on.
 */
function useRevealToggledHeader(hostRef: React.RefObject<HTMLDivElement | null>): void {
  useEffect(() => {
    const host = hostRef.current
    if (host === null) return undefined
    const onClick = (event: MouseEvent): void => {
      const target = event.target as Element | null
      const row = target?.closest('[data-disclosure-row]')
      if (row === null || row === undefined || !host.contains(row)) return
      // Let React commit the expanded body first, then bring the header back.
      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => {
          if (!host.contains(row)) return
          const rect = row.getBoundingClientRect()
          const hostRect = host.getBoundingClientRect()
          const above = rect.top < hostRect.top
          const below = rect.bottom > hostRect.bottom
          if (!above && !below) return
          const scroller = host.querySelector('[data-conversation-scroll]')
          if (scroller === null) return
          if (above) {
            // Keep the header a little below the column's top edge.
            scroller.scrollTop += rect.top - hostRect.top - 12
          } else {
            scroller.scrollTop += rect.bottom - hostRect.bottom + 12
          }
        })
      })
    }
    host.addEventListener('click', onClick, { capture: true })
    return () => { host.removeEventListener('click', onClick, { capture: true }) }
  }, [hostRef])
}

/**
 * @param props - composed slot props.
 * @returns the shared conversation content filling the middle column.
 */
export function AnalysisConversationPane({
  sessionId, useSession, useSessions, useConversation, renderFactorySlot,
}: AnalysisConversationPaneProps): ReactNode {
  const session = useSession(value => value)
  const conversation = useConversation(value => value)
  const hostRef = useRef<HTMLDivElement | null>(null)
  useRevealToggledHeader(hostRef)

  const active = conversation !== undefined
    && (conversation.activeTargets.size > 0
      || (session !== undefined && !session.blank && !session.awaitingFirstTurn)
      || session?.running === true)
  const shellPhase = session === undefined || conversation === undefined
    ? 'blank'
    : active
      ? 'active'
      : session.promptAttempted ? 'engaging' : 'blank'

  // A session still replaying cannot tell hero from docked yet; keep the
  // composer hidden until the summary settles instead of flashing both.
  const summaryBlank = useSessions(
    state => sessionId === undefined ? undefined : state.byId[sessionId]?.blank,
  )
  const settling = sessionId !== undefined
    && shellPhase === 'blank'
    && session?.openState === 'loading'
    && summaryBlank !== true
  const hero = sessionId === undefined
    || (shellPhase === 'blank' && (session?.openState === 'open' || summaryBlank === true))
  const phase = settling ? 'settling' : hero ? 'hero' : 'active'

  return (
    // variant 用 embedded 而非 main：composer 的吸底（position:sticky）在
    // main 变体下挂在 `.root[data-phase]` 包裹层上——那层由
    // ConversationMainPanel 渲染，本面板只有 content 工厂，sticky 规则永远
    // 匹配不上，Agent 回复一长输入框就被顶到对话下面。embedded 变体的
    // sticky 挂在工厂自渲染的 `.embeddedBody[data-content-phase]` 上，
    // 不依赖外部包裹层（ui-subagent 侧栏同理）。
    <div
      ref={hostRef}
      style={{ display: 'flex', flexDirection: 'column', height: '100%', minWidth: 0, overflow: 'hidden' }}
    >
      {renderFactorySlot('conversation.content', { variant: 'embedded', phase, hero }, {})}
    </div>
  )
}
