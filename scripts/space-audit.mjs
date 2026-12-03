// =====================================================================
// BCP Forensics Suite - 磁盘盘点与旧数据清理
// ---------------------------------------------------------------------
// 只做两件事：把 data\workspace 的空间按类拆开给你看；把「可安全回收」
// 的几类中间文件按保留策略清掉。默认全程只读，不加 --clean 一个字都不删。
//
// 用法（在部署根目录执行，或直接用 space-audit.cmd）：
//   space-audit.cmd                        # 只读体检：空间构成 + 每案件占用 + 建议
//   space-audit.cmd --top 20               # 体检并列出最大的 20 个文件
//   space-audit.cmd --clean snapshots      # 只清线索快照（每检材留最新 N 份）
//   space-audit.cmd --clean bak            # 清检材库的 .bak-before-* 旧副本（全清）
//   space-audit.cmd --clean reports        # 只清过期报告（每检材留最新 N 份）
//   space-audit.cmd --clean uploads        # 只清上传缓存（可重导，最安全）
//   space-audit.cmd --clean all            # snapshots + reports + uploads（不含 bak）
//   space-audit.cmd --vacuum               # 回收检材库碎片（必须停服）
//
// 保留份数：
//   BCP_SNAP_KEEP    快照每检材保留几份，默认 2
//   BCP_REPORT_KEEP  报告每检材保留几份，默认 3
//
// 安全边界（写死，不接受参数覆盖）：
//   * 永不删除 task_<id>.db / -wal / -shm —— 那是检材本体
//   * 永不删除 cases\、evidence\、reports 目录本身
//   * 永不删除 users.json / users.secret / task_owners.json / model_config.json
//   * 只删白名单文件名形态，其余一律只统计不动手
//
// 删检材请走界面「删除检材」：它会连 db、上传缓存、生成的报告、清单目录
// 一起清掉，比手工删安全（详见 README 第 14 节）。
// =====================================================================
import { readdirSync, statSync, unlinkSync, existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import net from 'node:net'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')
const WS = process.env.BCP_WORKSPACE || join(ROOT, 'data', 'workspace')
const UPLOADS = join(ROOT, 'data', 'uploads')
const LOGS = join(ROOT, 'data', 'logs')
const PY = join(ROOT, 'runtime', 'python', 'python.exe')

const argv = process.argv.slice(2)
const flag = name => argv.includes(name)
const val = (name, dflt) => {
  const i = argv.indexOf(name)
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : dflt
}
const CLEAN = val('--clean', '')
const TOP = Number(val('--top', '10')) || 10
const SNAP_KEEP = Number(process.env.BCP_SNAP_KEEP || 2)
const REPORT_KEEP = Number(process.env.BCP_REPORT_KEEP || 3)

const MB = 1024 * 1024
const GB = 1024 * MB
const fmt = b => b >= GB ? (b / GB).toFixed(2) + ' GB'
  : b >= MB ? (b / MB).toFixed(1) + ' MB' : (b / 1024).toFixed(0) + ' KB'

function sizeOf(p) {
  let st
  try { st = statSync(p) } catch { return 0 }
  if (!st.isDirectory()) return st.size
  let total = 0
  for (const name of readdirSync(p)) {
    const q = join(p, name)
    let s
    try { s = statSync(q) } catch { continue }
    total += s.isDirectory() ? sizeOf(q) : s.size
  }
  return total
}

function listFiles(dir, prefix = '') {
  if (!existsSync(dir)) return []
  const out = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    let st
    try { st = statSync(p) } catch { continue }
    if (st.isDirectory()) out.push(...listFiles(p, prefix + name + '/'))
    else out.push({ name, rel: prefix + name, path: p, size: st.size, mtime: st.mtimeMs })
  }
  return out
}

