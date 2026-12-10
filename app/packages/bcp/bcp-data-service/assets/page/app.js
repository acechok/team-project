/*
 * 证据数据中心 page behaviour for 电子数据分析系统.
 * 界面复刻「盘古石 HTML 报告」双栏风格：左侧导航树，右侧内容区；
 * 点击数据（表格行 / 聊天气泡 / 检索命中 / 线索引用）均在右侧内容区
 * 内联展示记录详情，不新开页面。Plain DOM, no framework, no build step —
 * the page is package content served by the Host.
 */

'use strict'

const PAGE_SIZE = 100
const CHAT_PAGE_SIZE = 100
const SEARCH_LIMIT = 200
const CLUE_LIMIT = 200

const FAMILY_ORDER = ['chat', 'basic', 'ecommerce', 'browser', 'documents', 'other']
const FAMILY_LABELS = {
  chat: '聊天消息',
  basic: '基本信息',
  ecommerce: '电子商务',
  browser: '浏览器',
  documents: '文档笔录',
  other: '其他数据',
}
const FAMILY_COLORS = {
  chat: '#2f6fed',
  basic: '#1b7f3b',
  ecommerce: '#d97706',
  browser: '#6d28d9',
  documents: '#0e7490',
  other: '#64748b',
}
const FAMILY_MARKS = {
  chat: '聊',
  basic: '基',
  ecommerce: '商',
  browser: '览',
  documents: '文',
  other: '其',
}
const FAMILY_ICONS = {
  chat: 'chat',
  basic: 'note',
  ecommerce: 'shop',
  browser: 'apps',
  documents: 'note',
  other: 'folder',
}

const CLUE_STATUS_LABELS = { draft: '待核实', confirmed: '已确认', rejected: '已排除' }
const CONFIDENCE_LABELS = { strong: '高可信', cross: '间接可信', pending: '待补证' }
const NODE_KIND_LABELS = { person: '人员', place: '地点', time: '时间', action: '行为' }

const state = {
  taskId: '',
  // Conversation the host embedded this page for; empty when opened standalone.
  sessionId: new URLSearchParams(location.search).get('session') || '',
  boundTask: '',
  tasks: [],
  modules: [],
  platforms: [],
  platform: null,
  conversations: [],
  module: null,
  columns: [],
  records: [],
  cursors: [''],
  pageIndex: 0,
  nextCursor: null,
  highlightId: '',
  conversation: null,
  chat: [],
  chatTotal: 0,
  chatPage: 1,
  chatLimit: CHAT_PAGE_SIZE,
  chatAnchor: '',
  searchQuery: '',
  hits: [],
  hitTotal: 0,
  detail: null,
  clues: [],
  clueTotal: 0,
  clueStatus: '',
  clueKeyword: '',
  chains: [],
  chainTotal: 0,
  // tree / navigation
  openIds: new Set(),
  selectedId: '',
  navQuery: '',
  backStack: [],
}

let nodeById = {}
let childrenOf = {}
let rootNodes = []
let treeNodes = []

const $ = (selector, root) => (root || document).querySelector(selector)
const $$ = (selector, root) => Array.from((root || document).querySelectorAll(selector))

/* ── plumbing ─────────────────────────────────────────────────────────── */

function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

/* ── letter avatars (template style) ──────────────────────────────────── */

const AVATAR_COLORS = ['#3b82f6', '#10b981', '#f59e0b', '#8b5cf6', '#ef4444', '#06b6d4', '#ec4899', '#84cc16']
function hashCode(s) { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return Math.abs(h) }
function avatarSVG(name, size) {
  size = size || 32
  const n = String(name || '?').trim() || '?'
  const c = AVATAR_COLORS[hashCode(n) % AVATAR_COLORS.length]
  const ch = n.replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '').slice(0, 1) || '?'
  const fs = size <= 24 ? 12 : 15
  return '<svg class="avatar" width="' + size + '" height="' + size + '" viewBox="0 0 32 32" xmlns="http://www.w3.org/2000/svg">'
    + '<rect width="32" height="32" rx="6" fill="' + c + '" opacity="0.14"/>'
    + '<text x="16" y="' + (16 + fs * 0.36) + '" text-anchor="middle" font-size="' + fs + '" font-weight="600" fill="' + c + '">' + esc(ch) + '</text></svg>'
}

function formatNumber(value) {
  const number = Number(value)
  return Number.isFinite(number) ? number.toLocaleString('zh-CN') : '0'
}

function encode(value) {
  return encodeURIComponent(value)
}

let toastTimer = 0
/**
 * 右下提示。kind: 'ok' | 'err' | undefined（中性）。
 * 带 kind 时前置一枚状态图标并滑入；无 kind 保持纯文字中性样式。
 */
function toast(message, kind) {
  const node = $('#toast')
  const icon = kind === 'ok'
    ? '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4.5 12.5 5 5 10-11"/></svg>'
    : kind === 'err'
      ? '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9.2"/><path d="M12 7.5v5.5"/><path d="M12 16.4v.4"/></svg>'
      : ''
  node.innerHTML = icon
    ? '<span class="toast-ico ' + (kind === 'ok' ? 'ok' : 'err') + '">' + icon + '</span><span class="toast-msg"></span>'
    : ''
  const msg = node.querySelector('.toast-msg')
  if (msg) msg.textContent = message
  else node.textContent = message
  node.classList.toggle('kind', Boolean(kind))
  node.classList.remove('hidden', 'off')
  // 重置滑入动画：连续 toast 也每次都动。
  node.classList.remove('toast-in')
  void node.offsetWidth
  node.classList.add('toast-in')
  window.clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => node.classList.add('off'), 3600)
}

function guard(fn) {
  return async (...args) => {
    try {
      await fn(...args)
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error))
    }
  }
}

/**
 * Read cache. Every page here re-reads the same handful of endpoints while the
 * analyst clicks around — the case list on each tab, the module tree on each
 * package, the same clue page after a filter round-trip — and each read costs a
 * Host round trip plus JSON parsing of up to half a megabyte. A short TTL keeps
 * the answer honest (a write clears the whole cache) while making the repeats
 * free; `inFlight` collapses the identical requests a page fires in one paint
 * (the same clue page requested twice for "this run" and "the library").
 */
const API_TTL_MS = 8000
const apiCache = new Map()
const inFlight = new Map()

/** Drop every cached read; called after any write so the next paint is fresh. */
function apiBust() {
  apiCache.clear()
}

/* ── P3 跨页快照 ────────────────────────────────────────────────────────────
 * 整页跳转（案件列表 ↔ 案件详情 ↔ 数据浏览）会销毁整个 document：内存里的
 * apiCache 随之清零，回来时四段请求重新走一遍 RTT。把最近一次渲染用的数据
 * 写进 sessionStorage，回来时先按快照直出首帧（TTL 内才可用），后台照常
 * revalidate——真相永远以网络为准，快照只负责「先画」。
 *
 * 隔离约束（20 号 §2 P3）：key 必须绑定当前用户（bcp:crossPage:<user>:…），
 * 同一浏览器换账号登录读不到别人的快照；登录/登出侧已有 purgeSessionResidue
 * 双保险，这里再加一层 key 隔离。
 * 隐私模式写不进 sessionStorage：快照退化为「无」，行为与改造前一致。
 */
const BCP_SNAP_TTL_MS = 8000

window.BcpSnap = {
  /** 当前用户名（probeAdmin/loadUser 探到身份时写入）；空 = 未探到，不落快照。 */
  user: '',
  /** 存快照。data 必须是可 JSON 的纯数据；失败静默（隐私模式）。 */
  save(key, data) {
    if (!window.BcpSnap.user) return
    try {
      sessionStorage.setItem('bcp:crossPage:' + window.BcpSnap.user + ':' + key,
        JSON.stringify({ at: Date.now(), data }))
    } catch {
      // 隐私模式 / 容量满：没有快照而已。
    }
  },
  /** 取快照：TTL 内才返回数据，超龄/损坏/换用户键位不存在 → null。 */
  load(key, maxAgeMs = BCP_SNAP_TTL_MS) {
    if (!window.BcpSnap.user) return null
    try {
      const raw = sessionStorage.getItem('bcp:crossPage:' + window.BcpSnap.user + ':' + key)
      if (!raw) return null
      const wrap = JSON.parse(raw)
      if (!wrap || typeof wrap !== 'object' || typeof wrap.at !== 'number') return null
      if (Date.now() - wrap.at > maxAgeMs) return null
      return wrap.data
    } catch {
      return null
    }
  },
}

/**
 * GET a BCP endpoint.
 *
 * @param init.fresh - bypass the 8s read cache. Only for endpoints whose whole
 *   point is "the value right now" (an import in progress); a normal list read
 *   is fine with the cache and would only get slower without it.
 */
