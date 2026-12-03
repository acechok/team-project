/*
 * 未登录跳转 — 多用户改造的前端半边。
 * 未登录（或待强制改密）时不再原地渲染登录卡片——本页面通常生在宿主外壳的
 * iframe 里，原地渲染会把登录表单嵌进宿主界面。这里改为整窗跳转独立的
 * /bcp/login 页（top 脱壳，iframe 内同源也允许），登录完成后回跳宿主壳。
 * 管理台（用户与模型管理）已升级为宿主侧边栏模块（2026-11-01），本文件
 * 不再挂任何管理入口。
 *
 * Loaded after app.js, which supplies `api` / `guard` / `esc` / `toast`.
 */

'use strict'

;(function () {
  /** 当前登录用户；null = 未登录，undefined = 探测中。 */
  let me = undefined

  /** GET auth/me：把登录态落到 me。永不 throw。 */
  async function probeSession() {
    try {
      const response = await fetch('/bcp/api/auth/me', { headers: { accept: 'application/json' } })
      if (response.status === 401) {
        me = null
        return
      }
      const payload = await response.json().catch(() => ({}))
      me = (payload && payload.user) || null
    } catch {
      me = null
    }
  }

  /* ── 未登录跳转 ─────────────────────────────────────────────────────── */

  /**
   * 未登录/待改密：整窗跳独立登录页，登录后回 next。next 必须取宿主壳
   * （top）地址而不是 iframe 自身地址——裸 /bcp 页没有宿主外壳，rail 和
   * 功能入口不在渲染树里，登录后落回去就是「壳外孤儿页」。top 就是 self
   * （独立打开本页）时保持原行为。同源 iframe 允许读 top；跨源读失败按
   * 独立页处理。
   */
  function gotoLogin() {
    let next = null
    try {
      if (window.top && window.top !== window) {
        next = window.top.location.pathname + window.top.location.search + window.top.location.hash
      }
    } catch {
      // top 跨源不可读（理论不同源才发生）：按独立页处理。
    }
    if (!next) next = location.pathname + location.search + location.hash
    const url = '/bcp/login?next=' + encodeURIComponent(next)
    try {
      const target = window.top && window.top !== window ? window.top : window
      target.location.href = url
    } catch {
      // top 跳转被拒（理论不同源才发生）：退回自身窗口。
      window.location.href = url
    }
  }

  /* ── 接管启动 ─────────────────────────────────────────────────────────── */

  // 供 app.js 的 api() 在收到 401 时调用：会话空闲过期（2 小时无操作）发生
  // 在页面停留期间，启动探测早就跑过了，只能由业务请求的 401 触发跳转。
  window.__bcpGotoLogin = gotoLogin

  /**
   * 探测登录态：未登录（或待强制改密）整窗跳 /bcp/login。已登录时无事可
   * 做——管理台在宿主侧边栏，页面只负责业务。
   */
  guard(function () {
    return probeSession().then(function () {
      if (me === null || me.must_change_password) {
        gotoLogin()
      }
    })
  })()
})()