// ── 分类规则 ─────────────────────────────────────────────────────────
const RE_TASK_DB = /^task_([0-9a-z]{6,12})\.db(-wal|-shm)?$/
const RE_TASK_BAK = /^task_([0-9a-z]{6,12})\.db[.-].*(bak|before).*$/
const RE_SNAPSHOT = /^clues_(before_rebuild|backup|grade)_([0-9a-z]{6,12})_(\d{8}-\d{6}|\d{14})(\.db|-wal|-shm|\.json)?$/
const RE_REPORT = /^report_([0-9a-z]{6,12})_(\d{14})\.(html|md)$/
const RE_MANIFEST_DIR = /^task_([0-9a-z]{6,12})_manifests$/

function classify(name, isDir) {
  if (isDir) return RE_MANIFEST_DIR.test(name) ? 'manifest' : 'otherdir'
  if (RE_TASK_DB.test(name)) return 'taskdb'
  if (RE_TASK_BAK.test(name)) return 'taskbak'
  if (RE_SNAPSHOT.test(name)) return 'snapshot'
  if (RE_REPORT.test(name)) return 'report'
  if (name === 'users.secret' || /^users\.json/.test(name)) return 'account'
  return 'other'
}

function taskIdOf(name, isDir) {
  let m
  if (isDir) { m = RE_MANIFEST_DIR.exec(name); return m ? m[1] : '' }
  if ((m = RE_TASK_DB.exec(name))) return m[1]
  if ((m = RE_TASK_BAK.exec(name))) return m[1]
  if ((m = RE_SNAPSHOT.exec(name))) return m[2]
  if ((m = RE_REPORT.exec(name))) return m[1]
  return ''
}

if (!existsSync(WS)) {
  console.error('[ERROR] 找不到 ' + WS)
  console.error('        请在部署根目录执行，或用 BCP_WORKSPACE 指定 workspace 路径。')
  process.exit(1)
}

// ── 案件名映射 ───────────────────────────────────────────────────────
const caseByTask = new Map()
const casesDir = join(WS, 'cases')
if (existsSync(casesDir)) {
  for (const f of readdirSync(casesDir)) {
    if (!f.endsWith('.json')) continue
    try {
      const d = JSON.parse(readFileSync(join(casesDir, f), 'utf8'))
      for (const t of d.task_ids || []) caseByTask.set(String(t), d.name || d.case_id)
    } catch { /* 坏档跳过 */ }
  }
}

// ── 盘点 ─────────────────────────────────────────────────────────────
const bucket = new Map()
const perTask = new Map()
const allFiles = []
const otherDirs = []

for (const name of readdirSync(WS)) {
  const p = join(WS, name)
  let st
  try { st = statSync(p) } catch { continue }
  const isDir = st.isDirectory()
  const kind = classify(name, isDir)
  const size = isDir ? sizeOf(p) : st.size
  bucket.set(kind, (bucket.get(kind) || 0) + size)
  if (!isDir) allFiles.push({ name, path: p, size, mtime: st.mtimeMs, kind })
  const tid = taskIdOf(name, isDir)
  if (tid) perTask.set(tid, (perTask.get(tid) || 0) + size)
  if (isDir && kind === 'otherdir') otherDirs.push({ name, size })
}

// 报告落在 workspace\reports 子目录里，单独按报告口径统计（从「其它目录」里刨出来）
const reportsDir = join(WS, 'reports')
let reportBytes = 0
const reportFiles = []
if (existsSync(reportsDir)) {
  for (const name of readdirSync(reportsDir)) {
    const p = join(reportsDir, name)
    let st
    try { st = statSync(p) } catch { continue }
    if (st.isDirectory() || !RE_REPORT.test(name)) continue
    reportBytes += st.size
    reportFiles.push({ name, rel: 'reports/' + name, path: p, size: st.size, mtime: st.mtimeMs, kind: 'report' })
  }
}
if (reportBytes) {
  bucket.set('report', reportBytes)
  bucket.set('otherdir', Math.max(0, (bucket.get('otherdir') || 0) - reportBytes))
  allFiles.push(...reportFiles)
}

const total = [...bucket.values()].reduce((a, b) => a + b, 0)
const uploadsSize = sizeOf(UPLOADS)
const logsSize = sizeOf(LOGS)