async function api(name, params = {}, init = undefined) {
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || String(value).length === 0) continue
    query.set(key, String(value))
  }
  const suffix = query.toString()
  const url = `/bcp/api/${name}${suffix ? `?${suffix}` : ''}`
  const method = String((init && init.method) || 'GET').toUpperCase()
  const readable = method === 'GET'
  const fresh = Boolean(init && init.fresh)
  // `fresh` is ours, not a RequestInit field: don't leak it into fetch().
  const requestInit = init && init.fresh ? { ...init, fresh: undefined } : init
  if (readable && !fresh) {
    const hit = apiCache.get(url)
    if (hit !== undefined && Date.now() - hit.at < API_TTL_MS) return hit.payload
    const pending = inFlight.get(url)
    if (pending !== undefined) return pending
  } else if (!readable) {
    // A write invalidates every read: the pages below all render from these
    // lists, and a stale one after "确认线索" would silently undo the action.
    apiBust()
  }
  const request = (async () => {
    try {
      const response = await fetch(url, requestInit)
      // 会话空闲过期（2 小时无操作）通常在页面停留期间发生：启动时的
      // auth/me 探测早跑过了，只有业务请求的 401 能发现，这里交给 auth.js
      // 暴露的整窗跳转（next 取宿主壳地址，登录后回得来）。
      if (response.status === 401) {
        apiBust()
        if (typeof window.__bcpGotoLogin === 'function') window.__bcpGotoLogin()
      }
      let payload = {}
      try {
        payload = await response.json()
      } catch {
        payload = {}
      }
      if (!response.ok || (payload && payload.error)) {
        // error 既可能是结构化 {code,message}（宿主统一信封），也可能是旧版
        // bridge 的裸字符串 + detail（如 chat-summary 的 llm_failed）——两种
        // 形态都要拿到人话，而不是回退成「请求失败（HTTP 200）」。
        const err = payload && payload.error
        const msg = (err && typeof err === 'object' && err.message)
          || (err && typeof err === 'string' && payload.detail)
          || (err && typeof err === 'string' ? err : '')
          || `请求失败（HTTP ${response.status}）`
        throw new Error(msg)
      }
      if (readable && !fresh) apiCache.set(url, { at: Date.now(), payload })
      return payload
    } finally {
      if (readable && !fresh) inFlight.delete(url)
    }
  })()
  if (readable && !fresh) inFlight.set(url, request)
  return request
}

function moduleLabel(moduleCode) {
  const found = state.modules.find((item) => item.module_code === moduleCode)
  return found ? found.label : moduleCode
}

function moduleFamily(moduleCode) {
  const found = state.modules.find((item) => item.module_code === moduleCode)
  const family = found && found.family
  return FAMILY_ORDER.includes(family) ? family : 'other'
}

function markSnippet(container, text, query) {
  const needle = String(query || '')
  if (needle.length === 0) {
    container.textContent = text
    return
  }
  const haystack = String(text)
  const lowerText = haystack.toLowerCase()
  const lowerNeedle = needle.toLowerCase()
  let at = 0
  while (at < haystack.length) {
    const found = lowerText.indexOf(lowerNeedle, at)
    if (found === -1) break
    if (found > at) container.appendChild(document.createTextNode(haystack.slice(at, found)))
    container.appendChild(el('mark', '', haystack.slice(found, found + needle.length)))
    at = found + needle.length
  }
  if (at < haystack.length) container.appendChild(document.createTextNode(haystack.slice(at)))
}

/* ── icons (template style) ───────────────────────────────────────────── */

const I = (p, size = 16) => '<svg viewBox="0 0 24 24" width="' + size + '" height="' + size + '" fill="currentColor" aria-hidden="true">' + p + '</svg>'
const ICONS = {
  logo: '<svg class="lp-logo" viewBox="0 0 48 48" aria-hidden="true"><defs><linearGradient id="lg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#38bdf8"/><stop offset="1" stop-color="#2563eb"/></linearGradient></defs><path d="M24 2 44 13v22L24 46 4 35V13z" fill="url(#lg)"/><path d="M24 6 40 15v18L24 42 8 33V15z" fill="#fff" opacity=".92"/><rect x="21" y="14" width="6" height="20" rx="2.4" fill="#2563eb"/><rect x="14" y="21" width="20" height="6" rx="2.4" fill="#38bdf8"/></svg>',
  chevron: I('<path d="M8.59 16.59 13.17 12 8.59 7.41 10 6l6 6-6 6z"/>'),
  chevronL: I('<path d="M15.41 16.59 10.83 12l4.58-4.59L14 6l-6 6 6 6z"/>'),
  search: I('<path d="M15.5 14h-.79l-.28-.27a6.5 6.5 0 1 0-.7.7l.27.28v.79l5 4.99L20.49 19zm-6 0A4.5 4.5 0 1 1 14 9.5 4.5 4.5 0 0 1 9.5 14"/>'),
  plus: I('<path d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6z"/>'),
  refresh: I('<path d="M17.65 6.35A7.96 7.96 0 0 0 12 4a8 8 0 1 0 7.73 10h-2.08A6 6 0 1 1 12 6c1.66 0 3.14.69 4.22 1.78L13 11h7V4z"/>'),
  expandAll: I('<path d="M20 12l-1.41-1.41L13 16.17V4h-2v12.17l-5.58-5.59L4 12l8 8z"/>'),
  collapseAll: I('<path d="M20 12l-1.41-1.41L13 16.17V4h-2v12.17l-5.58-5.59L4 12l8 8z" transform="rotate(180 12 12)"/>'),
  arrowUp: I('<path d="M12 4l-8 8h5v8h6v-8h5z"/>'),
  folder: I('<path d="M10 4H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-8z"/>'),
  grid: I('<path d="M3 3h8v8H3zm10 0h8v8h-8zM3 13h8v8H3zm10 0h8v8h-8z"/>'),
  person: I('<path d="M12 12a4 4 0 1 0-4-4 4 4 0 0 0 4 4m0 2c-3.31 0-8 1.69-8 4v2h16v-2c0-2.31-4.69-4-8-4"/>'),
  location: I('<path d="M12 2a7 7 0 0 0-7 7c0 5.25 7 13 7 13s7-7.75 7-13a7 7 0 0 0-7-7m0 9.5A2.5 2.5 0 1 1 14.5 9 2.5 2.5 0 0 1 12 11.5"/>'),
  note: I('<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zm2 16H8v-2h8zm0-4H8v-2h8zm-3-5V3.5L18.5 9z"/>'),
  chat: I('<path d="M20 2H4a2 2 0 0 0-2 2v18l4-4h14a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2M8 11a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3m4 0a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3m4 0a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3"/>'),
  wechat: I('<path d="M8.7 3C4.9 3 1.8 5.6 1.8 8.8c0 1.8 1 3.5 2.6 4.6l-.7 2.1 2.4-1.2c.8.2 1.6.4 2.6.4h.4a5.6 5.6 0 0 1-.2-1.5c0-3.2 3.1-5.8 6.9-5.8h.4C15.7 4.8 12.5 3 8.7 3M6.4 7.6a1 1 0 1 1 0-2 1 1 0 0 1 0 2m4.6 0a1 1 0 1 1 0-2 1 1 0 0 1 0 2M22.2 13.6c0-2.7-2.7-4.9-6-4.9s-6 2.2-6 4.9 2.7 4.9 6 4.9c.7 0 1.4-.1 2-.3l2 1-.5-1.7c1.5-.9 2.5-2.3 2.5-3.9m-8-.8a.9.9 0 1 1 0-1.7.9.9 0 0 1 0 1.7m4 0a.9.9 0 1 1 0-1.7.9.9 0 0 1 0 1.7"/>'),
  star: I('<path d="m12 17.27 6.18 3.73-1.64-7.03L22 9.24l-7.19-.61L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21z"/>'),
  link: I('<path d="M3.9 12a5 5 0 0 1 5-5h3v-2h-3A7 7 0 0 0 1.9 12a7 7 0 0 0 7 7h3v-2h-3a5 5 0 0 1-5-5m7-1h4a5 5 0 0 1 0 10h-4v-2h4a3 3 0 0 1 0-6h-4zm-2-6v2h4a3 3 0 0 1 0 6h-4v2h4a5 5 0 0 0 0-10z"/>'),
  file: I('<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zm4 18H6V4h7v5h5z"/>'),
  shop: I('<path d="M7 18a2 2 0 1 0 4 0 2 2 0 0 0-4 0m6 0a2 2 0 1 0 4 0 2 2 0 0 0-4 0M7.2 14h9.6l1.8-8H5.4zM4 2h2l.8 4H21l-2 8H7z" transform="scale(.9) translate(1,1)"/>'),
  apps: I('<path d="M4 8h4V4H4zm6 12h4v-4h-4zm-6 0h4v-4H4zm0-6h4v-4H4zm6 0h4v-4h-4zm6 6h4v-4h-4zm0-6h4v-4h-4z"/>'),
}

function iconColor(icon) {
  const map = { grid: '#6366f1', folder: '#f59e0b', note: '#eab308', chat: '#0ea5e9', wechat: '#07c160', star: '#f59e0b', link: '#6366f1', file: '#64748b', shop: '#f43f5e', apps: '#64748b', person: '#10b981', location: '#f97316' }
  return map[icon] || 'var(--text-tertiary)'
}

/* ── layout skeleton (template style) ─────────────────────────────────── */

