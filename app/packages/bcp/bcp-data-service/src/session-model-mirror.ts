/**
 * Mirror of the admin-owned model profiles into the host's session-model
 * surface, so one configuration page feeds both analysis chains:
 *
 * - 「AI 分析」(engine batch run) reads the profiles at engine spawn — already
 *   wired through `ensureEngine` hints, unchanged here.
 * - 「AI 会话研判」(host agent session) reads provider routes from the
 *   `llm-pi-ai` settings section and key material from the credentials store.
 *
 * The mirror is write-through: every admin CRUD lands in the llm-pi-ai
 * `providers` dict as one self-contained route (`bcp_<id>`), and each key is
 * stored under a dedicated credential reference (`BCP_KEY_<n>` — refs must
 * match `[A-Za-z_][A-Za-z0-9_]*`, so the profile id itself cannot be one).
 * Routes name their key by reference; cleartext never enters settings.
 *
 * Failure posture: mirroring is best-effort. The analysis engine keeps its own
 * source of truth (model_config.json), so a failed settings write degrades the
 * session side only, and the API answers with a `mirror` warning instead of
 * failing the admin operation.
 * @module @deepseek-ai/dsh-bcp-data-service/session-model-mirror
 */

import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type { CredentialRef } from '@deepseek-ai/dsh-credentials'
import type { Context } from '@deepseek-ai/cordis'
import type { ModelConfigStore } from './model-config.ts'

/** Settings namespace of the host's pi-ai session-model adapter. */
const PI_AI_NS = 'llm-pi-ai'
/** Route-key prefix inside the llm-pi-ai providers dict; the rest is the profile id. */
export const ROUTE_PREFIX = 'bcp_'
/** Credential-ref prefix for profile keys; the rest is a small stable index. */
const KEY_REF_PREFIX = 'BCP_KEY_'

/** One mirrored route as written into (or removed from) settings. */
export interface MirrorOutcome {
  ok: boolean
  /** Human-readable note for the admin API response; absent on full success. */
  warning?: string
}

/** One path op as settings.mutate accepts it. */
type PathOp = { op: 'set', path: readonly string[], value: unknown } | { op: 'unset', path: readonly string[] }

/** The seams the mirror needs; every one is optional at runtime. */
export interface MirrorHost {
  settings?: {
    update(ns: string, patch: object, expectedRevision?: number): Promise<void>
    mutate(ns: string, ops: readonly PathOp[], expectedRevision?: number): Promise<void>
    describe?(): { ns: string, value?: unknown }[]
  }
  credentials?: {
    set(ref: CredentialRef, value: string): Promise<void>
    unset(ref: CredentialRef): Promise<void>
    resolve?(ref: CredentialRef): Promise<{ value: string } | undefined>
  }
}

/**
 * Read the optional seams off a context without hard-depending on them.
 *
 * cordis guards plugin properties behind `static inject`: reading `ctx.settings`
 * without declaring it throws instead of returning undefined. The `ctx.get()`
 * accessor bypasses that guard by contract — an unmounted service reads as
 * `undefined`, which is exactly the optional-infrastructure posture this
 * module wants (same pattern as session-controller's hasProviderApiKey).
 * Note `get()` is strict by default: a service still starting also reads as
 * undefined, so startup callers must retry (see ensureSeamsReady).
 */
function seamsOf(ctx: Context): MirrorHost {
  const host: MirrorHost = {}
  const settings = ctx.get('settings') as MirrorHost['settings'] | undefined
  const credentials = ctx.get('credentials') as MirrorHost['credentials'] | undefined
  if (settings !== undefined) host.settings = settings
  if (credentials !== undefined) host.credentials = credentials
  return host
}

/**
 * Wait until both seams are mounted (or give up). Settings/credentials are
 * host plugins that may start after our webServer injection fires; the admin
 * CRUD paths call syncSessionModels directly and do not need this.
 */
