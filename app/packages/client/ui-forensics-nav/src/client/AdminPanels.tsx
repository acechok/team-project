/**
 * Admin console panels: user management and model configuration, mounted as
 * two sidebar destinations visible only to admins. They replace the cramped
 * modal console (2026-11-01 user feedback: the popup console and its
 * window.prompt chains were too crude). Each panel is a real form surface —
 * no browser prompts — backed by the same /bcp/api/users & /bcp/api/models
 * endpoints the modal used. A non-admin sees neither entry: the visibility
 * effect removes both rail seats until /bcp/api/auth/me reports admin.
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import { IngestWizard } from './IngestWizard.tsx'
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
  height: 34, boxSizing: 'border-box', border: '1px solid var(--border-default,rgba(0,0,0,.16))', borderRadius: 8,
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
        width: 400, boxSizing: 'border-box', background: 'var(--bg-primary,#fff)', borderRadius: 12, padding: 22,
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
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0,1fr) minmax(0,1fr)', gap: '10px 14px' }}>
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

/* ══════════════ 专家管理面板（全生命周期 + AI 归纳入口） ══════════════ */

/** One distilled knowledge entry (mirrors the server's KnowledgeEntry). */
interface KnowledgeEntryView {
  id: string
  type: 'slang' | 'clueType' | 'methodology' | 'discipline' | 'other'
  title: string
  content: string
  tags: string[]
  chapter?: string
  triggers?: string[]
  scenario?: string
  pitfall?: string
  pinned?: boolean
  status?: 'active' | 'archived'
  evidence?: string
  source?: { caseId?: string, sessionId?: string, taskId?: string, note?: string }
  createdAt: string
  updatedAt: string
}

/** Knowledge injection report returned with experts/detail (manual-mode fields). */
interface InjectedReportView {
  total: number
  entries: number
  chars: number
  mode: 'full' | 'manual'
  pinned: string[]
  toc: string[]
  tocOverflow: string[]
  archived: string[]
  clipped: string[]
}

interface VersionStatsView {
  entries: number
  added?: number
  removed?: number
  modified?: number
  promptChanged?: boolean
}

interface ExpertRowView {
  id: string
  name: string
  profession: string
  description: string
  category: string
  version: number
  knowledge: KnowledgeEntryView[]
  match: { moduleFamilies: string[], keywords: string[] }
  promptMd: string
  builtin: boolean
  /** 研判结束自动归纳（L3）；undefined 视为 true。 */
  autoIngest?: boolean
  /** 待确认池条数（list 接口附带，用于列表红点）。 */
  pendingCount?: number
}
/** 待确认池条目（GET experts/pending，服务端 PendingEntry 视图）。 */
interface PendingEntryView {
  id: string
  type: string
  title: string
  content: string
  tags: string[]
  evidence?: string
  source?: { caseId?: string, sessionId?: string, note?: string }
  createdAt: string
}
type ExpertSheet = { kind: 'none' } | { kind: 'edit', expert: ExpertRowView } | { kind: 'create' }
type DetailSheet = { kind: 'none' } | { kind: 'open', id: string }
const EMPTY_EXPERT: ExpertRowView = {
  id: '', name: '', profession: '', description: '', category: '', version: 1, knowledge: [],
  match: { moduleFamilies: [], keywords: [] },
  promptMd: '', builtin: false, autoIngest: true,
}
/** Draft for a brand-new knowledge entry (empty id marks op:'add'). */
const EMPTY_ENTRY: KnowledgeEntryView = {
  id: '', type: 'other', title: '', content: '', tags: [], createdAt: '', updatedAt: '',
}
const PROMPT_TEMPLATE = [
  '# 专家名称', '', '## 角色', '你是一位专攻 X 的研判专家，当前以「X」视角主导这条对话。', '',
  '## 核心能力', '- 能力一：……', '- 能力二：……', '',
  '## 工作流程', '1. 先用 bcp_stats 摸清数据形状。', '2. 按专项路径深挖并跨模块互证。', '',
  '## 输出规范', '- evidence 逐字引用原文，带时间与真实 record_id。', '- suspicion 分级写明依据。', '',
  '## 注意事项', '- 通用质量纪律照常生效；本提示词只叠加专项方向。',
].join('\n')

/** 服务端行 → 视图行：对旧数据包（无 category/version/knowledge）做兜底。 */
function toRowView(raw: Partial<ExpertRowView> & Record<string, unknown>): ExpertRowView {
  const match = (raw.match ?? {}) as Partial<ExpertRowView['match']>
  return {
    id: String(raw.id ?? ''),
    name: String(raw.name ?? ''),
    profession: String(raw.profession ?? ''),
    description: String(raw.description ?? ''),
    category: String(raw.category ?? ''),
    version: typeof raw.version === 'number' ? raw.version : 1,
    knowledge: Array.isArray(raw.knowledge) ? raw.knowledge as KnowledgeEntryView[] : [],
    match: {
      moduleFamilies: Array.isArray(match.moduleFamilies) ? match.moduleFamilies : [],
      keywords: Array.isArray(match.keywords) ? match.keywords : [],
    },
    promptMd: String(raw.promptMd ?? ''),
    builtin: raw.builtin === true,
    autoIngest: raw.autoIngest === false ? false : true,
    pendingCount: typeof raw.pendingCount === 'number' ? raw.pendingCount : 0,
  }
}

/** AI 提炼候选的只读视图（新建向导第 2/3 步复用）。 */
interface DerivedCandView {
  type: string
  title: string
  content: string
  tags: string[]
  evidence: string
}
function normalizeCand(raw: unknown): DerivedCandView {
  const record = (raw ?? {}) as Record<string, unknown>
  return {
    type: typeof record['type'] === 'string' ? record['type'] : 'other',
    title: typeof record['title'] === 'string' ? record['title'] : '',
    content: typeof record['content'] === 'string' ? record['content'] : '',
    tags: Array.isArray(record['tags'])
      ? (record['tags'] as unknown[]).filter((tag): tag is string => typeof tag === 'string').slice(0, 8)
      : [],
    evidence: typeof record['evidence'] === 'string' ? record['evidence'] : '',
  }
}

/** Chip 输入框：回车/失焦提交，点击 chip 的 × 移除。 */
function ChipInput(props: {
  value: readonly string[], onChange: (next: string[]) => void,
  placeholder?: string, max?: number, ariaLabel?: string,
}): ReactNode {
  const [draft, setDraft] = useState('')
  const commit = (): void => {
    const parts = draft.split(/[,，、\s]+/u).map(x => x.trim()).filter(Boolean)
    if (parts.length === 0) return
    props.onChange([...new Set([...props.value, ...parts])].slice(0, props.max ?? 16))
    setDraft('')
  }
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center' }}>
      {props.value.map(tag => (
        <span key={tag} style={{
          fontSize: 11, padding: '2px 8px', borderRadius: 999,
          background: 'var(--bg-secondary,rgba(0,0,0,.06))', cursor: 'pointer',
        }}
          title='移除'
          onClick={() => props.onChange(props.value.filter(other => other !== tag))}
        >{tag} ×</span>
      ))}
      <input
        style={{ ...inputStyle, flex: 1, minWidth: 120, height: 28, fontSize: 12 }}
        value={draft}
        placeholder={props.placeholder}
        aria-label={props.ariaLabel}
        onChange={event => setDraft(event.target.value)}
        onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); commit() } }}
        onBlur={commit}
      />
    </div>
  )
}

/** 通用确认对话框（替代 window.confirm，符合面板级交互规范）。 */
function ConfirmDialog(props: {
  open: boolean, text: string, t: (key: ForensicsLocaleKey) => string,
  onCancel: () => void, onConfirm: () => void, busy?: boolean,
}): ReactNode {
  if (!props.open) return null
  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.42)', display: 'flex',
      alignItems: 'center', justifyContent: 'center', zIndex: 80 }}>
      <div style={{ width: 'min(420px,90vw)', boxSizing: 'border-box', padding: 20, borderRadius: 12,
        background: 'var(--bg-primary,#fff)', color: 'var(--fg-primary,#111)', display: 'flex',
        flexDirection: 'column', gap: 14 }}>
        <div style={{ fontSize: 13, lineHeight: 1.6 }}>{props.text}</div>
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
          <button type="button" style={ghostButton} onClick={props.onCancel}>{props.t('cancel')}</button>
          <button type="button" style={primaryButton} disabled={props.busy === true} onClick={props.onConfirm}>
            {props.t('confirm')}
          </button>
        </div>
      </div>
    </div>
  )
}

