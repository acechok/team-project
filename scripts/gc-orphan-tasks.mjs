// gc-orphan-tasks.mjs — 磁盘体检：孤儿检材库 + 解析被打断的半成品检材
//
// 什么时候跑：
//   * 服务重启之后（尤其是异常退出 / 断电 / 强杀进程之后）
//   * 例行巡检（每周一次即可）
//
// 两种问题各自的表现：
//   1) 孤儿检材库：workspace 下的 task_<id>.db 既不在案件挂载里、也不在检材
//      清单里。解析被打断时引擎已经建好库文件，但登记没落盘，界面上看不到，
//      只能靠本脚本发现（一个包对应一个百 MB 级 db，会一直堆）。
//   2) 半成品检材：解析被中断，登记落了但数据只到中断那一刻（实测一个 15.7
//      万行的包只剩 5.2 万行），archive_name 退化成 task id、source_path 为空。
//      界面上和正常检材长得几乎一样，容易被当成完整证据去研判——必须人工处理。
//
// 用法（在部署根目录执行）：
//   gc-orphan-tasks.cmd                     # 只体检，不改任何东西（默认安全）
//   gc-orphan-tasks.cmd --delete            # 顺带删除列出来的孤儿库文件
//   gc-orphan-tasks.cmd --grade             # 顺带按保留份数删过期的 clues_grade 快照
//
// 或直接调用：
//   node scripts\gc-orphan-tasks.mjs [--delete] [--grade] [--user admin] [--pass ***] [--port 3082]
//
// 参数/环境变量（都有默认值，一般不用填）：
//   BCP_PORT / --port   服务端口（默认 3082，与 config.cmd 保持一致）
//   BCP_USER / --user   登录账号（默认 admin）
//   BCP_PASS / --pass   登录密码（首次部署的密码见 data\logs\server.log；改过则传这个）
//   BCP_GRADE_KEEP      每个检材保留几份 clues_grade 快照（默认 2）
//   BCP_LAUNCH_TOKEN / --token   入口 token（默认读 config.cmd 渲染出的同一个值；
//                                config.cmd 留空时每次启动随机，去 server.log 里找）
//   --base http://...   直接指定服务地址，覆盖上面的端口推导
//
// 安全：不带 --delete/--grade 时全程只读。删除只针对 workspace 里的 task_*.db
// （含 -wal / -shm 旁文件）与超期 clues_grade_*.db，不会碰 data 下其它任何内容。
//
// 三类问题：
//   1) 孤儿检材库：workspace 下的 task_<id>.db 既不在案件挂载里、也不在检材
//      清单里。解析被打断时引擎已经建好库文件，但登记没落盘，界面上看不到，
//      只能靠本脚本发现（一个包对应一个百 MB 级 db，会一直堆）。
//   2) 半成品检材：解析被中断，登记落了但数据只到中断那一刻（实测一个 15.7
//      万行的包只剩 5.2 万行），archive_name 退化成 task id、source_path 为空。
//      界面上和正常检材长得几乎一样，容易被当成完整证据去研判——必须人工处理。
//   3) clues_grade 运维快照：早期运维遗留的整库快照（clues_grade_<task>_<时间>.db），
//      现行代码已不再生成。单纯体检只统计不删；--grade 才按「每检材留最新 N 份」
//      清理，同名 .json 侧车（回滚要用的线索原文）永远不动。
import { readdirSync, statSync, unlinkSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')            // 部署根目录
const WS = process.env.BCP_WORKSPACE || join(ROOT, 'data', 'workspace')

const argv = process.argv.slice(2)
const argOf = (name, fallback) => {
  const i = argv.indexOf('--' + name)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback
}
const DO_DELETE = argv.includes('--delete')
const DO_GRADE = argv.includes('--grade')
const PORT = argOf('port', process.env.BCP_PORT || '3082')
const BASE = argOf('base', 'http://' + (process.env.BCP_HOST || '127.0.0.1') + ':' + PORT)
const USER = argOf('user', process.env.BCP_USER || 'admin')
const PASS = argOf('pass', process.env.BCP_PASS || 'Bcp#2026Admin')
const TOKEN = argOf('token', process.env.BCP_LAUNCH_TOKEN || 'HnllgChLE83niMUa96yi-x-cbycCMjKUxWRCq26qc58')

const jar = new Map()
const remember = (res) => {
  for (const line of res.headers.getSetCookie?.() ?? []) {
    const [p] = line.split(';')
    const i = p.indexOf('=')
    if (i > 0) jar.set(p.slice(0, i).trim(), p.slice(i + 1).trim())
  }
}
const cookie = () => [...jar].map(([k, v]) => k + '=' + v).join('; ')
const call = (path, init = {}) =>
  fetch(BASE + path, { ...init, headers: { ...(init.headers || {}), cookie: cookie() }, redirect: 'manual' })
    .then((r) => { remember(r); return r })

console.log('服务地址：' + BASE)
console.log('检材 workspace：' + WS)
if (!existsSync(WS)) {
  console.log('[ERROR] workspace 目录不存在，确认服务是否已启动过：' + WS)
  process.exit(1)
}

const fence = await call('/connect?token=' + TOKEN).catch(() => null)
if (!fence) {
  console.log('[ERROR] 连不上服务（' + BASE + '），请确认 start.cmd 已启动')
  process.exit(1)
}
// 入口 token 只做「首次授权放行」，不匹配时 /connect 返回 403，后续 login 必然 401。
// 单独判一次，免得把「token 不对」误报成「密码不对」。
if (fence.status === 403 || fence.status === 401) {
  console.log('[ERROR] 入口 token 不匹配（HTTP ' + fence.status + '）。')
  console.log('        config.cmd 里若设了 BCP_LAUNCH_TOKEN，用 --token 传入同一个值；')
  console.log('        若留空（每次启动随机），去 data\\logs\\server.log 里找 "?token=" 后面的串。')
  process.exit(1)
}
const login = await call('/bcp/api/auth/login', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ username: USER, password: PASS }),
})
if (login.status !== 200) {
  console.log('[ERROR] 登录失败（HTTP ' + login.status + '）：账号 ' + USER + '。')
  console.log('        首次部署的 admin 密码是自动生成的，见 data\\logs\\server.log 里')
  console.log('        "bootstrap admin created ... one-time password"。改过密码则用 --pass 传入。')
  process.exit(1)
}