async function ensureSeamsReady(ctx: Context, attempts = 10, delayMs = 1_500): Promise<MirrorHost> {
  let seams = seamsOf(ctx)
  for (let remaining = attempts; (seams.settings === undefined || seams.credentials === undefined) && remaining > 0; remaining -= 1) {
    await new Promise((resolve) => setTimeout(resolve, delayMs))
    seams = seamsOf(ctx)
  }
  return seams
}

/** Deterministic key-ref index for a profile id (stable across renames). */
function keyRefFor(profileId: string): string {
  let hash = 0
  for (let index = 0; index < profileId.length; index += 1) {
    hash = (hash * 31 + profileId.charCodeAt(index)) >>> 0
  }
  return `${KEY_REF_PREFIX}${hash.toString(36).toUpperCase().replace(/[^A-Z0-9]/gu, '').slice(0, 12) || '0'}`
}

/** Model-id sanitized into a safe display default when the profile name is unusable. */
function displayNameOf(name: string, model: string): string {
  const trimmed = name.trim()
  return trimmed.length > 0 ? trimmed : model.trim()
}

/**
 * Sync the whole mirror from the store: enabled profiles become llm-pi-ai
 * routes; profiles that disappeared or got disabled are removed. Called after
 * every admin CRUD and once at service activation. `baseRoute` is the
 * deployment's default chat route (from config.cmd via engineEnv); when given
 * it is kept present in settings so the session dropdown never loses its
 * out-of-the-box provider even after admins add or remove their own.
 */
