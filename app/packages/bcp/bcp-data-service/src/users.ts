/**
 * Self-contained account system for the forensics composition: scrypt-hashed
 * passwords in `<workdir>/users.json`, HMAC-signed session cookies, and the
 * role checks the HTTP layer enforces. Zero dependencies beyond node:crypto,
 * matching the deployment rule that the target machine never installs
 * packages.
 *
 * The store keeps everything in memory and rewrites the whole document on
 * each change — user counts are tens, not thousands. A damaged file degrades
 * to "no users" plus a fresh bootstrap admin rather than a dead service.
 * @module @deepseek-ai/dsh-bcp-data-service/users
 */

import { createHmac, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { IncomingMessage } from 'node:http'

/** Role carried by every account. `admin` manages users and model profiles. */
export type UserRole = 'admin' | 'user'

/** One account as stored. `password_hash` never leaves this module. */
export interface UserRecord {
  id: string
  username: string
  /** `scrypt$<salt-hex>$<hash-hex>` — verified with timing-safe compare. */
  password_hash: string
  role: UserRole
  /** Disabled accounts fail login and lose their sessions. */
  disabled: boolean
  /** Force a password change on next login (bootstrap admin, resets). */
  must_change_password: boolean
  created_at: string
  updated_at: string
  /**
   * 最近一次成功登录的 ISO 时间；从未登录过的账号（新建、刚重置）没有这个
   * 键。用户管理界面直接展示它，因此只在 `login()` 成功分支写入。
   */
  last_login_at?: string
}

/** A user record without secrets — the only shape the HTTP layer serializes. */
export type PublicUser = Omit<UserRecord, 'password_hash'>

/** One live session, signed into the browser cookie. */
interface SessionPayload {
  /** Opaque session id; the cookie value is `<id>.<hmac>`. */
  sid: string
  user_id: string
  /** Issued-at epoch ms; 仅作签发记录，不参与过期判定。 */
  iat: number
  /**
   * 最近一次通过鉴权的请求时间（epoch ms）。空闲超时按它判定，每次带
   * cookie 的真人操作都会刷新；定时器驱动的后台轮询不刷新（见 routes.ts
   * 的 IDLE_POLL_ENDPOINTS）。存量文档缺这个键时回退到 `iat`。
   */
  last_seen: number
}

/** Sign/verify key material, derived once per process from OS entropy. */
let secretKey: Buffer | undefined
/** 空闲超时：2 小时没有任何有效操作即失效，再次访问需重新登录。 */
const SESSION_IDLE_MS = 2 * 60 * 60 * 1000
/** 会话 `last_seen` 的落盘节流窗口：users.json 是整档重写，每个请求都落盘
 * 会把一次鼠标点击放大成一次全文档写；60s 内的多次刷新合并成一次写。 */
const SESSION_TOUCH_PERSIST_MS = 60 * 1000
/** Longest accepted free-text fields. */
const MAX_USERNAME = 32
const MAX_PASSWORD = 128
/** scrypt cost parameters (node defaults, ~100ms per hash on commodity hw). */
const SCRYPT_N = 16384
const SCRYPT_R = 8
const SCRYPT_P = 1
const SCRYPT_KEYLEN = 64

/** Login-throttle: after this many failures one username waits out the window. */
const LOGIN_MAX_FAILURES = 5
const LOGIN_LOCK_MS = 10 * 60 * 1000
/** Login failures keyed by lower-cased username; entries self-expire. Bounded:
 * an attacker spraying random usernames would otherwise grow one entry per
 * name forever. The map is swept on every record — entries whose lock has
 * expired (or plain failures older than the lock window) are dropped, so a
 * sustained spray oscillates around the cap instead of climbing. */
const LOGIN_FAILURE_TTL_MS = LOGIN_LOCK_MS * 2
const LOGIN_FAILURES_CAP = 500
const loginFailures = new Map<string, { count: number, lockedUntil: number, at: number }>()

/** Session ledger cap: every session lands in users.json, so an unbounded
 * ledger grows the persisted document without limit under repeated logins. */
const MAX_SESSIONS = 200

/** Seconds until the named account may try again; 0 when not locked. */
function loginLockRemaining(nameLower: string): number {
  const entry = loginFailures.get(nameLower)
  if (entry === undefined) return 0
  // Only entries that were actually locked carry an expiry; a mere failure
  // count has lockedUntil === 0 and must survive this check (it IS the
  // brute-force ledger — clearing it here would reset the counter on every
  // request and the lock would never trigger).
  if (entry.lockedUntil <= 0) return 0
  const remaining = entry.lockedUntil - Date.now()
  if (remaining <= 0) {
    loginFailures.delete(nameLower)
    return 0
  }
  return Math.ceil(remaining / 1000)
}

/** Lock used by the mutation helpers; JavaScript is single-threaded per tick. */

function deriveSecret(): Buffer {
  if (secretKey === undefined) secretKey = randomBytes(32)
  return secretKey
}

/** Persisted document shape; `sessions` survives restarts so logins persist. */
interface UsersDoc {
  users: UserRecord[]
  sessions: Record<string, SessionPayload>
}

/** True when the two byte strings match in constant time (length-guarded). */
function safeEqual(a: Buffer, b: Buffer): boolean {
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

/** Hash one plaintext password into the stored `scrypt$salt$hash` form. */
function hashPassword(plain: string): string {
  const salt = randomBytes(16)
  const hash = scryptSync(plain, salt, SCRYPT_KEYLEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P })
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`
}

/** Verify a plaintext against a stored hash; wrong shapes simply fail. */
function verifyPassword(plain: string, stored: string): boolean {
  const parts = stored.split('$')
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false
  try {
    const salt = Buffer.from(parts[1]!, 'hex')
    const expected = Buffer.from(parts[2]!, 'hex')
    const actual = scryptSync(plain, salt, expected.length, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P })
    return safeEqual(actual, expected)
  } catch {
    return false
  }
}

/** Cookie value for one session: `<sid>.<hex hmac>`. */
function signSession(payload: SessionPayload): string {
  const body = JSON.stringify(payload)
  const encoded = Buffer.from(body, 'utf8').toString('base64url')
  const mac = createHmac('sha256', deriveSecret()).update(encoded).digest('base64url')
  return `${encoded}.${mac}`
}

/**
 * Cookie 里携带的最小会话信息：`last_seen` 只存在服务端账本（users.json 与
 * 内存表）里，cookie 是签发时刻的定值，改了也没用——续期必须落在账本上。
 */
type SessionTicket = Omit<SessionPayload, 'last_seen'>

/** Parse and verify a cookie value back into a session ticket. */
function parseSession(value: string): SessionTicket | undefined {
  const dot = value.lastIndexOf('.')
  if (dot <= 0) return undefined
  const encoded = value.slice(0, dot)
  const mac = value.slice(dot + 1)
  const expected = createHmac('sha256', deriveSecret()).update(encoded).digest('base64url')
  if (!safeEqual(Buffer.from(mac), Buffer.from(expected))) return undefined
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as Partial<SessionPayload>
    if (typeof payload.sid !== 'string' || payload.sid.length === 0) return undefined
    if (typeof payload.user_id !== 'string' || payload.user_id.length === 0) return undefined
    if (typeof payload.iat !== 'number' || !Number.isFinite(payload.iat)) return undefined
    return { sid: payload.sid, user_id: payload.user_id, iat: payload.iat }
  } catch {
    return undefined
  }
}

/** 会话最近活动时刻；存量文档缺 `last_seen` 时回退到签发时刻。 */
function lastSeenOf(session: SessionPayload): number {
  return typeof session.last_seen === 'number' && Number.isFinite(session.last_seen)
    ? session.last_seen
    : session.iat
}

/** The bcp session cookie's name; SameSite=Lax keeps iframe navigations working. */
export const SESSION_COOKIE = 'bcp_session'

/** Serialize one Set-Cookie header value. */
export function sessionCookie(value: string, maxAgeSeconds: number): string {
  const attributes = [
    `${SESSION_COOKIE}=${value}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
  ]
  return attributes.join('; ')
}