console.log('==============================================================')
console.log(' BCP 磁盘盘点  ' + WS)
console.log('==============================================================')
console.log('  workspace 合计 : ' + fmt(total) + '    上传缓存 : ' + fmt(uploadsSize) + '    运行日志 : ' + fmt(logsSize))

const drive = ROOT.slice(0, 2)
let free = 0
try {
  const r = spawnSync('powershell', ['-NoProfile', '-Command', '(Get-PSDrive ' + drive[0] + ').Free'], { encoding: 'utf8', timeout: 15000 })
  const n = Number((r.stdout || '').trim())
  if (Number.isFinite(n) && n > 0) free = n
} catch { /* 拿不到就不显示 */ }
if (free) {
  console.log('  ' + drive + ' 剩余空间    : ' + fmt(free))
  if (free < 5 * GB) {
    console.log('  [!] 剩余低于 5 GB：导入与研判写库可能中途失败，按下方建议清理')
  }
}
console.log('')

const LABEL = {
  taskdb: '检材库 task_*.db（含 -wal/-shm）',
  taskbak: '检材库历史副本 .bak-before-*',
  snapshot: '线索快照 clues_before_rebuild / backup / grade',
  report: '导出报告（reports 目录）',
  manifest: '检材清单 task_*_manifests',
  account: '账号与密钥 users.*',
  otherdir: '其它目录（cases / evidence / reports …）',
  other: '其它文件',
}
const HINT = {
  taskbak: '数据正常后可全清',
  snapshot: '可清（留最新 ' + SNAP_KEEP + ' 份）',
  report: '可清（留最新 ' + REPORT_KEEP + ' 份）',
}
console.log('空间构成：')
for (const [kind, size] of [...bucket.entries()].sort((a, b) => b[1] - a[1])) {
  console.log('  ' + (LABEL[kind] || kind).padEnd(40, ' ') + fmt(size).padStart(10, ' ') + (HINT[kind] ? '   ' + HINT[kind] : ''))
}
console.log('')

// 每案件占用
const byCase = new Map()
for (const [tid, size] of perTask) {
  const cname = caseByTask.get(tid) || '（未挂案件：孤儿检材库）'
  byCase.set(cname, (byCase.get(cname) || 0) + size)
}
if (byCase.size) {
  console.log('按案件占用（top 10）：')
  for (const [cname, size] of [...byCase.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10)) {
    console.log('  ' + fmt(size).padStart(10, ' ') + '   ' + cname)
  }
  console.log('')
}

if (allFiles.length) {
  console.log('最大的 ' + Math.min(TOP, allFiles.length) + ' 个文件：')
  for (const f of [...allFiles].sort((a, b) => b.size - a.size).slice(0, TOP)) {
    console.log('  ' + fmt(f.size).padStart(10, ' ') + '   ' + f.name)
  }
  console.log('')
}

// 未识别的顶层目录：不在清理白名单里，只提示人工确认（生产环境常是历史手工备份）
const KNOWN_DIRS = new Set(['cases', 'evidence', 'reports'])
const oddDirs = otherDirs.filter(d => !KNOWN_DIRS.has(d.name) && d.size > 50 * MB)
if (oddDirs.length) {
  console.log('需人工确认的目录（不自动清理，确认无用后手工删）：')
  for (const d of oddDirs.sort((a, b) => b.size - a.size)) {
    console.log('  ' + fmt(d.size).padStart(10, ' ') + '   ' + d.name + '\\')
  }
  console.log('')
}

