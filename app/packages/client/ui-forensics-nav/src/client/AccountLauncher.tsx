/**
 * 取证组合的自有账号菜单：占据宿主 `settings.launcher` 槽位（红框处），
 * 提供「修改密码」与「退出登录」。DeepSeek 云账号插件（ui-settings-account）
 * 在本组合被 patch 停用，槽位由这里独占。
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import { NS, type ForensicsLocaleKey } from './locales.ts'

/** The server-side view of the signed-in bcp account. */
export interface BcpUser {
  id: string
  username: string
  role: 'admin' | 'user'
  disabled?: boolean
  must_change_password?: boolean
}

/** Session probe result shape. */
interface MeResponse {
  user: BcpUser | undefined
}

async function fetchMe(): Promise<BcpUser | undefined> {
  const response = await fetch('/bcp/api/auth/me', { headers: { accept: 'application/json' } })
  if (!response.ok) return undefined
  const payload = await response.json() as MeResponse
  return payload.user
}

/** 业务版本号（单一真源在 bcp-data-service routes.ts 的 SUITE_VERSION）。 */
async function fetchVersion(): Promise<string | undefined> {
  try {
    const response = await fetch('/bcp/api/version', { headers: { accept: 'application/json' } })
    if (!response.ok) return undefined
    const payload = await response.json() as { version?: string }
    const v = payload.version
    return typeof v === 'string' && v.length > 0 ? v : undefined
  } catch {
    return undefined
  }
}

async function postJson(path: string, body: unknown): Promise<Record<string, unknown>> {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const payload = await response.json().catch(() => ({})) as Record<string, unknown>
  if (!response.ok || payload.error !== undefined) {
    const error = payload.error as { message?: string } | undefined
    throw new Error(error?.message ?? `HTTP ${response.status}`)
  }
  return payload
}

/** Menu open state + which dialog is up, owned by one component instance. */
type MenuState = {
  open: boolean
  dialog: 'none' | 'password'
  user: BcpUser | undefined
  notice: string
}

/**
 * 注册宿主 settings.launcher：左下角账号按钮 + 弹出菜单。
 * @param ctx - browser plugin context（apply 内调用，ctx.slots 由 ui-slots
 *   的模块增强提供）。
 * @returns cleanup（撤销注入）。
 */
export function injectAccountLauncher(ctx: ClientContext): () => void {
  const runtime = {
    name: 'settings.launcher',
    locale: NS,
  } as const
  let unregister: (() => void) | undefined
  ctx.slots.inject('settings.launcher', () => {
    unregister = ctx.slots.register(runtime, (props: PropsRuntime<'settings.launcher'> & PropsLocale<typeof NS>) => (
      <AccountLauncher {...props} />
    ))
    return () => {
      const undo = unregister
      unregister = undefined
      undo?.()
    }
  })
  return () => { unregister?.() }
}

