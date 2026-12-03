/**
 * Admin console panels: user management and model configuration, mounted as
 * two sidebar destinations visible only to admins. They replace the cramped
 * modal console (2026-11-01 user feedback: the popup console and its
 * window.prompt chains were too crude). Each panel is a real form surface —
 * no browser prompts — backed by the same /bcp/api/users & /bcp/api/models
 * endpoints the modal used. A non-admin sees neither entry: the visibility
 * effect removes both rail seats until /bcp/api/auth/me reports admin.
 */
import { useEffect, useState, type ReactNode } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import { NS, type ForensicsLocaleKey } from './locales.ts'

/** The server-side view of a managed account. */
interface AdminUser {
  id: string
  username: string
  role: 'admin' | 'user'
  disabled?: boolean
  must_change_password?: boolean
  /** 最近一次成功登录的 ISO 时间；从未登录过则为 undefined。 */
  last_login_at?: string
}

/**
 * 把服务端的 ISO 时间渲染成本地 `YYYY-MM-DD HH:mm`。
 * @param iso - 服务端 `last_login_at`；缺省或不可解析时返回 undefined，
 *   由调用方换成「从未登录」文案（不猜时间、不显示 Invalid Date）。
 */
function formatLastLogin(iso?: string): string | undefined {
  if (iso === undefined || iso.length === 0) return undefined
  const at = new Date(iso)
  const time = at.getTime()
  if (!Number.isFinite(time)) return undefined
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`
}

/** One configured model endpoint. */
interface ModelProfile {
  id: string
  name: string
  base_url: string
  model: string
  api_key_masked?: string
  enabled?: boolean
  /** Optional tuning; absent = the engine default. */
  temperature?: number
  max_tokens?: number
  context_length?: number
  timeout?: number
  /** `'vision'` = 媒体画面识别端点；absent/`'analysis'` = 研判分析模型。 */
  role?: string
}

/** GET auth/me once; null while probing, undefined when signed out. */
function useMe(): 'probing' | 'admin' | 'other' {
  const [state, setState] = useState<'probing' | 'admin' | 'other'>('probing')
  useEffect(() => {
    let cancelled = false
    void fetch('/bcp/api/auth/me', { headers: { accept: 'application/json' } })
      .then(async (response) => {
        if (!response.ok) throw new Error(String(response.status))
        const payload = await response.json().catch(() => ({})) as { user?: { role?: string } }
        return payload.user?.role === 'admin' ? 'admin' : 'other'
      })
      .catch(() => 'other' as const)
      .then((value) => { if (!cancelled) setState(value) })
    return () => { cancelled = true }
  }, [])
  return state
}

async function callApi(path: string, init?: RequestInit): Promise<Record<string, unknown>> {
  const response = await fetch(path, {
    headers: { 'content-type': 'application/json', accept: 'application/json', ...(init?.headers ?? {}) },
    ...init,
  })
  const payload = await response.json().catch(() => ({})) as Record<string, unknown>
  if (!response.ok || payload.error !== undefined) {
    const error = payload.error as { message?: string } | undefined
    throw new Error(error?.message ?? `HTTP ${response.status}`)
  }
  return payload
}

const post = (path: string, body: unknown): Promise<Record<string, unknown>> =>
  callApi(path, { method: 'POST', body: JSON.stringify(body ?? {}) })

/* ── shared bits ─────────────────────────────────────────────────────── */

/** Panel chrome shared by both admin surfaces. */
function PanelFrame(props: { title: string, subtitle: string, children: ReactNode }): ReactNode {
  return (
    <div style={{
      flex: 1, minHeight: 0, overflow: 'auto', background: 'var(--bg-primary,#fff)',
      color: 'var(--fg-primary,#111)', padding: '28px 36px', display: 'flex',
      flexDirection: 'column', gap: 18, alignItems: 'flex-start',
    }}>
      <header>
        <h1 style={{ margin: 0, fontSize: 20, fontWeight: 600 }}>{props.title}</h1>
        <p style={{ margin: '6px 0 0', fontSize: 13, color: 'var(--fg-secondary,#6b7280)' }}>{props.subtitle}</p>
      </header>
      <div style={{ width: '100%', maxWidth: 880 }}>{props.children}</div>
    </div>
  )
}

const inputStyle: React.CSSProperties = {
  height: 34, border: '1px solid var(--border-default,rgba(0,0,0,.16))', borderRadius: 8,
  padding: '0 10px', fontSize: 13, outline: 'none', background: 'transparent', color: 'inherit', width: '100%',
}
const primaryButton: React.CSSProperties = {
  height: 32, border: 'none', borderRadius: 8, padding: '0 14px', fontSize: 13,
  background: 'var(--accent,#2563eb)', color: '#fff', cursor: 'pointer', whiteSpace: 'nowrap',
}
const ghostButton: React.CSSProperties = {
  height: 28, border: '1px solid var(--border-default,rgba(0,0,0,.2))', borderRadius: 7,
  padding: '0 10px', fontSize: 12, background: 'transparent', color: 'inherit', cursor: 'pointer', whiteSpace: 'nowrap',
}
const tableStyle: React.CSSProperties = {
  width: '100%', borderCollapse: 'collapse', fontSize: 13,
}
const cellStyle: React.CSSProperties = {
  padding: '9px 10px', borderBottom: '1px solid var(--border-soft,rgba(0,0,0,.08))',
  textAlign: 'left', verticalAlign: 'middle', whiteSpace: 'nowrap',
}

/** In-panel toast, auto-dismisses; avoids the host-wide fixed layer. */
function useFlash(): [string, (message: string) => void] {
  const [text, setText] = useState('')
  useEffect(() => {
    if (text.length === 0) return
    const timer = setTimeout(() => setText(''), 3200)
    return () => { clearTimeout(timer) }
  }, [text])
  return [text, setText]
}

/** Modal form sheet: the shared shell for create / edit / reset dialogs. */
function Sheet(props: { title: string, onClose: () => void, children: ReactNode }): ReactNode {
  return (
    <div role="dialog" aria-modal="true" style={{
      position: 'fixed', inset: 0, zIndex: 90, background: 'rgba(15,23,42,.45)',
      display: 'flex', alignItems: 'center', justifyContent: 'center',
    }} onMouseDown={(event) => { if (event.target === event.currentTarget) props.onClose() }}>
      <form style={{
        width: 400, background: 'var(--bg-primary,#fff)', borderRadius: 12, padding: 22,
        display: 'flex', flexDirection: 'column', gap: 12, color: 'var(--fg-primary,#111)',
        boxShadow: '0 16px 48px rgba(0,0,0,.18)',
      }} onSubmit={(event) => { event.preventDefault() }}>
        <h2 style={{ margin: 0, fontSize: 15 }}>{props.title}</h2>
        {props.children}
      </form>
    </div>
  )
}

const fieldLabel: React.CSSProperties = { display: 'flex', flexDirection: 'column', gap: 5, fontSize: 12, color: 'var(--fg-secondary,#6b7280)' }

/* ── user management ─────────────────────────────────────────────────── */

type UserSheet =
  | { kind: 'none' }
  | { kind: 'create' }
  | { kind: 'reset'; user: AdminUser }

function UsersPanel({ t }: { t: (key: ForensicsLocaleKey) => string }): ReactNode {
  const [users, setUsers] = useState<AdminUser[]>([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [sheet, setSheet] = useState<UserSheet>({ kind: 'none' })
  const [flash, setFlash] = useFlash()

  const reload = async (): Promise<void> => {
    try {
      const payload = await callApi('/bcp/api/users')
      setUsers((payload.users ?? []) as AdminUser[])
      setError('')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    }
  }
  useEffect(() => { void reload() }, [])

  const act = async (label: string, run: () => Promise<unknown>): Promise<void> => {
    if (busy) return
    setBusy(true)
    try {
      await run()
      setFlash(label)
      await reload()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <PanelFrame title={t('userManagement')} subtitle={t('userManagementHint')}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', width: '100%' }}>
        <span style={{ fontSize: 13, color: 'var(--fg-secondary,#6b7280)' }}>{`${users.length} 个账号`}</span>
        <button type="button" style={primaryButton} onClick={() => { setSheet({ kind: 'create' }) }}>{t('createAccount')}</button>
      </div>
      {error.length > 0 && <p style={{ margin: 0, color: '#dc2626', fontSize: 13 }}>{error}</p>}
      {flash.length > 0 && <p style={{ margin: 0, color: '#059669', fontSize: 13 }}>{flash}</p>}
      <table style={tableStyle}>
        <thead>
          <tr>
            <th style={cellStyle}>{t('colUsername')}</th>
            <th style={cellStyle}>{t('colRole')}</th>
            <th style={cellStyle}>{t('colStatus')}</th>
            <th style={cellStyle}>{t('colLastLogin')}</th>
            <th style={cellStyle}>{t('colOps')}</th>
          </tr>
        </thead>
        <tbody>
          {users.map((user) => (
              <tr key={user.id}>
                <td style={{ ...cellStyle, fontWeight: 600 }}>
                  {user.username}
                  {user.must_change_password === true && <span style={{ marginLeft: 8, fontSize: 12, color: '#d97706' }}>{t('pendingReset')}</span>}
                </td>
                <td style={cellStyle}>{user.role === 'admin' ? t('roleAdmin') : t('roleUser')}</td>
                <td style={cellStyle}>
                  <span style={{ color: user.disabled === true ? '#dc2626' : '#059669' }}>
                    {user.disabled === true ? t('statusDisabled') : t('statusActive')}
                  </span>
                </td>
                <td style={cellStyle}>{formatLastLogin(user.last_login_at) ?? t('neverLogin')}</td>
                <td style={{ ...cellStyle, display: 'flex', gap: 6 }}>
                  <button type="button" style={ghostButton} disabled={busy}
                    onClick={() => { setSheet({ kind: 'reset', user }) }}>{t('resetPassword')}</button>
                  <button type="button" style={ghostButton} disabled={busy}
                    onClick={() => { void act(user.disabled === true ? t('enabled') : t('disabled'), () => post(`/bcp/api/users/${encodeURIComponent(user.id)}/${user.disabled === true ? 'enable' : 'disable'}`, {})) }}>
                    {user.disabled === true ? t('enable') : t('disable')}
                  </button>
                  <button type="button" style={ghostButton} disabled={busy}
                    onClick={() => { void act(user.role === 'admin' ? t('demoted') : t('promoted'), () => post(`/bcp/api/users/${encodeURIComponent(user.id)}/${user.role === 'admin' ? 'demote' : 'promote'}`, {})) }}>
                    {user.role === 'admin' ? t('demote') : t('promote')}
                  </button>
                </td>
              </tr>
          ))}
          {users.length === 0 && error.length === 0 && (
            <tr><td style={cellStyle} colSpan={5}>{t('loading')}</td></tr>
          )}
        </tbody>
      </table>
      {sheet.kind === 'create' && (
        <CreateUserSheet
          t={t}
          onClose={() => { setSheet({ kind: 'none' }) }}
          onDone={(message) => { setSheet({ kind: 'none' }); setFlash(message); void reload() }}
        />
      )}
      {sheet.kind === 'reset' && (
        <ResetSheet
          t={t}
          username={sheet.user.username}
          onClose={() => { setSheet({ kind: 'none' }) }}
          onDone={(message) => { setSheet({ kind: 'none' }); setFlash(message); void reload() }}
        />
      )}
    </PanelFrame>
  )
}

/** Create-account sheet: username + initial password, replaces window.prompt. */
function CreateUserSheet(props: { t: (key: ForensicsLocaleKey) => string, onClose: () => void, onDone: (message: string) => void }): ReactNode {
  const { t } = props
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const submit = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const payload = await post('/bcp/api/users', { username, password })
      const initial = typeof payload.initial_password === 'string' && payload.initial_password.length > 0
        ? payload.initial_password
        : password
      props.onDone(`${t('accountCreated')}：${username} · ${t('initialPassword')} ${initial}`)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
      setBusy(false)
    }
  }
  return (
    <Sheet title={t('createAccount')} onClose={props.onClose}>
      <label style={fieldLabel}>{t('colUsername')}
        <input value={username} required minLength={2} maxLength={32} autoFocus style={inputStyle}
          onChange={(event) => { setUsername(event.target.value) }} />
      </label>
      <label style={fieldLabel}>{t('initialPasswordLabel')}
        <input value={password} required minLength={8} style={inputStyle}
          onChange={(event) => { setPassword(event.target.value) }} />
      </label>
      <p style={{ margin: 0, fontSize: 12, color: 'var(--fg-secondary,#6b7280)' }}>{t('initialPasswordHint')}</p>
      {error.length > 0 && <p style={{ margin: 0, color: '#dc2626', fontSize: 13 }}>{error}</p>}
      <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
        <button type="button" style={ghostButton} onClick={props.onClose}>{t('cancel')}</button>
        <button type="button" style={primaryButton} disabled={busy} onClick={() => { void submit() }}>{busy ? '…' : t('confirm')}</button>
      </div>
    </Sheet>
  )
}

/** Reset-password sheet: server generates, admin copies for the user. */
function ResetSheet(props: { t: (key: ForensicsLocaleKey) => string, username: string, onClose: () => void, onDone: (message: string) => void }): ReactNode {
  const { t } = props
  const [generated, setGenerated] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const submit = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const payload = await post(`/bcp/api/users/${encodeURIComponent(props.username)}/reset-password`, {})
      setGenerated(typeof payload.password === 'string' ? payload.password : '')
      props.onDone(`${props.username} · ${t('newPasswordIs')} ${typeof payload.password === 'string' ? payload.password : ''}`)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Sheet title={`${t('resetPassword')} · ${props.username}`} onClose={props.onClose}>
      {generated.length === 0
        ? (
          <>
            <p style={{ margin: 0, fontSize: 13 }}>{t('resetPasswordHint')}</p>
            {error.length > 0 && <p style={{ margin: 0, color: '#dc2626', fontSize: 13 }}>{error}</p>}
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <button type="button" style={ghostButton} onClick={props.onClose}>{t('cancel')}</button>
              <button type="button" style={primaryButton} disabled={busy} onClick={() => { void submit() }}>{busy ? '…' : t('confirm')}</button>
            </div>
          </>
        )
        : (
          <>
            <p style={{ margin: 0, fontSize: 13 }}>{t('newPasswordIs')}</p>
            <code style={{ fontSize: 16, fontWeight: 700, userSelect: 'all' }}>{generated}</code>
            <p style={{ margin: 0, fontSize: 12, color: '#d97706' }}>{t('copyOnceHint')}</p>
            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <button type="button" style={primaryButton} onClick={props.onClose}>{t('confirm')}</button>
            </div>
          </>
        )}
    </Sheet>
  )
}

/* ── model configuration ─────────────────────────────────────────────── */

type ModelSheet =
  | { kind: 'none' }
  | { kind: 'create' }
  | { kind: 'edit'; profile: ModelProfile }

function ModelsPanel({ t }: { t: (key: ForensicsLocaleKey) => string }): ReactNode {
  const [profiles, setProfiles] = useState<ModelProfile[]>([])
  const [defaultId, setDefaultId] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [sheet, setSheet] = useState<ModelSheet>({ kind: 'none' })
  const [flash, setFlash] = useFlash()

  const reload = async (): Promise<void> => {
    try {
      const payload = await callApi('/bcp/api/models')
      setProfiles((payload.profiles ?? []) as ModelProfile[])
      setDefaultId(typeof payload.defaultId === 'string' ? payload.defaultId : '')
      setError('')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    }
  }
  useEffect(() => { void reload() }, [])

  const act = async (label: string, run: () => Promise<unknown>): Promise<void> => {
    if (busy) return
    setBusy(true)
    try {
      const payload = await run()
      const message = typeof (payload as { message?: string }).message === 'string'
        ? (payload as { message: string }).message
        : label
      setFlash(message)
      await reload()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <PanelFrame title={t('modelConfig')} subtitle={t('modelConfigHint')}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', width: '100%' }}>
        <span style={{ fontSize: 13, color: 'var(--fg-secondary,#6b7280)' }}>
          {defaultId.length > 0 ? `${t('currentDefault')}：${profiles.find(p => p.id === defaultId)?.name ?? defaultId}` : t('noDefault')}
        </span>
        <button type="button" style={primaryButton} onClick={() => { setSheet({ kind: 'create' }) }}>{t('addProfile')}</button>
      </div>
      {error.length > 0 && <p style={{ margin: 0, color: '#dc2626', fontSize: 13 }}>{error}</p>}
      {flash.length > 0 && <p style={{ margin: 0, color: '#059669', fontSize: 13 }}>{flash}</p>}
      <table style={tableStyle}>
        <thead>
          <tr>
            <th style={cellStyle}>{t('colName')}</th>
            <th style={cellStyle}>{t('colBaseUrl')}</th>
            <th style={cellStyle}>{t('colModel')}</th>
            <th style={cellStyle}>{t('colApiKey')}</th>
            <th style={cellStyle}>{t('colOps')}</th>
          </tr>
        </thead>
        <tbody>
          {profiles.map((profile) => (
            <tr key={profile.id}>
              <td style={{ ...cellStyle, fontWeight: 600 }}>
                {profile.name}
                {profile.role === 'vision' && <span style={{ marginLeft: 8, fontSize: 12, color: '#7c3aed' }}>视觉</span>}
                {profile.role !== 'vision' && profile.id === defaultId && <span style={{ marginLeft: 8, fontSize: 12, color: '#2563eb' }}>{t('defaultBadge')}</span>}
                {profile.enabled === false && <span style={{ marginLeft: 8, fontSize: 12, color: '#dc2626' }}>{t('statusDisabled')}</span>}
              </td>
              <td style={{ ...cellStyle, fontFamily: 'monospace', fontSize: 12, maxWidth: 240, overflow: 'hidden', textOverflow: 'ellipsis' }}>{profile.base_url}</td>
              <td style={cellStyle}>{profile.model}</td>
              <td style={{ ...cellStyle, fontFamily: 'monospace', fontSize: 12 }}>{profile.api_key_masked ?? '—'}</td>
              <td style={{ ...cellStyle, display: 'flex', gap: 6 }}>
                {profile.role !== 'vision' && profile.id !== defaultId && (
                  <button type="button" style={ghostButton} disabled={busy}
                    onClick={() => { void act(t('defaultSet'), () => post('/bcp/api/models/default', { id: profile.id })) }}>{t('setDefault')}</button>
                )}
                <button type="button" style={ghostButton} disabled={busy}
                  onClick={() => { void act('', () => post('/bcp/api/models/test', { id: profile.id })) }}>{t('testConn')}</button>
                <button type="button" style={ghostButton} disabled={busy}
                  onClick={() => { setSheet({ kind: 'edit', profile }) }}>{t('edit')}</button>
                <button type="button" style={ghostButton} disabled={busy}
                  onClick={() => {
                    // 删除要确认：在面板内二次确认，不用 window.confirm。
                    if (window.confirm(`${t('deleteConfirm')}「${profile.name}」？`)) {
                      void act(t('deleted'), () => post(`/bcp/api/models/${encodeURIComponent(profile.id)}/delete`, {}))
                    }
                  }}>{t('delete')}</button>
              </td>
            </tr>
          ))}
          {profiles.length === 0 && error.length === 0 && (
            <tr><td style={cellStyle} colSpan={5}>{t('noProfilesYet')}</td></tr>
          )}
        </tbody>
      </table>
      {(sheet.kind === 'create' || sheet.kind === 'edit') && (
        <ModelSheetForm
          t={t}
          existing={sheet.kind === 'edit' ? sheet.profile : undefined}
          onClose={() => { setSheet({ kind: 'none' }) }}
          onDone={(message) => { setSheet({ kind: 'none' }); setFlash(message); void reload() }}
        />
      )}
    </PanelFrame>
  )
}

/** Add/edit model endpoint sheet; blank key keeps the stored one on edit. */
function ModelSheetForm(props: { t: (key: ForensicsLocaleKey) => string, existing?: ModelProfile | undefined, onClose: () => void, onDone: (message: string) => void }): ReactNode {
  const { t, existing } = props
  const [name, setName] = useState(existing?.name ?? '')
  const [baseUrl, setBaseUrl] = useState(existing?.base_url ?? '')
  const [model, setModel] = useState(existing?.model ?? '')
  const [apiKey, setApiKey] = useState('')
  // 用途：analysis=研判分析（默认），vision=媒体画面识别（图片/视频描述队列用）。
  const [role, setRole] = useState(existing?.role === 'vision' ? 'vision' : 'analysis')
  // Optional tuning; blank = the engine default. Strings on purpose so the
  // inputs can be empty without flirting with NaN.
  const [temperature, setTemperature] = useState(existing?.temperature === undefined ? '' : String(existing.temperature))
  const [maxTokens, setMaxTokens] = useState(existing?.max_tokens === undefined ? '' : String(existing.max_tokens))
  const [contextLength, setContextLength] = useState(existing?.context_length === undefined ? '' : String(existing.context_length))
  const [timeoutSec, setTimeoutSec] = useState(existing?.timeout === undefined ? '' : String(existing.timeout))
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const submit = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const body: Record<string, string> = { name, baseUrl, model, role }
      if (apiKey.length > 0) body.apiKey = apiKey
      // Tuning rides only when named: '' would mean "clear", which on create
      // is meaningless (nothing to clear) and on edit is not what a leftover
      // empty box intends.
      if (temperature.trim().length > 0) body.temperature = temperature.trim()
      if (maxTokens.trim().length > 0) body.maxTokens = maxTokens.trim()
      if (contextLength.trim().length > 0) body.contextLength = contextLength.trim()
      if (timeoutSec.trim().length > 0) body.timeout = timeoutSec.trim()
      if (existing === undefined) await post('/bcp/api/models', body)
      else await post(`/bcp/api/models/${encodeURIComponent(existing.id)}`, body)
      props.onDone(existing === undefined ? t('saved') : t('saved'))
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
      setBusy(false)
    }
  }
  return (
    <Sheet title={existing === undefined ? t('addProfile') : `${t('edit')} · ${existing.name}`} onClose={props.onClose}>
      <label style={fieldLabel}>{t('colName')}
        <input value={name} required autoFocus style={inputStyle} onChange={(event) => { setName(event.target.value) }} />
      </label>
      <label style={fieldLabel}>用途
        <select value={role} style={inputStyle} onChange={(event) => { setRole(event.target.value) }}>
          <option value="analysis">研判分析（检材批跑 / 会话对话）</option>
          <option value="vision">视觉识别（图片 / 视频画面描述）</option>
        </select>
      </label>
      {role === 'vision' && (
        <p style={{ margin: 0, fontSize: 12, color: '#7c3aed' }}>
          视觉模型用于媒体识别队列（不是分析对话），保存后立即生效；普通用户在分析时不会看到它。
        </p>
      )}
      <label style={fieldLabel}>{t('colBaseUrl')}
        <input value={baseUrl} required type="url" placeholder="https://api.example.com/v1" style={inputStyle}
          onChange={(event) => { setBaseUrl(event.target.value) }} />
      </label>
      <label style={fieldLabel}>{t('colModel')}
        <input value={model} required style={inputStyle} onChange={(event) => { setModel(event.target.value) }} />
      </label>
      <label style={fieldLabel}>{existing === undefined ? t('colApiKey') : t('apiKeyKeepHint')}
        <input value={apiKey} type="password" style={inputStyle} onChange={(event) => { setApiKey(event.target.value) }} />
      </label>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px 14px' }}>
        <label style={fieldLabel}>温度（留空 = 默认 0.3）
          <input value={temperature} type="number" min={0} max={2} step={0.1} placeholder="0.3" style={inputStyle}
            onChange={(event) => { setTemperature(event.target.value) }} />
        </label>
        <label style={fieldLabel}>输出上限 tokens（留空 = 默认）
          <input value={maxTokens} type="number" min={256} step={1} placeholder="131072" style={inputStyle}
            onChange={(event) => { setMaxTokens(event.target.value) }} />
        </label>
        <label style={fieldLabel}>上下文长度 tokens（留空 = 默认）
          <input value={contextLength} type="number" min={1024} step={1} placeholder="1000000" style={inputStyle}
            onChange={(event) => { setContextLength(event.target.value) }} />
        </label>
        <label style={fieldLabel}>请求超时 秒（留空 = 默认 900）
          <input value={timeoutSec} type="number" min={10} max={3600} step={1} placeholder="900" style={inputStyle}
            onChange={(event) => { setTimeoutSec(event.target.value) }} />
        </label>
      </div>
      {error.length > 0 && <p style={{ margin: 0, color: '#dc2626', fontSize: 13 }}>{error}</p>}
      <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
        <button type="button" style={ghostButton} onClick={props.onClose}>{t('cancel')}</button>
        <button type="button" style={primaryButton} disabled={busy} onClick={() => { void submit() }}>{busy ? '…' : t('confirm')}</button>
      </div>
    </Sheet>
  )
}

/* ── audit query (D6-b) ──────────────────────────────────────────────── */

/** One audit-log line as served by GET /bcp/api/audit (JSONL passthrough). */
interface AuditEntry {
  ts: string
  action: string
  user?: string
  task?: string
  caseId?: string
  session?: string
  name?: string
  target?: string
  role?: string
  status?: string
  format?: string
  clues?: number
  [key: string]: unknown
}

/** 把一条审计行的已知字段拼成人话详情；未消费的键按 k=v 附在尾部。 */
function auditDetail(entry: AuditEntry): string {
  const parts: string[] = []
  if (typeof entry.task === 'string' && entry.task.length > 0) parts.push(`检材 ${entry.task}`)
  if (typeof entry.caseId === 'string' && entry.caseId.length > 0) parts.push(`案件 ${entry.caseId}`)
  if (typeof entry.session === 'string' && entry.session.length > 0) parts.push(`会话 ${entry.session}…`)
  if (typeof entry.target === 'string' && entry.target.length > 0) parts.push(`目标 ${entry.target}`)
  if (typeof entry.name === 'string' && entry.name.length > 0) parts.push(entry.name)
  if (typeof entry.role === 'string' && entry.role.length > 0) parts.push(`角色 ${entry.role}`)
  if (typeof entry.status === 'string' && entry.status.length > 0) parts.push(`状态 ${entry.status}`)
  if (typeof entry.format === 'string' && entry.format.length > 0) parts.push(`格式 ${entry.format}`)
  if (typeof entry.clues === 'number') parts.push(`引用线索 ${entry.clues} 条`)
  if (typeof entry.message === 'string' && entry.message.length > 0) parts.push(String(entry.message))
  const known = new Set(['ts', 'action', 'user', 'task', 'caseId', 'session', 'target', 'name', 'role', 'status', 'format', 'clues', 'message'])
  for (const [key, value] of Object.entries(entry)) {
    if (known.has(key) || value === undefined || value === null) continue
    parts.push(`${key}=${String(value)}`)
  }
  return parts.join(' · ')
}

function formatAuditTime(iso: string): string {
  const at = new Date(iso)
  if (!Number.isFinite(at.getTime())) return iso
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`
}