const KNOWLEDGE_TYPE_OPTIONS: ReadonlyArray<{ value: KnowledgeEntryView['type'], zh: string }> = [
  { value: 'slang', zh: '黑话/术语' },
  { value: 'clueType', zh: '线索类型' },
  { value: 'methodology', zh: '分析方法' },
  { value: 'discipline', zh: '纪律提醒' },
  { value: 'other', zh: '其他' },
]
const knowledgeTypeLabel = (type: string): string =>
  KNOWLEDGE_TYPE_OPTIONS.find(option => option.value === type)?.zh ?? type

const DEFAULT_CHAPTER: Record<string, string> = {
  slang: '话术与行话', clueType: '线索类型', methodology: '研判方法', discipline: '纪律与红线', other: '其他',
}
const chapterOf = (entry: KnowledgeEntryView): string =>
  (entry.chapter ?? '').trim() || DEFAULT_CHAPTER[entry.type] || '其他'
const VERSION_KIND_LABEL: Record<string, string> = {
  prompt: '提示词', knowledge: '知识', batch: '批量', rollback: '回滚', create: '创建',
}
const versionKindLabel = (version: ExpertVersionView): string =>
  VERSION_KIND_LABEL[version.kind ?? ''] ?? '知识'
const versionDiffText = (version: ExpertVersionView): string => {
  const stats = version.stats
  if (stats === undefined) return ''
  const parts: string[] = []
  if (stats.promptChanged) parts.push('提示词有改动')
  if ((stats.added ?? 0) > 0) parts.push(`+${stats.added}`)
  if ((stats.removed ?? 0) > 0) parts.push(`-${stats.removed}`)
  if ((stats.modified ?? 0) > 0) parts.push(`改${stats.modified}`)
  if (parts.length === 0) return ''
  return `知识 ${stats.entries} 条（${parts.join(' / ')}）`
}

/**
 * 专家编辑抽屉。
 * - 编辑：单页表单，保存即生效（下一轮研判实时重读）。
 * - 新建：三步向导 ① 基本信息（落库）→ ② 知识初始化（可选，AI 提炼粘贴文档）
 *   → ③ 试研判（可选，用假设场景预览研判方向）。
 * - 草稿 localStorage 暂存：中途关闭不丢内容，重开自动恢复。
 */