/** Read the raw cookie header into a map. */
function cookieMap(req: IncomingMessage): Record<string, string> {
  const header = req.headers.cookie
  const map: Record<string, string> = {}
  if (typeof header !== 'string') return map
  for (const pair of header.split(';')) {
    const at = pair.indexOf('=')
    if (at <= 0) continue
    map[pair.slice(0, at).trim()] = pair.slice(at + 1).trim()
  }
  return map
}

/** The account system: load, bootstrap, authenticate, mutate. */
export class UserStore {
  private readonly path: string
  private users = new Map<string, UserRecord>()
  private sessions = new Map<string, SessionPayload>()
  /** 上次把 `last_seen` 落盘的时刻；节流用，见 SESSION_TOUCH_PERSIST_MS。 */
  private lastSeenPersistAt = 0

  /**
   * @param workDir - directory the `users.json` document lives in.
   * @param secret - optional fixed HMAC key; production persists one beside
   *   the document so sessions survive restarts (the doc's own promise).
   */
  constructor(workDir: string, secret?: Buffer) {
    this.path = join(workDir, 'users.json')
    if (secret !== undefined) secretKey = secret
    else this.loadPersistedSecret(workDir)
    this.load()
  }

  /**
   * Read-or-create the signing key from `users.secret` beside the document.
   * Module-level `secretKey` is process-global, matching the single store per
   * composition; a fresh deployment mints a random key once.
   */
  private loadPersistedSecret(workDir: string): void {
    if (secretKey !== undefined) return
    const secretPath = join(workDir, 'users.secret')
    try {
      const hex = readFileSync(secretPath, 'utf8').trim()
      if (/^[0-9a-f]{64}$/u.test(hex)) {
        secretKey = Buffer.from(hex, 'hex')
        return
      }
    } catch {
      // Fresh deployment: fall through and mint.
    }
    secretKey = randomBytes(32)
    writeFileSync(secretPath, secretKey.toString('hex') + '\n', { encoding: 'utf8', mode: 0o600 })
  }