const cases = await (await call('/bcp/api/cases')).json().catch(() => ({ cases: [] }))
const tasks = await (await call('/bcp/api/tasks')).json().catch(() => ({ tasks: [] }))

const known = new Set()
for (const c of cases.cases || []) for (const t of c.tasks || []) known.add(t.task_id)
for (const t of tasks.tasks || []) known.add(t.task_id ?? t)

// ── 1. 孤儿检材库 ────────────────────────────────────────────────────────
const files = readdirSync(WS).filter((f) => /^task_[0-9a-f]+\.db$/i.test(f))
const orphans = []
for (const f of files) {
  const id = f.slice('task_'.length, -'.db'.length)
  if (known.has(id)) continue
  const size = statSync(join(WS, f)).size
  orphans.push({ id, file: join(WS, f), mb: (size / 1024 / 1024).toFixed(1) })
}

console.log('')
console.log('登记中的检材 ' + known.size + ' 份，workspace 里的库文件 ' + files.length + ' 个')
if (orphans.length === 0) {
  console.log('没有孤儿检材库')
} else {
  const totalMb = orphans.reduce((sum, o) => sum + Number(o.mb), 0)
  console.log('孤儿检材库 ' + orphans.length + ' 个，合计 ' + totalMb.toFixed(1) + ' MB：')
  for (const o of orphans) console.log('  ' + o.id + '  ' + o.mb + ' MB  ' + o.file)
  if (DO_DELETE) {
    for (const o of orphans) {
      for (const suffix of ['', '-wal', '-shm']) {
        const p = o.file + suffix
        if (existsSync(p)) { unlinkSync(p); console.log('  已删除 ' + p) }
      }
    }
  } else {
    console.log('  （只读模式。确认无误后加 --delete 删除）')
  }
}