export async function syncSessionModels(
  ctx: Context,
  profiles: ModelConfigStore,
  baseRoute?: { baseUrl: string, model: string, keyEnv: string, contextWindow?: number, maxTokens?: number },
): Promise<MirrorOutcome> {
  // Startup fires this before the host's settings/credentials plugins have
  // necessarily started; admin CRUD fires it against a settled host. Both go
  // through the same bounded wait — the settled path checks once and proceeds.
  const { settings, credentials } = await ensureSeamsReady(ctx)
  if (settings === undefined || credentials === undefined) {
    return { ok: true, warning: '宿主未挂载 settings/credentials，会话模型未同步（页面分析不受影响）' }
  }
  try {
    const raw = profiles.listRaw()
    // Vision profiles feed the engine's media description queue, not chat:
    // mirroring them would put a vision endpoint in the session model list.
    const enabled = raw.filter((p) => p.enabled && p.role !== 'vision')
    // Routes currently present in settings under our prefix, so removals and
    // disables can be expressed as a diff instead of a blind rewrite.
    const described = settingsDescribeRoutes(settings)
    const desired = new Map<string, { baseUrl: string, model: string, name: string, keyRef: string, maxTokens: number, contextWindow: number }>()
    if (baseRoute !== undefined && baseRoute.baseUrl.length > 0 && baseRoute.model.length > 0) {
      // The deployment default keeps its fixed route key; its key material
      // resolves through the launch environment (config.cmd injects it), not
      // the credential store. Window/output caps come from config.cmd too
      // (LLM_CHAT_CONTEXT_LENGTH / LLM_CHAT_MAX_TOKENS) when the deployment
      // names them — the gateway's real numbers beat any guess; the fallback
      // stays at the generous end most OpenAI-compatible gateways accept.
      desired.set('bcp_deepseek', {
        baseUrl: baseRoute.baseUrl,
        model: baseRoute.model,
        name: 'DeepSeek',
        keyRef: baseRoute.keyEnv,
        maxTokens: baseRoute.maxTokens ?? 32_768,
        contextWindow: baseRoute.contextWindow ?? 131_072,
      })
    }
    for (const profile of enabled) {
      desired.set(`${ROUTE_PREFIX}${profile.id}`, {
        baseUrl: profile.base_url,
        model: profile.model,
        name: displayNameOf(profile.name, profile.model),
        keyRef: keyRefFor(profile.id),
        // Admin-set output cap rides along; blank keeps the 32k default that
        // avoids the "output token limit reached" truncation on long turns.
        maxTokens: profile.max_tokens ?? 32_768,
        // Admin-set context window likewise. Pinning 131072 unconditionally
        // made long-context models (e.g. GLM 1M) look full: the host budgets
        // output as window − input and clamps to ~0 tokens → every turn
        // "reached the output token limit" once research runs pile up input.
        contextWindow: profile.context_length ?? 131_072,
      })
    }
    const ops: PathOp[] = []
    // Removed or disabled → drop the whole route. `deepseek` (no prefix) is
    // the pre-mirror spelling that older deployments wrote through their
    // startup patch; it duplicates bcp_deepseek and would show twice in the
    // model dropdown, so it is retired on sight.
    for (const [route, profile] of described) {
      if (route === 'deepseek' && profile.apiKeyEnv === 'DEEPSEEK_API_KEY') {
        ops.push({ op: 'unset', path: ['providers', route] })
        continue
      }
      if (route.startsWith(ROUTE_PREFIX) && !desired.has(route)) {
        ops.push({ op: 'unset', path: ['providers', route] })
      }
    }
    // Upsert every desired route (idempotent; settings.update merges shallowly
    // per key, so each route is set wholesale).
    const patch: Record<string, unknown> = {}
    for (const [route, spec] of desired) {
      patch[route] = {
        displayName: spec.name,
        api: 'openai-completions',
        baseURL: spec.baseUrl,
        apiKeyEnv: spec.keyRef,
        models: [{ id: spec.model, name: spec.model }],
        defaultContextWindow: spec.contextWindow,
        // The llm core applies this as the request's max_tokens whenever the
        // caller passes none, so a conservative value silently truncates long
        // agent turns ("output token limit reached"). The admin's per-profile
        // value wins; the default stays at the generous end most
        // OpenAI-compatible gateways accept.
        defaultMaxTokens: spec.maxTokens,
      }
    }
    if (Object.keys(patch).length > 0) await settings.update(PI_AI_NS, { providers: patch })
    if (ops.length > 0) await settings.mutate(PI_AI_NS, ops)
    // Keys ride the credential store, one stable ref per profile. The base
    // route's ref names an environment variable instead (see above), so it is
    // skipped here.
    for (const profile of enabled) {
      const ref = credentialRef(keyRefFor(profile.id))
      const existing = await credentials.resolve?.(ref)
      if (existing?.value !== profile.api_key) await credentials.set(ref, profile.api_key)
    }
    // The routes above may have changed under the stored default model; a
    // dangling default made every session turn fail before any reply. Fire
    // after the routes are settled, on the startup path and every admin CRUD.
    const healed = await ensureSessionDefaultModel(ctx)
    if (healed.warning !== undefined) console.warn('[bcp] %s', healed.warning)
    return { ok: true }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, warning: `会话模型同步失败（页面分析不受影响）：${message}` }
  }
}

/** Remove one profile's route and credential; used by the delete path. */
export async function removeSessionModel(ctx: Context, profileId: string): Promise<MirrorOutcome> {
  const { settings, credentials } = seamsOf(ctx)
  if (settings === undefined || credentials === undefined) return { ok: true }
  try {
    await settings.mutate(PI_AI_NS, [{ op: 'unset', path: ['providers', `${ROUTE_PREFIX}${profileId}`] }])
    await credentials.unset(credentialRef(keyRefFor(profileId)))
    return { ok: true }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, warning: `会话模型移除失败：${message}` }
  }
}