function AuditPanel({ t }: { t: (key: ForensicsLocaleKey) => string }): ReactNode {
  const [entries, setEntries] = useState<AuditEntry[]>([])
  const [total, setTotal] = useState(0)
  const [nextBefore, setNextBefore] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  // 过滤条件：输入框里是草稿，点「查询」才落到 applied 真正生效。
  const [draftUser, setDraftUser] = useState('')
  const [draftAction, setDraftAction] = useState('')
  const [draftTask, setDraftTask] = useState('')
  const [applied, setApplied] = useState<{ user: string, action: string, task: string }>({ user: '', action: '', task: '' })

  const buildUrl = (before: string): string => {
    const query = new URLSearchParams()
    if (applied.user.length > 0) query.set('user', applied.user)
    if (applied.action.length > 0) query.set('action', applied.action)
    if (applied.task.length > 0) query.set('task', applied.task)
    if (before.length > 0) query.set('before', before)
    return `/bcp/api/audit${query.toString().length > 0 ? `?${query.toString()}` : ''}`
  }

  const load = async (append: boolean, before = ''): Promise<void> => {
    if (busy) return
    setBusy(true)
    try {
      const payload = await callApi(buildUrl(before))
      const fresh = (payload.entries ?? []) as AuditEntry[]
      setEntries((current) => (append ? [...current, ...fresh] : fresh))
      setTotal(typeof payload.total === 'number' ? payload.total : fresh.length)
      setNextBefore(typeof payload.nextBefore === 'string' ? payload.nextBefore : '')
      setError('')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(false)
    }
  }
  useEffect(() => { void load(false) }, [applied])

  return (
    <PanelFrame title={t('auditQuery')} subtitle={t('auditQueryHint')}>
      <div style={{ display: 'flex', gap: 10, width: '100%', flexWrap: 'wrap', alignItems: 'flex-end' }}>
        <label style={{ ...fieldLabel, flex: '1 1 160px' }}>{t('auditFilterUser')}
          <input value={draftUser} style={inputStyle} onChange={(event) => { setDraftUser(event.target.value) }} />
        </label>
        <label style={{ ...fieldLabel, flex: '1 1 200px' }}>{t('auditFilterAction')}
          <input value={draftAction} placeholder="clue.* / login.failed / case.delete" style={inputStyle}
            onChange={(event) => { setDraftAction(event.target.value) }} />
        </label>
        <label style={{ ...fieldLabel, flex: '1 1 200px' }}>{t('auditFilterTask')}
          <input value={draftTask} style={inputStyle} onChange={(event) => { setDraftTask(event.target.value) }} />
        </label>
        <button type="button" style={primaryButton} disabled={busy}
          onClick={() => { setApplied({ user: draftUser.trim(), action: draftAction.trim(), task: draftTask.trim() }) }}>
          {t('auditFilterApply')}
        </button>
        <button type="button" style={ghostButton} disabled={busy}
          onClick={() => {
            setDraftUser(''); setDraftAction(''); setDraftTask('')
            setApplied({ user: '', action: '', task: '' })
          }}>{t('auditFilterReset')}</button>
      </div>
      {error.length > 0 && <p style={{ margin: 0, color: '#dc2626', fontSize: 13 }}>{error}</p>}
      <div style={{ width: '100%' }}>
        <table style={tableStyle}>
          <thead>
            <tr>
              <th style={cellStyle}>{t('auditColTime')}</th>
              <th style={cellStyle}>{t('auditColUser')}</th>
              <th style={cellStyle}>{t('auditColAction')}</th>
              <th style={cellStyle}>{t('auditColDetail')}</th>
            </tr>
          </thead>
          <tbody>
            {entries.map((entry, index) => (
              <tr key={`${entry.ts}-${index}`}>
                <td style={{ ...cellStyle, fontFamily: 'monospace', fontSize: 12 }}>{formatAuditTime(entry.ts)}</td>
                <td style={cellStyle}>{entry.user ?? t('auditNone')}</td>
                <td style={{ ...cellStyle, fontFamily: 'monospace', fontSize: 12,
                  color: entry.action.endsWith('denied') || entry.action.endsWith('failed') ? '#dc2626' : 'inherit' }}>
                  {entry.action}
                </td>
                <td style={{ ...cellStyle, whiteSpace: 'normal', color: 'var(--fg-secondary,#6b7280)' }}>{auditDetail(entry)}</td>
              </tr>
            ))}
            {entries.length === 0 && error.length === 0 && !busy && (
              <tr><td style={cellStyle} colSpan={4}>{t('auditEmpty')}</td></tr>
            )}
          </tbody>
        </table>
      </div>
      <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
        {nextBefore.length > 0
          ? <button type="button" style={ghostButton} disabled={busy}
              onClick={() => { void load(true, nextBefore) }}>{t('auditLoadMore')}</button>
          : (entries.length > 0 ? <span style={{ fontSize: 12, color: 'var(--fg-secondary,#6b7280)' }}>{t('auditNoMore')}</span> : null)}
        <span style={{ fontSize: 12, color: 'var(--fg-secondary,#6b7280)' }}>{`${entries.length} / ${total}`}</span>
      </div>
    </PanelFrame>
  )
}