/** 左下角账号按钮：显示用户名，点开两个菜单项。 */
export function AccountLauncher(props: PropsRuntime<'settings.launcher'> & PropsLocale<typeof NS>): ReactNode {
  const t = props.t as (key: ForensicsLocaleKey) => string
  const [state, setState] = useState<MenuState>({ open: false, dialog: 'none', user: undefined, notice: '' })
  const rootRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    let cancelled = false
    void fetchMe().then((user) => {
      if (!cancelled) setState((previous) => ({ ...previous, user }))
    }).catch(() => { /* 未登录界面由 iframe 页负责 */ })
    return () => { cancelled = true }
  }, [])
  useEffect(() => {
    if (!state.open) return
    const onOutside = (event: MouseEvent): void => {
      if (rootRef.current !== null && !rootRef.current.contains(event.target as Node)) {
        setState((previous) => ({ ...previous, open: false }))
      }
    }
    document.addEventListener('mousedown', onOutside)
    return () => { document.removeEventListener('mousedown', onOutside) }
  }, [state.open])
  // 提示条自动消失（2026-11-01 用户反馈：改密成功后「密码已修改」一直挂着）。
  useEffect(() => {
    if (state.notice.length === 0) return
    const timer = setTimeout(() => {
      setState((previous) => (previous.notice.length === 0 ? previous : { ...previous, notice: '' }))
    }, 3200)
    return () => { clearTimeout(timer) }
  }, [state.notice])

  const logout = async (): Promise<void> => {
    try {
      await postJson('/bcp/api/auth/logout', {})
    } catch {
      // 即使失败也把本地带去登录页：服务端会话过期同样拦截。
    }
    // 独立全屏登录页；登录后回宿主壳根（本按钮生在宿主壳里），宿主按
    // bcp:lastView 恢复案件列表。绝不能回裸 /bcp 页——那没有宿主外壳，
    // rail 与功能入口不在渲染树里（壳外孤儿页）。
    const next = encodeURIComponent('/')
    window.location.href = `/bcp/login?next=${next}`
  }

  // 版本号：菜单里展示（与登录页同源端点），取不到就不显示。
  const [version, setVersion] = useState<string | undefined>(undefined)
  useEffect(() => {
    let cancelled = false
    void fetchVersion().then((v) => {
      if (!cancelled && v !== undefined) setVersion(v)
    }).catch(() => { /* 辅助信息，失败静默 */ })
    return () => { cancelled = true }
  }, [])

  const username = state.user?.username ?? '…'
  const isAdmin = state.user?.role === 'admin'
  return (
    <div ref={rootRef} style={{ position: 'relative' }}>
      <button
        type="button"
        aria-label={username}
        aria-haspopup="menu"
        aria-expanded={state.open}
        onClick={() => { setState((previous) => ({ ...previous, open: !previous.open })) }}
        style={{
          display: 'flex', alignItems: 'center', gap: 8, width: '100%', padding: '8px 10px',
          border: 'none', background: 'transparent', cursor: 'pointer', borderRadius: 8,
          color: 'var(--fg-primary, #111)',
        }}
      >
        <span style={{
          width: 26, height: 26, borderRadius: '50%', flex: 'none',
          background: isAdmin ? 'var(--accent,#2563eb)' : '#64748b',
          color: '#fff', fontSize: 13, fontWeight: 600,
          display: 'flex', alignItems: 'center', justifyContent: 'center',
        }}>{username.slice(0, 1).toUpperCase()}</span>
        {props.wide && <span style={{ fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{username}</span>}
      </button>
      {state.open && (
        <div role="menu" style={{
          // position: fixed —— 宿主侧栏列 overflow:hidden 会裁剪 absolute 弹层
          // （2026-10-31 用户实测截图：菜单只剩一条边）。fixed 相对视口定位，
          // 不受任何祖先 overflow 裁剪；坐标按按钮实际盒子向下弹出。
          position: 'fixed', left: 8, bottom: 8, minWidth: 168, zIndex: 40,
          background: 'var(--bg-primary,#fff)', border: '1px solid var(--border-default,rgba(0,0,0,.12))',
          borderRadius: 10, padding: 6, boxShadow: '0 8px 24px rgba(0,0,0,.12)',
        }}>
          {isAdmin && (
            <button type="button" role="menuitem" onClick={() => {
              setState((previous) => ({ ...previous, open: false }))
              // 管理员模块已升级为侧边栏目的地（用户管理/模型配置 rail 入口），
              // 这里把主区切到用户管理面板，等价于点击该 rail 入口。
              try { window.dispatchEvent(new CustomEvent('bcp:open-admin', { detail: { panel: 'users' } })) } catch { /* 无所谓 */ }
            }} style={menuItemStyle}>{t('adminConsole')}</button>
          )}
          <button type="button" role="menuitem" onClick={() => {
            setState((previous) => ({ ...previous, open: false, dialog: 'password' }))
          }} style={menuItemStyle}>{t('changePassword')}</button>
          <button type="button" role="menuitem" onClick={() => { void logout() }} style={menuItemStyle}>{t('logOut')}</button>
          {version !== undefined && (
            <div style={{
              marginTop: 4, paddingTop: 6, borderTop: '1px solid var(--border-default,rgba(0,0,0,.08))',
              fontSize: 11, color: 'var(--fg-tertiary,#94a3b8)',
              display: 'flex', justifyContent: 'space-between', gap: 12,
            }}>
              <span>版本</span><span style={{ fontVariantNumeric: 'tabular-nums' }}>v{version}</span>
            </div>
          )}
        </div>
      )}
      {state.dialog === 'password' && (
        <ChangePasswordDialog
          t={t}
          close={() => { setState((previous) => ({ ...previous, dialog: 'none' })) }}
          notice={(text) => { setState((previous) => ({ ...previous, notice: text })) }}
        />
      )}
      {state.notice.length > 0 && (
        <div style={{
          position: 'fixed', bottom: 64, left: '50%', transform: 'translateX(-50%)',
          background: '#111827', color: '#fff', borderRadius: 8, padding: '8px 14px', fontSize: 13, zIndex: 60,
        }}>{state.notice}</div>
      )}
    </div>
  )
}

const menuItemStyle: React.CSSProperties = {
  display: 'block', width: '100%', textAlign: 'left', padding: '8px 10px',
  border: 'none', background: 'transparent', borderRadius: 6, cursor: 'pointer',
  fontSize: 13, color: 'var(--fg-primary,#111)',
}

/** 修改密码对话框：旧密码 + 新密码 + 确认。 */
export function ChangePasswordDialog(props: { t: (key: ForensicsLocaleKey) => string, close: () => void, notice: (text: string) => void }): ReactNode {
  const { t, close, notice } = props
  const [oldPassword, setOld] = useState('')
  const [fresh, setFresh] = useState('')
  const [again, setAgain] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const submit = async (): Promise<void> => {
    if (busy) return
    if (fresh !== again) {
      setError(t('passwordMismatch'))
      return
    }
    setBusy(true)
    setError('')
    try {
      await postJson('/bcp/api/auth/password', { oldPassword, newPassword: fresh })
      close()
      notice(t('passwordChanged'))
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div role="dialog" aria-modal="true" style={{
      position: 'fixed', inset: 0, zIndex: 80, background: 'rgba(15,23,42,.45)',
      display: 'flex', alignItems: 'center', justifyContent: 'center',
    }} onMouseDown={(event) => { if (event.target === event.currentTarget) close() }}>
      <form style={{
        width: 360, background: 'var(--bg-primary,#fff)', borderRadius: 12, padding: 24,
        display: 'flex', flexDirection: 'column', gap: 12,
        color: 'var(--fg-primary,#111)',
      }} onSubmit={(event) => { event.preventDefault(); void submit() }}>
        <h2 style={{ margin: 0, fontSize: 16 }}>{t('changePassword')}</h2>
        <label style={fieldStyle}><span>{t('currentPassword')}</span>
          <input type="password" value={oldPassword} required autoComplete="current-password"
            onChange={(event) => { setOld(event.target.value) }} style={inputStyle} />
        </label>
        <label style={fieldStyle}><span>{t('newPassword')}</span>
          <input type="password" value={fresh} required minLength={8} autoComplete="new-password"
            onChange={(event) => { setFresh(event.target.value) }} style={inputStyle} />
        </label>
        <label style={fieldStyle}><span>{t('confirmPassword')}</span>
          <input type="password" value={again} required minLength={8} autoComplete="new-password"
            onChange={(event) => { setAgain(event.target.value) }} style={inputStyle} />
        </label>
        {error.length > 0 && <p style={{ margin: 0, color: '#dc2626', fontSize: 13 }}>{error}</p>}
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 4 }}>
          <button type="button" onClick={close} style={{ ...buttonStyle, background: 'transparent', color: 'inherit', border: '1px solid var(--border-default,rgba(0,0,0,.2))' }}>{t('cancel')}</button>
          <button type="submit" disabled={busy} style={{ ...buttonStyle, opacity: busy ? 0.6 : 1 }}>{busy ? '…' : t('confirm')}</button>
        </div>
      </form>
    </div>
  )
}

const fieldStyle: React.CSSProperties = { display: 'flex', flexDirection: 'column', gap: 6, fontSize: 13 }
const inputStyle: React.CSSProperties = {
  height: 36, boxSizing: 'border-box', border: '1px solid var(--border-default,rgba(0,0,0,.16))', borderRadius: 8,
  padding: '0 10px', fontSize: 14, outline: 'none', background: 'transparent', color: 'inherit',
}
const buttonStyle: React.CSSProperties = {
  height: 34, border: 'none', borderRadius: 8, padding: '0 14px', fontSize: 13,
  background: 'var(--accent,#2563eb)', color: '#fff', cursor: 'pointer',
}
