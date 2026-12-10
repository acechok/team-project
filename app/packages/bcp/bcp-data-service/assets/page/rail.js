/*
 * 独立页左侧导航栏（rail）— 三界面架构下常驻的那条边栏。
 *
 * 背景（2026-11-06）：案件列表 / 案件信息 / 数据研判 / 线索研判 已经拆成各自
 * 独立 URL 的整页视图（/bcp/cases、/bcp/cases/<id>…），不再寄生在宿主五栏
 * 外壳里。外壳自带的那条左栏随之消失，用户进了案件列表就再也回不到别处，
 * 只能靠页内按钮一步步退——所以这里补一条**只有独立页才画**的导航栏：
 *
 *   - 宿主内嵌（iframe）时本文件直接返回：宿主外壳自带左侧栏，再画一条就是
 *     双栏，而且两侧高亮会互相打架；
 *   - 侧栏不做客户端路由，只发整页跳转（<a href>），URL 仍是唯一状态源
 *     （刷新 / 新标签页 / 收藏 / 后退都成立）；
 *   - 当前案件一律取路由段（/bcp/cases/<id>），取不到再退 sessionStorage 的
 *     `bcp:lastCase`；案件列表里点选卡片时 cases.js 广播 `bcp:case-changed`，
 *     侧栏据此换目标，不会出现「选了新案、侧栏还指着旧案」；
 *   - 「AI 分析 / 图谱 / 报告 / 用户管理 / 模型配置」只存在于宿主外壳里，
 *     用 `/app?bcpPanel=<panel-id>[&bcpCase=<id>]` 深链过去——这是三界面架构里
 *     除案件页「AI 分析」之外唯一的跨界面跳转，与 case.js 的约定一致。
 *
 * 纯静态资源，无构建；加载于 index.html 末尾，早于各页脚本执行（同步），
 * 因此 body 的左侧留白不会晚一帧才有，页面不会先铺满再被挤窄。
 */

'use strict'