/* ── export ──────────────────────────────────────────────────────────── */

/** Owner share either admin panel receives. */
export type AdminPanelProps = PropsLocale<typeof NS> & Pick<PropsRuntime<'root'>, 'useSessions' | 'usePanelInfo'>

/** 用户管理面板（侧边栏 main 座）。 */
export function UserManagementPanel(props: AdminPanelProps): ReactNode {
  const me = useMe()
  const { t } = props
  if (me === 'probing') {
    return <PanelFrame title={t('userManagement')} subtitle={t('loading')}><span />
    </PanelFrame>
  }
  if (me !== 'admin') {
    return <PanelFrame title={t('adminOnly')} subtitle={t('adminOnlyHint')}><span /></PanelFrame>
  }
  return <UsersPanel t={t} />
}

/** 模型配置面板（侧边栏 main 座）。 */
export function ModelConfigPanel(props: AdminPanelProps): ReactNode {
  const me = useMe()
  const { t } = props
  if (me === 'probing') {
    return <PanelFrame title={t('modelConfig')} subtitle={t('loading')}><span /></PanelFrame>
  }
  if (me !== 'admin') {
    return <PanelFrame title={t('adminOnly')} subtitle={t('adminOnlyHint')}><span /></PanelFrame>
  }
  return <ModelsPanel t={t} />
}