function renderApp() {
  $('#app').innerHTML =
    '<div class="left-panel" id="leftPanel">'
    + '<div class="lp-header">'
    + '<div class="lp-brand">'
    + '<span class="lp-mark"><img src="/bcp/logo.png" alt="" aria-hidden="true" draggable="false"></span>'
    + '<div><div class="lp-title">鉴微</div>'
    + '<div class="lp-sub">鉴微知著 · 数证求真</div></div></div>'
    + '<div class="lp-task">'
    + '<select id="task-select"></select>'
    + '<button class="icon-btn" id="btnImport" type="button" title="导入检材">' + ICONS.plus + '</button>'
    + '</div>'
    + '<div id="task-progress" class="lp-progress hidden">'
    + '<div class="progress-track"><div id="progress-fill" class="progress-fill" style="width:0%"></div></div>'
    + '<span id="task-meta" class="muted"></span>'
    + '</div>'
    + '<div id="bindState" class="bind-state"></div>'
    + '<div class="lp-tools">'
    + '<div class="lp-search">'
    + '<span class="search-ico">' + ICONS.search + '</span>'
    + '<input id="navSearch" type="text" placeholder="搜索节点..." aria-label="搜索节点">'
    + '</div>'
    + '<button class="icon-btn" id="btnExpandAll" type="button" title="全部展开">' + ICONS.expandAll + '</button>'
    + '<button class="icon-btn" id="btnCollapseAll" type="button" title="全部折叠">' + ICONS.collapseAll + '</button>'
    + '</div>'
    + '</div>'
    + '<div class="lp-tree" id="navTree"></div>'
    + '</div>'
    + '<div class="split-pane-splitter" id="splitter" role="separator" aria-orientation="vertical"></div>'
    + '<div class="right-panel" id="rightPanel">'
    + '<div class="rp-topbar">'
    + '<button class="sq-btn" id="btnOverview" type="button" title="案件总览">' + ICONS.grid + '</button>'
    + '<div class="rp-search">'
    + '<div class="box"><input id="tblSearch" type="text" placeholder="关键词检索（跨模块，Enter 搜索）" aria-label="检索"></div>'
    + '<button class="sq-btn" id="btnSearch" type="button" title="搜索">' + ICONS.search + '</button>'
    + '</div>'
    + '</div>'
    + '<div class="rp-body" id="rpBody"><div class="empty-tip">选择检材后，点击左侧节点查看数据</div></div>'
    + '</div>'
  $('#backTop').innerHTML = ICONS.arrowUp
}

/* ── navigation tree ──────────────────────────────────────────────────── */

function buildNodes() {
  const nodes = []
  const sumCount = (list, key) => list.reduce((s, m) => s + Number(m[key] || 0), 0)
  nodes.push({ id: 'overview', pid: '', name: '案件总览', icon: 'grid', open: true, count: 0, deleted: 0, viewType: 'overview' })

  if (state.modules.length) {
    for (const family of FAMILY_ORDER) {
      const list = state.modules.filter((m) => moduleFamily(m.module_code) === family)
      if (list.length === 0) continue
      list.sort((a, b) => b.record_count - a.record_count)
      const fid = 'fam:' + family
      nodes.push({
        id: fid, pid: '', name: FAMILY_LABELS[family] || family, icon: FAMILY_ICONS[family] || 'folder',
        open: true, count: sumCount(list, 'record_count'), deleted: sumCount(list, 'deleted_count'), viewType: null,
      })
      for (const m of list) {
        nodes.push({
          id: 'mod:' + m.module_code, pid: fid, name: m.label, icon: FAMILY_ICONS[family] || 'folder',
          count: Number(m.record_count) || 0, deleted: Number(m.deleted_count) || 0,
          viewType: 'table', module_code: m.module_code,
        })
      }
    }
  }

  if (state.platforms.length) {
    const total = state.platforms.reduce((s, p) => s + (Number(p.total_messages) || 0), 0)
    nodes.push({ id: 'chatroot', pid: '', name: '聊天记录', icon: 'chat', open: true, count: total, deleted: 0, viewType: null })
    for (const p of state.platforms) {
      nodes.push({
        id: 'plat:' + p.app_code, pid: 'chatroot', name: p.app_name || p.app_code, icon: 'wechat',
        count: Number(p.total_messages) || 0, deleted: 0, viewType: 'platform', app_code: p.app_code,
      })
    }
  }

  nodes.push({ id: 'research', pid: '', name: '研判结果', icon: 'note', open: true, count: 0, deleted: 0, viewType: null })
  nodes.push({ id: 'r:clues', pid: 'research', name: '线索库', icon: 'star', count: 0, deleted: 0, viewType: 'clues' })
  nodes.push({ id: 'r:chains', pid: 'research', name: '事件链', icon: 'link', count: 0, deleted: 0, viewType: 'chains' })
  nodes.push({ id: 'r:report', pid: 'research', name: '分析报告', icon: 'file', count: 0, deleted: 0, viewType: 'report' })
  return nodes
}

function rebuildTree() {
  nodeById = {}
  childrenOf = {}
  state.openIds.clear()
  treeNodes = buildNodes()
  treeNodes.forEach((n) => {
    nodeById[n.id] = n
    ;(childrenOf[n.pid] = childrenOf[n.pid] || []).push(n)
    if (n.open) state.openIds.add(n.id)
  })
  rootNodes = childrenOf[''] || []
  renderTree()
}

function visibleNodes() {
  const q = state.navQuery.trim()
  if (!q) return null
  const set = new Set()
  treeNodes.forEach((n) => {
    if (n.name && n.name.toLowerCase().includes(q.toLowerCase())) {
      set.add(n.id)
      let p = n.pid
      while (p && nodeById[p]) { set.add(p); p = nodeById[p].pid }
    }
  })
  return set
}

function hl(name) {
  const q = state.navQuery.trim()
  const n = esc(name)
  if (!q) return n
  const i = name.toLowerCase().indexOf(q.toLowerCase())
  if (i < 0) return n
  return esc(name.slice(0, i)) + '<mark>' + esc(name.slice(i, i + q.length)) + '</mark>' + esc(name.slice(i + q.length))
}

function renderTree() {
  const wrap = $('#navTree')
  const vis = visibleNodes()
  if (vis && vis.size === 0) {
    wrap.innerHTML = '<div class="tree-empty">未找到匹配节点</div>'
    return
  }
  let html = ''
  const walk = (nodes, depth) => {
    nodes.forEach((n) => {
      if (vis && !vis.has(n.id) && !(childrenOf[n.id] || []).some((c) => vis.has(c.id))) return
      const kids = childrenOf[n.id] || []
      const hasKids = kids.length > 0
      const open = vis ? true : state.openIds.has(n.id)
      const sel = state.selectedId === n.id
      const countHtml = (n.count > 0 || n.deleted > 0)
        ? '<span class="tree-count">(' + formatNumber(n.count) + (n.deleted > 0 ? '/<span class="del">' + formatNumber(n.deleted) + '</span>' : '') + ')</span>'
        : ''
      html += '<div class="tree-row' + (sel ? ' selected' : '') + '" data-id="' + esc(n.id) + '" style="padding-left:' + (depth * 16 + 4) + 'px" role="treeitem" aria-selected="' + sel + '">'
        + '<span class="tree-chevron ' + (hasKids ? (open ? 'open' : '') : 'leaf') + '">' + (hasKids ? ICONS.chevron : '') + '</span>'
        + '<span class="tree-icon" style="color:' + iconColor(n.icon) + '">' + (ICONS[n.icon] || ICONS.folder) + '</span>'
        + '<span class="tree-label"><span class="tree-name">' + hl(n.name) + '</span>' + countHtml + '</span>'
        + '</div>'
      if (hasKids && open) walk(kids, depth + 1)
    })
  }
  walk(rootNodes, 0)
  wrap.innerHTML = html || '<div class="tree-empty">暂无数据</div>'
}

function syncTreeCounts() {
  if (nodeById['r:clues']) nodeById['r:clues'].count = state.clueTotal
  if (nodeById['r:chains']) nodeById['r:chains'].count = state.chainTotal
  renderTree()
}

function backBar() {
  if (state.backStack.length === 0) return ''
  return '<button type="button" id="btnBack">' + ICONS.chevronL + ' 返回</button>'
}

function bindBackButton() {
  const btn = $('#btnBack')
  if (!btn) return
  btn.addEventListener('click', () => {
    const prev = state.backStack.pop()
    state.selectedId = prev || 'overview'
    renderTree()
    guard(() => renderRight(state.selectedId))()
  })
}

function selectNode(id) {
  state.selectedId = id
  state.backStack = []
  if (id) {
    const n = nodeById[id]
    if (n && n.pid && !state.openIds.has(n.pid)) state.openIds.add(n.pid)
  }
  renderTree()
  guard(() => renderRight(id))()
}

function pushView(id) {
  state.backStack.push(state.selectedId || 'overview')
  renderTree()
  guard(() => renderRight(id))()
}

/* ── right-panel view dispatch ────────────────────────────────────────── */

async function renderRight(id) {
  const body = $('#rpBody')
  body.scrollTop = 0
  if (!id) {
    body.innerHTML = '<div class="empty-tip">选择检材后，点击左侧节点查看数据</div>'
    return
  }
  if (id === 'detail') { renderRecordDetail(); return }
  if (id === 'chat') { renderChatView(); return }
  if (id === 'search') { renderSearchView(); return }
  const n = nodeById[id]
  if (!n) {
    body.innerHTML = '<div class="empty-tip">该节点不存在</div>'
    return
  }
  switch (n.viewType) {
    case 'overview': renderOverview(); break
    case 'table': await openModuleView(n, ''); break
    case 'platform': await openPlatformView(n); break
    case 'clues': await openCluesView(); break
    case 'chains': await openChainsView(); break
    case 'report': renderReportView(); break
    default:
      body.innerHTML = '<div class="empty-tip">「' + esc(n.name) + '」为目录节点，请展开并选择子节点查看数据</div>'
  }
}

/* ── tasks ────────────────────────────────────────────────────────────── */

