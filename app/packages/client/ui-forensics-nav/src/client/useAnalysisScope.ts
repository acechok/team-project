/**
 * The analysis scope of one conversation, as a hook.
 *
 * Extracted from the input-dock ScopeBar so the left column can share the
 * same read/write path: `GET /bcp/api/scope` for the current binding plus the
 * case's selectable packages, `POST` to re-bind after a toggle. Toggling is
 * **in-place** by design — the conversation continues, and the next Agent turn
 * reads across the new scope. An empty selection is refused: dropping every
 * package would unbind the session and hide the picker.
 */

import { useCallback, useEffect, useRef, useState } from 'react'

/** One selectable package in the scope picker, as the service reports it. */
export interface ScopeTask {
  task_id: string
  archive_name: string
  record_count: number
  module_count: number
  /** 检材持有人（来自包内登记），空 = 未登记。 */
  holder?: string
  selected: boolean
}

/** The scope one session reads; `tasks` lists every selectable package of its case. */
export interface SessionScope {
  sessionId: string
  caseId?: string
  /** Case display name, for the panel's context header. */
  caseName?: string
  task_ids: string[]
  tasks: ScopeTask[]
}

/**
 * Why a scope read/write failed.
 *
 * Cross-machine clients routinely hit 403 here: the case (and the session
 * binding claimed for it) belongs to a different account. Silently dropping
 * the error used to leave the whole left column blank with no explanation,
 * so the panel now renders an actionable state instead.
 */
export interface ScopeFailure {
  /** HTTP status, or 0 for a network / parse failure. */
  status: number
  /** Account-aware, human-readable explanation. */
  message: string
}

/** Turn a fetch rejection into an actionable, account-aware explanation. */
function describeScopeFailure(error: unknown): ScopeFailure {
  const status = typeof error === 'object' && error !== null && 'status' in error
    ? Number((error as { status: unknown }).status) || 0
    : 0
  const raw = error instanceof Error ? error.message : String(error)
  if (status === 403) {
    return {
      status,
      message: '当前账号无权访问该分析会话或案件：该案件（或其研判会话）属于其他账号。'
        + '请改用有权限的账号登录，在「案件列表」打开属于自己的案件，或让管理员把案件分配给当前账号。',
    }
  }
  if (status === 401) {
    return { status, message: '登录状态已失效，请重新登录后再使用 AI 分析。' }
  }
  if (status === 0) {
    return { status, message: `无法连接分析服务（${raw}）。请确认访问的是服务器地址、网络可达后刷新页面重试。` }
  }
  return {
    status,
    message: `分析范围加载失败（HTTP ${status}）：${raw}。请刷新页面重试；若持续出现请联系管理员。`,
  }
}

/** Attach the HTTP status to a failed fetch so the caller can classify it. */
function statusError(status: number, detail: string): Error & { status: number } {
  let reason = ''
  try {
    const parsed = JSON.parse(detail) as { error?: { message?: string } }
    reason = parsed.error?.message ?? ''
  } catch {
    // Non-JSON error body: fall back to the status code.
  }
  const error = new Error(reason.length > 0 ? reason : `请求失败（HTTP ${status}）`) as Error & { status: number }
  error.status = status
  return error
}

/**
 * Write-side flavor of {@link describeScopeFailure}: a refused re-bind (409
 * 跨案 / 403 无权) carries an account-aware, actionable message from the
 * service, so it surfaces as 「范围变更失败」 rather than the read-side
 * 「加载失败」 wording. Network / parse failures delegate unchanged.
 */
function describeScopeWriteFailure(error: unknown): ScopeFailure {
  const base = describeScopeFailure(error)
  if (base.status > 0) {
    const raw = error instanceof Error ? error.message : String(error)
    return {
      status: base.status,
      message: `分析范围变更失败（HTTP ${base.status}）：${raw}。已恢复服务端勾选状态；如需调整请重新勾选。`,
    }
  }
  return base
}

/**
 * @param sessionId - the conversation whose scope is managed; absent keeps the
 *                    picker hidden (a non-forensics session has no scope).
 * @param caseHint - the case the panel belongs to, from the open-case hand-off
 *                   (query string on every read, body field on every write).
 *                   A brand-new case has no packages and no binding: without
 *                   the hint the server's un-scoped fallback lists **every**
 *                   case's packages — the cross-case leak. Sent as a hint only;
 *                   an existing binding's own case always wins server-side.
 * @returns the current scope (undefined hides the panel), a busy flag, and the
 *          in-place toggle for one package — resolving to the new scope's task
 *          ids when the re-bind succeeded, so the caller can notify the
 *          conversation.
 */
