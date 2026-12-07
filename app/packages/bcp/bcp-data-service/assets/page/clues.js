/*
 * 线索库（`?view=clues&case=<id>`）— 对齐「线索库效果图」：左侧筛选面、
 * 右侧线索卡列表、就地展开的证据详情。
 *
 * 数据来自 `/bcp/api/clues?task=<id>`：每条线索是一条已经绑定原文记录的研判
 * 结论（type=结论标题、evidence=命中原文、direction=挖掘方向、evidence_grade=
 * 可信度、status=人工复核态）。一个案件可以有多份检材，页面会把本案所有检材的
 * 线索合并成一个池子，并按「来源检材」提供筛选。
 *
 * 翻页交给浏览器：一案线索量级在千条以内，一次取全（每份检材 500 条上限）
 * 比做后端分页更利于本地筛选与计数。
 *
 * 依赖 app.js 的 api / esc / toast / guard，以及 cases.js 发布的 window.CK。
 */

'use strict'

;(function () {
  const params = new URLSearchParams(location.search)
  // 阶段二路径化：/bcp/cases/<id>/clues（或无案变体 /bcp/clues）由路径判定；
  // ?view=clues 仅作缓存旧页安全网（§2.1，router.js 与服务端正则同构）。
  const route = window.BcpRouter ? window.BcpRouter.parseRoute() : undefined
  if (route === undefined || route.view !== 'clues') return

  const CK = window.CK || {}
  const fmtCount = CK.fmtCount || ((value) => Number(value || 0).toLocaleString('zh-CN'))
  const fmtTime = CK.fmtTime || ((value) => String(value || ''))

  /** 可信度从高到低，也是默认排序与筛选面的顺序。 */
  const GRADE_ORDER = ['高可信', '较高可信', '间接可信', '低可信·无直接佐证']
  const STATUS_LABEL = { draft: '待核实', confirmed: '已确认', rejected: '已排除' }
  const STATUS_ORDER = ['draft', 'confirmed', 'rejected']
  /** 每份检材一次取多少条线索。 */
  const PER_TASK_LIMIT = 500
  /** 「挖掘方向」默认展开几个：超出的折叠成一行入口，避免筛选栏高到无法浏览。 */
  const DIRECTION_TOP = 12
  /**
   * 挖掘方向归并到固定类目。direction 没有受控词表，模型每次自由生成：实测一个
   * 检材出过 238 个方向名、89% 只挂 1 条，其中仅「涉黄」就有 60+ 种写法
   * （涉黄涉低俗信息排查 / 涉黄涉低俗 / 涉黄涉低俗信息传播 / 涉黄低俗言论…）。
   * 直接拿它当筛选维度等于没有筛选。这里按关键词归到一级类目，顺序即优先级：
   * 更具体的类目在前，复合方向（涉黄涉赌）落到第一个命中它的类目。
   * 只影响筛选维度，列表里每条线索仍显示模型给的原始方向。
   */
  const DIRECTION_FAMILY = [
    // 数据质量/复核类排最前：它们本来就不是犯罪方向，混进别的类目会污染筛选。
    ['数据质量/复核', /规则误报|漏网|未覆盖区|重复计数|数据质量|负面验证/],
    ['涉未成年人', /未成年|学生|校园|幼女|幼童|辍学|厌学/],
    ['涉毒', /涉毒|毒品|吸毒|贩毒|制毒|冰毒/],
    ['涉枪爆', /涉枪|涉爆|枪支|爆炸物|仿真枪|管制刀具/],
    ['涉人身安全', /人身安全|暴力|威胁|敲诈|性侵|心理压力|情绪|自伤|轻生|厌世/],
    ['涉黄', /涉黄|色情|招嫖|嫖|低俗|擦边|淫秽|裸聊|性交易|陪侍|足模|网盘资源/],
    ['涉赌', /涉赌|赌博|博彩|私彩|对赌|上分|下分|代练|赌/],
    ['涉诈', /涉诈|诈骗|刷单|返利|贷款|客服|引流|骗|话术/],
    ['涉资金异常', /资金|洗钱|跑分|转账|收款|支付|虚拟币|USDT|红包|过账|冻结|涉财/],
    ['涉黑灰产', /黑灰产|验证码|接码|代实名|租号|卖号|解封|盗号|账号买卖|灰色交易/],
    ['涉设备与账号', /设备|已安装应用|翻墙|境外通联|多开|多账号|软件|应用|通讯工具|社交平台|聊天工具/],
    ['涉轨迹', /轨迹|位置|活动范围|落脚|时空/],
    ['涉通联关系', /通联|关系人|社交关系|群组|联系人|身份落地|圈层|聚集/],
    ['涉稳涉政', /涉政|涉稳|极端|谣言|言论|舆情|自杀/],
  ]
  /** 来源标记不是方向，原样保留才能按来源筛。 */
  const DIRECTION_SOURCE_MARKS = ['Agent 研判', 'AI 分析', '模型研判']

  /**
   * 质量分区（闸门4）。服务端写入时会给「不是案事件线索、但有留痕价值」的条目
   * 打 quality_flags：已排除的方向、数据质量说明、串并过程、检材登记信息。
   * 实测一个检材 351 条里 230 条属于这类，全平铺等于把真线索埋掉。
   * 这里不删不藏，只按分区折叠：默认视图是「真线索」，需要时一键看全部。
   * 数组顺序即优先级——一条同时带多个标记时归到最靠前的分区（已排除最该先分流）。
   */
  const QUALITY_LEAD = 'lead'
  const QUALITY_ALL = 'all'
  const QUALITY_SECTIONS = [
    ['exclusion', '已排除方向'],
    ['data_quality', '数据质量说明'],
    ['correction', '复核纠正'],
    ['cross_check', '串并过程'],
    ['registry', '检材登记信息'],
    ['short_background', '背景补记'],
    ['unanchored', '待核查观察'],
  ]
  const QUALITY_LABEL = { [QUALITY_LEAD]: '真线索', [QUALITY_ALL]: '全部' }
  for (const entry of QUALITY_SECTIONS) QUALITY_LABEL[entry[0]] = entry[1]

  /** 线索所属质量分区：无标记 = 真线索（返回空串）。 */
  function qualityOf(clue) {
    const flags = Array.isArray(clue.quality_flags) ? clue.quality_flags : []
    if (flags.length === 0) return ''
    for (const entry of QUALITY_SECTIONS) {
      if (flags.includes(entry[0])) return entry[0]
    }
    return ''
  }

  /**
   * 线索分级（闸门2）。服务端五维评分（可核查性/涉案指向/证据强度/独立性/要素
   * 完整性）给出 A/B/C/D，写入时算好落进 extra。A/B 是「能拿去支撑结论的」，
   * C/D 是「锚在真记录上但说不成一条罪」——不是垃圾，是待补查。
   *
   * 默认只把 A/B 推到主视图：10.22 案 351 条里 96 条属于这一类，其余 255 条
   * 一次点击就能看全。分级与质量标记互补：标记回答「是不是案事件线索」，
   * 分级回答「值不值得先读」，两个筛选叠加使用，互不替代。
   */
  const TIER_PUSH = 'AB'
  const TIER_ORDER = ['A', 'B', 'C', 'D']
  const TIER_LABEL = { [TIER_PUSH]: '推送候选', A: 'A 级', B: 'B 级', C: 'C 级', D: 'D 级' }
  /** 降级原因：分数够 A/B 却被压到 C/D 时，卡面要能解释为什么。 */
  const TIER_NOTE = {
    reused: '它引用的原文已被同一批线索用过，没有带来新证据',
    non_lead: '它属于非案事件材料（登记信息 / 排除结论 / 数据质量说明等）',
    unanchored: '它没有证据锚点（模型推断，无法回跳原文验证），补到原文记录后可重评',
  }

  function tierOf(clue) {
    const grade = String(clue.quality_grade || '')
    return TIER_ORDER.includes(grade) ? grade : ''
  }

  /** 是否落在当前质量分区里（不看分级，供分级计数与折叠提示复用）。 */
  function inQuality(clue) {
    const want = state.filter.quality || QUALITY_LEAD
    if (want === QUALITY_ALL) return true
    const section = qualityOf(clue)
    return want === QUALITY_LEAD ? section === '' : section === want
  }

  /** 当前分级选择。注意 '' 是「不限分级」这个有效值，不能用 || 兜默认值。 */
  function tierFilter() {
    const value = state.filter.tier
    return value === undefined || value === null ? TIER_PUSH : value
  }

  function inTier(clue) {
    const want = tierFilter()
    if (want.length === 0) return true
    const tier = tierOf(clue)
    if (want === TIER_PUSH) return tier === 'A' || tier === 'B'
    return tier === want
  }

  function directionFamily(raw) {
    const name = (raw || '').trim()
    if (name.length === 0) return '未分类方向'
    if (DIRECTION_SOURCE_MARKS.includes(name)) return name
    for (const entry of DIRECTION_FAMILY) {
      if (entry[1].test(name)) return entry[0]
    }
    return '其他方向'
  }

  const state = {
    caseId: (route && route.caseId) || params.get('case') || '',
    taskHint: params.get('task') || '',
    /** 划词落查带来的预填搜索词（browse 页选中文字跳转），一次性消费。 */
    incomingQ: params.get('q') || '',
    record: null,
    tasks: [],
    clues: [],
    loading: true,
    error: '',
    // 质量分区（闸门4）：默认只看真线索，其余折进筛选项；all=不分区。
    // tier（闸门2）：默认只看 A/B 推送候选，''=不限分级。
    filter: { grade: '', category: '', direction: '', tasks: [], status: '', source: '', suspicion: '',
      quality: QUALITY_LEAD, tier: TIER_PUSH },
    // 子标签（价值重构步骤3）：list=线索列表 / chains=事件还原 / timeline=时间线。
    tab: 'list',
    // 事件链缓存（首切 chains/timeline 时拉取一次，之后复用）。
    chains: null,
    chainsLoading: false,
    /** 资金数据缓存（11.07 按需两段）：loading=预警扫描中；detail='idle'|'loading'|'ready'
     *  是明细台账（byTask）的拉取态——台账退场后研判态只读预警，明细仅在
     *  划词落查/预警聚焦时按需拉取，无预警案件全程不碰流水明细。 */
    money: { loading: false, error: '', byTask: {}, anomaly: {}, detail: 'idle', anomalyOnly: true, focusModel: '' },
    /** 资金流水对手方过滤（划词落查「查转账」带入），'' = 不过滤；非空 = 落查态。 */
    moneyCounterparty: '',
    /** 人物画像抽屉：{loading, error, who, data}；data=null 表示还没拉过。 */
    profile: { loading: false, error: '', who: '', data: null },
    /** 引用对话小窗（11.11）：点事件链原文引用滑出，见 openQuotePane。null=关闭。 */
    quotePane: null,
    /** 事件还原的脉络缓存：键 = `检材id:线索id`。链列表只给 id，明细按需补水。 */
    clueMap: Object.create(null),
    /** 每条链的线索补水结果：true=已取到，'error'=请求失败，未记录=还在读。
        链引用的线索可能已随重建失效，得区分「读不到」和「本来就没有」。 */
    chainLoaded: Object.create(null),
    /** 每条链的补水配额超限标记：true=该链有引用没进本次补水（cap 900）。
        与「线索重建悬空」严格分开——这只代表本次没取到，重开标签可再试。 */
    chainShortfall: Object.create(null),
    /** 脉络全文展开记忆（键=链 id）：展开状态跟着链走，重渲染不丢。 */
    pathFull: Object.create(null),
    /** 阶段化脉络的「展开全部引用」记忆（键=`链id:阶段序号`）。 */
    stageFull: Object.create(null),
    q: '',
    sort: 'grade',
    // 事件簇聚合开关（批2）：默认开——复核看事件不是碎片；关掉回到平铺。
    clusterMode: true,
    open: Object.create(null),
    /** 哪几条线索的事件陈述点了「全文」（被 CSS 3 行截断时才有这个按钮）；
        不持久化，刷新回到截断态。 */
    narr: Object.create(null),
    /** 哪几组筛选被「展开其余」了；不持久化，刷新回到折叠态。 */
    facetOpen: Object.create(null),
    /** 恢复快照时待执行的滚动位置：列表渲染完才能落位。 */
    pendingScroll: 0,
  }

  const qs = (selector, root) => (root || document).querySelector(selector)

  const svg = (body, size) => '<svg viewBox="0 0 24 24" width="' + (size || 15) + '" height="' + (size || 15)
    + '" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
    + body + '</svg>'

  const MORE = {
    search: svg('<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4 4"/>', 14),
    star: svg('<path d="M12 3.6l2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.8-5.2 2.8 1-5.8L3.5 9.8l5.9-.9z"/>', 13),
    down: svg('<path d="m6 9 6 6 6-6"/>', 12),
    fold: svg('<path d="m9 6 6 6-6 6"/>', 12),
    doc: svg('<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/><path d="M9 12h6M9 16h4"/>', 14),
    arrow: svg('<path d="M5 12h13l-4-4M18 12l-4 4"/>', 13),
    folder: svg('<path d="M3 7.5A2 2 0 0 1 5 5.5h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>', 20),
    target: svg('<circle cx="12" cy="12" r="7.5"/><circle cx="12" cy="12" r="2.6"/><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3"/>', 13),
  }

  /* ── 文本处理 ─────────────────────────────────────────────────────────── */

  /** 线索原文里内联的 `[原文](bcp://…)` 是证据深链，卡片上不需要。 */
  function stripLinks(text) {
    return String(text || '').replace(/\[原文\]\(bcp:\/\/[^)]*\)/g, ' ')
  }

  /** 摘要里不想要的东西：深链、XML 标签、HTML 实体、多余空白。 */
  function tidy(text) {
    return String(text || '')
      .replace(/<\?xml[^>]*\?>/gi, ' ')
      .replace(/<[^>]{1,400}>/g, ' ')
      .replace(/&lt;|&gt;/g, ' ')
      .replace(/&quot;/g, '"')
      .replace(/&amp;/g, '&')
      .replace(/&nbsp;/g, ' ')
      // 原文摘要里会夹着 markdown 形态的证据深链 `[原文](bcp://…)`：说明性的
      // 链接文字（原文/详情…）整段删掉，其余只留文字；剩下的裸 bcp:// 坐标
      // 也一并清掉，正文里不能出现这种只有机器看得懂的串。
      .replace(/\[([^\[\]]{0,60})\]\(\s*bcp:\/\/[^)\s]*\s*\)/g, (match, label) => {
        const word = String(label).trim()
        return /^(原文|原文链接|查看原文|详情|详见)$/.test(word) ? ' ' : word
      })
      .replace(/bcp:\/\/[^\s)）\]]*/g, ' ')
      // 证据原文按 500 字截断时，链接会只剩半截（如 `…；[原文](b`）：
      // 没有右括号可配，前两条规则都匹配不上，这里把残片一并清掉。
      .replace(/\[(?:原文|原文链接|查看原文|详情|详见)\]\s*\(\s*(?:bcp:\/\/)?[^\s)]*$/, ' ')
      .replace(/[ \t\u00a0]+/g, ' ')
      .replace(/\s*\n+\s*/g, ' ')
      .trim()
  }

  /** 命中原文 → 卡片摘要：去掉深链、内嵌的 XML 载荷、把字段分隔符换成间隔点。 */
  function summaryOf(clue) {
    let text = stripLinks(clue.evidence)
    text = text.replace(/\[时间:[^\]]*\]/g, ' ')
    text = tidy(text)
    return text.replace(/\s*\|\s*/g, ' · ')
  }

  /**
   * 命中原文 → 逐字段视图。线索的原文是 `字段=值 | 字段=值` 的采样串，
   * 详情里按字段拆开读起来才像一份证据摘录，而不是又抄一遍卡片摘要。
   */
  function fieldsOf(clue) {
    const text = stripLinks(clue.evidence).replace(/\[时间:[^\]]*\]/g, ' ')
    return text.split(/\s*\|\s*/)
      .map((part) => part.trim())
      .filter((part) => part.length > 0)
      .map((part) => {
        const at = part.indexOf('=')
        const hasKey = at > 0 && at <= 32 && !part.slice(0, at).includes(' ')
        return hasKey
          ? { key: part.slice(0, at).trim(), value: tidy(part.slice(at + 1)) }
          : { key: '', value: tidy(part) }
      })
      .filter((row) => row.value.length > 0)
  }

  /** 线索命中的时间：优先 extra.time 里的标准时间，其次原文里的 [时间:…]。 */
  function timeOf(clue) {
    const extra = String(clue.time || '')
    const standard = extra.match(/\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?/)
    if (standard) return standard[0].replace('T', ' ')
    const inline = String(clue.evidence || '').match(/\[时间:([^\]]+)\]/)
    if (inline) return inline[1].trim()
    const epoch = extra.match(/^(\d{10})\b/)
    if (epoch) {
      const date = new Date(Number(epoch[1]) * 1000)
      if (!Number.isNaN(date.getTime())) return fmtTime(date.toISOString())
    }
    return extra.length > 40 ? extra.slice(0, 40) + '…' : extra
  }

  /** 来源模块串（`020600 App聊天消息(含群组)；020500 …`）→ 前两个模块名。 */
  function modulesOf(clue) {
    return String(clue.source || '')
      .split(/[;；]/)
      .map((part) => part.trim())
      .filter((part) => part.length > 0)
      .slice(0, 2)
  }

  function gradeClass(grade) {
    const text = String(grade || '')
    if (text.indexOf('高可信') === 0) return 'g-high'
    if (text.indexOf('较高') === 0) return 'g-mid'
    if (text.indexOf('间接') === 0) return 'g-cross'
    return 'g-low'
  }

  function statusOf(clue) {
    const key = String(clue.status || 'draft')
    return STATUS_LABEL[key] || key
  }

  /* ── 数据 ─────────────────────────────────────────────────────────────── */

  /* ── 视图快照 ─────────────────────────────────────────────────────────── */
  //
  // 侧栏切换模块会重挂面板、重载本页，筛选/搜索/展开/滚动位置本来会丢。
  // 按案件把「正在看什么」写进 sessionStorage，回来时先落位再读库。

  const snapKey = () => 'bcp:cluesView:' + (state.caseId || 'none')

  function saveSnapshot() {
    if (state.caseId.length === 0) return
    const main = qs('.cl-main')
    const snap = {
      filter: state.filter,
      q: state.q,
      sort: state.sort,
      open: state.open,
      scroll: main ? main.scrollTop : state.pendingScroll,
    }
    try {
      sessionStorage.setItem(snapKey(), JSON.stringify(snap))
    } catch {
      // 隐私模式：回来时是默认视图。
    }
  }

  function restoreSnapshot() {
    if (state.caseId.length === 0) return
    let snap = null
    try {
      const raw = sessionStorage.getItem(snapKey())
      snap = raw ? JSON.parse(raw) : null
    } catch {
      snap = null
    }
    if (!snap || typeof snap !== 'object') return
    if (snap.filter && typeof snap.filter === 'object') {
      state.filter = Object.assign(
        { grade: '', category: '', direction: '', tasks: [], status: '', source: '', suspicion: '',
          quality: QUALITY_LEAD, tier: TIER_PUSH }, snap.filter)
      // 旧快照里「来源检材」是单个字符串：迁移成数组，否则老会话进来这一栏会炸。
      if (!Array.isArray(state.filter.tasks)) {
        const legacy = typeof snap.filter.task === 'string' ? snap.filter.task : ''
        state.filter.tasks = legacy.length > 0 ? [legacy] : []
      }
      delete state.filter.task
    }
    // 旧快照里没有 quality/tier 键、或存了已下线的值：一律回默认视图，别让人进来空白。
    if (QUALITY_LABEL[state.filter.quality] === undefined) state.filter.quality = QUALITY_LEAD
    if (state.filter.tier !== '' && TIER_LABEL[state.filter.tier] === undefined) {
      state.filter.tier = TIER_PUSH
    }
    if (typeof snap.q === 'string') state.q = snap.q
    if (snap.sort === 'time' || snap.sort === 'direction' || snap.sort === 'grade') state.sort = snap.sort
    if (['list', 'chains', 'timeline', 'money'].includes(snap.tab)) state.tab = snap.tab
    if (snap.open && typeof snap.open === 'object') state.open = snap.open
    state.pendingScroll = Math.max(0, Number(snap.scroll) || 0)
  }

  /** 列表渲染完后把滚动位置还原（调用方保证此时 DOM 已就位）。 */
  function applyPendingScroll() {
    const top = state.pendingScroll
    if (!(top > 0)) return
    state.pendingScroll = 0
    const main = qs('.cl-main')
    if (!main) return
    window.requestAnimationFrame(() => { main.scrollTop = top })
  }

  // load() 代际号：重试可并发触发两次 load，慢请求后到先写 state——代际号让
  // 旧响应直接丢弃。当前 caseId 固定仅是重复请求，日后支持页内切案这就是串案入口。
  let loadSeq = 0
  async function load() {
    const seq = ++loadSeq
    state.loading = true
    render()
    try {
      if (state.caseId.length === 0) {
        if (seq !== loadSeq) return
        state.loading = false
        render()
        return
      }
      const payload = await api('cases')
      if (seq !== loadSeq) return // 已有更新的 load 在跑：丢弃本响应
      const found = (payload.cases || []).find((item) => item.case.case_id === state.caseId)
      if (!found) {
        state.error = '案件不存在或已被删除'
        state.loading = false
        render()
        return
      }
      state.record = found.case
      state.tasks = found.tasks || []
      const buckets = await Promise.all(state.tasks.map(async (task) => {
        try {
          const page = await api('clues', { task: task.task_id, limit: PER_TASK_LIMIT })
          return (page.clues || []).map((clue) => Object.assign({}, clue, {
            task_id: task.task_id,
            archive_name: task.archive_name || task.task_id,
          }))
        } catch {
          // 单份检材读失败（例如解析未完成）不应该让整页空掉。
          return []
        }
      }))
      if (seq !== loadSeq) return // buckets 往返期间又触发了新 load
      state.clues = buckets.reduce((all, list) => all.concat(list), [])
      applyIncomingFocus()
      applyIncomingQ()
      document.title = (state.record.name || '案件') + ' · 线索库'
    } catch (error) {
      if (seq !== loadSeq) return
      state.error = error instanceof Error ? error.message : String(error)
    }
    if (seq !== loadSeq) return
    state.loading = false
    render()
  }

  /* ── 筛选 ─────────────────────────────────────────────────────────────── */

  /**
   * 从 AI 分析页录入线索后跳过来：把「AI 分析」方向先筛出来，让人一眼看到
   * 自己刚存进去的几条。标记是一次性的，读过就清掉，下次进来是完整视图。
   */
  function applyIncomingFocus() {
    let wanted = ''
    try {
      wanted = localStorage.getItem('bcp:clueFocus') || ''
      if (wanted.length > 0) localStorage.removeItem('bcp:clueFocus')
    } catch {
      return
    }
    if (wanted !== 'ai') return
    if (!state.clues.some((clue) => clue.direction === 'AI 分析')) return
    state.filter.direction = 'AI 分析'
  }

  /**
   * 划词落查（browse 页选中文字 → 查此人）：URL 带 q= 一次消费——预填搜索框
   * 并立即过滤。快照恢复会先写 state.q，这里在快照之后执行保证划词优先。
   * 宿主 iframe 链路（browse setItem 后发 bcp:open-clues 切面板，URL 不带词）
   * 走 localStorage bcp:clueQ 兜底；URL q= 优先。
   */
  function applyIncomingQ() {
    let word = state.incomingQ.trim()
    state.incomingQ = ''
    if (word.length === 0) {
      try {
        word = (localStorage.getItem('bcp:clueQ') || '').trim()
        if (word.length > 0) localStorage.removeItem('bcp:clueQ')
      } catch { /* 隐私模式：退回 URL 路径 */ }
    }
    if (word.length === 0) return
    state.q = word
    const search = qs('#clSearch')
    if (search) search.value = word
  }

  /**
   * 划词落查「查转账」宿主链路：browse 发的消息里 tab 提示会被宿主路由丢掉，
   * 本页加载完看到暂存词就主动切资金标签——比依赖消息字段可靠；独立窗口的
   * URL tab=money 参数在启动处已生效，这里只是兜底。词本身由 ensureMoney →
   * consumeMoneyQ 消费（切到资金标签必经）。
   */
  function applyIncomingMoneyHandoff() {
    let word = ''
    try {
      word = (localStorage.getItem('bcp:moneyQ') || '').trim()
    } catch { return }
    if (word.length === 0) return
    state.tab = 'money'
  }

  function countBy(list, pick) {
    const counts = new Map()
    for (const item of list) {
      const key = pick(item)
      if (key === undefined || key === null || String(key).length === 0) continue
      counts.set(key, (counts.get(key) || 0) + 1)
    }
    return counts
  }

  /**
   * 某一组筛选项的计数池：把该组自己的条件清空，其余条件（含搜索）照旧应用。
   *
   * 这样每一项后面的数字就等于「点下去会看到多少条」。之前各组都按全库统计，
   * 左侧写着「证据可信度 全部 351」，点进去只有 96 条（真线索 ∩ A/B）——
   * 数字对不上，比不给数字更让人怀疑筛错。质量分区用 all 清空、其余用空串，
   * 因为 quality 的空值有默认语义（真线索）。
   */
  function poolFor(key) {
    const savedKey = state.filter[key]
    const savedTier = state.filter.tier
    state.filter[key] = key === 'quality' ? QUALITY_ALL : (Array.isArray(state.filter[key]) ? [] : '')
    // 质量分区说的是「这个库由什么构成」，算它时连分级一起放开。否则「真线索」
    // 和「全部」会同时变成 A/B 的条数（A/B 本来就都是真线索），读起来像全库
    // 只剩几十条——比不给数字更糟。
    if (key === 'quality') state.filter.tier = ''
    const pool = state.clues.filter((clue) => matches(clue))
    state.filter[key] = savedKey
    if (key === 'quality') state.filter.tier = savedTier
    return pool
  }

  function facetGroups() {
    // 质量分区：清掉分区条件 → 全库，各项给出「这个分区有多少条」。
    const qualityPool = poolFor('quality')
    // 分级：清掉分级 → 当前质量分区内的全部条目（默认真线索 163 条）。
    const tierPool = poolFor('tier')
    const gradePool = poolFor('grade')
    const grades = countBy(gradePool, (clue) => clue.evidence_grade || '未评级')
    const dirPool = poolFor('direction')
    const directions = countBy(dirPool, (clue) => directionFamily(clue.direction))
    const taskPool = poolFor('tasks')
    const tasks = countBy(taskPool, (clue) => clue.archive_name)
    const statusPool = poolFor('status')
    const statuses = countBy(statusPool, (clue) => String(clue.status || 'draft'))
    // 「线索类型」只对 AI 分析录入的线索成立（自动挖掘的线索没有分类字段）。
    const categoryPool = poolFor('category')
    const categories = countBy(categoryPool, (clue) => clue.category || '')

    // 数据来源（P2）：机器产出（Agent 会话/引擎批跑）与人工录入分开筛，
    // 复核时先分清「机器说的」和「人录的」。与 direction 的区别——direction
    // 是挖掘方向名（引擎批跑一包就有 N 个方向），来源只有四类。
    const sourcePool = poolFor('source')
    const sources = countBy(sourcePool, sourceOf)

    // 质量分区（闸门4）：真线索恒列出（默认视图），其余分区只列实际有条目的。
    const qualityCounts = countBy(qualityPool, (clue) => qualityOf(clue) || QUALITY_LEAD)
    const qualityItems = [[QUALITY_LEAD, qualityCounts.get(QUALITY_LEAD) || 0],
      [QUALITY_ALL, qualityPool.length]]
      .concat(QUALITY_SECTIONS.filter((entry) => (qualityCounts.get(entry[0]) || 0) > 0)
        .map((entry) => [entry[0], qualityCounts.get(entry[0])]))

    // 分级（闸门2）：条数按「当前质量分区」统计，否则会出现「D 级 229 条」点进去
    // 只剩 41 条——那是全库数字，不是这个分区里的数字。
    const tierCounts = countBy(tierPool, tierOf)
    const tierItems = [[TIER_PUSH, (tierCounts.get('A') || 0) + (tierCounts.get('B') || 0)]]
      .concat(TIER_ORDER.filter((grade) => (tierCounts.get(grade) || 0) > 0)
        .map((grade) => [grade, tierCounts.get(grade)]))
      .concat([['', tierPool.length]])

    const gradeItems = [['', gradePool.length]].concat(
      Array.from(grades.keys())
        .sort((a, b) => (GRADE_ORDER.indexOf(a) + 1 || 9) - (GRADE_ORDER.indexOf(b) + 1 || 9))
        .map((grade) => [grade, grades.get(grade)]))
    // 挖掘方向没有受控词表，模型自由生成：实测一个检材能有 238 个方向、其中
    // 89% 只挂 1 条线索。全量平铺会撑出 8 屏高的筛选栏，反而筛不动。默认只出
    // 前 DIRECTION_TOP 个（按条数降序），其余折叠；当前选中的方向始终可见，
    // 否则用户看不到自己筛了什么。
    const dirSorted = Array.from(directions.entries()).sort((a, b) => b[1] - a[1])
    const dirHead = dirSorted.slice(0, DIRECTION_TOP)
    let dirRest = dirSorted.slice(DIRECTION_TOP)
    const pickedDir = state.filter.direction
    if (pickedDir && !dirHead.some((entry) => entry[0] === pickedDir)) {
      const hit = dirRest.find((entry) => entry[0] === pickedDir)
      if (hit) {
        dirHead.push(hit)
        dirRest = dirRest.filter((entry) => entry[0] !== pickedDir)
      }
    }
    const dirExpanded = state.facetOpen.direction === true
    const directionItems = [['', dirPool.length]]
      .concat(dirHead)
      .concat(dirExpanded ? dirRest : [])
    // 单检材案件不必给「来源检材」这一组，省下的高度留给方向。
    const taskItems = state.tasks.length > 1
      ? [['', taskPool.length]].concat(Array.from(tasks.entries()).map((entry) => [entry[0], entry[1]]))
      : []
    const statusItems = [['', statusPool.length]].concat(
      STATUS_ORDER.map((key) => [key, statuses.get(key) || 0]))
    const categoryItems = [['', categoryPool.length]].concat(
      Array.from(categories.entries()).sort((a, b) => b[1] - a[1]).map((entry) => [entry[0], entry[1]]))
    const sourceItems = [['', sourcePool.length]].concat(
      Array.from(sources.entries()).sort((a, b) => b[1] - a[1]).map((entry) => [entry[0], entry[1]]))

    // 嫌疑指向（价值重构步骤2）：与「证据可信度」（证据强度）正交的第二根轴。
    // 旧线索没有该字段，归入「未分级」。
    const suspicionPool = poolFor('suspicion')
    const suspicions = countBy(suspicionPool, suspicionOf)
    const suspicionItems = [['', suspicionPool.length]].concat(
      ['直接涉案', '关联可疑', '背景信息', '未分级'].filter(k => suspicions.has(k))
        .map(k => [k, suspicions.get(k)]))

    return [
      // 来源检材放最上面：一个案件里往往并着好几份检材，进页面第一件事就是
      // 圈定「我现在只看这一份」，比质量/分级更靠前。单检材案件上面已经把
      // taskItems 置空，这一组自动不出现。这一组对四个 tab 全部生效——
      // 事件链/时间线按链上 _task 过滤，资金流水按行所在包过滤。
      { key: 'tasks', title: '来源检材（可多选）', items: taskItems, labels: null, shared: true },
      // 质量分区放第一组：进页面第一眼就该知道「这库里的 X 条里有 Y 条不是线索」。
      { key: 'quality', title: '线索质量', items: qualityItems, labels: QUALITY_LABEL },
      // 分级紧跟在质量后面：先分流「是不是线索」，再排「值不值得先读」。
      { key: 'tier', title: '线索分级', items: tierItems, labels: TIER_LABEL },
      { key: 'grade', title: '证据可信度', items: gradeItems, labels: null },
      { key: 'status', title: '复核状态', items: statusItems, labels: STATUS_LABEL },
      { key: 'category', title: '线索类型', items: categoryItems, labels: null },
      { key: 'source', title: '数据来源', items: sourceItems, labels: null },
      { key: 'suspicion', title: '嫌疑指向', items: suspicionItems, labels: null },
      { key: 'direction', title: '挖掘方向', items: directionItems, labels: null,
        more: dirRest.length > 0 ? { hidden: dirRest.length, expanded: dirExpanded } : null },
    ].filter((group) => group.items.length > 1)
  }

  /** 嫌疑指向中文标签与判定（价值重构步骤2）：与证据可信度正交的第二根轴。 */
  const SUSPICION_LABEL = { direct: '直接涉案', suspicious: '关联可疑', background: '背景信息', process: '过程记录' }
  function suspicionOf(clue) {
    return SUSPICION_LABEL[clue.suspicion] || '未分级'
  }

  /** 线索的数据来源三类：会话 Agent / 引擎批跑 / 人工录入（含问答拆条单列）。 */
  function sourceOf(clue) {
    const dir = String(clue.direction || '')
    if (dir === 'Agent 研判') return 'Agent 研判（会话）'
    if (dir === 'AI 分析') return 'AI 问答拆条'
    if (dir === '' || dir === '模型研判') return '人工录入'
    return '引擎批跑'
  }

  function matches(clue, skipQuality, skipTier) {
    const filter = state.filter
    // 质量分区（闸门4）：默认只放行无标记的真线索；选某一分区就只看该类；
    // all 表示不分区。其余筛选条件照旧叠加。
    if (skipQuality !== true) {
      const want = filter.quality || QUALITY_LEAD
      if (want !== QUALITY_ALL) {
        const section = qualityOf(clue)
        if (want === QUALITY_LEAD ? section !== '' : section !== want) return false
      }
    }
    // 分级（闸门2）：默认只放 A/B；选某一级就只看该级；'' 表示不限。
    if (skipTier !== true && !inTier(clue)) return false
    if (filter.grade.length > 0 && (clue.evidence_grade || '未评级') !== filter.grade) return false
    if (filter.category.length > 0 && (clue.category || '') !== filter.category) return false
    if (filter.direction.length > 0 && (clue.direction || '未分类方向') !== filter.direction) return false
    if (filter.tasks.length > 0 && filter.tasks.indexOf(clue.archive_name) < 0) return false
    if (filter.status.length > 0 && String(clue.status || 'draft') !== filter.status) return false
    if (filter.source.length > 0 && sourceOf(clue) !== filter.source) return false
    if (filter.suspicion.length > 0 && suspicionOf(clue) !== filter.suspicion) return false
    if (state.q.length > 0) {
      const needle = state.q.toLowerCase()
      const hay = [clue.type, clue.evidence, clue.direction, clue.direction, clue.source]
        .join(' ').toLowerCase()
      if (hay.indexOf(needle) < 0) return false
    }
    return true
  }

  function sorted(list) {
    const copy = list.slice()
    const rank = (clue) => {
      const at = GRADE_ORDER.indexOf(clue.evidence_grade)
      return at < 0 ? GRADE_ORDER.length : at
    }
    // 降噪（P0 治理）：无引用且低可信的线索排到最后——复核者一屏先看到
    // 高价值线索。不清除、不隐藏（取证数据不擅自删），只是排序降权。
    const anchorRank = (clue) => (clue.record_ids || []).length === 0
      && clue.evidence_grade === '低可信·无直接佐证' ? 1 : 0
    // 嫌疑指向排序权重：直接涉案 0 / 关联可疑 1 / 其余 2（未分级、背景信息靠后）
    const suspicionRank = (clue) => ({ direct: 0, suspicious: 1 }[clue.suspicion] ?? 2)
    if (state.sort === 'time') {
      copy.sort((a, b) => anchorRank(a) - anchorRank(b)
        || suspicionRank(a) - suspicionRank(b)
        || String(timeOf(b)).localeCompare(String(timeOf(a))))
    } else if (state.sort === 'direction') {
      copy.sort((a, b) => anchorRank(a) - anchorRank(b)
        || String(a.direction || '').localeCompare(String(b.direction || ''))
        || rank(a) - rank(b))
    } else {
      copy.sort((a, b) => anchorRank(a) - anchorRank(b)
        || suspicionRank(a) - suspicionRank(b)
        || rank(a) - rank(b) || Number(a.id) - Number(b.id))
    }
    return copy
  }

  /* ── 事件还原与时间线（价值重构步骤3）────────────────────────────────── */

  /** 从 evidence 里解析首个时间戳（存量线索 time 字段覆盖低，这是兜底）。 */
  function timeFromEvidence(clue) {
    const match = /20\d{2}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?/.exec(clue.evidence || '')
    return match ? match[0].replace('T', ' ') : ''
  }

  /** 事件的排序时间：优先 narrative 级 time 字段，退 evidence 内嵌时间戳。 */
  function eventTime(clue) {
    return String(clue.time || '').trim() || timeFromEvidence(clue)
  }

  /* ── 事件还原：结论 / 脉络 / 要素 三段 ─────────────────────────────────
   * 用户反馈「可读性不高、脉络不清」：原来把节点平铺成一排标签，既没有先后，
   * 也看不出谁在什么时候做了什么。现在按线索时间排成一条脉络，要素单独成组。
   * 相邻两步只标「同记录 / 同时段 / 后续」——这三个是能从数据算出来的关系；
   * 显式因果要链里 links 支撑，列表投影里没有，所以一律不画箭头，避免把
   * 时间相邻读成因果。
   */

  const REL_LABEL = { same: '同记录', near: '同时段', after: '后续' }
  // 时间不进要素区：脉络每一步左侧已经有时间，卡底还有跨度，再来一行只是重复。
  const KIND_ROWS = [['person', '人物'], ['place', '地点'], ['action', '行为']]

  /**
   * 时间串 → { text, at, clock }。线索里的 when 多半是「2026-04-25至2026-05-19
   * （集中期2026-05-12）」这种自然语言区间，不是标准时间戳；取首个日期作为
   * 排序锚点，后面若跟着「05:29」这类时分就一起用上。解析不出时 at=NaN。
   */
  function stampOf(raw) {
    const text = String(raw || '')
    const day = text.match(/(\d{4})-(\d{2})-(\d{2})/)
    if (!day) return { text: '', at: NaN, clock: false }
    const midnight = Date.parse(day[1] + '-' + day[2] + '-' + day[3] + 'T00:00:00')
    const clock = text.slice(day.index).match(/(\d{1,2}):(\d{2})/)
    if (clock) {
      const hh = String(clock[1]).padStart(2, '0')
      const stamped = Date.parse(day[1] + '-' + day[2] + '-' + day[3] + 'T' + hh + ':' + clock[2] + ':00')
      if (!Number.isNaN(stamped)) {
        return { text: day[2] + '-' + day[3] + ' ' + hh + ':' + clock[2], at: stamped, clock: true }
      }
    }
    return { text: day[2] + '-' + day[3], at: Number.isNaN(midnight) ? NaN : midnight, clock: false }
  }

  /** 相邻两步的关系类型：算不出依据就不给标签（不给标签好过编一个）。 */
  function relOf(prev, cur) {
    const before = Array.isArray(prev.record_ids) ? prev.record_ids : []
    const after = Array.isArray(cur.record_ids) ? cur.record_ids : []
    if (before.length > 0 && after.length > 0 && after.some((id) => before.includes(id))) return 'same'
    const a = stampOf(prev.when)
    const b = stampOf(cur.when)
    if (Number.isNaN(a.at) || Number.isNaN(b.at)) return ''
    // 只有两边都带时分，「同时段」才有意义；只有日期时只能说先后。
    if (a.clock && b.clock && Math.abs(b.at - a.at) <= 3600 * 1000) return 'near'
    return 'after'
  }

  /** 一条链的线索按时间排序：没有时间的排最后（保持原顺序，不瞎猜位置）。 */
  function chainClues(chain) {
    const task = chain._task || ''
    const list = (chain.clue_ids || [])
      .map((id) => state.clueMap[task + ':' + id])
      .filter(Boolean)
    const solid = list.filter((clue) => !Number.isNaN(stampOf(clue.when).at))
    const soft = list.filter((clue) => Number.isNaN(stampOf(clue.when).at))
    solid.sort((a, b) => stampOf(a.when).at - stampOf(b.when).at)
    return solid.concat(soft)
  }

  /** 脉络主体：一行一步，时间在左、人和事在右，关系标签挂在步首。
   * expandable: 渲染为可展开形态（时间线行内用）——默认收起只露前 3 步，
   * 点「展开」显示全部步骤与完整叙述；事件还原卡片保持原样（自己有展开按钮）。 */
  function pathBlock(chain, expandable) {
    const list = chainClues(chain)
    // 配额超限（cap 900）提示：只代表「本次没取到」，与悬空引用严格分开。
    const shortfall = state.chainShortfall[chain.chain_id] === true
    const shortfallNotice = shortfall
      ? '<div class="ev-path-short">部分线索因单次加载上限未取到，切换标签可重试。</div>'
      : ''
    if (list.length === 0) {
      const total = chain.clue_count != null ? chain.clue_count : (chain.clue_ids || []).length
      const loaded = state.chainLoaded[chain.chain_id]
      if (loaded === 'error') {
        return '<div class="ev-path-empty">线索明细读取失败，切换标签可重试。</div>'
      }
      if (loaded === true) {
        if (shortfall) {
          // 一条都没取到 + 配额超限：大概率是配额问题，不误报「线索已不存在」。
          return '<div class="ev-path-empty">该事件引用的 ' + total
            + ' 条线索因单次加载上限未取到，切换标签可重试。</div>'
        }
        // 事件链存的是线索 id；线索被重建后 id 会整体换掉，链就成了悬空引用。
        return '<div class="ev-path-empty">该事件引用的 ' + total
          + ' 条线索已不在线索库中（线索重建过），只能按下方要素浏览；'
          + '如需完整脉络，请在「AI 分析」里重建事件链。</div>'
      }
      return '<div class="ev-path-wait">正在读取 ' + total + ' 条线索…</div>'
    }
    // 阶段化脉络（v2）：模型建链时提交了 stages 就按弧线分组，组内仍是原来的
    // 平铺时间轴行；旧链没有 stages 自动走整条平铺。两态共用同一套行渲染。
    const stages = Array.isArray(chain.stages) ? chain.stages.filter((s) => s && s.title) : []
    if (stages.length > 0) return shortfallNotice + stagesBlock(chain, stages, list)
    const full = state.pathFull[chain.chain_id] === true
    const steps = list.map((clue, index) =>
      stepRowHtml(clue, index > 0 ? list[index - 1] : null, chain.chain_id, full)).join('')
    const clipped = !full && list.length > 3
    const moreBtn = list.length > 3
      ? '<button class="ev-path-more" type="button" data-more="' + esc(chain.chain_id) + '">'
        + (full ? '收起' : '展开全部 ' + list.length + ' 步') + '</button>'
      : ''
    return shortfallNotice + '<ol class="ev-path' + (clipped ? ' clipped' : '') + '">' + steps + '</ol>'
      + moreBtn
  }

  /** 步骤正文的逐字原文（方案A）：narrative 上位后，原文仍要一眼可查——
   * 服务端串句是概括，研判引用必须落在逐字证据上。正文已完整包含原文时
   * （narrative 为空回落显示 evidence、或叙述整句收录了原文）不重复渲染。 */
  function origTextOf(clue) {
    return tidy(String(clue.evidence || '')).replace(/\s*\|\s*/g, ' · ')
  }

  /** 单步时间轴行：时间在左、人名+关系标签在步首、正文右侧——平铺脉络与
   * 阶段组共用，保证两种形态长得完全一样。full=全文形态（正文不截断）。
   * 「全文」按钮带 chainId:clueId，委托端按线索 id 精确展开这一步的正文。 */
  function stepRowHtml(clue, prev, chainId, full) {
    const rel = prev ? relOf(prev, clue) : ''
    const when = stampOf(clue.when).text
    const whoFull = String(clue.who || '').trim()
    // 人名只留主干（去掉括号里的账号/年龄），叙述里若已经以它开头就切掉，
    // 否则同一句话会在「人名」和「正文」里各出现一次。
    const who = whoFull.split(/[（(，,、]/)[0].trim().slice(0, 14)
    const rawBody = tidy(String(clue.narrative || clue.what || clue.evidence || ''))
      .replace(/\s*\|\s*/g, ' · ')
    let body = rawBody
    if (whoFull.length >= 2 && body.startsWith(whoFull)) {
      const rest = body.slice(whoFull.length).replace(/^[及与并，,、\s]+/, '')
      if (rest.length >= 6) body = rest
    }
    // 全文形态不再截断；截断形态保留 96 字省略 + 展开入口。
    const isClipped = !full && body.length > 96
    if (isClipped) body = body.slice(0, 96) + '…'
    // 逐字原文紫块（与阶段链「原话印证」同款）：概括句下方的印证块，
    // 有记录锚点时整块可点 → 右侧滑出原文小窗（聊天=完整对话，表格=字段表）。
    // 引文给全文（data-quote），版面最多铺 160 字，与阶段链一致；正文已完整
    // 包含原文时（narrative 为空回落显示 evidence）不重复渲染。
    const evFull = origTextOf(clue)
    const anchored = Array.isArray(clue.record_ids) && clue.record_ids.length > 0
    const origShown = evFull.length >= 4
      && body.replace(/\s+/g, '').indexOf(evFull.replace(/\s+/g, '')) < 0
    const origHtml = origShown
      ? '<div class="ev-ref' + (anchored ? ' link' : '') + '"'
        + (anchored
          ? ' role="button" tabindex="0" data-quote-ref="1" data-quote="' + esc(evFull) + '"'
            + ' title="点击查看这段话所在的原始记录"'
          : ' title="该线索未绑定原文记录，暂不能跳原文"')
        + '><p class="ev-ref-q">「' + esc(evFull.slice(0, 160)) + (evFull.length > 160 ? '…' : '') + '」</p>'
        + (anchored ? '<span class="ev-ref-go">' + MORE.arrow + '查看原文</span>' : '')
        + '</div>'
      : ''
    const top = (who.length > 0 || rel.length > 0)
      ? '<div class="ev-step-top">'
        + (who.length > 0 ? '<b class="ev-step-who">' + esc(who) + '</b>' : '')
        + (rel.length > 0 ? '<span class="ev-rel rel-' + rel + '">' + REL_LABEL[rel] + '</span>' : '')
        + '</div>'
      : ''
    const more = isClipped
      ? '<button class="ev-step-more" type="button" data-step-more="'
        + esc(chainId) + ':' + Number(clue.id) + '">全文</button>'
      : ''
    return '<li class="ev-step">'
      + '<span class="ev-step-when">' + (when.length > 0 ? esc(when) : '—') + '</span>'
      + '<span class="ev-step-rail"><i></i></span>'
      + '<div class="ev-step-body">' + top
      + '<div class="ev-step-text">' + esc(body) + '</div>' + origHtml + more
      + '</div></li>'
  }

  /** 节点标题剥类别标签前缀：旧链模型爱写「性质：xxx」「作案手法：xxx」，用户
   * 明确不要这种模板腔——直接说这个时间段谁干了什么。白名单剥除一次，不误伤
   * 正常带冒号的叙述句。 */
  const STAGE_LABEL_PREFIX = /^(?:性质|对话性质|行为性质|阶段性质|节点性质|作案手法|行为特征|手法特征|概述|总结|概括|背景|起因|经过|结果|后续|阶段|节点)\s*[：:]\s*/
  function stripStagePrefix(title) {
    return String(title || '').replace(STAGE_LABEL_PREFIX, '')
  }

  /** 阶段化脉络（原型对齐版 v4）：弧线自由、节点是主角——每个阶段一个时间轴
   * 节点：左列节点日期、中列 9px 圆点+竖线、右列黑体概括句 + 四要素叙述
   * （detail：时间/地点/人物/行为打包段）+ 紫色原话印证块（每条 ref 独立一块，
   * 块间留间隔）。标题是叙述概括句，不带「性质：/作案手法：」类别标签——
   * 弧线整体只在「事件脉络」小节头以节点数呈现。
   * 无 detail/refs 的节点回退明细行；模型没覆盖到的线索收进「细节」节点。 */
  function stagesBlock(chain, stages, list) {
    const full = state.pathFull[chain.chain_id] === true
    const byId = new Map()
    for (const clue of list) byId.set(Number(clue.id), clue)
    const used = new Set()
    const groups = []
    for (const stage of stages) {
      const rows = []
      for (const id of (stage.clue_ids || [])) {
        const key = Number(id)
        const clue = byId.get(key)
        if (!clue || used.has(key)) continue
        used.add(key)
        rows.push(clue)
      }
      groups.push({ stage, rows })
    }
    const rest = list.filter((clue) => !used.has(Number(clue.id)))
    if (rest.length > 0) groups.push({ stage: { title: '其他细节' }, rows: rest, loose: true })

    // 脉络顺序 = 模型提交的弧线顺序，前端不再按线索时间重排（11.11 反转）：
    // 之前按「组内最早线索时间」升序纠偏，实测反而把叙事打乱——规避阶段的
    // detail 讲 06-07 的量刑咨询，挂的却是 06-02 的背景线索，重排后节点被挪到
    // 全链最前，弧线读成「规避→约集→实施」；纯时间排序还会把 04:45 的离场
    // 支付排在 04:48 的作案陈述前。时间纪律由工具 schema 约束（提交必须按真实
    // 时间升序），节点日期列改为与正文同源（见下方 whenSource）。
    // 「细节」兜底组仍固定最后。
    const looseGroups = groups.filter((group) => group.loose)
    const solidGroups = groups.filter((group) => !group.loose)
    const ordered = solidGroups.concat(looseGroups)
    // 空壳节点不渲染：一证多用是允许的（模型可以把同一线索挂到多个节点），
    // 但组内线索全被更早节点消费、又没写 detail/refs 时，渲染出来只剩一个
    // 悬空标题，读感即「逻辑不搭边」。
    const visible = ordered.filter((group) => group.loose
      || group.rows.length > 0
      || String(group.stage.detail || '').trim().length > 0
      || (Array.isArray(group.stage.refs) && group.stage.refs.some((r) => r && r.quote)))

    const last = visible.length - 1
    let prevYear = ''
    const html = visible.map((group, idx) => {
      const key = chain.chain_id + ':' + idx
      const openAll = full || state.stageFull[key] === true
      const shown = openAll ? group.rows : group.rows.slice(0, 3)
      const steps = shown.map((clue, i) =>
        stepRowHtml(clue, i > 0 ? shown[i - 1] : null, chain.chain_id, full)).join('')
      const moreBtn = !openAll && group.rows.length > 3
        ? '<button class="ev-stage-more" type="button" data-stage-more="' + esc(key) + '">'
          + '展开全部 ' + group.rows.length + ' 步</button>'
        : ''
      // 节点标题 = 概括叙述句：剥掉旧链的「性质：/作案手法：」类别标签前缀。
      const headText = group.loose ? '细节' : (stripStagePrefix(group.stage.title) || ('阶段 ' + (idx + 1)))
      // 弧线阶段名（phase，模型建链时提交的弧线归类：如「铺垫期/行动期」）：
      // 有就渲染成标题旁的小徽章，与叙述标题互补——phase 是归类、title 是内容。
      const phaseText = group.loose ? '' : String(group.stage.phase || '').trim()
      const phaseHtml = phaseText.length > 0
        ? '<span class="ev-stage-phase">' + esc(phaseText.slice(0, 20)) + '</span>'
        : ''
      // 四要素叙述（什么时间/地点/人/干了什么）：模型建链时交付，节点下完整展示。
      const detail = tidy(String(group.stage.detail || '')).replace(/\s*\|\s*/g, ' · ')
      // 原话印证块：入库口已保证 quote 是线索原文的逐字摘录（防编造闸门）。
      // 每条 ref 独立一块紫框，块间间隔，可读性高于多条挤一框。
      // 11.11 引用对话小窗：quote 可反查到本节点线索集里的 record 坐标
      // （quoteRefTarget 确定性归一匹配），反查得到才渲染成可点形态——
      // 点击在当前页右侧滑出会话小窗（完整对话 + AI 摘要），不切模块。
      const refs = group.loose ? [] : (Array.isArray(group.stage.refs) ? group.stage.refs : [])
      const refsHtml = refs.filter((r) => r && r.quote).map((r) => {
        const target = quoteRefTarget(chain, group, r)
        const inner = '<p class="ev-ref-q">「' + esc(String(r.quote).slice(0, 160)) + '」</p>'
          + (r.note ? '<p class="ev-ref-note">— ' + esc(String(r.note).slice(0, 100)) + '</p>' : '')
        if (!target) {
          return '<div class="ev-ref">' + inner + '</div>'
        }
        return '<div class="ev-ref link" role="button" tabindex="0" data-quote-ref="1"'
          + ' data-quote="' + esc(String(r.quote)) + '"'
          + (r.note ? ' data-note="' + esc(String(r.note)) + '"' : '')
          + ' title="点击查看这段话所在的完整对话">'
          + inner + '<span class="ev-ref-go">' + MORE.arrow + '查看完整对话</span></div>'
      }).join('')
      // 节点日期：与节点正文同源（11.11 反转），不再取线索 when。候选顺序：
      // ① detail 开头的日期（模型四要素叙述以「什么时间」开写，最贴近正文）；
      // ② refs.note 开头的日期（印证注记「09-12 10:31 谁说了什么」）；
      // ③ 组内线索 when 兜底（旧链）。全空才留白。年份独立行、跨年才显的
      // 版式不变。
      let nodeDay = ''
      let nodeYear = ''
      const whenSource = String(group.stage.detail || '')
        + '\n' + (Array.isArray(group.stage.refs) ? group.stage.refs : [])
          .map((r) => String((r && r.note) || '')).join('\n')
      const dayMatch = whenSource.match(/(\d{4})-(\d{2})-(\d{2})/)
      if (dayMatch) {
        nodeYear = dayMatch[1]
        nodeDay = dayMatch[2] + '-' + dayMatch[3]
        const clock = whenSource.slice(dayMatch.index).match(/(\d{1,2}):(\d{2})/)
        if (clock) nodeDay += ' ' + clock[1].padStart(2, '0') + ':' + clock[2]
      } else if (group.rows.length > 0) {
        const raw = String(group.rows[0].when || '')
        const day = raw.match(/(\d{4})-(\d{2})-(\d{2})/)
        if (day) {
          nodeYear = day[1]
          nodeDay = day[2] + '-' + day[3]
          const clock = raw.slice(day.index).match(/(\d{1,2}):(\d{2})/)
          if (clock) nodeDay += ' ' + clock[1].padStart(2, '0') + ':' + clock[2]
        }
      }
      const showYear = nodeYear !== '' && nodeYear !== prevYear
      if (showYear) prevYear = nodeYear
      else nodeYear = ''
      const isLast = idx === last
      const dot = isLast
        ? '<span class="ev-node-dot hollow"></span>'
        : '<span class="ev-node-dot"></span>'
      // 有 detail 或印证块的节点：叙述+摘录即代表本节点，明细行收进「全文」展开；
      // 都没有：明细行原样展示（回退态，保证不丢内容）。
      const hasBody = refsHtml.length > 0 || detail.length > 0
      const showSteps = !hasBody
      const body = '<div class="ev-node-body">'
        + '<b class="ev-stage-title">' + (phaseHtml + esc(headText.slice(0, 80))) + '</b>'
        + (detail.length > 0 ? '<p class="ev-stage-detail">' + esc(detail.slice(0, 400)) + '</p>' : '')
        + (refsHtml ? '<div class="ev-refs">' + refsHtml + '</div>' : '')
        + (showSteps ? '<ol class="ev-path">' + steps + '</ol>' : '')
        + (!showSteps && group.rows.length > 0 ? moreBtn : '')
        + '</div>'
      return '<section class="ev-node">'
        + '<div class="ev-node-when">'
        + (nodeYear !== '' ? '<span class="ev-node-year">' + esc(nodeYear) + '</span>' : '')
        + esc(nodeDay)
        + '</div>'
        + '<div class="ev-node-rail">' + dot + '</div>'
        + body
        + '</section>'
    }).join('')
    const empty = groups.every((g) => g.rows.length === 0)
    if (empty) {
      return '<div class="ev-path-empty">阶段划分已就绪，但引用的线索明细尚未取到，切换标签可重试。</div>'
    }
    return '<div class="ev-stages">' + html + '</div>'
  }

  /** 要素分组：人物/地点/行为/时间各一行，没有的组不占位。 */
  function elementsHtml(nodes) {
    const groups = new Map()
    for (const node of (nodes || [])) {
      if (!node || !node.label) continue
      const kind = node.kind || 'other'
      if (!groups.has(kind)) groups.set(kind, [])
      groups.get(kind).push(node)
    }
    const rows = KIND_ROWS.filter(([kind]) => groups.has(kind)).map(([kind, label]) => {
      const all = groups.get(kind)
      const pills = all.slice(0, 8).map((node) => {
        // record_count 优先；slim 投影没带这个字段时退到 record_ids 的条数，
        // 否则整页要素会静默全变「待补证据」。
        const anchors = node.record_count != null
          ? node.record_count
          : (Array.isArray(node.record_ids) ? node.record_ids.length : 0)
        // 人物可点击开画像抽屉：无锚点的也能点（画像会给出「暂无关联」）。
        const isPerson = (node.kind || '') === 'person'
        return '<span class="ev-pill' + (anchors > 0 ? '' : ' ev-pill-pending')
          + (isPerson ? ' ev-pill-person' : '') + '"'
          + (isPerson ? ' data-person="' + esc(String(node.label)) + '" role="button" tabindex="0"' : '')
          + ' title="' + esc(node.label) + (anchors > 0 ? '（证据 ' + anchors + ' 条）' : '（待补证据）')
          + (isPerson ? '；点击查看人物画像' : '') + '">'
          + esc(String(node.label).slice(0, 20)) + '</span>'
      }).join('')
      const more = all.length > 8
        ? '<span class="ev-pill ev-pill-more">+' + (all.length - 8) + '</span>' : ''
      return '<div class="ev-elem-row"><span class="ev-elem-k">' + label + '</span>'
        + '<span class="ev-elem-v">' + pills + more + '</span></div>'
    })
    return rows.join('')
  }

  function evCardHtml(chain, index) {
    const conf = chain.confidence || 'pending'
    const confLabel = { strong: '强印证', cross: '交叉印证', pending: '待印证' }[conf] || '待印证'
    const clueCount = chain.clue_count != null ? chain.clue_count : (chain.clue_ids || []).length
    const start = String(chain.time_start || '').slice(0, 16)
    const end = String(chain.time_end || '').slice(0, 16)
    const span = [start, end && end !== start ? end : ''].filter(Boolean)
    const elems = elementsHtml(chain.nodes)
    return '<article class="ev-card" data-chain="' + esc(chain.chain_id) + '">'
      + '<div class="ev-head">'
      + '<span class="ev-idx">' + String(index + 1).padStart(2, '0') + '</span>'
      + '<h3 class="ev-title">' + esc(chain.title || '未命名事件') + '</h3>'
      + '</div>'
      + (chain.summary ? '<section class="ev-sec ev-sum"><div class="ev-sec-h">整体总结</div>'
        + '<p class="ev-claim">' + esc(chain.summary) + '</p></section>' : '')
      + '<section class="ev-sec">'
      + '<div class="ev-sec-h">事件脉络<span>'
        + (Array.isArray(chain.stages) && chain.stages.length > 0
          ? chain.stages.length + ' 个节点 · ' : '')
        + clueCount + ' 条线索</span></div>'
      + '<div class="ev-path-host" data-host="' + esc(chain.chain_id) + '">' + pathBlock(chain) + '</div>'
      + '</section>'
      + (elems.length > 0
        ? '<section class="ev-sec"><div class="ev-sec-h">关键要素</div>'
          + '<div class="ev-elems">' + elems + '</div></section>'
        : '')
      + '<div class="ev-meta">'
      + '<span>' + (span.length > 0 ? esc(span.join(' ~ ')) : '时间未标注') + '</span>'
      + '<span class="ev-conf c-' + esc(conf) + '">' + confLabel + '</span>'
      + '</div>'
      + '</article>'
  }

  /** 脉络要线索时间，列表接口只给 id：按 (task,id) 批量补水，60 个一批。
   * cap 900（15 批）：超过就丢弃尾部引用并给所在链挂 shortfall 标记——
   * 旧实现 slice(0,300) 静默截断且大链先到先得吃光配额（后面的链一条都
   * 拿不到，空态还误报成「线索已不存在」）。 */
  const CHAIN_HYDRATE_CAP = 900
  let chainHydrating = false
  // 批次补水期间新打开的链：早退会把它留在「正在读取 N 条线索…」加载态
  // （批次结束的 paintPaths 只刷 #clEvents，不刷时间线），排队等批次结束补跑。
  const chainHydratePending = new Set()
  async function hydrateChains(chains) {
    if (chainHydrating) {
      for (const chain of chains) chainHydratePending.add(chain)
      return
    }
    const want = new Map()
    for (const chain of chains) {
      const task = chain._task || ''
      if (task.length === 0) continue
      for (const id of (chain.clue_ids || [])) {
        const key = task + ':' + id
        if (state.clueMap[key] === undefined) want.set(key, { task, id })
      }
    }
    // 配额超出：先到先得 + 超出的链记 shortfall（渲染层出「部分缺失」提示，
    // 不与「线索重建悬空」混淆）。逐链每轮重算：上次超限、这次补齐的链自动
    // 摘掉标记（clueMap 是持久的，want 只含还没拿到的引用）。
    const refs = Array.from(want.values()).slice(0, CHAIN_HYDRATE_CAP)
    const covered = new Set(refs.map((ref) => ref.task + ':' + ref.id))
    for (const chain of chains) {
      const task = chain._task || ''
      const missed = (chain.clue_ids || []).some((id) => !covered.has(task + ':' + id)
        && state.clueMap[task + ':' + id] === undefined)
      if (missed) state.chainShortfall[chain.chain_id] = true
      else delete state.chainShortfall[chain.chain_id]
    }
    if (refs.length === 0) {
      for (const chain of chains) state.chainLoaded[chain.chain_id] = true
      paintPaths(chains)
      return
    }
    chainHydrating = true
    try {
      for (let i = 0; i < refs.length; i += 60) {
        const chunk = refs.slice(i, i + 60)
        const data = await api('clueRefs', {
          refs: chunk.map((ref) => ref.task + ':' + ref.id).join(','),
        })
        for (const clue of (data.clues || [])) {
          state.clueMap[clue.task + ':' + clue.id] = clue
        }
      }
      for (const chain of chains) state.chainLoaded[chain.chain_id] = true
    } catch {
      // 读失败和「线索不存在」要分开：前者可以重试，后者只能提示重建。
      for (const chain of chains) state.chainLoaded[chain.chain_id] = 'error'
    } finally {
      chainHydrating = false
    }
    if (state.tab === 'chains') paintPaths(chains)
    // 排队链补跑：Map/Set 去重，递归时 chainHydrating 已复位，直接进入正常流程
    if (chainHydratePending.size > 0) {
      const queued = Array.from(chainHydratePending)
      chainHydratePending.clear()
      void hydrateChains(queued)
    }
  }

  function paintPaths(chains) {
    for (const host of document.querySelectorAll('#clEvents [data-host]')) {
      const chain = chains.find((item) => String(item.chain_id) === host.getAttribute('data-host'))
      if (chain) host.innerHTML = pathBlock(chain)
    }
  }

  /**
   * 结论段 3 行截断，装不下才给「展开结论」——先统一量完再插按钮，避免
   * 逐卡改 DOM 触发重排（同 markNarratives 的做法）。
   */
  function markClaims(root) {
    if (root === null) return
    const need = []
    for (const node of root.querySelectorAll('.ev-claim:not(.full)')) {
      if (node.dataset.claimReady === '1') continue
      if (node.clientHeight === 0) continue
      if (node.scrollHeight - node.clientHeight <= 4) { node.dataset.claimReady = '1'; continue }
      need.push(node)
    }
    for (const node of need) {
      node.dataset.claimReady = '1'
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'ev-claim-more'
      button.setAttribute('data-act', 'claim')
      button.textContent = '展开结论'
      node.insertAdjacentElement('afterend', button)
    }
  }

  /** 事件还原视图：一事件一张卡，卡内分结论 / 脉络 / 要素三段。 */
  function renderEvents() {
    const host = qs('#clEvents')
    const picked = pickedTaskIds()
    const chains = picked === null
      ? (state.chains || [])
      : (state.chains || []).filter((chain) => picked.has(String(chain._task || '')))
    if (chains.length === 0) {
      host.innerHTML = '<div class="cl-empty"><b>'
        + (picked !== null ? '所选检材还没有事件链' : '还没有事件链') + '</b>'
        + '<span>在「AI 分析」里让 Agent 把线索串成事件（bcp_build_chain），'
        + '事件会以叙事卡的形式出现在这里。</span></div>'
      return
    }
    const ordered = chains.slice().sort((a, b) =>
      String(b.time_start || '').localeCompare(String(a.time_start || '')))
    host.innerHTML = '<div class="ev-board">'
      + '<div class="ev-legend">'
      + '<span class="ev-rel rel-same">同记录</span>指向同一条原始记录'
      + '<span class="ev-rel rel-near">同时段</span>相距一小时以内'
      + '<span class="ev-rel rel-after">后续</span>只表示时间先后，不代表因果'
      + '</div><div class="ev-grid">' + ordered.map(evCardHtml).join('') + '</div></div>'
    markClaims(host)
    hydrateChains(ordered)
  }

  const WEEKDAY = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

  /** 'YYYY-MM-DD' → '周一'；日期不合法时返回空串（宁可不显示也不编）。 */
  function weekdayOf(day) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(day || ''))) return ''
    const at = new Date(String(day) + 'T00:00:00')
    return Number.isNaN(at.getTime()) ? '' : WEEKDAY[at.getDay()]
  }

  /**
   * 时间线一行。`inner` = 当日分组里的明细行：组头已经写了日期，这里只留时分。
   * 单事件的日子没有组头，必须自己带年月日——只写「01:38」根本看不出是哪天
   * （用户反馈），而且 time_start 只有日期没有时分时（如 2026-02-15）会渲染成空白。
   */
  function tlRow(chain, inner) {
    const start = String(chain.time_start || '')
    const day = start.slice(0, 10)
    const clock = start.slice(11, 16) || '全天'
    const week = weekdayOf(day)
    const when = inner
      ? '<div class="tl-when"><b>' + esc(clock) + '</b></div>'
      : '<div class="tl-when"><b>' + esc(day) + '</b><span>'
        + esc((week ? week + ' · ' : '') + clock) + '</span></div>'
    const clueCount = chain.clue_count != null ? chain.clue_count : (chain.clue_ids || []).length
    const span = String(chain.time_end || '').slice(0, 16)
    return '<div class="tl-row' + (inner ? ' tl-row-inner' : '') + '" data-chain="' + esc(chain.chain_id) + '" data-tl-toggle="1">'
      + when
      + '<div class="tl-dot"></div>'
      + '<div class="tl-body">'
      + '<div class="tl-title">' + esc(chain.title || '未命名事件') + '</div>'
      + (chain.summary ? '<div class="tl-summary">' + esc(String(chain.summary).slice(0, 120)) + '</div>' : '')
      + '<div class="tl-meta">' + clueCount + ' 条线索 · '
      + ((chain.nodes || []).length) + ' 个节点'
      + (span && span !== start.slice(0, 16) ? ' · 持续至 ' + esc(span) : '')
      + ' · <span class="tl-hint">点击展开脉络</span>'
      + '</div>'
      + '</div></div>'
  }

  /** 时间线视图：双层——链级主轴（默认）+ 展开后的线索级节点。 */
  /* ── 资金流水标签页：预警研判台（11.07 终版：台账退场——数据页「支付交易
     记录」已有全量流水，资金页只保留预警 + 溯源 + 划词落查三类研判增量） ── */

  /** 首切 money 时逐包扫预警（11.07 按需两段之一）：
   *  台账退场后研判态只读预警，明细（money API）不再陪跑——按需两段加载：
   *  ①预警段：毫秒级确定性规则，进 tab 即扫；
   *  ②明细段（ensureMoneyDetail）：仅划词落查/预警聚焦时拉取。 */
  function ensureMoney() {
    // 划词落查词可能在明细加载后才到达（用户先看过资金页再回数据页划词）：
    // 消费到新词必须丢弃已加载的未过滤包，按 cp 重拉——否则落查标题下挂着
    // 全量数据，过滤是假的（11.07 实测坑）。
    const hadCp = String(state.moneyCounterparty || '')
    consumeMoneyQ()
    if (String(state.moneyCounterparty || '') !== hadCp
      && Object.keys(state.money.byTask).length > 0) {
      state.money = { loading: false, error: '', byTask: {}, anomaly: {}, detail: 'idle', anomalyOnly: true, focusModel: '' }
    }
    if (state.money.loading || Object.keys(state.money.anomaly || {}).length > 0) return
    if (state.tasks.length === 0) {
      // 无检材：放一个空 anomaly 哨兵（键存在=已扫过），研判态直接空态卡。
      state.money.anomaly.__empty = { alerts: [] }
      return
    }
    state.money.loading = true
    renderMoneyTab()
    // 每包独立扫（模型按包内 owner 视角判定方向，跨包会互相污染）。
    // 预警是确定性规则（毫秒级）；台账退场后这一步就是资金页全部的读取成本。
    Promise.all(state.tasks.map((task) =>
      api('anomaly', { task: task.task_id })
        .then((data) => { state.money.anomaly[task.task_id] = data })
        .catch(() => { state.money.anomaly[task.task_id] = null }))
    ).then(() => {
      state.money.loading = false
    }).finally(() => {
      renderMoneyTab()
      // 划词落查词在预警扫描期间已就位（或聚焦残留）：明细视图是当前形态，
      // 扫完预警顺手把明细也拉了，别让用户盯着一张空表。
      if (state.moneyCounterparty || state.money.focusModel) ensureMoneyDetail()
    })
  }

  /** 明细段按需拉取（按需两段之二）：仅在落查/聚焦视图需要明细行时调用。
   *  跟随来源检材筛选与对手方过滤；拉完由调用方 renderTab 渲染。 */
  function ensureMoneyDetail() {
    if (state.money.detail === 'loading' || state.money.detail === 'ready') return
    if (state.tasks.length === 0) {
      state.money.byTask.__empty = { owner: '', rows: [], total_extracted: 0, total_matched: 0,
        total_in: 0, total_out: 0, top_counterparties: [], truncated: false, notes: '' }
      state.money.detail = 'ready'
      return
    }
    state.money.detail = 'loading'
    const cp = state.moneyCounterparty || ''
    const picked = pickedTaskIds()
    const wanted = state.tasks.filter((task) => picked === null || picked.has(task.task_id))
    // 每包过滤后拉取（cp 落查态桥侧过滤；聚焦态不过滤拿全量明细再前端配 rid）。
    Promise.all(wanted.map((task) =>
      api('money', { task: task.task_id, ...(cp.length > 0 ? { counterparty: cp } : {}) })
        .then((data) => { state.money.byTask[task.task_id] = data })
        .catch((error) => { state.money.byTask[task.task_id] = { __error: String(error && error.message || error) } }))
    ).then(() => {
      state.money.detail = 'ready'
    }).finally(() => renderTab())
  }

  /** 聚合全部检材的流水。汇总（收支总额/笔数/Top 对手方）直接累加桥侧返回的
   *  全量口径字段——桥在过滤后、截断前算好 total_in/total_out/total_matched/
   *  top_counterparties，逐笔 rows 只是每包前 120 条的展示切片；若在前端从
   *  rows 重算汇总，总览条会变成「截断小计」，与明细表对不上数。方向归边已在
   *  桥内按各包 owner 判定（多包串并各包 owner 不同，互不串包），前端不再
   *  重复判向。 */
  function moneyAgg() {
    const picked = pickedTaskIds()
    const rows = []
    let owner = ''
    let totalIn = 0
    let totalOut = 0
    let count = 0
    const counterRank = new Map()
    // 预警联动：收集当前视图内命中模型的 rid → 模型名集合（逐笔表标红点/
    // 只看异常/单模型聚焦三用）。同一行被多个模型命中时全部保留。
    const hitRids = new Map()   // rid -> [模型 label, ...]
    let alertCount = 0
    for (const [taskId, anomaly] of Object.entries(state.money.anomaly || {})) {
      if (!anomaly || !Array.isArray(anomaly.alerts)) continue
      if (picked !== null && !picked.has(taskId)) continue
      for (const alert of anomaly.alerts) {
        alertCount += 1
        for (const rid of (alert.rids || [])) {
          const key = String(rid)
          const labels = hitRids.get(key) || []
          if (labels.indexOf(String(alert.label || '')) < 0) labels.push(String(alert.label || ''))
          hitRids.set(key, labels)
        }
      }
    }
    for (const [taskId, data] of Object.entries(state.money.byTask)) {
      if (!data || data.__error) continue
      // 来源检材筛选（四 tab 共享）：不在所选集合的包整包跳过，汇总随之收缩。
      if (picked !== null && !picked.has(taskId)) continue
      const taskOwner = String(data.owner || '')
      if (!owner && taskOwner) owner = taskOwner
      totalIn += moneyNum(data.total_in)
      totalOut += moneyNum(data.total_out)
      count += moneyNum(data.total_matched)
      for (const cp of (data.top_counterparties || [])) {
        const name = String(cp.name || '').trim()
        if (name.length > 0) counterRank.set(name, (counterRank.get(name) || 0) + moneyNum(cp.amount))
      }
      for (const row of (data.rows || [])) rows.push({ ...row, _task: taskId, _owner: taskOwner })
    }
    const top = Array.from(counterRank.entries()).sort((a, b) => b[1] - a[1]).slice(0, 10)
    return { rows, owner, totalIn, totalOut, count, top, hitRids, alertCount }
  }

  function moneyNum(value) {
    const n = parseFloat(String(value === undefined || value === null ? '' : value).replace(/,/g, ''))
    return Number.isFinite(n) ? n : 0
  }

  /** 金额显示：千分位两位小数；金额列颜色收红支绿（A股口径）。 */
  function moneyFmt(n) {
    return n.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  }

  function renderMoneyTab() {
    ensureMoney()
    const host = qs('#clMoney')
    // 按需两段：①预警扫描中；②明细拉取中（仅在落查/聚焦视图出现）。
    if (state.money.loading) {
      host.innerHTML = '<div class="cl-wait"><span class="cl-spin"></span>正在扫描资金异常预警…</div>'
      return
    }
    const inDetailView = Boolean(state.moneyCounterparty || state.money.focusModel)
    // 按需闭合（渲染入口兜底）：明细视图但明细还没拉过（detail==='idle'）时
    // 同步触发拉取——覆盖「预警已扫完、ensureMoney 早退」后 moneyQ 才到达等
    // 所有时序；ensureMoneyDetail 同步置 loading，下一行立即走加载态。
    if (inDetailView && state.money.detail === 'idle') ensureMoneyDetail()
    if (inDetailView && state.money.detail === 'loading') {
      host.innerHTML = moneyAlertHtml()
        + '<div class="cl-wait"><span class="cl-spin"></span>正在提取相关流水明细…</div>'
      return
    }
    // 明细读取失败（只在落查/聚焦视图才可能暴露）。
    const errorTasks = Object.entries(state.money.byTask).filter(([, d]) => d && d.__error)
    if (inDetailView
      && state.money.detail === 'ready'
      && errorTasks.length === Object.keys(state.money.byTask).length
      && errorTasks.length > 0) {
      host.innerHTML = moneyAlertHtml() + '<div class="cl-empty"><b>资金流水读取失败</b>'
        + '<span>' + esc(String(errorTasks[0][1].__error)) + '</span>'
        + '<button class="cl-btn" type="button" data-act="money-retry">重试</button></div>'
      return
    }
    const agg = moneyAgg()
    // 部分包失败不挡展示，但必须交代：明细少了一个包，复核者要对得上数。
    const failNames = Object.entries(state.money.byTask)
      .filter(([taskId, data]) => data && data.__error)
      .map(([taskId]) => {
        const task = state.tasks.find((item) => item.task_id === taskId)
        return task ? (task.archive_name || taskId) : taskId
      })
    const partialWarn = failNames.length > 0 && state.money.detail === 'ready'
      ? '<div class="mo-note-warn">⚠ ' + esc(String(failNames.length))
        + ' 份检材的资金流水读取失败：' + esc(failNames.slice(0, 4).join('、'))
        + (failNames.length > 4 ? ' 等' : '') + '——明细不含这些包'
        + '<button class="cl-mini" type="button" data-act="money-retry">重试</button></div>'
      : ''
    // 研判态永远可渲染（预警区/空态卡）；明细视图在明细就绪后才渲染表。
    const detailPending = inDetailView && state.money.detail !== 'ready'
    if (!detailPending && inDetailView && agg.rows.length === 0) {
      // 明细空态也要交代过滤态：带着对手方过滤却显示「没有流水」，用户分不清
      // 是真没流水还是过滤滤没了——给出清除过滤的出口。
      host.innerHTML = partialWarn + moneyAlertHtml() + '<div class="cl-empty"><b>'
        + (state.moneyCounterparty
          ? '「' + esc(state.moneyCounterparty.slice(0, 16)) + '」名下没有提取到资金流水'
          : '没有提取到资金流水')
        + '</b><span>引擎按支付/转账模块 SQL 口径提取（不含聊天文本里的泛金额）；'
        + '可到「AI 分析」用资金工具深挖。</span>'
        + (state.moneyCounterparty
          ? '<button class="cl-btn" type="button" data-act="money-clear-cp">清除对手方过滤</button>'
          : '')
        + '</div>'
      return
    }
    host.innerHTML = partialWarn + moneyTabHtml(agg)
  }

  /** 资金异常预警条（分层披露，可读性铁律）：
   *  第一层=红横幅一句话（引擎 summary 原文）；第二层=逐模型叙述卡
   *  （title+叙事，模板生成非 AI 编）；第三层=<details> 折叠的证据明细，
   *  每行带「溯源」按钮点回原始记录。无预警不渲染任何东西。 */
  function moneyAlertHtml() {
    const picked = pickedTaskIds()
    const alerts = []
    for (const [taskId, data] of Object.entries(state.money.anomaly || {})) {
      if (!data || !Array.isArray(data.alerts)) continue
      // 跟随来源检材筛选：被筛掉的包的预警不能吓唬人。
      if (picked !== null && !picked.has(taskId)) continue
      for (const alert of data.alerts) alerts.push({ ...alert, _task: taskId })
    }
    if (alerts.length === 0) return ''
    alerts.sort((a, b) => (b.score || 0) - (a.score || 0))
    const taskNameOf = (taskId) => {
      const task = state.tasks.find((item) => item.task_id === taskId)
      return task ? (task.archive_name || taskId) : taskId
    }
    // 单条预警免横幅：横幅与卡片标题一字不差是重复信息（11.07 用户实测反馈）。
    const banner = alerts.length === 1
      ? ''
      : esc('资金预警 ' + alerts.length + ' 项：' + alerts.map((a) => a.label).join('、'))
    const cards = alerts.map((alert, index) => {
      const hits = (alert.hits || []).map((hit) =>
        '<div class="mo-al-hit"><span>' + esc(String(hit.text || '')) + '</span>'
        + (String(hit.rid || '').length > 0
          ? '<button class="cl-mini" type="button" data-mo-open="' + esc(alert._task + ':' + hit.rid)
            + '">溯源</button>'
          : '')
        + '</div>').join('')
      const scoreLabel = '规则强度 ' + (alert.score || 0)
      // 聚焦键用 label（中文，与 hitRids 映射一致；用户看「小额快速过账」
      // 比 model 键 fast_flow 可读）。model 键只供引擎/测试标识。
      const focusBtn = '<button class="cl-mini mo-al-focus" type="button" data-mo-focus="'
        + esc(alert._task + '|' + (alert.label || '')) + '" title="逐笔表只看该模型命中的流水">只看相关流水</button>'
      return '<div class="mo-al-card" data-mo-al="' + index + '">'
        + '<div class="mo-al-head"><span class="mo-al-badge">' + esc(String(alert.label || '')) + '</span>'
        + '<b>' + esc(String(alert.title || '')) + '</b>'
        + '<span class="mo-al-head-r">' + focusBtn
        + '<span class="mo-al-score" title="规则命中强度，仅用于排序，不代表概率">' + scoreLabel + '</span></span></div>'
        + '<p class="mo-al-text">' + esc(String(alert.narrative || '')) + '</p>'
        + (hits.length > 0
          ? '<details class="mo-al-detail"><summary>展开证据明细（' + (alert.hits || []).length + ' 条）</summary>'
            + '<div class="mo-al-hits">' + hits + '</div></details>'
          : '')
        + '</div>'
    }).join('')
    const srcNote = Object.keys(state.money.anomaly || {}).length > 1
      ? '<div class="mo-al-src">预警按检材独立扫描：'
        + Object.entries(state.money.anomaly)
          .filter(([, d]) => d && Array.isArray(d.alerts) && d.alerts.length > 0)
          .map(([taskId, d]) => esc(taskNameOf(taskId)) + '（' + d.alerts.length + ' 项）')
          .join('、') + '</div>'
      : ''
    return '<div class="mo-alerts">'
      + (banner ? '<div class="mo-al-banner" role="alert">🚨 ' + banner + '</div>' : '')
      + cards
      + srcNote
      + '</div>'
  }

  /** 预警研判台两态布局（11.07 终版）：
   *  · 划词落查态（对手方过滤非空）：「搜「词」的转账记录」标题 + 过滤后的
   *    逐笔流水表（含溯源/导出）——搜索场景是台账唯一保留理由；
   *  · 研判态（默认）：只渲染预警区。总览四卡/按月图/Top 对手方/全量逐笔表
   *    整体退场——数据页「支付交易记录」已有全量台账，重复展示对研判无增量。
   *  保留 alertToggle（多模型时预警区下方的「只看相关流水 N / 全部 M」微型
   *  切换）兼容旧回归脚本锚点，点击等价于预警卡按钮。 */
  function moneyTabHtml(agg) {
    const hitRids = agg.hitRids || new Map()
    const focusModel = String(state.money.focusModel || '')
    const cp = String(state.moneyCounterparty || '')
    // 明细视图二态共用一张表：落查态（对手方过滤）与聚焦态（预警卡「只看
    // 相关流水」）。研判态默认不渲染任何台账。
    if (cp || focusModel) {
      const viewRows = focusModel
        ? agg.rows.filter((row) => {
          const labels = hitRids.get(String(row.rid || '')) || []
          return labels.indexOf(focusModel) >= 0
        })
        : agg.rows
      // ── 明细视图：过滤后的逐笔流水（含溯源 + CSV） ──
      const multiTask = Object.keys(state.money.byTask)
        .filter((id) => state.money.byTask[id] && !state.money.byTask[id].__error).length > 1
      const taskNameOf = (taskId) => {
        const task = state.tasks.find((item) => item.task_id === taskId)
        return task ? (task.archive_name || taskId) : taskId
      }
      const bodyRows = viewRows.map((row) => {
        const rowOwner = String(row._owner || '')
        const sent = rowOwner.length > 0 && String(row.sender || '').includes(rowOwner)
        const received = rowOwner.length > 0 && String(row.receiver || '').includes(rowOwner)
        const dirLabel = sent ? '支出' : (received ? '收入' : '不明')
        const dirClass = sent ? 'mo-out-c' : (received ? 'mo-in-c' : '')
        const peer = sent
          ? String(row.receiver || '').slice(0, 22)
          : String(row.sender || '').slice(0, 22)
        const srcName = taskNameOf(row._task)
        const srcCell = multiTask
          ? '<td><button class="cl-mini mo-src" type="button" data-mo-task="' + esc(row._task)
            + '" title="只看这份检材的流水">' + esc(srcName.slice(0, 14)) + '</button></td>'
          : ''
        const hitLabels = hitRids.get(String(row.rid || '')) || []
        const hitCell = hitLabels.length > 0
          ? '<td><span class="mo-hit" title="命中预警模型：' + esc(hitLabels.join('、')) + '">●</span></td>'
          : '<td></td>'
        return '<tr>'
          + '<td class="mo-t">' + esc(String(row.time || '').slice(0, 16)) + '</td>'
          + '<td class="' + dirClass + '">' + dirLabel + '</td>'
          + '<td class="mo-num ' + dirClass + '">' + (sent ? '-' : (received ? '+' : '')) + moneyFmt(moneyNum(row.amount)) + '</td>'
          + '<td>' + esc(peer) + '</td>'
          + srcCell
          + hitCell
          + '<td' + (String(row.status || '').length > 10
            ? ' title="' + esc(String(row.status)) + '"'
            : '') + '>' + esc(String(row.status || '').slice(0, 10)) + '</td>'
          + '<td><button class="cl-mini" type="button" data-mo-open="' + esc(row._task + ':' + row.rid)
          + '">溯源</button></td></tr>'
      }).join('')
      const srcHead = multiTask ? '<th scope="col">来源检材</th>' : ''
      const hitHead = (agg.alertCount || 0) > 0 ? '<th scope="col" title="预警命中">⚠</th>' : ''
      const cutShort = agg.rows.length >= agg.count
        ? '<span class="mo-row-count">' + viewRows.length + ' 笔</span>'
        : '<span class="mo-row-count" title="明细每包最多展示前 120 笔，汇总为全量口径">明细 ' + viewRows.length + ' / 全量 ' + agg.count + ' 笔</span>'
      // 退出出口：落查态清对手方词，聚焦态退出回研判态（alerts 分支会清 focusModel）。
      const exitBtn = focusModel
        ? '<button class="cl-mini" type="button" data-mo-view="alerts" title="回到预警研判视图">退出聚焦</button>'
        : '<button class="cl-mini" type="button" data-act="money-clear-cp">清除过滤</button>'
      const title = focusModel
        ? '聚焦「' + esc(focusModel.slice(0, 14)) + '」命中的流水'
        : '搜「' + esc(cp.slice(0, 20)) + '」的转账记录'
      // 空态行 colspan 跟随实际列数（多包 + 有预警时是 8，单包无预警时是 6）。
      const colN = 6 + (multiTask ? 1 : 0) + ((agg.alertCount || 0) > 0 ? 1 : 0)
      return '<div class="mo-tab">'
        + moneyAlertHtml()
        + '<section class="mo-panel"><div class="mo-panel-h">' + title
        + cutShort
        + exitBtn
        + '<button class="cl-btn" type="button" data-act="money-export">导出 CSV</button></div>'
        + '<div class="mo-scroll"><table class="mo-table"><thead><tr>'
        + '<th scope="col">时间</th><th scope="col">方向</th><th scope="col">金额</th>'
        + '<th scope="col">对手方</th>' + srcHead + hitHead + '<th scope="col">状态</th><th scope="col">操作</th>'
        + '</tr></thead><tbody>' + (bodyRows.length > 0 ? bodyRows
          : '<tr><td colspan="' + colN + '" class="mo-panel-empty">'
            + (focusModel ? '预警模型未命中任何展示明细行（命中记录可能在未展示的分页里）' : '该对手方名下没有命中的流水明细')
            + '</td></tr>')
        + '</tbody></table></div>'
        + '</section>'
        + '</div>'
    }
    // ── 研判态：预警优先，台账退场 ──
    const emptyNote = (agg.alertCount || 0) === 0
      ? '<div class="mo-clear"><b>未触发资金异常预警</b>'
        + '<span>引擎按包内机主视角跑了六类确定性模型（秒进秒出、快进快出、'
        + '分散转入集中转出、夜间大额、金额整形、闭环回流）；'
        + '全量流水请到「数据」页的支付交易记录模块核对。</span></div>'
      : ''
    return '<div class="mo-tab">'
      + moneyAlertHtml()
      + emptyNote
      + '</div>'
  }

  /** 资金流水 CSV（与当前明细视图同口径，按需两段）。
   *  落查态=该对手方全量流水；聚焦态=命中行；研判态（明细未拉）=提示无明细，
   *  台账退场后研判态不再持有流水数据，导出入口只活在明细视图。 */
  function exportMoneyCsv() {
    const inDetailView = Boolean(state.moneyCounterparty || state.money.focusModel)
    if (!inDetailView || state.money.detail !== 'ready') {
      toast('请先进入「只看相关流水」或划词落查明细视图后再导出')
      return
    }
    const agg = moneyAgg()
    if (agg.rows.length === 0) {
      toast('没有可导出的资金流水')
      return
    }
    const hitRids = agg.hitRids || new Map()
    const cp = String(state.moneyCounterparty || '')
    const focusModel = String(state.money.focusModel || '')
    const onlyAlerts = !cp && Boolean(focusModel)
    const rows = onlyAlerts
      ? agg.rows.filter((row) => {
        const labels = hitRids.get(String(row.rid || '')) || []
        return focusModel ? labels.indexOf(focusModel) >= 0 : labels.length > 0
      })
      : agg.rows
    if (rows.length === 0) {
      toast('当前筛选无可导出的流水')
      return
    }
    const head = ['序号', '时间', '方向', '金额', '对手方', '状态', '来源检材', '预警命中', '记录ID']
    const cell = csvCell
    const lines = [head.map(cell).join(',')]
    rows.forEach((row, index) => {
      const rowOwner = String(row._owner || '')
      const sent = rowOwner.length > 0 && String(row.sender || '').includes(rowOwner)
      const received = rowOwner.length > 0 && String(row.receiver || '').includes(rowOwner)
      lines.push([
        index + 1,
        String(row.time || ''),
        sent ? '支出' : (received ? '收入' : '不明'),
        String(row.amount || ''),
        sent ? String(row.receiver || '') : String(row.sender || ''),
        String(row.status || ''),
        row._task || '',
        hitRids.get(String(row.rid || '')) || '',
        String(row.rid || ''),
      ].map(cell).join(','))
    })
    const csv = '\ufeff' + lines.join('\r\n')
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = (state.record ? state.record.name : '资金流水')
      + (cp ? '-' + cp.slice(0, 12) + '-转账记录.csv'
        : (onlyAlerts ? '-异常流水.csv' : '-资金流水.csv'))
    document.body.appendChild(link)
    link.click()
    link.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
    toast('已导出 ' + rows.length + ' 笔流水' + (cp ? '（' + cp.slice(0, 12) + '）' : (onlyAlerts ? '（异常命中）' : '')))
  }

  /** 溯源：跳数据页定位到原始记录（复用线索定位同款路由）。
   *  注意交接格式必须与 openRecord 一致——browse 侧 takePendingRecord 按
   *  JSON.parse 解析并读 taskId/recordId 字段，写裸字符串会静默失败。 */
  function openMoneyRecord(payload) {
    const sep = payload.indexOf(':')
    const taskId = payload.slice(0, sep)
    const recordId = payload.slice(sep + 1)
    if (taskId.length === 0 || recordId.length === 0) return
    try {
      sessionStorage.setItem('bcp:pendingRecord', JSON.stringify({
        taskId,
        recordId,
        moduleCode: '',
      }))
    } catch { /* 隐私模式：数据页打开到检材，记录手动找 */ }
    const message = { type: 'bcp:open-analysis', taskId, caseId: state.caseId, recordId }
    if (window.parent !== window) {
      try {
        window.parent.postMessage({ type: 'bcp:open-analysis', taskId, caseId: state.caseId, recordId, moduleCode: '' }, location.origin)
        return
      } catch { /* 退页内跳转 */ }
    }
    void message
    // 阶段二路径化：fallback URL 从 query 形态改为路径形态（router.js 构造）。
    location.href = window.BcpRouter.routeHref('data', {
      caseId: state.caseId.length > 0 ? state.caseId : undefined,
      params: { task: taskId, record: recordId },
    })
  }

  /** 划词落查暂存的对手方词：进入资金标签时消费一次。 */
  function consumeMoneyQ() {
    let word = ''
    try {
      word = localStorage.getItem('bcp:moneyQ') || ''
      if (word.length > 0) localStorage.removeItem('bcp:moneyQ')
    } catch { return }
    if (word.length === 0) return
    state.moneyCounterparty = word
  }

  /* ── 人物画像抽屉 ─────────────────────────────────────────────────────── */

  /** 画像请求代际号：快速连点两个人时，慢回来的旧响应不得覆盖新画像。 */
  let profileSeq = 0

  /** 拉取画像聚合（端点一次带回 node/edges/hours/money/clues 五路）。 */
  function openProfile(who) {
    const name = String(who || '').trim()
    if (name.length === 0 || state.tasks.length === 0) return
    const seq = ++profileSeq
    // 关闭时把焦点归还给触发元素（键盘用户开抽屉后焦点落回 pill，不丢位置）
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null
    if (active && active.closest('#clProfile') === null) state.profileTrigger = active
    state.profile = { loading: true, error: '', who: name, data: null }
    renderProfileDrawer()
    api('profile', {
      who: name,
      tasks: state.tasks.map((task) => task.task_id).join(','),
    }).then((data) => {
      if (seq !== profileSeq) return // 用户已改点别人：丢弃过期响应
      state.profile = { loading: false, error: '', who: name, data }
    }).catch((error) => {
      if (seq !== profileSeq) return
      state.profile = { loading: false, error: String(error && error.message || error), who: name, data: null }
    }).finally(() => {
      if (seq !== profileSeq) return
      renderProfileDrawer()
    })
  }

  function closeProfile() {
    // 作废在途请求：慢网下点关闭/Esc 后，响应回来若 seq 仍相等，finally 会
    // 重绘抽屉并重新加 show——抽屉「自己弹回来」。代际号一并解决焦点在搜索
    // 框按 Esc 时 input 原生清空叠加 reset state 的副作用。
    profileSeq++
    state.profile = { loading: false, error: '', who: '', data: null }
    const drawer = qs('#clProfile')
    if (drawer) drawer.classList.remove('show')
    // 焦点归还：抽屉开着时焦点在其内部（可能已被 innerHTML 清掉），回到触发 pill
    const trigger = state.profileTrigger
    state.profileTrigger = null
    if (trigger && trigger.isConnected) trigger.focus()
  }

  /** 抽屉五段：基本属性 / 关系网 / 资金往来 / 活跃时段 / 涉及线索。 */
  function renderProfileDrawer() {
    let drawer = qs('#clProfile')
    if (drawer === null) {
      drawer = document.createElement('div')
      drawer.id = 'clProfile'
      drawer.className = 'pf-drawer'
      document.body.appendChild(drawer)
    }
    const { loading, error, who, data } = state.profile
    if (loading) {
      drawer.classList.add('show')
      drawer.innerHTML = '<div class="pf-mask" data-act="profile-close"></div>'
        + '<div class="pf-panel" role="dialog" aria-modal="true" aria-label="人物画像"><div class="pf-head"><h2>人物画像</h2>'
        + '<button class="cl-btn" type="button" data-act="profile-close">关闭</button></div>'
        + '<div class="pf-body"><div class="cl-wait"><span class="cl-spin"></span>正在汇聚「'
        + esc(who) + '」的全库画像…</div></div></div>'
      const btn = drawer.querySelector('.pf-head button')
      if (btn) btn.focus()
      return
    }
    if (error.length > 0) {
      drawer.classList.add('show')
      drawer.innerHTML = '<div class="pf-mask" data-act="profile-close"></div>'
        + '<div class="pf-panel" role="dialog" aria-modal="true" aria-label="人物画像"><div class="pf-head"><h2>人物画像</h2>'
        + '<button class="cl-btn" type="button" data-act="profile-close">关闭</button></div>'
        + '<div class="pf-body"><div class="cl-empty"><b>画像读取失败</b><span>' + esc(error) + '</span>'
        + '<button class="cl-btn" type="button" data-act="profile-retry">重试</button></div></div></div>'
      const btn = drawer.querySelector('.pf-head button')
      if (btn) btn.focus()
      return
    }
    if (data === null) {
      drawer.classList.remove('show')
      return
    }
    drawer.classList.add('show')
    drawer.innerHTML = '<div class="pf-mask" data-act="profile-close"></div>'
      + '<div class="pf-panel" role="dialog" aria-modal="true" aria-label="人物画像"><div class="pf-head"><h2>' + esc(data.who) + ' · 人物画像</h2>'
      + '<button class="cl-btn" type="button" data-act="profile-close">关闭</button></div>'
      + '<div class="pf-body">' + profileBodyHtml(data) + '</div></div>'
    const btn = drawer.querySelector('.pf-head button')
    if (btn) btn.focus()
  }

  function profileBodyHtml(data) {
    const node = data.node
    const alias = node && Array.isArray(node.aliases) ? node.aliases : []
    const tasks = Array.isArray(data.tasks) ? data.tasks : []
    const taskNames = tasks.map((id) => {
      const found = state.tasks.find((task) => task.task_id === id)
      return found ? (found.archive_name || id) : id
    })
    // 段1 基本属性
    const facts = [
      ['线索库主体', node ? '已归并（' + node.clue_count + ' 条线索）' : '未进关系图（线索库无此主体或未建图）'],
      ['身份锚', node && node.anchors.length > 0 ? node.anchors.slice(0, 6).join('、') : '—'],
      ['别名/曾用名', alias.length > 0 ? alias.slice(0, 6).join('、') : '—'],
      ['关系维度', node && Array.isArray(node.kinds) && node.kinds.length > 0 ? node.kinds.join('、') : '—'],
      ['出现检材', taskNames.length > 0 ? taskNames.slice(0, 4).join('、') + (taskNames.length > 4 ? ' 等 ' + taskNames.length + ' 份' : '') : '—'],
    ]
    const factsHtml = facts.map(([k, v]) =>
      '<div class="pf-fact"><span>' + esc(k) + '</span><b>' + esc(String(v)) + '</b></div>').join('')
    // 段2 关系网 Top（端点已按 weight 降序截 12）
    const edges = Array.isArray(data.edges) ? data.edges : []
    const KEY_KIND = { fund: '资金', crime: '涉案', social: '社交', call: '通话', place: '同址', asset: '资产', other: '其他' }
    const otherKeyOf = (edge) => edge.a === (node ? node.key : '') ? edge.b : edge.a
    const edgeRows = edges.map((edge) => {
      const otherKey = otherKeyOf(edge)
      // 邻接名从线索原文反查太贵；关系边本身没带对端 label，端点把全节点
      // 索引放在 node_all 供 O(1) 查名。
      const other = (data.node_all || []).find((item) => item.key === otherKey)
      const name = other ? other.label : otherKey
      return '<div class="pf-rel" data-person="' + esc(String(name)) + '" role="button" tabindex="0"'
        + ' title="点击查看「' + esc(String(name)) + '」的画像">'
        + '<b>' + esc(String(name).slice(0, 16)) + '</b>'
        + '<span class="pf-rel-kind">' + (KEY_KIND[edge.kinds && edge.kinds[0] ? edge.kinds[0] : 'other'] || '其他') + '</span>'
        + '<span>' + esc(String(edge.sample || '').slice(0, 46)) + '</span>'
        + '<i>' + esc(String(edge.weight)) + ' 条</i></div>'
    }).join('')
    const relHtml = edgeRows.length > 0
      ? '<div class="pf-rels">' + edgeRows + '</div>'
      : '<div class="pf-none">关系图里没有以该主体为一端的关系边。</div>'
    // 段3 资金往来（收红支绿；机主名逐包不同，端点带 owner 数组）
    const moneyRows = Array.isArray(data.money && data.money.rows) ? data.money.rows : []
    const owners = Array.isArray(data.money && data.money.owners) ? data.money.owners : []
    let mIn = 0
    let mOut = 0
    const isOut = (row) => owners.some((name) => String(row.sender || '').includes(name))
    const isIn = (row) => owners.some((name) => String(row.receiver || '').includes(name))
    for (const row of moneyRows) {
      const amount = moneyNum(row.amount)
      if (isOut(row)) mOut += amount
      else if (isIn(row)) mIn += amount
    }
    const moneyHtml = moneyRows.length > 0
      ? '<div class="pf-money-sum">'
        + '<span class="mo-in-c">收 ' + moneyFmt(mIn) + '</span>'
        + '<span class="mo-out-c">支 ' + moneyFmt(mOut) + '</span>'
        + '<span class="pf-money-n">共 ' + moneyRows.length + ' 笔</span></div>'
        + '<div class="pf-money-rows">' + moneyRows.slice(0, 8).map((row) =>
          '<div class="pf-money-row"><span class="mo-in-c">' + esc(String(row.time || '').slice(0, 16)) + '</span>'
          + '<span>' + esc(String(row.sender || '').slice(0, 14)) + ' → ' + esc(String(row.receiver || '').slice(0, 14)) + '</span>'
          + '<b class="' + (isOut(row) ? 'mo-out-c' : 'mo-in-c') + '">'
          + moneyFmt(moneyNum(row.amount)) + '</b></div>').join('') + '</div>'
      : '<div class="pf-none">资金流水里没有该人名参与的转账（SQL 口径：支付/转账模块）。</div>'
    // 单包读取失败不静默：失败包的名字要亮出来（其余包照常展示）。
    const moneyErrors = Array.isArray(data.money && data.money.errors) ? data.money.errors : []
    const moneyErrHtml = moneyErrors.length > 0
      ? '<div class="pf-none" style="color:#b45309">⚠ ' + moneyErrors.length
        + ' 份检材的资金读取失败：' + esc(moneyErrors.map((item) => item.task).join('、')) + '</div>'
      : ''
    // 段4 活跃时段 24 根 mini 直方（hour 桶 key=HH）
    const hours = new Array(24).fill(0)
    for (const bucket of ((data.hours && data.hours.buckets) || [])) {
      const hour = /^\d{2}$/.test(String(bucket.key)) ? parseInt(bucket.key, 10) : -1
      if (hour >= 0 && hour < 24) hours[hour] = bucket.count
    }
    const hourMax = Math.max(1, ...hours)
    const hourBars = hours.map((count, hour) =>
      '<i class="pf-hour" style="height:' + Math.round(count / hourMax * 42) + 'px"'
      + ' title="' + hour + ' 时：' + count + ' 条"></i>').join('')
    const hoursTotal = hours.reduce((sum, count) => sum + count, 0)
    const hoursHtml = hoursTotal > 0
      ? '<div class="pf-hours">' + hourBars + '</div>'
        + '<div class="pf-hours-note">全库正文命中「' + esc(data.who) + '」' + hoursTotal
        + ' 条；峰值 ' + hours.indexOf(Math.max(...hours)) + ' 时</div>'
      : '<div class="pf-none">按人名检索原文没有时间分布（此人名未在正文命中或记录缺时间）。</div>'
    // 段5 涉及线索（GraphClue 投影：type/evidence/narrative/grade）
    const clues = Array.isArray(data.clues) ? data.clues : []
    // 「还有 N 条」以节点 clue_count（归并后的真实总数）为准——返回的 clues
    // 已被端点截 20，拿 clues.length 相减只能算出「截掉的」，不是库里剩的。
    const totalClues = node && typeof node.clue_count === 'number' ? node.clue_count : clues.length
    const moreCount = Math.max(0, totalClues - clues.slice(0, 12).length)
    const clueHtml = clues.length > 0
      ? clues.slice(0, 12).map((clue) =>
        '<div class="pf-clue"><div class="pf-clue-head"><b>' + esc(String(clue.type || '线索')) + '</b>'
        + '<span>' + esc(String(clue.grade || clue.direction || '')) + '</span></div>'
        + '<p>' + esc(String(clue.narrative || clue.evidence || '').slice(0, 120)) + '</p></div>').join('')
        + (moreCount > 0 ? '<div class="pf-none">该主体共 ' + totalClues + ' 条线索，还有 '
          + moreCount + ' 条——到线索列表按人名搜索查看。</div>' : '')
      : '<div class="pf-none">关系图节点没有给出该主体的线索引用。</div>'
    return '<section class="pf-sec"><div class="pf-sec-h">基本属性</div>'
      + '<div class="pf-facts">' + factsHtml + '</div></section>'
      + '<section class="pf-sec"><div class="pf-sec-h">关系网</div>' + relHtml + '</section>'
      + '<section class="pf-sec"><div class="pf-sec-h">资金往来</div>' + moneyHtml + moneyErrHtml + '</section>'
      + '<section class="pf-sec"><div class="pf-sec-h">活跃时段</div>' + hoursHtml + '</section>'
      + '<section class="pf-sec"><div class="pf-sec-h">涉及线索</div>' + clueHtml + '</section>'
  }

  function renderTimeline() {    const host = qs('#clTimeline')
    const picked = pickedTaskIds()
    const chains = picked === null
      ? (state.chains || []).slice()
      : (state.chains || []).filter((chain) => picked.has(String(chain._task || '')))
    const dated = chains.filter((c) => (c.time_start || '').length > 0)
      .sort((a, b) => String(a.time_start).localeCompare(String(b.time_start)))
    const undated = chains.filter((c) => !(c.time_start || '').length > 0)
    if (dated.length === 0 && undated.length === 0) {
      host.innerHTML = '<div class="cl-empty"><b>没有可排布的事件</b>'
        + '<span>事件链建成后按时间起点自动上轴。</span></div>'
      return
    }
    // 同日聚合：同一天的多条链折叠为一个日期组（默认收起只显示计数，
    // 点组头展开当日明细）——时间线不再被同日多链拉长。
    const byDay = new Map()
    for (const chain of dated) {
      const day = String(chain.time_start).slice(0, 10)
      if (!byDay.has(day)) byDay.set(day, [])
      byDay.get(day).push(chain)
    }
    const rows = []
    for (const [day, list] of byDay) {
      const groupHtml = list.map((chain) => tlRow(chain, true)).join('')
      if (list.length === 1) {
        rows.push(tlRow(list[0], false))
        continue
      }
      rows.push(
        '<div class="tl-day-group">'
        + '<div class="tl-day-head" data-day="' + esc(day) + '">'
        + '<div class="tl-when"><b>' + esc(day) + '</b><span>'
        + esc(weekdayOf(day) + (weekdayOf(day) ? ' · ' : '') + list.length + ' 个事件') + '</span></div>'
        + '<div class="tl-dot tl-dot-group"></div>'
        + '<div class="tl-body"><div class="tl-title">'
        + esc(list.map(c => c.title || '未命名').slice(0, 2).join('；'))
        + (list.length > 2 ? ' 等 ' + list.length + ' 件' : '')
        + '</div><div class="tl-meta">点击展开当日 ' + list.length + ' 个事件</div></div>'
        + '</div>'
        + '<div class="tl-day-body" style="display:none">' + groupHtml + '</div>'
        + '</div>')
    }
    const undatedHtml = undated.length > 0
      ? '<div class="tl-undated"><b>未定期事件（' + undated.length + '）</b>'
        + undated.map((chain) => '<div class="tl-row tl-row-flat" data-chain="' + esc(chain.chain_id) + '" data-tl-toggle="1">'
          + '<div class="tl-body"><div class="tl-title">' + esc(chain.title || '未命名事件') + '</div>'
          + '<div class="tl-meta">' + (chain.clue_count != null ? chain.clue_count : (chain.clue_ids || []).length) + ' 条线索 · <span class="tl-hint">点击展开脉络</span></div></div></div>').join('')
        + '</div>'
      : ''
    host.innerHTML = '<div class="tl-axis">' + rows.join('') + '</div>' + undatedHtml
    // 同日组折叠交互：点组头切换当日明细显隐。
    for (const headEl of host.querySelectorAll('.tl-day-head')) {
      headEl.addEventListener('click', () => {
        const group = headEl.closest('.tl-day-group')
        if (group === null) return
        const body = group.querySelector('.tl-day-body')
        if (body === null) return
        const open = body.style.display !== 'none'
        body.style.display = open ? 'none' : ''
      })
    }
  }

  /* ── 引用对话小窗（11.11）：点事件链的原文引用 → 右侧滑出完整对话 ──────
   * quote → 线索 → record 的反查是确定性的（去空白子串匹配，入库闸门保证
   * quote 逐字出自线索原文），零 LLM；会话坐标走 chatLocate，消息窗口走
   * chatTimeline（jump_id 翻页定位），AI 摘要走 chat-summary（按需触发）。
   * 抽屉骨架与人物画像共用形态（遮罩/代际号防串/Esc/焦点归还）。 */

  /** 去空白归一：入库闸门 _clean_stages 的同款口径，两侧一致才匹配得上。 */
  function normQuote(text) {
    return String(text || '').split(/\s+/u).filter(Boolean).join('')
  }

  /** quote 反查目标记录：在本节点的线索集里找 evidence 含 quote 的那条，
   * 返回 {clue, recordId}；反查不到（旧链/非聊天）返回 null，引用块不可点。 */
  function quoteRefTarget(chain, group, ref) {
    const nq = normQuote(ref.quote)
    if (nq.length < 4) return null
    const rows = Array.isArray(group.rows) ? group.rows : []
    // 优先在本阶段 rows 里找（渲染上下文就是它）；没有再扫全链（阶段分组
    // 可能挪过线索）。多条命中取第一处——quote 长到能做逐字摘录时基本唯一。
    const pools = [rows, chainClues(chain)]
    for (const pool of pools) {
      for (const clue of pool) {
        const ev = normQuote(clue.evidence)
        if (ev.length > 0 && ev.indexOf(nq) >= 0) {
          const refs = Array.isArray(clue.record_ids) ? clue.record_ids : []
          if (refs.length > 0) return { clue, recordId: refs[0] }
        }
      }
    }
    return null
  }

  /** 小窗状态：{seq, phase, quote, note, chain, locate, msgs, total, offset,
   * anchorId, sum, page}。seq 代际号防快速连点串数据（同画像抽屉）。 */
  let quoteSeq = 0
  let quoteTrigger = null

  function closeQuotePane() {
    quoteSeq++
    state.quotePane = null
    const drawer = qs('#clQuotePane')
    if (drawer) drawer.classList.remove('show')
    const trigger = quoteTrigger
    quoteTrigger = null
    if (trigger && trigger.isConnected) trigger.focus()
  }

  /** 点击引用块的入口（事件链/时间线的原话印证）：quote 反查 → 直入口。
   *  反查不到目标时 toast（旧链或引用已失效），不打扰小窗。
   *  线索常绑多条记录（整段对话弧线），record_ids[0] 未必是引文所在那条
   *  （实测引文在第 4 条、[0] 是平台合规提示）——先用记录摘要挑出正文
   *  真正含引文的记录再开窗，摘要读不到才退回 refs[0]。 */
  async function openQuotePane(chain, group, ref) {
    const target = quoteRefTarget(chain, group, ref)
    if (target === null) {
      toast('这段引用暂时定位不到原始记录（旧链或引用已失效）')
      return
    }
    const clue = target.clue
    const refs = Array.isArray(clue.record_ids) ? clue.record_ids : []
    let recordId = target.recordId
    const nq = normQuote(ref.quote)
    if (refs.length > 1 && nq.length >= 4) {
      try {
        const payload = await api('recordSummaries', {
          task: clue.task_id || chain._task || '',
          ids: refs.slice(0, 60).join(','),
        })
        const summaries = (payload && payload.summaries) || {}
        const hit = refs.find((rid) => {
          const brief = summaries[rid]
          return brief && normQuote(brief.excerpt).indexOf(nq) >= 0
        })
        if (hit) recordId = hit
      } catch {
        // 摘要读不到不是错误：退回 refs[0]，小窗本身照常打开。
      }
    }
    openRecordPane(clue.task_id || chain._task || '', recordId, {
      quote: String(ref.quote || ''),
      note: String(ref.note || ''),
    })
  }

  /**
   * 小窗直入口（11.11 扩展）：任意记录 id 直接开侧边窗。
   * 聊天记录（020500/020600）→ 完整对话 + AI 摘要；其他模块 → 记录字段表
   * （复用 locate 端点，browse 页记录抽屉同款数据源）。线索列表的原始记录
   * 卡、事件链/时间线的引用块都走这里——一条链路两种形态，负载不变。
   */
  function openRecordPane(taskId, recordId, ref) {
    const seq = ++quoteSeq
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null
    if (active && active.closest('#clQuotePane') === null) quoteTrigger = active
    state.quotePane = {
      seq,
      phase: 'locating',
      quote: String((ref && ref.quote) || ''),
      note: String((ref && ref.note) || ''),
      chainTask: taskId,
      chainTitle: '',
      clueId: (ref && ref.clueId) || null,
      recordId,
      locate: null,
      fields: null,
      msgs: [],
      total: 0,
      offset: 0,
      anchorId: '',
      page: 1,
      pages: 1,
      sum: null,
      error: '',
    }
    renderQuotePane()
    api('chatLocate', { task: state.quotePane.chainTask, record: recordId })
      .then((locate) => {
        if (seq !== quoteSeq) return
        state.quotePane.locate = locate
        if (locate && locate.chat === true) {
          state.quotePane.phase = 'loading'
          renderQuotePane()
          void loadQuoteMessages(seq, 1, recordId)
        } else {
          // 非聊天：拉记录字段表在侧边窗内直接展示（不再只是「去数据浏览看」）。
          state.quotePane.phase = 'record'
          renderQuotePane()
          void loadRecordFields(seq)
        }
      })
      .catch((error) => {
        if (seq !== quoteSeq) return
        state.quotePane.phase = 'error'
        state.quotePane.error = String(error && error.message || error)
        renderQuotePane()
      })
  }

  /** 非聊天记录的字段表：locate 端点（browse 记录抽屉同款），只读展示。 */
  async function loadRecordFields(seq) {
    const pane = state.quotePane
    if (pane === null || pane.seq !== seq) return
    try {
      const detail = await api('locate', { task: pane.chainTask, record: pane.recordId })
      if (seq !== quoteSeq) return
      pane.fields = detail || null
      renderQuotePane()
    } catch {
      // 字段表拉不到不是错误：降级态还留着「在数据浏览中打开」的出路。
    }
  }

  /** 拉一页消息（页码从 1 起；jumpRecord=记录 id 时交 chatTimeline 翻页定位）。 */
  async function loadQuoteMessages(seq, page, jumpRecord) {
    const pane = state.quotePane
    if (pane === null || pane.seq !== seq || pane.locate === null) return
    const loc = pane.locate
    const limit = 60
    pane.phase = 'loading'
    renderQuotePane()
    try {
      const data = await api('chatTimeline', {
        task: pane.chainTask,
        app: loc.app_code || '',
        module: loc.module_code || '',
        peer: loc.peer_account || '',
        owner: loc.owner_account || '',
        limit,
        offset: Math.max(0, (page - 1) * limit),
        ...(jumpRecord ? { jumpId: jumpRecord } : {}),
      })
      if (seq !== quoteSeq) return
      pane.phase = 'ready'
      pane.msgs = data.messages || []
      pane.total = Number(data.total) || 0
      pane.offset = Number(data.offset) || 0
      pane.anchorId = String(data.anchor_id || jumpRecord || '')
      pane.page = Math.floor(pane.offset / limit) + 1
      pane.pages = Math.max(1, Math.ceil(pane.total / limit))
      renderQuotePane()
      // 目标消息滚到窗口中间并高亮（browse 页 focusChatAnchor 的同款做法，
      // 但滚动容器是小窗自己的 .qp-msgs，不动外层页面）。
      // 高亮优先级：正文真正含引文的消息 > jumpId 锚点记录——引用块点开时
      // 用户要的是「这句话在哪」，锚点只是兜底。
      window.requestAnimationFrame(() => {
        const box = qs('#clQuotePane .qp-msgs')
        if (box === null) return
        const anchor = pane.anchorId.length > 0
          ? box.querySelector('.qp-bubble[data-record="' + pane.anchorId.replace(/"/g, '\\"') + '"]')
          : null
        const row = anchor ? anchor.closest('.qp-msg') : null
        const nq = normQuote(pane.quote)
        let quoteRow = null
        if (nq.length >= 4) {
          for (const bubble of box.querySelectorAll('.qp-bubble')) {
            if (normQuote(bubble.textContent).indexOf(nq) >= 0) {
              quoteRow = bubble.closest('.qp-msg')
              break
            }
          }
        }
        const target = quoteRow || row
        if (target) target.classList.add('is-hit')
        if (target) {
          const rect = target.getBoundingClientRect()
          const frame = box.getBoundingClientRect()
          box.scrollTop = Math.max(0, box.scrollTop + (rect.top - frame.top)
            - (box.clientHeight - rect.height) / 2)
        } else {
          box.scrollTop = 0
        }
      })
    } catch (error) {
      if (seq !== quoteSeq) return
      pane.phase = 'error'
      pane.error = String(error && error.message || error)
      renderQuotePane()
    }
  }

  /** 会话 AI 摘要（按需触发：v4-flash 首次 10~15 秒，不做自动）。 */
  async function fetchQuoteSummary(refresh) {
    const pane = state.quotePane
    if (pane === null || pane.locate === null || pane.locate.chat !== true) return
    const loc = pane.locate
    const key = pane.seq + ':' + pane.chainTask + ':' + pane.recordId
    pane.sum = { key, phase: 'loading', text: '', meta: null }
    renderQuotePane()
    try {
      const out = await api('chat-summary', {}, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          task: pane.chainTask, app: loc.app_code || '', module: loc.module_code || '',
          peer: loc.peer_account || '', owner: loc.owner_account || '', refresh: refresh === true,
        }),
      })
      if (state.quotePane === null || state.quotePane.seq !== pane.seq) return
      if (pane.sum.key !== key) return
      if (out && out.empty) pane.sum = { key, phase: 'empty', text: '', meta: null }
      else if (out && out.summary) pane.sum = { key, phase: 'done', text: String(out.summary),
        meta: { model: out.model, elapsed_ms: out.elapsed_ms, cached: out.cached } }
      else pane.sum = { key, phase: 'error', text: String((out && (out.detail || out.error)) || '总结失败'), meta: null }
    } catch (error) {
      if (state.quotePane === null || state.quotePane.seq !== pane.seq) return
      if (pane.sum.key !== key) return
      pane.sum = { key, phase: 'error', text: error instanceof Error ? error.message : String(error), meta: null }
    }
    renderQuotePane()
  }

  /** 会话头（谁、在哪个会话、几点发的——直接回答「是谁在哪发的」）。
   *  引文不再在小窗里重复成紫框（用户反馈）：点的是哪句话，会话里高亮的
   *  那条就是——同一信息出现两遍只会挤占对话空间。 */
  function quoteHeadHtml(pane) {
    const loc = pane.locate
    const convHtml = loc && loc.chat === true
      ? '<div class="qp-conv"><b>' + esc(String(loc.label || loc.peer_account || '')) + '</b>'
        + '<span>' + (loc.kind === 'group' ? '群聊' : '私聊')
        + (loc.app_name ? ' · ' + esc(String(loc.app_name)) : '')
        + ' · 共 ' + Number(loc.msg_count || 0).toLocaleString() + ' 条</span></div>'
      : ''
    return convHtml
  }

  /** 一条消息气泡（browse 页 bubbleHtml 的瘦身版：sender/time/body/方向/撤回）。 */
  function quoteBubbleHtml(message, showName) {
    const sent = message.direction === 'sent'
    const name = sent ? '我' : (message.sender || message.sender_account || '未知')
    const body = String(message.body || '')
    const head = showName
      ? '<b>' + esc(name) + '</b><time>' + esc(String(message.time || '').slice(0, 16)) + '</time>'
      : '<time>' + esc(String(message.time || '').slice(11, 16)) + '</time>'
    return '<div class="qp-msg' + (sent ? ' sent' : '') + (message.deleted ? ' gone' : '') + '">'
      + '<div class="qp-msg-head">' + head + '</div>'
      + '<div class="qp-bubble" data-record="' + esc(String(message.id || '')) + '">'
      + esc(body.slice(0, 600)) + (body.length > 600 ? '…' : '')
      + (message.deleted ? '<span class="qp-gone">已删除</span>' : '')
      + '</div></div>'
  }

  /** 记录字段表（非聊天降级态的正文）：locate 端点返回的 columns+fields
   *  按 browse 记录抽屉同款排版只读展示。fields 未到时返回空串（骨架等它）。 */
  function quoteRecordHtml(pane) {
    const detail = pane.fields
    if (!detail) return ''
    const columns = detail.columns || []
    const fields = (detail.record || {}).fields || {}
    const rows = columns
      .filter((column) => String(fields[column.key] || '').trim().length > 0)
      .map((column) => '<div class="qp-frow"><dt>' + esc(column.label || column.key)
        + '</dt><dd class="mono">' + esc(String(fields[column.key])) + '</dd></div>')
      .join('')
    if (!rows) return '<div class="qp-none">（该记录没有可展示的字段）</div>'
    return '<div class="qp-fields">' + rows + '</div>'
  }

  /** 消息列表（连续同一人只标一次名）+ 翻页器。 */
  function quoteMsgsHtml(pane) {
    if (pane.phase === 'loading') {
      return '<div class="cl-wait"><span class="cl-spin"></span>正在读取会话消息…</div>'
    }
    if (pane.phase === 'error') {
      return '<div class="cl-empty"><b>消息读取失败</b><span>' + esc(pane.error) + '</span></div>'
    }
    if (pane.phase === 'locating') {
      return '<div class="cl-wait"><span class="cl-spin"></span>正在定位原始记录…</div>'
    }
    // 非聊天记录（商品卡/转账/浏览史等）：侧边窗内直接渲染记录字段表，
    // 「在数据浏览中打开」保留为次出口（要编辑/导出/跨记录对照时用）。
    if (pane.phase === 'record') {
      const fieldsHtml = quoteRecordHtml(pane)
      return '<div class="qp-msgs qp-msgs-fields">' + (fieldsHtml
        || '<div class="cl-wait"><span class="cl-spin"></span>正在读取记录字段…</div>')
        + '</div>'
        + '<div class="qp-record-go"><button class="cl-btn" type="button" data-act="quote-open-record">'
        + '在数据浏览中打开</button></div>'
    }
    let prev = null
    const bubbles = pane.msgs.map((message) => {
      const same = prev !== null && prev.direction === message.direction
        && prev.sender === message.sender
      prev = message
      return quoteBubbleHtml(message, !same)
    }).join('')
    const page = pane.page
    const pager = pane.pages > 1
      ? '<div class="qp-pager">'
        + '<button class="cl-mini' + (page <= 1 ? ' off' : '') + '" type="button" data-qp-page="1">首页</button>'
        + '<button class="cl-mini' + (page <= 1 ? ' off' : '') + '" type="button" data-qp-page="' + Math.max(1, page - 1) + '">上一页</button>'
        + '<span>' + page + ' / ' + pane.pages + '</span>'
        + '<button class="cl-mini' + (page >= pane.pages ? ' off' : '') + '" type="button" data-qp-page="' + Math.min(pane.pages, page + 1) + '">下一页</button>'
        + '<button class="cl-mini' + (page >= pane.pages ? ' off' : '') + '" type="button" data-qp-page="' + pane.pages + '">末页</button>'
        + '</div>'
      : ''
    return '<div class="qp-msgs">' + (bubbles || '<div class="qp-none">（会话没有消息）</div>') + '</div>' + pager
  }

  /** AI 摘要面板（六段模板渲染沿用 browse 页口径，切不出段退纯文本）。 */
  function quoteSumHtml(pane) {
    const sum = pane.sum
    if (sum === null || sum.phase === '') return ''
    let body = ''
    if (sum.phase === 'loading') body = '<div class="cl-wait"><span class="cl-spin"></span>总结中…（首次约 10–20 秒）</div>'
    else if (sum.phase === 'empty') body = '<div class="qp-sum-none">（这个会话还没有可总结的消息）</div>'
    else if (sum.phase === 'error') body = '<div class="qp-sum-none">总结失败：' + esc(sum.text) + '</div>'
    else body = '<div class="qp-sum-text">' + esc(sum.text).replace(/\n/g, '<br>') + '</div>'
    const meta = sum.meta && sum.phase === 'done'
      ? '<span class="qp-sum-meta">' + esc(String(sum.meta.model || ''))
        + (sum.meta.cached ? ' · 缓存' : ' · ' + Number(sum.meta.elapsed_ms || 0) + 'ms') + '</span>'
      : ''
    return '<div class="qp-sum"><div class="qp-sum-head"><b>✦ AI 摘要</b>' + meta
      + '<span class="qp-sum-actions">'
      + (sum.phase === 'done' ? '<button class="cl-mini" type="button" data-act="quote-sum-refresh">重新总结</button>' : '')
      + '<button class="cl-mini" type="button" data-act="quote-sum-close">收起</button>'
      + '</span></div>' + body + '</div>'
  }

  /** 小窗整体渲染：骨架一次成型，各段按 pane 状态填充。 */
  function renderQuotePane() {
    const pane = state.quotePane
    let drawer = qs('#clQuotePane')
    if (pane === null) {
      if (drawer) drawer.classList.remove('show')
      return
    }
    if (drawer === null) {
      drawer = document.createElement('div')
      drawer.id = 'clQuotePane'
      drawer.className = 'pf-drawer'
      document.body.appendChild(drawer)
    }
    const loc = pane.locate
    const chatReady = loc !== null && loc.chat === true
    // 非聊天态标题：locate 只给 module_code（无中文名），有字段表时用它补题注。
    const headTitle = chatReady
      ? esc(String((loc.label || loc.peer_account || '')).slice(0, 24)) + ' · 会话原文'
      : (pane.fields && pane.fields.module_code
        ? esc(String(pane.fields.module_code)) + ' · 记录原文'
        : '记录原文')
    drawer.classList.add('show')
    drawer.innerHTML = '<div class="pf-mask" data-act="quote-close"></div>'
      + '<div class="pf-panel qp-panel" role="dialog" aria-modal="true" aria-label="引用对话">'
      + '<div class="pf-head"><h2>' + headTitle + '</h2>'
      + '<button class="cl-btn" type="button" data-act="quote-close">关闭</button></div>'
      + '<div class="qp-body">'
      + quoteHeadHtml(pane)
      + (chatReady && pane.phase !== 'locating' && pane.phase !== 'record'
        ? '<div class="qp-tools"><button class="cl-mini" type="button" data-act="quote-sum-open"'
          + ' title="总结这个会话（首次约 10–20 秒）">✦ AI 摘要</button>'
          + '<button class="cl-mini" type="button" data-act="quote-open-record" title="在数据浏览中打开这条消息">'
          + MORE.target + '在数据浏览中打开</button></div>'
        : '')
      + (pane.sum !== null ? quoteSumHtml(pane) : '')
      + quoteMsgsHtml(pane)
      + '</div></div>'
  }

  /* ── 渲染 ─────────────────────────────────────────────────────────────── */

  function render() {
    if (state.loading) {
      renderShell()
      qs('#clList').innerHTML = '<div class="cl-wait"><span class="cl-spin"></span>正在读取线索库…</div>'
      return
    }
    if (state.caseId.length === 0) {
      renderEmptyCase()
      return
    }
    if (state.error.length > 0) {
      renderShell()
      qs('#clList').innerHTML = '<div class="cl-empty"><b>读取失败</b><span>' + esc(state.error) + '</span>'
        + '<button class="cl-btn" type="button" data-act="reload">重试</button></div>'
      return
    }
    renderShell()
    // 检材筛选是四个 tab 共享的（事件还原/时间线/资金流水也按来源检材过滤），
    // 所以 facet 只在「整个案件没有任何检材」时才收起——不能再用「列表没有
    // 线索」判断，否则事件链/资金页用户找不到检材筛选入口。
    qs('#clApp').classList.toggle('bare', state.tasks.length === 0)
    if (state.tasks.length > 0) renderFacet()
    else qs('#clFacet').innerHTML = ''
    renderTab()
  }

  /** 子标签分发：四视图共用筛选区（facet 状态天然联动）。 */
  function renderTab() {
    const tabs = qs('#clTabs')
    for (const btn of tabs.querySelectorAll('.cl-tab')) {
      btn.classList.toggle('active', btn.getAttribute('data-tab') === state.tab)
    }
    const isList = state.tab === 'list'
    qs('#clHead').style.display = isList ? '' : 'none'
    qs('#clList').style.display = isList ? '' : 'none'
    qs('#clEvents').style.display = state.tab === 'chains' ? '' : 'none'
    qs('#clTimeline').style.display = state.tab === 'timeline' ? '' : 'none'
    qs('#clMoney').style.display = state.tab === 'money' ? '' : 'none'
    if (state.tab === 'money') return renderMoneyTab()
    if (isList) { renderList(); return }
    // chains / timeline 共用事件链数据：没拉过就拉一次。
    if (state.chains === null && !state.chainsLoading) {
      state.chainsLoading = true
      const pull = state.tasks.length > 0
        // 链按检材存储：逐包拉取后合并（与线索同源同构）。合并时把检材 id
        // 写进链上——线索明细走 clueRefs 要 (检材,线索) 二元组，链本身不带。
        ? Promise.all(state.tasks.map((task) =>
            api('chains', { task: task.task_id, limit: 200 })
              .then((data) => (data.chains || []).map((chain) => ({ ...chain, _task: task.task_id })))
              .catch(() => [])))
            .then((lists) => lists.flat())
        : Promise.resolve([])
      pull.then((chains) => {
        state.chains = chains
        state.chainsLoading = false
        renderTab()
      }).catch(() => {
        state.chains = []
        state.chainsLoading = false
        renderTab()
      })
    }
    if (state.chainsLoading) {
      qs(state.tab === 'chains' ? '#clEvents' : '#clTimeline').innerHTML =
        '<div class="cl-wait"><span class="cl-spin"></span>正在读取事件链…</div>'
      return
    }
    if (state.tab === 'chains') renderEvents()
    else renderTimeline()
  }

  /** 「来源检材」筛选在非列表视图的统一应用：选中的 archive_name 集合，
   *  空 = 不限。链/流水行带 _task（检材 id），按 id 换算归属再判定。 */
  function pickedTaskIds() {
    const picked = state.filter.tasks || []
    if (picked.length === 0) return null
    const ids = new Set(state.tasks
      .filter((task) => picked.indexOf(task.archive_name || task.task_id) >= 0)
      .map((task) => task.task_id))
    return ids
  }

  function renderShell() {
    if (!qs('#clApp')) buildShell()
    // 案件信息与总量在壳子建好之后才拿到，所以每次渲染都同步一次表头。
    qs('#clCase').textContent = state.record ? state.record.name : ''
    qs('#clTotal').textContent = state.record
      ? fmtCount(state.clues.length) + ' 条线索 · ' + state.tasks.length + ' 份检材'
      : ''
  }

  function buildShell() {
    qs('#app').innerHTML =
      '<div class="cl-app" id="clApp">'
      + '<header class="cl-bar">'
      + '<div class="cl-bar-l">'
      + '<h1>线索库</h1>'
      + '<span class="cl-case" id="clCase"></span>'
      + '<span class="cl-total" id="clTotal"></span>'
      + '</div>'
      + '<div class="cl-bar-r">'
      + '<label class="cl-search">' + MORE.search
      + '<input id="clSearch" type="search" placeholder="搜索线索标题 / 原文 / 方向" autocomplete="off"></label>'
      + '<label class="cl-sort"><span>排序</span><select id="clSort">'
      + '<option value="grade">按可信度</option><option value="time">按时间</option>'
      + '<option value="direction">按挖掘方向</option></select>' + MORE.down + '</label>'
      + '<button class="cl-btn" type="button" data-act="cluster-mode">'
      + (state.clusterMode ? '切回平铺' : '按事件聚合') + '</button>'
      + '<button class="cl-btn" type="button" data-act="export">' + MORE.doc + '导出清单</button>'
      + '</div>'
      + '</header>'
      + '<div class="cl-body">'
      + '<aside class="cl-facet" id="clFacet"></aside>'
      + '<main class="cl-main">'
      + '<nav class="cl-tabs" id="clTabs">'
      + '<button class="cl-tab" type="button" data-tab="list">线索列表</button>'
      + '<button class="cl-tab" type="button" data-tab="chains">事件还原</button>'
      + '<button class="cl-tab" type="button" data-tab="timeline">时间线</button>'
      + '<button class="cl-tab" type="button" data-tab="money">资金流水</button>'
      + '</nav>'
      + '<div class="cl-head" id="clHead"><span class="cl-head-title" id="clTitle">全部线索</span>'
      + '<span class="cl-head-num" id="clNum"></span>'
      + '<span class="cl-flag">' + MORE.star + 'AI 自动挖掘</span></div>'
      + '<div id="clList"></div>'
      + '<div id="clEvents" style="display:none"></div>'
      + '<div id="clTimeline" style="display:none"></div>'
      + '<div id="clMoney" style="display:none"></div>'
      + '</main>'
      + '</div>'
      + '</div>'
    const search = qs('#clSearch')
    search.value = state.q
    // 每敲一个字就重建整份列表（464 条线索时是一次几十毫秒的 DOM 重建），
    // 输入框会明显跟手不良；等打字停下来再渲染。
    let searchTimer = 0
    search.addEventListener('input', () => {
      const value = search.value.trim()
      window.clearTimeout(searchTimer)
      searchTimer = window.setTimeout(() => {
        state.q = value
        renderList()
        saveSnapshot()
      }, 160)
    })
    qs('#clTabs').addEventListener('click', (event) => {
      const btn = event.target.closest('[data-tab]')
      if (btn === null) return
      state.tab = btn.getAttribute('data-tab')
      saveSnapshot()
      renderTab()
    })
    const sort = qs('#clSort')
    sort.value = state.sort
    sort.addEventListener('change', (event) => {
      state.sort = event.target.value
      renderList()
      saveSnapshot()
    })
    // 滚动位置也要留住：一屏十几张卡，回来时从中间接着读。
    const main = qs('.cl-main')
    if (main) {
      let timer = 0
      main.addEventListener('scroll', () => {
        window.clearTimeout(timer)
        timer = window.setTimeout(saveSnapshot, 240)
      })
    }
  }

  function renderEmptyCase() {
    qs('#app').innerHTML =
      '<div class="cl-app"><div class="cl-empty" style="margin-top:96px">'
      + '<span class="ic">' + MORE.folder + '</span>'
      + '<b>尚未打开案件</b>'
      + '<span>线索库按案件组织：请先在「案件列表」里打开一个案件，再看它的线索。</span>'
      + '<button class="cl-btn cl-btn-primary" type="button" data-act="to-cases">去案件列表</button>'
      + '</div></div>'
  }

  function renderFacet() {
    const groups = facetGroups()
    // 非「线索列表」视图下，只保留共享筛选组（来源检材）——质量/分级/复核状态
    // 这些只对线索有意义的组藏起来，免得用户在资金 tab 里点「A/B 级」没有反应。
    const visible = state.tab === 'list'
      ? groups
      : groups.filter((group) => group.shared === true)
    qs('#clFacet').innerHTML = visible.map((group) => {
      const rows = group.items.map((item) => {
        const value = item[0]
        const count = item[1]
        const slot = state.filter[group.key]
        const on = Array.isArray(slot)
          ? (value.length === 0 ? slot.length === 0 : slot.indexOf(value) >= 0)
          : slot === value
        const label = value.length === 0
          ? '全部'
          : (group.labels ? group.labels[value] || value : value)
        const dot = group.key === 'grade' && value.length > 0
          ? '<span class="cl-dot ' + gradeClass(value) + '"></span>'
          : ''
        return '<button class="cl-fl' + (on ? ' on' : '') + (count === 0 ? ' off' : '') + '"'
          + ' type="button" data-facet="' + group.key + '" data-value="' + esc(value) + '"'
          + (count === 0 && value.length > 0 ? ' disabled' : '') + '>'
          + dot + '<span class="cl-fl-t" title="' + esc(label) + '">' + esc(label) + '</span>'
          + '<span class="cl-fl-n">' + count + '</span></button>'
      }).join('')
      const more = group.more
        ? '<button class="cl-fl cl-fl-more" type="button" data-facet-more="' + group.key + '">'
          + '<span class="cl-fl-t">'
          + (group.more.expanded ? '收起其余方向' : '其他 ' + group.more.hidden + ' 个方向')
          + '</span></button>'
        : ''
      return '<div class="cl-group"><div class="cl-group-t">' + group.title + '</div>'
        + rows + more + '</div>'
    }).join('')
    // 标题按当前 tab 交代清楚这组筛选在过滤什么（列表视图有 clHead 自己写）。
    if (state.tab !== 'list') {
      const host = qs('#clFacet')
      const note = document.createElement('div')
      note.className = 'cl-facet-note'
      note.textContent = facetNoteText()
      host.prepend(note)
    }
  }

  /** 非列表视图下 facet 顶部的说明文字。 */
  function facetNoteText() {
    const picked = state.filter.tasks || []
    if (picked.length === 0) return '当前筛选：全部检材（点检材名可只看一份）'
    if (picked.length === 1) return '当前筛选：' + picked[0]
    return '当前筛选：' + picked.length + ' 份检材'
  }

  // ── 列表分批渲染状态：签名变了才重置；续批直接 append，不重排已有卡片 ──
  const LIST_BATCH = 120
  let listSig = ''
  let listShown = LIST_BATCH
  let listItems = []
  let listObserver = null

  /** 簇展开/收起走宿主事件委托：分批 append 出来的按钮无需逐个绑监听。 */
  function bindClusterToggles(host) {
    if (host.dataset.clusterBound === '1') return
    host.dataset.clusterBound = '1'
    host.addEventListener('click', (event) => {
      const btn = event.target instanceof Element
        ? event.target.closest('.cl-cluster-toggle') : null
      if (btn === null || !host.contains(btn)) return
      const cluster = btn.closest('.cl-cluster')
      const body = cluster === null ? null : cluster.querySelector('.cl-cluster-body')
      if (body === null) return
      const open = body.style.display !== 'none'
      body.style.display = open ? 'none' : ''
      if (!open) markNarratives(body)
      btn.textContent = (open ? '展开' : '收起') + '同事件佐证（'
        + body.querySelectorAll('.cl-card').length + '）'
    })
  }

  /**
   * 事件陈述的「全文」按钮：3 行装得下就不该有按钮，装不下才插。
   * 卡片可能有上千张，先把该量的量完再统一写 DOM——逐张读写会反复触发重排。
   * display:none 的簇内卡片量不出高度，等展开时再量。
   */
  function markNarratives(root) {
    if (root === null) return
    const need = []
    for (const node of root.querySelectorAll('.cl-narrative:not(.full)')) {
      if (node.dataset.narrReady === '1') continue
      if (node.clientHeight === 0) continue
      if (node.scrollHeight - node.clientHeight <= 4) { node.dataset.narrReady = '1'; continue }
      need.push(node)
    }
    for (const node of need) {
      node.dataset.narrReady = '1'
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'cl-narr-more'
      button.setAttribute('data-act', 'narr')
      button.setAttribute('data-id', node.getAttribute('data-narr') || '')
      button.textContent = '全文'
      node.insertAdjacentElement('afterend', button)
    }
  }

  /** 观察哨兵：接近视口（600px 预读）就续下一批。 */  function observeListSentinel(items) {
    listItems = items
    const sentinel = qs('#clList .cl-more')
    if (sentinel === null) return
    if (listObserver === null) {
      listObserver = new IntersectionObserver((entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) { appendListBatch(); break }
        }
      }, { root: qs('.cl-main') || null, rootMargin: '600px' })
    }
    listObserver.disconnect()
    listObserver.observe(sentinel)
  }

  function appendListBatch() {
    const host = qs('#clList')
    const sentinel = host && host.querySelector('.cl-more')
    const wrap = host && host.querySelector('.cl-wrap')
    if (sentinel === null || wrap === null || listShown >= listItems.length) return
    const start = listShown
    listShown = Math.min(listShown + LIST_BATCH, listItems.length)
    sentinel.insertAdjacentHTML('beforebegin', listItems.slice(start, listShown).join(''))
    markNarratives(wrap)
    if (listShown >= listItems.length) {
      if (listObserver !== null) listObserver.unobserve(sentinel)
      sentinel.remove()
    } else {
      sentinel.textContent = '已显示 ' + listShown + ' / ' + listItems.length + ' 条，滚动加载更多'
    }
  }

  function renderList() {
    const host = qs('#clList')
    if (!host) return
    const filtered = sorted(state.clues.filter(matches))
    // 事件簇聚合（批2）：同 cluster_key 的线索折成一簇——同键首条（原排序里
    // 可信度最高的）当簇头，其余作为佐证收进可展开区。复核者看到「事件」而非碎片。
    const grouped = state.clusterMode && filtered.some((clue) => clue.cluster_key)
    const clusterCount = new Set(filtered.map(c => c.cluster_key).filter(Boolean)).size
    qs('#clNum').textContent = grouped
      ? filtered.length + ' 条 · 聚合为 ' + clusterCount + ' 个事件簇'
      : filtered.length + ' 条'
    qs('#clTitle').textContent = headline()
    // 被折叠的材料。默认视图看不见它们，必须明说有几百条在哪儿、怎么打开，
    // 否则「线索怎么少了一半」会变成新的困惑。两道闸门各算一段，合成一条提示。
    const folds = []
    if ((state.filter.quality || QUALITY_LEAD) === QUALITY_LEAD) {
      const rest = state.clues.filter((clue) => matches(clue, true, true) && qualityOf(clue) !== '')
      if (rest.length > 0) {
        const buckets = countBy(rest, qualityOf)
        const detail = QUALITY_SECTIONS.filter((entry) => buckets.has(entry[0]))
          .map((entry) => entry[1] + ' ' + buckets.get(entry[0])).join(' · ')
        folds.push('已折叠 ' + rest.length + ' 条非线索材料（' + detail + '）')
      }
    }
    if (tierFilter() === TIER_PUSH) {
      const rest = state.clues.filter((clue) => matches(clue, true, true)
        && inQuality(clue) && !inTier(clue))
      if (rest.length > 0) {
        const buckets = countBy(rest, tierOf)
        const detail = TIER_ORDER.filter((grade) => buckets.has(grade))
          .map((grade) => grade + ' ' + buckets.get(grade)).join(' · ')
        folds.push('已折叠 ' + rest.length + ' 条待补查线索（' + detail + '）')
      }
    }
    const folded = folds.length > 0
      ? '<div class="cl-focus cl-folded"><span>' + folds.join('；') + '</span>'
        + '<button class="cl-btn" type="button" data-act="fold-all">查看全部</button></div>'
      : ''
    if (filtered.length === 0) {
      host.innerHTML = state.clues.length === 0 ? emptyHtml() : folded + '<div class="cl-empty">'
        + '<b>当前筛选下没有线索</b><span>试着放宽一个条件，或清空左侧筛选。</span>'
        + '<button class="cl-btn" type="button" data-act="reset">清空筛选</button></div>'
      applyPendingScroll()
      return
    }
    const focus = state.filter.direction === 'AI 分析'
      ? '<div class="cl-focus">当前只显示从「AI 分析」录入的线索'
        + '<button class="cl-btn" type="button" data-act="reset">查看全部线索</button></div>'
      : ''
    let items
    if (grouped) {
      const buckets = new Map()   // key -> [簇头, 佐证...]
      const order = []            // 保持原排序的簇顺序；无键线索独立占位
      for (const clue of filtered) {
        const key = clue.cluster_key || ''
        if (!key) { order.push([clue, null]); continue }
        if (!buckets.has(key)) {
          buckets.set(key, [clue])
          order.push([clue, buckets.get(key)])
        } else {
          buckets.get(key).push(clue)
        }
      }
      items = order.map(([head, bucket]) => {
        if (bucket === null) return cardHtml(head)
        const rest = bucket.slice(1)
        if (rest.length === 0) return cardHtml(head)
        return '<div class="cl-cluster">'
          + '<div class="cl-cluster-head">' + cardHtml(head) + '</div>'
          + '<button class="cl-cluster-toggle" type="button">展开同事件佐证（'
          + rest.length + '）</button>'
          + '<div class="cl-cluster-body" style="display:none">'
          + rest.map(cardHtml).join('') + '</div>'
          + '</div>'
      })
    } else {
      items = filtered.map(cardHtml)
    }
    // 分批渲染：一次 innerHTML 写入数千张卡会卡住主线程；先出 LIST_BATCH 张，
    // 哨兵进入视口再续批。签名（筛选+数据量+视图模式）变了才重置批次——
    // 翻筛选回到同一视图不丢加载进度。刷新恢复滚动位置时全量渲染。
    const listKey = [filtered.length, state.clues.length, state.clusterMode,
      state.tab, JSON.stringify(state.filter)].join('|')
    if (listKey !== listSig) { listSig = listKey; listShown = LIST_BATCH }
    const showAll = state.pendingScroll > 0 || listShown >= items.length
    const shown = showAll ? items.length : listShown
    host.innerHTML = focus + folded + '<div class="cl-wrap">' + items.slice(0, shown).join('') + '</div>'
      + (showAll ? '' : '<div class="cl-more" role="button" tabindex="0">已显示 ' + shown + ' / '
        + items.length + ' 条，滚动加载更多</div>')
    bindClusterToggles(host)
    markNarratives(host)
    hydrateOpenRefs(host)
    if (!showAll) observeListSentinel(items)
    applyPendingScroll()
  }

  /**
   * 已展开卡的原始记录补水：快照恢复（跳数据浏览回来、切 tab 回来）走的
   * renderList 只会重建编号按钮骨架，不会像 toggleDetail 那样拉 recordSummaries
   * ——用户看到的是一排裸 id（11.11 反馈「回来要重新收起展开才恢复」）。
   * 这里对展开态的卡批量补跑；api() 自带 8s 读缓存，重复触发不打后端。
   */
  function hydrateOpenRefs(root) {
    const cards = root.querySelectorAll('.cl-card.open[data-id]')
    if (cards.length === 0) return
    const batch = []
    for (const card of cards) {
      const clue = findClue(card.getAttribute('data-id'))
      if (clue && card.querySelector('.cl-refs[data-loading]')) batch.push([card, clue])
    }
    // recordSummaries 一次最多 30 条 id，逐卡串行即可（展开卡通常只有几张）。
    for (const [card, clue] of batch) void hydrateRefs(card, clue)
  }

  function headline() {
    const filter = state.filter
    // 质量分区不是「筛选条件」，是视图分区：先报分区名，避免标题写着「全部线索」
    // 却只显示了几十条。
    // 分级选到具体某一级时，标题说清在看什么——它比质量分区更具体，优先显示。
    if (filter.tier.length > 0 && filter.tier !== TIER_PUSH) return TIER_LABEL[filter.tier]
    if (filter.quality && filter.quality !== QUALITY_LEAD) {
      return QUALITY_LABEL[filter.quality] || '全部线索'
    }
    if (filter.grade.length > 0) return filter.grade
    if (filter.category.length > 0) return filter.category
    if (filter.direction.length > 0) return filter.direction
    if (filter.tasks.length === 1) return filter.tasks[0]
    if (filter.tasks.length > 1) return filter.tasks.length + ' 份检材'
    if (filter.status.length > 0) return STATUS_LABEL[filter.status] || filter.status
    // 没有其它条件时，标题要说清这是哪个分区：默认只看真线索里的 A/B，写成
    // 「全部线索」会让 96 条看起来像库里一共就这么多。
    if (filter.quality !== QUALITY_LEAD) return '全部线索'
    return tierFilter() === TIER_PUSH ? '推送候选（A/B 级）' : QUALITY_LABEL[QUALITY_LEAD]
  }

  function emptyHtml() {
    const noTask = state.tasks.length === 0
    return '<div class="cl-empty"><span class="ic">' + MORE.star + '</span>'
      + '<b>' + (noTask ? '本案还没有检材' : '本案还没有线索') + '</b>'
      + '<span>' + (noTask
        ? '先在「案件信息」里上传并解析 BCP 数据包，线索挖掘才有数据可读。'
        : '线索来自「线索挖掘」：检材解析完成后执行一次全量研判，产出会实时落库到这里。')
      + '</span>'
      + '<button class="cl-btn" type="button" data-act="to-case">打开案件信息</button></div>'
  }

  function detailHtml(clue) {
    const fields = fieldsOf(clue)
    const refs = Array.isArray(clue.record_ids) ? clue.record_ids : []
    const flags = Array.isArray(clue.evidence_flags) ? clue.evidence_flags : []
    const corroborated = Array.isArray(clue.corroborated_by) ? clue.corroborated_by : []
    const rows = fields.length > 0
      ? '<div class="cl-fields">' + fields.map((row) => '<div class="cl-field'
        + (row.key.length > 0 ? '' : ' free-row') + '">'
        + (row.key.length > 0 ? '<span class="k">' + esc(row.key) + '</span>' : '')
        + '<span class="v' + (row.key.length > 0 ? '' : ' free') + '">' + esc(row.value) + '</span>'
        + '</div>').join('') + '</div>'
      : '<div class="cl-raw-empty">（该条线索没有内联原文）</div>'
    return '<div class="cl-detail" id="clDetail-' + esc(clue.id) + '">'
      + '<div class="cl-detail-h">命中原文（按字段拆读）</div>'
      + rows
      + (corroborated.length > 0
        ? '<div class="cl-note"><b>互证</b><span>' + esc(corroborated.join('、')) + '</span></div>' : '')
      + (flags.length > 0
        ? '<div class="cl-note warn"><b>提示</b><span>' + esc(flags.join('；')) + '</span></div>' : '')
      + (clue.from === 'ai-ask'
        ? '<div class="cl-note ai"><b>来源</b><span>AI 分析录入'
          + (clue.question ? '：' + esc(clue.question) : '')
          + (clue.ai_model ? '（' + esc(clue.ai_model) + '）' : '') + '</span></div>'
        : '')
      + '<div class="cl-detail-h">原始记录'
      + (refs.length > 0 ? '<span class="cl-detail-n">' + refs.length + ' 条</span>' : '') + '</div>'
      + (refs.length > 0
        ? '<div class="cl-refs" data-loading="1">' + refs.map((ref, index) => '<button class="cl-ref" type="button"'
          + ' data-record="' + esc(ref) + '" title="在分析原文中定位这条记录">'
          + '<span class="cl-ref-n">' + (index + 1) + '</span>'
          + '<span class="cl-ref-id mono">' + esc(String(ref).split('/').pop()) + '</span>'
          + MORE.arrow + '</button>').join('') + '</div>'
        : '<div class="cl-raw-empty">该条线索未绑定原文记录，可按需在数据浏览中人工核验。</div>')
      // 复核备注（价值重构收尾）：确认/驳回时留一句话理由，复核链可追溯。
      + '<div class="cl-detail-h">复核备注</div>'
      + '<div class="cl-review">'
      + '<input class="cl-review-input" type="text" maxlength="200"'
      + ' placeholder="确认/排除的理由（选填，随状态一起保存）"'
      + ' value="' + esc(clue.review_note || '') + '" data-review-for="' + esc(clue.id) + '">'
      + (clue.review_note_at ? '<span class="cl-review-at">记录于 ' + esc(clue.review_note_at) + '</span>' : '')
      + '</div>'
      + '</div>'
  }

  /**
   * 一条原始记录卡。引用原来只显示 id 尾巴（`0#d2af19f0`），等于没信息；
   * 这里补上「模块中文名 + 记录时间 + 正文摘录 + 定位坐标」——前两样来自
   * recordSummaries，坐标从 id 直接切。11.11：整卡可点开侧边原文小窗
   * （聊天→完整对话+AI摘要；表格→字段表），右下「定位」按钮保留跳数据浏览。
   */
  function refCardHtml(ref, brief, index) {
    const tail = String(ref).split('/').slice(-2).join('/')
    const moduleLabel = brief && brief.module_label ? String(brief.module_label) : ''
    const time = brief && brief.time && brief.time !== '-' ? String(brief.time) : ''
    // 摘录里常混着 markdown 痕迹（**、###、表格竖线），不洗一遍读起来像乱码。
    const excerpt = brief && brief.excerpt
      ? String(brief.excerpt)
        .replace(/\*\*/g, '')
        .replace(/#{1,6}\s*/g, '')
        .replace(/-{3,}/g, ' ')
        .replace(/\s*\|\s*/g, ' ')
        .replace(/(?:\s*:\s*){2,}/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 110)
      : ''
    return '<div class="cl-ref-card" role="button" tabindex="0" data-record="' + esc(ref) + '" title="'
      + esc(String(ref)) + '（点击查看原文）">'
      + '<div class="cl-ref-top"><span class="cl-ref-n">' + (index + 1) + '</span>'
      + (moduleLabel.length > 0 ? '<span class="cl-ref-mod">' + esc(moduleLabel) + '</span>' : '')
      + (time.length > 0 ? '<span class="cl-ref-time">' + esc(time) + '</span>' : '')
      + '</div>'
      + (excerpt.length > 0
        ? '<div class="cl-ref-ex">' + esc(excerpt) + '</div>'
        : '<div class="cl-ref-ex empty">（该记录没有可读正文）</div>')
      + '<div class="cl-ref-bot"><span class="cl-ref-coord mono" title="子文件 / 行号 # 行摘要">'
      + esc(tail) + '</span><button class="cl-mini locate" type="button" data-act="record-locate"'
      + ' data-record="' + esc(ref) + '" title="跳到数据浏览定位这条记录">定位' + MORE.arrow + '</button></div>'
      + '</div>'
  }

  /** 详情展开后再补记录摘要：不拖慢列表，失败则保留原来的编号按钮。 */
  async function hydrateRefs(card, clue) {
    const refs = Array.isArray(clue.record_ids) ? clue.record_ids : []
    const host = card.querySelector('.cl-refs')
    if (!host || refs.length === 0 || refs.length > 60) return
    try {
      const payload = await api('recordSummaries', {
        task: clue.task_id,
        ids: refs.slice(0, 30).join(','),
      })
      const data = payload.summaries || {}
      const cards = refs.slice(0, 30).map((ref, index) => refCardHtml(ref, data[ref], index))
      if (refs.length > 30) {
        cards.push('<div class="cl-ref-more">另有 ' + (refs.length - 30) + ' 条引用未展开</div>')
      }
      host.innerHTML = cards.join('')
      host.removeAttribute('data-loading')
    } catch {
      // 读不到摘要不是错误：编号按钮本身就能定位，保持原样即可。
      host.removeAttribute('data-loading')
    }
  }

  function cardHtml(clue) {
    const summary = summaryOf(clue)
    const time = timeOf(clue)
    const modules = modulesOf(clue)
    const refs = Array.isArray(clue.record_ids) ? clue.record_ids : []
    const open = state.open[clue.id] === true

    const chips = []
    // AI 分析里录入的线索在卡面上标出来源，和自动挖掘的方向级线索区分开。
    if (clue.from === 'ai-ask') chips.push('<span class="cl-chip ai">AI 分析</span>')
    // 会话里的 Agent 自主研判落库的线索：和人工录入、引擎方向级线索都不同源，
    // 复核时先看标签就知道该按哪种强度对待。
    if (clue.direction === 'Agent 研判') {
      chips.push('<span class="cl-chip agent" title="由 AI 分析会话中的 Agent 自主研判提交">Agent 研判</span>')
    }
    // 引擎批跑的方向级线索：与 Agent 会话结论、人工录入三分来源。
    else if (sourceOf(clue) === '引擎批跑') {
      chips.push('<span class="cl-chip engine" title="由引擎自主研判批跑产出（方向级）">引擎批跑</span>')
    }
    // 人工录入（含历史空方向）：提醒复核者这是人工结论，不是机器产出。
    else if (sourceOf(clue) === '人工录入') {
      chips.push('<span class="cl-chip human" title="人工录入的线索">人工录入</span>')
    }
    chips.push('<span class="cl-chip mono" title="来源检材">' + esc(clue.archive_name) + '</span>')
    if (time.length > 0) chips.push('<span class="cl-chip">' + esc(time) + '</span>')
    for (const module of modules) {
      chips.push('<span class="cl-chip">' + esc(module) + '</span>')
    }
    if (refs.length > 0) chips.push('<span class="cl-chip mono">原文 ' + refs.length + ' 条</span>')
    // AI 线索已经有「AI 分析」来源标，再放一次方向标签是重复的，改放线索类型。
    if (clue.category) chips.push('<span class="cl-chip cat">' + esc(clue.category) + '</span>')
    else if (clue.direction && clue.direction !== 'Agent 研判') {
      chips.push('<span class="cl-chip dir">' + esc(clue.direction) + '</span>')
    }
    // 嫌疑指向标（价值重构步骤2）：直接涉案最醒目，关联可疑次之，背景信息弱化。
    if (clue.suspicion === 'direct') {
      chips.push('<span class="cl-chip susp-direct" title="嫌疑指向：直接涉案（主体+行为+定性齐）">直接涉案</span>')
    } else if (clue.suspicion === 'suspicious') {
      chips.push('<span class="cl-chip susp-suspicious" title="嫌疑指向：关联可疑（与涉案行为相关，主体/定性待查）">关联可疑</span>')
    } else if (clue.suspicion === 'background') {
      chips.push('<span class="cl-chip susp-background" title="嫌疑指向：背景信息（有事实无违法指向）">背景信息</span>')
    }

    // 质量分区标（闸门4）：卡片自己要说明它为什么出现在「全部」或某个分区里。
    const section = qualityOf(clue)
    if (section.length > 0) {
      chips.push('<span class="cl-chip q-flag" title="质量分区：' + esc(QUALITY_LABEL[section])
        + '（非案事件线索，默认折叠）">' + esc(QUALITY_LABEL[section]) + '</span>')
    }

    // 推断标：无锚点模型推断（引擎待核查观察 / 历史无锚线索），与有锚事实区分。
    if (clue.claim_type === 'INFERENCE') {
      chips.push('<span class="cl-chip q-flag" title="推断条目：没有引用原文记录，'
        + '结论未经验证；点击原文回溯不可用">推断·未验证</span>')
    }

    // 缺失要素标（入库口推导）：补什么一眼可见，复核/深挖按它定向补证。
    const missing = Array.isArray(clue.missing_elements) ? clue.missing_elements : []
    if (missing.length > 0 && missing.length <= 5) {
      const MISSING_LABEL = { who: '主体', what: '行为', violation: '定性', when: '时间', where: '地点' }
      chips.push('<span class="cl-chip q-flag" title="缺失要素：'
        + esc(missing.map(k => MISSING_LABEL[k] || k).join('、'))
        + '（补齐后线索价值可重估）">缺 '
        + esc(missing.map(k => MISSING_LABEL[k] || k).join('/')) + '</span>')
    }

    // 分级标（闸门2）：把「这条值不值得先读」写在卡面上。分数与降级原因一起
    // 给出来，免得复核者只看到一个字母却不知道差在哪、或者高分为何是 C。
    const tier = tierOf(clue)
    if (tier.length > 0) {
      const note = TIER_NOTE[clue.quality_note] || ''
      chips.push('<span class="cl-chip tier-' + tier.toLowerCase() + '" title="线索分级 '
        + esc(tier) + (clue.quality_score ? '（五维评分 ' + esc(clue.quality_score) + ' 分）' : '')
        + (note ? '；' + esc(note) : '')
        + '：可核查性 / 涉案指向 / 证据强度 / 独立性 / 要素完整性">' + esc(tier) + ' 级</span>')
    }

    const status = String(clue.status || 'draft')
    // 软废弃态（11.12 P0）：extra.retired 的线索灰态展示「已作废」，带理由与
    // 替代线索指引；卡片不再出确认/排除按钮（复核动作对废线索无意义）。
    const retired = clue.retired === true
    const retiredTip = retired
      ? ('作废于 ' + String(clue.retired_at || '') + (clue.superseded_by ? '；以 #' + clue.superseded_by + ' 为准' : '')
        + '（可在事件链/报告中已排除）。历史留痕见详情。')
      : ''

    // 降噪标注：无引用且低可信 → 卡片弱化（虚线框+降透明度），一眼区分价值。
    const unanchored = !(clue.record_ids || []).length
      && clue.evidence_grade === '低可信·无直接佐证'
    return '<article class="cl-card' + (open ? ' open' : '') + (unanchored ? ' unanchored' : '') + (retired ? ' retired' : '') + '" data-id="' + esc(clue.id) + '">'
      + '<div class="cl-card-top">'
      + '<span class="cl-grade ' + gradeClass(clue.evidence_grade) + '">'
      + esc(clue.evidence_grade || '未评级') + '</span>'
      + '<h3 class="cl-title" title="' + esc(clue.type) + '">' + esc(clue.type) + '</h3>'
      + (retired
        ? '<span class="cl-state s-rejected" title="' + esc(retiredTip) + '">已作废'
          + (clue.superseded_by ? ' → #' + esc(clue.superseded_by) : '') + '</span>'
        : '<span class="cl-state s-' + status + '">' + esc(statusOf(clue)) + '</span>')
      + '</div>'
      // 事件陈述（价值重构）：narrative 优先于原文摘要——复核先读「谁干了什么
      // 涉嫌什么」，再点开看 evidence 原文。装不下 3 行时补一个「全文」按钮
      // （markNarratives 量出来才插），不做悬停展开：悬停会把下面卡片顶下去。
      + (clue.narrative
        ? '<p class="cl-narrative' + (state.narr[clue.id] === true ? ' full' : '') + '"'
          + ' data-narr="' + esc(clue.id) + '">' + esc(clue.narrative) + '</p>'
          + (state.narr[clue.id] === true
            ? '<button class="cl-narr-more" type="button" data-act="narr" data-id="'
              + esc(clue.id) + '">收起</button>'
            : '')
        : '')
      // 11.11：卡面摘要恒定 3 行截断（详情区有结构化全文，卡面不再放大成文字墙）。
      + '<p class="cl-text">' + esc(summary || '（无原文摘要）') + '</p>'
      + '<div class="cl-meta">' + chips.join('') + '<span class="cl-spacer"></span>'
      // 定位原文：把这条线索绑定的记录放回它所在的分析原文里——聊天线索直接
      // 落到会话中的那条消息并高亮，其他模块落到记录表 + 记录详情。
      + (refs.length > 0
        ? '<button class="cl-mini locate" type="button" data-act="locate" data-id="' + esc(clue.id) + '"'
          + ' title="在分析原文中定位这条线索引用的记录">' + MORE.target + '定位原文</button>'
        : '')
      + '<button class="cl-mini' + (open ? ' on' : '') + '" type="button" data-act="detail" data-id="' + esc(clue.id) + '">'
      + (open ? '收起' : '详情') + '</button>'
      + (status !== 'confirmed' && !retired
        ? '<button class="cl-mini ok" type="button" data-act="confirm" data-id="' + esc(clue.id) + '">确认</button>'
        : '')
      + (status !== 'rejected' && !retired
        ? '<button class="cl-mini no" type="button" data-act="reject" data-id="' + esc(clue.id) + '">排除</button>'
        : '')
      + '</div>'
      + (open ? detailHtml(clue) : '')
      + '</article>'
  }

  /* ── 交互 ─────────────────────────────────────────────────────────────── */

  function findClue(id) {
    return state.clues.find((clue) => String(clue.id) === String(id))
  }

  /** 卡片上的就地展开：只动这张卡，不重排列表，滚动位置保持不变。
   *  11.11：展开不再放大卡面 .cl-text——详情区的「按字段拆读」已是同一份
   *  原文的结构化全文，卡面再铺一遍会变成几千字的文字墙（可读性反馈）。 */
  function toggleDetail(card, clue) {
    const open = state.open[clue.id] === true
    const button = card.querySelector('[data-act="detail"]')
    if (open) {
      state.open[clue.id] = false
      card.classList.remove('open')
      card.querySelector('.cl-detail')?.remove()
      if (button) { button.classList.remove('on'); button.textContent = '详情' }
      saveSnapshot()
      return
    }
    state.open[clue.id] = true
    card.classList.add('open')
    card.insertAdjacentHTML('beforeend', detailHtml(clue))
    if (button) { button.classList.add('on'); button.textContent = '收起' }
    hydrateRefs(card, clue)
    saveSnapshot()
  }

  async function setStatus(clue, status) {
    // 复核备注：从卡片的输入框取（选填），随状态一起保存。
    const noteInput = qs('[data-review-for="' + clue.id + '"]')
    const note = noteInput ? noteInput.value.trim() : ''
    try {
      const payload = await api('clueStatus', {}, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ task: clue.task_id, clue_id: clue.id, status,
          ...(note.length > 0 ? { note } : {}) }),
      })
      const updated = payload.clue || {}
      clue.status = updated.status || status
      if (note.length > 0) {
        clue.review_note = note
        clue.review_note_at = new Date().toLocaleString('sv-SE').slice(0, 19)
      }
      toast(status === 'confirmed' ? '已确认该条线索' : '已将该条线索标记为排除')
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error))
      return
    }
    // 状态影响徽标与筛选计数：整表重绘比就地打补丁更不容易漏。
    renderFacet()
    renderList()
  }

  /** 来源模块串里第一个六位模块码：定位非聊天记录时数据浏览据此打开对应模块表。 */
  function moduleCodeOf(clue) {
    const found = String(clue.source || '').match(/(?:^|[^\d])(\d{6})(?:[^\d]|$)/)
    return found ? found[1] : ''
  }

  /**
   * 定位原文：把这条线索绑定的记录交回分析原文。
   * 聊天线索在数据浏览里会直接打开所属会话、翻到那条消息并高亮；其他模块
   * 落到记录表 + 记录详情抽屉。宿主内切面板，独立打开时整页跳转。
   */
  function openRecord(clue, recordId) {
    const moduleCode = moduleCodeOf(clue)
    try {
      sessionStorage.setItem('bcp:pendingRecord', JSON.stringify({
        taskId: clue.task_id,
        recordId,
        moduleCode,
      }))
    } catch {
      // 隐私模式：数据浏览只能打开到检材，记录需要手动找。
    }
    saveSnapshot()
    const message = {
      type: 'bcp:open-analysis',
      taskId: clue.task_id,
      caseId: state.caseId,
      ...(moduleCode.length === 0 ? {} : { moduleCode }),
      recordId,
    }
    if (window.parent !== window) {
      window.parent.postMessage(message, location.origin)
      return
    }
    // 阶段二路径化：fallback URL 从 query 形态改为路径形态（router.js 构造）。
    location.href = window.BcpRouter.routeHref('data', {
      caseId: state.caseId.length > 0 ? state.caseId : undefined,
      params: {
        task: clue.task_id,
        ...(moduleCode.length > 0 ? { module: moduleCode } : {}),
        record: recordId,
      },
    })
  }

  /**
   * CSV 单元格编码：包裹引号 + 引号翻倍 + 换行拍平 + 公式注入防护。
   * 证据文本来自被扣押手机（不可信数据），`=cmd|...` / `+SUM(...)` 等开头的
   * 单元格在 Excel/WPS 里打开会被当公式执行——统一前置 `'` 使其变纯文本。
   */
  function csvCell(value) {
    let text = String(value === undefined || value === null ? '' : value)
    if (/^[=+\-@\t\r]/.test(text)) text = "'" + text
    return '"' + text.replace(/"/g, '""').replace(/\r?\n/g, ' ') + '"'
  }

  function exportCsv() {
    const rows = sorted(state.clues.filter(matches))
    if (rows.length === 0) {
      toast('当前没有可导出的线索')
      return
    }
    const head = ['序号', '证据可信度', '线索分级', '复核状态', '线索结论', '挖掘方向', '时间', '来源检材', '来源模块', '原文记录数', '命中原文']
    const cell = csvCell
    const body = rows.map((clue, index) => [
      index + 1,
      clue.evidence_grade || '',
      tierOf(clue) ? tierOf(clue) + ' 级（' + (clue.quality_score || 0) + '）' : '',
      statusOf(clue),
      clue.type || '',
      clue.direction || '',
      timeOf(clue),
      clue.archive_name || '',
      clue.source || '',
      Array.isArray(clue.record_ids) ? clue.record_ids.length : 0,
      summaryOf(clue),
    ].map(cell).join(','))
    const csv = '\ufeff' + [head.map(cell).join(',')].concat(body).join('\r\n')
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = (state.record ? state.record.name : '线索库') + '-线索清单.csv'
    document.body.appendChild(link)
    link.click()
    link.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
    toast('已导出 ' + rows.length + ' 条线索')
  }

  function bind() {
    document.addEventListener('click', guard(async (event) => {
      // 脉络折叠：默认只露前三步（一眼看个梗概），要全量再展开。展开状态
      // 记在 state.pathFull，事件还原卡与时间线行两处渲染共享同一记忆。
      const pathMore = event.target.closest('[data-more]')
      if (pathMore) {
        const id = pathMore.getAttribute('data-more')
        state.pathFull[id] = state.pathFull[id] !== true
        const host = pathMore.closest('.ev-path-host')
        if (host) {
          // 事件还原卡：就地重绘这一条链的脉络。
          const chain = (state.chains || []).find((item) => String(item.chain_id) === id)
          if (chain) host.innerHTML = pathBlock(chain)
          markClaims(qs('#clEvents'))
        } else {
          // 时间线行：重绘该行内嵌的脉络容器。
          const row = pathMore.closest('.tl-row')
          const body = row ? row.querySelector('.tl-detail') : null
          if (body) {
            const chain = (state.chains || []).find((item) => String(item.chain_id) === id)
            if (chain) {
              body.innerHTML = pathBlock(chain, true)
              const open = body.style.display !== 'none'
              body.style.display = open ? '' : 'none'
            }
          }
        }
        return
      }
      // 阶段化脉络的「展开全部引用」：按 `链id:阶段序号` 记忆，就地重绘该链。
      const stageMore = event.target.closest('[data-stage-more]')
      if (stageMore) {
        const key = stageMore.getAttribute('data-stage-more')
        state.stageFull[key] = state.stageFull[key] !== true
        const chainId = key.slice(0, key.lastIndexOf(':'))
        const host = stageMore.closest('.ev-path-host')
        const chain = (state.chains || []).find((item) => String(item.chain_id) === chainId)
        if (host && chain) {
          host.innerHTML = pathBlock(chain)
          markClaims(qs('#clEvents'))
        }
        return
      }
      // 引用卡「全文/收起」：CSS 4 行截断的就地展开，不动阶段结构。
      // 脉络单步「全文/收起」：只放这一步的正文，不动整条链的折叠。
      // 按钮带 chainId:clueId，按线索 id 定位——平铺与阶段组两种排版通用。
      const stepMore = event.target.closest('[data-step-more]')
      if (stepMore) {
        const raw = stepMore.getAttribute('data-step-more') || ''
        const sep = raw.lastIndexOf(':')
        const id = sep > 0 ? raw.slice(0, sep) : raw
        const clueId = sep > 0 ? Number(raw.slice(sep + 1)) : NaN
        const textEl = stepMore.parentElement.querySelector('.ev-step-text')
        const chain = (state.chains || []).find((item) => String(item.chain_id) === id)
        const clue = chain !== undefined && Number.isFinite(clueId)
          ? chainClues(chain).find((c) => Number(c.id) === clueId)
          : undefined
        if (textEl && clue !== undefined) {
          const whoFull = String(clue.who || '').trim()
          let body = tidy(String(clue.narrative || clue.what || clue.evidence || ''))
            .replace(/\s*\|\s*/g, ' · ')
          if (whoFull.length >= 2 && body.startsWith(whoFull)) {
            const rest = body.slice(whoFull.length).replace(/^[及与并，,、\s]+/, '')
            if (rest.length >= 6) body = rest
          }
          const full = textEl.getAttribute('data-full') === '1'
          if (full) {
            textEl.textContent = body.slice(0, 96) + '…'
            textEl.removeAttribute('data-full')
            stepMore.textContent = '全文'
          } else {
            textEl.textContent = body
            textEl.setAttribute('data-full', '1')
            stepMore.textContent = '收起'
          }
        }
        return
      }
      // 时间线行：点标题区展开该事件的完整脉络（线索级步骤+全文），再点收起。
      // 展开区内的可交互元素必须放行：data-more 族在前面分支已处理；
      // data-quote-ref / data-person / data-act 在后面分支处理——不加守卫的话
      // 点引用开小窗/点人物开画像都会被行折叠截胡（一点就收缩，11.11 用户反馈）。
      const tlRow = event.target.closest('.tl-row[data-chain]')
      if (tlRow && !event.target.closest('[data-more], [data-step-more], [data-stage-more],'
        + ' [data-quote-ref], [data-person], [data-act]')) {
        const id = tlRow.getAttribute('data-chain')
        const chain = (state.chains || []).find((item) => String(item.chain_id) === id)
        if (chain === undefined) return
        let detail = tlRow.querySelector('.tl-detail')
        if (detail === null) {
          detail = document.createElement('div')
          detail.className = 'tl-detail'
          tlRow.querySelector('.tl-body').appendChild(detail)
        }
        const open = detail.style.display !== 'none' && detail.childElementCount > 0
        if (open) {
          detail.style.display = 'none'
        } else {
          detail.innerHTML = '<div class="ev-path-host" data-host="' + esc(id) + '">'
            + (pathBlock(chain, true) || '<div class="ev-path-wait">正在读取…</div>') + '</div>'
          detail.style.display = ''
          // 线索明细是懒补水的：展开时若还没取到，取到后只回填这一行。
          if (state.chainLoaded[id] !== true) {
            void hydrateChains([chain]).then(() => {
              const fresh = (state.chains || []).find((item) => String(item.chain_id) === id)
              const host = tlRow.querySelector('[data-host]')
              if (fresh && host) host.innerHTML = pathBlock(fresh, true)
            })
          }
        }
        return
      }
      const facetMore = event.target.closest('[data-facet-more]')
      if (facetMore) {
        const key = facetMore.getAttribute('data-facet-more')
        state.facetOpen[key] = state.facetOpen[key] !== true
        renderFacet()
        return
      }
      const facet = event.target.closest('[data-facet]')
      if (facet) {
        const key = facet.getAttribute('data-facet')
        const value = facet.getAttribute('data-value') || ''
        // 质量分区与分级都是单选，没有「不选」态：点当前项保持不动，回到默认靠
        // 「真线索」/「推送候选」那两行，回到不限靠「全部」那行。
        if (Array.isArray(state.filter[key])) {
          // 「来源检材」是多选：点「全部」清空，点某一项加一份，再点去掉一份。
          if (value.length === 0) {
            state.filter[key] = []
          } else {
            const picked = state.filter[key]
            const at = picked.indexOf(value)
            state.filter[key] = at >= 0
              ? picked.filter((item) => item !== value)
              : picked.concat([value])
          }
        } else {
          state.filter[key] = (key === 'quality' || key === 'tier')
            ? value
            : (state.filter[key] === value ? '' : value)
        }
        // 切质量分区 = 换一个视图，分级折叠随之放开：分区里的条数就是这个分区的
        // 全部条目，否则「点 背景补记 182」进来却是 0 条（那 182 条全是 D 级）。
        if (key === 'quality') state.filter.tier = ''
        renderFacet()
        // 来源检材是四个 tab 共享的：事件还原/时间线/资金流水都要即时响应。
        // 资金明细按需两段：picked 集合变了，已拉明细失效——落在明细视图则
        // 丢包重拉（按新 picked），研判态只重扫预警无需动明细（保持 idle）。
        if (key === 'tasks' && state.tab === 'money') {
          if (state.money.detail === 'ready') {
            state.money.byTask = {}
            state.money.detail = 'idle'
            if (state.moneyCounterparty || state.money.focusModel) ensureMoneyDetail()
          }
          renderTab()
        } else if (key === 'tasks' && state.tab !== 'list') {
          renderTab()
        } else {
          renderList()
        }
        saveSnapshot()
        return
      }
      const action = event.target.closest('[data-act]')
      if (action) {
        const act = action.getAttribute('data-act')
        // 事件结论「展开/收起」：只切这一段，卡片总高由用户自己决定。
        if (act === 'claim') {
          const para = action.previousElementSibling
          if (para && para.classList.contains('ev-claim')) {
            const full = para.classList.toggle('full')
            action.textContent = full ? '收起' : '展开结论'
          }
          return
        }
        if (act === 'detail') {
          const card = action.closest('.cl-card')
          const clue = findClue(action.getAttribute('data-id'))
          if (card && clue) toggleDetail(card, clue)
          return
        }
        // 事件陈述「全文/收起」：只切这一段的高度，卡片自己不会因为鼠标扫过而跳。
        if (act === 'narr') {
          const id = action.getAttribute('data-id') || ''
          const para = action.closest('.cl-card')?.querySelector('.cl-narrative')
          const open = state.narr[id] === true
          if (open) delete state.narr[id]
          else state.narr[id] = true
          if (para) para.classList.toggle('full', !open)
          action.textContent = open ? '全文' : '收起'
          return
        }
        if (act === 'locate') {
          const clue = findClue(action.getAttribute('data-id'))
          const refs = clue && Array.isArray(clue.record_ids) ? clue.record_ids : []
          if (clue && refs.length > 0) openRecord(clue, refs[0])
          return
        }
        if (act === 'confirm' || act === 'reject') {
          const clue = findClue(action.getAttribute('data-id'))
          if (clue) await setStatus(clue, act === 'confirm' ? 'confirmed' : 'rejected')
          return
        }
        if (act === 'export') {
          exportCsv()
          return
        }
        if (act === 'money-export') {
          exportMoneyCsv()
          return
        }
        if (act === 'money-retry') {
          // 重试=预警+明细全量重扫（detail 回 idle，下次进明细视图再按需拉）。
          state.money = { loading: false, error: '', byTask: {}, anomaly: {}, detail: 'idle', anomalyOnly: true, focusModel: '' }
          renderTab()
          return
        }
        if (act === 'money-clear-cp') {
          // 清除落查词回研判态：明细已无消费方，释放（下次落查再按需拉）。
          state.moneyCounterparty = ''
          state.money = { loading: false, error: '', byTask: {}, anomaly: state.money.anomaly, detail: 'idle', anomalyOnly: true, focusModel: '' }
          renderTab()
          return
        }
        // 人物画像抽屉：关闭/重试带 data-act；pill 本身没有 data-act，
        // 点它走不到上面的 if (action) 块——检测放在块外（bind 尾部）。
        if (act === 'profile-close') {
          closeProfile()
          return
        }
        if (act === 'profile-retry') {
          openProfile(state.profile.who)
          return
        }
        // 引用对话小窗：关闭/摘要开合/跳转数据浏览。
        if (act === 'quote-close') {
          closeQuotePane()
          return
        }
        if (act === 'quote-sum-open') {
          void fetchQuoteSummary(false)
          return
        }
        if (act === 'quote-sum-refresh') {
          void fetchQuoteSummary(true)
          return
        }
        if (act === 'quote-sum-close') {
          const pane = state.quotePane
          if (pane) { pane.sum = null; renderQuotePane() }
          return
        }
        if (act === 'quote-open-record') {
          const pane = state.quotePane
          if (pane === null) return
          // 复用线索卡「定位原文」的同一交接链路：数据浏览页会打开所属会话、
          // 翻到那条消息并高亮（聊天）或落记录抽屉（其他模块）。
          try {
            sessionStorage.setItem('bcp:pendingRecord', JSON.stringify({
              taskId: pane.chainTask,
              recordId: pane.recordId,
              moduleCode: pane.locate && pane.locate.chat === true ? String(pane.locate.module_code || '') : '',
            }))
          } catch { /* 隐私模式：数据浏览只能打开到检材 */ }
          saveSnapshot()
          const message = {
            type: 'bcp:open-analysis',
            taskId: pane.chainTask,
            caseId: state.caseId,
            moduleCode: pane.locate && pane.locate.chat === true ? String(pane.locate.module_code || '') : undefined,
            recordId: pane.recordId,
          }
          if (window.parent !== window) {
            window.parent.postMessage(message, location.origin)
            return
          }
          location.href = window.BcpRouter.routeHref('data', {
            caseId: state.caseId.length > 0 ? state.caseId : undefined,
            params: {
              task: pane.chainTask,
              ...(pane.locate && pane.locate.chat === true && pane.locate.module_code
                ? { module: String(pane.locate.module_code) } : {}),
              record: pane.recordId,
            },
          })
          return
        }
        if (act === 'cluster-mode') {
          state.clusterMode = !state.clusterMode
          renderShell()
          renderList()
          saveSnapshot()
          return
        }
        if (act === 'quality-all') {
          state.filter.quality = QUALITY_ALL
          renderFacet()
          renderList()
          saveSnapshot()
          return
        }
        // 折叠提示条的「查看全部」：两道闸门一起放开，一次点到全库。
        if (act === 'fold-all') {
          state.filter.quality = QUALITY_ALL
          state.filter.tier = ''
          renderFacet()
          renderList()
          saveSnapshot()
          return
        }
        if (act === 'reset') {
          state.filter = { grade: '', category: '', direction: '', tasks: [], status: '',
            source: '', suspicion: '', quality: QUALITY_LEAD, tier: TIER_PUSH }
          state.q = ''
          const search = qs('#clSearch')
          if (search) search.value = ''
          renderFacet()
          renderList()
          saveSnapshot()
          return
        }
        if (act === 'reload') {
          // 用户点「重试」时不该再拿到 8 秒内的旧读数。
          apiBust()
          void load()
          return
        }
        if (act === 'to-cases') {
          if (window.parent !== window) window.parent.postMessage({ type: 'bcp:open-cases' }, location.origin)
          // 阶段二路径化：fallback URL 改为路径形态（§2.1）。
          else location.href = '/bcp/cases'
          return
        }
        if (act === 'to-case') {
          if (window.parent !== window) window.parent.postMessage({ type: 'bcp:open-case', caseId: state.caseId }, location.origin)
          else location.href = window.BcpRouter.routeHref('case', { caseId: state.caseId })
          return
        }
      }
      // 资金流水溯源：跳数据页定位原始记录。按钮不带 data-act（closest 匹配
      // 不到），检测必须放在 if (action) 块外——放在块内时 closest('[data-act]')
      // 为 null 直接跳过整块，点击静默失效（人物 pill 同坑，见 bind 尾部）。
      const moOpen = event.target.closest('[data-mo-open]')
      if (moOpen) {
        openMoneyRecord(moOpen.getAttribute('data-mo-open'))
        return
      }
      // 点 Top 对手方行：按对手方过滤（复用 counterparty 端点参数，前端重拉）。
      // （Top 面板已退场，保留分支兼容旧缓存快照里的残留 DOM。）
      const moCp = event.target.closest('[data-mo-cp]')
      if (moCp) {
        state.moneyCounterparty = moCp.getAttribute('data-mo-cp') || ''
        state.money = { loading: false, error: '', byTask: {}, anomaly: state.money.anomaly, detail: 'idle', anomalyOnly: true, focusModel: '' }
        renderTab()
        return
      }
      // 预警卡「只看相关流水」：明细视图聚焦该模型命中的行（rid 来自引擎 alerts）。
      // 明细按需两段：此刻才第一次拉明细（detail==='idle' → ensureMoneyDetail）。
      const moFocus = event.target.closest('[data-mo-focus]')
      if (moFocus) {
        const payload = moFocus.getAttribute('data-mo-focus') || ''
        const sep = payload.indexOf('|')
        state.money.focusModel = sep >= 0 ? payload.slice(sep + 1) : ''
        state.money.anomalyOnly = true
        ensureMoneyDetail()
        renderTab()
        return
      }
      // 明细视图「退出聚焦」等视图切换：退出后明细没有消费方，释放回 idle
      // （研判态只读预警；下次再聚焦/落查重新按需拉取）。
      const moView = event.target.closest('[data-mo-view]')
      if (moView) {
        state.money.anomalyOnly = moView.getAttribute('data-mo-view') === 'alerts'
        state.money.focusModel = ''
        if (!(state.moneyCounterparty || '').length && state.money.detail === 'ready') {
          state.money.byTask = {}
          state.money.detail = 'idle'
        }
        renderTab()
        return
      }
      // 点逐笔表的来源检材：写进共享的 filter.tasks（与左栏、其他 tab 同一状态），
      // facet 高亮 + 资金汇总收缩 + 列表/事件/时间线同步生效。
      const moTask = event.target.closest('[data-mo-task]')
      if (moTask) {
        const taskId = moTask.getAttribute('data-mo-task') || ''
        const task = state.tasks.find((item) => item.task_id === taskId)
        const name = task ? (task.archive_name || taskId) : taskId
        const picked = state.filter.tasks || []
        state.filter.tasks = picked.indexOf(name) >= 0
          ? picked.filter((item) => item !== name)
          : picked.concat([name])
        saveSnapshot()
        renderFacet()
        renderTab()
        return
      }
      // 原始记录卡的「定位」小按钮：跳数据浏览（记录卡整卡的点击是开侧边
      // 原文小窗，两者分流——先截按钮，再让整卡落到 data-record 分支）。
      const recordLocate = event.target.closest('[data-act="record-locate"]')
      if (recordLocate) {
        const clue = findClue(recordLocate.closest('.cl-card')?.getAttribute('data-id'))
        const ref = recordLocate.getAttribute('data-record') || ''
        if (clue && ref) openRecord(clue, ref)
        return
      }
      const record = event.target.closest('[data-record]')
      if (record) {
        // 引用对话小窗里的气泡：不能走下面的开小窗——那是小窗自己渲染的消息。
        if (record.closest('#clQuotePane')) return
        const host = record.closest('.cl-card')
        const clue = findClue(host?.getAttribute('data-id'))
        if (clue) openRecordPane(clue.task_id, record.getAttribute('data-record'), {
          clueId: clue.id,
        })
        return
      }
      // 引用对话小窗的翻页器（data-qp-page）。
      const qpPage = event.target.closest('[data-qp-page]')
      if (qpPage) {
        const pane = state.quotePane
        if (pane) {
          const page = Number(qpPage.getAttribute('data-qp-page')) || 1
          void loadQuoteMessages(pane.seq, page, '')
        }
        return
      }
      // 事件链原文引用 → 会话小窗：放在所有委托分支之后（.ev-ref 无 data-act，
      // 与线索卡自身点击互不抢占）。quote/note 走 data 属性带原文（渲染已
      // 截断过，DOM 文本反推会丢字）；反查不到目标的引用块没有 data-quote-ref。
      const quoteRef = event.target.closest('[data-quote-ref]')
      if (quoteRef) {
        const host = quoteRef.closest('.ev-path-host')
        const chain = (state.chains || []).find((item) =>
          String(item.chain_id) === (host ? host.getAttribute('data-host') : ''))
        if (chain) {
          const ref = {
            quote: quoteRef.getAttribute('data-quote') || '',
            note: quoteRef.getAttribute('data-note') || '',
          }
          openQuotePane(chain, { rows: chainClues(chain) }, ref)
        }
        return
      }
      // 人物画像入口（事件链人物 pill / 画像抽屉关系网行）：无 data-act，
      // 与线索卡展开等自有点击互不抢占——放在所有委托分支之后兜底。
      const personEl = event.target.closest('[data-person]')
      if (personEl) {
        openProfile(personEl.getAttribute('data-person'))
      }
    }))
  }

  restoreSnapshot()
  // 划词落查「查转账」带 tab=money 直达资金标签（URL 参数优先于快照）。
  // 宿主 iframe 链路没有 URL 参数，靠暂存词兜底切标签（词由 consumeMoneyQ 消费）。
  if (params.get('tab') === 'money') state.tab = 'money'
  applyIncomingMoneyHandoff()
  bind()
  // 人物 pill 可键盘聚焦（tabindex=0）：回车/空格同样开画像。
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return
    if (!(event.target instanceof Element)) return
    // 原始记录卡键盘可达：Enter/Space 开侧边原文小窗（卡上的「定位」按钮
    // 自己可聚焦，聚焦在按钮上时这里不拦）。
    const refCard = event.target.closest('.cl-ref-card[data-record]')
    if (refCard && !event.target.closest('[data-act]')) {
      event.preventDefault()
      const host = refCard.closest('.cl-card')
      const clue = findClue(host?.getAttribute('data-id'))
      if (clue) openRecordPane(clue.task_id, refCard.getAttribute('data-record'), { clueId: clue.id })
      return
    }
    const person = event.target.closest('[data-person]')
    if (person) {
      event.preventDefault()
      openProfile(person.getAttribute('data-person'))
      return
    }
    // 引用块同款键盘可达：Enter/Space 开会话小窗。
    const quoteRef = event.target.closest('[data-quote-ref]')
    if (quoteRef) {
      event.preventDefault()
      const host = quoteRef.closest('.ev-path-host')
      const chain = (state.chains || []).find((item) =>
        String(item.chain_id) === (host ? host.getAttribute('data-host') : ''))
      if (chain) {
        openQuotePane(chain, { rows: chainClues(chain) }, {
          quote: quoteRef.getAttribute('data-quote') || '',
          note: quoteRef.getAttribute('data-note') || '',
        })
      }
    }
  })
  // Esc 关画像抽屉（未开时不动 state——搜索框 Esc 原生清词不该有副作用）；
  // 抽屉开着时 Tab 循环限制在抽屉内（最少限度焦点陷阱：首尾互跳）。
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      const drawer = qs('#clProfile')
      if (drawer && drawer.classList.contains('show')) closeProfile()
      // 引用对话小窗同款 Esc 关闭。
      const qp = qs('#clQuotePane')
      if (qp && qp.classList.contains('show')) closeQuotePane()
      return
    }
    // 列表加载哨兵有 role="button" tabindex="0"：Enter/Space 等价滚动触发
    if ((event.key === 'Enter' || event.key === ' ') && event.target instanceof Element
      && event.target.classList.contains('cl-more')) {
      event.preventDefault()
      appendListBatch()
      return
    }
    if (event.key !== 'Tab') return
    const drawer = qs('#clProfile')
    if (!drawer || !drawer.classList.contains('show')) return
    const focusables = drawer.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')
    if (focusables.length === 0) return
    const first = focusables[0]
    const last = focusables[focusables.length - 1]
    const current = document.activeElement
    if (event.shiftKey && (current === first || !drawer.contains(current))) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && (current === last || !drawer.contains(current))) {
      event.preventDefault()
      first.focus()
    }
  })
  // 面板被切走（iframe 卸载）时也要留住位置。
  window.addEventListener('pagehide', saveSnapshot)
  // boot 即发：宿主把侧栏高亮同步到本页实际内容（§4.4 bcp:navigated）。
  if (window.BcpRouter) window.BcpRouter.notifyNavigated({ view: 'clues', caseId: state.caseId })
  // 线索首绘完成（load 内部代际号防抖）：宿主撤骨架的唯一信号（§4.3）。
  // 挂在 load 完成点：无案空态也发，宿主骨架必须能撤。
  const notifyWhenLoaded = () => {
    if (window.BcpRouter) window.BcpRouter.notifyReady()
  }
  const origLoad = load
  // 包一层：load() 落定后（成功或失败都算首绘完成）发就绪信号。
  load = async function () {
    try {
      await origLoad()
    } finally {
      notifyWhenLoaded()
    }
  }
  void load()
})()