  /** Read the document; any damage degrades to an empty store. */
  private load(): void {
    let raw: string
    try {
      raw = readFileSync(this.path, 'utf8')
    } catch {
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return
    const doc = parsed as Record<string, unknown>
    if (Array.isArray(doc.users)) {
      for (const item of doc.users) {
        const record = parseUser(item)
        if (record !== undefined) this.users.set(record.id, record)
      }
    }
    if (doc.sessions !== null && typeof doc.sessions === 'object' && !Array.isArray(doc.sessions)) {
      for (const [sid, payload] of Object.entries(doc.sessions as Record<string, unknown>)) {
        if (payload === null || typeof payload !== 'object') continue
        const candidate = payload as Partial<SessionPayload>
        if (typeof candidate.user_id !== 'string' || typeof candidate.iat !== 'number') continue
        // 空闲超时判定；存量文档没有 last_seen 时按签发时刻算。
        const lastSeen = typeof candidate.last_seen === 'number' && Number.isFinite(candidate.last_seen)
          ? candidate.last_seen
          : candidate.iat
        if (Date.now() - lastSeen > SESSION_IDLE_MS) continue
        if (this.users.get(candidate.user_id) === undefined) continue
        this.sessions.set(sid, { sid, user_id: candidate.user_id, iat: candidate.iat, last_seen: lastSeen })
      }
    }
  }

  /** Persist users and sessions atomically; a failure keeps the memory copy. */
  private persist(): void {
    try {
      mkdirSync(dirname(this.path), { recursive: true })
      const doc: UsersDoc = {
        users: [...this.users.values()],
        sessions: Object.fromEntries(this.sessions),
      }
      const temp = `${this.path}.tmp`
      writeFileSync(temp, JSON.stringify(doc, null, 2), 'utf8')
      renameSync(temp, this.path)
    } catch {
      // Best effort, like every other Host-side json store here.
    }
  }

  /** The bootstrap admin: created on first run only, must change password. */
  ensureBootstrapAdmin(): PublicUser | undefined {
    const created = this.ensureBootstrapAdminWithPassword()
    return created?.user
  }

  /**
   * First-run bootstrap that also prints the generated password to the host
   * log (the operator reads it there once, then is forced to change it).
   * @returns the bootstrap admin and its one-time password.
   */
  ensureBootstrapAdminWithPassword(): { user: PublicUser, password: string } | undefined {
    if (this.users.size > 0) return undefined
    const now = new Date().toISOString()
    const password = randomBytes(9).toString('base64url')
    const record: UserRecord = {
      id: `u_${randomUUID()}`,
      username: 'admin',
      password_hash: hashPassword(password),
      role: 'admin',
      disabled: false,
      must_change_password: true,
      created_at: now,
      updated_at: now,
    }
    this.users.set(record.id, record)
    this.persist()
    return { user: toPublic(record), password }
  }

  /** Every account without password hashes, admin-visible only. */
  list(): PublicUser[] {
    return [...this.users.values()]
      .sort((a, b) => a.created_at.localeCompare(b.created_at))
      .map(toPublic)
  }

  /**
   * @param userId - account id.
   * @returns the public record, or undefined when the account is gone.
   */
  get(userId: string): PublicUser | undefined {
    const record = this.users.get(userId)
    return record === undefined ? undefined : toPublic(record)
  }

  /**
   * @param username - login name, case-insensitive.
   * @returns the internal record, for the login path only.
   */
  private byUsername(username: string): UserRecord | undefined {
    const needle = username.trim().toLowerCase()
    for (const record of this.users.values()) {
      if (record.username.toLowerCase() === needle) return record
    }
    return undefined
  }

  /**
   * Verify credentials and mint a session.
   * @returns `{ user, cookie }` on success; a Chinese failure message on refusal.
   */
  login(username: string, password: string): { user: PublicUser, cookie: string } | { error: string } {
    const name = typeof username === 'string' ? username.trim() : ''
    const pass = typeof password === 'string' ? password : ''
    if (name.length === 0 || pass.length === 0) return { error: '用户名和密码不能为空' }
    if (name.length > MAX_USERNAME || pass.length > MAX_PASSWORD) return { error: '用户名或密码过长' }
    // Brute-force throttle: per-username lockout after repeated failures, in
    // memory (an attacker cannot reset it by restarting, because they cannot
    // restart; a genuine admin can, which is the escape hatch).
    const lockSeconds = loginLockRemaining(name.toLowerCase())
    if (lockSeconds > 0) {
      return { error: `失败次数过多，账号已临时锁定，请约 ${Math.ceil(lockSeconds / 60)} 分钟后再试` }
    }
    const record = this.byUsername(name)
    // Constant-ish work whether or not the user exists: hash a throwaway.
    const stored = record?.password_hash ?? 'scrypt$00$00'
    const ok = verifyPasswordStretched(pass, stored)
    if (record === undefined || !ok) {
      const key = name.toLowerCase()
      const entry = loginFailures.get(key) ?? { count: 0, lockedUntil: 0, at: 0 }
      entry.count += 1
      entry.at = Date.now()
      if (entry.count >= LOGIN_MAX_FAILURES) {
        entry.lockedUntil = Date.now() + LOGIN_LOCK_MS
        entry.count = 0
      }
      loginFailures.set(key, entry)
      // Bound the ledger: expired locks and stale bare-failure entries go;
      // if still over the cap, the oldest non-locked entries are evicted.
      if (loginFailures.size > LOGIN_FAILURES_CAP) {
        const now = Date.now()
        for (const [k, v] of loginFailures) {
          const expired = v.lockedUntil > 0 && v.lockedUntil <= now
          const stale = v.lockedUntil === 0 && now - v.at > LOGIN_FAILURE_TTL_MS
          if (expired || stale) loginFailures.delete(k)
        }
        while (loginFailures.size > LOGIN_FAILURES_CAP) {
          let oldestKey: string | undefined
          let oldestAt = Number.POSITIVE_INFINITY
          for (const [k, v] of loginFailures) {
            if (v.lockedUntil > 0) continue // active locks must survive
            if (v.at < oldestAt) { oldestAt = v.at; oldestKey = k }
          }
          if (oldestKey === undefined) break
          loginFailures.delete(oldestKey)
        }
      }
      const left = entry.lockedUntil > 0 ? LOGIN_MAX_FAILURES : LOGIN_MAX_FAILURES - entry.count
      return { error: entry.lockedUntil > 0
        ? `失败次数过多，账号已临时锁定，请约 ${Math.ceil(LOGIN_LOCK_MS / 60000)} 分钟后再试`
        : `用户名或密码错误（再错 ${left} 次将临时锁定）` }
    }
    if (record.disabled) return { error: '该账号已被停用，请联系管理员' }
    loginFailures.delete(name.toLowerCase())
    // Bound the ledger: expired sessions go first; if still oversized, evict
    // the oldest per user so repeated logins cannot grow the doc forever
    // (every session is persisted into users.json on each mint).
    this.sweepExpired()
    const perUser = new Map<string, number>()
    for (const session of this.sessions.values()) {
      perUser.set(session.user_id, (perUser.get(session.user_id) ?? 0) + 1)
    }
    while (this.sessions.size >= MAX_SESSIONS) {
      let oldestSid: string | undefined
      let oldestIat = Number.POSITIVE_INFINITY
      for (const [sid, session] of this.sessions) {
        // Keep at least one live session per user: eviction must not lock
        // anyone out, it only trims the history of very active accounts.
        if ((perUser.get(session.user_id) ?? 0) <= 1) continue
        if (session.iat < oldestIat) { oldestIat = session.iat; oldestSid = sid }
      }
      if (oldestSid === undefined) break
      const victim = this.sessions.get(oldestSid)
      if (victim !== undefined) perUser.set(victim.user_id, (perUser.get(victim.user_id) ?? 1) - 1)
      this.sessions.delete(oldestSid)
    }
    const now = Date.now()
    // 登录时间只在这里写：`updated_at` 保持"记录最后变更"的语义不变，否则
    // 每次登录都会让「账号最后修改」跟着跳，管理员无从判断配置改动。
    record.last_login_at = new Date(now).toISOString()
    const payload: SessionPayload = { sid: randomUUID(), user_id: record.id, iat: now, last_seen: now }
    this.sessions.set(payload.sid, payload)
    this.persist()
    return { user: toPublic(record), cookie: signSession(payload) }
  }

  /**
   * Validate the request's session cookie.
   * @param req - the incoming request carrying the session cookie.
   * @param options.touch - 是否刷新空闲计时。默认刷新（任何真人操作都算
   *   活动）；`false` 只判过期不续期，供定时器驱动的轮询端点使用。
   * @returns the live user, or undefined when anonymous/expired/disabled.
   */
  userFromRequest(req: IncomingMessage, options?: { touch?: boolean }): PublicUser | undefined {
    const value = cookieMap(req)[SESSION_COOKIE]
    if (value === undefined || value.length === 0) return undefined
    const payload = parseSession(value)
    if (payload === undefined) return undefined
    const stored = this.sessions.get(payload.sid)
    if (stored === undefined || stored.user_id !== payload.user_id) return undefined
    const now = Date.now()
    // 空闲超时：过期先删会话再返回，让下一次请求走"未登录"分支而不是反复
    // 在过期判定上打转。过期判定永远优先于续期（touch 不能救活死会话）。
    if (now - lastSeenOf(stored) > SESSION_IDLE_MS) {
      this.sessions.delete(payload.sid)
      this.persist()
      return undefined
    }
    const record = this.users.get(payload.user_id)
    if (record === undefined || record.disabled) return undefined
    if (options?.touch !== false) {
      stored.last_seen = now
      // 节流落盘：users.json 整档重写，每个请求都写会放大 IO；60s 一次足够
      // 让重启后的判定误差不超过一个节流窗口。
      if (now - this.lastSeenPersistAt >= SESSION_TOUCH_PERSIST_MS) {
        this.lastSeenPersistAt = now
        this.persist()
      }
    }
    return toPublic(record)
  }

  /** End one session (logout). Idempotent. */
  logout(req: IncomingMessage): void {
    const value = cookieMap(req)[SESSION_COOKIE]
    if (value === undefined || value.length === 0) return
    const payload = parseSession(value)
    if (payload === undefined) return
    this.sessions.delete(payload.sid)
    this.persist()
  }

  /** Clear the cookie with an immediate expiry. */
  clearCookie(): string {
    return sessionCookie('', 0)
  }

  /** Create one account (admin only; caller checks the role). */
  create(username: string, password: string, role: UserRole, mustChangePassword: boolean):
    { user: PublicUser } | { error: string } {
    const name = typeof username === 'string' ? username.trim() : ''
    if (!/^[A-Za-z0-9_\-\u4e00-\u9fa5]{2,32}$/u.test(name)) {
      return { error: '用户名需为 2-32 位字母、数字、下划线、中划线或中文' }
    }
    if (this.byUsername(name) !== undefined) return { error: '用户名已存在' }
    const check = checkPasswordStrength(password)
    if (check !== undefined) return { error: check }
    const now = new Date().toISOString()
    const record: UserRecord = {
      id: `u_${randomUUID()}`,
      username: name,
      password_hash: hashPassword(password),
      role: role === 'admin' ? 'admin' : 'user',
      disabled: false,
      must_change_password: mustChangePassword,
      created_at: now,
      updated_at: now,
    }
    this.users.set(record.id, record)
    this.persist()
    return { user: toPublic(record) }
  }

  /**
   * Reset one account's password (admin flow): mint a fresh one-time secret,
   * kill the account's sessions and force a change at next login.
   * @returns the new password to hand to the user.
   */
  resetPassword(userId: string): { password: string } | { error: string } {
    const record = this.users.get(userId)
    if (record === undefined) return { error: '账号不存在' }
    const password = randomBytes(9).toString('base64url')
    record.password_hash = hashPassword(password)
    record.must_change_password = true
    record.updated_at = new Date().toISOString()
    for (const [sid, session] of this.sessions) {
      if (session.user_id === userId) this.sessions.delete(sid)
    }
    this.persist()
    return { password }
  }

  /** Enable or disable one account. Disabling also kills its sessions. */
  setDisabled(userId: string, disabled: boolean): { user: PublicUser } | { error: string } {
    const record = this.users.get(userId)
    if (record === undefined) return { error: '账号不存在' }
    // Disabling the last enabled admin would lock the deployment out of every
    // admin surface; the demote guard below has the same shape.
    if (disabled && record.role === 'admin' && !record.disabled && this.adminCount() <= 1) {
      return { error: '不能停用最后一个管理员账号' }
    }
    record.disabled = disabled
    record.updated_at = new Date().toISOString()
    if (disabled) {
      for (const [sid, session] of this.sessions) {
        if (session.user_id === userId) this.sessions.delete(sid)
      }
    }
    this.persist()
    return { user: toPublic(record) }
  }

  /** Change one account's role. The last admin can never be demoted. */
  setRole(userId: string, role: UserRole): { user: PublicUser } | { error: string } {
    const record = this.users.get(userId)
    if (record === undefined) return { error: '账号不存在' }
    const nextRole: UserRole = role === 'admin' ? 'admin' : 'user'
    if (record.role === 'admin' && nextRole !== 'admin' && this.adminCount() <= 1) {
      return { error: '不能停用最后一个管理员账号' }
    }
    record.role = nextRole
    record.updated_at = new Date().toISOString()
    this.persist()
    return { user: toPublic(record) }
  }

  /**
   * Hard-delete one account (admin flow): removes the record, kills its
   * sessions and drops the entry. The last admin can never be deleted —
   * same guard as disable/demote, otherwise a deployment could lock itself
   * out of every admin surface with one call.
   */
  remove(userId: string): { ok: true } | { error: string } {
    const record = this.users.get(userId)
    if (record === undefined) return { error: '账号不存在' }
    if (record.role === 'admin' && !record.disabled && this.adminCount() <= 1) {
      return { error: '不能删除最后一个管理员账号' }
    }
    this.users.delete(userId)
    for (const [sid, session] of this.sessions) {
      if (session.user_id === userId) this.sessions.delete(sid)
    }
    this.persist()
    return { ok: true }
  }

  /** Number of enabled admin accounts (the last-admin guard). */
  private adminCount(): number {
    let count = 0
    for (const record of this.users.values()) {
      if (record.role === 'admin' && !record.disabled) count += 1
    }
    return count
  }

  /**
   * Self-service password change: verify the old password, then set the new
   * one and invalidate every other session of this account.
   */
  changePassword(userId: string, oldPassword: string, newPassword: string):
    { ok: true } | { error: string } {
    const record = this.users.get(userId)
    if (record === undefined) return { error: '账号不存在' }
    // The forced-change path (fresh reset / bootstrap) just authenticated with
    // a one-time secret the caller may not know: an empty old password is
    // accepted only while the account is still flagged must_change_password.
    const forced = record.must_change_password === true
    if (!forced || oldPassword.length > 0) {
      if (!verifyPasswordStretched(oldPassword, record.password_hash)) {
        return { error: '当前密码不正确' }
      }
    }
    const check = checkPasswordStrength(newPassword)
    if (check !== undefined) return { error: check }
    record.password_hash = hashPassword(newPassword)
    record.must_change_password = false
    record.updated_at = new Date().toISOString()
    // Keep the current session alive (the caller re-mints it), kill the rest.
    for (const [sid, session] of this.sessions) {
      if (session.user_id === userId) this.sessions.delete(sid)
    }
    this.persist()
    return { ok: true }
  }

  /** Drop idle-expired sessions; called opportunistically on session mint. */
  private sweepExpired(): void {
    const now = Date.now()
    for (const [sid, session] of this.sessions) {
      if (now - lastSeenOf(session) > SESSION_IDLE_MS) this.sessions.delete(sid)
    }
  }

  /** Re-mint one user's session cookie (after a password change). */
  issueSession(userId: string): string | undefined {
    const record = this.users.get(userId)
    if (record === undefined) return undefined
    this.sweepExpired()
    const now = Date.now()
    const payload: SessionPayload = { sid: randomUUID(), user_id: userId, iat: now, last_seen: now }
    this.sessions.set(payload.sid, payload)
    this.persist()
    return signSession(payload)
  }
}

/**
 * Verify a password, stretching the cost for unknown users too: the shared
 * "user missing" path still runs one real scrypt against the same parameters
 * so the timing difference between both failure kinds stays small.
 */
function verifyPasswordStretched(plain: string, stored: string): boolean {
  const parts = stored.split('$')
  if (parts.length !== 3 || parts[0] !== 'scrypt' || parts[1] === '00') {
    // Unknown-user decoy: same cost as a real verify.
    scryptSync(plain, Buffer.alloc(16), SCRYPT_KEYLEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P })
    return false
  }
  return verifyPassword(plain, stored)
}