async function loadTasks(preferredTaskId = '') {
  const payload = await api('tasks')
  state.tasks = payload.tasks || []
  const select = $('#task-select')
  select.replaceChildren()
  if (state.tasks.length === 0) {
    const option = el('option', '', '（暂无已解析检材）')
    option.value = ''
    select.appendChild(option)
    select.disabled = true
    renderTaskHeader(null)
    return ''
  }
  select.disabled = false
  for (const task of state.tasks) {
    const option = el('option', '', `${task.archive_name} · ${formatNumber(task.total_rows)} 行`)
    option.value = task.task_id
    select.appendChild(option)
  }
  const wanted = [preferredTaskId, state.taskId].find((id) => id && state.tasks.some((task) => task.task_id === id))
  return wanted || state.tasks[0].task_id
}

function renderTaskHeader(task) {
  if (!task) {
    $('#task-meta').textContent = ''
    $('#progress-fill').style.width = '0%'
    $('#task-progress').classList.add('hidden')
    return
  }
  const deleted = state.modules.reduce((sum, module) => sum + (module.deleted_count || 0), 0)
  $('#task-meta').textContent = `${task.archive_name} · ${task.module_count} 个模块 · ${formatNumber(task.total_rows)} 条 · 删除恢复 ${formatNumber(deleted)} 条`
  $('#progress-fill').style.width = '100%'
  $('#task-progress').classList.remove('hidden')
}

/* ── session binding (what lets the agent's BCP tools resolve a task) ──── */

function renderBindState(failed) {
  const node = $('#bindState')
  if (!node) return
  node.classList.remove('ok', 'warn')
  if (state.sessionId.length === 0) {
    node.classList.add('warn')
    node.textContent = '独立打开：选择检材不会绑定到对话'
    return
  }
  if (failed) {
    node.classList.add('warn')
    node.textContent = '绑定当前会话失败，切换检材可重试'
    return
  }
  node.classList.add('ok')
  node.textContent = state.boundTask.length > 0 && state.boundTask === state.taskId
    ? '已绑定当前会话，可直接在对话中分析'
    : '选择检材后自动绑定当前会话'
}

/** Bind the shown task to the embedding conversation so agent tools can read it. */
async function bindSessionTask(taskId) {
  if (!taskId) return
  if (state.sessionId.length === 0) {
    renderBindState(false)
    return
  }
  if (state.boundTask === taskId) {
    renderBindState(false)
    return
  }
  try {
    await api('bind', {}, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: state.sessionId, task: taskId }),
    })
    state.boundTask = taskId
    renderBindState(false)
  } catch (error) {
    state.boundTask = ''
    renderBindState(true)
  }
}

async function switchTask(taskId, options = {}) {
  if (!taskId) return
  const fromRoute = options.fromRoute === true
  state.taskId = taskId
  state.modules = []
  state.platforms = []
  state.platform = null
  state.conversations = []
  state.module = null
  state.records = []
  state.columns = []
  state.cursors = ['']
  state.pageIndex = 0
  state.nextCursor = null
  state.highlightId = ''
  state.conversation = null
  state.chat = []
  state.chatTotal = 0
  state.chatPage = 1
  state.chatAnchor = ''
  state.searchQuery = ''
  state.hits = []
  state.hitTotal = 0
  state.detail = null
  state.clues = []
  state.clueTotal = 0
  state.clueStatus = ''
  state.clueKeyword = ''
  state.chains = []
  state.chainTotal = 0
  state.backStack = []
  $('#task-select').value = taskId
  const task = state.tasks.find((item) => item.task_id === taskId)
  renderTaskHeader(task)

  const [modulesPayload, platformsPayload] = await Promise.all([
    api('modules', { task: taskId }),
    api('chatPlatforms', { task: taskId }),
  ])
  state.modules = modulesPayload.modules || []
  state.platforms = platformsPayload.platforms || []
  rebuildTree()
  renderTaskHeader(task)
  if (!fromRoute) window.history.replaceState(null, '', `#/overview/${encode(taskId)}`)
  selectNode('overview')
  // Binding runs after the task is real on the engine side, so the very task
  // the user is looking at is the one the conversation analyzes.
  await bindSessionTask(taskId)
}

/* ── overview ─────────────────────────────────────────────────────────── */

function renderOverview() {
  const body = $('#rpBody')
  body.replaceChildren()
  const task = state.tasks.find((item) => item.task_id === state.taskId)
  const modules = state.modules
  if (!task) {
    body.appendChild(el('div', 'empty-tip', '请先选择检材'))
    return
  }
  const wrap = el('div', 'profile-view')
  const head = el('div', 'pv-head')
  head.appendChild(el('h1', '', task.archive_name))
  const sub = el('div', 'pv-sub')
  sub.appendChild(el('span', '', `任务 ${task.task_id}`))
  sub.appendChild(el('span', '', `共 ${formatNumber(task.total_rows)} 条记录`))
  sub.appendChild(el('span', '', `${task.file_count} 个文件`))
  sub.appendChild(el('span', '', `${task.module_count} 个数据模块`))
  head.appendChild(sub)
  wrap.appendChild(head)

  const deletedTotal = modules.reduce((sum, module) => sum + (module.deleted_count || 0), 0)
  const chatTotal = modules
    .filter((module) => moduleFamily(module.module_code) === 'chat')
    .reduce((sum, module) => sum + module.record_count, 0)
  const metrics = [
    { label: '记录总数', value: formatNumber(task.total_rows) },
    { label: '删除恢复数', value: formatNumber(deletedTotal), danger: deletedTotal > 0 },
    { label: '聊天消息', value: formatNumber(chatTotal) },
    { label: '数据模块', value: formatNumber(modules.length) },
    { label: '证据文件', value: formatNumber(task.file_count) },
  ]
  const row = el('div', 'pv-metrics')
  for (const metric of metrics) {
    const item = el('div', 'metric')
    item.appendChild(el('div', `value${metric.danger ? ' danger' : ''}`, metric.value))
    item.appendChild(el('div', 'label', metric.label))
    row.appendChild(item)
  }
  wrap.appendChild(row)

  if (modules.length === 0) {
    wrap.appendChild(el('p', 'muted pad', '该检材没有可展示模块'))
    body.appendChild(wrap)
    return
  }
  const groups = new Map()
  for (const module of modules) {
    const family = moduleFamily(module.module_code)
    if (!groups.has(family)) groups.set(family, [])
    groups.get(family).push(module)
  }
  for (const family of FAMILY_ORDER) {
    const list = groups.get(family)
    if (!list || list.length === 0) continue
    list.sort((a, b) => b.record_count - a.record_count)
    const section = el('div', 'pv-section')
    section.appendChild(el('h3', '', FAMILY_LABELS[family] || family))
    const grid = el('div', 'mc-grid')
    for (const module of list) {
      const button = el('button', 'mc')
      button.type = 'button'
      button.title = `${module.label}（${module.module_code}）· ${formatNumber(module.record_count)} 条记录`
      const ico = el('span', 'mc-ico', FAMILY_MARKS[family] || '数')
      ico.style.background = FAMILY_COLORS[family] || '#64748b'
      button.appendChild(ico)
      const bodyText = el('span', 'mc-body')
      bodyText.appendChild(el('span', 'mc-name', module.label))
      bodyText.appendChild(el('span', 'mc-code', module.module_code))
      const nums = el('span', 'mc-nums')
      nums.appendChild(el('span', '', `总数 ${formatNumber(module.record_count)}`))
      if ((module.deleted_count || 0) > 0) {
        nums.appendChild(el('em', '', `删除恢复 ${formatNumber(module.deleted_count)}`))
      } else {
        nums.appendChild(el('span', '', '删除恢复 0'))
      }
      bodyText.appendChild(nums)
      button.appendChild(bodyText)
      button.addEventListener('click', guard(() => selectNode('mod:' + module.module_code)))
      grid.appendChild(button)
    }
    section.appendChild(grid)
    wrap.appendChild(section)
  }
  body.appendChild(wrap)
}

/* ── records (module table) ───────────────────────────────────────────── */

async function openModuleView(n, highlightRecordId) {
  const module = state.modules.find((item) => item.module_code === n.module_code)
  if (!module) {
    $('#rpBody').innerHTML = '<div class="empty-tip">模块不存在</div>'
    return
  }
  state.module = module
  state.columns = []
  state.records = []
  state.cursors = ['']
  state.pageIndex = 0
  state.highlightId = highlightRecordId || ''
  await loadRecordPage('', 0)
  window.history.replaceState(null, '', `#/data/${encode(state.taskId)}/${encode(n.module_code)}`)
}

async function loadRecordPage(cursor, pageIndex) {
  const page = await api('browse', {
    task: state.taskId,
    module: state.module.module_code,
    cursor,
    limit: PAGE_SIZE,
  })
  state.columns = page.columns || []
  state.records = page.records || []
  state.pageIndex = pageIndex
  state.cursors[pageIndex] = cursor || ''
  state.nextCursor = page.next_cursor || null
  renderTable()
}