function ExpertEditor(props: {
  sheet: Exclude<ExpertSheet, { kind: 'none' }>, t: (key: ForensicsLocaleKey) => string,
  categories: readonly string[],
  onClose: () => void, onSave: (row: ExpertRowView) => Promise<string | undefined>,
  onFinish: () => void, busy: boolean,
}): ReactNode {
  const { sheet, t, onClose, onSave, onFinish, busy } = props
  const isCreate = sheet.kind === 'create'
  const draftKey = isCreate ? 'bcp.expert.draft.create' : `bcp.expert.draft.edit.${sheet.expert.id}`
  const initial = useMemo<{ draft: ExpertRowView, restored: boolean }>(() => {
    const fallback: ExpertRowView = isCreate
      // 新建时预填 prompt 模板，降低上手门槛（可自行改写或清空）。
      ? { ...EMPTY_EXPERT, promptMd: PROMPT_TEMPLATE }
      : sheet.expert
    let saved: string | null = null
    try { saved = window.localStorage.getItem(draftKey) } catch { saved = null }
    if (saved !== null) {
      try {
        const parsed = JSON.parse(saved) as Partial<ExpertRowView>
        if (parsed !== null && typeof parsed === 'object' && typeof parsed.name === 'string') {
          return { draft: { ...fallback, ...parsed }, restored: true }
        }
      } catch { /* corrupt draft ignored */ }
    }
    return { draft: fallback, restored: false }
  }, [draftKey, isCreate, sheet])
  const [draft, setDraft] = useState(initial.draft)
  const [restored, setRestored] = useState(initial.restored)
  const [localError, setLocalError] = useState('')
  const [step, setStep] = useState<0 | 1 | 2>(0)
  const [initDoc, setInitDoc] = useState('')
  const [stepBusy, setStepBusy] = useState(false)
  const [initCandidates, setInitCandidates] = useState<DerivedCandView[]>([])
  const [initIngested, setInitIngested] = useState(false)
  const [trialScene, setTrialScene] = useState('')
  const [trialCandidates, setTrialCandidates] = useState<DerivedCandView[]>([])

  // 草稿暂存：字段变化即写 localStorage（量小，无需节流）。
  useEffect(() => {
    try { window.localStorage.setItem(draftKey, JSON.stringify(draft)) } catch { /* quota ignored */ }
  }, [draft, draftKey])
  const clearDraft = (): void => {
    try { window.localStorage.removeItem(draftKey) } catch { /* ignored */ }
  }

  const patch = (p: Partial<ExpertRowView>): void => setDraft(prev => ({ ...prev, ...p }))
  const idReadOnly = !isCreate
  /** 第一步保存：编辑模式直接落库生效；新建模式落库后进入第 2 步。 */
  const saveBasic = async (): Promise<void> => {
    if (busy) return
    const name = draft.name.trim()
    if (name.length === 0) { setLocalError(t('expertNameRequired')); return }
    // id 留空时由名称转 slug；纯中文等无法转写的情况自动兜底生成，避免误报必填。
    let id = draft.id.trim()
    if (!idReadOnly && id.length === 0) {
      const slug = name.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '')
      id = slug.length > 0 ? slug : `expert-${Date.now().toString(36)}`
    }
    setLocalError('')
    const next: ExpertRowView = { ...draft, name, id }
    setDraft(next)
    // 服务端错误回显在编辑器内（面板级错误会被遮罩挡住）。
    const failure = await onSave(next)
    if (failure !== undefined && failure.length > 0) { setLocalError(failure); return }
    clearDraft()
    setRestored(false)
    if (isCreate) setStep(1)
  }

  /** 新建第 2 步：把粘贴的团队经验文档 AI 提炼为候选（不直接入库）。 */
  const deriveInit = async (): Promise<void> => {
    if (stepBusy || initDoc.trim().length === 0) return
    setStepBusy(true); setLocalError('')
    try {
      const payload = await post('/bcp/api/experts/derive', {
        expertId: draft.id, transcript: initDoc,
        instruction: '把以下团队经验文档提炼为结构化知识条目',
      })
      const raw = Array.isArray(payload['candidates']) ? payload['candidates'] : []
      setInitCandidates(raw.map(normalizeCand).filter(item => item.title.length > 0))
    } catch (caught) {
      setLocalError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setStepBusy(false)
    }
  }
  /** 新建第 2 步：确认后的候选批量入库（立即生效）。 */
  const commitInit = async (): Promise<void> => {
    if (stepBusy) return
    const entries = initCandidates
      .filter(item => item.title.trim().length > 0 && item.content.trim().length > 0)
      .map(item => ({
        type: item.type, title: item.title, content: item.content, tags: item.tags,
        ...(item.evidence.length > 0 ? { evidence: item.evidence } : {}),
      }))
    if (entries.length === 0) { setStep(2); return }
    setStepBusy(true); setLocalError('')
    try {
      await post('/bcp/api/experts/ingest', { id: draft.id, entries, source: { note: '新建专家初始化' } })
      setInitIngested(true)
      setInitCandidates([])
    } catch (caught) {
      setLocalError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setStepBusy(false)
    }
  }
  /** 新建第 3 步：假设场景试研判（只预览候选，不入库）。 */
  const runTrial = async (): Promise<void> => {
    if (stepBusy || trialScene.trim().length === 0) return
    setStepBusy(true); setLocalError('')
    try {
      const payload = await post('/bcp/api/experts/derive', { expertId: draft.id, transcript: trialScene })
      const raw = Array.isArray(payload['candidates']) ? payload['candidates'] : []
      setTrialCandidates(raw.map(normalizeCand).filter(item => item.title.length > 0))
    } catch (caught) {
      setLocalError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setStepBusy(false)
    }
  }

  const candCard = (item: DerivedCandView, index: number): ReactNode => (
    <div key={`${index}-${item.title}`} style={{ border: '1px solid var(--border-default,rgba(0,0,0,.12))',
      borderRadius: 8, padding: '8px 10px', display: 'flex', flexDirection: 'column', gap: 4 }}>
      <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
        <span style={{ fontSize: 11, padding: '2px 8px', borderRadius: 999,
          background: 'var(--bg-secondary,rgba(0,0,0,.06))' }}>{knowledgeTypeLabel(item.type)}</span>
        <b style={{ fontSize: 13 }}>{item.title}</b>
        {item.tags.map(tag => (
          <span key={tag} style={{ fontSize: 11, color: 'var(--fg-secondary,#6b7280)' }}>#{tag}</span>
        ))}
      </div>
      <div style={{ fontSize: 12, lineHeight: 1.6 }}>{item.content}</div>
      {item.evidence.length > 0 && (
        <div style={{ fontSize: 11, color: 'var(--fg-secondary,#6b7280)' }}>📎 {item.evidence}</div>
      )}
    </div>
  )

  const basicFields = (
    <>
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0,1fr) minmax(0,1fr)', gap: 12 }}>
        <label style={{ fontSize: 12 }}>{t('expertName')} *
          <input style={{ ...inputStyle, marginTop: 4 }} value={draft.name}
            onChange={e => patch({ name: e.target.value })} />
        </label>
        <label style={{ fontSize: 12 }}>
          {t('expertId')}
          {idReadOnly ? `（${t('expertIdReadonly')}）` : '（小写字母/数字/连字符，留空自动生成）'}
          <input style={{ ...inputStyle, marginTop: 4 }} value={draft.id} disabled={idReadOnly}
            onChange={e => patch({ id: e.target.value.toLowerCase() })} placeholder="my-expert" />
        </label>
        <label style={{ fontSize: 12 }}>{t('expertCategory')}
          <input style={{ ...inputStyle, marginTop: 4 }} value={draft.category} list="expert-category-options"
            onChange={e => patch({ category: e.target.value })} placeholder={t('expertCategoryPlaceholder')} />
          <datalist id="expert-category-options">
            {props.categories.map(name => <option key={name} value={name} />)}
          </datalist>
        </label>
        <label style={{ fontSize: 12 }}>{t('expertProfession')}
          <input style={{ ...inputStyle, marginTop: 4 }} value={draft.profession}
            onChange={e => patch({ profession: e.target.value })} />
        </label>
      </div>
      <label style={{ fontSize: 12 }}>{t('expertDesc')}
        <input style={{ ...inputStyle, marginTop: 4 }} value={draft.description}
          onChange={e => patch({ description: e.target.value })} />
      </label>
      <label style={{ fontSize: 12, display: 'flex', alignItems: 'flex-start', gap: 8 }}>
        <input type="checkbox" style={{ marginTop: 2 }} checked={draft.autoIngest !== false}
          onChange={e => patch({ autoIngest: e.target.checked })} />
        <span>
          {t('autoIngestLabel')}
          <span style={{ display: 'block', fontWeight: 400, color: 'var(--fg-secondary,#6b7280)', lineHeight: 1.6 }}>
            {t('autoIngestHint')}
          </span>
        </span>
      </label>
      <label style={{ fontSize: 12 }}>prompt.md
        <button type="button" style={{ ...ghostButton, marginLeft: 8 }}
          onClick={() => patch({ promptMd: PROMPT_TEMPLATE })}>{t('expertFillTemplate')}</button>
        <textarea style={{ ...inputStyle, height: 200, marginTop: 4, padding: 10,
          fontFamily: 'monospace', lineHeight: 1.5, resize: 'vertical' }}
          value={draft.promptMd} placeholder={t('expertPromptPlaceholder')}
          onChange={e => patch({ promptMd: e.target.value })} />
      </label>
    </>
  )

  const stepTitles = [t('createStepBasic'), t('createStepInit'), t('createStepTrial')]

  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.42)', display: 'flex',
      justifyContent: 'flex-end', zIndex: 60 }}>
      <div style={{ width: 'min(640px,94vw)', height: '100vh', boxSizing: 'border-box', overflow: 'auto', padding: 22,
        borderRadius: '12px 0 0 12px', background: 'var(--bg-primary,#fff)', color: 'var(--fg-primary,#111)',
        boxShadow: '-8px 0 24px rgba(0,0,0,.12)',
        display: 'flex', flexDirection: 'column', gap: 12 }}>
        <header style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
          <h2 style={{ margin: 0, fontSize: 17 }}>
            {isCreate ? t('expertCreate') : t('expertEdit')}
            <span style={{ marginLeft: 10, fontSize: 11, color: '#15803d', background: 'rgba(22,163,74,.1)',
              borderRadius: 999, padding: '2px 8px', verticalAlign: 'middle' }}>
              {t('expertActiveBadge')} v{draft.version}
            </span>
          </h2>
          <button type="button" style={ghostButton} onClick={onClose}>{t('expertClose')}</button>
        </header>
        {isCreate && (
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {stepTitles.map((label, index) => (
              <span key={label} style={{
                fontSize: 12, padding: '3px 10px', borderRadius: 999,
                background: index === step ? 'var(--accent,#2563eb)' : 'var(--bg-secondary,rgba(0,0,0,.06))',
                color: index === step ? '#fff' : 'var(--fg-secondary,#6b7280)',
              }}>{label}</span>
            ))}
          </div>
        )}
        {sheet.kind === 'edit' && sheet.expert.builtin && (
          <div style={{ fontSize: 12, color: '#2563eb', background: 'rgba(37,99,235,.08)',
            borderRadius: 8, padding: '6px 10px' }}>{t('expertEditableNote')}</div>
        )}
        {restored && (
          <div style={{ fontSize: 12, color: '#b45309', background: 'rgba(217,119,6,.08)',
            borderRadius: 8, padding: '6px 10px' }}>↩ {t('expertDraftRestored')}</div>
        )}
        {step === 0 && basicFields}
        {step === 1 && (
          <>
            <div style={{ fontSize: 12, color: 'var(--fg-secondary,#6b7280)', lineHeight: 1.6 }}>
              {t('createInitHint')}
            </div>
            <textarea style={{ ...inputStyle, height: 160, padding: 10, lineHeight: 1.6, resize: 'vertical' }}
              value={initDoc} placeholder={'粘贴团队已有经验文档，如话术黑话表、核查清单……'}
              onChange={e => setInitDoc(e.target.value)} />
            <div style={{ display: 'flex', gap: 8 }}>
              <button type="button" style={ghostButton} disabled={stepBusy || initDoc.trim().length === 0}
                onClick={() => { void deriveInit() }}>{t('chipIngestNow')}</button>
              <button type="button" style={ghostButton} disabled={stepBusy} onClick={() => setStep(2)}>
                {t('createSkip')}
              </button>
            </div>
            {initCandidates.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ fontSize: 12, color: 'var(--fg-secondary,#6b7280)' }}>
                  {t('ingestReviewTitle')}（{initCandidates.length}）
                </div>
                {initCandidates.map(candCard)}
                <button type="button" style={primaryButton} disabled={stepBusy}
                  onClick={() => { void commitInit() }}>{t('pendingConfirmAll')}</button>
              </div>
            )}
            {initIngested && (
              <div style={{ fontSize: 12, color: '#15803d', background: 'rgba(22,163,74,.08)',
                borderRadius: 8, padding: '6px 10px' }}>✓ {t('pendingConfirmed')} · {t('ingestDoneHint')}</div>
            )}
          </>
        )}
        {step === 2 && (
          <>
            <div style={{ fontSize: 12, color: 'var(--fg-secondary,#6b7280)', lineHeight: 1.6 }}>
              {t('createTrialHint')}
            </div>
            <textarea style={{ ...inputStyle, height: 90, padding: 10, lineHeight: 1.6, resize: 'vertical' }}
              value={trialScene} placeholder={'例如：某账户半夜频繁转账给多个新开户账户，金额接近整数……'}
              onChange={e => setTrialScene(e.target.value)} />
            <div style={{ display: 'flex', gap: 8 }}>
              <button type="button" style={ghostButton} disabled={stepBusy || trialScene.trim().length === 0}
                onClick={() => { void runTrial() }}>{t('createTrialRun')}</button>
              <button type="button" style={primaryButton} disabled={stepBusy} onClick={onFinish}>
                {t('createFinish')}
              </button>
            </div>
            {trialCandidates.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ fontSize: 12, color: 'var(--fg-secondary,#6b7280)' }}>
                  {t('ingestReviewTitle')}（{trialCandidates.length}）· {t('createTrialOnlyPreview')}
                </div>
                {trialCandidates.map(candCard)}
              </div>
            )}
          </>
        )}
        {step === 0 && localError.length > 0 && <div style={{ fontSize: 12, color: '#b91c1c' }}>{localError}</div>}
        {step !== 0 && localError.length > 0 && <div style={{ fontSize: 12, color: '#b91c1c' }}>{localError}</div>}
        {step === 0 && (
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
            <button type="button" style={ghostButton} onClick={onClose}>{t('cancel')}</button>
            <button type="button" style={primaryButton} disabled={busy}
              onClick={() => { void saveBasic() }}>
              {isCreate ? t('createNext') : t('save')}
            </button>
          </div>
        )}
      </div>
    </div>
  )
}