/** 审计日志面板（侧边栏 main 座，admin 专用；D6-b G4 可追溯）。 */
export function AuditQueryPanel(props: AdminPanelProps): ReactNode {
  const me = useMe()
  const { t } = props
  if (me === 'probing') {
    return <PanelFrame title={t('auditQuery')} subtitle={t('loading')}><span /></PanelFrame>
  }
  if (me !== 'admin') {
    return <PanelFrame title={t('adminOnly')} subtitle={t('adminOnlyHint')}><span /></PanelFrame>
  }
  return <AuditPanel t={t} />
}

/* ══════════════ 专家管理面板（一期自建入口，形态复刻模型配置） ══════════════ */

interface ExpertRowView {
  id: string
  name: string
  profession: string
  description: string
  match: { moduleFamilies: string[], keywords: string[] }
  quickPrompts: string[]
  promptMd: string
  builtin: boolean
}
type ExpertSheet = { kind: 'none' } | { kind: 'edit', expert: ExpertRowView } | { kind: 'create' }
const EMPTY_EXPERT: ExpertRowView = {
  id: '', name: '', profession: '', description: '',
  match: { moduleFamilies: [], keywords: [] }, quickPrompts: ['', '', ''],
  promptMd: '', builtin: false,
}
const PROMPT_TEMPLATE = [
  '# 专家名称', '', '## 角色', '你是一位专攻 X 的研判专家，当前以「X」视角主导这条对话。', '',
  '## 核心能力', '- 能力一：……', '- 能力二：……', '',
  '## 工作流程', '1. 先用 bcp_stats 摸清数据形状。', '2. 按专项路径深挖并跨模块互证。', '',
  '## 输出规范', '- evidence 逐字引用原文，带时间与真实 record_id。', '- suspicion 分级写明依据。', '',
  '## 注意事项', '- 通用质量纪律照常生效；本提示词只叠加专项方向。',
].join('\n')

