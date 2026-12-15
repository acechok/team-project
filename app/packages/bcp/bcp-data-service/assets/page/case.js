/*
 * 案件工作台（`?view=case&case=<id>`）— 对齐「案件化改造效果图」视图 2。
 *
 * 三块：顶部面包屑（返回案件列表 / 案件名 / 编号）、左列（案件信息 + 检材）、
 * 右侧（选中检材的统计、基本信息、数据分类）。案件编号已经在顶栏显示，
 * 左列信息卡因此不再重复这一行。
 * 检材上传只在这里提供：
 * 原生目录选择 → 绝对路径 → `POST /bcp/api/prepare`（带 caseId）→ 解析完成
 * 自动归档到本案并出现在检材列表。
 *
 * 依赖 app.js 提供的 api / esc / toast / guard / markView，以及 cases.js
 * 发布的 window.CK（同一套格式化与图标）。
 */

'use strict'

;(function () {
  const CK = window.CK
  // 列表页脚本没跑起来时不做任何事，避免半个工作台。
  if (!CK) return

  const { ICON, fmtTime, fmtAgo, fmtCount, fmtSize, fmtDuration } = CK

  // 当前登录用户是否管理员：保存位置/原始路径等 Host 磁盘路径只给 admin 看。
  // boot 时探一次（照 rail.js loadUser 模式，绝对路径——页面在 /bcp/<user>/… 下）。
  let isAdmin = false
  async function probeAdmin() {
    try {
      const response = await fetch('/bcp/api/auth/me', { headers: { accept: 'application/json' } })
      if (!response.ok) return
      const payload = await response.json().catch(() => ({}))
      isAdmin = !!(payload && payload.user && payload.user.role === 'admin')
      // P3：跨页快照 key 绑定用户（换账号读不到别人的快照）；探到身份才落快照。
      if (payload && payload.user && payload.user.username) {
        window.BcpSnap = window.BcpSnap || { user: '', save() {}, load() { return null } }
        window.BcpSnap.user = payload.user.username
      }
    } catch {
      isAdmin = false
    }
  }

  const FAMILY_LABEL = {
    chat: '聊天消息',
    basic: '基础信息',
    ecommerce: '电商交易',
    browser: '浏览器',
    other: '其他记录',
  }

  const state = {
    caseId: '',
    summary: null,
    selected: '',
    modules: [],
    clues: 0,
    tab: 'info',
    /**
     * 进行中的导入：[{ id, name, startedAt }]。
     *
     * 不能只靠 submitUpload 里的本地变量：切换模块是整页导航，页面一离开
     * 就丢了那条 prepare 请求，「解析中」的检材会凭空消失，只能等它入库后
     * 重新进案件才看见。因此这份状态以宿主进程的 `imports` 登记为准，每次
     * 进页面都重建，并在有它在时轮询到解析结束。
     */
    pending: [],
    timer: 0,
    /** 1 秒一跳的计时器里，用它把「问服务端」降频到每 2 秒一次。 */
    timerTick: 0,
    /** 已经 toast 过的导入失败 id：轮询每两秒一轮，同一件失败只该响一次。 */
    reportedFailures: new Set(),
    /** 文件选择器：{ path, roots, entries, parent, picked } */
    picker: null,
    /** 本地文件上传进行中（true 时禁止关弹窗，防进度中断）。 */
    uploading: false,
    /**
     * 检材级媒体识别控制面（画面识别 / 视频分析 / 语音转写）。
     * 这三 originally 在数据浏览页的聊天顶栏，v5.6.3 迁到本页「检材信息」：
     * 它们按检材统计，与具体会话无关；放在聊天页里反而找不到，也挤占原文。
     * 状态按 task_id 缓存，跨页用 api() 独立取，不依赖 browse.js 的内存。
     */
    asr: null,
    desc: null,
    asrTaskId: '',
    descTaskId: '',
    asrAt: 0,
    mediaAt: 0,
    asrWasRunning: false,
    asrTimer: 0,
    descTimer: 0,
  }

  const qs = (selector, root) => (root || document).querySelector(selector)

  const svg = (body, size) => '<svg viewBox="0 0 24 24" width="' + (size || 16) + '" height="' + (size || 16)
    + '" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
    + body + '</svg>'

  const MORE = {
    back: svg('<path d="m14 6-6 6 6 6"/>'),
    pencil: svg('<path d="M4 20h4l10-10-4-4L4 16z"/><path d="m14 6 4 4"/>', 14),
    plus: svg('<path d="M12 5v14M5 12h14"/>', 15),
    spark: svg('<path d="M12 3.5 13.7 9l5.3 1.7L13.7 12.5 12 18l-1.7-5.5L5 10.7 10.3 9z"/>', 15),
    dots: svg('<circle cx="6" cy="12" r="1.3" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.3" fill="currentColor" stroke="none"/><circle cx="18" cy="12" r="1.3" fill="currentColor" stroke="none"/>', 16),
    up: svg('<path d="M12 19V5M6 11l6-6 6 6"/>'),
    folder: svg('<path d="M3 7.5A2 2 0 0 1 5 5.5h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>', 16),
    zip: svg('<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/><path d="M10 8h2M10 11h2M10 14h2"/>', 16),
  }

  /* ── 数据 ─────────────────────────────────────────────────────────────── */

  const pad = (n) => String(n).padStart(2, '0')

  /** 毫秒 → `00:28`，用于进行中的解析计时。 */
  function fmtClock(ms) {
    const total = Math.max(0, Math.floor(ms / 1000))
    const minutes = Math.floor(total / 60)
    return pad(minutes) + ':' + pad(total % 60)
  }

  function selectedTask() {
    if (!state.summary) return undefined
    return state.summary.tasks.find((task) => task.task_id === state.selected)
      || state.summary.tasks[0]
  }

  /** 记住当前看的检材与页签：切到别的模块再回来，仍落在同一份检材的同一栏。 */
  function rememberView() {
    if (!state.caseId) return
    try {
      sessionStorage.setItem('bcp:caseTab:' + state.caseId, state.tab)
      if (state.selected) sessionStorage.setItem('bcp:caseTab:' + state.caseId + ':task', state.selected)
    } catch {
      // 隐私模式：回来时回到第一份检材。
    }
  }

  function chatRows() {
    let total = 0
    for (const item of state.modules) {
      if (item.family === 'chat') total += Number(item.record_count) || 0
    }
    return total
  }

  /**
   * 拉案件列表并落位本案件。`prefetched` 传入时不再发请求（P3 快照直出路径
   * 复用同一条落位逻辑）；无论数据从哪来，成功后都把整个 cases payload 写进
   * 跨页快照——下一次进本页 8s 内可先画快照再后台 revalidate。
   */
  async function loadCase(caseId, prefetched) {
    const payload = prefetched || await api('cases')
    const found = (payload.cases || []).find((item) => item.case.case_id === caseId)
    if (!found) {
      // 快照里的数据可能过时（案件刚被删）：只有真实请求才算「不存在」，
      // 快照路径找不到时静默返回 false，让调用方走网络复核。
      if (prefetched) return false
      toast('案件不存在或已被删除')
      try {
        sessionStorage.removeItem('bcp:lastCase')
      } catch {
        // Private mode: nothing to clear.
      }
      if (!postToHost({ type: 'bcp:open-cases' })) {
        // 阶段二路径化：fallback URL 从 query 形态改为路径形态（§2.1）。
        location.replace('/bcp/cases')
      }
      return false
    }
    try {
      window.BcpSnap && window.BcpSnap.save('case:' + caseId, payload)
    } catch {
      // 快照是锦上添花，存不下不影响主流程。
    }
    state.summary = found
    state.caseId = caseId
    const wanted = new URLSearchParams(location.search).get('task') || ''
    const exists = found.tasks.some((task) => task.task_id === wanted)
    // 切模块回来时 URL 上可能没带检材：先用上次在这台电脑上看的那份。
    let remembered = ''
    try {
      remembered = sessionStorage.getItem('bcp:caseTab:' + caseId + ':task') || ''
    } catch {
      remembered = ''
    }
    const rememberedExists = found.tasks.some((task) => task.task_id === remembered)
    state.selected = exists ? wanted
      : (rememberedExists ? remembered : (found.tasks[0] ? found.tasks[0].task_id : ''))
    try {
      const tab = sessionStorage.getItem('bcp:caseTab:' + caseId) || ''
      if (tab === 'info' || tab === 'cats') state.tab = tab
    } catch {
      // Private mode: the info tab is the default.
    }
    return true
  }

  async function loadTaskDetail() {
    const task = selectedTask()
    state.modules = []
    state.clues = 0
    if (!task) return
    const [modules, clues] = await Promise.all([
      api('modules', { task: task.task_id }).catch(() => ({ modules: [] })),
      api('clues', { task: task.task_id, limit: 1 }).catch(() => ({ total: 0 })),
    ])
    state.modules = modules.modules || []
    state.clues = Number(clues.total) || 0
  }

  /* ── 外壳 ─────────────────────────────────────────────────────────────── */

  function renderShell() {
    qs('#app').innerHTML =
      '<div class="case-app cw-app">'
      + '<div class="cw-bar">'
      + '<button class="cw-back" type="button" data-act="back" title="返回案件列表" aria-label="返回案件列表">' + MORE.back + '</button>'
      + '<button class="cw-crumb" type="button" data-act="back">案件列表</button>'
      + '<h1 class="cw-title" id="cwTitle">—</h1>'
      + '<span class="cw-no mono" id="cwNo"></span>'
      + '<div class="cw-tools">'
      + '<button class="ck-btn" type="button" data-act="add">' + MORE.plus + '添加检材</button>'
      + '<button class="ck-btn ck-btn-primary" type="button" data-act="ai">' + MORE.spark + 'AI 分析</button>'
      + '</div>'
      + '</div>'
      + '<div class="cw-body">'
      + '<aside class="cw-side" id="cwSide"></aside>'
      + '<main class="cw-main" id="cwMain"></main>'
      + '</div>'
      + '</div>'
  }

  function renderCrumb() {
    const record = state.summary.case
    qs('#cwTitle').textContent = record.name
    qs('#cwNo').textContent = record.case_no || ''
    document.title = record.name + ' · 案件信息'
  }

  /* ── 左列 ─────────────────────────────────────────────────────────────── */

  function renderSide() {
    const record = state.summary.case
    const tasks = state.summary.tasks
    // 编号已经在顶栏标题旁显示，这里不再重复一行。
    // 「保存目录」是 Host 磁盘路径：非 admin 不渲染（服务端也已置空，双保险）。
    const meta = [
      ['案件类型', esc(record.case_type || '未分类')],
      ['调查人员', esc(record.investigator || '未指定')],
      ['创建时间', fmtTime(record.created_at)],
    ]
    if (isAdmin && record.save_path) {
      meta.push(['保存目录', '<span class="mono ell" title="' + esc(record.save_path) + '">' + esc(record.save_path || '—') + '</span>'])
    }
    const items = tasks.map((task) => {
      const active = task.task_id === state.selected ? ' active' : ''
      const meta2 = [
        fmtCount(task.total_rows) + '条',
        fmtSize(task.size_bytes),
        task.parsed_at ? fmtTime(task.parsed_at).slice(5) : '',
      ].filter((part) => part.length > 0 && part !== '—').join(' · ')
      return '<button class="cw-evi' + active + '" type="button" data-task="' + esc(task.task_id) + '">'
        + '<span class="cw-evi-badge">BCP</span>'
        + '<span class="cw-evi-body">'
        + '<span class="cw-evi-nm" title="' + esc(task.archive_name) + '">' + esc(task.archive_name) + '</span>'
        + '<span class="cw-evi-mt">' + esc(meta2) + '</span>'
        + '</span>'
        + '</button>'
    })

    // 解析中的检材排在已归档的前面：它是刚刚发生的事，用户正在等它。
    // D1 排队语义：queued=true 的包还没进引擎（前一个还在解析），显示
    // 「排队中·前面还有 N 个」而不是假的解析进度。
    for (const job of state.pending) {
      const elapsed = Date.now() - job.startedAt
      const queued = job.queued === true
      const badge = queued ? '排队中' : '解析中'
      const stage = queued
        ? '前面还有 ' + Number(job.ahead || 0) + ' 个 · ' + parseStageText(elapsed)
        : parseStageText(elapsed)
      items.unshift('<div class="cw-evi pending">'
        + '<span class="cw-evi-badge amber">' + badge + '</span>'
        + '<span class="cw-evi-body">'
        + '<span class="cw-evi-nm" title="' + esc(job.name) + '">' + esc(job.name) + '</span>'
        + '<span class="cw-evi-mt" data-pending="' + esc(job.id) + '">'
        + badge + ' ' + fmtClock(elapsed) + ' · ' + stage + '</span>'
        + '<span class="cw-evi-bar"><i></i></span>'
        + '</span>'
        + '</div>')
    }

    if (items.length === 0) {
      items.push('<div class="cw-evi-empty">还没有检材，点上方「上传 BCP 包」导入第一份数据包。</div>')
    }

    qs('#cwSide').innerHTML =
      '<section class="cw-card cw-card-meta">'
      + '<div class="cw-card-head"><h3>案件信息</h3>'
      + '<button class="cw-ico" type="button" data-act="edit" title="编辑案件">' + MORE.pencil + '</button></div>'
      + '<div class="cw-meta">' + meta.map((row) => (
        '<div class="r"><span class="k">' + row[0] + '</span><span class="v">' + row[1] + '</span></div>'
      )).join('') + '</div>'
      + '</section>'
      + '<section class="cw-card cw-card-evi">'
      + '<div class="cw-card-head"><h3>检材<em>' + (tasks.length + state.pending.length) + '</em></h3>'
      + '<button class="cw-link" type="button" data-act="add">' + MORE.plus + '上传 BCP 包</button></div>'
      + '<div class="cw-evi-list">' + items.join('') + '</div>'
      + '</section>'
  }

  /* ── 右侧：选中检材 ───────────────────────────────────────────────────── */

  function statCards(task) {
    const stats = [
      ['记录总数', Number(task.total_rows).toLocaleString('zh-CN')],
      ['聊天消息', chatRows() > 0 ? chatRows().toLocaleString('zh-CN') : '—'],
      ['模块', String(task.module_count)],
      ['检材文件', String(task.file_count)],
      ['线索', String(state.clues)],
      ['解析耗时', fmtDuration(task.duration_ms)],
    ]
    return stats.map((row) => (
      '<div class="cw-stat"><span>' + row[0] + '</span><b>' + esc(row[1]) + '</b></div>'
    )).join('')
  }

  function families() {
    const map = new Map()
    let total = 0
    for (const item of state.modules) {
      const rows = Number(item.record_count) || 0
      total += rows
      map.set(item.family, (map.get(item.family) || 0) + rows)
    }
    return { rows: [...map.entries()].sort((a, b) => b[1] - a[1]), total }
  }

  function barRows(rows, total) {
    const peak = rows.reduce((max, row) => Math.max(max, row[1]), 0) || 1
    return rows.map((row) => (
      '<div class="cw-hr"><span class="lb" title="' + esc(row[0]) + '">' + esc(row[0]) + '</span>'
      + '<span class="track"><i style="width:' + Math.max(2, Math.round(row[1] / peak * 100)) + '%"></i></span>'
      + '<b>' + Number(row[1]).toLocaleString('zh-CN') + '</b></div>'
    )).join('')
  }

  function heatBlock() {
    const fam = families()
    const famRows = fam.rows.map((row) => [FAMILY_LABEL[row[0]] || row[0], row[1]])
    const top = [...state.modules]
      .sort((a, b) => Number(b.record_count) - Number(a.record_count))
      .slice(0, 6)
      .map((item) => [item.label, Number(item.record_count) || 0])
    if (top.length === 0) return ''
    return '<div class="cw-heat">'
      + '<div class="cw-heat-col"><h4>数据分类</h4>' + barRows(famRows, fam.total) + '</div>'
      + '<div class="cw-heat-col"><h4>模块热力</h4>' + barRows(top, fam.total) + '</div>'
      + '</div>'
  }

  /** 平台文案：引擎识别结果（iOS/Android/HarmonyOS…），未知退回 Android（GAB 备份历史数据）。 */
  function platformLabel(platform) {
    const value = String(platform || '').trim()
    return value.length > 0 ? value : 'Android'
  }

  /** 平台徽标：检材详情头部用。 */
  function platformBadge(platform) {
    return '<span class="cw-tag">' + esc(platformLabel(platform)) + '</span>'
  }

  function infoRows(task) {
    const record = state.summary.case
    const size = Number(task.size_bytes) > 0 ? fmtSize(task.size_bytes) : '—'
    // 「原始路径」是上传包在服务器磁盘上的位置：非 admin 不渲染整行。
    const rows = [
      ['检材编号', '<span class="mono">task_' + esc(task.task_id) + '</span>'],
      ['检材名称', esc(task.archive_name)],
      ['检材持有人', esc(task.holder || '包内未登记')],
    ]
    if (isAdmin) {
      rows.push(['原始路径', '<span class="mono ell" title="' + esc(task.source_path || '') + '">'
        + esc(task.source_path || '未记录（由其他进程导入）') + '</span>'])
    }
    rows.push(
      ['检材大小', size],
      ['检材平台', esc(platformLabel(task.platform)) + '<span class="cw-tag sm">GAB 备份包</span>'],
      ['解析时间', (task.parsed_at ? fmtTime(task.parsed_at) : '—')
        + (task.duration_ms > 0 ? '（耗时 ' + fmtDuration(task.duration_ms) + '）' : '')],
      ['归档案件', esc(record.name) + '<span class="cw-tag green sm">已归档</span>'],
      ['记录规模', fmtCount(task.total_rows) + ' 条 · ' + (Number(task.module_count) || 0) + ' 个模块'
        + (Number(task.file_count) > 0 ? ' · ' + task.file_count + ' 个文件' : '')],
    )
    return rows.map((row) => (
      '<div class="cw-row"><span class="k">' + row[0] + '</span><span class="v">' + row[1] + '</span></div>'
    )).join('')
  }

  /* ── 检材信息页的媒体识别控制条 ─────────────────────────────────────────
   * 图片画面识别 / 视频深度分析 / 语音转写三条控制带。原来放在数据浏览页
   * 聊天窗口顶栏，但它们都是「按检材统计」的作业，与正在读哪一会话无关：
   * 放到检材信息页既更容易找到，也不再挤占聊天原文的位置。
   * 气泡上的单条「识别画面 / 分析内容」按钮仍在数据浏览页，不受影响。
   */

  /** 媒体控制条只画当前选中检材的状态；换检材后先给占位，避免闪旧数据。 */
  function mediaBarsHtml(task) {
    const taskId = task ? String(task.task_id || '') : ''
    if (taskId.length === 0) return ''
    if (state.asrTaskId !== taskId || state.descTaskId !== taskId) {
      return '<div class="db-asr"><span class="lb">媒体识别</span>'
        + '<em>正在读取识别状态…</em></div>'
    }
    return asrBarHtml() + descBarHtml('image', '画面识别')
      + descBarHtml('video', '视频分析')
  }

  function paintMediaBars() {
    const slot = qs('#cwMediaSlot')
    if (slot) slot.innerHTML = mediaBarsHtml(selectedTask())
  }

  /** 语音转写条：三种形态——不可用 / 待转写 / 进行中；全部转完收成一行。 */
  function asrBarHtml() {
    const asr = state.asr
    if (!asr) return ''
    const total = Number(asr.voice_total) || 0
    if (!asr.available) {
      return '<div class="db-asr off"><span class="lb">语音转写</span><em>不可用 · '
        + esc(String(asr.reason || '缺少识别组件')) + '</em></div>'
    }
    if (total === 0) return ''
    const done = Math.min(total, Number(asr.voice_done) || 0)
    const running = Boolean(asr.running)
    const pct = Math.min(100, Math.round(done / total * 100))
    if (!running && done >= total) {
      return '<div class="db-asr done"><span class="lb">语音转写</span>'
        + '<em>已全部转写 ' + fmtCount(done) + '/' + fmtCount(total)
        + ' · 有文字 ' + fmtCount(Number(asr.voice_with_text) || 0) + '</em></div>'
    }
    const shown = running
      ? Math.max(2, Math.min(100, Number(asr.percent) || pct))
      : pct
    const label = running
      ? fmtCount(Number(asr.done) || 0) + '/' + fmtCount(Number(asr.total) || total) + ' · 进行中'
      : fmtCount(done) + '/' + fmtCount(total) + ' 已转写'
    return '<div class="db-asr' + (running ? ' run' : '') + '">'
      + '<span class="lb">语音转写</span>'
      + '<span class="track"><i style="width:' + shown + '%"></i></span>'
      + '<em>' + esc(label) + '</em>'
      + (running
        ? '<button class="db-asr-btn" type="button" data-act="media-ctl"'
          + ' data-kind="asr" data-action="cancel">停止</button>'
        : '<button class="db-asr-btn go" type="button" data-act="media-ctl"'
          + ' data-kind="asr" data-action="start">开始转写</button>')
      + '</div>'
  }

  /**
   * 一条批量识别控制带。start / pause / resume / cancel 的语义与引擎侧一致：
   * 暂停是原地停，继续不重跑已完成的部分；同一检材同时只允许一条批次在跑。
   */
  function descBarHtml(kind, label) {
    const desc = state.desc
    if (!desc) return ''
    const done = Math.min(Number(desc[kind === 'image' ? 'image_total' : 'video_total']) || 0,
      Number(desc[kind === 'image' ? 'image_done' : 'video_done']) || 0)
    const total = Number(desc[kind === 'image' ? 'image_total' : 'video_total']) || 0
    if (total <= 0) return ''
    const available = desc.available !== false
    const reason = String(desc.reason || '')
    const job = desc.job || {}
    const sameKind = String(job.kind || '') === kind
    const running = sameKind && Boolean(job.running)
    const paused = running && Boolean(job.paused)
    const otherBusy = Boolean(job.running) && !sameKind
    const errors = Number(desc[kind === 'image' ? 'image_error' : 'video_error']) || 0
    const count = fmtCount(done) + '/' + fmtCount(total)
    // 图片批量必须有视觉模型；没有模型时给出「去哪儿配」的提示，不给一个
    // 点了只会弹错误的死按钮。视频仍可跑音轨，只是明确标注「仅音轨」。
    if (!available && kind === 'image') {
      return '<div class="db-asr off"><span class="lb">' + esc(label) + '</span>'
        + '<em>' + esc(reason || '未配置视觉模型')
        + ' · 在「模型管理」新增视觉识别模型后可用</em></div>'
    }
    const pct = Math.min(100, Math.round(done / total * 100))
    if (!running && done >= total) {
      return '<div class="db-asr done"><span class="lb">' + esc(label) + '</span>'
        + '<em>' + esc(label) + '已全部完成 ' + esc(count)
        + (errors > 0 ? ' · 失败 ' + fmtCount(errors) : '') + '</em></div>'
    }
    let text = '开始' + label
    let act = 'start'
    if (paused) {
      text = '继续'
      act = 'resume'
    } else if (running) {
      text = '暂停'
      act = 'pause'
    }
    const detail = String(job.detail || '').slice(0, 40)
    let note = paused ? '已暂停' : (running && detail.length > 0 ? detail : '')
    if (note.length === 0 && !available && kind === 'video') note = '仅音轨'
    // 停止按钮：running 时永远在（暂停中也可见）。控制条从数据浏览页迁到
    // 检材信息页时这份重写漏掉了它——browse.js 的同款控制带 12-14 已修
    // （「停止」这个用户动作必须在界面上存在），这里对齐。
    const stopBtn = running
      ? '<button class="db-asr-btn" type="button" data-act="media-ctl"'
        + ' data-kind="' + kind + '" data-action="cancel"'
        + ' title="停止本批（已完成的保留，可再点开始从断点续跑）">停止</button>'
      : ''
    return '<div class="db-asr' + (kind === 'video' ? ' vid' : '')
      + (running && !paused ? ' run' : '') + (paused ? ' paused' : '') + '">'
      + '<span class="lb">' + esc(label) + '</span>'
      + '<span class="track"><i style="width:'
      + (running && !paused ? Math.max(2, pct) : pct) + '%"></i></span>'
      + '<em>' + esc(count + (note.length > 0 ? ' · ' + note : '')) + '</em>'
      + '<button class="db-asr-btn' + (otherBusy ? '' : ' go') + '" type="button"'
      + ' data-act="media-ctl" data-kind="' + kind + '" data-action="' + act + '"'
      + (otherBusy ? ' disabled' : '') + '>'
      + esc(otherBusy ? '稍后' : text) + '</button>'
      + stopBtn
      + '</div>'
  }

  /**
   * 拉一次检材级状态。转写和描述独立取（其中一个失败不影响另一条带）。
   * 跑起来时 2 秒一跳，暂停/结束即停——避免每 2 秒重绘一次没变化的条。
   */
  async function refreshMediaState(taskId, force) {
    if (!taskId) {
      state.asr = null
      state.desc = null
      state.asrTaskId = ''
      state.descTaskId = ''
      state.asrWasRunning = false
      paintMediaBars()
      return
    }
    const job = (state.desc && state.desc.job) || {}
    const shouldFetch = Boolean(force) || state.asrTaskId !== taskId || state.descTaskId !== taskId
      || state.asrWasRunning || Boolean(job.running) || Date.now() - (state.mediaAt || 0) > 30000
    if (!shouldFetch) {
      paintMediaBars()
      return
    }
    const [asr, desc] = await Promise.all([
      api('transcribe', { task: taskId }, { fresh: true }).catch(() => null),
      api('describe', { task: taskId }, { fresh: true }).catch(() => null),
    ])
    const wasRunning = state.asrWasRunning
    state.asr = asr
    state.desc = desc
    state.asrTaskId = taskId
    state.descTaskId = taskId
    state.asrAt = Date.now()
    state.mediaAt = Date.now()
    state.asrWasRunning = Boolean(asr && asr.running)
    paintMediaBars()
    scheduleMediaPoll()
    if (wasRunning && !state.asrWasRunning && asr && Number(asr.voice_with_text) > 0) {
      toast('语音转写完成：' + fmtCount(Number(asr.voice_with_text)) + ' 条有文字')
    }
  }

  function scheduleMediaPoll() {
    if (state.asrTimer) {
      window.clearTimeout(state.asrTimer)
      state.asrTimer = 0
    }
    if (state.descTimer) {
      window.clearTimeout(state.descTimer)
      state.descTimer = 0
    }
    const job = (state.desc && state.desc.job) || {}
    const running = state.asrWasRunning || Boolean(job.running)
    if (!running) return
    state.asrTimer = window.setTimeout(() => {
      state.asrTimer = 0
      // 轮询窗口内用户可能换了检材：以「此刻选中的」为准，别把旧任务的
      // 状态写进新检材的条里（换检材后状态不匹配会显示读取占位）。
      const current = String((selectedTask() || {}).task_id || '')
      void refreshMediaState(current, true).catch(() => {})
    }, 2000)
    // descTimer 仅作生命周期占位：两个作业共用同一轮轮询，不必发两次请求。
    state.descTimer = state.asrTimer
  }

  /** start / pause / resume / cancel；写操作后强制拉一次真实进度。 */
  async function mediaCtl(action, kind) {
    const task = selectedTask()
    const taskId = task ? String(task.task_id || '') : ''
    if (taskId.length === 0) return
    try {
      if (kind === 'asr') {
        const out = await api('transcribe', {}, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ task: taskId, action: action === 'cancel' ? 'cancel' : 'start' }),
        })
        if (action === 'start') {
          if (out && out.started === false && out.reason) toast(String(out.reason))
          else if (out && out.running) toast('已开始转写，进度会显示在上方')
        }
      } else {
        const out = await api('describe', {}, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ task: taskId, action, kinds: kind }),
        })
        if (action === 'start') {
          if (out && out.started === false) {
            toast(String((out && out.reason) || '识别任务没有启动（可能已经在跑）'))
          } else {
            toast(kind === 'video' ? '已开始分析视频，可随时暂停或停止' : '已开始画面识别，可随时暂停或停止')
          }
        } else if (action === 'cancel') {
          // 受理即翻 running（bridge 侧），worker 单条收尾最长几十秒。
          // 明确告诉用户现状，别让他以为「点了没反应」。
          toast('已停止：正在跑的那条会收尾，已完成的保留；可随时再点开始续跑')
        }
      }
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error))
    }
    await refreshMediaState(taskId, true)
  }

  function catsBody() {
    if (state.modules.length === 0) {
      return '<div class="cw-empty">该检材没有可展示的模块统计。</div>'
    }
    const total = state.modules.reduce((sum, item) => sum + (Number(item.record_count) || 0), 0) || 1
    const rows = [...state.modules]
      .sort((a, b) => Number(b.record_count) - Number(a.record_count))
      .map((item) => {
        const rows2 = Number(item.record_count) || 0
        const share = (rows2 / total * 100).toFixed(1)
        return '<div class="cw-cat"><span class="nm" title="' + esc(item.label) + '">' + esc(item.label) + '</span>'
          + '<span class="track"><i style="width:' + Math.max(1, Math.round(rows2 / total * 100)) + '%"></i></span>'
          + '<b>' + rows2.toLocaleString('zh-CN') + '</b><em>' + share + '%</em></div>'
      })
    return '<div class="cw-cats">' + rows.join('') + '</div>'
  }

  function renderMain() {
    const host = qs('#cwMain')
    const task = selectedTask()
    if (!task) {
      host.innerHTML = '<div class="cw-blank">'
        + '<div class="ico">' + MORE.folder + '</div>'
        + '<b>这个案件还没有检材</b>'
        + '<span>上传 BCP 数据包并解析完成后，统计数据、数据分类和 AI 分析都会出现在这里。</span>'
        + '<button class="ck-btn ck-btn-primary" type="button" data-act="add">' + MORE.plus + '上传 BCP 包</button>'
        + '</div>'
      return
    }

    const tabs = [
      ['info', '基本信息'],
      ['cats', '文件分类'],
    ].map((tab) => (
      '<button type="button" class="cw-tab' + (state.tab === tab[0] ? ' on' : '') + '" data-tab="' + tab[0] + '">'
      + tab[1] + '</button>'
    )).join('')

    let body = ''
    if (state.tab === 'info') body = '<div class="cw-rows">' + infoRows(task) + '</div>'
    else body = catsBody()

    host.innerHTML =
      '<div class="cw-panel">'
      + '<div class="cw-evi-head">'
      + '<h2 title="' + esc(task.archive_name) + '">' + esc(task.archive_name) + '</h2>'
      + platformBadge(task.platform)
      + '<span class="cw-tag green">已就绪</span>'
      + '<div class="cw-spacer"></div>'
      + '<button class="ck-btn" type="button" data-act="analyze">进入分析</button>'
      + '<button class="ck-btn ck-btn-icon" type="button" data-act="more" title="更多操作" aria-label="更多操作">' + MORE.dots + '</button>'
      + '<div class="cw-menu" id="cwMenu">'
      // 「复制检材路径」暴露服务器磁盘位置：只给 admin。
      + (isAdmin ? '<button type="button" data-act="copy">复制检材路径</button>' : '')
      + '<button type="button" data-act="analyze">在数据浏览中打开</button>'
      + '<div class="cw-menu-sep"></div>'
      + '<button type="button" class="danger" data-act="task-delete">删除此检材…</button>'
      + '</div>'
      + '</div>'
      + '<div class="cw-stats">' + statCards(task) + '</div>'
      + '<div class="cw-tabs">' + tabs + '</div>'
      + '<div class="cw-tabbody">' + body + '</div>'
      + '<section class="cw-media">'
      + '<div class="cw-media-head"><h4>媒体识别</h4>'
      + '<span>图片画面 / 视频内容 / 语音转写，按本检材统计</span></div>'
      + '<div id="cwMediaSlot">' + mediaBarsHtml(task) + '</div>'
      + '</section>'
      + heatBlock()
      + '<div class="tip-strip">' + ICON.info
      + '「进入分析」打开完整数据浏览界面（模块树 / 记录表 / 聊天），在 AI 分析中可直接引用本案检材提问。</div>'
      + '</div>'
  }

  async function renderAll() {
    renderCrumb()
    renderSide()
    await loadTaskDetail()
    renderSide()
    renderMain()
    // 媒体识别状态不阻塞首绘：先画检材信息，再异步补三条控制带。
    const task = selectedTask()
    void refreshMediaState(task ? String(task.task_id || '') : '', false).catch(() => {})
  }

  /* ── 上传 ─────────────────────────────────────────────────────────────── */

  function openPicker() {
    qs('#pickModal').classList.add('show')
    qs('#pkPicked').innerHTML = '<span class="muted">未选择文件</span>'
    qs('#pkSubmit').disabled = true
    qs('#pkUploadBar').classList.add('hidden')
    // 默认落在「本地文件」标签：多数用户传的是自己电脑上的包，服务器目录
    // 是给「包已拷贝到服务器磁盘」的场景准备的次选。
    switchPickerTab('local')
  }

  /**
   * 弹窗双标签切换。local = 本机磁盘（拖拽/系统文件框，浏览器通道）；
   * server = 服务器磁盘目录浏览（包已拷到服务器时用）。首次切到 server
   * 才发 fs 请求，本地标签零请求。
   */
  function switchPickerTab(tab) {
    const local = tab !== 'server'
    qs('#pkTabLocal').classList.toggle('on', local)
    qs('#pkTabServer').classList.toggle('on', !local)
    qs('#pkLocalPane').classList.toggle('hidden', !local)
    qs('#pkServerPane').classList.toggle('hidden', local)
    // 右侧提示随标签切换，交代每个标签各自浏览的是哪块磁盘。
    qs('#pkTabNote').textContent = local
      ? '浏览你正在使用的这台电脑上的文件'
      : '浏览服务器所在电脑的磁盘（包已拷贝到服务器时用）'
    if (!local && !state.picker) {
      const remembered = (() => {
        try {
          return localStorage.getItem('bcp:lastDir') || ''
        } catch {
          return ''
        }
      })()
      loadDir(remembered)
    }
  }

  function closePicker() {
    if (state.uploading) return // 上传中不允许关弹窗（关了进度就断）
    qs('#pickModal').classList.remove('show')
  }

  /* ── 本地文件上传：multipart → 服务端证据目录 → prepare ───────────────── */

  /**
   * 用 XHR 而非 fetch：上传进度（upload.onprogress）只有 XHR 有。
   * 完成后服务端已经替我们调了 prepare（?caseId= 带过去），返回的 task
   * 直接走 submitUpload 的归档渲染路径。
   */
  function uploadLocalFile(file) {
    if (!file) return
    if (!/\.(zip|bcp|tar)$/i.test(file.name)) {
      toast('只支持 .zip / .bcp / .tar 检材包')
      return
    }
    state.uploading = true
    const bar = qs('#pkUploadBar')
    const fill = qs('#pkUploadFill')
    const text = qs('#pkUploadText')
    bar.classList.remove('hidden')
    fill.style.width = '0%'
    // 进度文字：旋转圈 span + 状态文字 span，progress 事件只更新文字节点。
    text.innerHTML = '<span class="pk-upbar-spin"></span><span class="pk-up-label">上传中 0% · ' + esc(file.name) + '</span>'
    const label = text.querySelector('.pk-up-label')
    // 速度/剩余时间：近两次 progress 采样滑动平均，数字不抖。
    let lastLoaded = 0
    let lastAt = Date.now()
    let speed = 0

    const xhr = new XMLHttpRequest()
    const form = new FormData()
    form.append('file', file, file.name)
    xhr.open('POST', '/bcp/api/upload?caseId=' + encodeURIComponent(state.caseId))
    xhr.responseType = 'json'
    xhr.upload.addEventListener('progress', (event) => {
      if (!event.lengthComputable) return
      const pct = Math.min(99, Math.round(event.loaded / event.total * 100))
      fill.style.width = pct + '%'
      const now = Date.now()
      const dt = (now - lastAt) / 1000
      if (dt > 0.35) {
        const inst = (event.loaded - lastLoaded) / dt
        speed = speed === 0 ? inst : speed * 0.6 + inst * 0.4
        lastLoaded = event.loaded
        lastAt = now
      }
      const remain = speed > 0 && pct > 2 ? ' · 剩余 ' + fmtClock((event.total - event.loaded) / speed) : ''
      label.textContent = '上传中 ' + pct + '% · ' + fmtSize(event.loaded) + ' / ' + fmtSize(event.total)
        + (speed > 0 ? ' · ' + fmtSize(speed) + '/s' : '') + remain
    })
    xhr.addEventListener('load', async () => {
      state.uploading = false
      bar.classList.add('hidden')
      closePicker()
      if (xhr.status >= 200 && xhr.status < 300) {
        // 服务端只回执「已落盘、已排队解析」（202）：真正入库还要几十秒到
        // 几分钟，不在请求里干等——和「服务器目录」导入完全同一条流水线，
        // 这段等待交给左列的「解析中」占位，服务端 imports 登记表是唯一
        // 事实来源，解析完轮询自己把新检材刷出来。
        const result = xhr.response || {}
        apiBust()
        // 合并而不是整组覆盖：连着传几个包时，覆盖会把前几个还在解析的
        // 占位从列表里抹掉（要等下一跳轮询才补回来，中间看着像丢了）。
        const job = {
          id: result.importId ? String(result.importId) : 'local',
          name: result.name ? String(result.name) : file.name,
          startedAt: Number(result.startedAt) || Date.now(),
          // 登记时刻：轮询用它区分「这一帧服务端确实没有」与「请求发出后
          // 才登记的占位」——后者不能被当成已完成结算掉。
          addedAt: Date.now(),
        }
        state.pending = [job].concat(state.pending.filter((item) => item.id !== job.id))
        renderSide()
        ensurePendingTimer()
        toast('已上传，正在解析：' + (result.name || file.name), 'ok')
      } else {
        const payload = xhr.response || {}
        const message = payload.error && payload.error.message ? payload.error.message : '上传失败（HTTP ' + xhr.status + '）'
        toast(message, 'err')
        renderSide()
        ensurePendingTimer()
      }
    })
    xhr.addEventListener('error', () => {
      state.uploading = false
      bar.classList.add('hidden')
      toast('上传失败：网络中断', 'err')
    })
    xhr.addEventListener('abort', () => {
      state.uploading = false
      bar.classList.add('hidden')
    })
    xhr.send(form)
  }

  async function loadDir(path) {
    qs('#pkList').innerHTML = '<div class="pk-hint">读取目录…</div>'
    let payload
    try {
      payload = await api('fs', { path: path || '' })
    } catch (error) {
      qs('#pkList').innerHTML = '<div class="pk-hint">' + esc(error instanceof Error ? error.message : String(error)) + '</div>'
      return
    }
    state.picker = payload
    try {
      localStorage.setItem('bcp:lastDir', payload.path)
    } catch {
      // Private mode: the picker simply starts at home next time.
    }
    renderPicker()
  }

  function renderPicker() {
    const picker = state.picker
    if (!picker) return
    qs('#pkPath').value = picker.path
    qs('#pkRoots').innerHTML = (picker.roots || []).map((root) => (
      '<button class="pk-root' + (root.path === picker.path ? ' on' : '') + '" type="button" data-root="'
      + esc(root.path) + '">' + esc(root.label) + '</button>'
    )).join('')

    const rows = []
    if (picker.parent) {
      rows.push('<button class="pk-row dir" type="button" data-dir="' + esc(picker.parent) + '">'
        + MORE.up + '<span class="nm">返回上级</span></button>')
    }
    for (const entry of picker.entries || []) {
      if (entry.dir) {
        rows.push('<button class="pk-row dir" type="button" data-dir="' + esc(entry.path) + '">'
          + MORE.folder + '<span class="nm">' + esc(entry.name) + '</span></button>')
      } else {
        rows.push('<button class="pk-row file" type="button" data-file="' + esc(entry.path)
          + '" data-name="' + esc(entry.name) + '">'
          + MORE.zip + '<span class="nm">' + esc(entry.name) + '</span>'
          + '<span class="sz">' + fmtSize(entry.size_bytes) + '</span></button>')
      }
    }
    if (rows.length === 0) rows.push('<div class="pk-hint">该目录下没有可导入的 BCP 包（.zip / .bcp 等）。</div>')
    qs('#pkList').innerHTML = rows.join('')
    qs('#pkList').scrollTop = 0
  }

  function pickFile(path, name) {
    state.picker.picked = { path, name }
    for (const node of document.querySelectorAll('.pk-row.file')) {
      node.classList.toggle('on', node.dataset.file === path)
    }
    qs('#pkPicked').innerHTML = MORE.zip + '<span class="mono">' + esc(path) + '</span>'
    qs('#pkSubmit').disabled = false
  }

  /**
   * 解析阶段的展示文案。prepare 是一条同步长请求，服务端没有阶段回调，
   * 这里按已耗时给出推进感的文案（真实包几十秒到几分钟，阶段大致对应
   * 解压→清洗→入库的耗时比例），比一句「正在入库」挂几十秒更像「活着」。
   */
  const PARSE_STAGES = [
    [0, '正在读取数据包'],
    [4, '正在解压检材文件'],
    [12, '正在解析数据模块'],
    [30, '正在清洗聊天与转账记录'],
    [55, '正在生成线索与资金模型'],
    [80, '正在写入数据库'],
  ]

  function parseStageText(elapsedMs) {
    const sec = elapsedMs / 1000
    let label = PARSE_STAGES[0][1]
    for (const [at, text] of PARSE_STAGES) {
      if (sec >= at) label = text
    }
    return label
  }

  function tickPending() {
    if (state.pending.length === 0) return
    const now = Date.now()
    for (const job of state.pending) {
      const queued = job.queued === true
      const badge = queued ? '排队中' : '解析中'
      const stage = queued
        ? '前面还有 ' + Number(job.ahead || 0) + ' 个 · ' + parseStageText(now - job.startedAt)
        : parseStageText(now - job.startedAt)
      for (const node of document.querySelectorAll('[data-pending="' + job.id + '"]')) {
        const next = badge + ' ' + fmtClock(now - job.startedAt) + ' · ' + stage
        if (node.textContent !== next) {
          node.textContent = next
          // 换阶段时渐入一次：给静态计时文字一点推进的动感。
          node.classList.remove('stage-swap')
          void node.offsetWidth // 重排重置动画
          node.classList.add('stage-swap')
        }
      }
    }
  }

  /** 串行化 imports 轮询：上一跳的重拉还没回来时，下一跳排队而不是并发。 */
  let importSync = Promise.resolve()

  /**
   * 拉一次「宿主正在解析哪些包」，把左列占位对齐到服务端事实。
   *
   * @returns `{ finished }` — 上一轮还在占位上、这一轮服务端已经没有的包
   *   （解析成功、失败都算结束）。调用方据此**立刻**重拉案件：让包一个个
   *   落位，而不是等全部跑完——否则先完成的包会先「消失」，要等最后一件
   *   结束或手动刷新才出现。
   */
  function syncImports() {
    const run = importSync.then(() => syncImportsOnce())
    // 链上吞掉异常：一次失败不该让后续轮询永远卡在 rejected 状态。
    importSync = run.then(() => undefined, () => undefined)
    return run
  }

  async function syncImportsOnce() {
    if (state.caseId.length === 0) {
      state.pending = []
      return { finished: [] }
    }
    // 请求发出时刻：之后才登记的占位（同一瞬间点了上传）不在这次响应的
    // 快照里，不能被当成「已完成」结算掉。
    const askedAt = Date.now()
    let payload = { imports: [] }
    try {
      payload = await api('imports', { caseId: state.caseId }, { fresh: true })
    } catch {
      // 老宿主没有 imports 端点，或网络抖动：保留当前占位，不要把用户正在
      // 等的进度条抹掉。回落成本地已知状态即可。
      return { finished: [] }
    }
    const rows = Array.isArray(payload.imports) ? payload.imports : []
    const next = rows.map((row) => ({
      id: String(row.id || ''),
      name: String(row.name || 'BCP 数据包'),
      startedAt: Number(row.startedAt) || Date.now(),
      // D1 排队：还没进引擎的包带 queued=true + ahead（前面还有几个）。
      queued: row.queued === true,
      ahead: Number(row.ahead) || 0,
    })).filter((row) => row.id.length > 0)
    const alive = new Set(next.map((row) => row.id))
    // 「前面还有 N 个」按服务端返回的登记序（startedAt 升序：在跑的最前）
    // 重算：排在自己之前的排队包个数。不要直接用服务端 ahead——那是按
    // 「后面还有几个」反着算的，会出现第一个排队的显示 1、最后一个显示 0。
    let queuedSeen = 0
    for (const row of next) {
      if (row.queued !== true) continue
      row.ahead = queuedSeen
      queuedSeen += 1
    }
    // 后台解析失败：上传路径回了 202 之后，这是唯一能说「没成」的通道。
    // 每件失败只提示一次，轮询两秒一轮不至于反复弹。
    const failures = Array.isArray(payload.failures) ? payload.failures : []
    const failed = new Set()
    for (const item of failures) {
      const id = String(item.id || '')
      if (id.length === 0 || state.reportedFailures.has(id)) continue
      state.reportedFailures.add(id)
      failed.add(id)
      const why = item.message ? String(item.message) : String(item.code || '未知错误')
      toast('解析失败：' + (item.name ? String(item.name) : '检材包') + ' — ' + why, 'err')
    }
    // 结算清单：服务端这一帧已经登记不到、且登记时间在本次请求之前的占位。
    // 本地占位（id=local）没有服务端 id，永远不算结算。
    const finished = state.pending
      .filter((job) => job.id !== 'local' && Number(job.addedAt || 0) <= askedAt && !alive.has(job.id))
      .map((job) => ({ id: job.id, name: (job.name || 'BCP 数据包'), failed: failed.has(job.id) }))
    // 请求期间新登记的占位原样保留（服务端下一帧才看得到），不丢条目。
    const late = state.pending.filter((job) => Number(job.addedAt || 0) > askedAt && !alive.has(job.id))
    state.pending = next.concat(late)
    return { finished }
  }

  /** 轮询一跳：对齐服务端；只要有包结束（成功或失败）就立刻把案件刷出来。 */
  async function pollImports() {
    const { finished } = await syncImports()
    if (finished.length === 0) {
      renderSide()
      return
    }
    // 至少一件结束：重拉案件，让新检材从「解析中」落成正式条目。绿色高亮
    // 给最新入库的那份。
    let freshId = ''
    try {
      const payload = await api('cases', {}, { fresh: true })
      const found = (payload.cases || []).find((item) => item.case.case_id === state.caseId)
      const tasks = found && found.tasks ? found.tasks : []
      if (tasks.length > 0) {
        const newest = tasks.reduce((a, b) => (String(b.parsed_at || '') > String(a.parsed_at || '') ? b : a))
        if (newest && newest.task_id) freshId = String(newest.task_id)
      }
    } catch {
      // 拿不到最新 id 就不发光，正常落位。
    }
    await refreshCase(freshId)
    // 解析挪到后台之后，弹窗早在几分钟前就关了，不给一句话用户不知道
    // 这份包什么时候进了库——占位消失也得有个交代。
    const archived = finished.filter((job) => !job.failed)
    if (archived.length > 0) {
      toast('检材已解析归档：' + archived.map((job) => job.name).join('、'), 'ok')
    }
    renderSide()
  }

  /** 有解析中的检材时才起轮询：解析结束后自动把新检材刷出来。 */
  function ensurePendingTimer() {
    if (state.pending.length === 0) {
      if (state.timer) {
        window.clearInterval(state.timer)
        state.timer = 0
      }
      return
    }
    if (state.timer) return
    state.timer = window.setInterval(guard(async () => {
      // 计时文字每秒走一格，但只隔一秒才问一次服务端——解析要几十秒，
      // 没必要每秒打一次请求。
      tickPending()
      state.timerTick = (state.timerTick + 1) % 2
      if (state.timerTick !== 0) return
      await pollImports()
      ensurePendingTimer()
    }), 1000)
  }

  /** 重拉案件摘要再整体重绘（删除检材、解析结束都要走这条路）。 */
  async function refreshCase(justDoneId) {
    if (state.caseId.length === 0) return
    // 读缓存 8 秒：刚入库或刚删掉的检材可能还躺在缓存里，强制失效再拉。
    if (typeof apiBust === 'function') apiBust()
    const ok = await loadCase(state.caseId)
    if (!ok) return
    await renderAll()
    // 解析刚结束：给新落位的卡片一个绿色渐变高亮，2 秒后褪去回归常态。
    if (justDoneId) {
      const card = document.querySelector('.cw-evi[data-task="' + justDoneId + '"]')
      if (card) {
        card.classList.add('just-done')
        window.setTimeout(() => card.classList.remove('just-done'), 2200)
      }
    }
  }

  async function submitUpload() {
    const picked = state.picker && state.picker.picked
    if (!picked) return
    const button = qs('#pkSubmit')
    button.disabled = true
    button.textContent = '提交中…'
    const payload = {
      sourcePath: picked.path,
      archiveName: picked.name,
      caseId: state.caseId,
    }
    closePicker()
    // 先给一条本地占位：服务端登记要等请求送达，中间这段空窗用户会以为没提交。
    state.pending = [{ id: 'local', name: picked.name, startedAt: Date.now(), addedAt: Date.now() }]
    renderSide()
    ensurePendingTimer()
    try {
      const result = await api('prepare', {}, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      // 只摘掉本条本地占位：同时还有浏览器上传在解析时，不能把它们一起清了。
      state.pending = state.pending.filter((job) => job.id !== 'local')
      await syncImports()
      await loadCase(state.caseId)
      state.selected = result.task && result.task.task_id ? result.task.task_id : state.selected
      const params = new URLSearchParams(location.search)
      params.set('task', state.selected)
      history.replaceState(null, '', location.pathname + '?' + params.toString())
      state.tab = 'info'
      await renderAll()
      ensurePendingTimer()
      toast('检材已归档：' + (result.task ? result.task.archive_name : picked.name), 'ok')
    } catch (error) {
      state.pending = state.pending.filter((job) => job.id !== 'local')
      await syncImports()
      renderSide()
      ensurePendingTimer()
      toast(error instanceof Error ? error.message : String(error))
    } finally {
      button.disabled = false
      button.textContent = '开始解析'
    }
  }

  /* ── 面板交接 ─────────────────────────────────────────────────────────── */

  function postToHost(message) {
    if (window.parent && window.parent !== window) {
      try {
        window.parent.postMessage(message, location.origin)
        return true
      } catch {
        return false
      }
    }
    return false
  }

  function openAnalysis() {
    const task = selectedTask()
    const message = {
      type: 'bcp:open-analysis',
      taskId: task ? task.task_id : undefined,
      caseId: state.caseId,
    }
    if (!postToHost(message)) {
      // 阶段二路径化：fallback URL 从 query 形态改为路径形态（router.js 构造）。
      location.href = window.BcpRouter.routeHref('data', {
        caseId: state.caseId.length > 0 ? state.caseId : undefined,
        params: task ? { task: task.task_id } : undefined,
      })
    }
  }

  function openChat() {
    const task = selectedTask()
    const all = state.summary ? state.summary.tasks : []
    // 同一个案件的分析范围是全量检材（串并案），当前看的那份排第一位。
    const rest = all.filter((item) => task && item.task_id !== task.task_id)
    const message = {
      type: 'bcp:open-chat',
      taskId: task ? task.task_id : undefined,
      caseId: state.caseId,
      // 会话标题用检材名，调查员在会话列表里能认出是哪一份检材。
      label: task ? task.archive_name : undefined,
      ...(task && all.length > 1 ? {
        taskIds: [task.task_id, ...rest.map((item) => item.task_id)],
        labels: [task.archive_name, ...rest.map((item) => item.archive_name)],
      } : {}),
    }
    if (!postToHost(message)) {
      // 独立页没有宿主外壳：整页跳到外壳的分析面板，案件/检材放进 URL——
      // 三界面架构里这是唯一的跨界面跳转，URL 即状态（刷新、新标签页、收藏都成立）。
      const search = new URLSearchParams()
      search.set('bcpCase', state.caseId)
      if (task) search.set('bcpTask', task.task_id)
      search.set('bcpPanel', 'analysis')
      // 外壳（研判会话）住在 `/app`；根路径 `/` 只会把人送回案件列表。
      location.href = '/app?' + search.toString()
    }
  }

  function goBack() {
    try {
      sessionStorage.removeItem('bcp:lastCase')
    } catch {
      // Private mode: nothing to clear.
    }
    // 案件列表 and 案件信息 are separate panels: ask the shell to switch back
    // instead of navigating this frame, which would desync the rail.
    if (!postToHost({ type: 'bcp:open-cases' })) {
      // 阶段二路径化：fallback URL 改为路径形态（§2.1 /bcp/cases）。
      location.href = '/bcp/cases'
    }
  }

  /** Standalone / no-case-open state: the info panel needs a case to show. */
  function renderEmpty() {
    qs('#app').innerHTML =
      '<div class="case-app cw-app"><div class="cw-blank">'
      + '<div class="ico">' + MORE.folder + '</div>'
      + '<b>尚未打开案件</b>'
      + '<span>「案件信息」显示某个案件的详细情况。请先在「案件列表」里选择一个案件。</span>'
      + '<button class="ck-btn ck-btn-primary" type="button" data-act="back">' + MORE.back + '前往案件列表</button>'
      + '</div></div>'
  }

  /* ── 案件编辑（复用列表页的弹窗） ─────────────────────────────────────── */

  function openEdit() {
    const record = state.summary.case
    qs('#caseFormTitle').textContent = '编辑案件'
    qs('#cfSubmit').textContent = '保存修改'
    qs('#cfName').value = record.name
    qs('#cfNo').value = record.case_no || ''
    qs('#cfType').value = record.case_type || ''
    qs('#cfInvestigator').value = record.investigator || ''
    // 「保存位置」是 Host 磁盘路径：非 admin 整块隐藏、不预填（服务端也拒绝）。
    const pathField = qs('#cfPath') ? qs('#cfPath').closest('.ck-f') : null
    if (pathField) pathField.style.display = isAdmin ? '' : 'none'
    qs('#cfPath').value = isAdmin ? (record.save_path || '') : ''
    qs('#cfDesc').value = record.description || ''
    qs('#cfCount').textContent = qs('#cfNo').value.length + ' / 24'
    qs('#caseModal').classList.add('show')
    qs('#cfName').focus()
  }

  function closeEdit() {
    qs('#caseModal').classList.remove('show')
  }

  async function submitEdit(event) {
    event.preventDefault()
    const name = qs('#cfName').value.trim()
    if (name.length === 0) {
      qs('#cfName').focus()
      toast('请填写案件名称')
      return
    }
    const button = qs('#cfSubmit')
    button.disabled = true
    const label = button.textContent
    button.textContent = '保存中…'
    try {
      // 非 admin 不带 savePath：服务端按「键存在才改」判定，缺键即不动原值。
      const patch = {
        op: 'update',
        caseId: state.caseId,
        name,
        caseNo: qs('#cfNo').value.trim(),
        caseType: qs('#cfType').value,
        investigator: qs('#cfInvestigator').value.trim(),
        description: qs('#cfDesc').value.trim(),
      }
      if (isAdmin) patch.savePath = qs('#cfPath').value.trim()
      await api('case', {}, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(patch),
      })
      closeEdit()
      await loadCase(state.caseId)
      await renderAll()
      toast('案件已更新')
    } finally {
      button.disabled = false
      button.textContent = label
    }
  }

  /* ── 删除检材 ─────────────────────────────────────────────────────────── */

  function openTaskDelete() {
    const task = selectedTask()
    if (!task) return
    qs('#tdBody').innerHTML = '<div class="ck-danger-note">'
      + '将删除检材 <b>' + esc(task.archive_name) + '</b>（task_' + esc(task.task_id) + '）。'
      + '<br>解析数据库、上传缓存与本检材的研判线索将<b>一并删除</b>，此操作不可恢复。'
      + '</div>'
    qs('#tdConfirm').dataset.task = task.task_id
    qs('#taskDeleteModal').classList.add('show')
  }

  function closeTaskDelete() {
    qs('#taskDeleteModal').classList.remove('show')
  }

  async function confirmTaskDelete() {
    const taskId = qs('#tdConfirm').dataset.task || ''
    if (taskId.length === 0) return
    const button = qs('#tdConfirm')
    button.disabled = true
    button.textContent = '删除中…'
    try {
      await api('taskDelete', {}, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ task: taskId }),
      })
      closeTaskDelete()
      toast('检材已删除')
      // 被删的检材可能正是当前选中的：清掉本地记忆再重载，让列表落到第一份。
      state.selected = ''
      try {
        sessionStorage.removeItem('bcp:caseTab:' + state.caseId + ':task')
      } catch {
        // Private mode: nothing to clear.
      }
      const params = new URLSearchParams(location.search)
      params.delete('task')
      history.replaceState(null, '', location.pathname + '?' + params.toString())
      // 先从本地快照里摘掉再重绘：服务端已确认删除，界面不该等下一次
      // `cases` 往返才反应。随后重拉校正（也把总数/模块数改对）。
      if (state.summary && Array.isArray(state.summary.tasks)) {
        state.summary = {
          ...state.summary,
          tasks: state.summary.tasks.filter((item) => item.task_id !== taskId),
        }
        renderSide()
        renderMain()
      }
      // 必须重拉 `cases`：renderAll 只重绘，`state.summary` 还是删除前的快照，
      // 被删的那条会一直挂在左列，直到用户重新进案件或刷新页面。
      await refreshCase()
    } finally {
      button.disabled = false
      button.textContent = '删除'
    }
  }

  /* ── 事件 ─────────────────────────────────────────────────────────────── */

  function bind() {
    document.addEventListener('click', guard(async (event) => {
      const target = event.target

      const taskNode = target.closest('.cw-evi[data-task]')
      if (taskNode) {
        state.selected = taskNode.dataset.task
        state.tab = 'info'
        const params = new URLSearchParams(location.search)
        params.set('task', state.selected)
        history.replaceState(null, '', location.pathname + '?' + params.toString())
        rememberView()
        await renderAll()
        return
      }

      const tab = target.closest('[data-tab]')
      if (tab) {
        state.tab = tab.dataset.tab
        rememberView()
        renderMain()
        return
      }

      const action = target.closest('[data-act]')
      if (!action) {
        const menu = qs('#cwMenu')
        if (menu && menu.classList.contains('show')) menu.classList.remove('show')
        return
      }

      switch (action.dataset.act) {
        case 'back':
          goBack()
          return
        case 'add':
          openPicker()
          return
        case 'edit':
          openEdit()
          return
        case 'analyze':
          openAnalysis()
          return
        case 'ai':
          openChat()
          return
        case 'more': {
          const menu = qs('#cwMenu')
          if (menu) menu.classList.toggle('show')
          return
        }
        case 'copy': {
          const task = selectedTask()
          const path = task && task.source_path ? task.source_path : ''
          if (path.length === 0) {
            toast('该检材没有记录来源路径')
            return
          }
          navigator.clipboard?.writeText(path).then(() => toast('已复制检材路径'), () => toast(path))
          return
        }
        case 'task-delete':
          openTaskDelete()
          return
        case 'media-ctl':
          event.preventDefault()
          return void mediaCtl(
            String(action.dataset.action || 'start'),
            String(action.dataset.kind || 'image'))
        default:
      }
    }))

    // 文件选择器：点目录进入、点文件选中、磁盘根切换、路径栏回车直达。
    qs('#pkRoots').addEventListener('click', guard(async (event) => {
      const root = event.target.closest('[data-root]')
      if (root) await loadDir(root.dataset.root)
    }))
    qs('#pkList').addEventListener('click', guard(async (event) => {
      const dir = event.target.closest('[data-dir]')
      if (dir) {
        await loadDir(dir.dataset.dir)
        return
      }
      const file = event.target.closest('[data-file]')
      if (file) pickFile(file.dataset.file, file.dataset.name)
    }))
    qs('#pkList').addEventListener('dblclick', guard(async (event) => {
      const file = event.target.closest('[data-file]')
      if (file) {
        pickFile(file.dataset.file, file.dataset.name)
        await submitUpload()
      }
    }))
    qs('#pkPath').addEventListener('keydown', guard(async (event) => {
      if (event.key !== 'Enter') return
      event.preventDefault()
      await loadDir(event.target.value.trim())
    }))
    qs('#pkClose').addEventListener('click', closePicker)
    qs('#pkCancel').addEventListener('click', closePicker)
    qs('#pkSubmit').addEventListener('click', guard(submitUpload))
    // 本地文件上传：拖拽区/按钮触发隐藏 file input，选中即传（无需再点开始解析）。
    qs('#pkBrowseBtn').addEventListener('click', () => {
      if (state.uploading) return
      qs('#pkFile').click()
    })
    const dropZone = qs('#pkDrop')
    dropZone.addEventListener('click', () => {
      if (state.uploading) return
      qs('#pkFile').click()
    })
    dropZone.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        if (!state.uploading) qs('#pkFile').click()
      }
    })
    // 拖拽：dragover 必须阻止默认，否则浏览器会直接打开被拖的文件。
    // 高亮挂在弹窗容器（pickModal）上——用户把文件拖进弹窗任何位置都给
    // 「松手就行」的反馈，而不只是精准命中那块拖拽区才亮。
    const modal = qs('#pickModal')
    let dragDepth = 0
    for (const type of ['dragenter', 'dragover']) {
      modal.addEventListener(type, (event) => {
        event.preventDefault()
        if (type === 'dragenter') dragDepth += 1
        if (!state.uploading) {
          modal.classList.add('dragging')
          dropZone.classList.add('drag')
        }
      })
    }
    modal.addEventListener('dragleave', (event) => {
      event.preventDefault()
      dragDepth = Math.max(0, dragDepth - 1)
      if (dragDepth === 0) {
        modal.classList.remove('dragging')
        dropZone.classList.remove('drag')
      }
    })
    modal.addEventListener('drop', (event) => {
      event.preventDefault()
      dragDepth = 0
      modal.classList.remove('dragging')
      dropZone.classList.remove('drag')
      if (state.uploading) return
      const files = event.dataTransfer && event.dataTransfer.files
      const file = files && files.length > 0 ? files[0] : null
      if (file) uploadLocalFile(file)
    })
    qs('#pkFile').addEventListener('change', () => {
      const file = qs('#pkFile').files && qs('#pkFile').files[0]
      qs('#pkFile').value = '' // 允许下次选同一个文件也触发 change
      if (file) uploadLocalFile(file)
    })
    // 标签切换：本地文件 ↔ 服务器目录。
    qs('#pkTabLocal').addEventListener('click', () => switchPickerTab('local'))
    qs('#pkTabServer').addEventListener('click', () => switchPickerTab('server'))
    qs('#pickModal').addEventListener('click', (event) => {
      if (event.target === qs('#pickModal')) closePicker()
    })

    qs('#cfClose').addEventListener('click', closeEdit)
    qs('#cfCancel').addEventListener('click', closeEdit)
    qs('#caseForm').addEventListener('submit', guard(submitEdit))
    qs('#cfNo').addEventListener('input', () => {
      qs('#cfCount').textContent = qs('#cfNo').value.length + ' / 24'
    })
    qs('#caseModal').addEventListener('click', (event) => {
      if (event.target === qs('#caseModal')) closeEdit()
    })

    qs('#tdClose').addEventListener('click', closeTaskDelete)
    qs('#tdCancel').addEventListener('click', closeTaskDelete)
    qs('#tdConfirm').addEventListener('click', guard(confirmTaskDelete))
    qs('#taskDeleteModal').addEventListener('click', (event) => {
      if (event.target === qs('#taskDeleteModal')) closeTaskDelete()
    })

    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return
      if (state.uploading) return // 上传中禁止一切关闭动作
      if (qs('#pickModal').classList.contains('show')) closePicker()
      else if (qs('#caseModal').classList.contains('show')) closeEdit()
      else if (qs('#taskDeleteModal').classList.contains('show')) closeTaskDelete()
    })

    // 后台标签页的定时器会被浏览器降频甚至暂停：回到前台立刻对齐一次，
    // 别让用户看到几分钟前就结束的「解析中」。
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible' || state.pending.length === 0) return
      state.timerTick = 1
      guard(pollImports)()
    })
  }

  /* ── 启动 ─────────────────────────────────────────────────────────────── */

  async function boot() {
    // P0 boot 并行化：角色探测与案件数据零依赖（保存目录等条件渲染只要求
    // 两者都在 renderAll 前就绪），原「先 probeAdmin 再 loadCase」两段串行
    // 改为并行发射、渲染前收齐——省一个完整 RTT。
    const adminP = probeAdmin()
    // A case is open: the rail offers every case-scoped destination, which is
    // what `case` (rather than `cases`) means to the shell.
    if (typeof markView === 'function') markView('case')
    // 阶段二路径化：caseId 从路径段来（/bcp/cases/<id>）；缓存旧页安全网
    // （?view=case&case=… 或 sessionStorage）兜底。§2.1。
    const route = window.BcpRouter ? window.BcpRouter.parseRoute() : undefined
    const caseId = (route && route.caseId.length > 0 ? route.caseId : '')
      || new URLSearchParams(location.search).get('case')
      || (() => {
        try {
          return sessionStorage.getItem('bcp:lastCase') || ''
        } catch {
          return ''
        }
      })()
    if (!caseId) {
      // The 案件信息 panel is reachable from the rail at any time; without a
      // case it explains itself instead of jumping frames.
      await adminP
      renderEmpty()
      bind()
      document.title = '案件信息'
      if (window.BcpRouter) window.BcpRouter.notifyReady()
      return
    }
    // boot 即发：宿主把侧栏高亮同步到本页实际内容（§4.4 bcp:navigated）。
    if (window.BcpRouter) window.BcpRouter.notifyNavigated({ view: 'case', caseId })
    renderShell()
    bind()
    // P3 跨页快照：8s 内从列表页点回本案件时，先用快照直出首帧（省一整轮
    // cases RTT），然后照常走网络 revalidate——数据有变（刷新后的 renderAll
    // 幂等重入）自然覆盖；快照过时/换用户/隐私模式时 BcpSnap.load 返回 null，
    // 行为与改造前完全一致。首帧先画完成即可撤宿主骨架（notifyReady），
    // revalidate 期间界面不再是空白。
    const snap = window.BcpSnap ? window.BcpSnap.load('case:' + caseId) : null
    if (snap && (snap.cases || []).some((item) => item.case.case_id === caseId)) {
      await loadCase(caseId, snap)
      await renderAll()
      if (window.BcpRouter) window.BcpRouter.notifyReady()
    }
    const [ok] = await Promise.all([loadCase(caseId), adminP])
    if (!ok) return
    try {
      sessionStorage.setItem('bcp:lastCase', caseId)
    } catch {
      // Private mode: nothing to remember.
    }
    // 进来先认领宿主正在解析的包：上一次会话可能就是在解析中途离开的，
    // 不重建这条占位，用户回来会以为检材丢了。P0：这跳不阻塞首绘——
    // 首绘后异步补，认领到解析中占位（pending 从无到有）时再重绘一次
    // （renderAll 幂等可重入）。
    await renderAll()
    ensurePendingTimer()
    // 数据首绘完成：宿主撤骨架的唯一信号（§4.3 bcp:ready）。
    if (window.BcpRouter) window.BcpRouter.notifyReady()
    const pendingBefore = state.pending.length
    void syncImports().then(() => {
      // 只有真的认领到解析中占位才值得重绘。
      if (state.pending.length !== pendingBefore) void renderAll()
      // 认领到占位后必须把轮询接上：以前这里只重绘不轮询，页面刷新或切
      // 换模块回来时占位会永远停在「解析中」，只能再手动刷一次。
      ensurePendingTimer()
    }).catch(() => {})
  }

  if (window.BcpRouter && window.BcpRouter.parseRoute()?.view === 'case') {
    guard(boot)()
  }
})()
