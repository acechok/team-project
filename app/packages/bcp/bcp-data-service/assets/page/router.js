/*
 * 页面路由器（L2）— /bcp 页的路径解析与路由构造，四页面共用。
 *
 * 唯一权威路由表见设计文档 §2.1（ROUTING-DESIGN-2026-11-06.md）：
 *   /bcp/cases                    → view=cases
 *   /bcp/cases/<caseId>           → view=case
 *   /bcp/cases/<caseId>/clues     → view=clues
 *   /bcp/cases/<caseId>/data      → view=data
 *   /bcp/cases/<caseId>/analysis  → view=analysis（非页面路由：app.js 客户端 302 回案件详情）
 *   /bcp/clues  /bcp/data         → 无案变体
 * 三处同构实现（改一处必改三处，注释互相引用）：
 *   服务端 → bcp-data-service/src/routes.ts ROUTE_TAIL_RE
 *   页面端 → 本文件 ROUTE_RE
 *   宿主端 → ui-forensics-nav/src/client/bridge.ts caseIdFromRoute
 *
 * 页面从 parseRoute() 的结果渲染，绝不读 ?view=（旧 view 链接只由服务端
 * 302 归一化；parseRoute 的 ?view= 回退分支仅是缓存旧页安全网）。
 * 依赖 app.js 先于本文件加载？不——本文件无依赖、先于 app.js 加载，
 * app.js 与四页面读取 window.BcpRouter。
 */

'use strict'