function ExpertEditor(props: {
  sheet: ExpertSheet, t: (key: ForensicsLocaleKey) => string,
  onClose: () => void, onSave: (row: ExpertRowView) => void, busy: boolean,
}): ReactNode {
  const { sheet, t, onClose, onSave, busy } = props
  if (sheet.kind === 'none') return null
  const [draft, setDraft] = useState<ExpertRowView>(sheet.kind === 'edit' ? sheet.expert : EMPTY_EXPERT)
  const patch = (p: Partial<ExpertRowView>): void => setDraft(prev => ({ ...prev, ...p }))
  const idReadOnly = sheet.kind === 'edit'
  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.42)', display: 'flex',
      alignItems: 'center', justifyContent: 'center', zIndex: 60 }}>
      <div style={{ width: 'min(720px,92vw)', maxHeight: '88vh', overflow: 'auto', padding: 22,
        borderRadius: 12, background: 'var(--bg-primary,#fff)', color: 'var(--fg-primary,#111)',
        display: 'flex', flexDirection: 'column', gap: 12 }}>
        <h2 style={{ margin: 0, fontSize: 17 }}>{sheet.kind === 'edit' ? t('expertEdit') : t('expertCreate')}</h2>
        <label style={{ fontSize: 12 }}>{t('expertId')}（小写字母/数字/连字符，创建后不可改）
          <input style={{ ...inputStyle, marginTop: 4 }} value={draft.id} disabled={idReadOnly}
            onChange={e => patch({ id: e.target.value.toLowerCase() })} placeholder="my-expert" />
        </label>
        <label style={{ fontSize: 12 }}>{t('expertName')}
          <input style={{ ...inputStyle, marginTop: 4 }} value={draft.name}
            onChange={e => patch({ name: e.target.value })} />
        </label>
        <label style={{ fontSize: 12 }}>{t('expertProfession')}
          <input style={{ ...inputStyle, marginTop: 4 }} value={draft.profession}
            onChange={e => patch({ profession: e.target.value })} />
        </label>
        <label style={{ fontSize: 12 }}>{t('expertDesc')}
          <input style={{ ...inputStyle, marginTop: 4 }} value={draft.description}
            onChange={e => patch({ description: e.target.value })} />
        </label>
        <label style={{ fontSize: 12 }}>{t('expertFamilies')}（逗号分隔，如 02,03,07）
          <input style={{ ...inputStyle, marginTop: 4 }}
            value={draft.match.moduleFamilies.join(',')}
            onChange={e => patch({ match: { ...draft.match,
              moduleFamilies: e.target.value.split(/[,，]/u).map(x => x.trim()).filter(Boolean) } })} />
        </label>
        <label style={{ fontSize: 12 }}>{t('expertKeywords')}（逗号分隔）
          <input style={{ ...inputStyle, marginTop: 4 }}
            value={draft.match.keywords.join(',')}
            onChange={e => patch({ match: { ...draft.match,
              keywords: e.target.value.split(/[,，]/u).map(x => x.trim()).filter(Boolean) } })} />
        </label>
        <div style={{ fontSize: 12 }}>{t('expertQuick')}
          {[0, 1, 2].map(i => (
            <input key={i} style={{ ...inputStyle, marginTop: 4 }} value={draft.quickPrompts[i] ?? ''}
              onChange={e => {
                const next = [...draft.quickPrompts]
                next[i] = e.target.value
                patch({ quickPrompts: next })
              }} />
          ))}
        </div>
        <label style={{ fontSize: 12 }}>prompt.md
          <button type="button" style={{ ...ghostButton, marginLeft: 8 }}
            onClick={() => patch({ promptMd: PROMPT_TEMPLATE })}>{t('expertFillTemplate')}</button>
          <textarea style={{ ...inputStyle, height: 240, marginTop: 4, padding: 10,
            fontFamily: 'monospace', lineHeight: 1.5, resize: 'vertical' }}
            value={draft.promptMd} onChange={e => patch({ promptMd: e.target.value })} />
        </label>
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
          <button type="button" style={ghostButton} onClick={onClose}>{t('cancel')}</button>
          <button type="button" style={primaryButton} disabled={busy}
            onClick={() => onSave(draft)}>{t('save')}</button>
        </div>
      </div>
    </div>
  )
}