/** 版本历史行（GET experts/versions，服务端字段为 savedAt）。 */
interface ExpertVersionView {
  version: number
  savedAt: string
  note: string
  kind?: string
  stats?: VersionStatsView
}

/** 详情抽屉：基本信息 + prompt 预览 + 知识条目编辑 + 版本回滚 + 操作日志。 */
function ExpertDetailSheet(props: {
  id: string, t: (key: ForensicsLocaleKey) => string, busy: boolean,
  onClose: () => void, onChanged: () => Promise<void> | void,
}): ReactNode {
  const { t, onClose } = props
  const [expert, setExpert] = useState<ExpertRowView | undefined>(undefined)
  const [versions, setVersions] = useState<ExpertVersionView[]>([])
  const [logs, setLogs] = useState<AuditEntry[]>([])
  const [pending, setPending] = useState<PendingEntryView[]>([])
  const [guidance, setGuidance] = useState('')
  // C7 效果评估：模型经 bcp_expert_kb 实际检索命中的条目计数（entryId → hits）。
  // 仅展示，不落库；旧服务端无此字段时为空 Map，卡片不显示徽标。
  const [kbHits, setKbHits] = useState<Map<string, number>>(new Map())
  // C13 复核提示：无命中且 >90 天未更新的条目 id 列表（服务端 staleKnowledgeIds 判定）。
  // 仅展示；旧服务端无此字段时为空 Set，卡片不显示徽标。
  const [reviewHints, setReviewHints] = useState<Set<string>>(new Set())
  const [injected, setInjected] = useState<InjectedReportView | undefined>(undefined)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [tab, setTab] = useState<'prompt' | 'guidance'>('prompt')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [editing, setEditing] = useState<KnowledgeEntryView | undefined>(undefined)
  const [confirm, setConfirm] = useState<{ text: string, run: () => Promise<void> } | undefined>(undefined)

  const reload = async (): Promise<void> => {
    try {
      const payload = await callApi(`/bcp/api/experts/detail?id=${encodeURIComponent(props.id)}`)
      setExpert(toRowView((payload.expert ?? {}) as Record<string, unknown>))
      setVersions(Array.isArray(payload.versions) ? payload.versions as ExpertVersionView[] : [])
      const hitsPayload = Array.isArray(payload.kbHits) ? payload.kbHits as { entryId: unknown, hits: unknown }[] : []
      setKbHits(new Map(hitsPayload
        .filter(hit => typeof hit.entryId === 'string' && typeof hit.hits === 'number')
        .map(hit => [hit.entryId as string, hit.hits as number])))
      const reviewPayload = Array.isArray(payload.reviewHints) ? payload.reviewHints as unknown[] : []
      setReviewHints(new Set(reviewPayload.filter((id): id is string => typeof id === 'string')))
      const injectedRaw = payload.injected
      if (injectedRaw !== null && typeof injectedRaw === 'object' && !Array.isArray(injectedRaw)) {
        const report = injectedRaw as Record<string, unknown>
        const ids = (value: unknown): string[] => Array.isArray(value)
          ? value.filter((item): item is string => typeof item === 'string') : []
        setInjected({
          total: typeof report.total === 'number' ? report.total : 0,
          entries: typeof report.entries === 'number' ? report.entries : 0,
          chars: typeof report.chars === 'number' ? report.chars : 0,
          mode: report.mode === 'full' ? 'full' : 'manual',
          pinned: ids(report.pinned),
          toc: ids(report.toc),
          tocOverflow: ids(report.tocOverflow ?? report.truncated),
          archived: ids(report.archived),
          clipped: ids(report.clipped),
        })
      } else {
        setInjected(undefined)
      }
      const audit = await callApi('/bcp/api/audit?action=expert.*&limit=200')
      const entries = (Array.isArray(audit.entries) ? audit.entries : []) as AuditEntry[]
      setLogs(entries.filter(entry => entry['expert'] === props.id))
      // 待确认池与合成提示词并行拉取；失败不阻断主数据（旧服务端可能无这两个端点）。
      const [pendingPayload, guidancePayload] = await Promise.all([
        callApi(`/bcp/api/experts/pending?id=${encodeURIComponent(props.id)}`).catch(() => ({ entries: [] }) as Record<string, unknown>),
        callApi(`/bcp/api/experts/guidance?id=${encodeURIComponent(props.id)}`).catch(() => ({ guidance: '' }) as Record<string, unknown>),
      ])
      setPending(Array.isArray(pendingPayload.entries) ? pendingPayload.entries as PendingEntryView[] : [])
      setGuidance(typeof guidancePayload.guidance === 'string' ? guidancePayload.guidance : '')
      setError('')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    }
  }
  useEffect(() => { void reload() }, [props.id])

  const run = async (action: () => Promise<void>): Promise<void> => {
    if (busy) return
    setBusy(true)
    try {
      await action()
      await reload()
      await props.onChanged()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(false)
      setConfirm(undefined)
      setEditing(undefined)
      setSelected(new Set())
    }
  }

  const saveEntry = (entry: KnowledgeEntryView): void => {
    const extras = {
      chapter: entry.chapter ?? '',
      triggers: entry.triggers ?? [],
      scenario: entry.scenario ?? '',
      pitfall: entry.pitfall ?? '',
      pinned: entry.pinned === true,
    }
    void run(async () => {
      await post('/bcp/api/experts/knowledge', entry.id.length === 0
        ? { op: 'add', id: props.id, type: entry.type, title: entry.title, content: entry.content, tags: entry.tags, ...extras }
        : { op: 'update', id: props.id, entryId: entry.id,
            type: entry.type, title: entry.title, content: entry.content, tags: entry.tags, ...extras })
    })
  }
  const removeEntry = (entry: KnowledgeEntryView): void => {
    setConfirm({
      text: `删除知识「${entry.title}」？`,
      run: async () => {
        await post('/bcp/api/experts/knowledge', { op: 'remove', id: props.id, entryId: entry.id })
      },
    })
  }
  const toggleSelected = (entryId: string): void => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(entryId)) next.delete(entryId)
      else next.add(entryId)
      return next
    })
  }
  const batchKnowledge = (op: 'archive' | 'restore' | 'pin' | 'unpin' | 'remove'): void => {
    const ids = [...selected]
    if (ids.length === 0) return
    const labels: Record<typeof op, string> = {
      archive: '归档', restore: '恢复', pin: '设为必读', unpin: '取消必读', remove: '删除',
    }
    const runBatch = async (): Promise<void> => {
      if (op === 'archive') await post('/bcp/api/experts/knowledge', { op: 'archive', id: props.id, entryIds: ids, archived: true })
      else if (op === 'restore') await post('/bcp/api/experts/knowledge', { op: 'archive', id: props.id, entryIds: ids, archived: false })
      else if (op === 'pin') await post('/bcp/api/experts/knowledge', { op: 'pin', id: props.id, entryIds: ids, pinned: true })
      else if (op === 'unpin') await post('/bcp/api/experts/knowledge', { op: 'pin', id: props.id, entryIds: ids, pinned: false })
      else await post('/bcp/api/experts/knowledge', { op: 'remove', id: props.id, entryIds: ids })
    }
    if (op === 'remove' || op === 'archive') {
      setConfirm({ text: `确认${labels[op]}所选 ${ids.length} 条知识？`, run: runBatch })
    } else {
      void run(runBatch)
    }
  }
  const moveSelected = (): void => {
    const ids = [...selected]
    if (ids.length === 0) return
    const chapter = window.prompt('移动到哪个章节？（输入新章名或已有章名）', '')
    if (chapter === null || chapter.trim().length === 0) return
    void run(async () => {
      await post('/bcp/api/experts/knowledge', { op: 'move', id: props.id, entryIds: ids, chapter: chapter.trim() })
    })
  }
  const cleanupHistory = (): void => {
    void (async () => {
      try {
        const preview = await post('/bcp/api/experts/history/cleanup', { id: props.id, dryRun: true })
        const list = Array.isArray(preview.experts) ? preview.experts as Array<{
          keep?: Array<{ version: number }>
          remove?: Array<{ version: number }>
          freedBytes?: number
        }> : []
        const item = list[0]
        const removing = item?.remove ?? []
        if (item === undefined || removing.length === 0) {
          setError('历史版本已是最近 5 个，无需清理。')
          return
        }
        const keepText = (item.keep ?? []).map(version => `v${version.version}`).join('、')
        const removeText = removing.map(version => `v${version.version}`).join('、')
        const kb = Math.max(1, Math.round(((item.freedBytes ?? 0) / 1024)))
        setConfirm({
          text: `历史版本只保留最近 5 个：保留 ${keepText}；将删除 ${removeText}（${removing.length} 个，约 ${kb} KB）。确认清理？`,
          run: async () => {
            await post('/bcp/api/experts/history/cleanup', { id: props.id, dryRun: false })
          },
        })
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : String(caught))
      }
    })()
  }
  const rollback = (version: number): void => {
    setConfirm({
      text: t('expertRollbackConfirm'),
      run: async () => {
        await post('/bcp/api/experts/rollback', { id: props.id, version })
      },
    })
  }
  /** 待确认池：按条（或全部）确认入库 / 丢弃。确认走服务端快照路径，立即生效。 */
  const confirmPending = (entryIds: string[]): void => {
    setConfirm({
      text: `确认入库 ${entryIds.length} 条候选知识？入库后下一轮研判立即生效。`,
      run: async () => {
        await post('/bcp/api/experts/pending', { id: props.id, op: 'confirm', entryIds })
      },
    })
  }
  const discardPending = (entryIds: string[]): void => {
    setConfirm({
      text: `丢弃 ${entryIds.length} 条候选知识？`,
      run: async () => {
        await post('/bcp/api/experts/pending', { id: props.id, op: 'discard', entryIds })
      },
    })
  }

  const groups = new Map<string, KnowledgeEntryView[]>()
  for (const entry of expert?.knowledge ?? []) {
    const chapter = chapterOf(entry)
    const list = groups.get(chapter) ?? []
    list.push(entry)
    groups.set(chapter, list)
  }
  const allEntries = expert?.knowledge ?? []
  const activeCount = allEntries.filter(entry => entry.status !== 'archived').length
  const pinnedCount = allEntries.filter(entry => entry.pinned === true).length
  const archivedSet = new Set(injected?.archived ?? [])
  const injectionBadge = (entry: KnowledgeEntryView): { text: string, color: string, bg: string } | undefined => {
    if (entry.status === 'archived' || archivedSet.has(entry.id)) return { text: '已归档', color: '#6b7280', bg: 'rgba(107,114,128,.12)' }
    if (injected === undefined) return undefined
    if (injected.mode === 'full') {
      return injected.clipped.includes(entry.id)
        ? { text: '已截断', color: '#b45309', bg: 'rgba(217,119,6,.12)' }
        : { text: '已注入', color: '#15803d', bg: 'rgba(22,163,74,.1)' }
    }
    if (injected.pinned.includes(entry.id)) return { text: '必读常驻', color: '#15803d', bg: 'rgba(22,163,74,.1)' }
    if (injected.toc.includes(entry.id)) return { text: '目录可查', color: '#2563eb', bg: 'rgba(37,99,235,.1)' }
    if (injected.tocOverflow.includes(entry.id)) return { text: '目录未列', color: '#b45309', bg: 'rgba(217,119,6,.12)' }
    return undefined
  }

  /** Shared editor form for an existing entry (editing.id = entry id) and a
   * manual new entry (editing.id = ''). */
  const entryForm = (entry: KnowledgeEntryView): ReactNode => (
    <>
      <div style={{ display: 'flex', gap: 8 }}>
        <select style={{ ...inputStyle, width: 130 }} value={entry.type}
          onChange={e => setEditing({ ...entry, type: e.target.value as KnowledgeEntryView['type'] })}>
          {KNOWLEDGE_TYPE_OPTIONS.map(option => (
            <option key={option.value} value={option.value}>{option.zh}</option>
          ))}
        </select>
        <input style={{ ...inputStyle, flex: 1 }} value={entry.title} placeholder="标题，如：料子"
          onChange={e => setEditing({ ...entry, title: e.target.value })} />
      </div>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <input style={{ ...inputStyle, width: 190 }} value={entry.chapter ?? ''} list="expert-chapter-options"
          placeholder="章节，如：01 定性红线" onChange={e => setEditing({ ...entry, chapter: e.target.value })} />
        <label style={{ fontSize: 12, display: 'flex', alignItems: 'center', gap: 4, whiteSpace: 'nowrap' }}
          title={`必读条目常驻展开进提示词，每专家最多 8 条`}>
          <input type="checkbox" checked={entry.pinned === true}
            onChange={e => setEditing({ ...entry, pinned: e.target.checked })} /> 必读
        </label>
        <span style={{ fontSize: 11, color: 'var(--fg-secondary,#6b7280)' }}>章名留空按类型归入默认章</span>
      </div>
      <textarea style={{ ...inputStyle, minHeight: 64, resize: 'vertical', lineHeight: 1.5 }}
        value={entry.content} placeholder="知识内容：含义、识别特征、如何用于研判"
        onChange={e => setEditing({ ...entry, content: e.target.value })} />
      <ChipInput ariaLabel="触发词" value={entry.triggers ?? []} max={8} placeholder="触发词：出现这些词时该查本条（回车添加）"
        onChange={triggers => setEditing({ ...entry, triggers })} />
      <input style={inputStyle} value={entry.scenario ?? ''} placeholder="适用场景 / 何时该查这条（可选）"
        onChange={e => setEditing({ ...entry, scenario: e.target.value })} />
      <input style={inputStyle} value={entry.pitfall ?? ''} placeholder="反例 / 边界 / 易错点（可选）"
        onChange={e => setEditing({ ...entry, pitfall: e.target.value })} />
      <ChipInput ariaLabel={t('ingestTagsLabel')} value={entry.tags}
        onChange={tags => setEditing({ ...entry, tags })} />
      <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
        <button type="button" style={ghostButton} onClick={() => setEditing(undefined)}>{t('cancel')}</button>
        <button type="button" style={primaryButton} disabled={busy}
          onClick={() => saveEntry(entry)}>{t('save')}</button>
      </div>
    </>
  )

  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.42)', display: 'flex',
      alignItems: 'center', justifyContent: 'center', zIndex: 60 }}>
      <div style={{ width: 'min(860px,94vw)', maxHeight: '90vh', boxSizing: 'border-box', overflow: 'auto', padding: 22,
        borderRadius: 12, background: 'var(--bg-primary,#fff)', color: 'var(--fg-primary,#111)',
        display: 'flex', flexDirection: 'column', gap: 14 }}>
        <header style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
          <h2 style={{ margin: 0, fontSize: 17 }}>{t('expertDetails')}</h2>
          <button type="button" style={ghostButton} onClick={onClose}>{t('expertClose')}</button>
        </header>
        {error.length > 0 && <div style={{ fontSize: 12, color: '#b91c1c' }}>{error}</div>}
        {expert === undefined
          ? <span style={{ fontSize: 13, color: 'var(--fg-secondary,#6b7280)' }}>{t('loading')}</span>
          : (
            <>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0,1fr))', gap: 10, fontSize: 13 }}>
                <div><span style={{ fontSize: 11, color: 'var(--fg-secondary,#6b7280)' }}>{t('expertName')}</span><div><b>{expert.name}</b>{expert.builtin ? <span style={{ marginLeft: 6, fontSize: 11, color: '#2563eb' }}>{t('expertBuiltin')}</span> : null}</div></div>
                <div><span style={{ fontSize: 11, color: 'var(--fg-secondary,#6b7280)' }}>{t('expertCategory')}</span><div>{expert.category || '—'}</div></div>
                <div><span style={{ fontSize: 11, color: 'var(--fg-secondary,#6b7280)' }}>{t('expertVersion')}</span><div>v{expert.version}</div></div>
                <div><span style={{ fontSize: 11, color: 'var(--fg-secondary,#6b7280)' }}>{t('expertProfession')}</span><div>{expert.profession || '—'}</div></div>
                <div style={{ gridColumn: 'span 2' }}><span style={{ fontSize: 11, color: 'var(--fg-secondary,#6b7280)' }}>{t('expertDesc')}</span><div>{expert.description || '—'}</div></div>
              </div>
              <section style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                  <h3 style={{ margin: 0, fontSize: 14 }}>{t('expertPromptPreview')}</h3>
                  <span style={{ flex: 1 }} />
                  {(['prompt', 'guidance'] as const).map(key => (
                    <button key={key} type="button" style={{ ...ghostButton,
                      background: tab === key ? 'var(--accent,#2563eb)' : 'transparent',
                      color: tab === key ? '#fff' : 'inherit',
                      borderColor: tab === key ? 'transparent' : undefined }}
                      onClick={() => setTab(key)}>
                      {key === 'prompt' ? 'prompt.md' : t('expertGuidanceTab')}
                    </button>
                  ))}
                </div>
                {tab === 'prompt' ? (
                  <>
                    <div style={{ fontSize: 11, color: 'var(--fg-secondary,#6b7280)', lineHeight: 1.6 }}>
                      {t('expertPromptHint')}
                    </div>
                    <pre style={{ margin: 0, fontSize: 12, lineHeight: 1.6, whiteSpace: 'pre-wrap',
                      maxHeight: 180, overflow: 'auto', background: 'var(--bg-secondary,rgba(0,0,0,.04))',
                      borderRadius: 8, padding: 10 }}>{expert.promptMd || '—'}</pre>
                  </>
                ) : (
                  <>
                    <div style={{ fontSize: 11, color: 'var(--fg-secondary,#6b7280)', lineHeight: 1.6 }}>
                      {t('expertGuidanceHint')}
                    </div>
                    <pre style={{ margin: 0, fontSize: 12, lineHeight: 1.6, whiteSpace: 'pre-wrap',
                      maxHeight: 260, overflow: 'auto', background: 'var(--bg-secondary,rgba(0,0,0,.04))',
                      borderRadius: 8, padding: 10 }}>{guidance || '—'}</pre>
                  </>
                )}
              </section>
              {pending.length > 0 && (
                <section style={{ display: 'flex', flexDirection: 'column', gap: 8,
                  border: '1px solid rgba(217,119,6,.4)', borderRadius: 8, padding: 10,
                  background: 'rgba(217,119,6,.05)' }}>
                  <h3 style={{ margin: 0, fontSize: 14, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    {t('pendingTitle')}（{pending.length}）
                    <span style={{ fontSize: 11, color: 'var(--fg-secondary,#6b7280)', fontWeight: 400 }}>{t('autoIngestShort')}</span>
                    <span style={{ flex: 1 }} />
                    <button type="button" style={ghostButton} disabled={busy}
                      onClick={() => confirmPending(pending.map(item => item.id))}>{t('pendingConfirmAll')}</button>
                  </h3>
                  {pending.map(item => (
                    <div key={item.id} style={{ border: '1px solid var(--border-default,rgba(0,0,0,.12))',
                      borderRadius: 8, padding: 10, display: 'flex', flexDirection: 'column', gap: 6,
                      background: 'var(--bg-primary,#fff)' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <span style={{ fontSize: 11, padding: '2px 8px', borderRadius: 999,
                          background: 'var(--bg-secondary,rgba(0,0,0,.06))' }}>{knowledgeTypeLabel(item.type)}</span>
                        <b style={{ fontSize: 13 }}>{item.title}</b>
                        {item.tags.map(tag => (
                          <span key={tag} style={{ fontSize: 11, color: 'var(--fg-secondary,#6b7280)' }}>#{tag}</span>
                        ))}
                        <span style={{ flex: 1 }} />
                        <button type="button" style={ghostButton} disabled={busy}
                          onClick={() => confirmPending([item.id])}>{t('pendingConfirm')}</button>
                        <button type="button" style={ghostButton} disabled={busy}
                          onClick={() => discardPending([item.id])}>{t('pendingDiscard')}</button>
                      </div>
                      <div style={{ fontSize: 12, lineHeight: 1.6 }}>{item.content}</div>
                      {item.evidence !== undefined && item.evidence.length > 0 && (
                        <div style={{ fontSize: 11, color: 'var(--fg-secondary,#6b7280)' }}>
                          📎 {t('ingestEvidenceLabel')}：{item.evidence}
                        </div>
                      )}
                    </div>
                  ))}
                </section>
              )}
              <section style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <h3 style={{ margin: 0, fontSize: 14, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  {t('expertKnowledge')}（{allEntries.length} / 200 {t('expertKnowledgeCount')}）
                  {activeCount !== allEntries.length && (
                    <span style={{ fontSize: 11, fontWeight: 400, color: 'var(--fg-secondary,#6b7280)' }}>
                      归档 {allEntries.length - activeCount} 条
                    </span>
                  )}
                  {pinnedCount > 0 && (
                    <span style={{ fontSize: 11, fontWeight: 400, color: '#15803d' }}>必读 {pinnedCount} 条</span>
                  )}
                  <button type="button" style={ghostButton} disabled={busy}
                    onClick={() => setEditing(EMPTY_ENTRY)}>＋ 添加条目</button>
                </h3>
                <datalist id="expert-chapter-options">
                  {[...new Set(allEntries.map(chapterOf))].map(chapter => <option key={chapter} value={chapter} />)}
                </datalist>
                {injected !== undefined && (
                  <div style={{ fontSize: 11, color: 'var(--fg-secondary,#6b7280)', lineHeight: 1.6 }}>
                    手册模式：{injected.mode === 'full'
                      ? '小手册全量展开'
                      : `必读 ${injected.pinned.length} 条常驻 + 目录 ${injected.toc.length} 条可查`}
                    （{injected.entries} 条展开正文，约 {injected.chars} 字）
                    {injected.tocOverflow.length > 0 ? `；${injected.tocOverflow.length} 条目录未列入` : ''}
                  </div>
                )}
                {allEntries.length >= 160 && (
                  <div style={{ fontSize: 11, color: '#b45309' }}>
                    知识条目接近上限（200 条），建议归档或清理不再使用的条目。
                  </div>
                )}
                {editing?.id.length === 0 && (
                  <div style={{ border: '1px solid #2563eb', borderRadius: 8, padding: 10,
                    display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {entryForm(editing)}
                  </div>
                )}
                {selected.size > 0 && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', fontSize: 12,
                    padding: '6px 10px', borderRadius: 8, background: 'var(--bg-secondary,rgba(0,0,0,.04))' }}>
                    <b>已选 {selected.size} 条</b>
                    <button type="button" style={ghostButton} disabled={busy} onClick={() => batchKnowledge('pin')}>设为必读</button>
                    <button type="button" style={ghostButton} disabled={busy} onClick={() => batchKnowledge('unpin')}>取消必读</button>
                    <button type="button" style={ghostButton} disabled={busy} onClick={moveSelected}>移动章节</button>
                    <button type="button" style={ghostButton} disabled={busy} onClick={() => batchKnowledge('archive')}>归档</button>
                    <button type="button" style={ghostButton} disabled={busy} onClick={() => batchKnowledge('restore')}>恢复</button>
                    <button type="button" style={ghostButton} disabled={busy} onClick={() => batchKnowledge('remove')}>删除</button>
                    <button type="button" style={ghostButton} onClick={() => setSelected(new Set())}>取消选择</button>
                  </div>
                )}
                {allEntries.length === 0 && editing?.id.length !== 0 && (
                  <div style={{ fontSize: 12, color: 'var(--fg-secondary,#6b7280)' }}>{t('expertKnowledgeEmpty')}</div>
                )}
                {[...groups.entries()].map(([chapter, entries]) => (
                  <div key={chapter} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--fg-secondary,#6b7280)' }}>
                      {chapter} · {entries.length}
                    </div>
                    {entries.map((entry) => {
                      const badge = injectionBadge(entry)
                      const archived = entry.status === 'archived'
                      return (
                        <div key={entry.id} style={{ border: '1px solid var(--border-default,rgba(0,0,0,.12))',
                          borderRadius: 8, padding: 10, display: 'flex', flexDirection: 'column', gap: 6,
                          opacity: archived ? 0.62 : 1 }}>
                          {editing?.id === entry.id ? (
                            entryForm(editing)
                          ) : (
                            <>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                                <input type="checkbox" aria-label="选择条目" checked={selected.has(entry.id)}
                                  onChange={() => toggleSelected(entry.id)} />
                                <span style={{ fontSize: 11, padding: '2px 8px', borderRadius: 999,
                                  background: 'var(--bg-secondary,rgba(0,0,0,.06))' }}>{knowledgeTypeLabel(entry.type)}</span>
                                <b style={{ fontSize: 13 }}>{entry.title}</b>
                                {entry.pinned === true && (
                                  <span style={{ fontSize: 11, color: '#15803d', background: 'rgba(22,163,74,.1)',
                                    borderRadius: 999, padding: '1px 8px' }}>必读</span>
                                )}
                                {badge !== undefined && (
                                  <span style={{ fontSize: 11, color: badge.color, background: badge.bg,
                                    borderRadius: 999, padding: '1px 8px' }}>{badge.text}</span>
                                )}
                                {(kbHits.get(entry.id) ?? 0) > 0 && (
                                  <span title="模型经 bcp_expert_kb 检索实际命中该条目的次数（本次服务运行内累计）"
                                    style={{ fontSize: 11, color: '#15803d', background: 'rgba(22,163,74,.1)',
                                      borderRadius: 999, padding: '1px 8px' }}>命中 {kbHits.get(entry.id)}</span>
                                )}
                                {reviewHints.has(entry.id) && (
                                  <span title="该条目超过 90 天未更新，且模型从未经 bcp_expert_kb 检索命中——可能已过时，建议人工复核（只提示，不做自动处理）"
                                    style={{ fontSize: 11, color: '#b45309', background: 'rgba(217,119,6,.1)',
                                      borderRadius: 999, padding: '1px 8px' }}>建议复核</span>
                                )}
                                {entry.tags.map(tag => (
                                  <span key={tag} style={{ fontSize: 11, color: 'var(--fg-secondary,#6b7280)' }}>#{tag}</span>
                                ))}
                                <span style={{ flex: 1 }} />
                                <button type="button" style={ghostButton} disabled={busy}
                                  onClick={() => setEditing(entry)}>{t('edit')}</button>
                                <button type="button" style={ghostButton} disabled={busy}
                                  onClick={() => removeEntry(entry)}>{t('delete')}</button>
                              </div>
                              <div style={{ fontSize: 12, lineHeight: 1.6 }}>{entry.content}</div>
                              {((entry.triggers ?? []).length > 0 || entry.scenario !== undefined || entry.pitfall !== undefined) && (
                                <div style={{ fontSize: 11, color: 'var(--fg-secondary,#6b7280)', lineHeight: 1.6 }}>
                                  {(entry.triggers ?? []).length > 0 ? `触发：${(entry.triggers ?? []).join('、')}` : ''}
                                  {entry.scenario !== undefined && entry.scenario.length > 0 ? ` · 场景：${entry.scenario}` : ''}
                                  {entry.pitfall !== undefined && entry.pitfall.length > 0 ? ` · 反例：${entry.pitfall}` : ''}
                                </div>
                              )}
                              <div style={{ fontSize: 11, color: 'var(--fg-secondary,#6b7280)' }}>
                                {entry.id}
                                {entry.source?.caseId !== undefined && entry.source.caseId.length > 0 ? ` · 案件 ${entry.source.caseId}` : ''}
                                {entry.source?.sessionId !== undefined && entry.source.sessionId.length > 0 ? ` · 会话 ${entry.source.sessionId.slice(0, 8)}` : ''}
                                {entry.source?.note !== undefined && entry.source.note.length > 0 ? ` · ${entry.source.note}` : ''}
                                {' · '}{new Date(entry.updatedAt).toLocaleDateString('zh-CN', { hour12: false })}
                              </div>
                            </>
                          )}
                        </div>
                      )
                    })}
                  </div>
                ))}
              </section>
              <section style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <h3 style={{ margin: 0, fontSize: 14, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  {t('expertRollback')}
                  <span style={{ fontSize: 11, fontWeight: 400, color: 'var(--fg-secondary,#6b7280)' }}>只保留最近 5 个版本</span>
                  <span style={{ flex: 1 }} />
                  <button type="button" style={ghostButton} disabled={busy}
                    onClick={cleanupHistory}>清理历史</button>
                </h3>
                {expert !== undefined && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 12,
                    padding: '6px 10px', borderRadius: 8, background: 'var(--bg-secondary,rgba(0,0,0,.04))' }}>
                    <b>v{expert.version}</b>
                    <span style={{ fontSize: 11, color: '#15803d', background: 'rgba(22,163,74,.1)',
                      borderRadius: 999, padding: '1px 8px' }}>{t('expertActiveBadge')}</span>
                    <span style={{ color: 'var(--fg-secondary,#6b7280)' }}>
                      {t('expertKnowledge')} {allEntries.length} 条
                    </span>
                  </div>
                )}
                {versions.length === 0
                  ? <div style={{ fontSize: 12, color: 'var(--fg-secondary,#6b7280)' }}>{t('expertLogEmpty')}</div>
                  : [...versions].reverse().slice(0, 5).map(item => (
                    <div key={item.version} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }}>
                      <b>v{item.version}</b>
                      <span style={{ fontSize: 11, padding: '1px 8px', borderRadius: 999,
                        background: 'var(--bg-secondary,rgba(0,0,0,.06))' }}>{versionKindLabel(item)}</span>
                      <span style={{ color: 'var(--fg-secondary,#6b7280)' }}>{new Date(item.savedAt).toLocaleString('zh-CN', { hour12: false })}</span>
                      <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={item.note}>{item.note}</span>
                      {versionDiffText(item).length > 0 && (
                        <span style={{ fontSize: 11, color: 'var(--fg-secondary,#6b7280)', whiteSpace: 'nowrap' }}>{versionDiffText(item)}</span>
                      )}
                      {item.version !== expert?.version && (
                        <button type="button" style={ghostButton} disabled={busy}
                          onClick={() => rollback(item.version)}>{t('expertRollbackTo')}</button>
                      )}
                    </div>
                  ))}
              </section>
              <section style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <h3 style={{ margin: 0, fontSize: 14 }}>{t('expertActivityLog')}</h3>
                {logs.length === 0
                  ? <div style={{ fontSize: 12, color: 'var(--fg-secondary,#6b7280)' }}>{t('expertLogEmpty')}</div>
                  : (
                    <div style={{ maxHeight: 180, overflow: 'auto', display: 'flex', flexDirection: 'column', gap: 4 }}>
                      {logs.map((entry, index) => (
                        <div key={index} style={{ fontSize: 12, display: 'flex', gap: 8 }}>
                          <span style={{ color: 'var(--fg-secondary,#6b7280)' }}>{formatAuditTime(entry.ts)}</span>
                          <span>{entry.action}</span>
                          <span style={{ color: 'var(--fg-secondary,#6b7280)' }}>{entry.user ?? ''}</span>
                          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{auditDetail(entry)}</span>
                        </div>
                      ))}
                    </div>
                  )}
              </section>
            </>
          )}
      </div>
      <ConfirmDialog
        open={confirm !== undefined} text={confirm?.text ?? ''} t={t} busy={busy}
        onCancel={() => setConfirm(undefined)}
        onConfirm={() => { if (confirm !== undefined) void run(confirm.run) }}
      />
    </div>
  )
}