// ── 清理候选 ─────────────────────────────────────────────────────────
// 快照：同类 + 同检材按时间戳倒序，保留最新 SNAP_KEEP 份（.db/-wal/.json 视为一组）
const snapGroups = new Map()
for (const f of allFiles) {
  const m = RE_SNAPSHOT.exec(f.name)
  if (!m) continue
  const key = m[1] + '|' + m[2]
  if (!snapGroups.has(key)) snapGroups.set(key, new Map())
  const g = snapGroups.get(key)
  if (!g.has(m[3])) g.set(m[3], [])
  g.get(m[3]).push(f)
}
const snapDel = []
for (const [, stamps] of snapGroups) {
  for (const stamp of [...stamps.keys()].sort().reverse().slice(SNAP_KEEP)) {
    snapDel.push(...stamps.get(stamp))
  }
}

// 报告：按检材分组，保留最新 REPORT_KEEP 份
const repByTask = new Map()
for (const f of allFiles) {
  const m = RE_REPORT.exec(f.name)
  if (!m) continue
  if (!repByTask.has(m[1])) repByTask.set(m[1], [])
  repByTask.get(m[1]).push({ ...f, stamp: m[2] })
}
const repDel = []
for (const [, list] of repByTask) {
  list.sort((a, b) => b.stamp.localeCompare(a.stamp))
  repDel.push(...list.slice(REPORT_KEEP))
}

// 检材库旧副本：.bak-before-* 是引擎重建前自动留的整库拷贝，数据确认正常后可全清
const bakDel = allFiles.filter(f => RE_TASK_BAK.test(f.name))

const sumOf = arr => arr.reduce((a, f) => a + f.size, 0)
const cand = {
  bak: { files: bakDel, bytes: sumOf(bakDel) },
  snapshots: { files: snapDel, bytes: sumOf(snapDel) },
  reports: { files: repDel, bytes: sumOf(repDel) },
  uploads: { files: listFiles(UPLOADS), bytes: uploadsSize },
}

console.log('可回收（按大小排序）：')
for (const key of Object.keys(cand)) {
  const c = cand[key]
  const how = key === 'bak' ? '旧副本，数据确认正常后可全清'
    : key === 'snapshots' ? '线索快照，每检材留最新 ' + SNAP_KEEP + ' 份'
      : key === 'reports' ? '按检材留最新 ' + REPORT_KEEP + ' 份'
        : '可全部清空（重新导入即重建）'
  console.log('  ' + key.padEnd(10, ' ') + fmt(c.bytes).padStart(10, ' ') + String(c.files.length).padStart(6, ' ') + ' 个文件   ' + how)
}
console.log('  ' + '合计'.padEnd(9, ' ') + fmt(Object.values(cand).reduce((a, c) => a + c.bytes, 0)).padStart(10, ' '))
console.log('')

// ── 执行清理 ─────────────────────────────────────────────────────────
if (CLEAN) {
  const known = Object.keys(cand)
  const ALL = ['snapshots', 'reports', 'uploads']
  const want = CLEAN === 'all' ? ALL : [CLEAN]
  const bad = want.filter(k => !known.includes(k))
  if (bad.length) {
    console.error('[ERROR] 未知类别：' + bad.join(', ') + '；可用：' + known.join(' / ') + ' / all')
    process.exit(2)
  }
  let freed = 0
  let removed = 0
  let failed = 0
  console.log('开始清理：' + want.join(' + '))
  for (const key of want) {
    for (const f of cand[key].files) {
      try {
        unlinkSync(f.path)
        freed += f.size
        removed++
      } catch (err) {
        failed++
        console.log('  跳过（' + (err.code || 'ERR') + '）：' + (f.rel || f.name))
      }
    }
  }
  console.log('  已删除 ' + removed + ' 个文件，释放 ' + fmt(freed) + (failed ? '；' + failed + ' 个因占用/权限跳过' : ''))
  console.log('  检材库本体未动。若有案件删过大量线索，库文件不会自动缩小，停服后跑 space-audit.cmd --vacuum 回收空洞。')
  console.log('')
}