/** Minimum password policy: 8+ chars, not purely one character class. */
function checkPasswordStrength(password: string): string | undefined {
  if (typeof password !== 'string' || password.length < 8) return '密码至少 8 位'
  if (password.length > MAX_PASSWORD) return '密码过长'
  const classes = [/[a-z]/u, /[A-Z]/u, /\d/u, /[^A-Za-z0-9]/u]
    .filter((re) => re.test(password)).length
  if (classes < 2) return '密码需包含至少两类字符（字母 / 数字 / 符号）'
  return undefined
}

/** Narrow one parsed json value into a user record. */
function parseUser(item: unknown): UserRecord | undefined {
  if (item === null || typeof item !== 'object' || Array.isArray(item)) return undefined
  const doc = item as Record<string, unknown>
  const id = typeof doc.id === 'string' ? doc.id : ''
  const username = typeof doc.username === 'string' ? doc.username : ''
  const hash = typeof doc.password_hash === 'string' ? doc.password_hash : ''
  if (id.length === 0 || username.length === 0 || hash.length === 0) return undefined
  return {
    id,
    username,
    password_hash: hash,
    role: doc.role === 'admin' ? 'admin' : 'user',
    disabled: doc.disabled === true,
    must_change_password: doc.must_change_password === true,
    created_at: typeof doc.created_at === 'string' ? doc.created_at : new Date(0).toISOString(),
    updated_at: typeof doc.updated_at === 'string' ? doc.updated_at : new Date(0).toISOString(),
    // exactOptionalPropertyTypes：缺省必须"不写这个键"，不能显式赋 undefined。
    ...(typeof doc.last_login_at === 'string' ? { last_login_at: doc.last_login_at } : {}),
  }
}

/** Strip the hash before any serialization. */
function toPublic(record: UserRecord): PublicUser {
  const { password_hash: _hash, ...rest } = record
  return rest
}
