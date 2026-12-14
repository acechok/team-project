/*
 * 数据浏览（`?view=data&case=<id>&task=<id>&module=<code>`）— 对齐
 * 「案件化改造效果图」视图 3。
 *
 * 三块：顶栏（返回 / 案件名 / 检材选择器 / 分析结果搜索）、左侧检材与模块树、
 * 右侧模块头（搜索、导出）+ 记录表 + 页码分页。表格按模块类型取列：聊天模块
 * 固定「时间 / 消息对象 / 类型 / 内容 / 方向」，其他模块用 GAB 列标签自适应。
 *
 * 依赖 app.js 的 api / esc / toast / markView，以及 cases.js 发布的 window.CK。
 */

'use strict'

;(function () {
  const CK = window.CK || {}
  const params = new URLSearchParams(location.search)
  // 阶段二路径化：caseId 从路径段来（/bcp/cases/<id>/data）；query ?case= 仅作
  // 缓存旧页安全网兜底（§2.1，router.js caseIdFromPath 与服务端正则同构）。
  const routeCaseId = window.BcpRouter ? window.BcpRouter.caseIdFromPath(location.pathname) : ''
  // 旧布局回退开关（设计稿 §5.3）：?layout=legacy 保留原「五族 × 模块平铺」树
  // 渲染 3 个月，供对比验证与异常回退；默认走 P0 精简目录树。
  const LEGACY = params.get('layout') === 'legacy'

  /** 每页记录数：与效果图一致（第 1–20 条）。 */
  const PAGE_SIZE = 20
  /** 聊天窗口每页消息数：火眼一屏约 40–60 条，100 条翻页更少。 */
  const CHAT_PAGE = 100

  /**
   * 聊天页大小的 URL 覆盖（`?limit=1000`）。
   *
   * 默认 CHAT_PAGE=100，深链/外调可以用 `?limit=` 指定。这里**不**夹到后端
   * 上限 500：正是要让它把 1000 发出去，后端才会回报 `applied_limit/capped`，
   * 页码条上的「单页上限 N 条」才有可达的触发路径（D6 的文案此前恒不可达：
   * limit 硬编码 100 < 500，capped 永远 false）。非法值（非数字/0/负数/
   * 超过 2000）回落默认，真正的封顶仍由后端 500 兜底。
   * @returns 请求用的页大小。
   */
  function chatPageSize() {
    const raw = params.get('limit')
    if (raw === null) return CHAT_PAGE
    const value = Number(raw)
    if (!Number.isFinite(value) || value < 1 || value > 2000) return CHAT_PAGE
    return Math.floor(value)
  }

  /**
   * 翻页时**实际**的步长：后端触顶值优先，其次 URL 覆盖值，最后默认 100。
   *
   * offset 与「第 X–Y 条」必须与它一致：`?limit=1000` 被后端夹到 500 后，
   * 若还按 1000 算 offset，第 2 页会跳过 500 条。
   * @returns 当前生效的页大小。
   */
  function chatPageEffective() {
    return state.chatLimitCap > 0 ? state.chatLimitCap : chatPageSize()
  }
  /** 树里每组模块默认露几行，其余收进「展开其余 N 个模块」。 */
  const GROUP_TOP = 4

  const state = {
    caseId: routeCaseId || params.get('case') || '',
    caseRecord: null,
    tasks: [],
    /** 检材选择器的持有人筛选（来自证据的检材持有人姓名），'' = 不筛选。 */
    holderFilter: '',
    modules: {},
    taskId: params.get('task') || '',
    moduleCode: params.get('module') || '',
    // URL 指定的检材默认展开：folded 只记「用户显式折叠过」的检材。
    folded: params.get('task') ? { [params.get('task')]: false } : {},
    showAll: {},
    rows: [],
    rawColumns: [],
    columns: [],
    offset: 0,
    total: 0,
    query: '',
    hidden: {},
    loading: false,
    /**
     * P4 分型占位：主数据（记录表/聊天消息）最近一次加载失败的错误文案。
     * 非空时主面板渲染「加载失败 + 重试」按钮（data-act=reload），而不是
     * 只 toast 一下然后留一块空洞——取证页面上「分不清加载中还是坏了」
     * 会被当成数据丢了。任何一次成功加载都会把它清回空串。
     */
    loadErr: '',
    hits: [],
    seq: 0,
    /** 全局检索的乱序守卫：旧响应（seq 不匹配）直接丢弃，防快速输入时旧结果覆盖新结果。 */
    searchSeq: 0,
    /** 当前模块的概览聚合（趋势 + Top 分布），换模块即失效。 */
    stats: null,
    statsSeq: 0,
    /** `records` 看记录表，`overview` 看待分析模块总览。 */
    view: params.get('mode') === 'overview' ? 'overview' : 'records',
    /** 概览面板折叠状态，同一会话内保持。 */
    ovFolded: params.get('ov') === '0',

    /* ── 聊天三维导航（应用 → 账号 → 好友/群） ───────────────────────── */
    /** 检材 id → {apps, accounts, convs}；一次拉全，树展开与切会话不再回库。 */
    chatIndex: {},
    /** 当前选中的应用 / 账号 / 会话（会话为空时右侧显示账号或应用概览）。 */
    chatApp: params.get('app') || '',
    chatOwner: params.get('owner') || '',
    chatPeer: params.get('peer') || '',
    chatKind: params.get('kind') || '',
    /**
     * P1 媒体 Tab：当前会话的消息类型过滤（image|voice|video|file|transfer），
     * 空串 = 全部。深链 `&media=voice` 可直达；syncUrl 一起进 URL。
     */
    chatMedia: params.get('media') || '',
    /** P1 中栏 kind 分组标签：'' = 全部 | private | group | dm（私信）。会话态，不进 URL。 */
    chatTab: '',
    /** P1 中栏「搜索会话」关键词（客户端过滤，不回库）。 */
    convQuery: '',
    /** P1 会话级 [文件]/[转账类] 计数缓存：key = sumKey()（与聊天窗摘要同一键）。 */
    chatMediaCounts: {},
    /** 当前会话的一页消息。 */
    chatMsgs: [],
    chatTotal: 0,
    chatOffset: 0,
    chatLabel: '',
    chatLoading: false,
    /** D6：后端单页上限被触发时的生效条数（0 = 未截断），页码条据此提示。 */
    chatLimitCap: 0,
    chatSeq: 0,
    /** 树上展开的节点：`app:<code>`、`acc:<code>|<owner>`。 */
    open: {},
    /** 组下已「展开更多」的会话数。 */
    convLimit: {},
    /**
     * 语音转写状态（`GET /bcp/api/transcribe`）。
     *
     * 转写是检材级的批处理，跑在引擎侧后台线程：这里只保存最近一次快照，
     * 运行中每 2.5 秒拉一次。null = 还没问过（或该检材没有语音）。
     */
    asr: null,
    asrTimer: 0,
    /** 上一次快照是否在跑，用来识别「刚跑完」并刷新消息拿文字。 */
    asrWasRunning: false,
    /** 快照属于哪个检材 / 何时拉的，避免切会话时重复请求。 */
    asrTaskId: '',
    asrAt: 0,
    /** 媒体可用性快照（引用/落地/缺失/已识别），检材级，30 秒内复用。 */
    mediaCov: null,
    mediaCovTaskId: '',
    mediaCovAt: 0,
    /**
     * 记录表的「只看未归属会话的消息」筛选：值是应用码（'*' = 不限应用），
     * 空串 = 未启用。由应用头部的「另有 N 条未归属」标签点进来时设置；
     * 任何一次普通的模块切换都会清掉它。
     */
    orphan: '',
    /**
     * 正在做画面识别的那几条（路径 → true）。
     *
     * 视觉调用要几秒到几十秒，单条同步等就会「点了没反应」。先本地置位让按钮
     * 变成「分析中…」，回来再写结果，跟语音转写的处理方式一致。
     */
    descBusy: {},
    /**
     * 图片/视频分析状态（`GET /bcp/api/describe`）。
     *
     * 视频分析条要用它算进度：`video_total` 含未落盘的视频，`video_done` 是
     * 已经有文字（音轨或画面）的条数。
     */
    desc: null,
    descTaskId: '',
    descAt: 0,
    /** 批量识别任务的轮询定时器：任务在跑时每 2 秒拉一次进度。 */
    descTimer: 0,
    /**
     * 「AI 摘要」浮层状态：{key, open, phase, text, meta}。
     *
     * key 绑定当前会话六元组——切会话即失效关闭，摘要绝不张冠李戴；
     * phase: loading（请求中）/ done / error / empty（会话无消息）。
     * 关闭、重试、复制都走 data-act 委托，见 onClick。
     */
    sum: null,
  }

  /** 族标签：树里按族分组，同一份检材几十个模块才不会糊成一片。 */
  const FAMILY_LABEL = {
    chat: '社交聊天',
    basic: '账号资料',
    ecommerce: '交易与支付',
    browser: '上网痕迹',
    other: '其他模块',
  }
  const FAMILY_ORDER = ['chat', 'basic', 'ecommerce', 'browser', 'other']

  const qs = (selector, root) => (root || document).querySelector(selector)

  const fmtNum = (value) => {
    const n = Number(value)
    return Number.isFinite(n) ? n.toLocaleString('zh-CN') : '0'
  }

  /* ── P0 精简目录（设计稿 §3.2）：7 数据域 + 应用语义组 ───────────────────
   * social/posts 属应用语义，V1 不按应用拆分（§4 收窄口径），与数据域同级平铺；
   * 聊天码由应用节点呈现，索引没加载/无会话时兜底进「聊天记录」组。
   * key 与后端 _MODULE_CATALOG 的 domain/type 一一对应。 */
  const CATALOG_LABEL = {
    chat: '聊天记录',
    social: '账号与关系',
    posts: '动态内容',
    comm: '通讯',
    location: '位置与出行',
    payment: '交易与支付',
    media: '媒体与文件',
    web: '上网痕迹',
    device: '应用与设备',
    other: '其他',
  }
  const CATALOG_ORDER = ['chat', 'social', 'posts', 'comm', 'location', 'payment', 'media', 'web', 'device', 'other']
  /** 分组图标配色：复用旧族配色变量，新域映射到最接近的旧族，不加新样式。 */
  const CATALOG_TONE = {
    chat: 'chat', social: 'basic', posts: 'basic', comm: 'basic', location: 'basic',
    payment: 'ecommerce', media: 'basic', web: 'browser', device: 'basic', other: 'other',
  }

  /** 树内计数缩写：≥10 万写成 19.4万，全量数字放 title（设计稿 §5.1）。 */
  function shortCount(value) {
    const n = Number(value) || 0
    if (n < 100000) return fmtNum(n)
    return String(Math.round(n / 1000) / 10).replace(/\.0$/, '') + '万'
  }

  const svg = (body, size) => '<svg viewBox="0 0 24 24" width="' + (size || 16) + '" height="' + (size || 16)
    + '" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
    + body + '</svg>'

  const ICON = {
    back: svg('<path d="m14 6-6 6 6 6"/>', 15),
    caret: svg('<path d="m6 9 6 6 6-6"/>', 14),
    phone: svg('<rect x="7" y="3" width="10" height="18" rx="2.5"/><path d="M10.5 18.5h3"/>', 15),
    search: svg('<circle cx="11" cy="11" r="6.2"/><path d="m16 16 4.2 4.2"/>', 14),
    refresh: svg('<path d="M20 12a8 8 0 1 1-2.6-5.9"/><path d="M20 4v5h-5"/>', 15),
    download: svg('<path d="M12 4v11"/><path d="m8 11 4 4 4-4"/><path d="M5 19h14"/>', 15),
    close: svg('<path d="m6 6 12 12M18 6 6 18"/>', 15),
    copy: svg('<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M15 5H6a2 2 0 0 0-2 2v9"/>', 14),
    file: svg('<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/>', 15),
  }

  /**
   * 缩短末尾的检材名：长包名（`137-…-00001.zip`）在胶囊里只保留头尾，
   * 完整值仍留在左侧树上和 title 里。
   * @param name - 检材名。
   * @returns 便于单行展示的短名。
   */
  function compact(name) {
    const text = String(name || '')
    if (text.length <= 26) return text
    const parts = text.split(/[\\/]/)
    const tail = parts[parts.length - 1] || text
    if (tail.length <= 26) return tail
    return tail.slice(0, 12) + '…' + tail.slice(-9)
  }

  /* ── 值解析 ───────────────────────────────────────────────────────────── */

  /**
   * 枚举值去掉码值前缀：`01(接收)` → `接收`，`0(正常)` → `正常`。
   * @param raw - 原始显示值。
   * @returns 可读标签。
   */
  function labelOf(raw) {
    const text = String(raw || '').trim()
    if (text.length === 0) return ''
    const hit = /[（(]([^（()）]+)[)）]\s*$/.exec(text)
    if (hit) return hit[1].trim()
    return text
  }

  /**
   * 取第一个非空字段。
   * @param fields - 记录字段表。
   * @param keys - 候选字段 key，按优先级排列。
   * @returns 命中的值，未命中为空串。
   */
  function pick(fields, keys) {
    for (const key of keys) {
      const value = fields[key]
      if (value !== undefined && value !== null && String(value).trim().length > 0) return String(value)
    }
    return ''
  }

  /** 聊天模块的字段优先级（GAB 字典 key），换包时按序回退。 */
  const CHAT_FIELD = {
    time: ['H030008', 'H030001', 'H030002', 'H030003'],
    peer: ['B060005', 'B060002', 'B040017'],
    type: ['J050021', 'H040003', 'H040004'],
    content: ['H040001', 'H040004', 'H040005'],
    dir: ['H040002', 'H040005'],
  }

  /**
   * 从消息内容推断消息类型：`[图片]` 之类的方括号前缀就是采集侧的分类，
   * 优先于媒体类型码（后者对文本消息也常是「其他」）。
   * @param content - 消息内容。
   * @param rawType - 媒体类型列原值。
   * @returns 展示用类型名。
   */
  function kindOf(content, rawType) {
    const text = String(content || '')
    const prefix = /^\[([^\]\[]{1,6})\]/.exec(text)
    if (prefix) {
      const name = prefix[1]
      if (/图片|照片/.test(name)) return '图片'
      if (/视频/.test(name)) return '视频'
      if (/语音|音频/.test(name)) return '语音'
      if (/转账|红包|收款|付款/.test(name)) return '转账'
      if (/文件/.test(name)) return '文件'
      if (/链接|分享|位置|名片/.test(name)) return '链接'
      if (/系统/.test(name)) return '系统'
      return name
    }
    const labelled = labelOf(rawType)
    if (labelled.length > 0 && labelled !== '其他' && labelled !== '未填写' && labelled !== '99') return labelled
    return '文本'
  }

  /**
   * 类型标签的配色。
   * @param kind - 类型名。
   * @returns 样式名。
   */
  function chipOf(kind) {
    if (kind === '图片' || kind === '文件') return 'blue'
    if (kind === '视频' || kind === '链接') return 'violet'
    if (kind === '语音') return 'green'
    if (kind === '转账' || kind === '红包') return 'amber'
    return 'gray'
  }

  /* ── 列模型 ───────────────────────────────────────────────────────────── */

  const CHAT_COLUMNS = [
    { id: 'time', label: '时间', width: 150, kind: 'time' },
    { id: 'peer', label: '消息对象', width: 168, kind: 'peer', optional: true },
    { id: 'type', label: '类型', width: 80, kind: 'type', optional: true },
    { id: 'content', label: '内容', width: 'auto', kind: 'content' },
    { id: 'dir', label: '方向', width: 66, kind: 'dir', optional: true },
  ]

  /** 原始记录表默认露几列：再多就只能横向拖，反而看不清。 */
  const AUTO_COLUMNS = 7

  /**
   * 业务关键字段词表：命中即加权。
   * 加权的意义是压过 is_id —— 支付记录里「账号类型」也是 id 列，
   * 但它远不如「昵称 / 金额 / 详细描述」值得占一列。
   */
  const KEYWORD_COLUMNS = [
    ['标题', 26], ['主题', 20], ['金额', 26], ['价格', 26], ['URL', 22],
    ['名称', 22], ['昵称', 20], ['账号', 18], ['号码', 18], ['链接', 18],
    ['内容', 18], ['关键词', 16], ['描述', 16], ['地址', 16], ['备注', 14],
    ['对象', 12], ['结果', 10], ['状态', 8], ['类型', 6],
  ]

  /** 列名关键词加权（取命中里的最高分，避免叠加虚高）。 */
  function keywordScore(label) {
    const text = String(label || '').toUpperCase()
    if (text.length === 0) return 0
    let best = 0
    for (const [word, score] of KEYWORD_COLUMNS) {
      if (text.indexOf(word) >= 0 && score > best) best = score
    }
    return best
  }

  /**
   * 非聊天模块的列模型：按「真有值 + 有信息量」排，不再按 dtype 排。
   *
   * 旧实现给每个时间戳列 +100 再取前 5，于是浏览痕迹的「创建时间/删除时间/
   * 最后更新时间」三个全空列把整张表占满（每格都是「未填写」），真正要看的是
   * 「名称 / URL」；支付记录 42 列只露 5 个，昵称、金额、详细描述全被裁掉。
   * 现在：
   *   1. 全空列（fill=0）不进默认视图，但仍列在「设置列」里可手动打开；
   *   2. 主时间列只留 fill 最高的一个，其余时间列降权；
   *   3. 默认露 AUTO_COLUMNS 列，其余随时可勾。
   */
  function genericColumns(columns) {
    const skip = new Set(['I050008', 'H040006'])
    const usable = (columns || []).filter((column) => !skip.has(column.key))
    if (usable.length === 0) return []
    const fillOf = (column) => Number(column.fill) || 0

    // 主时间列：fill 最高的那个（并列取靠前的）。其余时间列降到末尾。
    const mainTime = usable.filter((column) => column.is_timestamp && fillOf(column) > 0)
      .sort((a, b) => fillOf(b) - fillOf(a))[0] || null

    const scored = usable.map((column, index) => {
      const fill = fillOf(column)
      let score = fill * 120
      if (column === mainTime) score += 90
      else if (column.is_timestamp) score -= 60
      else {
        if (column.dtype === 'varchar' || column.dtype === 'text') score += 25
        if (column.is_id) score += 15
        score += keywordScore(column.label)
        // 全同值列（删除状态恒为「正常」）有值没信息，别占列位。
        if (fill > 0.9 && (Number(column.distinct) || 0) <= 1) score -= 70
      }
      return { column, index, score }
    })

    // 主时间列先占一格，保证它不被高分文本挤掉；其余按分取到 AUTO_COLUMNS。
    const picked = mainTime ? [mainTime] : []
    const ranked = scored.filter((item) => fillOf(item.column) > 0)
      .sort((a, b) => (b.score - a.score) || (a.index - b.index))
    for (const item of ranked) {
      if (picked.length >= AUTO_COLUMNS) break
      if (item.column !== mainTime) picked.push(item.column)
    }
    const pickedKeys = new Set(picked.map((column) => column.key))
    // 未选中的列保留在模型末尾，供「设置列」打开；有值的排前面更好挑。
    const rest = usable.filter((column) => !pickedKeys.has(column.key))
      .sort((a, b) => fillOf(b) - fillOf(a))
    // 第一列之外再留一列吃剩余宽度，长 URL / 详细描述才不至于挤成省略号。
    const stretch = picked.length > 1 ? picked[1].key : ''
    return picked.concat(rest).map((column) => ({
      id: column.key,
      label: column.label || column.key,
      width: column === mainTime ? 158 : (column.key === stretch ? 'auto' : 150),
      kind: column === mainTime ? 'time' : 'text',
      fill: fillOf(column),
      distinct: Number(column.distinct) || 0,
      hiddenByDefault: !pickedKeys.has(column.key),
    }))
  }

  /** 当前模块是否按聊天视图渲染。 */
  function isChat() {
    const found = currentModule()
    return found ? found.family === 'chat' : false
  }

  /** 当前选中的模块摘要。 */
  function currentModule() {
    const list = state.modules[state.taskId] || []
    return list.find((item) => item.module_code === state.moduleCode)
  }

  /** 当前选中的检材摘要。 */
  function currentTask() {
    return state.tasks.find((task) => task.task_id === state.taskId)
  }

  /** 表格实际要画的列（跳过被「设置列」关掉的）。 */
  function visibleColumns() {
    const base = isChat() ? CHAT_COLUMNS : state.columns
    // 可用列数全在 state.hidden 里：聊天列默认 undefined=显示，
    // 原始记录表由 genericColumns 的 hiddenByDefault 把冷门列先关掉。
    return base.filter((column) => !state.hidden[column.id])
  }

  /* ── 数据 ─────────────────────────────────────────────────────────────── */

  async function loadCase() {
    let payload = { cases: [] }
    try {
      payload = await api('cases')
    } catch {
      payload = { cases: [] }
    }
    const list = payload.cases || []
    let found = list.find((item) => item.case.case_id === state.caseId)
    if (!found) {
      let remembered = ''
      try {
        remembered = sessionStorage.getItem('bcp:lastCase') || ''
      } catch {
        remembered = ''
      }
      found = list.find((item) => item.case.case_id === remembered)
      if (found) state.caseId = found.case.case_id
    }
    if (found) {
      state.caseRecord = found.case
      state.tasks = found.tasks || []
      // 记住案件：独立打开数据面板时恢复同一案件，而不是退化成「全部检材」
      // （用户在新案件上传后看到旧检材混列，就是这个键没人写）。
      try {
        if (state.caseId) sessionStorage.setItem('bcp:lastCase', state.caseId)
      } catch {
        // Private mode: nothing to remember.
      }
      return
    }
    // 没有案件上下文（例如直接打开数据面板）：退化为「全部检材」。
    const all = await api('tasks').catch(() => ({ tasks: [] }))
    state.tasks = all.tasks || []
    state.caseId = ''
  }

  async function loadTree() {
    const wanted = state.tasks.slice(0, 8)
    const results = await Promise.all(wanted.map((task) => api('modules', { task: task.task_id })
      .catch(() => ({ modules: [] }))))
    wanted.forEach((task, i) => {
      state.modules[task.task_id] = results[i].modules || []
    })
  }

  /**
   * 按需加载一份检材的模块列表。
   *
   * loadTree 只预取前 8 份（「全部检材」一屏可能有几十个包，全查就是几十次
   * 库查询）；更靠后的检材要等用户展开或深链落到它时才查，否则那棵子树
   * 永远是空的——用户点开一个包却看不到任何模块。
   * @param taskId - 目标检材 id。
   * @returns 是否真的发起了查询（缓存已有则 false，调用方据此决定要不要重绘）。
   */
  async function ensureModules(taskId) {
    if (typeof taskId !== 'string' || taskId.length === 0) return false
    if (state.modules[taskId] !== undefined) return false
    const data = await api('modules', { task: taskId }).catch(() => ({ modules: [] }))
    state.modules[taskId] = data.modules || []
    return true
  }

  /** 默认模块：优先最大的聊天模块，否则最大的模块。 */
  function defaultModule(taskId) {
    const list = state.modules[taskId] || []
    if (list.length === 0) return ''
    const chats = list.filter((item) => item.family === 'chat' && item.record_count > 0)
    const pool = chats.length > 0 ? chats : list
    return pool.slice().sort((a, b) => Number(b.record_count) - Number(a.record_count))[0].module_code
  }

  async function selectModule(taskId, moduleCode, page, orphan) {
    state.taskId = taskId
    state.moduleCode = moduleCode
    state.orphan = typeof orphan === 'string' ? orphan : ''
    // 选中的检材自动展开：替代旧的「当前检材强制展开」——那样用户永远收不回
    // 这棵树。现在只在「点了它」时展开，之后折叠箭头说了算。
    state.folded[taskId] = false
    // 从聊天视图切回原始记录表：清掉会话定位，否则右区仍被聊天窗口占着。
    state.chatApp = ''
    state.chatOwner = ''
    state.chatPeer = ''
    state.chatKind = ''
    state.chatMedia = ''
    state.view = 'records'
    state.query = ''
    state.offset = (page || 0) * PAGE_SIZE
    state.columns = []
    // 换模块＝换列集合：上一模块「设置列」的选择不能带过来（列 key 会串）。
    state.hidden = {}
    state.rows = []
    state.total = 0
    state.stats = null
    state.loading = true
    renderMain()
    // 先取一页记录：非聊天模块的 Top 列要从这一页的列描述里挑，列没回来
    // 就算不出分组维度。
    await loadPage()
    void loadStats()
  }

  async function loadPage() {
    const seq = ++state.seq
    state.loading = true
    renderMain('rows')
    let payload
    try {
      payload = await api('browse', {
        task: state.taskId,
        module: state.moduleCode,
        offset: state.offset,
        limit: PAGE_SIZE,
        ...(state.query.length > 0 ? { q: state.query } : {}),
        ...(state.orphan.length > 0 ? { orphan: state.orphan } : {}),
      })
    } catch (error) {
      state.loading = false
      if (seq !== state.seq) return
      // P4：失败分型——错误文案落 state 供「加载失败+重试」占位，toast 保留即时反馈。
      state.loadErr = error instanceof Error ? error.message : String(error)
      toast(state.loadErr)
      renderMain()
      return
    }
    if (seq !== state.seq) return
    state.loading = false
    state.loadErr = ''
    state.rows = payload.records || []
    state.total = Number(payload.total) || 0
    state.rawColumns = payload.columns || state.rawColumns
    if (!isChat()) {
      state.columns = genericColumns(payload.columns)
      // 冷门列（全空 / 被挤出前 N）默认收起；用户手点过的列已有明确值，不再覆盖。
      state.columns.forEach((column) => {
        if (state.hidden[column.id] === undefined && column.hiddenByDefault) {
          state.hidden[column.id] = true
        }
      })
    }
    syncUrl()
    renderTree()
    renderMain('rows')
    const wrap = qs('.db-tablewrap')
    if (wrap) wrap.scrollTop = 0
  }

  function syncUrl() {
    // 阶段二路由化：view/case 已进路径（/bcp/cases/<id>/data），query 只留子
    // 状态键；pathname 保持当前路径不变。replaceState 不新增历史条目（§9）。
    const next = new URLSearchParams(location.search)
    next.delete('view')
    next.delete('case')
    if (state.taskId.length > 0) next.set('task', state.taskId)
    else next.delete('task')
    if (state.moduleCode.length > 0) next.set('module', state.moduleCode)
    else next.delete('module')
    // 聊天定位：应用 / 账号 / 类型 / 会话，刷新后回到同一个聊天窗口。
    const chatKeys = [['app', state.chatApp], ['owner', state.chatOwner],
      ['kind', state.chatKind], ['peer', state.chatPeer],
      ['media', state.chatMedia]]
    for (const [key, value] of chatKeys) {
      if (value && value.length > 0) next.set(key, value)
      else next.delete(key)
    }
    // 交接记录只消费一次：留着会让后续刷新反复跳回那条消息。
    next.delete('record')
    next.delete('mode')
    next.delete('ov')
    history.replaceState(null, '', location.pathname + '?' + next.toString())
    saveSnapshot()
  }

  /* ── 视图快照 ─────────────────────────────────────────────────────────── */
  //
  // 宿主切换侧栏模块会重挂面板：iframe 随之重建，页面状态（选中哪个应用、
  // 哪个会话、翻到第几页）本来会一起丢掉。把「正在看什么」写进 sessionStorage，
  // 重新挂载时先按快照落位；URL 上的显式交接（线索/引用证据）优先级更高。

  const SNAPSHOT_KEY = 'bcp:dataView'

  function saveSnapshot() {
    if (state.taskId.length === 0) return
    const snap = {
      caseId: state.caseId,
      taskId: state.taskId,
      moduleCode: state.moduleCode,
      view: state.view,
      chatApp: state.chatApp,
      chatOwner: state.chatOwner,
      chatPeer: state.chatPeer,
      chatKind: state.chatKind,
      chatMedia: state.chatMedia,
      offset: state.offset,
      chatOffset: state.chatOffset,
      ovFolded: state.ovFolded,
      open: state.open,
      convLimit: state.convLimit,
      folded: state.folded,
      showAll: state.showAll,
    }
    try {
      sessionStorage.setItem(SNAPSHOT_KEY, JSON.stringify(snap))
    } catch {
      // 隐私模式：快照存不下，切换后回到默认位置。
    }
  }

  function loadSnapshot() {
    try {
      const raw = sessionStorage.getItem(SNAPSHOT_KEY)
      if (!raw) return null
      const snap = JSON.parse(raw)
      return snap && typeof snap === 'object' ? snap : null
    } catch {
      return null
    }
  }

  function applySnapshot(snap) {
    const text = (value) => (typeof value === 'string' ? value : '')
    state.moduleCode = text(snap.moduleCode)
    state.view = snap.view === 'overview' ? 'overview' : 'records'
    state.chatApp = text(snap.chatApp)
    state.chatOwner = text(snap.chatOwner)
    state.chatPeer = text(snap.chatPeer)
    state.chatKind = text(snap.chatKind)
    state.chatMedia = text(snap.chatMedia)
    state.offset = Math.max(0, Number(snap.offset) || 0)
    state.chatOffset = Math.max(0, Number(snap.chatOffset) || 0)
    state.ovFolded = snap.ovFolded === true
    if (snap.open && typeof snap.open === 'object') state.open = snap.open
    if (snap.convLimit && typeof snap.convLimit === 'object') state.convLimit = snap.convLimit
    if (snap.folded && typeof snap.folded === 'object') state.folded = snap.folded
    if (snap.showAll && typeof snap.showAll === 'object') state.showAll = snap.showAll
  }

  /** 取出交接过来要定位的记录（URL 优先，其次 sessionStorage 里的一次性标记）。 */
  function takePendingRecord() {
    // 无论走哪条路，一次性标记都要清掉：留着会在下次普通打开时又跳一次。
    let stored = null
    try {
      const raw = sessionStorage.getItem('bcp:pendingRecord')
      if (raw) {
        sessionStorage.removeItem('bcp:pendingRecord')
        stored = JSON.parse(raw)
      }
    } catch {
      stored = null
    }
    const fromUrl = params.get('record') || ''
    if (fromUrl.length > 0) return { recordId: fromUrl, taskId: '' }
    if (stored && typeof stored.recordId === 'string') {
      return { recordId: stored.recordId, taskId: typeof stored.taskId === 'string' ? stored.taskId : '' }
    }
    return { recordId: '', taskId: '' }
  }

  /**
   * 「定位原文」：把一条记录还原到它所在的界面。
   * 聊天消息 → 打开所属会话、翻到那条消息所在页并高亮；其他模块 → 记录表 + 抽屉。
   * @param recordId - 目标记录 id。
   * @param taskId - 记录所属检材；省略时用当前检材。
   * @returns 是否定位成功。
   */
  async function openAtRecord(recordId, taskId) {
    const rid = String(recordId || '')
    if (rid.length === 0) return false
    const wanted = String(taskId || '')
    if (wanted.length > 0 && state.tasks.some((task) => task.task_id === wanted)) {
      state.taskId = wanted
    }
    if (state.taskId.length === 0) return false
    await ensureChatIndex(state.taskId)
    let hit = null
    try {
      hit = await api('chatLocate', { task: state.taskId, record: rid })
    } catch {
      hit = null
    }
    if (hit && hit.chat === true) {
      await selectChat(state.taskId, hit.app_code || '', hit.owner_account || '',
        hit.kind === 'group' ? 'group' : 'private', hit.module_code || '',
        hit.peer_account || '', rid)
      return true
    }
    const moduleCode = (hit && hit.module_code) || state.moduleCode || params.get('module') || ''
    if (moduleCode.length > 0) await selectModule(state.taskId, moduleCode, 0)
    else {
      // 记录定位失败（如 id 失效）也要把树/主区画出来，不能只剩一只抽屉。
      renderTree()
      renderMain()
    }
    await openRecord(rid)
    return true
  }

  /* ── 外壳 ─────────────────────────────────────────────────────────────── */

  function renderShell() {
    qs('#app').innerHTML =
      '<div class="db-app">'
      + '<div class="db-bar">'
      + '<button class="db-back" type="button" data-act="back">' + ICON.back + '返回</button>'
      + '<h1 class="db-case" id="dbCase">—</h1>'
      + '<div class="db-pick">'
      + '<button class="db-pick-btn" type="button" id="dbPickBtn" data-act="pick" aria-haspopup="listbox" aria-expanded="false">'
      + ICON.phone
      + '<span class="label" id="dbPickLabel">请选择 / 输入持有人、检材</span>'
      + '<span class="chev">' + ICON.caret + '</span>'
      + '</button>'
      + '<div class="db-pick-panel" id="dbPickPanel"></div>'
      + '</div>'
      + '<div class="db-grow"></div>'
      + '<div class="db-search">' + ICON.search
      + '<input id="dbGlobal" type="search" placeholder="分析结果搜索" autocomplete="off">'
      + '</div>'
      + '<div class="db-hits" id="dbHits"></div>'
      + '<button class="db-iconbtn" type="button" data-act="refresh" title="刷新" aria-label="刷新">' + ICON.refresh + '</button>'
      + '</div>'
      + '<div class="db-body">'
      + '<aside class="db-tree" id="dbTree"></aside>'
      // P1 聊天三栏的中栏：默认 hidden（非聊天场景一律两栏，DOM 也不渲染内容），
      // 进入聊天上下文时由 renderMain 置 show 并填充（会话/账号列表）。
      + '<aside class="db-mid" id="dbMid" hidden></aside>'
      + '<main class="db-main" id="dbMain"></main>'
      + '</div>'
      + '<div class="db-drawer" id="dbDrawer"></div>'
      + '<div class="db-selq" id="dbSelQ"></div>'
      + '</div>'
  }

  function bindShell() {
    const app = qs('.db-app')
    app.addEventListener('click', onClick)
    app.addEventListener('keydown', (event) => {
      // 标了 role=button 的非按钮元素（如「另有 N 条未归属」标签）要能用键盘触发，
      // 否则 Tab 能聚焦却按不动。
      if (event.key !== 'Enter' && event.key !== ' ') return
      if (!(event.target instanceof Element)) return
      if (!event.target.closest('[data-act="gap"], [data-act="orphan-off"]')) return
      event.preventDefault()
      onClick(event)
    })
    // 页码条每次取数都会重建，回车键走事件委托，避免绑定丢失。
    app.addEventListener('keydown', (event) => {
      const target = event.target
      if (target instanceof HTMLElement && target.id === 'dbJump') jumpKey(event)
    })
    const globalInput = qs('#dbGlobal')
    globalInput.addEventListener('input', debounce(() => {
      void runGlobalSearch(globalInput.value.trim())
    }, 320))
    globalInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') void runGlobalSearch(globalInput.value.trim())
      if (event.key === 'Escape') hideHits()
    })
    document.addEventListener('click', (event) => {
      const target = event.target
      if (!(target instanceof Node)) return
      const panel = qs('#dbPickPanel')
      const pickBtn = qs('#dbPickBtn')
      if (panel && pickBtn && !panel.contains(target) && !pickBtn.contains(target)) {
        panel.classList.remove('show')
      }
      const hits = qs('#dbHits')
      const global = qs('#dbGlobal')
      if (hits && global && !hits.contains(target) && !global.closest('.db-search').contains(target)) {
        hideHits()
      }
      const cols = qs('#dbCols')
      if (cols && !cols.contains(target) && !target.closest('.db-coltab')) cols.classList.remove('show')
    })
    // 「设置列」面板每勾一次都会整块重绘，绑在旧节点上的 onchange 随之丢失，
    // 表现为「勾第二下列就没反应」。改成委托，节点重建也不影响。
    document.addEventListener('change', (event) => {
      const input = event.target
      if (!(input instanceof HTMLInputElement)) return
      const key = input.getAttribute('data-col')
      if (key === null) return
      state.hidden[key] = !input.checked
      renderMain()
      const panel = qs('#dbCols')
      if (panel) panel.classList.add('show')
    })
    bindSelectionQuickQuery()
  }

  /* ── 划词落查：聊天/表格正文选中文字 → 浮出快捷查询按钮 ───────────────── */

  /** 选区浮层的三个动作：
   *  查此人 → 线索页搜索框预填（URL q= 一次消费）；
   *  查转账 → 资金流水标签页（bcp:moneyQ 暂存，资金页建成后自动接通）；
   *  建链  → AI 分析面板（宿主 postMessage 路由 bcp:open-analysis）。 */
  function bindSelectionQuickQuery() {
    const host = qs('#dbSelQ')
    if (!host) return
    document.addEventListener('mouseup', (event) => {
      // 点在浮层上不隐藏（按钮自己的 click 处理）。
      if (event.target instanceof Node && host.contains(event.target)) return
      // 延迟一拍：mouseup 先于 selectionchange 收尾，立即读 selection 是稳定的，
      // 但点击别处清空选区的场景要放行隐藏。
      window.setTimeout(() => {
        const sel = window.getSelection()
        const text = sel ? String(sel.toString()).trim() : ''
        if (text.length < 2 || text.length > 30) {
          host.classList.remove('show')
          return
        }
        // 只在记录正文区触发（消息气泡/表格单元格），点侧栏/顶栏不浮出。
        const anchor = (sel && sel.anchorNode instanceof Node) ? sel.anchorNode : null
        const main = qs('#dbMain')
        if (!anchor || !main || !main.contains(anchor)) {
          host.classList.remove('show')
          return
        }
        const rect = sel.getRangeAt(0).getBoundingClientRect()
        // 类型启发：纯数字（账号/金额）优先查转账；2-4 个汉字优先查此人。
        const isNumeric = /^\d{4,20}$/.test(text)
        const isShortName = /^[\u4e00-\u9fa5·]{2,4}$/.test(text)
        const moneyFirst = isNumeric
        const personFirst = isShortName && !isNumeric
        host.innerHTML = '<span class="db-selq-q">「' + esc(text.slice(0, 16)) + (text.length > 16 ? '…' : '') + '」</span>'
          + '<button class="db-selq-btn' + (personFirst ? ' hot' : '') + '" type="button" data-selq="person">查此人</button>'
          + '<button class="db-selq-btn' + (moneyFirst ? ' hot' : '') + '" type="button" data-selq="money">查转账</button>'
          + '<button class="db-selq-btn" type="button" data-selq="chain">建链</button>'
        host.style.left = Math.max(8, Math.min(rect.left + window.scrollX, window.innerWidth - 260)) + 'px'
        host.style.top = Math.max(8, rect.top + window.scrollY - 44) + 'px'
        host.classList.add('show')
      }, 0)
    })
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') host.classList.remove('show')
    })
    host.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-selq]')
      if (!btn) return
      const sel = window.getSelection()
      const text = sel ? String(sel.toString()).trim() : ''
      host.classList.remove('show')
      if (text.length === 0) return
      const kind = btn.getAttribute('data-selq')
      if (kind === 'person') return jumpCluesWithQuery(text)
      if (kind === 'money') return jumpMoneyWithQuery(text)
      if (kind === 'chain') return jumpAnalysisWithQuery(text)
    })
  }

  /** 跳线索页并预填搜索：宿主内发 bcp:open-clues + localStorage 带词；独立窗口直接 URL。 */
  function jumpCluesWithQuery(text) {
    try { localStorage.setItem('bcp:clueQ', text) } catch { /* 隐私模式退回 URL */ }
    if (window.parent && window.parent !== window) {
      try {
        window.parent.postMessage({ type: 'bcp:open-clues', caseId: state.caseId || undefined }, location.origin)
        return
      } catch { /* 跨域退页内跳转 */ }
    }
    const search = new URLSearchParams()
    if (state.taskId) search.set('task', state.taskId)
    search.set('q', text)
    // 阶段二路径化：fallback URL 从 query 形态改为路径形态（router.js 构造，
    // routeHref 会继承非路由键参数再叠加这里的子状态）。
    location.href = window.BcpRouter.routeHref('clues', {
      caseId: state.caseId.length > 0 ? state.caseId : undefined,
      params: search,
    })
  }

  /** 跳资金流水（资金标签页消费 bcp:moneyQ + URL tab=money 直达资金标签）。 */
  function jumpMoneyWithQuery(text) {
    try { localStorage.setItem('bcp:moneyQ', text) } catch { /* 同上 */ }
    if (window.parent && window.parent !== window) {
      try {
        window.parent.postMessage({ type: 'bcp:open-clues', caseId: state.caseId || undefined, tab: 'money' }, location.origin)
        return
      } catch { /* 跨域退页内跳转 */ }
    }
    const search = new URLSearchParams()
    if (state.taskId) search.set('task', state.taskId)
    search.set('tab', 'money')
    location.href = window.BcpRouter.routeHref('clues', {
      caseId: state.caseId.length > 0 ? state.caseId : undefined,
      params: search,
    })
  }

  /** 建链：切到 AI 分析面板（宿主路由），划词暂存供分析页预填。 */
  function jumpAnalysisWithQuery(text) {
    try { localStorage.setItem('bcp:chainQ', text) } catch { /* 同上 */ }
    if (window.parent && window.parent !== window) {
      try {
        window.parent.postMessage({
          type: 'bcp:open-analysis',
          caseId: state.caseId || undefined,
          taskId: state.taskId || undefined,
        }, location.origin)
        return
      } catch { /* 跨域退页内跳转 */ }
    }
    // §1.3：analysis 不是页面路由——独立页 302 链落到案件详情（宿主接手研判）。
    const search = new URLSearchParams()
    if (state.taskId) search.set('task', state.taskId)
    location.href = window.BcpRouter.routeHref('case', {
      caseId: state.caseId.length > 0 ? state.caseId : undefined,
      params: search,
    })
  }

  /**
   * 点击分发（带兜底）：单个动作抛错不能把整页交互卡死。
   *
   * 之前 onClick 是裸函数——任何一次动作里抛错（比如某个会话的对话树字段
   * 形态异常），这次点击就静默失效，后续 DOM 也不再更新，用户以为「点了没
   * 反应 / 对话框没了」。这里就地接住，把原因 toast 出来，页面其余部分照常。
   * @param event - 冒泡到 .db-app 的点击事件。
   */
  function onClick(event) {
    try {
      return onClickInner(event)
    } catch (error) {
      console.error('[browse] 点击动作失败：', error)
      const why = error instanceof Error ? error.message : String(error)
      toast('操作失败：' + why + '（其余内容不受影响）')
    }
    return undefined
  }

  function onClickInner(event) {
    const target = event.target
    if (!(target instanceof Element)) return
    const action = target.closest('[data-act]')
    if (action) {
      const act = action.getAttribute('data-act')
      if (act === 'back') return goBack()
      if (act === 'refresh') return reload()
      if (act === 'pick') return togglePicker()
      if (act === 'task') return toggleTask(action.getAttribute('data-task'))
      if (act === 'fold') return focusTask(action.getAttribute('data-task'))
      if (act === 'pick-holder') {
        // 点持有人 = 按持有人筛选检材；再点一次取消筛选。这里重绘会把被点的
        // 按钮从 DOM 上摘掉，随后的「面板外点击」监听会把脱离节点误判为面板
        // 外而收起面板，所以拦下冒泡。
        event.stopPropagation()
        const holder = action.getAttribute('data-holder') || ''
        state.holderFilter = state.holderFilter === holder ? '' : holder
        return renderPickerList(qs('#dbPickInput') ? qs('#dbPickInput').value : '')
      }
      if (act === 'module') {
        return void selectModule(action.getAttribute('data-task'), action.getAttribute('data-module'), 0)
      }
      if (act === 'gap') {
        // 点「另有 N 条未归属」：这些行不在任何会话里，唯一能看到原文的地方是
        // 它们所在的原始模块记录表（私聊 020500 / 群聊 020600）。带上 orphan 筛选
        // 落地——不加过滤就是把人丢进几万行的原始记录表里自己找那两千多条。
        return void selectModule(action.getAttribute('data-task'), action.getAttribute('data-module'), 0,
          action.getAttribute('data-app') || '')
      }
      if (act === 'orphan-off') {
        return void selectModule(action.getAttribute('data-task'), action.getAttribute('data-module'), 0)
      }
      if (act === 'cappfold') {
        // 点应用行的箭头（caret）：只切换这一支的展开/收起，不改选中项。
        // 整行（capp）也是同一套切换口径，箭头只是更小的命中区。
        const key = 'app:' + (action.getAttribute('data-app') || '')
        state.open[key] = !state.open[key]
        return void renderTree()
      }
      if (act === 'catgrp') {
        // 数据域/应用语义组节点：点整行只切换展开/收起，组内模块行才是入口。
        // 以渲染出的展开态（classList）为基准翻转：组可能仅因「选中项在组内」
        // 而默认展开（state.open 未记录），按存储值翻转会与视觉相反。
        const key = action.getAttribute('data-key') || ''
        const opening = !action.classList.contains('open')
        state.open[key] = opening
        return void renderTree()
      }
      if (act === 'capp') {
        // 点应用行整行 = 切换展开/收起：收起只收树、不动选中项；展开顺带选中
        // 它。与箭头（cappfold）同一交互口径，整行都是命中区。
        const code = action.getAttribute('data-app') || ''
        const key = 'app:' + code
        const opening = !state.open[key]
        state.open[key] = opening
        if (opening) return void selectApp(action.getAttribute('data-task'), code)
        return void renderTree()
      }
      if (act === 'cacc') {
        // 账号行：树与中栏账号清单共用。好友/群会话清单已收进中栏，这里只选中。
        return void selectAccount(action.getAttribute('data-task'), action.getAttribute('data-app') || '',
          action.getAttribute('data-owner') || '')
      }
      if (act === 'cmore') {
        // 中栏会话清单的「展开其余」：只换列表，不动树。
        const key = action.getAttribute('data-key') || ''
        state.convLimit[key] = (Number(state.convLimit[key]) || 40) + 120
        const listEl = qs('#dbMidList')
        if (listEl) listEl.innerHTML = midConvRowsHtml()
        return
      }
      if (act === 'cchat') {
        return void selectChat(
          action.getAttribute('data-task'),
          action.getAttribute('data-app'),
          action.getAttribute('data-owner'),
          action.getAttribute('data-kind'),
          action.getAttribute('data-module'),
          action.getAttribute('data-peer'),
        )
      }
      if (act === 'cchatrow') {
        return void selectChat(
          action.getAttribute('data-task'),
          action.getAttribute('data-app'),
          action.getAttribute('data-owner'),
          action.getAttribute('data-kind'),
          action.getAttribute('data-module'),
          action.getAttribute('data-peer'),
        )
      }
      if (act === 'cconv') {
        // P1 中栏会话行：与树上点会话同一入口（selectChat），三栏保持不动。
        return void selectChat(
          action.getAttribute('data-task'),
          action.getAttribute('data-app'),
          action.getAttribute('data-owner'),
          action.getAttribute('data-kind'),
          action.getAttribute('data-module'),
          action.getAttribute('data-peer'),
        )
      }
      if (act === 'mtab') {
        // P1 中栏 kind 分组标签：私聊/群聊/私信/全部，客户端过滤当前列表。
        state.chatTab = action.getAttribute('data-tab') || ''
        return void syncLayout()
      }
      if (act === 'mediatab') {
        // P1 媒体 Tab：切类型过滤重拉第一页；Tab 条与 URL 即时同步。
        const media = action.getAttribute('data-media') || ''
        if (media === state.chatMedia) return
        state.chatMedia = media
        renderMediaTabs()
        syncUrl()
        return void loadChatPage(1)
      }
      if (act === 'cpage') {
        const page = Number(action.getAttribute('data-page'))
        if (Number.isFinite(page) && page >= 1) return void loadChatPage(page)
        return
      }
      // P4：失败占位的重试按钮——聊天会话重拉当前页，记录表重拉当前页。
      if (act === 'reload') {
        state.loadErr = ''
        if (state.chatPeer.length > 0) {
          const page = Math.floor(state.chatOffset / chatPageEffective()) + 1
          return void loadChatPage(Math.max(1, page))
        }
        renderMain()
        return void loadPage()
      }
      if (act === 'asr-start') {
        return void startAsr(false)
      }
      if (act === 'asr-cancel') {
        return void startAsr(true)
      }
      if (act === 'describe') {
        // 按钮在 <a>/<video> 旁边，别让点击冒泡到媒体的默认行为上。
        event.preventDefault()
        event.stopPropagation()
        return void describeOne(action)
      }
      if (act === 'desc-ctl') {
        event.preventDefault()
        return void descCtl(
          String(action.getAttribute('data-action') || 'start'),
          String(action.getAttribute('data-kind') || 'image'))
      }
      if (act === 'more') {
        // 任务级「展开其余 N 个模块」语义固定为露出全部隐藏模块：showAll 只对
        // 已展开的组生效，且收起的组整组计入 hidden——仅翻转 showAll 在「全部
        // 组收着」或「展开过又逐组收起」的场景都会让渲染毫无变化（死按钮）。
        const taskId = action.getAttribute('data-task')
        state.showAll[taskId] = true
        for (const item of (state.modules[taskId] || [])) {
          state.open['dom:' + catalogGroupKey(item)] = true
        }
        return renderTree()
      }
      if (act === 'less') {
        // 「收起模块」只把各组退回每组前 GROUP_TOP 行，不收组本身。
        const taskId = action.getAttribute('data-task')
        state.showAll[taskId] = false
        return renderTree()
      }
      if (act === 'page') {
        const page = Number(action.getAttribute('data-page'))
        if (Number.isFinite(page) && page >= 0) {
          state.offset = page * PAGE_SIZE
          return void loadPage()
        }
        return
      }
      if (act === 'export') return exportCsv()
      if (act === 'cols') return toggleCols()
      if (act === 'view') {
        state.view = action.getAttribute('data-view') === 'overview' ? 'overview' : 'records'
        saveSnapshot()
        return renderMain()
      }
      if (act === 'ovfold') {
        state.ovFolded = !state.ovFolded
        saveSnapshot()
        return renderMain()
      }
      if (act === 'rank') {
        const value = action.getAttribute('data-value') || ''
        if (value.length === 0) return
        state.query = value
        state.offset = 0
        renderMain()
        return void loadPage()
      }
      if (act === 'record') {
        return void openRecord(action.getAttribute('data-record'))
      }
      if (act === 'hit') {
        return void jumpToHit(Number(action.getAttribute('data-hit')))
      }
      if (act === 'sum') {
        // 开着时再点 = 收起；避免重复请求。
        if (state.sum && state.sum.open) {
          state.sum = null
          return renderSumUi()
        }
        return void fetchSummary(false)
      }
      if (act === 'sum-close') {
        state.sum = null
        return renderSumUi()
      }
      if (act === 'sum-refresh') {
        return void fetchSummary(true)
      }
      if (act === 'sum-copy') {
        const text = (state.sum && state.sum.text) || ''
        if (text.length > 0 && navigator.clipboard) void navigator.clipboard.writeText(text)
        toast('摘要已复制')
        return
      }
      if (act === 'detail-close') return closeDrawer()
    }
    const row = target.closest('tr[data-record]')
    if (row) return void openRecord(row.getAttribute('data-record'))
    // 点气泡看这条消息的原始字段（层级、删除状态、附件路径都在里面）。
    const bubble = target.closest('.db-bubble[data-record]')
    if (bubble) return void openRecord(bubble.getAttribute('data-record'))
    // 系统提示行（撤回/红包/入群…）同样是证据：点开看原始字段。
    const sysline = target.closest('.db-sysline[data-record]')
    if (sysline) return void openRecord(sysline.getAttribute('data-record'))
  }

  function goBack() {
    // Carry the evidence back so the info panel reopens on the same 检材
    // instead of falling back to the first one.
    const message = {
      type: 'bcp:open-case',
      caseId: state.caseId || undefined,
      taskId: state.taskId || undefined,
    }
    if (window.parent && window.parent !== window) {
      try {
        window.parent.postMessage(message, location.origin)
        return
      } catch {
        // 跨域宿主：退回页内跳转。
      }
    }
    // 阶段二路径化：fallback URL 改为路径形态（§2.1 /bcp/cases/<id>）。
    location.href = window.BcpRouter.routeHref('case', {
      caseId: state.caseId.length > 0 ? state.caseId : undefined,
      params: state.taskId ? { task: state.taskId } : undefined,
    })
  }

  function reload() {
    if (state.moduleCode.length === 0) return void bootData()
    return void loadPage()
  }

  function debounce(fn, wait) {
    let timer = 0
    return (...args) => {
      window.clearTimeout(timer)
      timer = window.setTimeout(() => fn(...args), wait)
    }
  }

  /* ── 检材选择器 ───────────────────────────────────────────────────────── */

  function togglePicker() {
    const panel = qs('#dbPickPanel')
    const button = qs('#dbPickBtn')
    if (panel.classList.contains('show')) {
      panel.classList.remove('show')
      button.setAttribute('aria-expanded', 'false')
      return
    }
    renderPicker('')
    panel.classList.add('show')
    button.setAttribute('aria-expanded', 'true')
    const input = qs('#dbPickInput')
    if (input) input.focus()
  }

  function renderPicker(filter) {
    const panel = qs('#dbPickPanel')
    panel.innerHTML =
      '<div class="db-pick-search">' + ICON.search
      + '<input id="dbPickInput" type="text" placeholder="输入检材名称或持有人" autocomplete="off">'
      + '</div><div id="dbPickList"></div>'
    const input = qs('#dbPickInput')
    input.value = filter
    renderPickerList(filter)
    input.addEventListener('input', () => renderPickerList(input.value))
  }

  function renderPickerList(filter) {
    const host = qs('#dbPickList')
    if (host === null) return
    const key = filter.trim().toLowerCase()
    // 持有人来自证据本身（GAB 010100 的检材持有人姓名），不是案件登记的
    // 调查人员——办案人不是机主。多包持有不同人时，点持有人即筛选其检材。
    const holders = []
    const seen = new Set()
    for (const task of state.tasks) {
      const holder = String(task.holder || '').trim()
      if (holder.length === 0 || seen.has(holder)) continue
      seen.add(holder)
      holders.push(holder)
    }
    const holderFilter = state.holderFilter || ''
    const items = state.tasks.filter((task) => {
      if (holderFilter.length > 0 && String(task.holder || '').trim() !== holderFilter) return false
      return key.length === 0 || String(task.archive_name || '').toLowerCase().includes(key)
    })

    const people = holders
      .filter((holder) => key.length === 0 || holder.toLowerCase().includes(key))
      .map((holder) => '<button class="db-pick-item' + (holder === holderFilter ? ' active' : '')
        + '" type="button" data-act="pick-holder" data-holder="' + esc(holder) + '">'
        + ICON.phone
        + '<span class="who">' + esc(holder) + '</span><span class="num">持有人</span></button>')

    host.innerHTML =
      (people.length > 0 ? '<div class="db-pick-sec">持有人</div>' + people.join('') : '')
      + '<div class="db-pick-sec">' + (holderFilter.length > 0 ? '检材（持有人：' + esc(holderFilter) + '）' : '检材') + '</div>'
      + (items.length === 0
        ? '<div class="db-hit-empty">没有匹配的检材</div>'
        : items.map((task) => '<button class="db-pick-item' + (task.task_id === state.taskId ? ' active' : '')
          + '" type="button" data-act="fold" data-task="' + esc(task.task_id) + '">'
          + ICON.file
          + '<span class="who">' + esc(task.archive_name || task.task_id) + '</span>'
          + '<span class="num">' + fmtNum(task.total_rows) + ' 条</span></button>').join(''))
  }

  /** 从选择器选中一份检材：展开它并选中默认模块。 */
  function focusTask(taskId) {
    qs('#dbPickPanel').classList.remove('show')
    state.folded[taskId] = false
    const list = state.modules[taskId] || []
    if (list.length === 0) {
      toast('这份检材还没有解析入库的记录')
      renderTree()
      return
    }
    if (taskId === state.taskId && state.moduleCode.length > 0) {
      renderTree()
      return
    }
    void selectModule(taskId, defaultModule(taskId), 0)
  }

  function toggleTask(taskId) {
    state.folded[taskId] = state.folded[taskId] !== false ? false : true
    renderTree()
    // 展开时补上这份检材的聊天索引（首屏只加载当前检材，省掉多余的库查询）。
    if (state.folded[taskId] === false) {
      void ensureChatIndex(taskId).then(() => renderTree())
      // 模块列表同理：前 8 份之外的包还没预取，展开这一刻才查（查到了要重绘，
      // 否则展开的子树仍是空的）。
      void ensureModules(taskId).then((fetched) => { if (fetched) renderTree() })
      return
    }
    // 收起检材 = 子树整体隐藏：正在看的模块/会话若属于它，中栏与右区一并清空，
    // 不留「树上已经看不到出处」的残留内容。
    if (state.taskId === taskId) clearTaskView()
  }

  /** 清掉当前检材的选中视图：中栏与右区回到空态，URL/快照同步收掉定位参数。 */
  function clearTaskView() {
    state.taskId = ''
    state.moduleCode = ''
    state.view = 'records'
    state.orphan = ''
    state.chatApp = ''
    state.chatOwner = ''
    state.chatPeer = ''
    state.chatKind = ''
    state.chatMedia = ''
    state.chatTab = ''
    state.convQuery = ''
    state.chatMsgs = []
    state.chatTotal = 0
    state.chatOffset = 0
    state.chatLabel = ''
    state.offset = 0
    state.total = 0
    state.rows = []
    state.loadErr = ''
    const pickLabel = qs('#dbPickLabel')
    if (pickLabel) pickLabel.textContent = '请选择 / 输入持有人、检材'
    const pickBtn = qs('#dbPickBtn')
    if (pickBtn) pickBtn.classList.remove('filled')
    syncUrl()
    renderMain()
  }

  /* ── 聊天导航：应用 → 账号（会话清单在中栏） ─────────────────────────── */

  /** 聊天应用配色：一眼分辨微信/QQ/快手/抖音，取不到就按码散列到一个中性色。 */
  const APP_TONE = {
    微信: 'wechat',
    QQ: 'qq',
    快手: 'kuaishou',
    抖音: 'douyin',
    支付宝: 'alipay',
    淘宝: 'taobao',
    微博: 'weibo',
    小红书: 'redbook',
    陌陌: 'momo',
    钉钉: 'dingtalk',
  }

  /** 应用色块里的字：社交应用看名字就能认，两个字符以内。 */
  function appGlyph(name) {
    const text = String(name || '').trim()
    if (text.length === 0) return '?'
    if (/^QQ$/i.test(text)) return 'QQ'
    if (/^[A-Za-z]+$/.test(text)) return text.slice(0, 2).toUpperCase()
    return text.slice(0, 1)
  }

  /**
   * 一个检材的聊天索引（应用 / 账号 / 会话）。首次访问时从服务端拉全量：
   * 一份检材最多几百个会话，一次取回后树展开、切会话都不再回库，交互是即时的。
   * @param taskId - 检材 id。
   * @returns 索引对象（可能尚未加载完成）。
   */
  function chatIndexOf(taskId) {
    if (!state.chatIndex[taskId]) {
      state.chatIndex[taskId] = { apps: [], accounts: {}, convs: {}, unattributed: null, loading: false, loaded: false, retried: false }
    }
    return state.chatIndex[taskId]
  }

  async function ensureChatIndex(taskId) {
    const index = chatIndexOf(taskId)
    if (index.loaded || index.loading || taskId.length === 0) return index
    index.loading = true
    try {
      // 一次读整棵树：应用 → 本机账号 → 会话。之前是「1 + 2×应用数」个请求
      // （四应用九个往返、串行等前端逐个 await），进聊天模块要先空等近 1s。
      const payload = await api('chatIndex', { task: taskId })
      index.apps = payload.platforms || []
      index.accounts = payload.accounts || {}
      index.convs = payload.conversations || {}
      // 进不了会话树的聊天行（对方账号/应用码为空）。老宿主不返回这一节 → null，界面不显示。
      index.unattributed = payload.unattributed || null
      index.loaded = true
      index.retried = false
    } catch {
      // 失败不能静默：树上整个缺应用行时，用户只会以为「数据丢了」。这里
      // **不清空**已有索引：清空只会把「微信」整支从树上摘掉——那正是用户口中
      // 「聊天对话框忽然消失」的样子。保留旧索引 + 自动补拉一次（多为后端/
      // 网络瞬时抖动），仍失败才提示手动刷新。
      // 先自动补拉一次（多为后端/网络瞬时抖动），仍失败才提示手动刷新。
      // 重试仅在当前检材仍在前台且尚未加载成功时发起，切走后不堆无效请求；
      // 重新进入该检材时 ensureChatIndex 会因 loaded=false 自然再拉。
      if (index.retried) {
        toast('会话树加载失败，请刷新页面重试')
      } else if (state.taskId === taskId && !index.loaded) {
        index.retried = true
        setTimeout(() => {
          if (state.taskId === taskId && !index.loaded) {
            ensureChatIndex(taskId).then((retry) => { if (retry.loaded) renderTree() })
          }
        }, 1500)
      }
    } finally {
      index.loading = false
    }
    return index
  }

  function appOf(code) {
    const index = chatIndexOf(state.taskId)
    return index.apps.find((item) => item.app_code === code) || null
  }

  /**
   * 某应用「挂不到任何会话」的聊天行统计，没有则为 null。
   *
   * 这些行采集端没记对方账号/群ID，结构上无法归位：会话树里看不到，但它们是
   * 真实存在的消息（实测多为已删除恢复的消息与系统提示）。界面的原则是
   * **如实报数、不猜归属**——「N 条消息」旁边并列写出「另有 N 条未归属」。
   */
  function unattributedOf(code) {
    const index = chatIndexOf(state.taskId)
    const list = (index.unattributed && index.unattributed.apps) || []
    return list.find((item) => item.app_code === code) || null
  }

  /** 应用头部的未归属标签：有未归属行才出现，悬停给出构成，点击跳到原始模块记录表。 */
  function unattributedTagHtml(app) {
    const item = unattributedOf(app.app_code)
    const missing = Number(app.unattributed_messages) || (item ? item.no_peer + item.no_app : 0)
    if (!missing) return ''
    const bits = []
    // by_module 按模块码分槽；未归属最多的模块就是落地页（同一应用可能有 020500 与 030400）
    let module = ''
    let best = -1
    if (item) {
      if (item.system_msgs) bits.push('系统提示 ' + fmtNum(item.system_msgs))
      if (item.deleted_msgs) bits.push('已删除 ' + fmtNum(item.deleted_msgs))
      if (item.first_time) bits.push(item.first_time.slice(0, 10) + ' ~ ' + item.last_time.slice(0, 10))
      const byModule = Object.values(item.by_module || {})
      const parts = []
      byModule.forEach((slot) => {
        const n = (Number(slot.no_peer) || 0) + (Number(slot.no_app) || 0)
        if (n > best) { best = n; module = String(slot.module_code || '') }
        if (n > 0) parts.push(chatKindLabel(slot.kind, slot.module_code) + ' ' + fmtNum(n))
      })
      if (byModule.length > 1 && parts.length) bits.push(parts.join(' / '))
    }
    if (!module) module = '020500'
    const title = '另有 ' + fmtNum(missing) + ' 条消息挂不到任何会话'
      + (bits.length ? '（' + bits.join(' · ') + '）' : '')
      + '。采集端未记录对方账号/群ID，无法归到具体会话，也未计入上方「条消息」。'
      + '点击打开它们所在的原始模块记录表。'
    return '<span class="db-tag gap" role="button" tabindex="0" data-act="gap"'
      + ' data-task="' + esc(state.taskId) + '" data-module="' + module + '"'
      + ' data-app="' + esc(app.app_code || '*') + '" title="' + esc(title) + '">另有 '
      + fmtNum(missing) + ' 条未归属 ›</span>'
  }

  /** 记录表头部的筛选标签：筛选生效时出现，点一下取消。 */
  function orphanPillHtml() {
    const app = state.orphan === '*' ? null : appOf(state.orphan)
    return '<span class="db-tag gap on" role="button" tabindex="0" data-act="orphan-off"'
      + ' data-task="' + esc(state.taskId) + '" data-module="' + esc(state.moduleCode) + '"'
      + ' title="只显示对方账号/群ID 为空、挂不到任何会话的聊天行。点击取消筛选，回到全部记录。">'
      + '只看未归属会话的消息' + (app ? ' · ' + esc(app.app_name) : '')
      + '<i class="x" aria-hidden="true">×</i></span>'
  }

  /** 会话头部/会话行的模块名：群聊 / 私聊 / 私信（030400）。 */
  const MODULE_TITLE = { '020500': '私聊', '020600': '群聊', '030400': '私信' }
  function chatKindLabel(kind, moduleCode) {
    return MODULE_TITLE[String(moduleCode || '')] || (kind === 'group' ? '群聊' : '私聊')
  }

  function accountOf(code, owner) {
    const index = chatIndexOf(state.taskId)
    return (index.accounts[code] || []).find((item) => item.owner_account === owner) || null
  }

  /** 某账号下的一类会话（好友或群），按最近活跃时间降序。 */
  function convsOf(code, owner, kind) {
    const index = chatIndexOf(state.taskId)
    return (index.convs[code] || []).filter((item) => item.owner_account === owner && item.type === kind)
  }

  /**
   * 树上的一段聊天导航：每个应用一行，展开后直接是该应用下的本机账号；
   * 好友/群会话清单收在中栏（树里不再重复挂「聊天记录」中间层），点账号行
   * 即在中栏打开。
   * @param task - 所属检材。
   * @returns 应用节点 HTML（没有聊天数据时为空串）。
   */
  function chatTreeHtml(task) {
    const index = chatIndexOf(task.task_id)
    if (!index.loaded || index.apps.length === 0) return ''
    return index.apps.map((app) => {
      const code = app.app_code
      const appKey = 'app:' + code
      const open = Boolean(state.open[appKey])
      const accounts = index.accounts[code] || []
      const head = '<button class="db-app-row' + (state.chatApp === code && state.chatOwner.length === 0 ? ' active' : '') + '"'
        + ' type="button" data-act="capp" data-task="' + esc(task.task_id) + '" data-app="' + esc(code) + '"'
        + ' title="' + esc(app.app_name + ' · ' + fmtNum(app.total_messages || 0) + ' 条消息'
          + (app.unattributed_messages ? '，另有 ' + fmtNum(app.unattributed_messages) + ' 条未归属任何会话' : '')) + '">'
        + '<span class="db-caret' + (open ? '' : ' shut') + '" data-act="cappfold" data-app="'
        + esc(code) + '" title="展开/收起">' + ICON.caret + '</span>'
        + '<span class="db-appgl" data-tone="' + esc(APP_TONE[app.app_name] || 'other') + '">'
        + esc(appGlyph(app.app_name)) + '</span>'
        + '<span class="db-app-name">' + esc(app.app_name) + '</span>'
        + '<span class="db-nums">'
        + (LEGACY ? fmtNum(app.account_count) + ' 账号' : shortCount(app.total_messages || 0))
        + '</span>'
        + '</button>'
      if (!open) return '<div class="db-chatblock">' + head + '</div>'
      // 应用展开后直接是本机账号：好友/群会话清单已收进中栏，树里不再挂
      // 「聊天记录」类型节点（目录模式与 legacy 同构）。
      const kids = accounts.map((account) => accountTreeHtml(task, app, account)).join('')
      return '<div class="db-chatblock">' + head + kids + '</div>'
    }).join('')
  }

  /**
   * 账号节点：昵称当标题、账号当副标。好友/群会话清单已收进中栏，树里不再
   * 挂分组与会话行（避免与第二栏重复），点整行即选中账号、中栏给会话清单。
   */
  function accountTreeHtml(task, app, account) {
    const code = app.app_code
    const owner = account.owner_account || ''
    const title = account.owner_name || owner || '未命名账号'
    const active = state.chatApp === code && state.chatOwner === owner && state.chatPeer.length === 0
    return '<button class="db-acc-row' + (active ? ' active' : '') + '" type="button"'
      + ' data-act="cacc" data-task="' + esc(task.task_id) + '" data-app="' + esc(code) + '"'
      + ' data-owner="' + esc(owner) + '" title="' + esc(title + ' · ' + owner) + '">'
      + '<span class="db-acc-name">' + esc(title) + '</span>'
      + '<span class="db-nums mono">' + esc(owner) + '</span>'
      + '</button>'
  }

  /* ── 左树 ─────────────────────────────────────────────────────────────── */

  function renderTree() {
    const host = qs('#dbTree')
    if (!host) return
    qs('#dbCase').textContent = state.caseRecord
      ? state.caseRecord.name
      : '全部检材'
    const pickLabel = qs('#dbPickLabel')
    const task = currentTask()
    if (task) {
      pickLabel.textContent = task.archive_name || task.task_id
      qs('#dbPickBtn').classList.add('filled')
    }

    if (state.tasks.length === 0) {
      host.innerHTML = '<div class="db-tree-empty">这个案件还没有检材。<br>回到案件页上传 BCP 数据包，解析完成后会自动出现在这里。</div>'
      return
    }

    host.innerHTML = state.tasks.map((task) => taskHtml(task)).join('')
  }

  function taskHtml(task) {
    const modules = state.modules[task.task_id] || []
    // 非当前检材默认收起：一份案件几条检材时，全部铺开要滚很久，而且别的检材
    // 的聊天分层还没懒加载，展开时视觉上会和模块树不一致。
    // 当前检材不再硬编码强制展开：用户点了折叠就让它折叠（否则那棵树永远
    // 收不回）。默认展开由「选中检材时重置折叠标记」保证，见 selectModule。
    const folded = state.folded[task.task_id] !== false
    const sorted = modules.slice().sort((a, b) => Number(b.record_count) - Number(a.record_count))
    const showAll = Boolean(state.showAll[task.task_id])
    // 目录模式（默认）：应用语义组 + 7 数据域平铺；?layout=legacy 保留旧五族平铺。
    const grouped = LEGACY
      ? groupedRows(task, sorted, showAll)
      : catalogRows(task, sorted, showAll)
    const rows = grouped.html
    const rest = grouped.hidden
    const conversations = sorted.reduce((sum, item) => sum + (Number(item.conversation_count) || 0), 0)
    const records = Number(task.total_rows) || sorted.reduce((sum, item) => sum + Number(item.record_count), 0)

    const nums = records > 0
      ? (conversations > 0 ? shortCount(conversations) + ' / ' : '') + shortCount(records)
      : '—'

    const more = rest > 0
      ? '<button class="db-more" type="button" data-act="more" data-task="' + esc(task.task_id) + '">'
        + ICON.caret + '展开其余 ' + rest + ' 个模块</button>'
      : (showAll && sorted.length > GROUP_TOP
        ? '<button class="db-more" type="button" data-act="less" data-task="' + esc(task.task_id) + '">'
          + ICON.caret + '收起模块</button>'
        : '')

    // 「已归档但还没解析入库」只能由**数据本身**判定（total_rows），不能由
    // 客户端模块缓存判定：loadTree 只预取前 8 份检材的模块列表（省掉几十次
    // 库查询），第 9 份之后 modules 必然为空。按缓存判会把已经解析好的包说成
    // 「还没有解析入库」，而同一行右侧还显示着它的记录数——自相矛盾，用户会
    // 以为上传失败。缓存为空只代表「这份还没展开过」，展开时按需加载。
    const pending = Number(task.total_rows) === 0 && modules.length === 0
      ? '<div class="db-pending">' + '<b>' + esc(task.archive_name || task.task_id) + '</b>'
        + ' 已归档，但还没有解析入库的记录。解析完成后会自动出现在这棵树上，无需手动导入。</div>'
      : ''

    // 目录模式：应用节点（聊天导航）与数据域/应用语义组平铺同级（设计稿 §3.1），
    // 不再有「按模块浏览」分隔标题；legacy 模式保留原分隔。全部原始模块表仍可
    // 从右区「总览」页看到。
    const chatHtml = chatTreeHtml(task)
    const modHead = LEGACY && chatHtml.length > 0
      ? '<div class="db-grp db-grp-sep">按模块浏览<span class="n">' + modules.length + '</span></div>'
      : ''

    return '<div class="db-task' + (folded ? ' folded' : '') + '">'
      + '<div class="db-task-row" data-act="task" data-task="' + esc(task.task_id) + '">'
      + '<span class="db-caret">' + ICON.caret + '</span>'
      + '<span class="db-task-name" title="' + esc(task.archive_name || task.task_id) + '">'
      + esc(task.archive_name || task.task_id) + '</span>'
      + '<span class="db-nums">' + nums + '</span>'
      + '</div>'
      + chatHtml + modHead + rows + more + pending
      + '</div>'
  }

  /**
   * 模块行显示名：剥掉「App 」类应用前缀（如「App 账号信息」→「账号信息」），
   * 让目录域组内的所有列表项与普通模块行同构；模块码与数据不受影响。
   * @param module - 模块摘要。
   * @returns 树行显示名。
   */
  function modLabel(module) {
    const raw = String(module.label || module.module_code || '?').trim()
    const stripped = raw.replace(/^app\s*[·:：\-—]?\s*/i, '').trim()
    return stripped.length > 0 ? stripped : raw
  }

  /**
   * 树里的一个模块行。计数写成「会话 / 记录」，聊天模块才有会话数。
   * @param task - 所属检材。
   * @param item - 模块摘要。
   * @returns 模块行 HTML。
   */
  function moduleRow(task, item) {
    const active = task.task_id === state.taskId && item.module_code === state.moduleCode
    const conv = Number(item.conversation_count) || 0
    // 树内计数 >10 万缩写（19.4万），全量数字放 title（设计稿 §5.1）。
    const count = conv > 0
      ? fmtNum(conv) + ' / ' + shortCount(item.record_count)
      : shortCount(item.record_count)
    const label = modLabel(item)
    return '<button class="db-mod' + (active ? ' active' : '') + '" type="button"'
      + ' data-act="module" data-task="' + esc(task.task_id) + '" data-module="' + esc(item.module_code) + '"'
      + ' title="' + esc(label + ' · ' + fmtNum(item.record_count) + ' 条记录') + '">'
      + '<span class="db-glyph" data-fam="' + esc(item.family || 'other') + '">' + esc(glyphOf(item)) + '</span>'
      + '<span class="db-mod-name">' + esc(label) + '</span>'
      + '<span class="db-nums">' + count + '</span>'
      + '</button>'
  }

  /**
   * 模块按族分组，每组最多露 `GROUP_TOP` 行（展开后全给）。几十个模块平铺
   * 一条长列表扫不动，分组后才能按「聊天 / 账号 / 支付 / 上网」定位。
   * @param task - 所属检材。
   * @param modules - 已按记录数排序的完整模块列表。
   * @param showAll - 是否展开全部。
   * @returns `html` 为分组后的行，`hidden` 为被折叠的行数。
   */
  function groupedRows(task, modules, showAll) {
    const groups = new Map()
    for (const item of modules) {
      const family = FAMILY_LABEL[item.family] ? item.family : 'other'
      if (!groups.has(family)) groups.set(family, [])
      groups.get(family).push(item)
    }
    const order = FAMILY_ORDER.filter((family) => groups.has(family))
    const titled = order.length > 1
    let hidden = 0
    const html = order.map((family) => {
      const items = groups.get(family)
      const shown = showAll ? items : items.slice(0, GROUP_TOP)
      hidden += items.length - shown.length
      const head = titled
        ? '<div class="db-grp">' + FAMILY_LABEL[family] + '<span class="n">' + items.length + '</span></div>'
        : ''
      return head + shown.map((item) => moduleRow(task, item)).join('')
    }).join('')
    return { html, hidden }
  }

  /**
   * 目录模式下模块所属分组的键，与 catalogRows 的分组口径同源（「展开其余
   * 模块」需要按同一口径把收起的组一并打开）。
   * @param item - 模块摘要。
   * @returns 分组键（'chat' / 应用语义 type / 数据域 / 'other'）。
   */
  function catalogGroupKey(item) {
    if (item.domain === 'app') {
      // 聊天码归「聊天记录」组；账号/动态码检材级展示：与数据域同级平铺成
      // 自己的组（§4 v1.1 收窄口径）。
      return item.type === 'chat' ? 'chat' : (CATALOG_LABEL[item.type] ? item.type : 'other')
    }
    return CATALOG_LABEL[item.domain] ? item.domain : 'other'
  }

  /**
   * P0 目录树分组（设计稿 §3.1/§3.2）：应用语义组与 7 数据域平铺。已被应用
   * 节点会话清单（中栏）覆盖的聊天码不重复出现；索引未加载或无会话的聊天码
   * 兜底进「聊天记录」组，保证 52 个模块码个个在树上可达（验收 A1）。
   * @param task - 所属检材。
   * @param modules - 已按记录数排序的完整模块列表。
   * @param showAll - 是否展开全部。
   * @returns `html` 为分组后的行，`hidden` 为被折叠的行数。
   */
  function catalogRows(task, modules, showAll) {
    const index = chatIndexOf(task.task_id)
    const covered = new Set()
    for (const list of Object.values(index.convs || {})) {
      for (const conv of list) {
        if (conv.module_code) covered.add(conv.module_code)
      }
    }
    const groups = new Map()
    for (const item of modules) {
      // 已被应用节点会话清单（中栏）覆盖的聊天码不重复出现（§3.1）；索引未
      // 加载或无会话时兜底进「聊天记录」组，保 52 码树上可达（验收 A1）。
      if (item.domain === 'app' && item.type === 'chat' && covered.has(item.module_code)) continue
      const key = catalogGroupKey(item)
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(item)
    }
    let hidden = 0
    const html = CATALOG_ORDER.filter((key) => groups.has(key)).map((key) => {
      const items = groups.get(key)
      const openKey = 'dom:' + key
      // 当前检材正看着组内某个模块时，这一组默认展开，选中行才可见；但用户
      // 显式切换过的组一律以 state.open 记录为准——选中组内模块不能阻止收起
      // （否则组头点击会与视觉相反，表现为「必须切换选中才能收缩」）。
      const activeInside = task.task_id === state.taskId
        && items.some((item) => item.module_code === state.moduleCode)
      const open = state.open[openKey] !== undefined
        ? Boolean(state.open[openKey])
        : activeInside
      const total = items.reduce((sum, item) => sum + (Number(item.record_count) || 0), 0)
      const shown = open ? (showAll ? items : items.slice(0, GROUP_TOP)) : []
      hidden += items.length - shown.length
      const head = '<button class="db-catgrp' + (open ? ' open' : '') + '" type="button"'
        + ' data-act="catgrp" data-key="' + esc(openKey) + '"'
        + ' title="' + esc(CATALOG_LABEL[key] + ' · ' + fmtNum(total) + ' 条记录') + '">'
        + '<span class="db-caret' + (open ? '' : ' shut') + '">' + ICON.caret + '</span>'
        + '<span class="db-glyph" data-fam="' + CATALOG_TONE[key] + '">'
        + esc(CATALOG_LABEL[key].charAt(0)) + '</span>'
        + '<span class="db-mod-name">' + esc(CATALOG_LABEL[key]) + '</span>'
        + '<span class="db-nums">' + shortCount(total) + '</span>'
        + '</button>'
      const more = open && items.length > shown.length
        ? '<button class="db-more" type="button" data-act="more" data-task="' + esc(task.task_id) + '">'
          + ICON.caret + '展开其余 ' + fmtNum(items.length - shown.length) + ' 个模块</button>'
        : ''
      return head + shown.map((item) => moduleRow(task, item)).join('') + more
    }).join('')
    return { html, hidden }
  }

  /**
   * 模块图标里的一个字：中文标签取首字，英文取首字母大写。
   * @param module - 模块摘要。
   * @returns 单字图标。
   */
  function glyphOf(module) {
    const raw = String(module.label || module.module_code || '?').trim()
    // 「App 聊天消息记录」这类标签首字永远是 A，图标就失去区分度；跳过应用名
    // 前缀与方括号里的平台名，取真正描述内容的首字（聊 / 账 / 微 …）。
    const stripped = raw
      .replace(/^app\s*[·:：\-—]?\s*/i, '')
      .replace(/^[\[【(（][^\]】)）]{0,12}[\]】)）]\s*/, '')
      .trim()
    const text = stripped.length > 0 ? stripped : raw
    const first = text.charAt(0)
    return /[a-z]/i.test(first) ? first.toUpperCase() : first
  }

  /* ── 右侧 ─────────────────────────────────────────────────────────────── */

  /**
   * 概览的 Top 图按哪一列分组：聊天模块看「消息对象」，其他模块退到第一个
   * 文本列。取不到合法列码就只画时间分布。
   * @returns 列码，空串表示不画。
   */
  function statColumn() {
    if (isChat()) return CHAT_FIELD.peer[0]
    // 时间列和标识列（号码、账号 ID）的 Top 全是 1，列出来只是噪音；
    // 只挑短文本列，让「高频取值」真的有意义。
    const raw = state.rawColumns || []
    const usable = raw.filter((column) => !column.is_timestamp && !column.is_id
      && column.dtype === 'text' && String(column.label || '').length <= 20)
    const found = usable[0]
    if (!found || !found.key) return ''
    return /^[A-Za-z0-9_]{1,64}$/.test(found.key) ? found.key : ''
  }

  /** 记录 / 总览 切换按钮组，两处头部共用。 */
  function segHtml() {
    return '<div class="db-seg" role="tablist">'
      + '<button type="button" data-act="view" data-view="records"'
      + (state.view === 'records' ? ' class="on"' : '') + '>记录</button>'
      + '<button type="button" data-act="view" data-view="overview"'
      + (state.view === 'overview' ? ' class="on"' : '') + '>总览</button>'
      + '</div>'
  }

  /**
   * 一份检材的模块总览表：记录数、会话数、占该检材的比例。对齐火眼「分析 →
   * 微信」那页的读法——先看清有什么，再决定点进哪个模块。
   * @param task - 检材摘要。
   * @returns 总览页 HTML（标题 + 一张表）。
   */
  function overviewTableHtml(task) {
    const modules = (state.modules[task.task_id] || []).slice()
      .sort((a, b) => Number(b.record_count) - Number(a.record_count))
    if (modules.length === 0) {
      return '<p class="db-over-sub">这份检材还没有解析入库的模块</p>'
        + '<div class="db-empty">回到案件页重新上传或等待解析完成</div>'
    }
    const total = modules.reduce((sum, item) => sum + (Number(item.record_count) || 0), 0)
    const conversations = modules.reduce((sum, item) => sum + (Number(item.conversation_count) || 0), 0)
    const sub = '<p class="db-over-sub">' + modules.length + ' 个模块 · '
      + fmtNum(total) + ' 条记录'
      + (conversations > 0 ? ' · ' + fmtNum(conversations) + ' 个会话' : '')
      + ' · 点击任意模块查看记录</p>'

    const rows = modules.map((item) => {
      const count = Number(item.record_count) || 0
      const conv = Number(item.conversation_count) || 0
      const share = total > 0 ? count / total * 100 : 0
      return '<tr data-act="module" data-task="' + esc(task.task_id) + '" data-module="' + esc(item.module_code) + '">'
        + '<td><span class="mname">'
        + '<span class="db-glyph" data-fam="' + esc(item.family || 'other') + '">' + esc(glyphOf(item)) + '</span>'
        + esc(item.label) + '</span></td>'
        + '<td class="num">' + fmtNum(count) + '</td>'
        + '<td class="num">' + (conv > 0 ? fmtNum(conv) : '—') + '</td>'
        + '<td><div class="share"><span class="track"><i style="width:' + Math.max(1, share).toFixed(1)
        + '%"></i></span><span class="pct">' + share.toFixed(1) + '%</span></div></td>'
        + '</tr>'
    }).join('')

    return sub
      + '<div class="db-over-card"><header><h3>模块清单</h3>'
      + '<span class="sum">按记录数排序</span></header>'
      + '<table><colgroup><col style="width:auto"><col style="width:110px">'
      + '<col style="width:96px"><col style="width:220px"></colgroup>'
      + '<thead><tr><th>模块</th><th>记录数</th><th>会话数</th><th>占比</th></tr></thead>'
      + '<tbody>' + rows + '</tbody></table></div>'
  }

  /**
   * 取模块概览：按天的时间分布 + 按列的 Top10。两个请求都失败时不留空壳，
   * 概览整块不画；单个失败则只缺那一块。
   */
  async function loadStats() {
    const taskId = state.taskId
    const moduleCode = state.moduleCode
    if (taskId.length === 0 || moduleCode.length === 0) return
    const seq = ++state.statsSeq
    const column = statColumn()
    const [trend, rank] = await Promise.all([
      api('stats', { task: taskId, module: moduleCode, groupBy: 'day' }).catch(() => null),
      column.length === 0
        ? Promise.resolve(null)
        : api('stats', { task: taskId, module: moduleCode, groupBy: 'column', column, top: 10 })
          .catch(() => null),
    ])
    if (seq !== state.statsSeq) return
    state.stats = { trend, rank, column }
    const host = qs('#dbOv')
    if (host) host.outerHTML = overviewHtml()
  }

  /**
   * 把按天的桶铺成连续日期轴：中间没有记录的日子补 0。柱状图缺了空档会把
   * 两次断档的活跃期挤在一起，看起来像连续活跃。
   * @param buckets - `{key:'YYYY-MM-DD', count}` 序列，已按日期升序。
   * @param limit - 最多保留最近多少天。
   * @returns 连续日期序列。
   */
  function daySeries(buckets, limit) {
    if (!buckets || buckets.length === 0) return []
    const counts = new Map(buckets.map((item) => [String(item.key), Number(item.count) || 0]))
    const head = new Date(String(buckets[0].key) + 'T00:00:00')
    const tail = new Date(String(buckets[buckets.length - 1].key) + 'T00:00:00')
    if (Number.isNaN(head.getTime()) || Number.isNaN(tail.getTime())) return buckets.slice(-limit)
    const pad = (value) => String(value).padStart(2, '0')
    const out = []
    const cursor = new Date(head)
    while (cursor <= tail && out.length < 800) {
      const key = cursor.getFullYear() + '-' + pad(cursor.getMonth() + 1) + '-' + pad(cursor.getDate())
      out.push({ key, count: counts.get(key) || 0 })
      cursor.setDate(cursor.getDate() + 1)
    }
    return out.slice(-limit)
  }

  /**
   * 模块概览面板：KPI、Top10 横向条形、按天的柱状分布。条形可点，点了就把
   * 该值填进模块内检索——从「谁最活跃」一步走到「他具体说了什么」。
   * @returns 概览段的 HTML。
   */
  function overviewHtml() {
    const module = currentModule()
    if (!module) return ''
    if (state.stats === null) {
      return '<section class="db-ov" id="dbOv"><div class="db-ov-head"><h3>模块概览</h3>'
        + '<span class="range">正在统计…</span></div></section>'
    }
    const stats = state.stats || {}
    const trend = (stats.trend && stats.trend.buckets) || []
    // 只出现一次的取值说明不了分布，摊在 Top10 里就是十条一样长的横线，剔除。
    const rank = ((stats.rank && stats.rank.buckets) || []).filter((item) => Number(item.count) > 1)
    const hasTrend = trend.length > 0
    const hasRank = rank.length >= 2
    if (!hasTrend && !hasRank && state.stats !== null) {
      // 两个聚合都没回来（模块无时间列也没有可用列，如 020400）：概览确实没有
      // 信息量，但**不能静默消失**——以前这里 return ''，整块概览连同标题一起
      // 不见，用户看到的是又一次「空白」，会当成数据没读出来（N3）。现在留一句
      // 空态，带上模块名与模块码，用既有的 db-ov + db-empty 样式，不另造样式。
      const code = String(module.module_code || state.moduleCode || '').trim()
      const label = modLabel(module)
      const who = code.length > 0 && label !== code ? label + '（' + code + '）' : (code || label)
      return '<section class="db-ov" id="dbOv">'
        + '<div class="db-ov-head"><h3>模块概览</h3><span class="range">不适用</span></div>'
        + '<div class="db-ov-body"><div class="db-empty">'
        + esc(who) + ' 没有可统计的时间列，也没有可比较的取值分布，概览不适用。'
        + '<br>记录明细、检索与导出不受影响；共 ' + fmtNum(Number(module.record_count) || 0) + ' 条记录。'
        + '</div></div></section>'
    }

    // 概览只统计未被删除的记录（与 stats 口径一致）；检材里标记为已删除的
    // 那些单列一格，和火眼一样把「删除 / 总数」分开摆，避免读成矛盾数字。
    const alive = stats.trend ? Number(stats.trend.total) || 0 : 0
    const browsed = Number(module.record_count) || 0
    const deleted = Math.max(0, browsed - alive)
    const conversations = Number(module.conversation_count) || 0
    const days = daySeries(trend, 40)
    const peak = Math.max(1, ...days.map((item) => Number(item.count) || 0))

    const kpis = [
      [fmtNum(alive), '条有效记录'],
      [deleted > 0 ? fmtNum(deleted) : '0', '条已删除'],
      [conversations > 0 ? fmtNum(conversations) : '—', '个会话'],
      [hasTrend ? String(trend.length) : '—', '天有数据'],
    ].map(([value, label]) => '<div class="db-kpi"><b>' + value + '</b><span>' + label + '</span></div>').join('')

    const rankTitle = isChat() ? '消息对象 Top10 <em>点击按名称检索</em>' : '高频取值 Top10 <em>点击按取值检索</em>'
    const max = hasRank ? Math.max(1, ...rank.map((item) => Number(item.count) || 0)) : 1
    const bars = hasRank
      ? '<ul class="db-ranks">' + rank.map((item) => {
        const label = labelOf(item.key) || '（空）'
        const count = Number(item.count) || 0
        const width = Math.max(2, Math.round(count / max * 100))
        return '<li><button class="db-rank' + (count === 0 ? ' zero' : '') + '" type="button"'
          + ' data-act="rank" data-value="' + esc(label) + '" title="' + esc(label + ' · ' + fmtNum(count) + ' 条') + '">'
          + '<span class="lab">' + esc(label) + '</span>'
          + '<span class="track"><i style="width:' + width + '%"></i></span>'
          + '<span class="num">' + fmtNum(count) + '</span>'
          + '</button></li>'
      }).join('') + '</ul>'
      : '<div class="db-ov-empty">这个模块的取值没有可比较的分布</div>'

    const spark = hasTrend
      ? '<div class="db-spark">' + days.map((item) => {
        const height = Math.max(2, Math.round(Number(item.count) / peak * 100))
        return '<i style="height:' + height + '%" title="' + esc(item.key + ' · ' + fmtNum(item.count) + ' 条') + '"></i>'
      }).join('') + '</div>'
        + '<div class="db-spark-x"><span>' + esc(days[0].key) + '</span>'
        + '<span>' + esc(days[days.length - 1].key) + '</span></div>'
      : '<div class="db-ov-empty">这个模块没有可解析的时间列</div>'

    const range = hasTrend
      ? '覆盖 ' + esc(trend[0].key) + ' → ' + esc(trend[trend.length - 1].key)
      : ''

    return '<section class="db-ov' + (state.ovFolded ? ' folded' : '') + '" id="dbOv">'
      + '<div class="db-ov-head"><h3>模块概览</h3>'
      + '<span class="range">' + range + '</span>'
      + '<button class="fold" type="button" data-act="ovfold">' + (state.ovFolded ? '展开' : '收起') + '</button>'
      + '</div>'
      + '<div class="db-ov-body">'
      + '<div class="db-kpis">' + kpis + '</div>'
      + '<div class="db-ov-pane"><h4>' + rankTitle + '</h4>' + bars + '</div>'
      + '<div class="db-ov-pane"><h4>时间分布 <em>按天</em></h4>' + spark + '</div>'
      + '</div></section>'
  }

  /* ── 聊天浏览：应用概览 / 账号概览 / 会话消息 ───────────────────────── */

  /** 选中一个应用：三栏模式下右区显示应用概览，中栏显示本机账号清单。 */
  async function selectApp(taskId, appCode) {
    state.taskId = taskId
    state.chatApp = appCode
    state.chatOwner = ''
    state.chatPeer = ''
    state.chatKind = ''
    state.moduleCode = ''
    state.view = 'records'
    // 换了应用上下文，中栏的标签与搜索词一并复位。
    state.chatTab = ''
    state.convQuery = ''
    // 树只沿当前路径展开一条：否则同级应用都摊着，账号行会串在一起。
    for (const key of Object.keys(state.open)) {
      if (key.startsWith('app:')) state.open[key] = false
    }
    state.open['app:' + appCode] = true
    renderTree()
    renderMain()
    syncUrl()
    // 中栏与树共用聊天索引：还没就绪时中栏先画「加载中」壳，就绪后补一帧。
    if (!chatIndexOf(taskId).loaded) {
      void ensureChatIndex(taskId).then(() => { renderTree(); renderMain() })
    }
  }

  /** 选中一个账号：右区显示账号概览，中栏显示会话清单（kind 标签 + 搜索）。 */
  async function selectAccount(taskId, appCode, owner) {
    state.taskId = taskId
    state.chatApp = appCode
    state.chatOwner = owner
    state.chatPeer = ''
    state.chatKind = ''
    state.moduleCode = ''
    state.view = 'records'
    // 换账号 = 换会话清单，中栏状态复位。
    state.chatTab = ''
    state.convQuery = ''
    state.open['app:' + appCode] = true
    renderTree()
    renderMain()
    syncUrl()
    // 中栏会话清单依赖聊天索引：没就绪先画壳，就绪后补一帧。
    if (!chatIndexOf(taskId).loaded) {
      void ensureChatIndex(taskId).then(() => { renderTree(); renderMain() })
    }
  }

  /**
   * 打开一个会话：右侧换成聊天窗口，默认从第一页（最早）开始。
   * `jumpId` 给定时（线索/引用证据回跳）直接翻到那条消息所在页并高亮；
   * `startPage` 用于切换模块前的快照还原。
   */
  async function selectChat(taskId, appCode, owner, kind, moduleCode, peer, jumpId, startPage) {
    state.taskId = taskId
    state.chatApp = appCode
    state.chatOwner = owner
    state.chatKind = kind
    state.chatPeer = peer
    state.moduleCode = moduleCode || ''
    state.view = 'records'
    const conv = (chatIndexOf(taskId).convs[appCode] || [])
      .find((item) => item.peer_account === peer && item.type === kind
        && (item.owner_account || '') === (owner || '')
        // 同一应用可能既有 020500 又有 030400，对方相同时是两个会话，按模块区分
        && (!moduleCode || (item.module_code || '') === moduleCode))
    state.chatLabel = conv ? (conv.label || conv.peer_account) : peer
    state.chatMsgs = []
    state.chatTotal = conv ? Number(conv.msg_count) || 0 : 0
    state.chatOffset = 0
    // 树要能定位到当前账号：把应用、账号两级展开（会话清单在中栏，树里无会话行）。
    state.open['app:' + appCode] = true
    state.open['acc:' + appCode + '|' + (owner || '')] = true
    renderTree()
    // 树上的账号行可能排很后（一份检材几百个账号），把它滚进可视区。
    const picked = qs('#dbTree .db-acc-row.active')
    if (picked) picked.scrollIntoView({ block: 'center' })
    renderMain()
    syncUrl()
    // 会话名与媒体 Tab 计数取自聊天索引：没就绪先用兜底名，就绪后补一帧。
    if (!chatIndexOf(taskId).loaded) {
      void ensureChatIndex(taskId).then(() => { renderTree(); renderMain() })
    }
    await loadChatPage(Math.max(1, Number(startPage) || 1), jumpId || '')
    // 语音转写条跟着会话一起出现：同一检材内切换会话不会重复请求。
    refreshAsr().catch(() => {})
    // 媒体可用性摘要（检材级统计，30 秒内复用上次结果）。
    refreshMediaCoverage().catch(() => {})
    // 视频分析条同理（检材级统计，30 秒内复用上次结果）。
    refreshDesc().catch(() => {})
  }

  /** 取会话的一页消息（默认每页 100 条，`?limit=` 可覆盖；时间正序）。 */
  async function loadChatPage(page, jumpId) {
    if (state.chatPeer.length === 0) return
    // 请求用「期望页大小」（URL 覆盖值），后端会把它夹到单页上限并回报
    // applied_limit；翻页步长则用 chatPageEffective()，两者不同才不会跳条。
    const limit = chatPageSize()
    const step = chatPageEffective()
    const seq = ++state.chatSeq
    state.chatLoading = true
    renderChatMsgs()
    let payload
    try {
      const key = sumKey()
      // P1 媒体 Tab：chatMedia 非空时按类型过滤（total 变为过滤后条数）；
      // [文件]/[转账类] 计数无物化列，首次打开该会话时附带请求并缓存。
      const needCounts = !state.chatMediaCounts[key]
      payload = await api('chatTimeline', {
        task: state.taskId,
        app: state.chatApp,
        module: state.moduleCode || (state.chatKind === 'group' ? '020600' : '020500'),
        peer: state.chatPeer,
        owner: state.chatOwner,
        limit,
        offset: Math.max(0, (page - 1) * step),
        ...(state.chatMedia ? { media: state.chatMedia } : {}),
        ...(needCounts ? { mediaCounts: '1' } : {}),
        ...(jumpId ? { jumpId } : {}),
      })
      if (needCounts && payload.media_counts) state.chatMediaCounts[key] = payload.media_counts
    } catch (error) {
      if (seq !== state.chatSeq) return
      state.chatLoading = false
      // P4：聊天消息同样分型——「加载失败+重试」占位，不再是空白 + toast。
      state.loadErr = error instanceof Error ? error.message : String(error)
      toast(state.loadErr)
      renderChatMsgs()
      return
    }
    if (seq !== state.chatSeq) return
    state.chatLoading = false
    state.loadErr = ''
    // P4 有界缓存：消息列表只保留最近 2000 条（20 页）。翻页是「替换」不是
    // 「累积」（每页独立 offset 请求），但 ASR 完成回调等路径会按当前页重载，
    // 极端操作序列下 list 仍可能被拼长——滑窗保证长会话内存有界（20 号 P4）。
    const messages = payload.messages || []
    state.chatMsgs = messages.length > 2000 ? messages.slice(messages.length - 2000) : messages
    state.chatTotal = Number(payload.total) || 0
    state.chatOffset = Number(payload.offset) || 0
    // D6：后端单页上限（默认 500）生效时如实告知——以前 limit 被静默封顶，
    // 翻页条上的「本页 N 条」和请求的 limit 对不上却没有任何解释。
    state.chatLimitCap = payload.capped === true ? (Number(payload.applied_limit) || 0) : 0
    renderChatMsgs()
    const box = qs('#dbMsgs')
    const anchor = String(payload.anchor_id || jumpId || '')
    if (anchor.length > 0) focusChatAnchor(anchor)
    else if (box) box.scrollTop = 0
    saveSnapshot()
  }

  /**
   * 把被引用的那条消息滚到窗口中央并高亮：从线索库/引用证据跳过来时，
   * 调查员要一眼看到「这句话到底出现在哪」。
   * @param recordId - 目标消息的 record id。
   * @returns 是否找到了这条消息。
   */
  function focusChatAnchor(recordId) {
    const bubble = qs('.db-bubble[data-record="' + String(recordId).replace(/"/g, '\\"') + '"]')
    if (!bubble) return false
    const row = bubble.closest('.db-msg')
    if (row) row.classList.add('is-hit')
    // 手动算居中：scrollIntoView 会连带滚动外层容器，而且首帧布局未稳时容易偏。
    window.requestAnimationFrame(() => {
      const box = qs('#dbMsgs')
      if (!box) return
      const rect = bubble.getBoundingClientRect()
      const frame = box.getBoundingClientRect()
      const target = box.scrollTop + (rect.top - frame.top) - (box.clientHeight - rect.height) / 2
      box.scrollTop = Math.max(0, target)
    })
    window.setTimeout(() => {
      if (row) row.classList.remove('is-hit')
    }, 6000)
    toast('已定位到引用的原始消息')
    return true
  }

  /** 会话窗口的页数。 */
  function chatPages() {
    return Math.max(1, Math.ceil(state.chatTotal / chatPageEffective()))
  }

  function currentChatPage() {
    return Math.min(chatPages(), Math.floor(state.chatOffset / chatPageEffective()) + 1)
  }

  /** 当前会话对象（chatIndex 里按六元组定位，找不到返回 null）。 */
  function currentConv() {
    return (chatIndexOf(state.taskId).convs[state.chatApp] || [])
      .find((item) => item.peer_account === state.chatPeer && item.type === state.chatKind
        && (item.owner_account || '') === (state.chatOwner || '')
        && (!state.moduleCode || (item.module_code || '') === state.moduleCode)) || null
  }

  /* ── P1 媒体 Tab ─────────────────────────────────────────────────────── */

  /** 媒体 Tab 定义：key 与后端 _CHAT_MEDIA_PREDICATES / 过滤参数同口径。 */
  const MEDIA_TABS = [
    { key: '', label: '全部' },
    { key: 'image', label: '图片' },
    { key: 'voice', label: '语音' },
    { key: 'video', label: '视频' },
    { key: 'file', label: '文件' },
    { key: 'transfer', label: '转账' },
  ]

  /** 各 Tab 计数：图片/语音/视频取 chat_conversations 物化值；文件/转账取按需缓存。 */
  function mediaTabCounts() {
    const conv = currentConv()
    const cached = state.chatMediaCounts[sumKey()] || null
    return {
      '': conv ? Number(conv.msg_count) || 0 : Number(state.chatTotal) || 0,
      image: conv ? Number(conv.img_count) || 0 : 0,
      voice: conv ? Number(conv.voice_count) || 0 : 0,
      video: conv ? Number(conv.video_count) || 0 : 0,
      file: cached ? Number(cached.file) || 0 : null,
      transfer: cached ? Number(cached.transfer) || 0 : null,
    }
  }

  /** 媒体 Tab 条 HTML（聊天窗口头部下方，点击过滤消息流）。 */
  function mediaTabsHtml() {
    const counts = mediaTabCounts()
    return MEDIA_TABS.map((tab) => {
      const active = state.chatMedia === tab.key
      const n = counts[tab.key]
      return '<button type="button" class="db-medtab' + (active ? ' on' : '')
        + '" data-act="mediatab" data-media="' + tab.key + '"'
        + (n === null ? ' title="打开后统计"' : '')
        + '>' + tab.label
        + (n === null ? '' : ' <i>' + fmtNum(n) + '</i>') + '</button>'
    }).join('')
  }

  /** 只重绘 Tab 条（点击切换后调用，不闪消息区）。 */
  function renderMediaTabs() {
    const host = qs('#dbMediaTabs')
    if (host) host.innerHTML = mediaTabsHtml()
  }

  /**
   * 聊天窗口整块：标题栏（谁、哪个账号、多少条）+ 媒体 Tab + 消息区 + 页码。
   * 消息区单独可替换，翻页时只重画气泡，不闪标题。
   * @returns 聊天窗口 HTML。
   */
  function renderChat() {
    // 摘要绑定会话：换了会话就关浮层，绝不把上一个群的摘要张冠李戴。
    if (state.sum && state.sum.key !== sumKey()) state.sum = null
    const app = appOf(state.chatApp)
    const account = accountOf(state.chatApp, state.chatOwner)
    const conv = currentConv()
    const title = state.chatLabel || state.chatPeer
    const tone = APP_TONE[app ? app.app_name : ''] || 'other'
    const bits = []
    if (conv) {
      bits.push(fmtNum(conv.msg_count) + ' 条消息')
      if (Number(conv.img_count) > 0) bits.push('图片 ' + fmtNum(conv.img_count))
      if (Number(conv.voice_count) > 0) bits.push('语音 ' + fmtNum(conv.voice_count))
      if (Number(conv.video_count) > 0) bits.push('视频 ' + fmtNum(conv.video_count))
      if (Number(conv.deleted_count) > 0) bits.push('已删 ' + fmtNum(conv.deleted_count))
      if (conv.first_time) bits.push(conv.first_time + ' → ' + (conv.last_time || ''))
    } else {
      bits.push(fmtNum(state.chatTotal) + ' 条消息')
    }

    return '<div class="db-chatwin">'
      + '<div class="db-chat-head">'
      + '<button class="db-sumbtn" id="dbSumBtn" data-act="sum">' + esc(sumBtnLabel()) + '</button>'
      + '<span class="db-chat-av" data-tone="' + esc(tone) + '">' + esc(firstChar(title)) + '</span>'
      + '<div class="db-chat-id">'
      + '<h2 class="db-chat-name">' + esc(title)
      + '<span class="db-chat-type">' + esc(chatKindLabel(state.chatKind, state.moduleCode)) + '</span></h2>'
      + '<div class="db-chat-sub">'
      + (app ? '<b>' + esc(app.app_name) + '</b>' : '')
      + (account ? ' · ' + esc(account.owner_name || account.owner_account)
        + '（<span class="mono">' + esc(account.owner_account) + '</span>）' : '')
      // 传文件给自己的会话 owner 与 peer 相同，重复写两遍反而是噪音。
      + (state.chatOwner === state.chatPeer
        ? ' · <span class="db-selfchat">本机账号与对方相同（自己的设备/文件传输）</span>'
        : ' · 对方账号 <span class="mono">' + esc(state.chatPeer) + '</span>')
      + '</div>'
      + '<div class="db-chat-chips">' + bits.map((text) => '<span>' + esc(text) + '</span>').join('') + '</div>'
      + '<div class="db-chat-chips" id="dbMediaSlot">' + mediaCoverageHtml() + '</div>'
      // 检材级识别控制带（语音/画面/视频）已迁到案件信息页「检材信息」区。
      // 聊天页只保留气泡级的单条「识别画面 / 分析内容」按钮，不再挤占原文顶栏；
      // paintAsr/paintVid 因插槽不存在自然变为空操作，转写完成后的重载仍保留。
      + '</div>'
      + '</div>'
      // P1 媒体 Tab：全部/图片/语音/视频/文件/转账，计数来自物化列与按需缓存。
      + '<div class="db-medtabs" id="dbMediaTabs">' + mediaTabsHtml() + '</div>'
      + '<div class="db-sumpanel' + (state.sum && state.sum.open ? ' show' : '')
      + '" id="dbSumPanel">' + sumPanelInner() + '</div>'
      + '<div class="db-msgs" id="dbMsgs">' + guardedHtml(msgsHtml, '消息区') + '</div>'
      + guardedHtml(chatPagerHtml, '页码条')
      + '</div>'
  }

  /** 取字符串首个可见字符（emoji 也算一个），做头像。 */
  function firstChar(text) {
    const clean = String(text || '').trim()
    if (clean.length === 0) return '?'
    return Array.from(clean)[0]
  }

  /* ── AI 摘要 ─────────────────────────────────────────────────────────── */

  /**
   * 摘要绑定的会话六元组。任何一个变了旧摘要都不该再显示——取证场景里
   * 「把 A 群的摘要配到 B 群头上」是不能接受的误导。
   */
  function sumKey() {
    return [state.taskId, state.chatApp, state.moduleCode, state.chatOwner,
      state.chatPeer, state.chatKind].join('|')
  }

  function sumBtnLabel() {
    if (state.sum && state.sum.open && state.sum.phase === 'loading') return '总结中…'
    return '✦ AI 摘要'
  }

  /* 六段模板段名 → 色调。与 bridge _SUMMARY_SYSTEM 的段名一一对应；
   * 「关键人物」是「关键人物与联系方式」的宽容匹配（模型偶尔缩写）。 */
  const SUM_SECTIONS = [
    { re: '关系', tone: 'rel' },
    { re: '资金', tone: 'fund' },
    { re: '可疑点', tone: 'risk' },
    { re: '关键人物与联系方式|关键人物', tone: 'who' },
    { re: '聊天内容总结|内容总结', tone: 'chat' },
    { re: '建议', tone: 'tip' },
  ]

  /**
   * 把摘要文本按六段模板切成 [{label, tone, body}]。
   * 段名必须出现在行首才认（避免正文里「资金：」被误切）；切不出两段以上
   * 就返回 null，调用方退回纯文本渲染——模型偶尔不守模板，不能因此白屏。
   */
  function parseSumSections(text) {
    const src = String(text || '').trim()
    if (!src) return null
    const names = SUM_SECTIONS.map((s) => s.re).join('|')
    const re = new RegExp('(^|\\n)\\s*(' + names + ')[:：]', 'g')
    const marks = []
    let m
    while ((m = re.exec(src)) !== null) {
      const tone = (SUM_SECTIONS.find((s) => s.re === m[2]) || {}).tone
        || (m[2].indexOf('关键人物') === 0 ? 'who'
          : m[2].indexOf('总结') >= 0 ? 'chat' : '')
      marks.push({ label: m[2], tone, title: m.index + m[1].length, from: re.lastIndex })
    }
    if (marks.length < 2) return null
    const secs = []
    for (let i = 0; i < marks.length; i++) {
      const end = i + 1 < marks.length ? marks[i + 1].title : src.length
      const body = src.slice(marks[i].from, end).trim()
      if (body) secs.push({ label: marks[i].label, tone: marks[i].tone, body })
    }
    return secs.length >= 2 ? secs : null
  }

  /** 摘要正文：解析出六段就分段渲染（色签 + 左边条），否则退回纯文本。 */
  function sumBodyHtml(text) {
    const secs = parseSumSections(text)
    if (!secs) return '<div class="sum-body">' + esc(text || '').replace(/\n/g, '<br>') + '</div>'
    return '<div class="sum-body sum-parsed">' + secs.map((s) =>
      '<div class="sum-sec" data-tone="' + s.tone + '"><b>' + esc(s.label) + '</b>'
      + '<p>' + esc(s.body).replace(/\n/g, '<br>') + '</p></div>').join('') + '</div>'
  }

  /** 浮层内部内容：加载 / 空 / 错误 / 正文四态。 */
  function sumPanelInner() {
    const sum = state.sum
    if (!sum || !sum.open) return ''
    const who = esc(state.chatLabel || state.chatPeer)
    let body = ''
    if (sum.phase === 'loading') {
      body = '<div class="sum-hint">正在总结该会话全部消息…'
        + '<span>已识别的语音、图片文字会一并参与，约需几秒</span></div>'
    } else if (sum.phase === 'empty') {
      body = '<div class="sum-hint">该会话没有可总结的消息。</div>'
    } else if (sum.phase === 'error') {
      body = '<div class="sum-err">' + esc(sum.text || '总结失败') + '</div>'
        + '<button class="sum-retry" data-act="sum-refresh">重试</button>'
    } else {
      body = sumBodyHtml(sum.text)
    }
    const m = sum.meta || {}
    const meta = (sum.phase === 'done')
      ? '<div class="sum-foot"><span>' + esc(String(m.model || ''))
        + (Number(m.elapsed_ms) > 0 ? ' · ' + (Number(m.elapsed_ms) / 1000).toFixed(1) + 's' : '')
        + (m.cached ? ' · 缓存' : '') + '</span></div>' : ''
    const tools = (sum.phase === 'done')
      ? '<button data-act="sum-copy">复制</button>'
        + '<button data-act="sum-refresh">重新总结</button>' : ''
    return '<div class="sum-head"><b>✦ AI 摘要</b>'
      + '<span class="sum-who">' + who
      + (m.msg_total ? ' · ' + fmtNum(m.msg_total) + ' 条' : '') + '</span>'
      + '<span class="sum-tools">' + tools
      + '<button data-act="sum-close" title="关闭">✕</button></span></div>'
      + body + meta
  }

  /** 只重绘按钮与浮层——总结期间消息列表不该闪。 */
  function renderSumUi() {
    const btn = qs('#dbSumBtn')
    if (btn) btn.textContent = sumBtnLabel()
    const panel = qs('#dbSumPanel')
    if (panel) {
      panel.innerHTML = sumPanelInner()
      panel.classList.toggle('show', Boolean(state.sum && state.sum.open))
    }
  }

  /** 请求摘要。返回时校验 key：请求期间切了会话就丢弃，绝不串群。 */
  async function fetchSummary(refresh) {
    if (state.taskId.length === 0 || state.chatPeer.length === 0) return
    const key = sumKey()
    state.sum = { key, open: true, phase: 'loading', text: '', meta: null }
    renderSumUi()
    try {
      const out = await api('chat-summary', {}, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          task: state.taskId, app: state.chatApp, module: state.moduleCode,
          peer: state.chatPeer, owner: state.chatOwner, refresh,
        }),
      })
      if (!state.sum || state.sum.key !== key) return
      if (out && out.empty) {
        state.sum = { key, open: true, phase: 'empty', text: '', meta: null }
      } else if (out && out.summary) {
        state.sum = { key, open: true, phase: 'done', text: String(out.summary),
          meta: { model: out.model, elapsed_ms: out.elapsed_ms, cached: out.cached,
            msg_total: out.msg_total || out.total || 0 } }
      } else {
        state.sum = { key, open: true, phase: 'error',
          text: String((out && (out.detail || out.error)) || '总结失败，请稍后重试') }
      }
    } catch (error) {
      if (!state.sum || state.sum.key !== key) return
      state.sum = { key, open: true, phase: 'error',
        text: error instanceof Error ? error.message : String(error) }
    }
    renderSumUi()
  }

  /* ── 媒体可用性 ───────────────────────────────────────────────────────── */

  /**
   * 媒体可用性摘要。分母是检材里的媒体引用，不是落地文件——这个区别正是
   * 「AI 说没有出生证明」的根因：3227 条引用、0 个文件，旧口径显示成
   * 「0 条媒体」。这里把两组口径并排写出来，缺文件时明确说「未随检材提供」。
   */
  function mediaCoverageHtml() {
    const a = state.mediaCov && state.mediaCov.availability
    if (!a) return ''
    const ref = Number(a.referenced && a.referenced.total) || 0
    if (ref === 0) return ''
    const mat = Number(a.materialized && a.materialized.total) || 0
    const miss = Number(a.missing && a.missing.total) || 0
    const label = mat === 0
      ? '媒体 ' + fmtNum(ref) + ' 引用 · 资源未随检材提供（0 落地 / ' + fmtNum(miss) + ' 缺失）'
      : '媒体 ' + fmtNum(ref) + ' 引用 · ' + fmtNum(mat) + ' 落地 · ' + fmtNum(miss) + ' 缺失'
    return '<span title="分母为检材媒体引用；落地=包内文件在；缺失=有引用但无文件">'
      + esc(label) + '</span>'
  }

  /** 只更新摘要条，不重建聊天窗口（避免翻页时闪一下）。 */
  function paintMediaCoverage() {
    const slot = qs('#dbMediaSlot')
    if (slot) slot.innerHTML = mediaCoverageHtml()
  }

  /** 拉一次检材级媒体可用性；30 秒内复用，失败静默降级（老宿主没这个端点）。 */
  async function refreshMediaCoverage() {
    if (!state.taskId) {
      state.mediaCov = null
      paintMediaCoverage()
      return
    }
    const shouldFetch = state.mediaCovTaskId !== state.taskId
      || Date.now() - (state.mediaCovAt || 0) > 30000
    if (shouldFetch) {
      try {
        state.mediaCov = await api('mediaCoverage', { task: state.taskId })
      } catch {
        state.mediaCov = null
      }
      state.mediaCovTaskId = state.taskId
      state.mediaCovAt = Date.now()
    }
    paintMediaCoverage()
  }

  /* ── 语音转写 ─────────────────────────────────────────────────────────── */

  /**
   * 聊天窗口顶部的语音转写条。
   *
   * 只在「这份检材确实有语音」时出现：没有语音的检材不该多一条工具条。
   * 三种形态——不可用（缺组件，写明原因）/ 待转写（带条数）/ 进行中（带百分比
   * 和停止）；全部转完就收成一行简短状态，不再占视觉重量。
   */
  function asrBarHtml() {
    const asr = state.asr
    if (!asr) return ''
    const total = Number(asr.voice_total) || 0
    if (!asr.available) {
      // 部署缺 ASR 组件时也要说话：否则用户只会觉得「点了没反应」。
      return '<div class="db-asr off">语音转写不可用 · ' + esc(String(asr.reason || '缺少识别组件')) + '</div>'
    }
    if (total === 0) return ''
    const done = Number(asr.voice_done) || 0
    const running = Boolean(asr.running)
    const pct = total > 0 ? Math.min(100, Math.round(done / total * 100)) : 0
    if (!running && done >= total) {
      return '<div class="db-asr done">语音已全部转写'
        + '<em>' + fmtNum(done) + '/' + fmtNum(total)
        + ' · 有文字 ' + fmtNum(Number(asr.voice_with_text) || 0) + '</em></div>'
    }
    const shown = running
      ? Math.max(2, Math.min(100, Number(asr.percent) || pct))
      : Math.max(0, pct)
    const label = running
      ? fmtNum(Number(asr.done) || 0) + '/' + fmtNum(Number(asr.total) || total) + ' · 进行中'
      : fmtNum(done) + '/' + fmtNum(total) + ' 已转写'
    return '<div class="db-asr' + (running ? ' run' : '') + '">'
      + '<span class="lb">语音转写</span>'
      + '<span class="track"><i style="width:' + shown + '%"></i></span>'
      + '<em>' + esc(label) + '</em>'
      + (running
        ? '<button class="db-asr-btn" type="button" data-act="asr-cancel">停止</button>'
        : '<button class="db-asr-btn go" type="button" data-act="asr-start">开始转写</button>')
      + '</div>'
  }

  function paintAsr() {
    const slot = qs('#dbAsrSlot')
    if (slot) slot.innerHTML = asrBarHtml()
  }

  /** 拉一次转写状态。跑完的那一刻顺带重载当前页消息，让文字立刻出现。 */
  async function refreshAsr() {
    if (state.taskId.length === 0) {
      state.asr = null
      paintAsr()
      return
    }
    // 转写状态是检材级的：同一个检材内反复切会话不必每次都问服务端，
    // 除非正在跑（要看进度）或距上次已过 30 秒。
    const shouldFetch = state.asrTaskId !== state.taskId || state.asrWasRunning
      || Date.now() - (state.asrAt || 0) > 30000
    if (!shouldFetch) {
      paintAsr()
      return
    }
    let next = null
    try {
      next = await api('transcribe', { task: state.taskId }, { fresh: true })
    } catch {
      // 老宿主没有这个端点，或引擎暂时不可用：静默降级，不打断浏览。
      next = null
    }
    const wasRunning = state.asrWasRunning
    state.asr = next
    state.asrTaskId = state.taskId
    state.asrAt = Date.now()
    state.asrWasRunning = Boolean(next && next.running)
    paintAsr()
    scheduleAsr()
    if (wasRunning && !state.asrWasRunning) {
      // 转写刚结束：重载这一页，把新出的文字填进语音气泡。
      const page = Math.floor(state.chatOffset / chatPageEffective()) + 1
      await loadChatPage(Math.max(1, page))
      if (state.asr && Number(state.asr.voice_with_text) > 0) {
        toast('语音转写完成：' + fmtNum(Number(state.asr.voice_with_text)) + ' 条有文字')
      }
    }
  }

  function scheduleAsr() {
    if (state.asrTimer) {
      window.clearTimeout(state.asrTimer)
      state.asrTimer = 0
    }
    if (!state.asrWasRunning) return
    state.asrTimer = window.setTimeout(() => {
      state.asrTimer = 0
      refreshAsr().catch(() => {})
    }, 2500)
  }

  async function startAsr(cancel) {
    if (state.taskId.length === 0) return
    try {
      const out = await api('transcribe', {}, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ task: state.taskId, action: cancel ? 'cancel' : 'start' }),
      })
      state.asr = out
      state.asrWasRunning = Boolean(out && out.running)
      paintAsr()
      scheduleAsr()
      if (!cancel && out && !out.running && out.reason) toast(String(out.reason))
      else if (!cancel && out && out.running) toast('已开始转写，进度会显示在上方')
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error))
    }
  }

  /* ── 视频深度分析（音轨转写 + 抽帧画面）──────────────────────────────── */

  /**
   * 聊天窗口顶部的视频分析条。
   *
   * 为什么需要它：采集包里的视频消息大量只引用了封面缩略图（`*.video_thum`），
   * 真视频文件在包里但没有任何消息指向它——气泡上的「分析内容」按钮根本盖不全。
   * 这一条按检材统计全部视频，一批 3 条地往下推。
   *
   * 没有视觉模型时仍可用：音轨转写是本地做的，界面会写明「仅音轨」。
   */
  /**
   * 一条「批量识别」控制条。图片和视频各一条，共用同一套渲染。
   *
   * 为什么要有控制条而不是一个按钮：一个 17.5GB 的包有近万张图，6 路并发也
   * 要跑一小时。跑起来之后用户得能看到还剩多少、能停下来、能接着跑——否则
   * 只能干等或者反复点（旧实现一次请求只推 20 张，还要担心 180 秒超时）。
   *
   * 同一个检材同时只允许一个批次在跑（引擎侧按 task 单队列），所以另一条
   * 在跑时本条的按钮要禁用，否则点了只会得到「已经在跑」。
   * @param kind - image | video
   * @param label - 条上的名字。
   * @param done - 已处理条数。
   * @param total - 总条数。
   * @returns 控制条 HTML；没有这类媒体时为空串。
   */
  function descBarHtml(kind, label, done, total) {
    const job = (state.desc && state.desc.job) || {}
    const sameKind = String(job.kind || '') === kind
    const running = sameKind && Boolean(job.running)
    const paused = running && Boolean(job.paused)
    const otherBusy = Boolean(job.running) && !sameKind
    const count = fmtNum(done) + '/' + fmtNum(total)
    const pct = total > 0 ? Math.min(100, Math.round(done / total * 100)) : 0
    // scanning 静默期（收集队列，total 还是 0）也要渲染：之前直接 return ''，
    // 视频批在解压/扫描阶段（可达数十秒）界面上什么都没有，用户只觉得
    // 「点了没反应」，还没有任何停止入口——「视频停止后图片用不了」的一环。
    const scanning = running && total <= 0
    if (!running && total > 0 && done >= total) {
      return '<div class="db-asr done">' + esc(label) + '已全部完成<em>' + esc(count) + '</em></div>'
    }
    if (!running && total <= 0) return ''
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
    const note = scanning ? '正在收集队列…' : (paused ? '已暂停' : (running && detail.length > 0 ? detail : ''))
    // 停止按钮：running 时永远在（暂停中也可见）。之前只有开始/暂停/继续，
    // cancel 动作前端根本没发过——「停止」这个用户动作在界面上不存在。
    const stopBtn = running
      ? '<button class="db-asr-btn" type="button" data-act="desc-ctl"'
        + ' data-action="cancel" data-kind="' + kind + '" title="停止本批（已完成的保留，可再点开始从断点续跑）">停止</button>'
      : ''
    return '<div class="db-asr' + (kind === 'video' ? ' vid' : '')
      + (running && !paused ? ' run' : '') + (paused ? ' paused' : '') + '">'
      + '<span class="lb">' + esc(label) + '</span>'
      + '<span class="track"><i style="width:' + (running && !paused ? Math.max(2, pct) : pct) + '%"></i></span>'
      + '<em>' + esc(count + (note.length > 0 ? ' · ' + note : '')) + '</em>'
      + '<button class="db-asr-btn' + (otherBusy ? '' : ' go') + '" type="button" data-act="desc-ctl"'
      + ' data-action="' + act + '" data-kind="' + kind + '"'
      + (otherBusy ? ' disabled' : '') + '>'
      + esc(otherBusy ? '稍后' : text) + '</button>'
      + stopBtn
      + '</div>'
  }

  /**
   * 检材级的两条批量控制条：图片画面识别 + 视频深度分析。
   *
   * 视频条存在的原因：采集包里的视频消息大量只引用了封面缩略图
   * （`*.video_thum`），真视频文件在包里但没有任何消息指向它——气泡上的
   * 「分析内容」按钮根本盖不全，只能按检材统计。
   */
  function vidBarHtml() {
    const desc = state.desc
    if (!desc) return ''
    return descBarHtml('image', '画面识别',
      Number(desc.image_done) || 0, Number(desc.image_total) || 0)
      + descBarHtml('video', '视频分析',
        Number(desc.video_done) || 0, Number(desc.video_total) || 0)
  }

  function paintVid() {
    const slot = qs('#dbVidSlot')
    if (slot) slot.innerHTML = vidBarHtml()
  }

  /** 拉一次视频/图片分析状态。30 秒内不重复问，除非强制。 */
  async function refreshDesc(force) {
    if (state.taskId.length === 0) {
      state.desc = null
      paintVid()
      return
    }
    if (!force && state.descTaskId === state.taskId && Date.now() - (state.descAt || 0) < 30000) {
      paintVid()
      return
    }
    let next = null
    try {
      next = await api('describe', { task: state.taskId }, { fresh: true })
    } catch {
      next = null
    }
    state.desc = next
    state.descTaskId = state.taskId
    state.descAt = Date.now()
    paintVid()
    scheduleDescPoll()
  }

  /**
   * 批量任务在跑时每 2 秒自动拉一次进度，跑完/暂停即停。
   *
   * 为什么是轮询而不是 SSE/WebSocket：这是一次几十秒到一小时的批量作业，
   * 2 秒的粒度足够，且不需要在引擎侧再开一条长连接（那个桥接协议只有
   * 请求-响应）。暂停时也要停轮询——不然界面会每 2 秒闪一次没意义的重绘。
   */
  function scheduleDescPoll() {
    if (state.descTimer) {
      clearTimeout(state.descTimer)
      state.descTimer = 0
    }
    const job = (state.desc && state.desc.job) || {}
    if (!job.running) return
    state.descTimer = setTimeout(() => { refreshDesc(true).catch(() => {}) }, 2000)
  }

  /**
   * 驱动批量识别任务：start / pause / resume / cancel。
   *
   * 请求立即返回——引擎侧另起一个后台线程跑队列，进度靠 scheduleDescPoll
   * 轮询。暂停是「原地停」：线程还活着、队列位置不丢，继续时接着跑，
   * 不会把已经识别过的再扫一遍。
   * @param action - start | pause | resume | cancel
   * @param kind - image | video
   */
  async function descCtl(action, kind) {
    if (state.taskId.length === 0) return
    try {
      const out = await api('describe', {}, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ task: state.taskId, action, kinds: kind }),
      })
      if (action === 'start') {
        if (out && out.started === false) {
          const why = String((out && out.reason) || '').trim()
          toast(why.length > 0 ? why : '识别任务没有启动（可能已经在跑）')
        } else {
          toast(kind === 'video'
            ? '已开始分析视频，可随时暂停或停止'
            : '已开始画面识别，可随时暂停或停止')
        }
      } else if (action === 'cancel') {
        // 受理即翻 running（bridge 侧），但 worker 单条收尾最长还要几十秒。
        // 明确告诉用户现状，别让他以为「点了没反应」。
        toast('已停止：正在跑的那条会收尾，已完成的保留；可随时再点开始续跑')
      }
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error))
    }
    // cancel 之后轮询可能已停（running 翻假），必须强制刷一次把停止后的
    // 条刷出来——否则界面停在旧状态，又一次「点了没反应」。
    await refreshDesc(true)
  }

  /* ── 图片 / 视频的画面识别 ─────────────────────────────────────────────── */

  /** 数据里记下这条媒体的描述，并只替换它自己的那一小块 DOM。 */
  function applyDesc(path, text) {
    let file = null
    for (const message of state.chatMsgs) {
      const candidate = message && message.media_file
      if (candidate && String(candidate.p || '') === path) {
        candidate.text = text
        file = candidate
      }
    }
    if (!file) return
    // 就地换掉，不重绘整个消息区：重绘会让滚动位置跳走，而调查员正在读这条。
    for (const box of document.querySelectorAll('.db-mdesc-box')) {
      const btn = box.querySelector('.db-mdesc-btn')
      if (!btn || btn.getAttribute('data-path') !== path) continue
      box.outerHTML = mediaDescHtml(file, String(btn.getAttribute('data-kind') || 'image'))
    }
  }

  /** 识别失败时给一句能照着办的话，而不是一个空提示。 */
  function descFailText(out) {
    const detail = String((out && out.detail) || '').trim()
    if (detail.length > 0) return detail
    const reason = String((out && out.reason) || '').trim()
    if (reason.length > 0) return reason
    return '没有识别出可用内容'
  }

  /**
   * 识别一条图片 / 视频的内容。
   *
   * 视频在引擎侧是两层：抽帧交视觉模型描述 + 音轨交语音识别转写，合并成一段
   * 文字（画面：… / 音轨：…）。视觉模型未配置时视频仍会拿到音轨文字，此时
   * 提示里会带上「画面未识别」的原因，而不是整条失败。
   *
   * 2026-12-14 两处加固（起因：视觉模型没配好→失败→补配后再点，按钮停在
   * 「分析中…」看不到任何变化）：
   * ① 按钮文案带秒表（每秒刷新），用户能看出「在跑」而不是「卡死」；正常
   *    单条 1-5 秒返回，秒表多半一闪而过。
   * ② 190 秒前端兜底超时（宿主 engine.request 180 秒期限 + 10 秒余量）：
   *    api() 的 fetch 没有超时，链路任何一环挂死时按钮会永远停在「分析中…」。
   *    断开后按钮立即恢复可点，并给出能照着办的重试提示。
   * @param button - 带 data-path / data-kind 的按钮。
   */
  async function describeOne(button) {
    const path = String(button.getAttribute('data-path') || '')
    const kind = String(button.getAttribute('data-kind') || 'image')
    if (path.length === 0 || state.taskId.length === 0) return
    if (state.descBusy[path]) return
    state.descBusy[path] = true
    button.disabled = true
    // 秒表：证明请求活着。A1 豁免同理——只动这一个按钮，不碰别的 DOM。
    const startedAt = Date.now()
    button.textContent = '分析中…'
    const ticker = setInterval(() => {
      const live = document.querySelector('.db-mdesc-btn[data-path="' + CSS.escape(path) + '"]')
      if (!live) { clearInterval(ticker); return }
      live.textContent = '分析中…（' + Math.round((Date.now() - startedAt) / 1000) + ' 秒）'
    }, 1000)
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    const abortTimer = controller
      ? setTimeout(() => controller.abort(), 190 * 1000)
      : null
    try {
      const out = await api('describe', {}, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ task: state.taskId, path }),
        ...(controller ? { signal: controller.signal } : {}),
      })
      const text = String((out && out.text) || '').trim()
      applyDesc(path, text)
      // 单条分析也会改变检材级完成度，顺手把进度条刷新到真实值。
      refreshDesc(true).catch(() => {})
      if (text.length > 0) {
        const note = String((out && out.detail) || '').trim()
        toast((kind === 'video' ? '视频分析完成' : '画面识别完成') + (note ? '（' + note + '）' : ''))
      } else {
        toast(descFailText(out))
      }
    } catch (error) {
      const aborted = Boolean(abortTimer) && error instanceof DOMException
        && error.name === 'AbortError'
      toast(aborted
        ? '分析超时（190 秒无响应）：视觉服务可能没响应，检查模型配置或稍后点「重新识别」重试'
        : (error instanceof Error ? error.message : String(error)))
    } finally {
      if (ticker) clearInterval(ticker)
      if (abortTimer) clearTimeout(abortTimer)
      delete state.descBusy[path]
      const stale = document.querySelector('.db-mdesc-btn[data-path="' + CSS.escape(path) + '"]')
      if (stale) {
        stale.disabled = false
        stale.textContent = '重新识别'
      }
    }
  }

  /** 消息区：按天分段的左右气泡。 */
  function msgsHtml() {
    if (state.chatLoading && state.chatMsgs.length === 0) {
      return '<div class="db-msgs-tip">正在读取这个会话的消息…</div>'
    }
    // P4 分型占位：加载失败给「原因 + 重试」，不再与「会话无消息」混为一谈。
    if (state.chatMsgs.length === 0 && state.loadErr.length > 0) {
      return '<div class="db-msgs-tip db-err">'
        + '<div>加载失败：' + esc(state.loadErr) + '</div>'
        + '<button class="db-retry" type="button" data-act="reload">重试</button></div>'
    }
    if (state.chatMsgs.length === 0) {
      return '<div class="db-msgs-tip">这个会话没有可展示的消息</div>'
    }
    let lastDay = ''
    let lastSender = ''
    return state.chatMsgs.map((message) => {
      // 单条兜底（2026-12-09）：一条消息的字段形态异常不能掀掉整个会话。
      // 之前的写法是整页 `map(...).join('')`——任何一条抛错，整块消息区都
      // 变成空白/停留在上一屏，用户看到的就是「对话框崩了」。这里按条隔离：
      // 坏的那条画成可诊断的一行（带 record id，便于回查原文），其余照常。
      try {
        const day = String(message.time || '').slice(0, 10)
        const sep = day && day !== lastDay
          ? '<div class="db-datesep"><span>' + esc(day) + '</span></div>'
          : ''
        if (day) lastDay = day
        // 连续同一个人说话时不再重复昵称，跟真实聊天窗口一样只在切换时标一次。
        // 系统提示（direction=notice）居中独占一行，并打断「同一人连发」的省略。
        const sender = message.direction === 'notice' ? '\u0000notice'
          : (message.direction === 'sent' ? '我' : (message.sender || message.sender_account || '未知'))
        const showName = sender !== lastSender
        lastSender = sender
        return sep + bubbleHtml(message, showName)
      } catch (error) {
        console.error('[browse] 单条消息渲染失败，已跳过（record=%s）：',
          String((message && message.id) || ''), error)
        const rid = String((message && message.id) || '')
        const why = error instanceof Error ? error.message : String(error)
        return '<div class="db-msg bad" data-record="' + esc(rid) + '"'
          + ' title="' + esc('这条消息的字段形态异常，已跳过渲染：' + why + '\nrecord=' + rid) + '">'
          + '<div class="db-msg-main"><div class="db-bubble db-bubble-bad">'
          + '<span class="db-text">本条消息字段异常，已跳过渲染（其余消息不受影响）</span>'
          + '<span class="db-gone">' + esc(why.slice(0, 80)) + '</span>'
          + '</div></div></div>'
      }
    }).join('')
  }

  /** 采集侧的媒体类型码 → 中文名，和 engine 的 J050021 字典一致。 */
  const MEDIA_NAME = { '02': '图片', '03': '语音', '04': '视频' }
  /** 落盘媒体的 kind（engine media_store）→ 中文名。 */
  const MEDIA_KIND_NAME = { image: '图片', voice: '语音', video: '视频', file: '附件' }

  /** 采集端落盘的媒体后缀（含 `.pic_thum` 这类私有后缀）。 */
  const MEDIA_SUFFIX = /\.(aud|amr|silk|slk|pic_thum|video_thum|pic|mp4|mov|m4v|3gp|jpg|jpeg|png|gif|webp|bmp|heic|heif|dat|mp3|m4a|aac|wav|ogg|opus)$/i
  /** 采集端给每个导出文件加的 `_<uuid>` 尾巴。 */
  const UUID_TAIL = /_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

  /**
   * 包内文件名 → 给人看的短名。
   *
   * 采集端把媒体存成 `原名_<uuid>.后缀`（如 `3.pic_thum_8e21….pic_thum`），
   * 直接显示是一串没有信息量的哈希。这里剥掉 uuid 尾巴和重复后缀；剥完只剩
   * 纯数字或 32 位哈希（微信缓存本来就是按序号命名）时返回空串，让界面只写
   * 「图片/语音」——宁可少写，也不摆一串看不懂的编号。
   * @param bare - 正文里解析出的文件名。
   * @returns 可显示的名字；没有可读成分时为空串。
   */
  function shortMediaName(bare) {
    let s = String(bare || '').replace(UUID_TAIL, '')
    for (let i = 0; i < 3; i += 1) {
      const next = s.replace(MEDIA_SUFFIX, '').replace(UUID_TAIL, '')
      if (next === s) break
      s = next
    }
    if (s.length === 0) return ''
    if (/^\d+$/.test(s) || /^[0-9a-f]{16,}$/i.test(s)) return ''
    // 采集端也有直接把 uuid 当文件名存的（微信语音缓存），剥完只剩一串 uuid，
    // 同样没有信息量。
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)) return ''
    return s
  }

  /**
   * 媒体文件地址。只传相对路径，服务端再按任务根目录做包含性校验——
   * 前端永远拼不出媒体目录之外的路径，也就没有穿越的口子。
   * @param file - 消息的 media_file（{p, name, size, kind}）。
   * @returns 可直接放进 src 的地址；没有文件时为空串。
   */
  function mediaUrl(file) {
    if (!file || !file.p) return ''
    const query = new URLSearchParams({ task: String(state.taskId || ''), p: String(file.p) })
    return '/bcp/api/media?' + query.toString()
  }

  /**
   * 图片 / 视频下方的「识别画面」按钮与已有描述。
   *
   * 为什么要有这个按钮而不是全自动：视觉调用按张计费、一次几秒，一个包能
   * 有上万张图。调查员真正要看的是几十张关键图，让他自己点，比默认烧掉
   * 几千次调用合理。已识别过的显示文字并可重跑。
   *
   * 注意 kind 来自**扩展名**而不是消息类型码：采集侧把视频和它的封面缩略图
   * （`*.video_thum`）都标成视频消息，缩略图没有音轨，套「分析内容」只会
   * 得到一句解码失败。
   * @param file - 消息的 media_file（用 p 作路径、text 作已有描述）。
   * @param kind - video | image。
   * @returns 按钮与描述的 HTML。
   */
  function mediaDescHtml(file, kind) {
    const path = String((file && file.p) || '')
    if (path.length === 0) return ''
    const said = String((file && file.text) || '').trim()
    const busy = Boolean(state.descBusy && state.descBusy[path])
    const label = kind === 'video' ? '分析内容' : '识别画面'
    const button = '<button class="db-mdesc-btn" type="button" data-act="describe"'
      + ' data-path="' + esc(path) + '" data-kind="' + esc(kind) + '"'
      + (busy ? ' disabled' : '') + '>'
      + esc(busy ? '分析中…' : (said.length > 0 ? '重新' + label : label)) + '</button>'
    const body = said.length > 0
      ? '<span class="db-mfile-say db-mdesc" title="' + esc(said) + '">' + esc(said) + '</span>'
      : ''
    return '<span class="db-mdesc-box">' + button + body + '</span>'
  }

  /** 真正能解码的视频后缀。缩略图（`.video_thum`）不算，它只是张图。 */
  const REAL_VIDEO_EXT = /^(mp4|mov|m4v|3gp|avi|mkv)$/

  /**
   * 落盘媒体 → 可查看的元素。图片给缩略图（点开看原图），语音给播放条，
   * 视频给播放器，其余类型给下载链接。没有落盘文件时返回空串，由调用方
   * 退回「类型块 + 未随包导出」，绝不用占位图假装有内容。
   * @param file - 消息的 media_file。
   * @param hint - 正文能解析出的文件名，作为 title 兜底。
   * @returns 元素 HTML；无文件为空串。
   */
  function mediaElement(file, hint) {
    const url = mediaUrl(file)
    if (url.length === 0) return ''
    // 名字同样要洗：display 名多来自包内路径，带着 `_<uuid>.后缀` 尾巴。
    const name = shortMediaName(String(file.name || hint || ''))
    const label = MEDIA_KIND_NAME[file.kind] || '媒体'
    const caption = name.length > 0 ? '<i>' + esc(name.slice(0, 48)) + '</i>' : ''
    // 图片/视频外面套一层：按钮和描述不能塞进 <a>（点击会跳到原图）。
    // 按钮按真实扩展名定类型，别信消息码（视频的封面缩略图也标着「视频」）。
    const realExt = String(file.ext || '').toLowerCase()
    const wrap = (inner) => '<span class="db-mfile-box">' + inner
      + mediaDescHtml(file, REAL_VIDEO_EXT.test(realExt) ? 'video' : 'image') + '</span>'
    if (file.kind === 'image') {
      // HEIC/HEIF 是苹果原生格式，浏览器内核不解码：直接画 <img> 只会得到裂图。
      // 提前降级成「下载原文件」，并把原因写清楚，比一个破图标有用。
      const ext = String(file.ext || '').toLowerCase()
      if (ext === 'heic' || ext === 'heif') {
        return wrap('<span class="db-mfile db-mfile-file" title="' + esc(name || label) + '">'
          + '<b>' + esc(label) + '（HEIC）</b>'
          + '<i>浏览器无法内嵌预览，可下载原文件</i>'
          + '<a class="db-mfile-dl" href="' + esc(url) + '" download="' + esc(name) + '">下载</a>'
          + '</span>')
      }
      // 解码失败（损坏、或内核不认的格式）时换成同样可读的降级块，
      // error 事件不冒泡，所以就地挂 inline 处理。
      return wrap('<a class="db-mfile db-mfile-img" href="' + esc(url) + '" target="_blank" rel="noreferrer"'
        + ' title="' + esc(name || label) + '（点击查看原图）">'
        + '<img src="' + esc(url) + '" alt="' + esc(label) + '" loading="lazy" decoding="async"'
        + ' onerror="this.parentNode.classList.add(\'db-mfile-bad\');this.remove()">'
        + '<em class="db-mfile-badnote">' + esc(label) + '无法预览，点击下载原文件</em>'
        + '</a>')
    }
    if (file.kind === 'voice') {
      // preload=metadata：语音文件通常只有几十 KB，取头部就能显示时长；
      // 用 none 会让每条都停在 0:00，取证时没法一眼判断说多久。
      const said = String(file.text || '').trim()
      // 转写正文放在播放器下方：调查员扫一眼就能读，不用逐条点播放。
      // 长语音可能几十上百字，CSS 限制行数并给 title 看全文。
      const transcript = said.length > 0
        ? '<span class="db-mfile-say" title="' + esc(said) + '">' + esc(said) + '</span>'
        : ''
      return '<span class="db-mfile db-mfile-audio" title="' + esc(name || label) + '">'
        + '<b>' + esc(label) + '</b>'
        + '<audio controls preload="metadata" src="' + esc(url) + '"></audio>'
        + transcript
        + caption + '</span>'
    }
    if (file.kind === 'video') {
      // 视频导入时只登记、不落盘（见 engine/media_store 的 lazy 档）：整个包的
      // 媒体里视频占八成，而真正看完的只有少数几条。所以首次播放才向服务端
      // 要字节，由它从原始包里解出这一个文件。
      // 因此这里绝不能让它自动取数据：preload 一律 none，src 连上都不连——
      // 浏览器对 metadata 的默认行为会让一页视频同时发请求，等于并发解压十
      // 几个大文件，既卡界面又白占磁盘。
      const srcAttr = file.lazy
        ? 'data-src="' + esc(url) + '" onclick="if(!this.getAttribute(\'src\'))'
          + '{this.setAttribute(\'src\',this.dataset.src);this.load();this.play()}"'
        : 'src="' + esc(url) + '"'
      const lazyNote = file.lazy ? '<i class="db-mfile-hint">点击播放时从包里解压，约需数秒</i>' : ''
      return wrap('<span class="db-mfile db-mfile-video" title="' + esc(name || label) + '">'
        + '<video controls preload="none" ' + srcAttr + '></video>'
        + caption + lazyNote + '</span>')
    }
    return '<a class="db-mfile db-mfile-file" href="' + esc(url) + '" download="' + esc(name) + '">'
      + '<b>' + esc(label) + '</b>' + caption + '</a>'
  }

  /**
   * 系统消息（进群、撤回、红包领取、拍一拍）在聊天窗口里居中显示，不带头像气泡，
   * 跟真实 IM 一致。红包/转账在包里是一条 JSON，取 mode 和 remark 说人话。
   * @param body - 消息正文。
   * @returns 系统消息文本；不是系统消息时为空串。
   */
  function sysLine(body) {
    const text = String(body || '')
    if (text.length === 0) return ''
    if (/^\{"type":/.test(text)) {
      try {
        const obj = JSON.parse(text)
        const mode = String(obj.mode || obj.title || '')
        const remark = String(obj.remark || '')
        if (mode.length === 0) return ''
        return mode + (remark.length > 0 ? '：' + remark : '')
      } catch {
        return ''
      }
    }
    if (/邀请你加入了群聊|撤回了一条消息|领取了.*红包|移出了群聊|加入了群聊|退出了群聊|修改群名|拍了拍/.test(text)) {
      return text
    }
    return ''
  }

  /**
   * 一条消息的气泡。图片/语音/视频没有落盘的媒体文件，按类型画成标记块，
   * 附件路径只留文件名——调查要看的是内容和来源，不是一长串目录。
   * @param message - 一条消息。
   * @param showName - 是否在这一条上标出发送者（连续同一人时省略）。
   * @returns 气泡 HTML。
   */
  function bubbleHtml(message, showName) {
    const sent = message.direction === 'sent'
    const name = sent ? '我' : (message.sender || message.sender_account || '未知')
    const body = String(message.body || '')

    // 后端按 H040002=99 判定的系统提示（撤回/红包/拍了拍/入群/火花…）：不属于任何
    // 一方的发言，居中画成提示行。此前靠正文正则只认得出几种句式，其余被画成
    // 对方说的话——「你撤回了一条消息」出现在左侧，读起来像对方撤回。
    if (message.direction === 'notice') {
      const text = (body && body !== '{}' ? body : '系统提示').slice(0, 90)
      return '<div class="db-sysline notice' + (message.deleted ? ' gone' : '') + '"'
        + ' data-record="' + esc(message.id || '') + '"'
        + ' title="' + esc('系统提示（非双方发言），点击查看原始字段：' + body.slice(0, 300)) + '">' + esc(text)
        + (body.length > 90 ? '…' : '') + '</div>'
    }

    const sys = sysLine(body)
    if (sys.length > 0) {
      return '<div class="db-sysline' + (message.deleted ? ' gone' : '') + '" title="' + esc(body.slice(0, 300)) + '">'
        + esc(sys.slice(0, 90)) + (sys.length > 90 ? '…' : '') + '</div>'
    }

    const codeKind = MEDIA_NAME[String(message.media || '')] || ''
    // 正文自带 [图片] 前缀，或者是一串附件相对路径，都按媒体消息画。
    const pathLike = /^[A-Za-z0-9_.\\/-]{24,}$/.test(body) && /[\\/]/.test(body)
    const kind = codeKind || (pathLike ? '附件' : kindOf(body, ''))
    const isMedia = Boolean(codeKind) || pathLike
      || /^(图片|视频|语音|文件|链接|转账|红包|位置)$/.test(kind)
    const hint = isMedia ? body.replace(/^\[[^\]]*\]/, '').trim() : ''
    // 附件路径只留文件名；图片/语音常见的是 CDN 下载 URL，那种就只交代类型。
    const bare = /^https?:/i.test(hint) ? '' : (/[\\/]/.test(hint) ? hint.split(/[\\/]/).pop() : hint)
    const file = shortMediaName(bare)
    // 媒体文件已随包落盘时直接看内容；没落盘才退回类型块。
    const fileEl = isMedia ? mediaElement(message.media_file, bare) : ''
    const inner = fileEl.length > 0
      ? fileEl
      : isMedia
        ? '<span class="db-media" data-kind="' + esc(kind) + '">'
          + '<b>' + esc(kind) + '</b>'
          + (file.length > 0 ? '<i>' + esc(file.slice(0, 48)) + '</i>' : '<i>资源未随检材提供</i>')
          + '</span>'
        : '<span class="db-text">' + esc(body) + '</span>'
    const head = showName
      ? '<b>' + esc(name) + '</b>'
        + (message.sender_account && !sent ? '<i class="mono">' + esc(message.sender_account) + '</i>' : '')
      : ''
    return '<div class="db-msg' + (sent ? ' sent' : '') + (message.deleted ? ' gone' : '') + '">'
      + '<span class="db-msg-av">' + esc(firstChar(name)) + '</span>'
      + '<div class="db-msg-main">'
      + '<div class="db-msg-meta">' + head
      + '<time>' + esc(String(message.time || '').slice(11) || '时间未知') + '</time></div>'
      + '<div class="db-bubble" title="' + esc(message.id || '') + '" data-record="' + esc(message.id || '') + '">'
      + inner
      + (message.deleted ? '<span class="db-gone">已删除</span>' : '')
      + '</div>'
      + '</div>'
      + '</div>'
  }

  /** 只换消息区（翻页时不重建标题栏）。 */
  function renderChatMsgs() {
    const box = qs('#dbMsgs')
    if (box) box.innerHTML = guardedHtml(msgsHtml, '消息区')
    const pager = qs('.db-chat-pager')
    if (pager) pager.outerHTML = guardedHtml(chatPagerHtml, '页码条')
  }

  /** 聊天页码：首/上一页/页码输入/下一页/末页。 */
  function chatPagerHtml() {
    const pages = chatPages()
    const page = currentChatPage()
    const prev = Math.max(1, page - 1)
    const next = Math.min(pages, page + 1)
    return '<div class="db-chat-pager">'
      // N1：页宽取 effective 值（URL 覆盖 / 后端 applied_limit），否则 limit=1000
      // 被夹到 500 后「第 1–1000 条」与实际 500 条对不上。
      + '<span class="db-chat-sum">第 ' + fmtNum((page - 1) * chatPageEffective() + 1) + '–'
      + fmtNum(Math.min(page * chatPageEffective(), state.chatTotal)) + ' 条 / 共 '
      + '<b>' + fmtNum(state.chatTotal) + '</b> 条 · 按时间正序'
      // D6：请求的 limit 被后端上限截断时说明清楚（正常翻页 100 条/页永远不触发，
      // 只有深链或外部调用带大 limit 才会看到）。
      + (state.chatLimitCap > 0
        ? ' · <span class="db-cap" title="服务端单页上限，超出部分请翻页">单页上限 '
          + fmtNum(state.chatLimitCap) + ' 条</span>'
        : '')
      + '</span>'
      + '<button class="db-pg' + (page <= 1 ? ' off' : '') + '" type="button" data-act="cpage" data-page="1">首页</button>'
      + '<button class="db-pg' + (page <= 1 ? ' off' : '') + '" type="button" data-act="cpage" data-page="' + prev + '">上一页</button>'
      + '<span class="db-pgcur">' + page + ' / ' + pages + '</span>'
      + '<button class="db-pg' + (page >= pages ? ' off' : '') + '" type="button" data-act="cpage" data-page="' + next + '">下一页</button>'
      + '<button class="db-pg' + (page >= pages ? ' off' : '') + '" type="button" data-act="cpage" data-page="' + pages + '">末页</button>'
      + '</div>'
  }

  /** 应用概览：这个应用下有哪些本机账号，各自多少好友、多少群。 */
  function appViewHtml() {
    const app = appOf(state.chatApp)
    const index = chatIndexOf(state.taskId)
    const accounts = index.accounts[state.chatApp] || []
    const tone = APP_TONE[app ? app.app_name : ''] || 'other'
    if (!app) return '<div class="db-empty">这个应用没有可展示的数据</div>'
    const rows = accounts.map((account) => {
      const owner = account.owner_account || ''
      const title = account.owner_name || owner || '未命名账号'
      return '<tr data-act="cacc" data-task="' + esc(state.taskId) + '" data-app="' + esc(state.chatApp) + '"'
        + ' data-owner="' + esc(owner) + '">'
        + '<td><div class="db-acccell"><span class="db-appgl sm" data-tone="' + esc(tone) + '">'
        + esc(firstChar(title)) + '</span><b>' + esc(title) + '</b></div></td>'
        + '<td class="mono">' + esc(owner) + '</td>'
        + '<td class="db-right">' + fmtNum(account.private_count) + '</td>'
        + '<td class="db-right">' + fmtNum(account.group_count) + '</td>'
        + '<td class="db-right"><b>' + fmtNum(account.msg_count) + '</b></td>'
        + '<td class="db-right">' + fmtNum(account.img_count) + '</td>'
        + '<td class="db-right">' + fmtNum(account.voice_count) + '</td>'
        + '<td class="db-time">' + esc((account.first_time || '').slice(0, 16)) + '</td>'
        + '<td class="db-time">' + esc((account.last_time || '').slice(0, 16)) + '</td>'
        + '</tr>'
    }).join('')
    return '<div class="db-head"><div class="db-head-row">'
      + '<span class="db-appgl" data-tone="' + esc(tone) + '">' + esc(appGlyph(app.app_name)) + '</span>'
      + '<h2 class="db-title">' + esc(app.app_name) + '</h2>'
      + '<span class="db-tag">' + fmtNum(accounts.length) + ' 个账号</span>'
      + '<span class="db-tag">' + fmtNum(app.conversation_count || 0) + ' 个会话</span>'
      + '<span class="db-tag">' + fmtNum(app.total_messages) + ' 条消息</span>'
      + unattributedTagHtml(app)
      + '</div>'
      + '<div class="db-sub">这部设备上登录过的账号，点一行看它名下的好友与群</div>'
      + '</div>'
      + '<div class="db-tablewrap"><table class="db-table db-acc-table">'
      + '<thead><tr><th>账号昵称</th><th style="width:200px">账号</th>'
      + '<th class="db-right" style="width:70px">好友</th><th class="db-right" style="width:70px">群</th>'
      + '<th class="db-right" style="width:90px">消息</th><th class="db-right" style="width:70px">图片</th>'
      + '<th class="db-right" style="width:70px">语音</th>'
      + '<th style="width:150px">首次消息</th><th style="width:150px">最近消息</th></tr></thead>'
      + '<tbody>' + (rows || '<tr><td colspan="9" class="db-empty">这个应用没有账号记录</td></tr>')
      + '</tbody></table></div>'
  }

  /** 账号概览：这个账号下的好友与群，按最近活跃排序。 */
  function accountViewHtml() {
    const app = appOf(state.chatApp)
    const account = accountOf(state.chatApp, state.chatOwner)
    const list = (chatIndexOf(state.taskId).convs[state.chatApp] || [])
      .filter((item) => (item.owner_account || '') === (state.chatOwner || ''))
    const tone = APP_TONE[app ? app.app_name : ''] || 'other'
    if (!account) return '<div class="db-empty">这个账号没有可展示的数据</div>'
    const title = account.owner_name || account.owner_account
    const rows = list.map((conv) => '<tr data-act="cchatrow" data-task="' + esc(state.taskId) + '"'
      + ' data-app="' + esc(state.chatApp) + '" data-owner="' + esc(state.chatOwner) + '"'
      + ' data-kind="' + esc(conv.type) + '" data-module="' + esc(conv.module_code) + '"'
      + ' data-peer="' + esc(conv.peer_account) + '">'
      + '<td><span class="db-kind" data-k="' + esc(conv.type) + '">'
      + (conv.type === 'group' ? '群' : '好友') + '</span></td>'
      + '<td><div class="db-convcell"><b>' + esc(conv.label || conv.peer_account) + '</b>'
      + '<i class="mono">' + esc(conv.peer_account) + '</i></div></td>'
      + '<td class="db-right"><b>' + fmtNum(conv.msg_count) + '</b></td>'
      + '<td class="db-right">' + fmtNum(conv.img_count) + '</td>'
      + '<td class="db-right">' + fmtNum(conv.voice_count) + '</td>'
      + '<td class="db-right">' + fmtNum(conv.deleted_count) + '</td>'
      + '<td class="db-time">' + esc((conv.first_time || '').slice(0, 16)) + '</td>'
      + '<td class="db-time">' + esc((conv.last_time || '').slice(0, 16)) + '</td>'
      + '<td class="db-snip">' + esc(String(conv.last_body || '').slice(0, 40)) + '</td>'
      + '</tr>').join('')
    return '<div class="db-head"><div class="db-head-row">'
      + '<span class="db-appgl" data-tone="' + esc(tone) + '">' + esc(firstChar(title)) + '</span>'
      + '<h2 class="db-title">' + esc(title) + '</h2>'
      + '<span class="db-tag">' + (app ? esc(app.app_name) : '') + '</span>'
      + '<span class="db-tag mono">' + esc(account.owner_account) + '</span>'
      + '<span class="db-tag">' + fmtNum(account.private_count) + ' 好友 · '
      + fmtNum(account.group_count) + ' 群</span>'
      + '<span class="db-tag">' + fmtNum(account.msg_count) + ' 条消息</span>'
      + '</div>'
      + '<div class="db-sub">按最近活跃排序 · 点一行进入聊天记录</div>'
      + '</div>'
      + '<div class="db-tablewrap"><table class="db-table db-acc-table">'
      + '<thead><tr><th style="width:64px">类型</th><th>好友 / 群</th>'
      + '<th class="db-right" style="width:90px">消息</th><th class="db-right" style="width:70px">图片</th>'
      + '<th class="db-right" style="width:70px">语音</th><th class="db-right" style="width:70px">已删</th>'
      + '<th style="width:150px">最早</th><th style="width:150px">最近</th>'
      + '<th style="width:240px">最后一句话</th></tr></thead>'
      + '<tbody>' + (rows || '<tr><td colspan="9" class="db-empty">这个账号还没有会话</td></tr>')
      + '</tbody></table></div>'
  }

  /* ── P1 聊天三栏：树 | 中栏（会话/账号） | 右区（聊天窗/概览） ─────────
   * 设计原则「三栏仅聊天」：只有点应用进入聊天上下文（state.chatApp 非空）
   * 才出现中栏；legacy 模式与所有两栏场景（模块记录表）不受影响。 */

  /**
   * 同步三栏布局：聊天上下文显示中栏并填充会话/账号列表，其余场景一律两栏
   * （中栏 hidden 且清空 DOM）。renderMain 每次重绘前调用。
   */
  function syncLayout() {
    const body = qs('.db-body')
    const mid = qs('#dbMid')
    if (!body || !mid) return
    const chatContext = !LEGACY && state.chatApp.length > 0
    body.classList.toggle('threecol', chatContext)
    if (!chatContext) {
      mid.hidden = true
      mid.innerHTML = ''
      syncLayout.midKey = ''
      return
    }
    // 中栏滚动位置保持：列表身份（task|app|owner|标签|搜索词|索引就绪）未变时，
    // 点会话、翻消息页等重绘不该把用户滚到的位置弹回顶部；身份变了（换账号、
    // 换过滤词、索引从壳到就绪）才回顶。浏览器整栏 innerHTML 重建必然归零，
    // 所以重建前先把 scrollTop 存起来。
    const midKey = [state.taskId, state.chatApp, state.chatOwner || '',
      state.chatTab || '', state.convQuery || '',
      chatIndexOf(state.taskId).loaded ? '1' : '0'].join('|')
    const prevList = qs('.db-mid-list', mid)
    const keep = (prevList && syncLayout.midKey === midKey) ? prevList.scrollTop : 0
    syncLayout.midKey = midKey
    mid.hidden = false
    // 中栏（会话/账号清单）单点兜底：它先于右区渲染，抛错会连带右区一起空白，
    // 看起来就是「聊天对话框消失了」。降级成诊断块，右区照常画。
    mid.innerHTML = guardedHtml(renderMid, '中栏会话清单')
    const list = qs('.db-mid-list', mid)
    if (list && keep > 0) list.scrollTop = keep
    bindMid(mid)
  }

  /** 中栏内容：选中账号 → 会话列表；只选应用 → 本机账号列表。
   *  例外（2026-12-14 闲鱼直达）：该应用识别不到任何本机账号（所有账号行
   *  owner_account 都是空串，采集端没记 B040002）时，账号清单是一条死路——
   *  点账号行 selectAccount 传回空串，state.chatOwner 仍是 ''，与「没选账号」
   *  不可区分，renderMid 永远落回账号清单，会话列表永远出不来（右栏 KPI
   *  显示「9 个会话」但中栏空白）。此时直接进会话清单分支：midConvs 的
   *  过滤条件 (item.owner_account||'')===(state.chatOwner||'') 空串对空串
   *  本就兼容，9 个会话自然列出；后端 _chat_conv_where 对空 owner 不加条件。
   *  混合态（部分账号有 owner）不受影响：noAccounts 要求全部为空才直达。 */
  function renderMid() {
    const index = chatIndexOf(state.taskId)
    if (!index.loaded) {
      return '<div class="db-mid-head"><h3>会话索引</h3></div>'
        + '<div class="db-mid-empty">正在加载会话索引…</div>'
    }
    if (state.chatOwner.length > 0) return midConvListHtml()
    const accounts = index.accounts[state.chatApp] || []
    const noAccounts = accounts.length === 0
      || accounts.every((a) => (a.owner_account || '') === '')
    const hasEmptyOwnerConvs = (index.convs[state.chatApp] || [])
      .some((c) => (c.owner_account || '') === '')
    if (noAccounts && hasEmptyOwnerConvs) return midConvListHtml()
    return midAccountsHtml()
  }

  /** 中栏 · 本机账号列表（应用级）：点头像行选中账号，右侧给应用概览。 */
  function midAccountsHtml() {
    const app = appOf(state.chatApp)
    const accounts = chatIndexOf(state.taskId).accounts[state.chatApp] || []
    const title = app ? app.app_name : state.chatApp
    const rows = accounts.map((acc) => {
      const active = (acc.owner_account || '') === (state.chatOwner || '')
      const name = acc.owner_name || acc.owner_account
      return '<button type="button" class="db-mrow' + (active ? ' active' : '') + '"'
        + ' data-act="cacc" data-task="' + esc(state.taskId) + '"'
        + ' data-app="' + esc(state.chatApp) + '" data-owner="' + esc(acc.owner_account) + '">'
        + '<span class="db-mrow-gl" data-tone="app">' + esc(firstChar(name)) + '</span>'
        + '<span class="db-mrow-main"><b>' + esc(name) + '</b>'
        + '<i class="mono">' + esc(acc.owner_account) + '</i></span>'
        + '<span class="db-mrow-meta">' + fmtNum(acc.msg_count) + ' 条'
        + ' · ' + fmtNum(acc.private_count) + ' 好友 · ' + fmtNum(acc.group_count) + ' 群</span>'
        + '</button>'
    }).join('')
    return '<div class="db-mid-head"><h3>' + esc(title) + ' · 本机账号</h3>'
      + '<span class="db-mid-cnt">' + fmtNum(accounts.length) + '</span></div>'
      + '<div class="db-mid-list">' + (rows
        || '<div class="db-mid-empty">这个应用没有识别到本机账号</div>')
      + '</div>'
  }

  /** 中栏会话行的 kind 归组口径：私信(030400) / 群聊(020600 或 type=group) / 其余私聊。 */
  function midTabOf(conv) {
    if (conv.module_code === '030400') return 'dm'
    if (conv.type === 'group' || conv.module_code === '020600') return 'group'
    return 'private'
  }

  const MID_TABS = [
    { key: '', label: '全部' },
    { key: 'private', label: '私聊' },
    { key: 'group', label: '群聊' },
    { key: 'dm', label: '私信' },
  ]

  /** 当前账号下按中栏标签与搜索词过滤后的会话列表（客户端过滤，不回库）。 */
  function midConvs() {
    const all = (chatIndexOf(state.taskId).convs[state.chatApp] || [])
      .filter((item) => (item.owner_account || '') === (state.chatOwner || ''))
    const q = state.convQuery.toLowerCase()
    return all
      .filter((conv) => state.chatTab.length === 0 || midTabOf(conv) === state.chatTab)
      .filter((conv) => q.length === 0
        || String(conv.label || '').toLowerCase().includes(q)
        || String(conv.peer_account || '').toLowerCase().includes(q))
      .sort((a, b) => (Number(b.msg_count) || 0) - (Number(a.msg_count) || 0))
  }

  /** 中栏会话行（msg_count 倒序，长列表折叠 + 「展开其余」）。 */
  function midConvRowsHtml() {
    const list = midConvs()
    const midKey = 'mid:' + state.chatApp + '|' + (state.chatOwner || '')
    const limit = Number(state.convLimit[midKey]) || 200
    const shown = list.slice(0, limit)
    const rows = shown.map((conv) => {
      const active = conv.peer_account === state.chatPeer && conv.type === state.chatKind
        && (!state.moduleCode || (conv.module_code || '') === state.moduleCode)
      const kind = midTabOf(conv)
      const kindTag = kind === 'group' ? '<u data-k="group">群</u>'
        : kind === 'dm' ? '<u data-k="dm">信</u>' : ''
      const media = [
        Number(conv.img_count) > 0 ? '图' + fmtNum(conv.img_count) : '',
        Number(conv.voice_count) > 0 ? '语' + fmtNum(conv.voice_count) : '',
        Number(conv.video_count) > 0 ? '视' + fmtNum(conv.video_count) : '',
      ].filter(Boolean).join(' ')
      const name = conv.label || conv.peer_account
      return '<button type="button" class="db-mconv' + (active ? ' active' : '') + '"'
        + ' data-act="cconv" data-task="' + esc(state.taskId) + '"'
        + ' data-app="' + esc(state.chatApp) + '" data-owner="' + esc(state.chatOwner) + '"'
        + ' data-kind="' + esc(conv.type) + '" data-module="' + esc(conv.module_code) + '"'
        + ' data-peer="' + esc(conv.peer_account) + '">'
        + '<span class="db-mconv-gl" data-tone="app">' + esc(firstChar(name)) + '</span>'
        + '<span class="db-mconv-main">'
        + '<span class="db-mconv-top">' + kindTag + '<b>' + esc(name) + '</b>'
        + '<i class="mono">' + esc(conv.peer_account) + '</i></span>'
        + '<span class="db-mconv-prev">' + esc(String(conv.last_body || '').slice(0, 60)) + '</span>'
        + '</span>'
        + '<span class="db-mconv-meta"><b>' + fmtNum(conv.msg_count) + '</b>'
        + (media ? '<i>' + esc(media) + '</i>' : '')
        + '<time>' + esc(String(conv.last_time || '').slice(5, 16)) + '</time></span>'
        + '</button>'
    }).join('')
    return rows + (list.length > limit
      ? '<button type="button" class="db-mid-more" data-act="cmore" data-key="' + esc(midKey) + '">'
        + '展开其余 ' + fmtNum(list.length - limit) + ' 个</button>' : '')
  }

  /** 中栏 · 会话列表（账号级）：kind 分组标签 + 搜索框 + 会话行。 */
  function midConvListHtml() {
    const app = appOf(state.chatApp)
    const account = accountOf(state.chatApp, state.chatOwner)
    const all = (chatIndexOf(state.taskId).convs[state.chatApp] || [])
      .filter((item) => (item.owner_account || '') === (state.chatOwner || ''))
    const counts = { '': all.length, private: 0, group: 0, dm: 0 }
    for (const conv of all) counts[midTabOf(conv)] += 1
    const tabs = MID_TABS.map((tab) => (counts[tab.key] > 0 || tab.key === ''
      ? '<button type="button" class="db-mtab' + (state.chatTab === tab.key ? ' on' : '')
        + '" data-act="mtab" data-tab="' + tab.key + '">'
        + tab.label + ' <i>' + fmtNum(counts[tab.key]) + '</i></button>'
      : '')).join('')
    // 空 owner（闲鱼类采集端没记本机账号）时标题兜底，不留白。
    const name = account ? (account.owner_name || account.owner_account)
      : (state.chatOwner || '未归属账号（本机账号未采集）')
    return '<div class="db-mid-head"><h3>' + esc(name) + ' · 会话</h3>'
      + '<span class="db-mid-cnt">' + fmtNum(all.length) + '</span></div>'
      + '<div class="db-mid-tabs">' + tabs + '</div>'
      + '<div class="db-mid-search">' + ICON.search
      + '<input id="dbConvSearch" type="search" placeholder="搜索会话" autocomplete="off"'
      + ' value="' + esc(state.convQuery) + '"></div>'
      + '<div class="db-mid-list" id="dbMidList">' + midConvRowsHtml() + '</div>'
  }

  /** 中栏内交互绑定：搜索框逐字过滤只换列表，不整栏重绘（保住输入焦点）。 */
  function bindMid(mid) {
    const input = qs('#dbConvSearch', mid)
    if (!input) return
    input.addEventListener('input', () => {
      state.convQuery = input.value.trim()
      const listEl = qs('#dbMidList', mid)
      if (listEl) listEl.innerHTML = midConvRowsHtml()
    })
  }

  /**
   * 右区 · 应用概览（聊天上下文的应用级）：账号/会话/消息/媒体总量，
   * 引导从中间栏继续下钻。legacy 模式不使用（右区仍是账号清单表）。
   */
  function appPaneHtml() {
    const index = chatIndexOf(state.taskId)
    const app = appOf(state.chatApp)
    const accounts = index.accounts[state.chatApp] || []
    const convs = index.convs[state.chatApp] || []
    const msgs = convs.reduce((sum, conv) => sum + (Number(conv.msg_count) || 0), 0)
    const media = convs.reduce((acc, conv) => ({
      img: acc.img + (Number(conv.img_count) || 0),
      voice: acc.voice + (Number(conv.voice_count) || 0),
      video: acc.video + (Number(conv.video_count) || 0),
    }), { img: 0, voice: 0, video: 0 })
    const tone = APP_TONE[app ? app.app_name : ''] || 'other'
    const kpis = [
      [fmtNum(accounts.length), '本机账号'],
      [fmtNum(convs.length), '个会话'],
      [fmtNum(msgs), '条消息'],
      [media.img + media.voice + media.video > 0
        ? fmtNum(media.img + media.voice + media.video) : '—', '图片/语音/视频'],
    ].map(([value, label]) => '<div class="db-kpi"><b>' + value + '</b><span>' + label
      + '</span></div>').join('')
    return '<div class="db-chatpane"><div class="db-head"><div class="db-head-row">'
      + '<span class="db-appgl" data-tone="' + esc(tone) + '">' + esc(firstChar(app ? app.app_name : state.chatApp)) + '</span>'
      + '<h2 class="db-title">' + esc(app ? app.app_name : state.chatApp) + '</h2>'
      + '<span class="db-tag">' + fmtNum(msgs) + ' 条消息</span>'
      + '</div><div class="db-sub">从左侧账号列表选择本机账号，继续下钻到会话</div></div>'
      + '<div class="db-kpis">' + kpis + '</div></div>'
  }

  /**
   * 右区 · 账号概览（聊天上下文的账号级）：kind/媒体总量 + 会话去向提示。
   * 会话清单已在中栏，这里不再重复列表。
   */
  function accountPaneHtml() {
    const index = chatIndexOf(state.taskId)
    const app = appOf(state.chatApp)
    const account = accountOf(state.chatApp, state.chatOwner)
    const convs = (index.convs[state.chatApp] || [])
      .filter((item) => (item.owner_account || '') === (state.chatOwner || ''))
    const msgs = convs.reduce((sum, conv) => sum + (Number(conv.msg_count) || 0), 0)
    const tone = APP_TONE[app ? app.app_name : ''] || 'other'
    // 空 owner（闲鱼类）时标题兜底「未归属账号」，与中栏口径一致。
    const name = account ? (account.owner_name || account.owner_account)
      : (state.chatOwner || '未归属账号（本机账号未采集）')
    const kpis = [
      [fmtNum(convs.length), '个会话'],
      [fmtNum(msgs), '条消息'],
      [fmtNum(account ? account.private_count : 0), '好友'],
      [fmtNum(account ? account.group_count : 0), '群'],
    ].map(([value, label]) => '<div class="db-kpi"><b>' + value + '</b><span>' + label
      + '</span></div>').join('')
    return '<div class="db-chatpane"><div class="db-head"><div class="db-head-row">'
      + '<span class="db-appgl" data-tone="' + esc(tone) + '">' + esc(firstChar(name)) + '</span>'
      + '<h2 class="db-title">' + esc(name) + '</h2>'
      + '<span class="db-tag mono">' + esc(state.chatOwner) + '</span>'
      + (app ? '<span class="db-tag">' + esc(app.app_name) + '</span>' : '')
      + '</div><div class="db-sub">从中间列表选择会话，打开聊天窗口</div></div>'
      + '<div class="db-kpis">' + kpis + '</div></div>'
  }

  /**
   * 渲染右侧。`mode` 为 `rows` 时只换表格与页码——模块内检索每敲一个字都会取数，
   * 整块重绘会把搜索框一起换掉，光标就丢了。
   * @param mode - `all` 整块重绘；`rows` 仅表格、页码与副标题。
   */
  /**
   * 渲染兜底（2026-12-09）：把「一段 HTML 的生成」和「一次 DOM 写入」分开，
   * 生成失败就地换成一块可诊断的占位，而不是让异常冒到调用方。
   *
   * 为什么必须有这层：本页是 vanilla innerHTML 渲染，没有任何 React 式错误
   * 边界。`renderMain` 一旦抛错，`syncLayout()` 已经把 .db-body 切成三栏、
   * 中栏也重建过了，右区却停在半截——用户看到的就是「聊天窗口忽然没了」，
   * 既没有报错也没有重试按钮，只能整页刷新（而刷新会把当前会话也丢掉）。
   *
   * @param build - 返回 HTML 字符串的构造函数。
   * @param label - 出错文案里的区域名（「消息区」「中栏会话清单」…）。
   * @returns HTML；失败时是可读的诊断块 + 重试按钮。
   */
  function guardedHtml(build, label) {
    try {
      return build()
    } catch (error) {
      console.error('[browse] ' + label + ' 渲染失败，已就地降级：', error)
      const reason = error instanceof Error ? error.message : String(error)
      return '<div class="db-msgs-tip db-err">'
        + '<div>' + esc(label) + '渲染失败（数据异常，不是没数据）：' + esc(reason) + '</div>'
        + '<button class="db-retry" type="button" data-act="reload">重试</button></div>'
    }
  }

  function renderMain(mode) {
    const host = qs('#dbMain')
    if (!host) return
    try {
      paintMain(mode)
    } catch (error) {
      // 兜到最外层：paintMain 抛错时右区可能已经是半成品，这里整块替换成
      // 诊断块——「看得见为什么坏」远好过「一块空白」。
      console.error('[browse] 主区渲染失败：', error)
      const reason = error instanceof Error ? error.message : String(error)
      host.innerHTML = '<div class="db-msgs-tip db-err">'
        + '<div>主区渲染失败（数据异常，不是数据丢失）：' + esc(reason) + '</div>'
        + '<button class="db-retry" type="button" data-act="reload">重试</button></div>'
    }
  }

  function paintMain(mode) {
    const host = qs('#dbMain')
    if (!host) return
    const module = currentModule()
    const task = currentTask()

    if (!task) {
      syncLayout()
      host.innerHTML = '<div class="db-empty">左侧选择一份检材的模块开始浏览</div>'
      return
    }

    // 聊天三维导航优先：选了会话画聊天窗口（三栏：树 | 会话列表 | 聊天窗），
    // 只选了账号/应用时右区给概览，会话/账号清单在中栏（P1 聊天三栏）。
    if (state.chatApp.length > 0) {
      syncLayout()
      if (state.chatPeer.length > 0) {
        // 单会话渲染整块保护：标题/媒体条/摘要浮层/消息区任一环抛错，都只
        // 降级成一块诊断 + 重试，不会把已经画好的三栏留在半截。
        host.innerHTML = guardedHtml(renderChat, '聊天窗口')
        return
      }
      host.innerHTML = state.chatOwner.length > 0
        ? guardedHtml(accountPaneHtml, '账号概览')
        : guardedHtml(appPaneHtml, '应用概览')
      return
    }
    syncLayout()

    // 「总览」或还没选模块：先给一张模块清单，记录数、会话数、占比一眼看完，
    // 点行即进对应模块的记录表。
    if (state.view === 'overview' || !module) {
      host.innerHTML = '<div class="db-head"><div class="db-head-row">'
        + '<h2 class="db-title">' + (module ? '模块总览' : '数据总览') + '</h2>'
        + '<span class="db-tag">' + esc(compact(task.archive_name || task.task_id)) + '</span>'
        + '<div class="db-tools">' + (module ? segHtml() : '') + '</div>'
        + '</div></div>'
        + '<div class="db-over">' + overviewTableHtml(task) + '</div>'
      return
    }

    if (mode === 'rows' && qs('.db-tablewrap', host)) {
      qs('.db-tablewrap', host).innerHTML = tableHtml()
      const sub = qs('.db-sub', host)
      if (sub) sub.innerHTML = subLine()
      const pager = qs('.db-pager', host)
      if (pager) pager.outerHTML = pagerHtml()
      // 头部里的「设置列」面板依赖 state.columns，而它要等这一页回来才有值；
      // 首帧全量渲染时列还是空的，所以取到数之后必须把面板补画一次。
      const colwrap = qs('.db-colwrap', host)
      if (colwrap) colwrap.innerHTML = colWrapHtml()
      return
    }

    const conversationCount = Number(module.conversation_count) || 0
    const pills = [
      '<span class="db-tag mono" title="' + esc(task.archive_name || task.task_id) + '">'
        + esc(compact(task.archive_name || task.task_id)) + '</span>',
      // 筛选生效时总量标签冠以「全部」：表里只有子集，得说清这个数是模块全量。
      conversationCount > 0
        ? '<span class="db-tag">' + (state.orphan ? '全部 ' : '') + fmtNum(conversationCount) + ' 会话 · ' + fmtNum(module.record_count) + ' 条消息</span>'
        : '<span class="db-tag">' + fmtNum(module.record_count) + ' 条记录</span>',
    ]
    // 「只看未归属」筛选生效时插在数量标签旁：提醒现在表里的行数不等于模块总数。
    if (state.orphan) pills.splice(1, 0, orphanPillHtml())

    host.innerHTML =
      '<div class="db-head">'
      + '<div class="db-head-row">'
      + '<h2 class="db-title">' + esc(modLabel(module)) + '</h2>'
      + pills.join('')
      + '<div class="db-tools">'
      + segHtml()
      + '<div class="db-modsearch">' + ICON.search
      + '<input id="dbModSearch" type="search" placeholder="在本模块内搜索" autocomplete="off" value="' + esc(state.query) + '">'
      + '</div>'
      + '<div class="db-colwrap">' + colWrapHtml() + '</div>'
      + '<button class="ck-btn" type="button" data-act="export">' + ICON.download + '导出</button>'
      + '</div>'
      + '</div>'
      + '<div class="db-sub">' + subLine() + '</div>'
      + '</div>'
      + overviewHtml()
      + '<div class="db-tablewrap">' + tableHtml() + '</div>'
      + pagerHtml()

    const input = qs('#dbModSearch')
    if (input) {
      input.addEventListener('input', debounce(() => {
        state.query = input.value.trim()
        state.offset = 0
        void loadPage()
      }, 340))
    }
    const jump = qs('#dbJump')
    if (jump) jump.addEventListener('keydown', jumpKey)
  }

  /** 跳页输入框回车：夹到有效页码后取数。 */
  function jumpKey(event) {
    if (event.key !== 'Enter') return
    const page = Number(event.target.value)
    const pages = Math.max(1, Math.ceil(state.total / PAGE_SIZE))
    if (!Number.isFinite(page) || page < 1) return
    state.offset = (Math.min(page, pages) - 1) * PAGE_SIZE
    void loadPage()
  }

  /** 模块头下面的一行统计：范围、页码、总数。 */
  function subLine() {
    const from = state.total === 0 ? 0 : state.offset + 1
    const to = Math.min(state.offset + PAGE_SIZE, state.total)
    if (state.query.length > 0) {
      return '检索 <span class="q">“' + esc(state.query) + '”</span> · 第 ' + fmtNum(from) + '–' + fmtNum(to)
        + ' 条 / 共 <b>' + fmtNum(state.total) + '</b> 条 · 仅展示已解析入库的记录'
    }
    return '按时间正序 · 第 ' + fmtNum(from) + '–' + fmtNum(to) + ' 条 / 共 <b>' + fmtNum(state.total)
      + '</b> 条 · 仅展示已解析入库的记录'
  }

  /** 工具栏里的「设置列」按钮 + 面板（首帧列还没回来时也要先占位）。 */
  function colWrapHtml() {
    return '<button class="ck-btn db-coltab" type="button" data-act="cols">设置列</button>'
      + colsPanelHtml()
  }

  function colsPanelHtml() {
    if (isChat()) {
      const items = CHAT_COLUMNS.filter((column) => column.optional)
        .map((column) => '<label><input type="checkbox" data-col="' + column.id + '"'
          + (state.hidden[column.id] ? '' : ' checked') + '>' + esc(column.label) + '</label>')
        .join('')
      return '<div class="db-cols" id="dbCols">' + items + '</div>'
    }
    // 原始记录表：42 列里只露 7 列是默认视图的取舍，但每列都要能打开，
    // 否则「详细描述 / 昵称 / 红包标题」这类关键字段永远没入口。
    if (state.columns.length === 0) return ''
    const items = state.columns.map((column) => {
      const fill = Math.round((Number(column.fill) || 0) * 100)
      return '<label' + (fill === 0 ? ' class="is-empty"' : '')
        + ' title="' + esc(column.id) + ' · 非空 ' + fill + '%">'
        + '<input type="checkbox" data-col="' + esc(column.id) + '"'
        + (state.hidden[column.id] ? '' : ' checked') + '>'
        + '<span class="db-colname">' + esc(column.label) + '</span>'
        + (fill === 0 ? '<span class="db-coltag">空</span>' : '')
        + '</label>'
    }).join('')
    return '<div class="db-cols db-cols-wide" id="dbCols">'
      + '<div class="db-cols-head">全部字段 <span>' + state.columns.length + '</span></div>'
      + items + '</div>'
  }

  function tableHtml() {
    if (state.loading && state.rows.length === 0) {
      return '<div class="db-loading">正在读取记录…</div>'
    }
    // P4 分型占位：加载失败（记录表）——原因 + 重试按钮，与「空模块」明确区分。
    if (state.rows.length === 0 && state.loadErr.length > 0) {
      return '<div class="db-empty db-err">'
        + '<div>加载失败：' + esc(state.loadErr) + '</div>'
        + '<button class="db-retry" type="button" data-act="reload">重试</button></div>'
    }
    if (state.rows.length === 0) {
      return '<div class="db-empty">' + (state.query.length > 0 ? '没有命中这条检索条件的记录' : '这个模块还没有入库记录')
        + '</div>'
    }
    const columns = visibleColumns()
    const head = '<tr><th style="width:48px">序号</th>'
      + columns.map((column) => '<th'
        + (column.kind === 'dir' ? ' class="db-right"' : '')
        + (column.width === 'auto' ? '' : ' style="width:' + column.width + 'px"') + '>'
        + esc(column.label) + '</th>').join('')
      + '</tr>'

    const body = state.rows.map((record, index) => {
      const cells = columns.map((column) => '<td'
        + (column.kind === 'content' ? ' class="db-content"'
          : column.kind === 'time' ? ' class="db-time"'
            : column.kind === 'peer' ? ' class="db-peer"'
              : column.kind === 'dir' ? ' class="db-right"' : '') + '>'
        + cellHtml(column, record) + '</td>').join('')
      return '<tr data-record="' + esc(record.record_id) + '">'
        + '<td class="db-idx">' + (state.offset + index + 1) + '</td>' + cells + '</tr>'
    }).join('')

    return '<table class="db-table"><thead>' + head + '</thead><tbody>' + body + '</tbody></table>'
  }

  function cellHtml(column, record) {
    const fields = record.fields || {}
    if (column.kind === 'time') {
      // 聊天视图的时间列 id 是 'time'，值在 CHAT_FIELD.time 里；
      // 原始记录表的时间列 id 就是字段 key，直接取（否则主时间列整列空白）。
      const direct = fields[column.id]
      if (direct !== undefined && direct !== null && direct !== '') return esc(String(direct))
      return esc(pick(fields, CHAT_FIELD.time))
    }
    if (column.kind === 'peer') {
      const nick = pick(fields, ['B060005'])
      const account = pick(fields, ['B060002', 'B040017'])
      const text = nick.length > 0 ? nick : account
      return '<span title="' + esc(account) + '">' + esc(text) + '</span>'
    }
    if (column.kind === 'type') {
      const content = pick(fields, CHAT_FIELD.content)
      const kind = kindOf(content, pick(fields, CHAT_FIELD.type))
      return '<span class="db-chip ' + chipOf(kind) + '">' + esc(kind) + '</span>'
    }
    if (column.kind === 'content') {
      const text = pick(fields, CHAT_FIELD.content)
      // 单元格单行截断，全文放 title：扫读时不被长消息撑乱列宽，要看细节悬停即可。
      return '<span title="' + esc(text.slice(0, 600)) + '">' + esc(text) + '</span>'
    }
    if (column.kind === 'dir') {
      const dir = labelOf(pick(fields, CHAT_FIELD.dir))
      if (dir.length === 0) return ''
      return '<div class="db-dir ' + (dir === '发送' ? 'send' : 'recv') + '">' + esc(dir) + '</div>'
    }
    const raw = fields[column.id] === undefined || fields[column.id] === null
      ? '' : String(fields[column.id])
    // GAB 把缺值导成「未填写」：整屏这三个字比留白更干扰扫读，压成灰色破折号。
    if (raw === '未填写') return '<span class="db-blank">—</span>'
    return esc(raw)
  }

  function pagerHtml() {
    const pages = Math.max(1, Math.ceil(state.total / PAGE_SIZE))
    const current = Math.floor(state.offset / PAGE_SIZE)
    if (pages <= 1 && state.total <= PAGE_SIZE) {
      return '<div class="db-pager">共 ' + fmtNum(state.total) + ' 条</div>'
    }
    const buttons = []
    const push = (page, label, extra) => {
      buttons.push('<button class="db-pg' + (extra || '') + '" type="button" data-act="page" data-page="' + page + '"'
        + (page === current ? ' aria-current="page"' : '') + '>' + label + '</button>')
    }

    buttons.push('<button class="db-pg" type="button" data-act="page" data-page="' + (current - 1) + '"'
      + (current === 0 ? ' disabled' : '') + ' aria-label="上一页">' + svg('<path d="m14 6-6 6 6 6"/>', 14) + '</button>')

    const windowPages = new Set([0, pages - 1])
    for (let i = current - 2; i <= current + 2; i += 1) {
      if (i >= 0 && i < pages) windowPages.add(i)
    }
    const ordered = Array.from(windowPages).sort((a, b) => a - b)
    let previous = -1
    for (const page of ordered) {
      if (previous >= 0 && page - previous > 1) buttons.push('<span class="db-gap">...</span>')
      push(page, String(page + 1), page === current ? ' active' : '')
      previous = page
    }

    buttons.push('<button class="db-pg" type="button" data-act="page" data-page="' + (current + 1) + '"'
      + (current >= pages - 1 ? ' disabled' : '') + ' aria-label="下一页">' + svg('<path d="m10 6 6 6-6 6"/>', 14) + '</button>')

    return '<div class="db-pager">' + buttons.join('')
      + '<span class="db-jump">跳至<input id="dbJump" type="text" inputmode="numeric" value="' + (current + 1)
      + '" aria-label="跳至页码">页</span></div>'
  }

  /* ── 交互：列设置 / 导出 / 抽屉 ───────────────────────────────────────── */

  function toggleCols() {
    const panel = qs('#dbCols')
    if (panel) panel.classList.toggle('show')
    // 勾选逻辑走 bindShell 里的全局 change 委托 —— 面板重绘会换掉旧节点，
    // 在这里绑 onchange 只有第一次有效。
  }

  function exportCsv() {
    const columns = visibleColumns()
    const header = ['序号'].concat(columns.map((column) => column.label))
    const lines = [header.join(',')]
    state.rows.forEach((record, index) => {
      const cells = [String(state.offset + index + 1)].concat(columns.map((column) => {
        const html = cellHtml(column, record)
        return html.replace(/<[^>]*>/g, '').trim()
      }))
      lines.push(cells.map((cell) => '"' + String(cell).replace(/"/g, '""') + '"').join(','))
    })
    const blob = new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    const module = currentModule()
    link.href = url
    link.download = (module ? modLabel(module) : 'records') + '-第' + (Math.floor(state.offset / PAGE_SIZE) + 1) + '页.csv'
    document.body.appendChild(link)
    link.click()
    link.remove()
    URL.revokeObjectURL(url)
    toast('已导出当前页 ' + state.rows.length + ' 条记录')
  }

  async function openRecord(recordId) {
    // 抽屉开着时表格要能指出「看的是哪一行」，否则读几行就找不到位置了。
    document.querySelectorAll('.db-table tbody tr').forEach((row) => {
      row.classList.toggle('is-sel', row.getAttribute('data-record') === recordId)
    })
    const drawer = qs('#dbDrawer')
    drawer.classList.add('show')
    drawer.innerHTML = '<div class="db-drawer-mask" data-act="detail-close"></div>'
      + '<div class="db-drawer-panel"><div class="db-drawer-head"><h2>正在读取记录…</h2>'
      + '<button class="db-x" type="button" data-act="detail-close">' + ICON.close + '</button></div>'
      + '<div class="db-drawer-body"><div class="db-loading">读取中…</div></div></div>'
    let detail
    try {
      detail = await api('locate', { task: state.taskId, record: recordId })
    } catch (error) {
      drawer.innerHTML = '<div class="db-drawer-mask" data-act="detail-close"></div>'
        + '<div class="db-drawer-panel"><div class="db-drawer-head"><h2>记录读取失败</h2>'
        + '<button class="db-x" type="button" data-act="detail-close">' + ICON.close + '</button></div>'
        + '<div class="db-drawer-body"><div class="db-empty">'
        + esc(error instanceof Error ? error.message : String(error)) + '</div></div></div>'
      return
    }
    const record = detail.record || {}
    const columns = detail.columns || []
    const fields = record.fields || {}
    const rows = columns
      .filter((column) => String(fields[column.key] || '').trim().length > 0)
      .map((column) => '<dt>' + esc(column.label || column.key) + '</dt><dd class="mono">'
        + esc(String(fields[column.key])) + '</dd>')
      .join('')
    const module = currentModule()
    drawer.innerHTML = '<div class="db-drawer-mask" data-act="detail-close"></div>'
      + '<div class="db-drawer-panel">'
      + '<div class="db-drawer-head"><h2>' + esc(module ? modLabel(module) : '记录') + '</h2>'
      + '<span class="db-tag mono">' + esc(shortId(record.record_id)) + '</span>'
      + '<button class="db-x" type="button" data-act="detail-close">' + ICON.close + '</button></div>'
      + '<div class="db-drawer-body"><dl class="db-fields">' + (rows || '<dt>字段</dt><dd>无</dd>') + '</dl></div>'
      + '<div class="db-drawer-foot">'
      + '<button class="ck-btn" type="button" data-act="copy-id">' + ICON.copy + '复制记录 ID</button>'
      + '<button class="ck-btn" type="button" data-act="copy-json">' + ICON.copy + '复制字段 JSON</button>'
      + '</div></div>'

    const copy = (text) => {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(() => toast('已复制'), () => toast('复制失败'))
        return
      }
      toast('当前环境不支持复制')
    }
    const byId = (act) => qs('[data-act="' + act + '"]', drawer)
    byId('copy-id').onclick = () => copy(String(record.record_id || ''))
    byId('copy-json').onclick = () => copy(JSON.stringify(fields, null, 2))
  }

  function shortId(value) {
    const text = String(value || '')
    const cut = text.indexOf('#')
    return cut >= 0 ? text.slice(cut + 1) : text.slice(-8)
  }

  function closeDrawer() {
    const drawer = qs('#dbDrawer')
    drawer.classList.remove('show')
    drawer.innerHTML = ''
  }

  /* ── 全局检索 ─────────────────────────────────────────────────────────── */

  async function runGlobalSearch(query) {
    if (query.length === 0) {
      hideHits()
      return
    }
    // P1 竞态守卫：input 逐键触发时旧响应可能晚于新响应到达，seq 不匹配
    // 的一律丢弃（模式与 loadPage 的 state.seq 一致）。
    const seq = ++state.searchSeq
    let payload
    try {
      payload = await api('search', { task: state.taskId, q: query, limit: 20 })
    } catch {
      payload = null
    }
    if (seq !== state.searchSeq) return
    if (payload === null) {
      toast('检索失败，请稍后重试')
      return
    }
    state.hits = payload.hits || []
    const host = qs('#dbHits')
    if (state.hits.length === 0) {
      host.innerHTML = '<div class="db-hit-empty">没有命中「' + esc(query) + '」的记录</div>'
    } else {
      const labelOfModule = (code) => {
        const list = state.modules[state.taskId] || []
        const found = list.find((item) => item.module_code === code)
        return found ? found.label : code
      }
      host.innerHTML = '<div class="db-pick-sec">命中 ' + fmtNum(payload.total) + ' 条</div>'
        + state.hits.map((hit, index) => '<button class="db-hit" type="button" data-act="hit" data-hit="' + index + '">'
          + '<div class="db-hit-top"><span class="db-hit-mod">' + esc(labelOfModule(hit.ref.module_code))
          + '</span><span class="num">' + esc(hit.field || '') + '</span></div>'
          + '<div class="db-hit-snip">' + esc(hit.snippet || hit.ref.excerpt || '') + '</div>'
          + '</button>').join('')
    }
    host.classList.add('show')
  }

  function hideHits() {
    const host = qs('#dbHits')
    if (host) host.classList.remove('show')
  }

  async function jumpToHit(index) {
    const hit = state.hits[index]
    if (!hit) return
    hideHits()
    // 命中是聊天消息时直接开聊天窗口并高亮，比落在记录表里再点开更好读。
    const ref = hit.ref || {}
    const opened = await openAtRecord(ref.record_id, state.taskId)
    if (!opened && ref.module_code) await selectModule(state.taskId, ref.module_code, 0)
  }

  /* ── 启动 ─────────────────────────────────────────────────────────────── */

  /**
   * 全局故障钩子（2026-12-09）：未捕获异常 / 未处理的 Promise 拒绝必须留痕。
   *
   * 本页大量交互是 `void asyncFn()` 触发的事件委托——异步步骤抛错不会冒到
   * onClick，只会变成一条 unhandledrejection：控制台之外没有任何痕迹，界面
   * 也不再更新，看起来就是「点了没反应」「聊天窗口忽然没了」。这里至少把
   * 原因摆到界面上（限流到 6 秒一次，避免一次连锁失败刷屏）。
   */
  function installFaultHooks() {
    if (installFaultHooks.done) return
    installFaultHooks.done = true
    let lastAt = 0
    const report = (tag, detail) => {
      const now = Date.now()
      if (now - lastAt < 6000) return
      lastAt = now
      const why = String(detail && detail.message || detail || '未知错误')
      toast('界面出错（' + tag + '）：' + why.slice(0, 120) + ' — 已跳过这一步，可重试')
    }
    window.addEventListener('error', (event) => {
      report('脚本异常', event.error || event.message)
    })
    window.addEventListener('unhandledrejection', (event) => {
      report('异步操作', event.reason)
    })
  }

  /**
   * 首绘失败兜底：bootDataInner 抛错时页面骨架可能只画了一半，宿主 iframe
   * 里就是一块白/半空白，刷新前一直如此。这里把原因画出来并给重试入口——
   * 「能点重试」比「消失」强得多。
   * @param error - 首绘抛出的异常。
   */
  function renderBootFailure(error) {
    console.error('[browse] 数据页首绘失败：', error)
    const why = error instanceof Error ? error.message : String(error)
    const host = document.getElementById('app')
    if (!host) return
    host.innerHTML = '<div class="db-app"><div class="db-empty" style="padding:40px;line-height:1.9">'
      + '<b>数据页加载失败：</b>' + esc(why)
      + '<br>这通常是一次查询失败（库忙锁 / 会话过期 / 数据异常），不是数据丢失。'
      + '<br><button class="ck-btn" type="button" onclick="location.reload()">刷新重试</button>'
      + '</div></div>'
  }

  async function bootData() {
    installFaultHooks()
    // 数据首绘完成（任何 return 路径，含空态/记录跳转/模块还原）：宿主撤
    // 骨架的唯一信号（§4.3 bcp:ready）。try/finally 保证提前 return 也发。
    try {
      await bootDataInner()
    } catch (error) {
      renderBootFailure(error)
    } finally {
      if (window.BcpRouter) window.BcpRouter.notifyReady()
    }
  }

  async function bootDataInner() {
    if (typeof markView === 'function') markView('data')
    // boot 即发：宿主把侧栏高亮同步到本页实际内容（§4.4 bcp:navigated）。
    if (window.BcpRouter) window.BcpRouter.notifyNavigated({ view: 'data', caseId: state.caseId })
    renderShell()
    bindShell()
    await loadCase()
    if (state.tasks.length === 0) {
      renderTree()
      renderMain()
      return
    }
    const pending = takePendingRecord()
    const snap = loadSnapshot()
    const hasTask = (id) => Boolean(id) && state.tasks.some((task) => task.task_id === id)
    // 检材优先级：交接记录所属检材 > URL > 上次浏览的 > 第一份。
    if (hasTask(pending.taskId)) state.taskId = pending.taskId
    else if (!hasTask(state.taskId)) {
      state.taskId = hasTask(snap && snap.taskId) ? snap.taskId : (state.tasks[0] ? state.tasks[0].task_id : '')
    }
    // 显式交接（URL 上带 module / app / peer / record）优先于快照，其余情况先落回上次的位置。
    const explicit = Boolean(pending.recordId) || Boolean(params.get('module'))
      || Boolean(params.get('app')) || Boolean(params.get('peer'))
    if (!explicit && snap && snap.taskId === state.taskId) applySnapshot(snap)
    // 恢复视图的不变量：树上「看得见的展开行」是中栏/右区存在的前提。
    // 该归一化必须覆盖所有 boot 路径——快照未命中（首次进入/换会话）或 URL
    // 显式深链（explicit）都会跳过快照恢复，folded 表保持 undefined，
    // 渲染端按「未显式展开=折叠」处理，而下方 chatIndex 分支又会无条件
    // 重建视图，造成「树收起而中栏/右区复活」的错位。凡落地检材一律展开，
    // 视图与树天然一致；会话内的手动收起仍走 toggleTask（清视图）。
    state.folded[state.taskId] = false
    await loadTree()
    // 深链落到前 8 份之后的检材时模块列表还没预取，补一次——否则右区/子树是空的。
    await ensureModules(state.taskId)
    // 聊天三维索引：应用 / 账号 / 会话一次拉全，树和右区都靠它。
    await ensureChatIndex(state.taskId)

    // 线索/引用证据回跳：聊天消息落到会话并高亮，其他模块落回记录表 + 抽屉。
    const jumpId = pending.recordId || params.get('record') || ''
    if (jumpId.length > 0) {
      const opened = await openAtRecord(jumpId, pending.taskId || state.taskId)
      if (opened) {
        document.title = '鉴微 · 数据浏览'
        return
      }
    }

    const index = chatIndexOf(state.taskId)
    if (index.apps.length > 0) {
      // P1 深链补全：URL 只带 peer/owner/kind 没带 app 时，从聊天索引反查所属
      // 应用与账号（设计稿 §5.3 深链不要求带 app；线索跳转同样依赖这条）。
      if (state.chatPeer && !state.chatApp) {
        for (const app of index.apps) {
          const hit = (index.convs[app.app_code] || []).find((item) => item.peer_account === state.chatPeer
            && (!state.chatOwner || (item.owner_account || '') === state.chatOwner)
            && (!state.chatKind || item.type === state.chatKind)
            && (!state.moduleCode || (item.module_code || '') === state.moduleCode))
          if (hit) {
            state.chatApp = app.app_code
            state.chatOwner = hit.owner_account || ''
            state.chatKind = hit.type || state.chatKind
            if (!state.moduleCode) state.moduleCode = hit.module_code || ''
            break
          }
        }
      }
      // 记录表视图：带 module、没有会话、也没指定应用——含快照还原的「上次看的是某个模块」。
      const wantRecord = Boolean(state.moduleCode) && state.chatPeer === ''
      // 应用在快照里可能已被删掉（换了检材），退回消息量最大的那个。
      const known = index.apps.some((app) => app.app_code === state.chatApp)
      if (!known && !wantRecord) {
        state.chatApp = index.apps[0].app_code
        state.chatOwner = ''
        state.chatPeer = ''
        state.chatKind = ''
      }
      state.open['app:' + state.chatApp] = true
      if (state.chatOwner) state.open['acc:' + state.chatApp + '|' + state.chatOwner] = true
      if (state.chatPeer) {
        renderTree()
        // 切模块前的页码：同一会话才还原，换会话就从头看。
        const keep = snap && !explicit && snap.chatPeer === state.chatPeer
          && snap.chatApp === state.chatApp && (snap.chatOwner || '') === (state.chatOwner || '')
          ? Math.floor((Number(snap.chatOffset) || 0) / chatPageEffective()) + 1
          : 1
        await selectChat(state.taskId, state.chatApp, state.chatOwner, state.chatKind,
          state.moduleCode, state.chatPeer, '', keep)
      } else if (wantRecord) {
        state.chatApp = ''
        renderTree()
        const page = snap && !explicit && snap.moduleCode === state.moduleCode
          ? Math.floor((Number(snap.offset) || 0) / PAGE_SIZE)
          : 0
        await selectModule(state.taskId, state.moduleCode, page)
        document.title = '鉴微 · 数据浏览'
        return
      } else {
        state.view = 'records'
        renderTree()
        renderMain()
        syncUrl()
      }
      document.title = '鉴微 · 数据浏览'
      return
    }
    const list = state.modules[state.taskId] || []
    const wanted = state.moduleCode.length > 0 && list.some((item) => item.module_code === state.moduleCode)
      ? state.moduleCode
      : defaultModule(state.taskId)
    renderTree()
    if (wanted.length === 0) {
      renderMain()
      return
    }
    // 记录表的分页也按快照还原：否则切一次模块就跳回第 1 页。
    const page = snap && !explicit && snap.moduleCode === wanted
      ? Math.floor((Number(snap.offset) || 0) / PAGE_SIZE)
      : 0
    await selectModule(state.taskId, wanted, page)
    document.title = '鉴微 · 数据浏览'
  }

  if (window.BcpRouter ? window.BcpRouter.parseRoute()?.view === 'data' : params.get('view') === 'data') {
    const run = typeof guard === 'function' ? guard(bootData) : bootData
    void run()
  }
})()