function renderTable() {
  const body = $('#rpBody')
  body.replaceChildren()
  const mod = state.module
  const head = el('div', 'tbl-head')
  head.innerHTML = backBar()
  const title = el('div', 'tbl-title')
  title.appendChild(el('b', '', mod ? mod.label : ''))
  title.appendChild(el('span', 'muted', mod
    ? `${mod.module_code} · 共 ${formatNumber(mod.record_count)} 条${(mod.deleted_count || 0) > 0 ? ` · 删除恢复 ${formatNumber(mod.deleted_count)} 条` : ''} · 第 ${state.pageIndex + 1} 页`
    : ''))
  head.appendChild(title)
  body.appendChild(head)

  const wrap = el('div', 'tbl-wrap')
  const table = el('table', 'data')
  let columns = state.columns
  if (columns.length === 0 && state.records.length > 0) {
    const first = state.records[0]
    columns = Object.keys(first.fields || {}).map((key) => ({ key, label: key, dtype: '', is_id: false, is_enum: false, is_timestamp: false }))
  }
  const tbody = document.createElement('tbody')
  if (columns.length === 0) {
    const row = el('tr')
    const cell = el('td', 'rownum', '该模块没有记录')
    cell.colSpan = 2
    row.appendChild(cell)
    tbody.appendChild(row)
    table.appendChild(tbody)
    wrap.appendChild(table)
    body.appendChild(wrap)
    return
  }
  const thead = document.createElement('thead')
  const headRow = document.createElement('tr')
  headRow.appendChild(el('th', 'rownum', '#'))
  headRow.appendChild(el('th', '', '删除'))
  for (const column of columns) {
    const th = document.createElement('th')
    th.appendChild(document.createTextNode(column.label || column.key))
    if (column.label && column.label !== column.key) th.appendChild(el('span', 'key', column.key))
    headRow.appendChild(th)
  }
  thead.appendChild(headRow)
  table.appendChild(thead)

  state.records.forEach((record, index) => {
    const row = el('tr')
    if (state.highlightId && record.record_id === state.highlightId) row.classList.add('highlight')
    if (record.deleted) row.classList.add('deleted-row')
    row.appendChild(el('td', 'rownum', String(state.pageIndex * PAGE_SIZE + index + 1)))
    const delCell = el('td', '')
    delCell.appendChild(record.deleted ? el('span', 'del-badge', '已删除') : el('span', 'del-none', '—'))
    row.appendChild(delCell)
    for (const column of columns) {
      const td = el('td', '')
      const cell = el('span', 'cell')
      cell.appendChild(el('span', 'ellipsis', record.fields && record.fields[column.key] !== undefined ? String(record.fields[column.key]) : ''))
      td.appendChild(cell)
      row.appendChild(td)
    }
    row.addEventListener('click', guard(() => openRecord(record.record_id)))
    tbody.appendChild(row)
  })
  table.appendChild(tbody)
  wrap.appendChild(table)
  body.appendChild(wrap)

  const pager = el('div', 'pager')
  const pages = Math.max(1, Math.ceil((mod ? mod.record_count : 0) / PAGE_SIZE))
  const page = state.pageIndex + 1
  pager.appendChild(el('span', 'total', `共 ${formatNumber(mod ? mod.record_count : 0)} 条`))
  const pagerBtn = (target, labelHtml, disabled, active) => {
    const button = el('button', 'pager-btn' + (active ? ' active' : ''))
    button.type = 'button'
    button.innerHTML = labelHtml
    button.disabled = !!disabled
    button.addEventListener('click', guard(() => gotoTablePage(target)))
    return button
  }
  const ellipsisNode = () => {
    const node = el('span', '', '…')
    node.style.color = 'var(--text-tertiary)'
    return node
  }
  pager.appendChild(pagerBtn(Math.max(1, page - 1), ICONS.chevronL, page <= 1, false))
  if (pages <= 7) {
    for (let p = 1; p <= pages; p++) pager.appendChild(pagerBtn(p, String(p), false, p === page))
  } else {
    pager.appendChild(pagerBtn(1, '1', false, page === 1))
    if (page > 3) pager.appendChild(ellipsisNode())
    for (let p = Math.max(2, page - 1); p <= Math.min(pages - 1, page + 1); p++) pager.appendChild(pagerBtn(p, String(p), false, p === page))
    if (page < pages - 2) pager.appendChild(ellipsisNode())
    pager.appendChild(pagerBtn(pages, String(pages), false, page === pages))
  }
  pager.appendChild(pagerBtn(Math.min(pages, page + 1), ICONS.chevron, page >= pages, false))
  const jump = el('span', 'jump')
  jump.append(document.createTextNode('跳转到'))
  const jumpInput = el('input')
  jumpInput.type = 'text'
  jumpInput.inputMode = 'numeric'
  jumpInput.setAttribute('aria-label', '跳转页码')
  jumpInput.addEventListener('keydown', guard((event) => {
    if (event.key !== 'Enter') return
    event.preventDefault()
    const target = Math.min(pages, Math.max(1, parseInt(jumpInput.value, 10) || 1))
    gotoTablePage(target)
  }))
  jump.append(jumpInput, document.createTextNode('页'))
  pager.appendChild(jump)
  body.appendChild(pager)
}

/* 跳转到指定页：已访问页直接复用缓存的 cursor；向前跳页时逐页补齐 cursor 链。 */
async function gotoTablePage(target) {
  if (!state.module) return
  const mod = state.module
  const pages = Math.max(1, Math.ceil(mod.record_count / PAGE_SIZE))
  const index = Math.min(pages - 1, Math.max(0, target - 1))
  if (index === state.pageIndex) return
  if (state.cursors[index] !== undefined) {
    await loadRecordPage(state.cursors[index], index)
    return
  }
  let from = -1
  for (let i = state.cursors.length - 1; i >= 0; i--) {
    if (state.cursors[i] !== undefined) { from = i; break }
  }
  if (from < 0 || from > index) {
    await loadRecordPage('', 0)
    return
  }
  toast(`正在跳转到第 ${index + 1} 页…`)
  for (let i = from + 1; i <= index; i++) {
    const page = await api('browse', {
      task: state.taskId,
      module: mod.module_code,
      cursor: state.cursors[i - 1] || '',
      limit: PAGE_SIZE,
    })
    state.cursors[i] = page.next_cursor || undefined
    if (i === index) {
      state.columns = page.columns || []
      state.records = page.records || []
      state.pageIndex = index
      state.nextCursor = page.next_cursor || null
      renderTable()
    }
  }
}

async function openRecord(recordId) {
  if (!recordId) return
  const detail = await api('locate', { task: state.taskId, record: recordId })
  state.detail = detail
  pushView('detail')
}

function renderRecordDetail() {
  const body = $('#rpBody')
  body.replaceChildren()
  const detail = state.detail
  if (!detail) {
    body.appendChild(el('div', 'empty-tip', '记录不存在'))
    return
  }
  const wrap = el('div', 'detail-wrap')
  const head = el('div', 'detail-head')
  head.innerHTML = backBar()
  const title = el('div', 'detail-title')
  title.appendChild(el('b', '', `${moduleLabel(detail.module_code)} · 记录详情`))
  if (detail.record.deleted) title.appendChild(el('span', 'del-badge', '删除恢复数据'))
  head.appendChild(title)
  const actions = el('div', 'detail-actions')
  const openMod = el('button', 'ghost', '打开所在模块')
  openMod.type = 'button'
  openMod.addEventListener('click', guard(() => openModuleFromDetail(detail.module_code, detail.record.record_id)))
  actions.appendChild(openMod)
  head.appendChild(actions)
  wrap.appendChild(head)

  const meta = el('div', 'detail-meta muted')
  meta.textContent = `记录 ID：${detail.record.record_id} · 模块：${moduleLabel(detail.module_code)}（${detail.module_code}）`
  wrap.appendChild(meta)

  const labels = new Map()
  for (const column of detail.columns || []) labels.set(column.key, column.label || column.key)
  const entries = Object.entries(detail.record.fields || {})
  if (entries.length === 0) {
    wrap.appendChild(el('p', 'muted', '该记录没有可展示字段'))
  } else {
    const grid = el('div', 'fields')
    for (const [key, value] of entries) {
      const label = labels.get(key)
      grid.appendChild(el('div', 'k', label && label !== key ? `${label}（${key}）` : key))
      grid.appendChild(el('div', 'v', value === null || value === undefined ? '' : String(value)))
    }
    wrap.appendChild(grid)
  }
  body.appendChild(wrap)
  bindBackButton()
}

async function openModuleFromDetail(moduleCode, recordId) {
  const id = 'mod:' + moduleCode
  if (!nodeById[id]) {
    toast(`模块 ${moduleCode} 不在当前检材中`)
    return
  }
  state.backStack = []
  state.selectedId = id
  renderTree()
  await openModuleView(nodeById[id], recordId)
}

/* ── chat ─────────────────────────────────────────────────────────────── */

async function openPlatformView(n) {
  const platform = state.platforms.find((item) => item.app_code === n.app_code) || {
    app_code: n.app_code,
    app_name: n.app_code,
    total_messages: 0,
    account_count: 0,
  }
  state.platform = platform
  const payload = await api('chatConversations', { task: state.taskId, app: n.app_code })
  state.conversations = payload.conversations || []
  renderConversations()
  window.history.replaceState(null, '', `#/chat/${encode(state.taskId)}/${encode(n.app_code)}`)
}