;(function () {
  // 宿主内嵌：外壳自带侧边栏，独立栏不画（见文件头）。
  if (window.parent && window.parent !== window) return

  const R = window.BcpRouter
  // router.js 没加载成功时宁可不画栏，也不能画一条指错地方的栏。
  if (!R) return

  const COLLAPSE_KEY = 'bcp:rail:collapsed'
  const CASE_KEY = 'bcp:lastCase'

  const svg = (body, size) => '<svg viewBox="0 0 24 24" width="' + (size || 17) + '" height="' + (size || 17)
    + '" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"'
    + ' aria-hidden="true">' + body + '</svg>'

  const ICON = {
    mark: svg('<path d="M12 3 4 7v10l8 4 8-4V7z"/><path d="m4 7 8 4 8-4M12 11v10"/>', 18),
    cases: svg('<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 10h18M8 5v5"/>'),
    info: svg('<rect x="3" y="4.5" width="18" height="15" rx="2"/><circle cx="9" cy="10" r="2"/>'
      + '<path d="M6.2 16c.7-1.5 1.7-2.2 2.8-2.2s2.1.7 2.8 2.2M14.5 9.5h4M14.5 13h4"/>'),
    data: svg('<ellipse cx="12" cy="6" rx="7" ry="3"/><path d="M5 6v6c0 1.66 3.13 3 7 3s7-1.34 7-3V6"/>'
      + '<path d="M5 12v6c0 1.66 3.13 3 7 3s7-1.34 7-3v-6"/>'),
    clues: svg('<path d="M12 3.5a6 6 0 0 0-3.6 10.8V17h7.2v-2.7A6 6 0 0 0 12 3.5Z"/><path d="M10 20h4"/>'),
    analysis: svg('<path d="m12 3 1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z"/>'
      + '<path d="m18 16 .6 1.9 1.9.6-1.9.6L18 21l-.6-1.9-1.9-.6 1.9-.6z"/>'),
    graph: svg('<circle cx="6" cy="7" r="2.4"/><circle cx="18" cy="8" r="2.4"/><circle cx="12" cy="17" r="2.4"/>'
      + '<path d="m8.2 8.6 2.6 6.2M15.9 9.8l-2.7 5M8.4 7.6h7.2"/>'),
    reports: svg('<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4M9 12h6M9 16h6"/>'),
    users: svg('<circle cx="9" cy="8" r="3"/><path d="M3.5 19.5c1.1-2.8 3.1-4.2 5.5-4.2s4.4 1.4 5.5 4.2"/>'
      + '<path d="M16 5.4a3 3 0 0 1 0 5.6M17.6 19.5c-.3-1.4-.8-2.5-1.4-3.4"/>'),
    models: svg('<rect x="8" y="8" width="8" height="8" rx="2"/><path d="M12 4v4M12 16v4M4 12h4M16 12h4"/>'),
    logout: svg('<path d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3"/><path d="m10 8-4 4 4 4M6 12h9"/>', 16),
    collapse: svg('<path d="m14 6-6 6 6 6"/>', 15),
    expand: svg('<path d="m10 6 6 6-6 6"/>', 15),
  }

  /** 宿主面板深链：keys 是本文件的面板别名，值是 ui-forensics-nav 的 panel id。 */
  const HOST_PANEL = {
    analysis: 'ai-analysis',
    graph: 'graph',
    reports: 'reports',
    users: 'user-management',
    models: 'model-config',
  }

  /** 导航项。needCase = 没有打开案件时不可点（置灰 + 提示）。 */
  const ITEMS = {
    cases: { label: '案件列表', icon: ICON.cases, kind: 'page', view: 'cases' },
    case: { label: '案件信息', icon: ICON.info, kind: 'page', view: 'case', needCase: true },
    data: { label: '数据', icon: ICON.data, kind: 'page', view: 'data', needCase: true },
    clues: { label: '线索库', icon: ICON.clues, kind: 'page', view: 'clues', needCase: true },
    analysis: { label: 'AI 分析', icon: ICON.analysis, kind: 'host', panel: 'analysis', needCase: true },
    graph: { label: '图谱', icon: ICON.graph, kind: 'host', panel: 'graph', needCase: true },
    reports: { label: '报告', icon: ICON.reports, kind: 'host', panel: 'reports' },
    users: { label: '用户管理', icon: ICON.users, kind: 'host', panel: 'users', admin: true },
    models: { label: '模型配置', icon: ICON.models, kind: 'host', panel: 'models', admin: true },
  }

  /**
   * 分组（2026-11-06 定稿，用户批注三轮后的信息架构）：
   *
   *   案件列表            一级页面，独立成条，不再和案件详情并排
   *   当前案件            打开案件后才出现——案件信息本身就是这个界面的主体，
   *                       数据 / 线索库 / AI 分析 / 图谱 / 报告 是它的功能模块
   *   系统（管理员）      用户管理与模型配置，不是业务功能，只有管理员可见
   *
   * group.needCase = 没有当前案件就整组不画（列表页只留「案件列表」和「系统」）。
   */
  const GROUPS = [
    { label: '', keys: ['cases'] },
    { label: '当前案件', keys: ['case', 'data', 'clues', 'analysis', 'graph', 'reports'], needCase: true },
    { label: '系统', keys: ['users', 'models'], admin: true },
  ]

  const qs = (selector) => document.querySelector(selector)

  /** 属性/文本转义（侧栏里只有枚举文案与后端用户名，仍按不可信处理）。 */
  function esc(value) {
    return String(value === undefined || value === null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;')
  }

  function readCase() {
    const route = R.parseRoute() || {}
    if (route.caseId) return route.caseId
    try {
      return sessionStorage.getItem(CASE_KEY) || ''
    } catch {
      return ''
    }
  }

  let caseId = readCase()
  let isAdmin = false
  let collapsed = false
  try {
    collapsed = localStorage.getItem(COLLAPSE_KEY) === '1'
  } catch {
    collapsed = false
  }
  // 窄屏默认收起（图标栏），宽屏恢复用户上次的选择。
  if (window.innerWidth < 1024) collapsed = true

  /** 目标 URL：页面项走 router.js 的路径构造，外壳项走 /app?bcpPanel= 深链。 */
  function hrefOf(key) {
    const item = ITEMS[key]
    if (item.kind === 'page') {
      return R.routeHref(item.view, { caseId: caseId.length > 0 ? caseId : undefined })
    }
    const search = new URLSearchParams()
    if (caseId.length > 0) search.set('bcpCase', caseId)
    search.set('bcpPanel', HOST_PANEL[item.panel])
    // 外壳有自己的路径 `/app`：根路径 `/` 是入口，只会跳回案件列表。
    return '/app?' + search.toString()
  }

  function itemHtml(key, active) {
    const item = ITEMS[key]
    const off = item.needCase === true && caseId.length === 0
    const cls = 'rr-item' + (key === active ? ' active' : '') + (off ? ' off' : '')
    // 收起态只留图标，名字靠 title 悬停补；置灰项始终说明原因。
    const title = off ? ' title="先在案件列表打开一个案件"' : (collapsed ? ' title="' + esc(item.label) + '"' : '')
    const inner = item.icon + '<span class="rr-label">' + esc(item.label) + '</span>'
    if (off) return '<span class="' + cls + '"' + title + ' aria-disabled="true">' + inner + '</span>'
    return '<a class="' + cls + '" href="' + esc(hrefOf(key)) + '"' + title
      + (key === active ? ' aria-current="page"' : '') + '>' + inner + '</a>'
  }

  function render() {
    const route = R.parseRoute()
    const active = route && route.view ? route.view : 'cases'
    const parts = []
    for (const group of GROUPS) {
      // 没有打开案件时「当前案件」整组不画：这些模块属于案件界面，
      // 在列表页上列一堆点不动的灰条只会碍事。
      if (group.needCase === true && caseId.length === 0) continue
      // 非管理员不画系统组（后端也会 403，这里只是不摆死按钮）。
      if (group.admin === true && !isAdmin) continue
      const keys = group.keys.filter((key) => !(ITEMS[key].admin === true && !isAdmin))
      if (keys.length === 0) continue
      if (group.label.length > 0) parts.push('<div class="rr-group">' + esc(group.label) + '</div>')
      for (const key of keys) parts.push(itemHtml(key, active))
    }
    qs('#rrNav').innerHTML = parts.join('')
  }

  function setCollapsed(next) {
    collapsed = next
    document.body.dataset.rail = next ? 'collapsed' : 'open'
    const button = qs('#rrCollapse')
    button.innerHTML = next ? ICON.expand : ICON.collapse
    button.title = next ? '展开侧边栏' : '收起侧边栏'
    button.setAttribute('aria-label', button.title)
    button.setAttribute('aria-expanded', next ? 'false' : 'true')
    try {
      localStorage.setItem(COLLAPSE_KEY, next ? '1' : '0')
    } catch {
      // Private mode: 只影响下次进入的默认状态。
    }
    // 收起态下 title 要补/撤，重画一次最省事。
    render()
  }

  function buildShell() {
    const aside = document.createElement('aside')
    aside.className = 'bcp-rail'
    aside.id = 'bcpRail'
    aside.setAttribute('aria-label', '主导航')
    aside.innerHTML =
      '<div class="rr-head">'
      + '<a class="rr-brand" href="/bcp/cases" title="案件列表">'
      + '<span class="rr-mark"><img src="/bcp/logo.png" alt="" aria-hidden="true" draggable="false"></span>'
      + '<span class="rr-brand-txt"><b>鉴微<i class="rr-ver" id="rrVerHead" title="系统版本"></i></b><i>鉴微知著 · 数证求真</i></span>'
      + '</a>'
      + '<button class="rr-collapse" id="rrCollapse" type="button"></button>'
      + '</div>'
      + '<nav class="rr-nav" id="rrNav"></nav>'
      + '<div class="rr-foot">'
      + '<div class="rr-user">'
      + '<span class="rr-avatar" id="rrAvatar" aria-hidden="true">·</span>'
      + '<span class="rr-user-meta"><b id="rrName">未登录</b><i id="rrRole"></i><i class="rr-ver" id="rrVer" title="系统版本"></i></span>'
      + '</div>'
      + '<button class="rr-logout" id="rrLogout" type="button" title="退出登录" aria-label="退出登录">'
      + ICON.logout + '</button>'
      + '</div>'
    document.body.appendChild(aside)
    // 页面内容整体右移——body 是 border-box + 100vw，padding-left 直接让
    // #app 的 100% 宽度落在剩余空间里，各页的 height:100% 不受影响。
    document.body.classList.add('bcp-rail-on')

    qs('#rrCollapse').addEventListener('click', () => setCollapsed(!collapsed))
    qs('#rrLogout').addEventListener('click', logout)
    setCollapsed(collapsed)
  }

  async function logout() {
    const button = qs('#rrLogout')
    button.disabled = true
    try {
      await fetch('/bcp/api/auth/logout', {
        method: 'POST',
        headers: { accept: 'application/json' },
      })
    } catch {
      // 网络失败也照常回登录页：cookie 由服务端清，最坏是这次没清掉。
    }
    // 登出即清本系统全部快照/记忆（防线另一半：登录侧 proceed() 也会兜底
    // 清一次）。防止同一浏览器换账号登录后，首帧看到上一账号的数据快照。
    try {
      const dead = []
      for (let i = 0; i < sessionStorage.length; i++) {
        const k = sessionStorage.key(i)
        if (k && k.startsWith('bcp:')) dead.push(k)
      }
      dead.forEach((k) => sessionStorage.removeItem(k))
      ;['bcp:clueQ', 'bcp:moneyQ', 'bcp:chainQ', 'bcp:lastDir'].forEach((k) => localStorage.removeItem(k))
    } catch { /* storage 不可用：跳过 */ }
    location.replace('/bcp/login')
  }

  /** 侧栏底部登录身份：/bcp/api/auth/me 决定管理员可见项与显示名。 */
  async function loadUser() {
    try {
      const response = await fetch('/bcp/api/auth/me', { headers: { accept: 'application/json' } })
      if (!response.ok) return
      const payload = await response.json()
      const user = payload && payload.user
      if (!user) return
      isAdmin = user.role === 'admin'
      const name = String(user.username || '—')
      qs('#rrName').textContent = name
      qs('#rrRole').textContent = isAdmin ? '管理员' : '取证人员'
      qs('#rrAvatar').textContent = name.slice(0, 1).toUpperCase()
      render()
    } catch {
      // 未登录时整窗会被 302 到 login，这里失败不需要额外提示。
    }
  }

  /** 版本号（与登录页同源：/bcp/api/version）。失败静默——不占位就不显示。 */
  async function loadVersion() {
    try {
      const response = await fetch('/bcp/api/version', { headers: { accept: 'application/json' } })
      if (!response.ok) return
      const payload = await response.json()
      const v = payload && payload.version
      if (v) {
        // 品牌行右上角是主展示位；底部身份行保留一份（收起态可见）。
        const head = qs('#rrVerHead')
        if (head) head.textContent = 'v' + v
        qs('#rrVer').textContent = 'v' + v
      }
    } catch {
      // 网络失败不提示：版本号是辅助信息。
    }
  }

  buildShell()

  // 案件列表里点选卡片 / 删除案件：侧栏的「案件信息·数据研判·线索研判」
  // 换到新目标，避免点了 A 案却把侧栏带向 B 案。
  window.addEventListener('bcp:case-changed', (event) => {
    const next = event && event.detail ? event.detail.caseId : undefined
    if (typeof next !== 'string') return
    caseId = next
    render()
  })

  loadUser()
  loadVersion()
})()