export function useAnalysisScope(
  sessionId: string | undefined,
  caseHint: string | undefined,
): {
  scope: SessionScope | undefined
  busy: boolean
  toggle: (taskId: string) => Promise<readonly string[] | undefined>
  /** 勾选已变但尚待用户确认（确认条显示中）。 */
  pendingConfirm: boolean
  /** 确认条的「仅保存范围」：清除确认标志，不再提示。 */
  dismissConfirm: () => void
  /** Why the last scope read/write failed; undefined means healthy. */
  failure: ScopeFailure | undefined
} {
  const [scope, setScope] = useState<SessionScope | undefined>(undefined)
  const [failure, setFailure] = useState<ScopeFailure | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  // 勾选已变（本地已生效）但用户还没点确认条——期间不自动通知会话侧。
  const [pendingConfirm, setPendingConfirm] = useState(false)
  // 请求序号：toggle 进行中用户又点了别的卡片时，旧请求不得覆盖新请求的结果
  // （fetch 完成顺序不保证）。
  const requestRef = useRef(0)
  // 800ms 防抖定时器与承诺解算器：连点多包只提交最后一次；调用方（onToggle）
  // 拿到的 Promise 在提交完成时解算。
  const debounceRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const resolveRef = useRef<((value: readonly string[] | undefined) => void) | undefined>(undefined)
  // busy 期间排队待处理的点击：toggle 完成后按序补做，而不是静默丢弃。
  const [pending, setPending] = useState<string[]>([])
  // toggle 的稳定引用：排队执行器通过它调用最新版 toggle（避免闭包过期）。
  const toggleRef = useRef<(taskId: string) => Promise<readonly string[] | undefined>>(async () => undefined)

  useEffect(() => {
    setFailure(undefined)
    if (sessionId === undefined || sessionId.length === 0) {
      setScope(undefined)
      return undefined
    }
    let alive = true
    fetch(`/bcp/api/scope?session=${encodeURIComponent(sessionId)}${caseHint === undefined || caseHint.length === 0 ? '' : `&case=${encodeURIComponent(caseHint)}`}`)
      .then(async (res: Response) => {
        if (!res.ok) throw statusError(res.status, await res.text().catch(() => ''))
        return res.json() as Promise<SessionScope>
      })
      .then((value: SessionScope) => {
        if (!alive) return
        // 服务端已按 viewer 与 case 提示收敛范围：空 tasks 是「当前账号在本案
        // 下没有可见检材」的真实状态，必须渲染空态卡片，不能把整块左栏留白
        // （旧实现把它当隐藏信号，跨机/跨账号时表现为「模块绑定这一块空白」）。
        setScope(value)
        setFailure(undefined)
      })
      .catch((error: unknown) => {
        if (!alive) return
        // 403（会话/案件属于其他账号）、401、5xx、网络失败此前被静默吞掉，
        // ScopePanel 收到 undefined 直接 return null —— 用户看到的是空白。
        setScope(undefined)
        setFailure(describeScopeFailure(error))
      })
    return () => { alive = false }
  }, [sessionId, caseHint])

  const toggle = useCallback(async (taskId: string) => {
    // busy 只防「同一时刻的并发写」，不能吞掉排队中的点击：把点击挂到
    // 当前请求之后顺序执行，快速两连点 = 两次往返，而不是第二次被丢弃。
    if (scope === undefined || sessionId === undefined) return
    if (busy) {
      setPending((queue) => [...queue, taskId])
      return
    }
    // 本地乐观更新：勾选框立即反馈，不等网络往返（用户连点体验）。
    const selectedNow = scope.tasks.filter(task => task.selected).map(task => task.task_id)
    const optimistic = selectedNow.includes(taskId)
      ? selectedNow.filter(id => id !== taskId)
      : [...selectedNow, taskId]
    setScope(value => value === undefined ? value : {
      ...value,
      tasks: value.tasks.map(task => ({
        ...task,
        selected: optimistic.includes(task.task_id),
      })),
    })
    // 变更待确认：确认条亮起，期间不向会话侧发通知（onScopeChange 由确认后的
    // flush 触发，而不是每次勾选）。
    setPendingConfirm(true)
    if (optimistic.length === 0) return
    const request = ++requestRef.current
    // 800ms 防抖：连选/连取消多包时只在最后一次点击后提交一次。
    if (debounceRef.current !== undefined) clearTimeout(debounceRef.current)
    const committed = new Promise<readonly string[] | undefined>(resolve => { resolveRef.current = resolve })
    debounceRef.current = setTimeout(() => {
      void (async () => {
        setBusy(true)
        try {
          const response = await fetch('/bcp/api/scope', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              sessionId,
              tasks: optimistic,
              ...(scope.caseId === undefined ? (caseHint === undefined || caseHint.length === 0 ? {} : { caseId: caseHint }) : { caseId: scope.caseId }),
            }),
          })
          if (!response.ok) throw statusError(response.status, await response.text().catch(() => ''))
          if (request === requestRef.current) {
            const value = await response.json() as SessionScope
            // 同 GET：空候选是真实状态，保留 scope 让空态卡片可见。
            setScope(value)
            setFailure(undefined)
          }
          resolveRef.current?.(optimistic)
        } catch (error: unknown) {
          setFailure(describeScopeWriteFailure(error))
          // P2-01：乐观翻转必须回滚——本地勾选与真实绑定已经分叉，后续提交
          // 会拿这份错的状态继续发。按提交时同参重拉服务端 scope，把本地
          // 勾选覆盖回真实状态；本轮提交序号之后到达的响应不作数（见上）。
          try {
            const rollback = await fetch(`/bcp/api/scope?session=${encodeURIComponent(sessionId)}${caseHint === undefined || caseHint.length === 0 ? '' : `&case=${encodeURIComponent(caseHint)}`}`)
            if (rollback.ok && request === requestRef.current) {
              const truth = await rollback.json() as SessionScope
              setScope(truth)
            }
          } catch {
            // 回拉失败（网络同样不可达时）：保留本地乐观态，.failure 条已在
            // 面板上亮着，用户刷新或重试时 GET 路径会再校准一次。
          }
          resolveRef.current?.(undefined)
        } finally {
          setBusy(false)
        }
      })()
    }, 800)
    return committed
  }, [scope, busy, sessionId, caseHint])

  // 每次渲染后同步最新 toggle，供排队执行器使用。
  toggleRef.current = toggle

  // 排队点击的顺序执行器：busy 一解除就消费队列里的第一个 taskId。
  useEffect(() => {
    if (busy || pending.length === 0 || scope === undefined) return
    const next = pending[0]
    if (next === undefined) return
    setPending(pending.slice(1))
    void toggleRef.current(next)
  }, [busy, pending, scope])

  return {
    scope, busy, toggle, pendingConfirm, failure,
    dismissConfirm: () => setPendingConfirm(false),
  }
}