function ExpertsPanelInner({ t }: { t: (key: ForensicsLocaleKey) => string }): ReactNode {
  const [rows, setRows] = useState<ExpertRowView[]>([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [sheet, setSheet] = useState<ExpertSheet>({ kind: 'none' })
  const [detail, setDetail] = useState<DetailSheet>({ kind: 'none' })
  const [wizardOpen, setWizardOpen] = useState(false)
  const [confirm, setConfirm] = useState<{ text: string, run: () => Promise<void> } | undefined>(undefined)
  const [flash, setFlash] = useFlash()
  // 列表筛选：范围（全部/内置/自建）+ 分类 + 关键词搜索。
  const [scope, setScope] = useState<'all' | 'builtin' | 'custom'>('all')
  const [category, setCategory] = useState('')
  const [search, setSearch] = useState('')

  const reload = async (): Promise<void> => {
    try {
      const payload = await callApi('/bcp/api/experts')
      const raw = (Array.isArray(payload['experts']) ? payload['experts'] : []) as Array<Record<string, unknown>>
      setRows(raw.map(toRowView))
      setError('')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    }
  }
  useEffect(() => { void reload() }, [])

  const categories = [...new Set(rows.map(row => row.category).filter(name => name.length > 0))]
  const keyword = search.trim().toLowerCase()
  const visible = rows.filter(row => {
    if (scope === 'builtin' && !row.builtin) return false
    if (scope === 'custom' && row.builtin) return false
    if (category.length > 0 && row.category !== category) return false
    if (keyword.length > 0) {
      const haystack = `${row.name} ${row.id} ${row.description} ${row.category} ${row.match.keywords.join(' ')}`.toLowerCase()
      if (!haystack.includes(keyword)) return false
    }
    return true
  })

  const save = async (draft: ExpertRowView): Promise<string | undefined> => {
    if (busy) return undefined
    setBusy(true)
    try {
      const op = sheet.kind === 'edit' ? 'update' : 'create'
      await post('/bcp/api/experts', { op, ...draft })
      // 编辑保存后立即生效并关闭；新建走三步向导，由向导「完成创建」时统一关闭。
      if (sheet.kind === 'edit') setSheet({ kind: 'none' })
      setFlash(t('saved'))
      await reload()
      return undefined
    } catch (caught) {
      return caught instanceof Error ? caught.message : String(caught)
    } finally {
      setBusy(false)
    }
  }
  const requestRemove = (row: ExpertRowView): void => {
    setConfirm({
      text: t('expertDeleteConfirm'),
      run: async () => {
        await post('/bcp/api/experts', { op: 'delete', id: row.id })
        setFlash(t('deleted'))
        await reload()
      },
    })
  }

  const scopeButton = (id: 'all' | 'builtin' | 'custom', label: string): ReactNode => (
    <button type="button" onClick={() => setScope(id)} style={{
      ...ghostButton,
      background: scope === id ? 'var(--accent,#2563eb)' : 'transparent',
      color: scope === id ? '#fff' : 'inherit',
      borderColor: scope === id ? 'transparent' : undefined,
    }}>{label}</button>
  )

  return (
    <PanelFrame title={t('expertPanel')} subtitle={t('expertPanelHint')}>
      {flash.length > 0 ? <div style={{ fontSize: 12, color: '#15803d' }}>{flash}</div> : null}
      {error.length > 0 ? <div style={{ fontSize: 12, color: '#b91c1c' }}>{error}</div> : null}
      <div style={{ display: 'flex', gap: 10, width: '100%', flexWrap: 'wrap', alignItems: 'center' }}>
        {scopeButton('all', t('expertFilterAll'))}
        {scopeButton('builtin', t('expertFilterBuiltin'))}
        {scopeButton('custom', t('expertFilterCustom'))}
        <select style={{ ...inputStyle, width: 150 }} value={category}
          onChange={event => setCategory(event.target.value)}>
          <option value=''>{t('expertCategory')}：{t('expertFilterAll')}</option>
          {categories.map(name => <option key={name} value={name}>{name}</option>)}
        </select>
        <input style={{ ...inputStyle, width: 220 }} value={search} placeholder={t('expertSearchAll')}
          onChange={event => setSearch(event.target.value)} />
        <span style={{ flex: 1 }} />
        <button type="button" style={ghostButton} onClick={() => setWizardOpen(true)}>
          {t('ingestTitle')}
        </button>
        <button type="button" style={primaryButton} onClick={() => setSheet({ kind: 'create' })}>{t('expertCreate')}</button>
      </div>
      <table style={tableStyle}>
        <thead><tr>
          <th style={cellStyle}>{t('expertName')}</th><th style={cellStyle}>{t('expertCategory')}</th>
          <th style={cellStyle}>{t('expertProfession')}</th><th style={cellStyle}>{t('expertVersion')}</th>
          <th style={cellStyle}>{t('expertKnowledge')}</th><th style={cellStyle}>{t('expertOperations')}</th>
        </tr></thead>
        <tbody>
          {visible.map(row => (
            <tr key={row.id}>
              <td style={cellStyle}><b>{row.name}</b>{row.builtin
                ? <span style={{ marginLeft: 6, fontSize: 11, color: '#2563eb' }}>{t('expertBuiltin')}</span>
                : null}<div style={{ fontSize: 11, color: '#6b7280' }}>{row.id}</div></td>
              <td style={cellStyle}>{row.category || '—'}</td>
              <td style={cellStyle}>{row.profession || '—'}</td>
              <td style={cellStyle}>v{row.version}
                {(row.pendingCount ?? 0) > 0 && (
                  <span title={t('pendingTitle')} style={{ marginLeft: 6, fontSize: 11,
                    color: '#fff', background: '#d97706', borderRadius: 999, padding: '1px 7px' }}>
                    {row.pendingCount} {t('pendingCount')}
                  </span>
                )}
              </td>
              <td style={cellStyle}>{row.knowledge.length}</td>
              <td style={cellStyle}>
                <button type="button" style={ghostButton} onClick={() => setDetail({ kind: 'open', id: row.id })}>
                  {t('expertDetails')}
                </button>
                <button type="button" style={{ ...ghostButton, marginLeft: 6 }} disabled={busy}
                  onClick={() => setSheet({ kind: 'edit', expert: row })}>{t('edit')}</button>
                {row.builtin ? null : (
                  <button type="button" style={{ ...ghostButton, marginLeft: 6 }} disabled={busy}
                    onClick={() => requestRemove(row)}>{t('delete')}</button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {sheet.kind !== 'none' && (
        <ExpertEditor
          key={sheet.kind === 'edit' ? sheet.expert.id : 'create'}
          sheet={sheet} t={t} categories={categories} busy={busy}
          onClose={() => setSheet({ kind: 'none' })} onSave={save}
          onFinish={() => { setSheet({ kind: 'none' }); setFlash(t('saved')); void reload() }}
        />
      )}
      {detail.kind === 'open' && (
        <ExpertDetailSheet
          id={detail.id} t={t} busy={busy}
          onClose={() => setDetail({ kind: 'none' })} onChanged={reload}
        />
      )}
      <ConfirmDialog
        open={confirm !== undefined} text={confirm?.text ?? ''} t={t} busy={busy}
        onCancel={() => setConfirm(undefined)}
        onConfirm={() => { if (confirm !== undefined) { void confirm.run().finally(() => setConfirm(undefined)) } }}
      />
      <IngestWizard
        open={wizardOpen} onClose={() => setWizardOpen(false)} t={t}
      />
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
