/*
 * 案件列表（首页）— 对齐「案件化改造效果图」视图 1。
 * 数据通道沿用 /bcp/api/*：GET cases 读列表，POST case 做 create/update/delete。
 * 纯 DOM，无框架；本文件只接管 `?view=cases`，绝不触碰数据浏览视图的状态。
 *
 * Loaded after app.js, which supplies `api` / `guard` / `esc` / `toast`.
 */

'use strict'

;(function () {
  /* ── 图标（与效果图同一套 1.7px 描边） ───────────────────────────────── */

  const svg = (body, size) => '<svg viewBox="0 0 24 24" width="' + (size || 16) + '" height="' + (size || 16)
    + '" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
    + body + '</svg>'

  const ICON = {
    search: svg('<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.5 4.5"/>'),
    filter: svg('<path d="M3 6h18M6 12h12M10 18h4"/>'),
    plus: svg('<path d="M12 5v14M5 12h14"/>', 15),
    chevron: svg('<path d="m6 9 6 6 6-6"/>', 14),
    trash: svg('<path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13M10 11v6M14 11v6"/>', 15),
    pencil: svg('<path d="M4 20h4l10-10-4-4L4 16z"/><path d="m14 6 4 4"/>', 14),
    report: svg('<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4M9 12h6M9 16h6"/>', 15),
    phone: svg('<rect x="6" y="2.5" width="12" height="19" rx="2.5"/><path d="M10.5 18.5h3"/>', 17),
    info: svg('<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>', 15),
    box: svg('<rect x="3" y="5" width="18" height="14" rx="2"/>', 13),
    close: svg('<path d="m6 6 12 12M18 6 6 18"/>'),
    folder: '<svg viewBox="0 0 24 24" width="26" height="26" fill="currentColor" aria-hidden="true">'
      + '<path d="M10 4H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-8z"/></svg>',
  }

  const view = {
    cases: [],
    tasks: [],
    selected: '',
    query: '',
    onlyWithEvidence: false,
    editing: '',
    loading: false,
  }

  // 当前登录用户是否管理员：「保存位置」是 Host 磁盘路径，只给 admin 看和填。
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

  const qs = (selector, root) => (root || document).querySelector(selector)

  /* ── 格式化 ───────────────────────────────────────────────────────────── */

  const pad = (n) => String(n).padStart(2, '0')

  /** `2026-10-22T01:37:36.320Z` → `2026-10-22 09:37`（本地时区）。 */
  function fmtTime(iso) {
    if (!iso) return '—'
    const date = new Date(iso)
    if (Number.isNaN(date.getTime())) return '—'
    return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
      + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes())
  }

  /** `2026-10-22T01:37:36.320Z` → `10-22 09:37`，用于紧凑的活动列表。 */
  function fmtShort(iso) {
    const full = fmtTime(iso)
    return full === '—' ? full : full.slice(5)
  }

  /** 相对时间：刚刚 / 8 分钟前 / 3 小时前 / 2 天前。 */
  function fmtAgo(iso) {
    if (!iso) return '—'
    const then = new Date(iso).getTime()
    if (Number.isNaN(then)) return '—'
    const minutes = Math.floor(Math.max(0, Date.now() - then) / 60000)
    if (minutes < 1) return '刚刚'
    if (minutes < 60) return minutes + ' 分钟前'
    const hours = Math.floor(minutes / 60)
    if (hours < 24) return hours + ' 小时前'
    const days = Math.floor(hours / 24)
    if (days < 30) return days + ' 天前'
    return fmtTime(iso).slice(0, 10)
  }

  /** 紧凑记录数：168686 → 16.9万。 */
  function fmtCount(value) {
    const n = Number(value) || 0
    if (n >= 100000000) return (n / 100000000).toFixed(1).replace(/\.0$/, '') + '亿'
    if (n >= 10000) return (n / 10000).toFixed(1).replace(/\.0$/, '') + '万'
    return n.toLocaleString('zh-CN')
  }

  /** 字节数：5190451 → 4.95 MB；未知返回 —。 */
  function fmtSize(bytes) {
    const n = Number(bytes) || 0
    if (n <= 0) return '—'
    const units = ['B', 'KB', 'MB', 'GB', 'TB']
    let value = n
    let index = 0
    while (value >= 1024 && index < units.length - 1) {
      value /= 1024
      index += 1
    }
    const digits = value >= 100 || index === 0 ? 0 : value >= 10 ? 1 : 2
    return value.toFixed(digits) + ' ' + units[index]
  }

  /** 28.9s / 3m 12s / 1h 04m，用于解析耗时。 */
  function fmtDuration(ms) {
    const total = Math.max(0, Number(ms) || 0) / 1000
    if (total <= 0) return '—'
    if (total < 60) return total.toFixed(1) + 's'
    const minutes = Math.floor(total / 60)
    const seconds = Math.round(total % 60)
    if (minutes < 60) return minutes + ' 分 ' + String(seconds).padStart(2, '0') + ' 秒'
    const hours = Math.floor(minutes / 60)
    return hours + ' 小时 ' + String(minutes % 60).padStart(2, '0') + ' 分'
  }

  /** 平台文案：引擎识别结果（iOS/Android/HarmonyOS…），未知退回 Android（GAB 备份历史数据）。 */
  function platformLabel(platform) {
    const value = String(platform || '').trim()
    return value.length > 0 ? value : 'Android'
  }

  /** 检材行副标题：平台 · 解析时间。 */
  function taskSub(task) {
    const parsed = task.parsed_at ? fmtTime(task.parsed_at) : ''
    return platformLabel(task.platform) + ' GAB 备份包' + (parsed.length > 0 ? ' · ' + parsed : '')
  }

  /* ── 数据视图 ─────────────────────────────────────────────────────────── */

  /** 引擎已解析、但没有归入任何案件的检材。 */
  function orphanTasks() {
    const owned = new Set()
    for (const item of view.cases) {
      for (const task of item.tasks) owned.add(task.task_id)
    }
    return view.tasks.filter((task) => !owned.has(task.task_id))
  }

  function caseOf(caseId) {
    return view.cases.find((item) => item.case.case_id === caseId)
  }

  /** 搜索框 + 筛选按钮命中的案件。 */
  function visibleCases() {
    const needle = view.query.trim().toLowerCase()
    return view.cases.filter((item) => {
      if (view.onlyWithEvidence && item.tasks.length === 0) return false
      if (needle.length === 0) return true
      const record = item.case
      return [record.name, record.case_no, record.case_type, record.investigator]
        .concat(item.tasks.map((task) => task.archive_name))
        .join(' ')
        .toLowerCase()
        .includes(needle)
    })
  }

  function syncUrl() {
    // 列表页没有「选中案件」这回事了（详情是独立界面，点卡片整页跳走），
    // 所以这里只把历史遗留的 view/case 键从地址栏抹掉，路径恒为 /bcp/cases。
    // replaceState 不新增历史条目（§9 分家）。
    const params = new URLSearchParams(location.search)
    if (!params.has('view') && !params.has('case')) return
    params.delete('view')
    params.delete('case')
    history.replaceState(null, '', location.pathname + (params.toString() ? '?' + params.toString() : ''))
  }

  /* 列表的搜索词与筛选也是「正在看什么」的一部分：切模块回来要还在。 */
  const LIST_KEY = 'bcp:caseList'

  function restoreList() {
    try {
      const raw = sessionStorage.getItem(LIST_KEY)
      if (!raw) return
      const snap = JSON.parse(raw)
      if (snap && typeof snap.q === 'string') view.query = snap.q
      if (snap && snap.onlyWithEvidence === true) view.onlyWithEvidence = true
    } catch {
      // 隐私模式：回到默认列表。
    }
  }

  function saveList() {
    try {
      sessionStorage.setItem(LIST_KEY, JSON.stringify({
        q: view.query,
        onlyWithEvidence: view.onlyWithEvidence,
      }))
    } catch {
      // 隐私模式：不记搜索词。
    }
  }

  async function loadAll() {
    // P3 跨页快照：8s 内回到列表页先按快照直出（loadAll 老调用方 await 它，
    // 所以这里先同步画快照、请求仍照发——revalidate 回来 view.cases 被覆盖，
    // render() 幂等重绘）。快照只在「什么都没有」时才省请求吗？不——请求
    // 总是要发的（真相以网络为准），快照省的是「空白等待」，不是带宽。
    const snap = window.BcpSnap ? window.BcpSnap.load('cases') : null
    if (snap && !view.cases.length && Array.isArray(snap.cases) && view.query.length === 0
      && !view.onlyWithEvidence) {
      view.cases = snap.cases
      view.tasks = Array.isArray(snap.tasks) ? snap.tasks : []
      render()
    }
    view.loading = true
    try {
      const [casesPayload, tasksPayload] = await Promise.all([
        api('cases'),
        api('tasks').catch(() => ({ tasks: [] })),
      ])
      view.cases = casesPayload.cases || []
      view.tasks = tasksPayload.tasks || []
      // 成功才落快照（失败路径不能把坏数据留给下一页）。
      window.BcpSnap && window.BcpSnap.save('cases', { cases: view.cases, tasks: view.tasks })
    } finally {
      view.loading = false
    }
  }

  /* ── 外壳 ─────────────────────────────────────────────────────────────── */

  function renderShell() {
    qs('#app').innerHTML =
      '<div class="case-app">'
      + '<div class="page-head">'
      + '<div>'
      + '<h1 class="page-title">案件列表</h1>'
      + '<p class="page-sub" id="caseStat"></p>'
      + '</div>'
      + '<div class="head-tools">'
      + '<div class="ck-field" style="width:280px">' + ICON.search
      + '<input id="caseQuery" type="text" placeholder="请输入关键词" autocomplete="off">'
      + '</div>'
      + '<button class="ck-btn ck-btn-icon" id="caseFilter" type="button" title="只看有检材的案件" aria-pressed="false">'
      + ICON.filter + '</button>'
      + '<button class="ck-btn ck-btn-primary" id="caseCreate" type="button">' + ICON.plus
      + '创建案件' + ICON.chevron + '</button>'
      + '</div>'
      + '</div>'
      // 列表页只有列表：案件详情从 2026-11-06 起是独立界面（/bcp/cases/<id>），
      // 点卡片整页跳过去，不再在这张页面上并排一个详情列。
      + '<div class="list-wrap"><div class="list-grid" id="caseList"></div></div>'
      + '</div>'
  }

  function renderStat() {
    const totalCases = view.cases.length
    let taskCount = 0
    let latest = ''
    for (const item of view.cases) {
      taskCount += item.tasks.length
      if (item.case.updated_at > latest) latest = item.case.updated_at
    }
    const parts = ['共 <b>' + totalCases + '</b> 个案件', '<b>' + taskCount + '</b> 个数据包']
    if (latest.length > 0) parts.push('最后更新 ' + fmtAgo(latest))
    qs('#caseStat').innerHTML = parts.join(' · ')
  }

  /* ── 卡片列表 ─────────────────────────────────────────────────────────── */

  function cardHtml(item) {
    const record = item.case
    // 数据包数就是报告份数口径：卡片徽章不再硬编码 0。
    const pills = ['<span class="pill pill-gray">' + item.tasks.length + ' 导出报告</span>']
    if (item.tasks.length > 0) {
      pills.push('<span class="pill pill-blue">' + item.tasks.length + ' 数据包</span>')
      pills.push('<span class="pill pill-green">' + fmtCount(item.total_rows) + '</span>')
    } else {
      pills.push('<span class="pill pill-blue">0 数据包</span>')
      pills.push('<span class="pill pill-amber">待上传</span>')
    }
    // 卡片整块 = 进案件界面（整页跳转）；报告 / 编辑 / 删除是卡内动作，
    // 靠 data-* 前缀区分，点击时先判动作再判卡片。
    return '<div class="case-card" data-case="' + esc(record.case_id) + '" role="button" tabindex="0">'
      + '<div class="cc-top">'
      + '<div class="cc-name" title="' + esc(record.name) + '">' + esc(record.name) + '</div>'
      + pills.join('')
      + '</div>'
      + '<div class="cc-code mono">' + esc(record.case_no || '—') + '</div>'
      + '<div class="cc-foot">'
      + '<span>' + fmtTime(record.created_at) + '</span><span class="dot"></span>'
      + '<span class="who">' + esc(record.investigator || '未指定') + '</span>'
      + '<span class="cc-acts">'
      + '<button class="cc-act" type="button" data-report="' + esc(record.case_id)
      + '" title="导出该案件全部报告" aria-label="导出报告">' + ICON.report + '</button>'
      + '<button class="cc-act" type="button" data-edit="' + esc(record.case_id)
      + '" title="编辑案件" aria-label="编辑案件">' + ICON.pencil + '</button>'
      + '<button class="cc-act cc-del" type="button" data-del="' + esc(record.case_id)
      + '" title="删除案件" aria-label="删除案件">' + ICON.trash + '</button>'
      + '</span>'
      + '</div>'
      + '</div>'
  }

  function renderCards() {
    const list = qs('#caseList')
    const items = visibleCases()
    const orphans = orphanTasks()
    const parts = []

    if (orphans.length > 0 && view.query.trim().length === 0) {
      parts.push('<div class="group-chip">' + ICON.box + '未归档检材 <b>' + orphans.length + '</b></div>')
    }

    if (items.length === 0) {
      parts.push('<div class="list-empty">'
        + '<div class="ico">' + ICON.folder + '</div>'
        + '<b>' + (view.cases.length === 0 ? '还没有案件' : '没有匹配的案件') + '</b>'
        + '<span>' + (view.cases.length === 0
          ? '创建第一个案件，然后上传 BCP 数据包开始分析'
          : '换个关键词，或关闭筛选条件') + '</span>'
        + '</div>')
    }

    for (const item of items) parts.push(cardHtml(item))
    list.innerHTML = parts.join('')
  }

  function render() {
    renderStat()
    renderCards()
  }

  /* ── 交互 ─────────────────────────────────────────────────────────────── */

  async function refresh() {
    await loadAll()
    syncUrl()
    render()
  }

  /** 打开创建弹窗；传入 caseId 则进入编辑模式，字段预填。 */
  function openForm(caseId) {
    const record = caseId ? caseOf(caseId) : undefined
    // caseId 给了但列表里找不到（多半列表已过期）：提示刷新而不是静默转成
    // 创建模式——那会把一次「编辑」变成一张同号的新案件卡。
    if (caseId && !record) {
      toast('案件不存在或已刷新，请重试')
      void refresh()
      return
    }
    // case_id 在 item.case.case_id：item 顶层只有 {case, tasks, ...}。
    // 取错层级会让 editing 变 undefined，提交时被当成创建（编辑变新建的根因）。
    view.editing = record ? (record.case && record.case.case_id) || '' : ''
    qs('#caseFormTitle').textContent = record ? '编辑案件' : '创建案件'
    qs('#cfSubmit').textContent = record ? '保存修改' : '确认创建'
    qs('#cfName').value = record ? record.case.name : ''
    qs('#cfNo').value = record ? record.case.case_no : ''
    qs('#cfType').value = record ? (record.case.case_type || '') : ''
    qs('#cfInvestigator').value = record ? record.case.investigator : ''
    // 「保存位置」是 Host 磁盘路径：非 admin 整块隐藏、不预填（服务端也拒绝）。
    const pathField = qs('#cfPath') ? qs('#cfPath').closest('.ck-f') : null
    if (pathField) pathField.style.display = isAdmin ? '' : 'none'
    qs('#cfPath').value = isAdmin && record ? record.case.save_path : ''
    qs('#cfDesc').value = record ? record.case.description : ''
    updateCounter()
    qs('#caseModal').classList.add('show')
    qs('#cfName').focus()
  }

  function closeForm() {
    qs('#caseModal').classList.remove('show')
    view.editing = ''
  }

  function updateCounter() {
    qs('#cfCount').textContent = qs('#cfNo').value.length + ' / 24'
  }

  async function submitForm(event) {
    event.preventDefault()
    const submit = qs('#cfSubmit')
    const name = qs('#cfName').value.trim()
    if (name.length === 0) {
      qs('#cfName').focus()
      toast('请填写案件名称')
      return
    }
    submit.disabled = true
    const label = submit.textContent
    const editing = view.editing
    submit.textContent = editing ? '保存中…' : '创建中…'
    try {
      const body = {
        op: editing ? 'update' : 'create',
        name,
        caseNo: qs('#cfNo').value.trim(),
        caseType: qs('#cfType').value,
        investigator: qs('#cfInvestigator').value.trim(),
        description: qs('#cfDesc').value.trim(),
      }
      // 非 admin 不带 savePath：create 落服务器默认目录，update 不碰原值。
      if (isAdmin) body.savePath = qs('#cfPath').value.trim()
      if (editing) body.caseId = editing
      const payload = await api('case', {}, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      const created = payload.case.case_id
      closeForm()
      await refresh()
      toast(editing ? '案件已更新' : '案件已创建：' + payload.case.case_no)
    } finally {
      submit.disabled = false
      submit.textContent = label
    }
  }

  function openDelete(caseId) {
    const item = caseOf(caseId)
    if (!item) return
    const taskCount = item.tasks.length
    qs('#caseDeleteBody').innerHTML = '<div class="ck-danger-note">'
      + '将删除案件 <b>' + esc(item.case.name) + '</b>（' + esc(item.case.case_no) + '）。'
      + (taskCount > 0
        ? '<br>案件内有 <b>' + taskCount + '</b> 个数据包：'
          + '<label class="ck-check" style="display:flex;gap:8px;align-items:flex-start;margin-top:8px;cursor:pointer">'
          + '<input type="checkbox" id="caseDeletePurge" style="margin-top:2px">'
          + '<span>同时删除检材数据（解析库、缓存、报告一并清除，<b>不可恢复</b>）；'
          + '不勾选则数据保留，退回「未归档检材」可重新归入其他案件。</span></label>'
        : '<br>该案件没有数据包，删除后不影响任何检材数据。')
      + '</div>'
    qs('#caseDeleteModal').classList.add('show')
    qs('#caseDeleteConfirm').dataset.case = caseId
  }

  function closeDelete() {
    qs('#caseDeleteModal').classList.remove('show')
  }

  async function confirmDelete() {
    const caseId = qs('#caseDeleteConfirm').dataset.case || ''
    if (caseId.length === 0) return
    const item = caseOf(caseId)
    // 勾选了「同时删除检材数据」：先逐包物理删除（不可恢复），再删案件壳。
    // 任一包删除失败就停下——半删状态比失败本身更难向用户交代。
    const purge = qs('#caseDeletePurge')
    const taskIds = (purge && purge.checked && item) ? item.tasks.map((task) => task.task_id) : []
    const button = qs('#caseDeleteConfirm')
    button.disabled = true
    try {
      if (taskIds.length > 0) {
        let done = 0
        for (const taskId of taskIds) {
          button.textContent = '删除检材 ' + (done + 1) + '/' + taskIds.length + '…'
          // 与 case.js 的删除检材同一端点：POST /bcp/api/taskDelete（body {task}）。
          await api('taskDelete', {}, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ task: taskId }),
          })
          done += 1
        }
      }
      button.textContent = '删除中…'
      await api('case', {}, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op: 'delete', caseId }),
      })
      closeDelete()
      await refresh()
      // 删掉的可能正是侧栏「当前案件」指向的那个：清掉会话里的 lastCase，
      // 免得了在案件列表上还留着一个已经不存在的目标。
      try {
        sessionStorage.removeItem('bcp:lastCase')
      } catch {
        // Private mode: 没有可清的会话存储。
      }
      toast(taskIds.length > 0
        ? '案件已删除，' + taskIds.length + ' 个数据包的检材数据一并清除'
        : '案件已删除')
    } finally {
      button.disabled = false
      button.textContent = '删除'
    }
  }

  /**
   * 导出某案件全部检材的审查报告（每包一份 markdown）。
   * api() 的 POST 会顺带清读缓存；逐包串行导出，避免引擎并发打开同一批库。
   */
  async function exportCaseReports(caseId, button) {
    const item = caseOf(caseId)
    if (!item) return
    const taskIds = item.tasks.map((task) => task.task_id)
    if (taskIds.length === 0) {
      toast('该案件还没有数据包，先打开案件上传检材')
      return
    }
    if (button) button.disabled = true
    try {
      let done = 0
      for (const taskId of taskIds) {
        const payload = await api('export', {}, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ task: taskId, format: 'markdown' }),
        })
        const link = document.createElement('a')
        link.href = payload.download_url
        link.download = ''
        document.body.appendChild(link)
        link.click()
        link.remove()
        done += 1
      }
      toast(`已导出 ${done} 份审查报告，开始下载`)
    } finally {
      if (button) button.disabled = false
    }
  }

  /**
   * Ask the shell to open the data panel on one evidence task. The host owns
   * panel navigation: redirecting this document instead would leave the rail
   * pointing at the case list, and clicking 案件 would then do nothing.
   */
  function openAnalysis(taskId) {
    let caseId = ''
    try {
      caseId = sessionStorage.getItem('bcp:lastCase') || ''
    } catch {
      caseId = ''
    }
    if (window.parent && window.parent !== window) {
      try {
        window.parent.postMessage({
          type: 'bcp:open-analysis',
          taskId: taskId || undefined,
          caseId: caseId || undefined,
        }, location.origin)
        return
      } catch {
        // Cross-origin host: fall back to the in-page route below.
      }
    }
    // 阶段二路径化：fallback URL 从 query 形态改为路径形态（router.js 构造，
    // routeHref 继承非路由键参数，这里只需叠加 task 子状态）。
    location.href = window.BcpRouter.routeHref('data', {
      caseId: caseId.length > 0 ? caseId : undefined,
      params: taskId ? { task: taskId } : undefined,
    })
  }

  /**
   * 进案件界面：列表页整块点卡片就走这里。
   *
   * 宿主内嵌时交给外壳切面板（它会带上检材名，AI 分析要用它给会话命名）；
   * 独立页则整页跳到 /bcp/cases/<id>——2026-11-06 起案子详情不再是列表右侧
   * 那一列，而是自己的界面。
   */
  function openCase(caseId, taskId) {
    if (!caseId) return
    try {
      sessionStorage.setItem('bcp:lastCase', caseId)
    } catch {
      // Private mode: the shell simply forgets the case after a reload.
    }
    if (window.parent && window.parent !== window) {
      try {
        // 带上检材名：AI 分析用它给会话命名，否则侧栏入口分不清是哪份检材。
        const item = caseOf(caseId)
        const task = item && taskId ? item.tasks.find((row) => row.task_id === taskId) : undefined
        window.parent.postMessage({
          type: 'bcp:open-case',
          caseId: caseId,
          taskId: taskId || undefined,
          label: task ? task.archive_name : undefined,
        }, location.origin)
        return
      } catch {
        // Cross-origin host: fall back to the in-page route below.
      }
    }
    // 阶段二路径化：fallback URL 从 query 形态改为路径形态（§2.1 /bcp/cases/<id>）。
    location.href = window.BcpRouter.routeHref('case', {
      caseId,
      params: taskId ? { task: taskId } : undefined,
    })
  }

  /* ── 事件绑定 ─────────────────────────────────────────────────────────── */

  function bind() {
    qs('#caseQuery').addEventListener('input', (event) => {
      view.query = event.target.value
      saveList()
      renderCards()
    })

    qs('#caseFilter').addEventListener('click', () => {
      view.onlyWithEvidence = !view.onlyWithEvidence
      const button = qs('#caseFilter')
      button.classList.toggle('on', view.onlyWithEvidence)
      button.setAttribute('aria-pressed', String(view.onlyWithEvidence))
      button.title = view.onlyWithEvidence ? '显示全部案件' : '只看有检材的案件'
      saveList()
      renderCards()
    })

    qs('#caseCreate').addEventListener('click', () => openForm(''))
    qs('#cfClose').addEventListener('click', closeForm)
    qs('#cfCancel').addEventListener('click', closeForm)
    qs('#caseForm').addEventListener('submit', guard(submitForm))
    qs('#cfNo').addEventListener('input', updateCounter)
    qs('#caseModal').addEventListener('click', (event) => {
      if (event.target === qs('#caseModal')) closeForm()
    })

    qs('#caseDeleteClose').addEventListener('click', closeDelete)
    qs('#caseDeleteCancel').addEventListener('click', closeDelete)
    qs('#caseDeleteConfirm').addEventListener('click', guard(confirmDelete))
    qs('#caseDeleteModal').addEventListener('click', (event) => {
      if (event.target === qs('#caseDeleteModal')) closeDelete()
    })

    const list = qs('#caseList')
    list.addEventListener('click', guard(async (event) => {
      // 卡内动作优先：卡片整块也是可点区域，不先判按钮会被一起吃掉。
      const report = event.target.closest('[data-report]')
      if (report) {
        event.stopPropagation()
        await exportCaseReports(report.dataset.report, report)
        return
      }
      const edit = event.target.closest('[data-edit]')
      if (edit) {
        event.stopPropagation()
        openForm(edit.dataset.edit)
        return
      }
      const del = event.target.closest('[data-del]')
      if (del) {
        event.stopPropagation()
        openDelete(del.dataset.del)
        return
      }
      const card = event.target.closest('[data-case]')
      if (card) openCase(card.dataset.case)
    }))
    list.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return
      const card = event.target.closest('[data-case]')
      if (!card) return
      event.preventDefault()
      openCase(card.dataset.case)
    })

    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return
      if (qs('#caseModal').classList.contains('show')) closeForm()
      else if (qs('#caseDeleteModal').classList.contains('show')) closeDelete()
    })
  }

  /* ── 启动 ─────────────────────────────────────────────────────────────── */

  // The case workspace runs as its own view in this same frame, so it needs the
  // same formatters and glyphs; publishing them here keeps the two views
  // reading one vocabulary instead of drifting apart.
  window.CK = {
    svg, ICON, fmtTime, fmtShort, fmtAgo, fmtCount, fmtSize, fmtDuration, taskSub, openAnalysis, openCase,
  }

  /**
   * 只有案件列表路由（`/bcp/cases`，或缓存旧页安全网 `?view=cases`）才启动：
   * 数据浏览共用同一份 document，无条件 boot 会把它覆盖掉。
   */
  async function boot() {
    // 角色探测先行：保存位置表单块/预填都按它条件渲染。
    await probeAdmin()
    // The rail only offers 案件 while the list is up; opening a case switches
    // this document to /bcp/cases/<id>, which re-marks the shell.
    if (typeof markView === 'function') markView('cases')
    // boot 即发：宿主把侧栏高亮同步到本页实际内容（§4.4 bcp:navigated）。
    if (window.BcpRouter) window.BcpRouter.notifyNavigated({ view: 'cases', caseId: '' })
    // §1.4.3：删除「记住上次案件」自动跳转。它劫持列表 URL、与后退语义打架；
    // 案件恢复职责已由宿主 bridge 的 sessionStorage（bcp:handoff:openCase）
    // 在案件信息面板上正确承担。
    renderShell()
    bind()
    restoreList()
    // 壳子建好后再把搜索词与筛选态同步到控件上，否则看到的和生效的不一致。
    const queryInput = qs('#caseQuery')
    if (queryInput) queryInput.value = view.query
    const filterButton = qs('#caseFilter')
    if (filterButton && view.onlyWithEvidence) {
      filterButton.classList.add('on')
      filterButton.setAttribute('aria-pressed', 'true')
      filterButton.title = '显示全部案件'
    }
    await loadAll()
    syncUrl()
    render()
    document.title = '电子数据分析系统 · 案件'
    // 数据首绘完成：宿主撤骨架的唯一信号（§4.3 bcp:ready）。
    if (window.BcpRouter) window.BcpRouter.notifyReady()
  }

  if (window.BcpRouter && window.BcpRouter.parseRoute()?.view === 'cases') {
    guard(boot)()
  }
})()