function renderConversations() {
  const body = $('#rpBody')
  body.replaceChildren()
  const platform = state.platform
  const wrap = el('div', 'conv-view')
  const title = el('div', 'conv-title')
  title.appendChild(el('b', '', platform ? `${platform.app_name || platform.app_code} · 会话` : '会话'))
  title.appendChild(el('span', 'muted', platform
    ? `${formatNumber(platform.total_messages)} 条消息 · ${formatNumber(platform.account_count)} 个账号 · ${formatNumber(state.conversations.length)} 个会话`
    : ''))
  wrap.appendChild(title)
  const host = el('div', 'conv-list')
  if (state.conversations.length === 0) {
    host.appendChild(el('p', 'muted pad', '该平台没有会话'))
  }
  for (const conversation of state.conversations) {
    const button = el('button', 'conv')
    button.type = 'button'
    const t = el('span', 'title')
    t.appendChild(document.createTextNode(conversation.label || conversation.peer_nickname || conversation.peer_account))
    if (conversation.clue_count > 0) t.appendChild(el('span', 'tag risk', `线索 ${conversation.clue_count}`))
    else if (conversation.type === 'group') t.appendChild(el('span', 'tag', '群聊'))
    button.appendChild(t)
    button.appendChild(el('span', 'meta', `${formatNumber(conversation.msg_count)} 条 · ${conversation.last_time || ''}`))
    const snippet = conversation.last_body || (conversation.clue_snippets || [])[0] || ''
    button.appendChild(el('span', 'snippet', snippet))
    button.addEventListener('click', guard(() => openConversation(conversation)))
    host.appendChild(button)
  }
  wrap.appendChild(host)
  body.appendChild(wrap)
}

async function openConversation(conversation) {
  state.conversation = {
    app_code: state.platform ? state.platform.app_code : '',
    module_code: conversation.module_code,
    peer_account: conversation.peer_account,
    type: conversation.type || (conversation.module_code === '020600' ? 'group' : 'private'),
    label: conversation.label || conversation.peer_nickname || conversation.peer_account,
    msg_count: Number(conversation.msg_count) || 0,
  }
  state.chat = []
  state.chatTotal = Number(conversation.msg_count) || 0
  state.chatPage = 1
  state.chatAnchor = ''
  await loadChatPage(1)
  pushView('chat')
  window.history.replaceState(
    null,
    '',
    `#/chat/${encode(state.taskId)}/${encode(state.conversation.app_code)}/${encode(state.conversation.module_code)}/${encode(state.conversation.peer_account)}`,
  )
}

/* 聊天分页：第 1 页为最新消息，向前翻页查看更早记录（与模板一致）。 */
async function loadChatPage(page) {
  const conversation = state.conversation
  if (!conversation) return
  const limit = state.chatLimit
  const total = state.chatTotal || Number(conversation.msg_count) || 0
  const pages = Math.max(1, Math.ceil(total / limit))
  const target = Math.min(pages, Math.max(1, page))
  const offset = Math.max(0, total - target * limit)
  let payload = await api('chatTimeline', {
    task: state.taskId,
    app: conversation.app_code,
    module: conversation.module_code,
    peer: conversation.peer_account,
    limit,
    offset,
  })
  // 列表计数与服务端不一致导致越界时，按服务端总数回退到最后一页
  if (offset > 0 && (payload.messages || []).length === 0 && Number(payload.total) > 0) {
    payload = await api('chatTimeline', {
      task: state.taskId,
      app: conversation.app_code,
      module: conversation.module_code,
      peer: conversation.peer_account,
      limit,
      offset: Math.max(0, Number(payload.total) - limit),
    })
  }
  applyChatPage(payload)
}

/* 应用一页聊天数据：按服务端回传的偏移换算页码（最新一页为第 1 页）。 */
function applyChatPage(payload) {
  const messages = payload.messages || []
  const total = Number(payload.total) || state.chatTotal
  const usedOffset = Number(payload.offset) || 0
  state.chat = messages
  state.chatTotal = total
  const pages = Math.max(1, Math.ceil(total / state.chatLimit))
  state.chatPage = Math.min(Math.max(1, Math.ceil((total - usedOffset) / state.chatLimit)), pages)
  state.chatAnchor = payload.anchor_id || ''
  renderChatView()
}

function renderChatView() {
  const body = $('#rpBody')
  body.replaceChildren()
  const conversation = state.conversation
  if (!conversation) {
    body.appendChild(el('div', 'empty-tip', '没有正在查看的会话'))
    return
  }
  const wrap = el('div', 'chat-view')
  const back = el('div', 'view-back')
  back.innerHTML = backBar()
  wrap.appendChild(back)
  const header = el('div', 'chat-header')
  const headerAvatar = el('span', 'chat-avatar')
  headerAvatar.innerHTML = avatarSVG(conversation.label, 32)
  header.appendChild(headerAvatar)
  const titleBox = el('div')
  titleBox.appendChild(el('span', 'name', conversation.label))
  titleBox.appendChild(el('div', 'meta', `${conversation.type === 'group' ? '群聊' : '私聊'} · ${conversation.peer_account} · 共 ${formatNumber(state.chatTotal)} 条消息`))
  header.appendChild(titleBox)
  const pages = Math.max(1, Math.ceil(state.chatTotal / state.chatLimit))
  const nav = el('div', 'page-nav')
  const prevBtn = el('button', 'icon-btn sm')
  prevBtn.type = 'button'
  prevBtn.title = '上一页'
  prevBtn.innerHTML = ICONS.chevronL
  prevBtn.disabled = state.chatPage <= 1
  prevBtn.addEventListener('click', guard(() => loadChatPage(state.chatPage - 1)))
  nav.appendChild(prevBtn)
  nav.appendChild(el('span', '', `${state.chatPage}/${pages}`))
  const nextBtn = el('button', 'icon-btn sm')
  nextBtn.type = 'button'
  nextBtn.title = '下一页'
  nextBtn.innerHTML = ICONS.chevron
  nextBtn.disabled = state.chatPage >= pages
  nextBtn.addEventListener('click', guard(() => loadChatPage(state.chatPage + 1)))
  nav.appendChild(nextBtn)
  header.appendChild(nav)
  wrap.appendChild(header)

  const msgs = el('div', 'chat-msgs')
  let anchorNode = null
  if (state.chat.length === 0) {
    msgs.appendChild(el('p', 'muted pad', '没有可展示的消息'))
  } else {
    for (const message of state.chat) {
      const sent = message.direction === 'sent'
      const senderName = message.sender || message.sender_account || '未知'
      const row = el('div', 'msg-row' + (sent ? ' sent' : ''))
      const avatar = el('span', 'msg-avatar')
      avatar.innerHTML = avatarSVG(sent ? '我' : senderName, 32)
      row.appendChild(avatar)
      const main = el('div', 'msg-main')
      const sender = el('div', 'msg-sender')
      sender.appendChild(document.createTextNode(sent ? '我' : senderName))
      main.appendChild(sender)
      const bubble = el('div', 'msg-bubble')
      if (state.chatAnchor && message.id === state.chatAnchor) {
        bubble.classList.add('anchor')
        anchorNode = bubble
      }
      bubble.appendChild(document.createTextNode(message.body || ''))
      if (message.deleted) bubble.appendChild(el('span', 'del', '已删除'))
      bubble.title = message.id
      bubble.addEventListener('click', guard(() => openRecord(message.id)))
      main.appendChild(bubble)
      row.appendChild(main)
      msgs.appendChild(row)
      msgs.appendChild(el('div', 'msg-time', message.time || ''))
    }
  }
  wrap.appendChild(msgs)
  body.appendChild(wrap)
  if (anchorNode) anchorNode.scrollIntoView({ block: 'center' })
  bindBackButton()
}

/* ── search ───────────────────────────────────────────────────────────── */

async function runSearch(query) {
  if (!state.taskId) {
    toast('请先选择检材')
    return
  }
  const keyword = String(query || '').trim()
  if (keyword.length === 0) return
  state.searchQuery = keyword
  const payload = await api('search', { task: state.taskId, q: keyword, limit: SEARCH_LIMIT })
  state.hits = payload.hits || []
  state.hitTotal = Number(payload.total) || 0
  pushView('search')
}

function renderSearchView() {
  const body = $('#rpBody')
  body.replaceChildren()
  const wrap = el('div', 'hits-view')
  const title = el('div', 'hits-title')
  title.innerHTML = backBar()
  title.appendChild(el('b', '', `检索“${state.searchQuery}”`))
  title.appendChild(el('span', 'muted', `命中 ${formatNumber(state.hitTotal)} 条 · 展示 ${formatNumber(state.hits.length)} 条`))
  wrap.appendChild(title)
  const host = el('div', 'hits')
  if (state.hits.length === 0) {
    host.appendChild(el('p', 'muted pad', '没有命中记录'))
  }
  for (const hit of state.hits) {
    const button = el('button', 'hit')
    button.type = 'button'
    const ref = hit.ref || {}
    button.appendChild(el('div', 'where', `${moduleLabel(ref.module_code)} · ${ref.record_id}${hit.field ? ` · ${hit.field}` : ''}`))
    const snippet = el('div', 'snippet')
    markSnippet(snippet, hit.snippet || ref.excerpt || '', state.searchQuery)
    button.appendChild(snippet)
    button.addEventListener('click', guard(() => openRecord(ref.record_id)))
    host.appendChild(button)
  }
  wrap.appendChild(host)
  body.appendChild(wrap)
  bindBackButton()
}

/* ── clue library and event chains ────────────────────────────────────── */

function refLabel(recordId) {
  const text = String(recordId)
  const hash = text.lastIndexOf('#')
  if (hash >= 0) return text.slice(hash)
  const parts = text.split('/')
  return parts[parts.length - 1] || text
}