/** Best-effort read of the route profiles currently in the llm-pi-ai section. */
function settingsDescribeRoutes(settings: NonNullable<MirrorHost['settings']>): Map<string, { apiKeyEnv?: string }> {
  const routes = new Map<string, { apiKeyEnv?: string }>()
  if (typeof settings.describe !== 'function') return routes
  try {
    const descriptor = settings.describe().find((entry) => entry.ns === PI_AI_NS)
    const providers = (descriptor?.value as { providers?: Record<string, { apiKeyEnv?: string }> } | undefined)?.providers
    if (providers === undefined || providers === null) return routes
    for (const [key, profile] of Object.entries(providers)) {
      routes.set(key, profile === undefined || profile === null || profile.apiKeyEnv === undefined ? {} : { apiKeyEnv: profile.apiKeyEnv })
    }
  } catch { /* describe is best-effort */ }
  return routes
}

/** The agent-default-model seam, duck-typed to avoid a hard dependency. */
interface DefaultModelSeam {
  currentSelection(): { provider: string, model: string, reasoningEffort?: string }
  saveSelection(next: { provider: string, model: string, reasoningEffort?: string }): Promise<void>
}

/** Routes with their selectable model ids, for validating the default model. */
function settingsDescribeProvidersWithModels(settings: NonNullable<MirrorHost['settings']>): Map<string, string[]> {
  const routes = new Map<string, string[]>()
  if (typeof settings.describe !== 'function') return routes
  try {
    const descriptor = settings.describe().find((entry) => entry.ns === PI_AI_NS)
    const providers = (descriptor?.value as { providers?: Record<string, { models?: Array<{ id?: string }> }> } | undefined)?.providers
    if (providers === undefined || providers === null) return routes
    for (const [key, profile] of Object.entries(providers)) {
      const models = (profile?.models ?? [])
        .map((m) => typeof m?.id === 'string' ? m.id : '')
        .filter((id) => id.length > 0)
      routes.set(key, models)
    }
  } catch { /* describe is best-effort */ }
  return routes
}

/**
 * Heal the session default model after a mirror sync: a selection pointing at
 * a route the settings no longer contain (the base profile ships
 * `deepseek-official`, whose DeepSeek cloud account this deployment disables)
 * makes every agent turn fail with a transport error before the model answers
 * once — the investigator sees "模型读不到包 / 没有 bcp 工具" because no reply
 * ever happens. Repoint the default at the first mirrored BCP route (falling
 back to any route) and keep the effort unset for the new model. Runs after
 * every sync, so an admin disabling the currently-default route is healed the
 * same way as the one-shot startup repair.
 */
export async function ensureSessionDefaultModel(ctx: Context): Promise<MirrorOutcome> {
  // The default-model service is a host plugin that may start after this
  // one-shot startup heal fires; `ctx.get` reads a starting service as
  // undefined, so wait bounded for it the same way ensureSeamsReady does.
  let def: DefaultModelSeam | undefined
  let settings: MirrorHost['settings'] | undefined
  for (let remaining = 10; remaining > 0; remaining -= 1) {
    const seams = seamsOf(ctx)
    settings = seams.settings
    def = ctx.get('agentDefaultModel') as DefaultModelSeam | undefined
    if (settings !== undefined && def !== undefined) break
    await new Promise((resolve) => setTimeout(resolve, 1_500))
  }
  if (settings === undefined || def === undefined) return { ok: true }
  try {
    const providers = settingsDescribeProvidersWithModels(settings)
    if (providers.size === 0) return { ok: true }
    const current = def.currentSelection()
    const route = providers.get(current.provider)
    if (route !== undefined && (route.length === 0 || route.includes(current.model))) return { ok: true }
    const entry = [...providers.entries()].find(([id]) => id.startsWith(ROUTE_PREFIX)) ?? [...providers.entries()][0]
    if (entry === undefined) return { ok: true }
    const [provider, models] = entry
    const model = models[0] ?? current.model
    await def.saveSelection({ provider, model })
    console.warn('[bcp] session default model %s/%s dangles (route missing); repointed to %s/%s',
      current.provider, current.model, provider, model)
    return { ok: true }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: true, warning: `会话默认模型自愈失败（页面分析不受影响）：${message}` }
  }
}