;(function () {
  /**
   * 路由语法（与 src/routes.ts 的 ROUTE_TAIL_RE 保持一致，交叉注释）：
   * pathname 按 `/bcp/` 前缀剥掉后的 tail 必须整体命中：
   *   cases | cases/<caseId> | cases/<caseId>/(clues|data|analysis) | clues | data
   * caseId 段不允许出现 `/` 且 ≤128 字符（服务端正则 [^/]{1,128} 同构保证）。
   */
  const ROUTE_RE = /^\/bcp\/(?:cases(?:\/([^/]+)(?:\/(clues|data|analysis))?)?|(clues)|(data))\/?$/u

  /** 宿主 window.location 形状（可测试注入）。 */
  const ROUTE_VIEWS = ['cases', 'case', 'clues', 'data', 'analysis']

  /**
   * 解析当前 URL 为路由对象。
   * @param {Location} [loc] - 默认 window.location；测试可注入。
   * @returns {undefined | {view:'cases'|'case'|'clues'|'data'|'analysis', caseId:string}}
   *   pathname 不命中路由语法时安全网回退读 ?view=（缓存旧页/直链裸 /bcp 时代
   *   的书签）；连 view= 都没有（真正的裸 /bcp）返回 undefined，app.js 走
   *   legacy boot。
   */
  function parseRoute(loc) {
    const where = loc || window.location
    const match = ROUTE_RE.exec(where.pathname)
    if (match !== null) {
      // cases（无段）→ view='cases'；cases/<id>(/leaf)? → view 按尾段或 'case'
      if (match[2] !== undefined) return { view: match[2], caseId: safeDecode(match[1]) }
      if (match[1] !== undefined) return { view: 'case', caseId: safeDecode(match[1]) }
      if (match[3] !== undefined) return { view: 'clues', caseId: '' }
      // `/bcp/clues` / `/bcp/data` 落到这里；`/bcp/cases` 归 'cases' 分支，必须在
      // 前面拦掉——否则案件管理页会被当成数据页渲染（案件列表打不开，全站废掉）。
      if (where.pathname.replace(/\/+$/u, '').endsWith('/bcp/cases')) {
        return { view: 'cases', caseId: '' }
      }
      return { view: 'data', caseId: '' }
    }
    // 缓存旧页安全网：pathname 不命中（如旧版书签 /bcp?view=… 落在同一文档）
    // 时回退读 query。新代码不得新增 ?view= 写入点（§9）。
    const legacy = new URLSearchParams(where.search).get('view')
    if (legacy === 'cases') return { view: 'cases', caseId: queryCase(where) }
    if (legacy === 'case') return { view: 'case', caseId: queryCase(where) }
    if (legacy === 'clues') return { view: 'clues', caseId: queryCase(where) }
    if (legacy === 'data') return { view: 'data', caseId: queryCase(where) }
    if (legacy === 'analysis') {
      // analysis 无 iframe 页（宿主原生会话承载）：独立页直达时客户端 302 落
      // 案件详情（§1.3），app.js 消费此路由对象。
      return { view: 'analysis', caseId: queryCase(where) }
    }
    return undefined
  }

  /** ?case= 读取（安全网分支用），空串兜底。 */
  function queryCase(where) {
    return new URLSearchParams(where.search).get('case') || ''
  }

  /** decodeURIComponent 失败（非法 % 序列）按原样返回，不让一个坏 id 炸掉 boot。 */
  function safeDecode(value) {
    try {
      return decodeURIComponent(value)
    } catch {
      return value
    }
  }

  /**
   * 从路径段解出 caseId；无案件路由返回 ''。
   * @param {string} path - pathname（如 /bcp/cases/case_abc/clues）。
   * @returns {string} caseId（decodeURIComponent 后），无段时空串。
   */
  function caseIdFromPath(path) {
    const match = ROUTE_RE.exec(path)
    if (match === null) return ''
    const raw = match[1]
    return raw === undefined ? '' : safeDecode(raw)
  }

  /** 路由键：它们已进路径，routeHref 继承 search 时必须剔除。 */
  const ROUTE_KEYS = ['view', 'case']

  /**
   * 构造路径形态 URL。与四页面旧习惯（整抄 location.search 再改键）一致：
   * 继承当前 search 中非路由键参数，调用方再用 params 增删子状态键
   * （task/session/module/record/tab/q/r…）。
   * @param {'cases'|'case'|'clues'|'data'|'analysis'} view - 目标视图。
   * @param {{caseId?: string, params?: URLSearchParams|Object}} [parts]
   *   caseId 一律 encodeURIComponent 写入（§9 路径段规则）；params 为要叠加的
   *   子状态（URLSearchParams 原样合并，普通对象跳过空值）。
   * @returns {string} 形如 /bcp/cases/<id>/data?task=… 的 URL（不含 origin）。
   */
  function routeHref(view, parts) {
    const options = parts || {}
    const id = options.caseId === undefined || options.caseId === null || String(options.caseId).length === 0
      ? ''
      : encodeURIComponent(String(options.caseId))
    let path
    switch (view) {
      case 'cases':
        path = '/bcp/cases'
        break
      case 'case':
        path = id.length > 0 ? `/bcp/cases/${id}` : '/bcp/cases'
        break
      case 'clues':
        path = id.length > 0 ? `/bcp/cases/${id}/clues` : '/bcp/clues'
        break
      case 'data':
        path = id.length > 0 ? `/bcp/cases/${id}/data` : '/bcp/data'
        break
      case 'analysis':
        // 非页面路由（§1.3）：构造它只发生在独立页 302 场景。
        path = id.length > 0 ? `/bcp/cases/${id}/analysis` : '/bcp/cases'
        break
      default:
        path = '/bcp/cases'
    }
    // 继承当前 search（非路由键），再叠加调用方的子状态键。
    const query = new URLSearchParams(window.location.search)
    for (const key of ROUTE_KEYS) query.delete(key)
    const extra = options.params
    if (extra instanceof URLSearchParams) {
      for (const [key, value] of extra) query.set(key, value)
    } else if (extra && typeof extra === 'object') {
      for (const [key, value] of Object.entries(extra)) {
        if (value === undefined || value === null || String(value).length === 0) continue
        query.set(key, String(value))
      }
    }
    const suffix = query.toString()
    return suffix.length > 0 ? `${path}?${suffix}` : path
  }

  /** 数据首绘完成后发（宿主 EmbeddedBcpPage 撤骨架的唯一信号）。 */
  function notifyReady() {
    if (window.parent === undefined || window.parent === window) return
    try {
      window.parent.postMessage({ type: 'bcp:ready' }, window.location.origin)
    } catch {
      // 跨域宿主：无宿主接听时页面照常工作（独立页 fallback 不受影响）。
    }
  }

  /**
   * boot 即发：宿主据此把侧栏高亮同步到 iframe 实际内容（后退/前进后内容
   * 与导航两层皮的缓解，§8 风险 1）。
   * @param {{view: string, caseId?: string}} route - parseRoute() 的结果。
   */
  function notifyNavigated(route) {
    if (!route || window.parent === undefined || window.parent === window) return
    try {
      window.parent.postMessage({
        type: 'bcp:navigated',
        view: ROUTE_VIEWS.includes(route.view) ? route.view : 'cases',
        caseId: route.caseId || undefined,
      }, window.location.origin)
    } catch {
      // 同上：尽力而为。
    }
  }

  window.BcpRouter = { parseRoute, routeHref, notifyReady, notifyNavigated, caseIdFromPath }
})()