function refButton(recordId) {
  const button = el('button', 'ref-btn', refLabel(recordId))
  button.type = 'button'
  button.title = recordId
  button.addEventListener('click', guard(() => openRecord(recordId)))
  return button
}

async function loadClues() {
  if (!state.taskId) return
  const payload = await api('clues', {
    task: state.taskId,
    status: state.clueStatus,
    q: state.clueKeyword,
    limit: CLUE_LIMIT,
  })
  state.clues = payload.clues || []
  state.clueTotal = Number(payload.total) || 0
  syncTreeCounts()
  renderClues()
}

async function openCluesView() {
  await loadClues()
  window.history.replaceState(null, '', `#/clues/${encode(state.taskId)}`)
}

function renderClues() {
  const body = $('#rpBody')
  body.replaceChildren()
  const wrap = el('div', 'cards-view')

  const toolbar = el('div', 'cards-toolbar')
  toolbar.appendChild(el('b', '', '线索库'))
  toolbar.appendChild(el('span', 'muted', state.taskId ? `共 ${formatNumber(state.clueTotal)} 条线索` : ''))
  const spacer = el('span', 'spacer')
  toolbar.appendChild(spacer)
  const status = document.createElement('select')
  for (const [value, label] of [['', '全部状态'], ['draft', '待核实'], ['confirmed', '已确认'], ['rejected', '已排除']]) {
    const option = el('option', '', label)
    option.value = value
    status.appendChild(option)
  }
  status.value = state.clueStatus
  const keyword = el('input', '')
  keyword.type = 'search'
  keyword.placeholder = '线索关键词'
  keyword.value = state.clueKeyword
  const filterBtn = el('button', 'ghost', '筛选')
  filterBtn.type = 'button'
  const exportBtn = el('button', 'ghost', '导出报告')
  exportBtn.type = 'button'
  const applyFilter = guard(async () => {
    state.clueStatus = status.value
    state.clueKeyword = keyword.value.trim()
    await loadClues()
  })
  status.addEventListener('change', applyFilter)
  filterBtn.addEventListener('click', applyFilter)
  keyword.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return
    event.preventDefault()
    applyFilter()
  })
  exportBtn.addEventListener('click', guard(exportReport))
  toolbar.append(status, keyword, filterBtn, exportBtn)
  wrap.appendChild(toolbar)

  const host = el('div', 'card-list')
  if (!state.taskId) {
    host.appendChild(el('p', 'muted pad', '请先选择检材'))
  } else if (state.clues.length === 0) {
    host.appendChild(el('p', 'muted pad', '该检材还没有线索：可在对话中触发自主研判，或等待分析结果入库'))
  }
  for (const clue of state.clues) {
    const card = el('article', 'clue')
    const head = el('div', 'clue-head')
    head.appendChild(el('span', 'tag risk', clue.type || '线索'))
    head.appendChild(el('span', 'tag', clue.evidence_grade || CONFIDENCE_LABELS[clue.evidence_reliability] || '待评估'))
    head.appendChild(el('span', `tag status-${clue.status || 'draft'}`, CLUE_STATUS_LABELS[clue.status] || clue.status || '待核实'))
    head.appendChild(el('span', 'clue-id', `#${clue.id}`))
    head.appendChild(el('span', 'where', `${clue.direction || ''} · ${clue.created_at || ''}`))
    card.appendChild(head)

    card.appendChild(el('p', 'evidence', clue.evidence || ''))
    if (clue.reasoning) card.appendChild(el('p', 'reasoning', `研判依据：${clue.reasoning}`))

    const meta = el('div', 'clue-meta')
    meta.appendChild(el('span', '', `来源：${clue.source || '—'}`))
    if (clue.time) meta.appendChild(el('span', '', `时间：${clue.time}`))
    if (clue.corroborated_by && clue.corroborated_by.length > 0) {
      meta.appendChild(el('span', '', `互证：${clue.corroborated_by.join('、')}`))
    }
    card.appendChild(meta)

    const refs = el('div', 'clue-refs')
    const recordIds = clue.record_ids || []
    if (recordIds.length === 0) {
      refs.appendChild(el('span', 'muted', '未绑定原文记录'))
    } else {
      for (const recordId of recordIds) refs.appendChild(refButton(recordId))
    }
    card.appendChild(refs)

    const actions = el('div', 'clue-actions')
    if (clue.status !== 'confirmed') {
      const confirm = el('button', '', '确认线索')
      confirm.type = 'button'
      confirm.addEventListener('click', guard(() => setClueStatus(clue, 'confirmed')))
      actions.appendChild(confirm)
    }
    if (clue.status !== 'rejected') {
      const reject = el('button', 'ghost', '排除')
      reject.type = 'button'
      reject.addEventListener('click', guard(() => setClueStatus(clue, 'rejected')))
      actions.appendChild(reject)
    }
    const chain = el('button', 'ghost', '生成事件链')
    chain.type = 'button'
    chain.addEventListener('click', guard(() => buildChainFrom(clue)))
    actions.appendChild(chain)
    card.appendChild(actions)
    host.appendChild(card)
  }
  wrap.appendChild(host)
  body.appendChild(wrap)
}

async function setClueStatus(clue, status) {
  await api('clueStatus', {}, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ task: state.taskId, clue_id: clue.id, status }),
  })
  toast(`线索 #${clue.id} 已标记为${CLUE_STATUS_LABELS[status] || status}`)
  await loadClues()
}

async function buildChainFrom(clue) {
  const payload = await api('chain', {}, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      task: state.taskId,
      clue_ids: [clue.id],
      title: `${clue.type || '线索'}事件链`,
    }),
  })
  toast(`已生成事件链：${payload.chain.title || payload.chain.chain_id}`)
  await Promise.all([loadClues(), loadChains()])
}

async function loadChains() {
  if (!state.taskId) return
  const payload = await api('chains', { task: state.taskId, limit: CLUE_LIMIT })
  state.chains = payload.chains || []
  state.chainTotal = Number(payload.total) || 0
  syncTreeCounts()
  renderChains()
}

async function openChainsView() {
  await loadChains()
  window.history.replaceState(null, '', `#/chains/${encode(state.taskId)}`)
}

function renderChains() {
  const body = $('#rpBody')
  body.replaceChildren()
  const wrap = el('div', 'cards-view')
  const toolbar = el('div', 'cards-toolbar')
  toolbar.appendChild(el('b', '', '事件链'))
  toolbar.appendChild(el('span', 'muted', state.taskId ? `共 ${formatNumber(state.chainTotal)} 条事件链` : ''))
  const spacer = el('span', 'spacer')
  toolbar.appendChild(spacer)
  const exportBtn = el('button', 'ghost', '导出报告')
  exportBtn.type = 'button'
  exportBtn.addEventListener('click', guard(exportReport))
  toolbar.appendChild(exportBtn)
  wrap.appendChild(toolbar)

  const host = el('div', 'card-list')
  if (!state.taskId) {
    host.appendChild(el('p', 'muted pad', '请先选择检材'))
  } else if (state.chains.length === 0) {
    host.appendChild(el('p', 'muted pad', '该检材还没有事件链：可在线索库中由线索生成，或让模型用多条线索建链'))
  }
  for (const chain of state.chains) {
    const card = el('article', 'chain')
    const head = el('div', 'chain-head')
    head.appendChild(el('span', 'title', chain.title || '未命名事件链'))
    head.appendChild(el('span', 'tag', CONFIDENCE_LABELS[chain.confidence] || chain.confidence || '待评估'))
    head.appendChild(el('span', 'where', chain.created_at || ''))
    card.appendChild(head)
    if (chain.summary) card.appendChild(el('p', 'summary', chain.summary))

    const meta = el('div', 'clue-meta')
    if (chain.persons && chain.persons.length > 0) meta.appendChild(el('span', '', `人员：${chain.persons.join('、')}`))
    if (chain.locations && chain.locations.length > 0) meta.appendChild(el('span', '', `地点：${chain.locations.join('、')}`))
    const start = chain.time_start || ''
    const end = chain.time_end || ''
    if (start || end) meta.appendChild(el('span', '', `时间：${start || '—'} ~ ${end || '—'}`))
    if (chain.corroborating_sources && chain.corroborating_sources.length > 0) {
      meta.appendChild(el('span', '', `互证模块：${chain.corroborating_sources.join('、')}`))
    }
    if (chain.clue_ids && chain.clue_ids.length > 0) {
      meta.appendChild(el('span', '', `关联线索：${chain.clue_ids.map((id) => `#${id}`).join('、')}`))
    }
    card.appendChild(meta)

    const nodes = el('div', 'chain-nodes')
    for (const node of chain.nodes || []) {
      const row = el('div', 'chain-node')
      row.appendChild(el('span', 'kind', NODE_KIND_LABELS[node.kind] || node.kind))
      row.appendChild(el('span', 'node-label', node.label || ''))
      const refs = el('div', 'refs')
      for (const recordId of node.record_ids || []) refs.appendChild(refButton(recordId))
      row.appendChild(refs)
      nodes.appendChild(row)
    }
    if (nodes.childElementCount > 0) card.appendChild(nodes)
    host.appendChild(card)
  }
  wrap.appendChild(host)
  body.appendChild(wrap)
}

async function exportReport() {
  if (!state.taskId) {
    toast('请先选择检材')
    return
  }
  const payload = await api('export', {}, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ task: state.taskId, format: 'markdown' }),
  })
  toast(`报告已生成（${formatNumber(payload.clue_count)} 条线索 · ${formatNumber(payload.chain_count)} 条事件链），开始下载`)
  window.location.href = payload.download_url
}

