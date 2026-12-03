/**
 * Render guard for the analysis panel's slot entry.
 *
 * The host's slot renderer retires an entry from its cell the first time its
 * render throws (abdication): the registration stays on the ledger — so
 * `selectPanel` keeps succeeding — but the component never renders again.
 * The user sees the rail highlight 「AI 分析」 with a blank center: exactly the
 * bug report that led here. One transient crash (a selector reading a store
 * mid-teardown, a scope fetch racing a session switch) used to cost the
 * panel for the rest of the page's life.
 *
 * This boundary catches the crash first, reports it to the console with the
 * real stack, and remounts the children on the next render — a failed render
 * becomes a one-frame flicker instead of a dead panel.
 */

import { Component, type ReactNode } from 'react'

interface GuardProps {
  /** Fallback body while the crashed subtree waits for its next remount. */
  fallback?: ReactNode
  children: ReactNode
}

interface GuardState {
  failed: boolean
}

export class FaRenderGuard extends Component<GuardProps, GuardState> {
  override state: GuardState = { failed: false }

  static getDerivedStateFromError(): GuardState {
    return { failed: true }
  }

  override componentDidCatch(error: unknown): void {
    console.error('[forensics-nav] analysis panel render crashed (remounting):', error)
  }

  override render(): ReactNode {
    if (this.state.failed) {
      // 下一轮 props/状态变化时重试挂载：崩溃大多来自瞬态（store 撕裂、
      // 会话切换竞态），重挂载即可恢复。
      setTimeout(() => { this.setState({ failed: false }) }, 150)
      return this.props.fallback ?? null
    }
    return this.props.children
  }
}