function ExpertsPanelInner({ t }: { t: (key: ForensicsLocaleKey) => string }): ReactNode {
  const [rows, setRows] = useState<ExpertRowView[]>([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [sheet, setSheet] = useState<ExpertSheet>({ kind: 'none' })
  const [flash, setFlash] = useFlash()

  const reload = async (): Promise<void> => {
    try {
      const payload = await callApi('/bcp/api/experts')
      setRows((payload.experts ?? []) as ExpertRowView[])
      setError('')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    }
  }
  useEffect(() => { void reload() }, [])

  const save = async (draft: ExpertRowView): Promise<void> => {
    if (busy) return
    setBusy(true)
    try {
      const op = sheet.kind === 'edit' ? 'update' : 'create'
      await callApi('/bcp/api/experts', { method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ op, ...draft }) })
      setSheet({ kind: 'none' })
      setFlash(t('saved'))
      await reload()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(false)
    }
  }
  const remove = async (row: ExpertRowView): Promise<void> => {
    if (busy || row.builtin) return
    setBusy(true)
    try {
      await callApi('/bcp/api/experts', { method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ op: 'delete', id: row.id }) })
      setFlash(t('deleted'))
      await reload()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <PanelFrame title={t('expertPanel')} subtitle={t('expertPanelHint')}>
      {flash.length > 0 ? <div style={{ fontSize: 12, color: '#15803d' }}>{flash}</div> : null}
      {error.length > 0 ? <div style={{ fontSize: 12, color: '#b91c1c' }}>{error}</div> : null}
      <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 10 }}>
        <button type="button" style={primaryButton} onClick={() => setSheet({ kind: 'create' })}>{t('expertCreate')}</button>
      </div>
      <table style={tableStyle}>
        <thead><tr>
          <th style={cellStyle}>{t('expertName')}</th><th style={cellStyle}>{t('expertProfession')}</th>
          <th style={cellStyle}>{t('expertFamilies')}</th><th style={cellStyle}>{t('expertOperations')}</th>
        </tr></thead>
        <tbody>
          {rows.map(row => (
            <tr key={row.id}>
              <td style={cellStyle}><b>{row.name}</b>{row.builtin
                ? <span style={{ marginLeft: 6, fontSize: 11, color: '#2563eb' }}>{t('expertBuiltin')}</span>
                : null}<div style={{ fontSize: 11, color: '#6b7280' }}>{row.id}</div></td>
              <td style={cellStyle}>{row.profession || '—'}</td>
              <td style={cellStyle}>{row.match.moduleFamilies.length > 0
                ? row.match.moduleFamilies.join(' / ') : '—'}</td>
              <td style={cellStyle}>
                <button type="button" style={ghostButton} disabled={row.builtin || busy}
                  onClick={() => setSheet({ kind: 'edit', expert: row })}>{t('edit')}</button>
                <button type="button" style={{ ...ghostButton, marginLeft: 6 }} disabled={row.builtin || busy}
                  onClick={() => { void remove(row) }}>{t('delete')}</button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <ExpertEditor sheet={sheet} t={t} busy={busy} onClose={() => setSheet({ kind: 'none' })} onSave={save} />
    </PanelFrame>
  )
}

/** 专家管理面板（侧边栏 main 座，admin 专用）。 */
export function ExpertsPanel(props: AdminPanelProps): ReactNode {
  const me = useMe()
  const { t } = props
  if (me === 'probing') {
    return <PanelFrame title={t('expertPanel')} subtitle={t('loading')}><span /></PanelFrame>
  }
  if (me !== 'admin') {
    return <PanelFrame title={t('expertPanel')} subtitle={t('adminOnlyHint')}><span /></PanelFrame>
  }
  return <ExpertsPanelInner t={t} />
}