function renderReportView() {
  const body = $('#rpBody')
  body.replaceChildren()
  const wrap = el('div', 'report-view')
  wrap.appendChild(el('h2', '', '案件分析报告'))
  wrap.appendChild(el('p', '', '将当前检材的线索库与事件链汇总为一份 Markdown 分析报告并下载。'))
  const exportBtn = el('button', 'primary', '生成并下载分析报告')
  exportBtn.type = 'button'
  exportBtn.addEventListener('click', guard(exportReport))
  wrap.appendChild(exportBtn)
  body.appendChild(wrap)
  window.history.replaceState(null, '', `#/report/${encode(state.taskId)}`)
}

/* ── routing ──────────────────────────────────────────────────────────── */

function routeParts() {
  const raw = window.location.hash.replace(/^#\/?/, '')
  if (raw.length === 0) return []
  return raw.split('/').map((part) => {
    try {
      return decodeURIComponent(part)
    } catch {
      return part
    }
  })
}

async function applyRoute() {
  const parts = routeParts()
  if (parts.length < 2) return
  const kind = parts[0]
  const taskId = parts[1]
  if (!taskId || !state.tasks.some((task) => task.task_id === taskId)) return
  if (taskId !== state.taskId) await switchTask(taskId, { fromRoute: true })
  if (kind === 'overview') {
    selectNode('overview')
    return
  }
  if (kind === 'data' && parts[2]) {
    selectNode('mod:' + parts[2])
    return
  }
  if (kind === 'chat' && parts[2]) {
    selectNode('plat:' + parts[2])
    if (parts[3] && parts[4]) {
      const conversation = state.conversations.find(
        (item) => item.module_code === parts[3] && item.peer_account === parts[4],
      )
      if (conversation) await openConversation(conversation)
    }
    return
  }
  if (kind === 'clues') {
    selectNode('r:clues')
    return
  }
  if (kind === 'chains') {
    selectNode('r:chains')
    return
  }
  if (kind === 'report') {
    selectNode('r:report')
    return
  }
}

/* ── events ───────────────────────────────────────────────────────────── */

function bindEvents() {
  $('#task-select').addEventListener('change', guard(async (event) => {
    const taskId = event.target.value
    if (!taskId) return
    await switchTask(taskId)
  }))

  $('#btnImport').addEventListener('click', () => {
    $('#import-status').textContent = ''
    $('#import-modal').classList.remove('hidden')
  })
  $('#import-close').addEventListener('click', () => {
    $('#import-modal').classList.add('hidden')
  })
  $('#import-modal').addEventListener('click', (event) => {
    if (event.target === $('#import-modal')) $('#import-modal').classList.add('hidden')
  })
  $('#import-submit').addEventListener('click', guard(async () => {
    const sourcePath = $('#import-path').value.trim()
    if (sourcePath.length === 0) {
      toast('请填写检材绝对路径')
      return
    }
    const button = $('#import-submit')
    button.disabled = true
    const startedAt = Date.now()
    $('#import-status').textContent = '解析中，请稍候… 0s'
    // A package parse runs minutes; a live clock proves the request is alive.
    const ticker = window.setInterval(() => {
      $('#import-status').textContent = '解析中，请稍候… ' + Math.round((Date.now() - startedAt) / 1000) + 's'
    }, 1000)
    try {
      const archiveName = $('#import-name').value.trim()
      const payload = await api('prepare', {}, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(archiveName.length > 0 ? { sourcePath, archiveName } : { sourcePath }),
      })
      const task = payload.task
      const seconds = Math.round((Date.now() - startedAt) / 1000)
      $('#import-status').textContent = `完成：${task.archive_name}，${formatNumber(task.total_rows)} 行，${task.file_count} 个文件，用时 ${seconds}s`
      $('#import-modal').classList.add('hidden')
      await loadTasks(task.task_id)
      await switchTask(task.task_id)
      toast(state.sessionId.length > 0
        ? `已导入并绑定到当前会话，可直接在对话中分析`
        : `已导入；独立打开时不会绑定会话`)
    } finally {
      window.clearInterval(ticker)
      button.disabled = false
    }
  }))

  // 左侧导航搜索
  const navSearch = $('#navSearch')
  navSearch.addEventListener('input', () => { state.navQuery = navSearch.value; renderTree() })
  navSearch.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { state.navQuery = navSearch.value; renderTree() }
  })
  $('#btnExpandAll').addEventListener('click', () => {
    treeNodes.forEach((n) => { if ((childrenOf[n.id] || []).length) state.openIds.add(n.id) })
    renderTree()
  })
  $('#btnCollapseAll').addEventListener('click', () => {
    state.openIds.clear()
    renderTree()
  })

  // 树点击
  $('#navTree').addEventListener('click', (e) => {
    const row = e.target.closest('.tree-row')
    if (!row) return
    const id = row.getAttribute('data-id')
    const n = nodeById[id]
    const kids = childrenOf[id] || []
    if (e.target.closest('.tree-chevron') && kids.length) {
      if (state.openIds.has(id)) state.openIds.delete(id); else state.openIds.add(id)
      renderTree()
      return
    }
    if (kids.length && !n.viewType) {
      if (!state.openIds.has(id)) { state.openIds.add(id); renderTree() }
      return
    }
    selectNode(id)
  })

  // 右侧顶部：案件总览 + 跨模块检索
  $('#btnOverview').addEventListener('click', () => selectNode('overview'))
  $('#btnSearch').addEventListener('click', guard(() => runSearch($('#tblSearch').value)))
  $('#tblSearch').addEventListener('keydown', guard((e) => {
    if (e.key !== 'Enter') return
    runSearch($('#tblSearch').value)
  }))

  // 分隔条拖拽
  const splitter = $('#splitter')
  const lp = $('#leftPanel')
  splitter.addEventListener('mousedown', (e) => {
    e.preventDefault()
    const startX = e.clientX
    const startW = lp.getBoundingClientRect().width
    const move = (ev) => {
      const w = Math.min(600, Math.max(260, startW + ev.clientX - startX))
      lp.style.width = w + 'px'
    }
    const up = () => {
      document.removeEventListener('mousemove', move)
      document.removeEventListener('mouseup', up)
      document.body.style.cursor = ''
    }
    document.body.style.cursor = 'col-resize'
    document.addEventListener('mousemove', move)
    document.addEventListener('mouseup', up)
  })

  // 回到顶部
  const rp = $('#rpBody')
  rp.addEventListener('scroll', () => {
    $('#backTop').classList.toggle('show', rp.scrollTop > 200)
  })
  $('#backTop').addEventListener('click', () => {
    rp.scrollTo({ top: 0, behavior: 'smooth' })
  })

  window.addEventListener('hashchange', guard(applyRoute))
}

/**
 * Mark which view this document is showing. The attribute stays inside the
 * frame: every view now has its own host panel, so the host derives the rail
 * from the panel it mounted. Writing to the parent as well used to race — a
 * frame that finished loading just after a panel switch would stamp its old
 * view over the new one.
 * @param {string} name - `cases`, `case` or `data`.
 */
function markView(name) {
  try {
    document.documentElement.setAttribute('data-bcp-view', name)
  } catch {
    // Detached document: nothing to mark.
  }
}

async function boot() {
  markView('data')
  renderApp()
  bindEvents()
  const initial = routeParts()
  const preferred = initial.length > 1 ? initial[1] : ''
  const taskId = await loadTasks(preferred)
  if (initial.length > 1) {
    await applyRoute()
  } else if (taskId) {
    await switchTask(taskId)
  } else {
    renderBindState(false)
  }
}

/**
 * `cases` / `case` / `data` / `clues` 由路径（或缓存旧页安全网 `?view=`）路由：
 * cases.js / case.js / browse.js / clues.js 各自接管，boot guard 一律走
 * router.js 的 parseRoute()（阶段二 §1.1 L2：页面从解析结果渲染，绝不读
 * ?view=）。route 存在即不进 legacy boot；`analysis` 不是页面路由（§1.3，
 * 研判跑在宿主原生会话）——独立页直达 `/bcp/cases/<id>/analysis` 时在这里
 * 客户端 302 回案件详情（无 iframe 分析页可渲染，案件详情是最诚实的着陆点）。
 * 裸 `/bcp`（无 view 无路径段）parseRoute 返回 undefined，legacy boot 原样保留。
 */
;(function () {
  const route = window.BcpRouter ? window.BcpRouter.parseRoute() : undefined
  if (route === undefined) {
    void guard(boot)()
    return
  }
  if (route.view === 'analysis') {
    // §1.3：analysis 无页面可渲染 → 客户端 302 到案件详情（无案回列表）。
    window.location.replace(window.BcpRouter.routeHref(
      route.caseId.length > 0 ? 'case' : 'cases',
      route.caseId.length > 0 ? { caseId: route.caseId } : {},
    ))
    return
  }
  // 数据就绪信号共享管道：四页面在自己的首绘完成后调用 window.BcpRouter
  // 的 notifyReady()/notifyNavigated()（定义在 router.js，这里只暴露引用）。
  // 走到这说明 route 是 cases/case/data/clues 之一：四页面各自的 boot guard
  // 接管渲染，本脚本绝不在此启动 legacy boot（否则数据浏览会覆盖页面渲染）。
})()
