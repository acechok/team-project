// Post-build mount smoke for bcp-forensics-tool.
//
// Runs apply() against a minimal fake scope whose inject() resolves
// immediately, and asserts every bcp_* tool compiles and registers through
// the REAL host DSL (the bundle carries the real defineTool + tools package).
// This is the guard for the 2026-12-15 outage: one corroborate schema using
// an object-level `required` array — legal JSON Schema, illegal DSL — threw
// at defineTool time, outside the old per-tool try, and every bcp_* tool
// vanished from new sessions with zero trace in server.log (cordis warns are
// not exported there). Now a rebuild can be checked in one command without
// starting the Host:
//
//   node tests/smoke-mount.mjs    (exit 0 = pass, 1 = fail)
import { createRequire } from 'node:module'

const require = createRequire(new URL('../lib/index.js', import.meta.url))
const mod = await import(new URL('../lib/index.js', import.meta.url).href)

const EXPECTED_BCP = [
  'bcp_anomaly', 'bcp_anomaly_detect', 'bcp_build_chain', 'bcp_corroborate',
  'bcp_entity_link', 'bcp_event_window', 'bcp_export_report', 'bcp_group_senders',
  'bcp_kb_search', 'bcp_media_look', 'bcp_money_flow', 'bcp_network_mining',
  'bcp_pivot', 'bcp_prior_work', 'bcp_query', 'bcp_query_clues',
  'bcp_read_document', 'bcp_retire_clue', 'bcp_run_code', 'bcp_save_clue',
  'bcp_stats', 'bcp_term_mine', 'bcp_time_series', 'bcp_timeline', 'bcp_update_clue',
]

const registered = []
const scope = {
  tools: { register(definition) { registered.push(definition.name) } },
  effect() {},
  systemPrompt: { section() {} },
}
const fakeCtx = { inject(_deps, cb) { cb(scope) } }

let applyError
try {
  mod.apply(fakeCtx)
} catch (error) {
  applyError = error
}

const bcp = registered.filter(name => name.startsWith('bcp_'))
const missing = EXPECTED_BCP.filter(name => !registered.includes(name))
const extra = registered.filter(name => !EXPECTED_BCP.includes(name))

if (applyError !== undefined) {
  console.error('SMOKE FAIL: apply threw:', applyError.stack ?? String(applyError))
}
console.log(`registered: ${registered.length} total, ${bcp.length} bcp_*`)
if (missing.length > 0) console.log('missing:', missing.join(', '))
if (extra.length > 0) console.log('unexpected:', extra.join(', '))

const pass = applyError === undefined && missing.length === 0 && extra.length === 0 && bcp.length === EXPECTED_BCP.length
console.log(pass ? 'SMOKE PASS' : 'SMOKE FAIL')
process.exit(pass ? 0 : 1)
