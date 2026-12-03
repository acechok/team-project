/**
 * Slot declarations owned by the forensics analysis panel.
 *
 * The AI panel is a three-column forensic workbench wrapped around the Host's
 * own conversation: the middle column is the native Agent session, rendered
 * through ui-conversation's `conversation.content` factory. The factory and
 * the session header belong to that package, so the panel declares one
 * session-scoped child slot to receive them — the same shape
 * `main.conversation` uses. `session-maybe` keeps the column renderable with
 * no session selected, when the conversation shows its own empty state.
 */

import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    /** Native Agent conversation seated in the analysis panel's middle column. */
    'forensics.analysis.conversation': {
      kind: 'single'
      scope: 'session-maybe'
    }
  }
}