// ── VACUUM ───────────────────────────────────────────────────────────
if (flag('--vacuum')) {
  let port = 0
  try {
    const m = /BCP_PORT\s*=\s*"?(\d+)/.exec(readFileSync(join(ROOT, 'config.cmd'), 'utf8'))
    if (m) port = Number(m[1])
  } catch { /* 没配置就跳过端口探测 */ }

  const alive = await new Promise(done => {
    if (!port) return done(false)
    const s = net.connect({ host: '127.0.0.1', port })
    const finish = ok => { s.destroy(); done(ok) }
    s.setTimeout(700)
    s.once('connect', () => finish(true))
    s.once('timeout', () => finish(false))
    s.once('error', () => finish(false))
  })
  if (alive) {
    console.error('[ERROR] 端口 ' + port + ' 仍在监听：服务没停。')
    console.error('        VACUUM 需要独占数据库，请先 stop.cmd 再执行本命令。')
    process.exit(3)
  }
  if (!existsSync(PY)) {
    console.error('[ERROR] 找不到 ' + PY + '：本包 runtime 不完整，无法执行 VACUUM。')
    process.exit(1)
  }

  const dbs = readdirSync(WS).filter(n => RE_TASK_DB.test(n) && n.endsWith('.db')).map(n => join(WS, n))
  if (!dbs.length) {
    console.log('没有检材库需要处理。')
  } else {
    console.log('VACUUM：' + dbs.length + ' 个检材库（服务已停）')
    const py = [
      'import sqlite3, sys, os',
      'p = sys.argv[1]',
      'before = os.path.getsize(p)',
      'c = sqlite3.connect(p)',
      'c.execute("VACUUM")',
      'c.close()',
      'print(before, os.path.getsize(p))',
    ].join('\n')
    let saved = 0
    for (const db of dbs) {
      const base = db.split(/[\\/]/).pop()
      const r = spawnSync(PY, ['-c', py, db], { encoding: 'utf8', timeout: 30 * 60 * 1000 })
      if (r.status !== 0) {
        const msg = (r.stderr || '').trim().split('\n').filter(Boolean).pop() || 'exit ' + r.status
        console.log('  跳过 ' + base + '（' + msg + '）')
        continue
      }
      const [before, after] = (r.stdout || '').trim().split(/\s+/).map(Number)
      if (!Number.isFinite(before) || !Number.isFinite(after)) continue
      const delta = before - after
      if (delta > 0) saved += delta
      console.log('  ' + base.padEnd(28, ' ') + fmt(before).padStart(10, ' ') + ' -> ' + fmt(after).padStart(10, ' ') + (delta > 0 ? '   释放 ' + fmt(delta) : '   无变化'))
    }
    console.log('  合计释放 ' + fmt(saved))
  }
  console.log('')
}

// ── 建议 ─────────────────────────────────────────────────────────────
if (CLEAN) {
  console.log('清理已执行。复跑一次 space-audit.cmd 可查看最新占用。')
  console.log('')
} else {
console.log('建议动作（按收益排序）：')
if (cand.uploads.bytes > 0) console.log('  · 上传缓存 ' + fmt(cand.uploads.bytes) + ' 可清：space-audit.cmd --clean uploads')
if (cand.snapshots.bytes > 0) if (cand.bak.bytes > 0) console.log('  · 检材库旧副本 ' + fmt(cand.bak.bytes) + ' 可清（确认案件数据正常后）：space-audit.cmd --clean bak')
if (cand.snapshots.bytes > 0) console.log('  · 线索快照 ' + fmt(cand.snapshots.bytes) + ' 可清：space-audit.cmd --clean snapshots')
if (cand.reports.bytes > 0) console.log('  · 过期报告 ' + fmt(cand.reports.bytes) + ' 可清：space-audit.cmd --clean reports')
console.log('  · 检材库碎片：停服后 space-audit.cmd --vacuum（删过线索/检材的库才有收益）')
console.log('  · 整份不需要的检材：走界面「删除检材」，db/上传缓存/报告/清单一起清')
console.log('  · 删了案件不会自动删检材库，请再跑 gc-orphan-tasks.cmd 确认没有孤儿库')
console.log('')
console.log('不要手工删：task_*.db（检材本体）、evidence\\（上传原件）、users.json（账号）')
}
