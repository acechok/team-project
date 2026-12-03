/**
 * BCP case-scope visibility filter for the workspace surfaces.
 *
 * The Host workspace registry is a single-user desktop concept: its follow
 * stream hands every browser the complete list, including the per-case
 * directories of cases owned by other BCP accounts. In the multi-user BCP
 * deployment that is an information leak (another investigator's case names
 * — and host disk paths — render in the picker and the sidebar).
 *
 * The filter resolves the viewer through the BCP account surface
 * (`GET /bcp/api/auth/me`, the same probe the forensics rail's admin
 * visibility uses) and, for non-admins, keeps only the workspaces the viewer
 * can reach: one per visible case (`…/cases/<caseId>` under the BCP work
 * directory, resolved against `GET /bcp/api/cases` which is already
 * ownership-filtered server-side) plus the shared benches that are not case
 * directories at all. Admins — and any composition without the BCP account
 * surface (plain desktop use) — see the registry unchanged.
 *
 * Everything here is best-effort: a failed probe means "no evidence of a
 * restricted viewer", so the list passes through unfiltered rather than
 * blanking a desktop install whose `/bcp` page does not exist.
 */

import type { WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'

/** How long a resolved viewer/case answer is trusted before a re-probe. */
const PROBE_TTL_MS = 15_000

interface ViewerFacts {
  /** Whether the BCP account surface answered with a signed-in non-admin. */
  restricted: boolean
  /** Case ids the viewer may see (only meaningful when restricted). */
  visibleCaseIds: ReadonlySet<string>
}

let probe: { at: number, value: Promise<ViewerFacts> } | undefined

async function probeViewer(): Promise<ViewerFacts> {
  try {
    const meResponse = await fetch('/bcp/api/auth/me', { headers: { accept: 'application/json' } })
    if (!meResponse.ok) return { restricted: false, visibleCaseIds: new Set() }
    const me = await meResponse.json().catch(() => ({})) as { user?: { role?: string } }
    if (me.user?.role === 'admin') return { restricted: false, visibleCaseIds: new Set() }
    const casesResponse = await fetch('/bcp/api/cases', { headers: { accept: 'application/json' } })
    const visibleCaseIds = new Set<string>()
    if (casesResponse.ok) {
      const body = await casesResponse.json().catch(() => ({})) as { cases?: unknown }
      if (Array.isArray(body.cases)) {
        for (const entry of body.cases) {
          const caseId = (entry as { case?: { case_id?: unknown } })?.case?.case_id
          if (typeof caseId === 'string' && caseId.length > 0) visibleCaseIds.add(caseId)
        }
      }
    }
    return { restricted: true, visibleCaseIds }
  } catch {
    // No BCP surface (or network refusal): treat as unrestricted desktop use.
    return { restricted: false, visibleCaseIds: new Set() }
  }
}

/** Cached viewer probe; concurrent callers share one round-trip pair. */
function viewerFacts(): Promise<ViewerFacts> {
  const now = Date.now()
  if (probe !== undefined && now - probe.at < PROBE_TTL_MS) return probe.value
  const value = probeViewer()
  probe = { at: now, value }
  return value
}

/**
 * Fold one workspace path to a comparable form: unified separators, no
 * trailing slash, lower case (Windows folds both).
 */
function foldPath(path: string): string {
  return path.replace(/[\\/]+/gu, '/').replace(/\/+$/gu, '').toLowerCase()
}

/**
 * The case id a workspace path roots, when it is a BCP case directory.
 * Matches `…/cases/<caseId>` as the last segment pair, `caseId` shaped like
 * the registry's ids (`case_…`).
 */
function caseIdOfPath(path: string): string | undefined {
  const segments = foldPath(path).split('/')
  if (segments.length < 2) return undefined
  const caseId = segments[segments.length - 1] ?? ''
  const parent = segments[segments.length - 2] ?? ''
  return parent === 'cases' && /^case_[A-Za-z0-9_-]{1,64}$/u.test(caseId) ? caseId : undefined
}

/**
 * The workspaces the current viewer may see.
 *
 * Restricted viewers get their visible cases' workspaces plus the shared
 * benches (any workspace that is not a BCP case directory). Everyone else —
 * admins, unsigned probes, non-BCP desktop compositions — gets the list
 * unchanged.
 * @param items - the complete registry projection.
 * @returns the filtered projection (same order).
 */
export async function filterWorkspacesForViewer(items: readonly WorkspaceView[]): Promise<readonly WorkspaceView[]> {
  const { restricted, visibleCaseIds } = await viewerFacts()
  if (!restricted) return items
  return items.filter((workspace) => {
    const caseId = caseIdOfPath(workspace.path)
    return caseId === undefined || visibleCaseIds.has(caseId)
  })
}

/**
 * Whether the current viewer may add host workspaces (pick directories).
 * Adding is an admin affordance in the BCP deployment: a non-admin picking a
 * host directory is a disk-browsing surface, and a workspace added outside
 * the case convention would not pass the filter above anyway.
 */
export async function viewerCanAddWorkspaces(): Promise<boolean> {
  const { restricted } = await viewerFacts()
  return !restricted
}