// ── 2. 解析中途被打断的半成品检材 ─────────────────────────────────────────
const half = (tasks.tasks || []).filter((t) => {
  const id = String(t.task_id ?? '')
  const name = String(t.archive_name ?? '')
  const source = String(t.source_path ?? '')
  return id.length > 0 && name === id && source.length === 0
})
console.log('')
if (half.length === 0) {
  console.log('没有疑似半成品检材')
} else {
  console.log('⚠ 疑似「解析中途被打断」的半成品检材 ' + half.length + ' 份：')
  for (const t of half) {
    console.log('  ' + t.task_id + '  rows=' + (t.total_rows ?? '?') + '  名字退化成 id、无源包路径')
  }
  console.log('  这些检材的数据不完整，不能作为研判依据；确认后请在界面上删除。')
  console.log('  根因是解析未完成时进程被终止（重启/断电）。下次重启前先看左列有无「解析中」。')
}

// ── 3. clues_grade 运维快照（10.28-10.29 窗口的一次性整库快照）─────────────
// 现行代码已不再生成这类文件；留着只是占空间（曾累积到 6.25 GB）。
// 默认只读统计；--grade 才按「每检材留最新 N 份」清理。
// 同名 .json 侧车是回滚要用的线索 extra 原文，永远不删，只提示归档。
const KEEP_PER_TASK = Number(process.env.BCP_GRADE_KEEP || 2)
const gradeRe = /^clues_grade_(.+)_(\d{8}-\d{6})\.db$/
const byTask = new Map()
for (const f of readdirSync(WS)) {
  const m = gradeRe.exec(f)
  if (!m) continue
  const size = statSync(join(WS, f)).size
  const entry = { file: f, stamp: m[2], mb: size / 1024 / 1024 }
  if (!byTask.has(m[1])) byTask.set(m[1], [])
  byTask.get(m[1]).push(entry)
}
let gradeKeepMb = 0
const gradeStale = []
for (const [tid, list] of byTask) {
  list.sort((a, b) => (a.stamp < b.stamp ? 1 : -1)) // 新→旧
  for (const e of list.slice(KEEP_PER_TASK)) gradeStale.push({ tid, ...e })
  gradeKeepMb += list.slice(0, KEEP_PER_TASK).reduce((s, e) => s + e.mb, 0)
}
console.log('')
if (byTask.size === 0) {
  console.log('没有 clues_grade 运维快照')
} else {
  console.log('clues_grade 运维快照：' + byTask.size + ' 个检材，保留策略=每检材最新 '
    + KEEP_PER_TASK + ' 份（保留 ' + gradeKeepMb.toFixed(0) + ' MB）')
  if (gradeStale.length === 0) {
    console.log('  没有超出保留份数的快照')
  } else {
    const staleMb = gradeStale.reduce((s, e) => s + e.mb, 0)
    console.log('  过期快照 ' + gradeStale.length + ' 个，合计 ' + staleMb.toFixed(0) + ' MB：')
    for (const e of gradeStale) console.log('    ' + e.file + '  ' + e.mb.toFixed(0) + ' MB')
    if (DO_GRADE) {
      for (const e of gradeStale) {
        for (const suffix of ['', '-wal', '-shm']) {
          const p = join(WS, e.file + suffix)
          if (existsSync(p)) { unlinkSync(p); console.log('已删除 ' + p) }
        }
      }
      console.log('  （同名 .json 侧车未动——回滚要用的线索 extra 原文，建议手动归档）')
    } else {
      console.log('  （只读模式。确认后加 --grade 删除过期快照）')
    }
  }
}
