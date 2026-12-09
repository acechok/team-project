# BCP 取证分析套件 — Windows 内网部署说明

**业务版本 2.3**（登录页页脚、账号菜单里显示的版本号，与 `GET /bcp/api/version`
一致）。**部署包版本 v5.6.7**。

本包为**零依赖离线部署包**：目标机无需 Node、无需 Python、无需外网访问。
解压后按本文 3 步完成部署。**不含任何案件数据**；案件数据由运行时在使用中产生。

> **从旧版本升级请直接看第 13 节「版本升级（保留全部历史数据）」**，
> 不要用「新包覆盖旧目录 + 拷回 data」的土办法——会丢 AI 会话历史。

## v5.6.7 变更（相对 v5.6.6）

**修复：全新目录首次部署无法启动**（`profile "bcp" does not exist`）。

- 根因：zip 不携带 `dsh-home`（账号/审计/模型配置等运行期状态），而 app-boot
  要求 `<dsh-home>\profiles\bcp\` 下存在 `package.json` 等 4 个 profile 文件才
  能加载 bcp 档案。老部署是当初手工 `dsh plugin add` 时生成的，v5.6.6 及更早
  的 zip 全新解压后缺失，start.cmd 也没有引导步骤。
- 修复：新增 `scripts\profile-seed\` 四件套模板（package.json / cordis.yml /
  pnpm-workspace.yaml / cordis.patch.yml），start.cmd 首次启动时检测缺失自动
  播种。种子**不含** LLM providers——基础路由由服务启动时从 config.cmd 的
  `LLM_CHAT_*` 镜像合成，模型配置页保存的会话模型由宿主运行时写入。
- 已有部署（v5.6.6 及更早）不受影响，无需操作；此修复只影响"从 zip 全新解压"
  的首次部署。若已有部署损坏需手工修复：把 `scripts\profile-seed\` 下 4 个文件
  复制到 `dsh-home\profiles\bcp\` 后重启即可（不要复制整个 dsh-home）。

## v5.6.6 变更（相对 v5.6.5）

**读性能优化（本轮重点，针对「打开旧案件偶发慢」）：**

- **模块树计数物化**：每案件库新增 `module_stats` 汇总表（后台回填、写路径
  增量维护、读取时 `SUM(total)` vs `COUNT(*)` 校验，三重回退到原 GROUP BY
  老路径）。模块树加载从全表聚合（15 万行 SSD ~190ms / HDD 数秒）降到
  毫秒级直读；数值漂移 6 小时自动对账兜底。
- **缓存定向失效**：保存线索/审核等纯元数据写不再作废该案件的模块树、
  会话索引等数据域缓存（原为全清），消除「存条线索回列表卡一下」。
- **browse 连接池**：消息浏览接口复用驻留连接（默认 4 条，可调
  `BCP_BROWSE_CONNS_CAP`），不再每页裸开/关闭数据库连接；探针+异常双回退。
- **后台预热**：服务启动 2 秒后自动预打开最近活跃的最多 `BCP_STORES_CAP`
  个案件库，消除冷启动「第一击慢」。

**交互修复：**

- 会话列表滚动位置保持：点选会话/翻消息页不再弹回顶部（换账号、切
  全部/私聊/群聊、改搜索词仍正常回顶）。

**配置默认值调整：**

- `BCP_STORES_CAP` 默认 8 → **16**：面向约 20 个并发账号的场景 sizing，
  避免「第 9+ 个案件轮流访问反复完整建库」（物化计数落地后每槽更轻，
  16 槽最坏上界约 3.2GB，实际远低）。8GB 内存小机器可改回 8（§12a）。

## v5.6.5 变更（相对 v5.6.4）

**稳定性 / 正确性修复（本次重点）：**

- **静态资源 404 根治**：静态文件 ETag 改为**内容哈希**（SHA-1 截断），并统一
  支持弱校验 `W/` 前缀与 `If-None-Match` 比对；`index.html` 同步打内容指纹。
  此前文件时间戳级 ETag 在解压/复制后失真，导致浏览器缓存错乱、脚本 404
  （需 Ctrl+F5 强刷才能恢复）。升级本版本后无需强刷。
- **数据浏览页（应用树）不再静默丢行**：会话索引（chatIndex）加载失败时自动
  重试一次，仍失败则页面顶部弹提示并保留其余数据；不再无声吞掉整棵应用子树。
- **数据浏览页细节修复**：折叠状态异常隐藏行（boot 归一化时统一展开）、
  more/less 截断语义固定为"未展开显示 more、展开后显示 less"。

**专家系统增强（相对 v5.6.4 的功能扩展）：**

- `experts.ts` 扩展（+546 行）：专家库增删改、审计追踪、调用统计等后端能力；
  路由层新增对应 API 并在 `types.ts` 补齐契约。

**工程质量：**

- oxlint 全量清理：自动修复全部可修复项（496→152），移除 6 个孤立 type
  import，回归基线收紧 481→160（`verify.ps1`）。tsc×2 / vitest（21 用例）/
  py_compile / lib markers / py 静态调用全绿。
- 打包排除运行期产物（`runtime/.links-restored`、`runtime/patch.yml`、
  `runtime/bcp-server.env`、`__pycache__`），首启 junction 重建路径与 v5.6.4
  保持一致。

## v5.6.1 变更（相对 v5.6.0）

**导入提速（本次重点）：**

- **大检材包导入提速 ~35%**：超过 5 万行的检材包导入时自动跳过 FTS 全文
  索引写入（`BCP_FTS_MAX_ROWS` 可调，设 0 恢复旧行为）。实测 10.4 万行 /
  59 文件的标准包从 15.9 秒降到 12.2 秒（`store.exec` 5.7s → 1.8s）。
  **检索结果不变**：这类库的检索本就以精确 `instr`/`LIKE` 为主路径（FTS 与
  LIKE 在 10 万行库上实测等速、unbounded 召回逐 id 一致、total 计数口径恒走
  LIKE），小包（<5 万行）仍正常建 FTS 不受影响。
- **空 FTS 表防线**：库存在但 FTS 表为空时（大包降档导入的库），检索层自动
  整体回退精确匹配，修掉「关键词实际存在却报 0 命中」的隐患（实测 'http'：
  MATCH=0 而 instr=19471 条）。对 FTS 完好的旧库零影响（77ms 检索照常）。

**正确性自证（同包前后对照，104,389 行 / 59 文件 / 42 模块）：**

records / modules / entities / chat_conversations / deleted 计数 / occur_ts
非空计数 / `LIKE '微信'` 命中数，新旧库七项全部逐项一致；`run_query` 在
FTS 完好库与空表库上返回完全相同的结果集。八项回归（tsc×2 / vitest /
py_compile / lib markers / oxlint / py 静态调用 / HTTP smoke）全绿；
超时取消（8s 期限 502 + 30 秒内库消失）与磁盘预检（150GB 假包 0.00s 返
507）两条既有验证不回退。

## v5.6.0 变更（相对 v5.5.2）

**报告与可视化（本次重点）：**

- **报告里能画图了**：导出的 HTML 研判报告内置 Mermaid 渲染（资金流向图、
  分层角色关系图、事件时间轴），离线打开即出图，不联网、不加载外链。
  研判提示词同步给出画法规范（分层角色图分四层：核心/中间/外围/沉默族），
  并放行 `subgraph` / `classDef` 语法；非法图会降级成代码块，不会白屏。
- **报告版式固定四段**：案情概览 → 方向覆盖 → 线索与事件链 → 资金结论，
  导出后可直接归档。

**研判能力：**

- **文档类检材入库**：Word/PDF/文本类检材可直接上传解析入库（新增模块族
  `documents`），50 MB / 30 个文件 / 60 秒限额，超限只跳过不报错。
- **数值下钻三工具**：`bcp_pivot`（透视）、`bcp_anomaly_detect`（异常检测）、
  `bcp_time_series`（时间序列）——资金流水不再只能看样板切片，可以按维度聚合。
- **统一时间轴 `bcp_timeline`**：六类数据源（聊天/通话/转账/位置/媒体/其他）
  升序合成一条时间轴，事件还原直接照抄引擎输出，不再各自排序打架。
- **会话笔录对账**：研判时可直接读会话里附的笔录 Word（`bcp_read_document`，
  只读不落库），先提炼要点再用 `bcp_query` 逐项与检材对账。
- **线索类型扩到 28 类**：新增涉传销/涉走私/涉洗钱/涉敲诈勒索/涉网暴/
  涉侵犯个人信息/涉黑客攻击/涉帮信，并修掉「姓黄/消毒」被误判涉黄的误伤规则。

**性能与稳定性：**

- **关键词检索提速 6~15 倍**：检材库新增 FTS 三态硬闸（命中 0 条直接短路；
  ≤2 万条走 FTS；超大命中量回退精确 `instr`），三个检索工具从 250~660 ms
  降到 16~50 ms。**结果集与旧版逐条等价**（7 个真实库回归）。
- **平台识别**：区分 Android / iOS / HarmonyOS，型号与系统版本从元数据映射表
  反查（不再把取证设备自身型号当手机型号）。

**账号与安全：**

- **空闲 2 小时自动登出**：连续 2 小时无人工操作即失效，再访问需重新登录；
  后台轮询（进度条、队列状态）不算操作，不会把会话「吊住」永不退出。
  ⚠️ 研判等后台作业不受登出影响，重登后回到原会话继续看。
- **用户管理新增「上次登录」列**：显示本地时间 `YYYY-MM-DD HH:mm`，
  从未登录显示「从未登录」。


## v5.5.1 变更（相对 v5.5.0）

按内网实战复盘（线索方向搞反、引错记录、暴力方向漏检、看图失败、无法改错）
落地的十项研判质量修复：

**P0 — 线索库可纠错、检索派生化：**

- **线索更正与软废弃**：新增 `bcp_update_clue` / `bcp_retire_clue` 工具。
  落库线索发现写错可当场更正（七何字段级修订，历史留痕）；无法修复的
  软废弃（保留取证痕迹、指向替代线索 id），前端线索页灰态展示「已作废 → #替代id」。
  废弃线索不可再锚定事件链、不出现在全量报告导出。
- **高频异常词挖掘 `bcp_term_mine`**：对检材全库文本做 2~4 字 n-gram 词频统计，
  自动过滤元数据噪音；研判开场即挖一轮——不在任何预置词表里的词也能被
  数据本身带出来（方向词表枚举不完，主力从数据派生）。

**P1 — 说话人方向、引用质量、实锤自检：**

- **消息方向自动渲染**：`bcp_query` 返回聊天记录自动带「方向」首键
  （`[本机发送] 昵称:` / `[对方发来] 昵称:`），模型不再从语气猜谁说的
  （内网实录里「沉默是金说你也有责任」方向搞反的失误根除）。
- **落线索引用三道闸**：`bcp_save_clue` 强校验——引用 record_id 必须存在、
  evidence 必须是所引记录的逐字引文（去空白归一比对，转述/概括被拒）、
  引用记录时间跨度超 48 小时给出软警告（防把两个事件混进一条线索）。
- **direct 级线索收尾自检**：研判收尾前逐条回查实锤线索的原始记录，
  引文或方向不符自动更正/作废重落，汇总报「复核 N 条更正 M 条」。

**P2 — 覆盖与鲁棒性：**

- **媒体查找三层兜底**：`bcp_media_look` 对带 uuid 后缀/错目录前缀的 path
  做文件名模糊匹配；record_id 无映射时从正文正则提取媒体路径；
  全失败时报错直接列出落盘候选文件——内网「看图说话断链」根因修复。
- **工具参数容错**：模型把数组参数传成裸字符串（`"a,b"` 而非数组）时
  自动纠正（JSON 解析 → 分隔符切分），schema 红字重试大幅减少。
- **时间戳质量警示**：`bcp_stats` 总览附带 `time_quality`
  （空时间/1970 前垃圾值/未来时间计数），时间轴分析主动降权脏数据。
- **紧急号码呼出第七规则**：异常扫描新增呼出 110/120/119/122 强制告警
  （score 92 置顶），0 命中也报「已扫描 N 条未发现」保证覆盖可审计。
- **群消息发送者聚合**：新增 `bcp_group_senders`——按群+发送者统计消息量、
  首末发言时间，wxid+昵称映射直接可引用（「谁在这个群说话最多」一查即答）。

## v5.5.0 变更（相对 v5.4.1）

**AI 研判链路升级：**

- **「交给 AI 会话研判」开场指令全面重写（七步研判法）**：全案统计规划 →
  六大方向逐一检索（换词重扫、行话先查知识库、可疑图片/视频看图说话）→
  资金方向异常预警逐笔复核 + 全量流水下钻 + 交叉验证（命中族与**沉默族都记录**，
  沉默是排除性证据）→ 线索按七何要素饱满落库 → 事件链按**最高检电子证据六链
  归并**建链（每条链标注六链归类，无证据支撑的明确写「无」）→ 导出 HTML 研判
  报告（含方向覆盖清单、线索清单、事件链、资金异常预警结论）。
- **研判入口收敛为唯一**：「一键深度研判」按钮已移除，统一走
  「交给 AI 会话研判」（AI 分析页左栏勾选检材后点击）。
- **引擎提示词瘦身**：核心纪律外置为 `prompts\core_rules.md`（可按案件类型
  直接改文件，带热更新），开场指令浓缩进主线七步，避免提示词过重稀释模型注意力。

**线索页（证据研判）升级：**

- **引用原文溯源侧栏**：线索卡里的引用块点击后，右侧弹出原文溯源侧栏，
  逐字定位到原始记录（长串自动换行）。
- **事件还原时序修复**：事件链节点顺序尊重研判模型提交的叙事弧线，
  不再被前端按线索时间重排打乱（此前会把「规避」节点排到全链最前）；
  空壳节点不再渲染；节点日期改为与节点正文同源。

**模型接入修复：**

- **会话聊天路由上下文长度可配置**：新增 `LLM_CHAT_CONTEXT_LENGTH` /
  `LLM_CHAT_MAX_TOKENS`（`config.cmd`），长轮次研判不再被错误的
  128K 窗口静默截断。默认 230000/8192，请按真实网关窗口调整。
- **`/v1` 后缀自动处理**：`LLM_CHAT_BASE_URL` 会自动为
  `LLM_API_URL` 追加 `/v1`（大多数 OpenAI 兼容网关需要）；
  手工指定了带 `/v1` 的地址则原样使用。

## v5.4 修复（相对 v5.3）

- 修复**左侧导航栏两组状态错乱**（三个相关 bug）：
  1. 在 AI 分析等模块刷新页面后，左栏「案件列表」与六个功能模块同时出现
     （按设计两者互斥：案件列表属一级页，六模块属案件详情页）。
  2. 打开案件后返回案件列表，刷新页面会自动跳回之前打开的案件信息页。
  3. 案件内点头像 →「用户与模型管理」无反应；以及先开过案件的标签页用
     深链进入用户管理时，左侧栏仍显示六个功能模块、管理入口被隐藏。
- 现在：返回列表刷新**停在列表**；进入用户管理/模型配置后左侧栏正确显示
  「案件列表 / 用户管理 / 模型配置」，刷新后保持；管理面板可正常返回案件列表。

## v5.3 修复（相对 v5.2）

- 修复**其它电脑（局域网客户端）用普通账号访问时**，AI 分析页「分析范围 / 检材绑定」
  区域空白、无法进行 AI 分析的问题。
- 跨账号会话（403）不再静默留白：改为显示**可行动的中文错误卡与「刷新」按钮**；
  当前账号确实无可用检材时，显示**明确的空态提示**，并说明下一步该怎么做。
- **收敛越权读取**：普通用户在没有案件上下文时，不再能读到全库其他账号检材的
  档案名与记录数（此前会泄漏）。
- **部署提示**：普通用户只能分析**归属自己**的案件——请用 `admin` 登录，或由 `admin`
  把案件归属分配给该用户，或让用户自建案件并用「本地文件」上传检材；
  **换过账号的浏览器请先清除该站点数据**（Cookie / 站点数据），再重新打开入口链接。

---

## 1. 包结构

```
bcp-forensics-suite\
  app\                # 应用源码树 + node_modules（pnpm isolated 布局，junction 链接见下）
  runtime\
    node\node.exe     # 官方 Node v22.22.2 (win-x64)
    python\           # 官方 Python 3.13 embeddable (win64)
    wheelhouse\       # 离线 wheel 备份（仅换机重装 Python 依赖时使用，日常不需要）
  dsh-home\           # DSH 主目录（profiles\bcp 首启自动补齐插件链接）
  data\               # 运行数据（workspace / uploads / logs，首启自动创建）
  scripts\            # 部署辅助脚本（render-patch.ps1 / restore-links.ps1 / links.txt /
                      #   gc-orphan-tasks.mjs / backup-data.ps1 / migrate-sessions.ps1 /
                      #   upgrade-migrate.ps1  ← 版本升级搬数据用，见第 13 节 /
                      #   space-audit.mjs      ← 磁盘盘点与旧数据清理，见第 14 节）
  config.cmd          # ★ 配置文件（用记事本编辑）
  start.cmd           # 启动（每次启动重新渲染 patch.yml）
  stop.cmd            # 停止
  gc-orphan-tasks.cmd # ★ 磁盘体检：孤儿检材库 + 半成品检材（只读，加 --delete 才删）
  space-audit.cmd     # ★ 空间盘点与清理：快照/旧副本/缓存（只读，加 --clean 才删）
  patch.template.yml  # 部署补丁模板（不要直接运行，由 start.cmd 渲染）
  README-部署.md      # 本文件
```

> **关于 junction 链接**：zip 压缩包无法携带 NTFS junction，因此
> `app\node_modules` 的 pnpm 链接由 `start.cmd` 首次启动时按
> `scripts\links.txt` 清单自动重建（约 9000 条，无需管理员权限，
> 首次启动会多花 1~3 分钟）。请**始终用 start.cmd 启动**，不要
> 手工从 app 目录直接运行 node。

## 2. 部署步骤

1. **解压**到目标机任意本地磁盘目录。
   ⚠️ 推荐路径**纯 ASCII、不含空格和单引号**（例如 `D:\bcp-forensics-suite`）；
   中文目录已实测可用，但启动窗口里路径回显可能显示为乱码（仅显示问题，
   功能不受影响），正式部署仍建议优先 ASCII。
   ⚠️ 解压到**本地物理磁盘**，不要放在网络共享/UNC 路径上。
2. **编辑 `config.cmd`**（记事本打开）：
   - `BCP_PORT`：Web 端口，默认 `3082`（`config.cmd` 里现值）；
   - `BCP_HOST`：默认 `127.0.0.1`（仅本机访问）。局域网访问见第 4 节；
   - `LLM_API_URL`：内网大模型 OpenAI 兼容端点，**只写到域名（或域名:端口）**，
     不要带 `/v1` 或 `/chat/completions`（引擎会自行拼接 `/chat/completions`）；
   - `LLM_API_KEY`：内网网关的 API Key（为空时聊天与大模型分析不可用，取证解析不受影响）；
   - `LLM_MODEL`：模型名；
   - `LLM_CHAT_BASE_URL`：会话聊天路由的 baseURL，默认 `<LLM_API_URL>/v1`，
     `/v1` 后缀已自动处理，一般无需填写；
   - `LLM_CHAT_CONTEXT_LENGTH` / `LLM_CHAT_MAX_TOKENS`（v5.5.0 新增）：
     会话聊天路由的**真实**上下文窗口与最大输出。默认 230000/8192。
     ⚠️ 若网关实际窗口较小（如 32768），务必改成真实值——研判护栏按它标定，
     填大了会导致长轮次研判在中途撞墙静默结束；
   - `BCP_LAUNCH_TOKEN`：固定入口 URL 的令牌（默认已设，收藏一次即可）。
3. **双击 `start.cmd`**。脚本会自动完成首启初始化（数据目录、插件链接、
   patch 渲染），后台拉起服务并等待就绪，成功后打印访问地址。
   日志在 `data\logs\server.log`。停止：双击 `stop.cmd`（或关掉 `bcp-server`
   窗口/再次运行 start.cmd 前先 stop）。

## 3. 访问与首次登录

- 本机：浏览器打开 `http://localhost:<端口>/`（脚本会把 `127.0.0.1` 与
  `::1` 都打通，`localhost` 直接可用）。
- 首次访问的会话认证由服务端一次性授权链接完成，见服务启动后日志/控制台提示
  （`config.cmd` 里设了 `BCP_LAUNCH_TOKEN` 时，这个入口 URL 每次启动都不变，
  收藏一次即可）。

**首次登录三步**（这一步会挡住很多人，先看清楚）：

1. **取初始密码**：第一次启动时服务端会随机生成 admin 的初始密码并打印在
   `data\logs\server.log`（也回显在启动窗口）里，长这样：

   ```
   [bcp] bootstrap admin created: username "admin", one-time password "8BuiNKx5fcer"
   ```

   这串只打印一次，**请立刻记下来**。之后若忘了，见第 6 节最后一条。
2. 用 `admin` + 这串初始密码登录。
3. **系统强制要求改密码**（至少 8 位、含两类字符），改完才进主界面。
   新密码请按内网密码规范设置并妥善保管。

> `admin` 是超级管理员：能看到、能删除所有案件。取证场景建议部署后到
> 「用户管理」给每位调查员单独建账号，日常不用 admin 操作。

### 3.1 客户端浏览器要求

前端产物按 **ES2022** 构建，样式依赖 `:has()` / `:where()` / CSS 变量 /
`ResizeObserver` / ES Module，所以对浏览器内核对硬门槛：

| 场景 | 版本 | 说明 |
|---|---|---|
| 推荐 | Chrome / Edge **110 及以上** | 完整体验，状态标签底色正常 |
| 最低 | Chrome / Edge **105** | `:has()` 从 105 起支持，低于此布局会错乱 |
| **Windows 7** | Chrome **109.x** / Edge **109.x** | Win7 上能装的最后版本，见下方说明 |
| 不支持 | IE 全系、360/QQ 浏览器「兼容模式」（IE 内核） | 打开即白屏 |
| 不推荐 | Firefox ≤ 120（含 Win7 可用的 115 ESR） | 缺 `:has()`，多处布局与交互样式失效 |

**Windows 7 具体说明**

- Chrome 109 是 Google 最后一个支持 Win7 的版本（要求 Win7 **SP1** 且已装
  SHA-2 代码签名补丁），Edge 109 同理；两者内核相同，选哪个都行。
- 用 109 运行本系统**功能完整**：登录、案件管理、检材导入、AI 研判、报告
  导出全部可用。
- 唯一可见退化是「状态标签」的背景色 —— 那些底色由 `color-mix()` 生成，
  Chrome 111+ 才有，109 上标签变为无底色（文字与边框正常），不影响任何操作。
  若这条视觉差异不能接受，只能把客户端升到 Win10/Win11 并用新版浏览器。
- 不要用 360 / QQ 浏览器的「兼容模式」；其「极速模式」内核版本参差，
  需 ≥ 109 才可用，建议直接装 Chrome 109。

**验证方法**：打开系统后按 `F12`，Console 无红色报错、Network 中静态资源
全部 200、案件列表与研判面板能正常展开，即为兼容。

## 4. 局域网访问（其他机器访问本服务）

服务端出于安全设计**拒绝通配绑定**（`--host 0.0.0.0` 会被拒绝），必须绑定一个
具体网卡地址。要让内网其他机器访问：

1. 查服务器内网 IP（`ipconfig`，例如 `192.168.110.61`）；
2. 编辑 `config.cmd`：
   ```
   set "BCP_HOST=192.168.110.61"
   ```
3. 重启（先 `stop.cmd` 再 `start.cmd`）；
4. 其他机器浏览器访问 `http://192.168.110.61:<端口>/`。

规则说明：

- **绑定 IP 本身永远被信任**：用 `http://<BCP_HOST>:<端口>/` 直接访问即可；
- 如果客户端通过 **DNS 名称/反向代理**访问（即浏览器地址栏的域名不是绑定 IP），
  需要在 `config.cmd` 里把该域名加入 `BCP_TRUSTED_HOSTS`（空格分隔多个）；
- 防火墙：确保 Windows 防火墙放行该 TCP 端口
  （`netsh advfirewall firewall add rule name="BCP-3082" dir=in action=allow protocol=TCP localport=3082`）。

## 5. Python 引擎说明（无需安装任何东西）

- 包内 `runtime\python` 是官方 **Python 3.13 embeddable**，解释器路径已写进
  渲染后的 patch（`pythonExecutable`），**不依赖目标机 PATH 里有没有 python**；
- 取证引擎的第三方依赖（pydantic/aiohttp/py7zr 等）已经随包放在
  `app\packages\bcp\bcp-data-service\assets\engine\vendor`，由引擎自动加载；
- 可选组件 `sqlite-vec` / `numpy`（向量检索/相似度）当前未随包启用，引擎会
  **自动优雅降级**为字面/规则检索，功能不受影响。如需启用，见第 7 节；
- `runtime\wheelhouse` 是离线 wheel 备份，**日常部署不需要**，仅当更换了
  Python 或需要启用可选组件时使用（见第 7 节）。

## 6. 常见问题

**Q: 启动时刷屏 `ANOMALY: use of REX.W is meaningless (default operand size is 64)`**
无害噪音，**不影响功能**。这是 Node.js 在部分杀毒软件/终端防护注入进程时产生的
反汇编警告（Node 官方已知问题），只污染控制台显示。判断服务是否正常以此为准：
出现 `Server is starting on port ...` 且最终打印 `BCP Forensics Suite is running.`，
或浏览器能打开登录页，即为正常。真正的错误要看 `data\logs\server.log`
（日志文件不含此噪音）。

**Q: 启动报「TCP port 3082 is already in use」**
端口被占用（很可能是另一个实例还在跑）。先 `stop.cmd`；若占用的是别的程序，
改 `config.cmd` 里的 `BCP_PORT`。

**Q: 启动后打不开页面**
看 `data\logs\server.log`。常见原因：端口不对、`BCP_HOST` 填了不存在的网卡 IP、
防火墙拦截（见第 4 节）。

**Q: 模型对话报 MISSING_CREDENTIAL / 401**
`LLM_API_KEY` 没填或不对。填好后 `stop.cmd` + `start.cmd` 重启
（patch 每次启动都会重新渲染，无需手工改 yml）。

**Q: 页面能开但「证据数据中心」报 engine_unavailable**
Python 引擎没起来。检查 `data\logs\server.log` 里的 Python 相关报错；
确认杀毒软件没有拦截 `runtime\python\python.exe`。

**Q: 启动报 `Cannot find package 'tsx'`**
说明 node_modules 的 junction 链接没有重建成功（首启被打断或 app 目录不完整）。
处理：删除 `runtime\.links-restored` 标记文件后重新运行 `start.cmd`，
脚本会按 `scripts\links.txt` 清单重新重建全部链接；若再次失败，请对照
启动输出中 restore-links 的报错检查 app 目录是否完整。

**Q: ⚠️ 绝对不要在目标机执行 `pnpm install`！**
`app\node_modules` 是完整可运行的 pnpm isolated 布局（含 junction 链接），
**开箱即用，永远不要**在目标机上跑 `pnpm install` / `pnpm update` / `npm i`。
安装动作是"对账重建"，一旦中途失败或离线缺源，node_modules 会残废且无法修复。
`dsh plugin add` 等会触发 pnpm 的命令同样禁止。

**Q: 如何升级？**
见第 13 节「版本升级（保留全部历史数据）」。推荐走 **路线 B（旁路迁移）**：
新包解压到另一个目录，用 `scripts\upgrade-migrate.ps1` 一条命令把旧数据搬过去，
旧目录原封不动留着当回滚快照。部署根路径变了也能升级（脚本会改写 AI 会话目录名，
见 13.6），但**能不换路径就别换**。

**Q: 重启 / 断电 / 强杀进程之后，要不要做检查？**
**要，必做**。数据包解析过程中如果进程被终止，会留下两类"库里有、界面上看不出"
的残留，`gc-orphan-tasks.cmd` 专门查这两类：

1. **孤儿检材库** —— 引擎已建好 `data\workspace\task_<id>.db`，但登记没落盘，
   界面上完全看不到，只能靠脚本发现。一个库通常百 MB 级，会一直堆到磁盘满。
2. **半成品检材** —— 登记落了、数据只到中断那一刻（实测一个 15.7 万行的包只剩
   5.2 万行），`archive_name` 退化成 task id、没有源包路径。**界面上和正常检材
   几乎一样，极易被当成完整证据去研判**，务必人工确认后删除。

用法（在部署根目录打开命令行）：

```
gc-orphan-tasks.cmd            :: 只体检，不改任何东西（默认）
gc-orphan-tasks.cmd --delete   :: 顺带删掉列出来的孤儿库文件
```

若已改过 admin 密码，加 `--pass 你的密码`（端口和入口 token 自动从
`config.cmd` 继承）。建议：**重启前先看左列有没有「解析中」**，等它跑完再停；
重启后固定跑一次体检。

**Q: 上传的数据包和导出的报告会占满磁盘吗？**
会逐渐变多，且**不会自动清理**：上传落盘的原包副本在
`data\workspace\evidence\`，报告在 `data\workspace\reports\`，检材库在
`data\workspace\`（每个检材库约为原包的 2~4 倍）。三者都不会随案件删除而回收，
建议定期按需清理并做好备份（`scripts\backup-data.ps1`）。磁盘剩余低于 5 GB 时
`start.cmd` 会告警。

**Q: 换了目录/盘符还能用吗？**
**能跑，但不建议**。所有功能路径（DSH_HOME、数据目录、Python 解释器、插件
链接）都在启动时按实际部署根目录重新解析，移动整个包后直接 `start.cmd` 即可。
**但 AI 会话历史会「看起来丢了」**：会话记录是按案件工作目录的绝对路径
分目录存放的（`dsh-home\sessions\--D-xxx-data-workspace-cases-case_xxx--\`），
根路径一变，旧会话目录就与新的案件路径对不上，历史研判对话在界面上看不到
（文件还在，只是索引不到）。确需迁移时用 `scripts\migrate-sessions.ps1`
（见第 13 节最后一段的「必须换路径怎么办」）。
（若移动后首次启动报 junction 相关错误，删除 `dsh-home\profiles\bcp\node_modules`
目录后重启，脚本会自动重建链接。）

**Q: 忘了 admin 密码怎么办？**
用**另一个 admin 账号**登录，在「用户管理」里对该账号点重置，系统会生成新的
一次性密码并回显给他，下次登录强制改密。
如果**唯一**的 admin 密码也丢了：不要删 `data\workspace\users.json` 自己重来
（会丢用户表与案件归属关系），请联系维护方按数据恢复流程处理。

## 7. （可选）启用向量检索组件 / 重装 Python 依赖

仅当需要 `sqlite-vec` / `numpy` 向量检索时操作，需要一台**有外网**的机器：

1. 用有网机器同版本 Python 3.13 (win64) 准备 wheel（包内 `runtime\wheelhouse`
   已带一份常用 wheel，可直接用）；
2. 把 wheelhouse 拷到目标机包内，然后在目标机执行：

   ```
   cd /d <部署根>\runtime\wheelhouse
   ..\python\python.exe -m pip install --no-index --find-links . sqlite-vec numpy -t ..\python-site
   ```

   embeddable Python 默认不带 pip：先解开限制——编辑
   `runtime\python\python313._pth`，取消 `#import site` 前的 `#`，并追加一行
   `Lib\site-packages`；pip 需要时用包内 `runtime\wheelhouse` 里的
   `get-pip.py`（如有）或从有网机器拷贝。
3. 在 `patch.template.yml` 的 `bcp-data-service` 渲染结果中无需改动：
   引擎会自动尝试加载缺失模块。

（第 2 步为高阶操作，默认部署**完全不需要**执行。）

## 8. 安全提示

- `config.cmd` 与渲染产物 `runtime\patch.yml` 中含明文 API Key，
  请按内网保密要求管理该目录的访问权限；
- 服务只绑定单一具体地址，不会监听全网卡；如需更严格控制，可在防火墙上
  限制来源网段。

## 9. 注册为 Windows 服务（开机自启 + 崩溃自动拉起）

需要 `nssm.exe`（https://nssm.cc/download ，放进 `scripts\` 目录）。
在**管理员**命令行执行一次：

```
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-service.ps1
net start BCPForensics
```

- 服务跑的是 `scripts\service-wrapper.cmd`：它先执行 `start.cmd`
  （首启 junction 重建、补丁渲染、HTTP 级就绪探针全部复用），然后持续
  监视 `http://127.0.0.1:<端口>/bcp/login`，进程退出由 NSSM 以 5 秒
  退避自动重启；
- 日志：`data\logs\service-out.log` / `service-err.log`（10 MB 轮转）；
- 卸载：`scripts\remove-service.ps1`。
- `start.cmd` 现在自带两级就绪探针（TCP + HTTP），手动启动同样受益：
  探针通过时登录页必定可打开，不会再出现「端口通了但页面 401」的窗口期。

## 10. 数据备份（账号、案件登记、模型配置）

`data\workspace` 里是唯一不可重建的状态（用户账号 users.json、案件
登记、研判产出库）。每日备份（管理员命令行执行一次即可）：

```
schtasks /Create /TN "BCP-Backup" /SC DAILY /ST 02:00 /TR
  "powershell -NoProfile -ExecutionPolicy Bypass -File <部署根>\scripts\backup-data.ps1"
```

- 手动备份：直接运行该 ps1（可选 `-Keep 30`，默认保留 30 天）；
- 备份落在 `data\backups\<时间戳>\`；上传缓存（可由源压缩包重新导入）
  不备份。

## 11. 审计日志

安全相关动作自动追加到 `C:\Users\<服务账号>\.dsh-bcp\audit.log`
（JSON 行）：登录成功/失败（含锁定）、登出、账号增删/停用/提权/重置
密码、检材删除、报告导出、研判启动/取消、越权访问被拒。
排查问题时：`type audit.log | findstr "denied"`。

## 12. 磁盘水位

`start.cmd` 每次启动打印部署盘剩余空间；低于 5 GB 给出 WARN——
检材导入与研判写库可能中途失败，请及时清理或扩容（清理方法见第 14 节）。

## 12a. 内存预算（多用户部署参考）

服务进程内存大体由四块构成，估算公式与经验值如下：

| 组成 | 估算公式 | 经验值 |
|---|---|---|
| Node 宿主 + TS 服务 | 固定底座 | ~150-300 MB |
| ASR/视觉模型预热 | 是否启用自动识别（`BCP_ASR_AUTO` 等） | 常驻 ~1-2 GB |
| 任务常驻存储池 | `BCP_STORES_CAP`（默认 16）× ≤0.2 GB/槽 | 默认档 ≤3.2 GB（实际远低，计数已物化） |
| 答案缓存池 | `BCP_CACHE_CAP`（默认 96）× 数十 MB/槽 | 默认档 ~2-4 GB |
| 解析中的临时峰值 | 单个大包解析（ASR/视觉批量识别） | 峰值 +1-3 GB |

**推荐档位**（16 GB 内存机器）：

| 场景 | BCP_STORES_CAP | BCP_CACHE_CAP | 预期服务总内存峰值 |
|---|---|---|---|
| 1-3 人 | 8（可下调） | 96 | ~4-6 GB |
| 5-10 人 | 16（默认） | 96 | ~5-8 GB |
| 10-20 人 / 大包 20 万条级 | 16-24 | 128 | ~7-10 GB，建议 32 GB 机器 |

调整方法：`config.cmd` 里改 `set "BCP_STORES_CAP=..."`（改完重启服务生效）。
8 GB 内存小机器建议改回 8；过小会出现「案件轮流访问反复完整建库」的偶发慢。

## 12b. 运维须知（2026-12-01 优化批新增行为）

本节汇总性能与多用户优化批（第 1-3 批 + 审计扩展）落码后，运维需要知道的行为口径：

**审计日志（G4 可追溯）**
- 位置：`<用户主目录>\.dsh-bcp\audit.log`，一行一条 JSON（ts/action/user/详情）。
- 覆盖：登录/登出、案件增删改与改派、检材导入/删除、线索保存与审核、证据链构建、报告导出、会话绑定、用户管理全套、改密、越权拒绝（task.denied 等）。
- 查询：Web 界面侧边栏「审计日志」（仅管理员可见），支持按用户/动作（`clue.*` 表示一族）/检材或案件 id 过滤，「加载更早」翻页。
- 维护：append-only 持续增长；建议按月归档（复制走后改名 `audit-YYYYMM.log`，服务会自动新建）。审计写失败不影响业务请求（尽力而为设计）。

**静态资源指纹缓存（P2）**
- 页面脚本/样式按文件内容+修改时间生成指纹 URL，响应带 `immutable` 一年缓存——浏览器**跨版本不再重复下载**（升级后指纹变化自动拉新）。
- 运维含义：升级后**无需**让用户强刷（Ctrl+F5）；若见旧脚本行为，先确认服务已重启（指纹由运行时注入）。

**后台建索引（A2）**
- 首次打开一个「老库」（此前未在本进程建过覆盖索引）时，首个请求可能走整表扫（大库 HDD 上秒级），同时后台线程在建索引，建好后同库所有读恢复毫秒级。每个库每进程只建一次，索引落盘后**重启服务也不会重建**。
- 运维含义：大包导入后第一次打开偏慢属预期，第二次起即快；不要因首读慢误判「优化没生效」。

**导入闸门（D1）**
- 同一时刻只跑一个包解析（`BCP_IMPORT_CONCURRENCY` 默认 1，最大可调 4），后续排队；前端显示「排队中·前面还有 N 个」。排队超 30 分钟报 `analysis_busy`（防死等）。
- 任务列表缓存带 3 秒 TTL（A5）：刚导入完的包最多 3 秒后出现在其他用户的列表里；导入者本人走 imports 轮询即时可见。

**2026-12-09 性能优化批（v5.6.6）**

- **模块树计数物化（module_stats）**：老库首次访问时后台回填汇总表
  （请求路径不扛回填成本，与「后台建索引」同理——第一次偏慢属预期，
  之后毫秒级）。计数读取带一致性校验，异常自动回退原实时聚合路径，
  不会出现错误数字。
- **缓存定向失效**：元数据写（存线索/审核等）不再作废数据域缓存；
  只有真正增删记录的写才触发模块树/会话索引重建。
- **browse 连接池**：消息浏览默认复用最多 4 条驻留连接
  （`BCP_BROWSE_CONNS_CAP` 可调）；连接异常自动关闭回退裸开，行为不劣于旧版。
- **驻留池预热**：启动 2 秒后按库文件修改时间预打开最近活跃的
  `BCP_STORES_CAP` 个库（跳过空壳库，后台线程，失败静默）。

**杀毒软件白名单（20 人并发部署强烈建议）**

Windows Defender（或其他杀软）对 `data\` 目录与部署目录的实时扫描会把
高频小文件读写放大到秒级——这是内网机器上「偶发慢」最常见的环境因素。
部署完成后把以下目录加入排除项（Defender：病毒和威胁防护设置 → 排除项）：

- `<部署根>\data`（案件库、上传缓存、备份）
- `<部署根>\dsh-home`（账号与审计状态）
- `<部署根>\runtime`（运行时引擎）

**包量增长观测点（防患于未然，日常看三个数即可）**

1. 服务启动后**第一次**打开案件列表的耗时：>5 秒说明库数量已多到
   逐库扫描变慢，届时联系开发做「登记簿驱动列表」（预计包量上百才触发）。
2. `data\` 目录总大小：决定磁盘扩容节奏（第 14 节有水位与清理方法）。
3. `server.log` 中单请求耗时：偶发 >2 秒且多发生在多人同时操作时，
   说明并发排队成为瓶颈，届时联系开发评估只读线程池。

按当前节奏，现有架构支撑到数百个案件包无需架构改动。

## 13. 版本升级（保留全部历史数据）

### 13.1 先认清：什么东西必须活下来

新版包只带**程序**，所有运行时产生的状态都在下面 5 个位置，升级时必须原样保留：

| 位置 | 里面是什么 | 丢了什么后果 |
|---|---|---|
| `data\workspace\` | `users.json`（账号与会话）、`users.secret`、`cases\`（案件登记）、`task_<id>.db`（每个检材的取证库）、`task_owners.json`（案件归属）、`model_config.json`（模型配置）、`session_bindings.json`（会话↔案件绑定）、`evidence\`（上传原件）、`reports\`（导出报告） | 账号、案件、检材、报告全没，且检材库要重新解析 |
| `dsh-home\sessions\` | AI 研判会话历史（每个案件一个目录） | 历史研判对话在界面上消失（文件仍在，索引不到） |
| `dsh-home\storages\` | 会话索引、工作区索引 | 会话列表错乱/需重建 |
| `config.cmd` | 端口、绑定地址、LLM 端点与 Key、上下文窗口 | 要重新填一遍（**新包的 config.cmd 是出厂默认值**） |
| `C:\Users\<服务账号>\.dsh-bcp\audit.log` | 安全审计日志 | 审计链断档（在用户目录下，**升级不会动它**） |

`data\uploads\`（上传缓存）和 `runtime\patch.yml`（每次启动重新渲染）**不需要保留**。
`app\`、`runtime\node`、`runtime\python`、`scripts\` 全部属于程序，**整目录替换**。

### 13.2 两条路线，先选一条

| | **路线 B：旁路迁移（推荐）** | **路线 A：原地换程序** |
|---|---|---|
| 做法 | 新包解压到**另一个目录**，脚本把旧数据搬过去，新目录启动 | 在旧目录里删 `app\` 再拷新包 |
| 旧版本 | 原封不动留着，随时切回 | 被覆盖，回滚只能靠备份 |
| 风险 | 低（旧目录一个字节都不动） | 中（删 `app\` 时可能残留/删不净） |
| 需要空间 | 两份程序 + 一份数据副本 | 一份程序 |
| 适合 | 盘上还有 1.5 GB 空闲（大多数情况） | 只有一块盘且快满 |

路线 B 用 `scripts\upgrade-migrate.ps1` 一条命令搞定，**推荐走这条**，见 13.3。
路线 A 是手工步骤，见 13.4。

### 13.3 路线 B：旁路迁移（推荐）

**第 1 步：新包解压到新目录**

比如旧的在 `D:\bcp-forensics-suite`，新的解压到 `E:\bcp-2026\bcp-forensics-suite`
（不要解压进旧目录，也不要和旧目录同名嵌套）。

**第 2 步：停旧服务**

```
cd /d D:\bcp-forensics-suite
stop.cmd
```

停之前看界面左栏有没有「解析中」的检材，有就等它跑完。

**第 3 步：先演练（不改任何文件，只打印清单）**

```
powershell -NoProfile -ExecutionPolicy Bypass -File D:\bcp-forensics-suite\scripts\upgrade-migrate.ps1 -OldRoot D:\bcp-forensics-suite -NewRoot E:\bcp-2026\bcp-forensics-suite
```

看一眼打印的搬运清单：`data\workspace` 的文件数、`dsh-home\sessions` 的文件数、
`config.cmd` 是否命中、`runtime\.links-restored` 是否会被删。都对再往下走。

**第 4 步：执行（加 `-Apply`）**

```
powershell -NoProfile -ExecutionPolicy Bypass -File D:\bcp-forensics-suite\scripts\upgrade-migrate.ps1 -OldRoot D:\bcp-forensics-suite -NewRoot E:\bcp-2026\bcp-forensics-suite -Apply
```

它做四件事，全部有 OK 输出：

1. 冷备旧数据到 `<旧目录>\data\backups\upgrade-<时间戳>\`（要放别的盘用 `-BackupRoot`）
2. 复制 `data\workspace` + `dsh-home\sessions` + `dsh-home\storages` 到新目录
3. 用旧 `config.cmd` 覆盖新包的出厂默认（端口、绑定、LLM 端点/Key/模型、入口令牌全带过去）
4. 删掉新目录的 `runtime\.links-restored`（不删的话首启跳过 junction 重建，起不来）

如果新旧路径不同，它还会自动调 `migrate-sessions.ps1 -Apply` 把 AI 会话目录名
按新路径改写（见 13.6 说明）。

**第 5 步：在新目录启动**

```
cd /d E:\bcp-2026\bcp-forensics-suite
start.cmd
```

首启重建约 9000 条 junction，1~3 分钟。日志出现 `dsh web:` 才算起完。

**第 6 步：验收 4 项**

1. 版本：`http://<地址>:<端口>/bcp/api/version` 返回 `{"version":"2.3"}`
2. 账号：原 admin + 原密码能登录
3. 案件与检材：条数与升级前一致，点开检材能看到记录数
4. AI 会话：进案件 → AI 分析 → 能看到升级前的历史会话

全过之后旧目录可以删（它是回滚快照）；想再观察几天就留着，不占运行开销。

**回滚**：`stop.cmd` → 旧目录直接 `start.cmd`。旧目录没被动过，数据也还在，
一条命令回到升级前。

### 13.4 路线 A：原地换程序（停 → 备 → 换程序 → 起 → 验）

以下命令都在**部署根目录**的 cmd 里执行；`<新包>` 指新版 zip 解压出来的目录。

**第 1 步：停服务，等作业跑完**

```
stop.cmd
```

停之前先看界面左栏有没有「解析中」的检材——有就等它跑完再停，否则那个检材
会停在半成品状态（见第 6 节 `gc-orphan-tasks.cmd`）。

**第 2 步：备份数据（必须做，出问题能回滚）**

```
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\backup-data.ps1
```

备份落在 `data\backups\<时间戳>\`，包含 `data\workspace` 根下全部状态文件
与 `runtime\patch.yml`。⚠️ 它**不含** `dsh-home\sessions`、`evidence\`、
`reports\` 和检材库子目录——为了升级安全，建议再手工整目录复制一份：

```
robocopy data\workspace D:\bcp-upgrade-bak\workspace /E /XJ /R:1 /W:1
robocopy dsh-home\sessions D:\bcp-upgrade-bak\sessions /E /XJ /R:1 /W:1
copy config.cmd D:\bcp-upgrade-bak\config.cmd
```

（`D:\bcp-upgrade-bak` 换成你机器上有空间的盘；检材库大时这一步会花几分钟。）

**第 3 步：换程序（只换程序，不碰数据）**

保留清单：`data\`、`dsh-home\`、`runtime\patch.yml`、`config.cmd`。
其余顶层项（`app\`、`runtime\node`、`runtime\python`、`scripts\`、`start.cmd`、
`stop.cmd`、`gc-orphan-tasks.cmd`、`patch.template.yml`、`README-部署.md`）
全部用新包的替换。

逐条执行（**不要**把新包直接解压覆盖到旧目录，那样旧 `app\` 里删掉的文件会残留）：

```
rmdir /s /q app
rmdir /s /q scripts
xcopy <新包>\app app /E /I /H /Y
xcopy <新包>\scripts scripts /E /I /H /Y
xcopy <新包>\runtime runtime /E /I /H /Y
copy /Y <新包>\start.cmd .
copy /Y <新包>\stop.cmd .
copy /Y <新包>\gc-orphan-tasks.cmd .
copy /Y <新包>\patch.template.yml .
copy /Y <新包>\README-部署.md .
del /q runtime\.links-restored 2>nul
```

> ⚠️ **最后那行 `del runtime\.links-restored` 不能漏**。`app\node_modules` 里
> 的 9000 条 junction 不在包里，靠 `start.cmd` 首启按 `scripts\links.txt` 重建；
> 而 `runtime\.links-restored` 是「已经重建过」的标记，留着它新包就会跳过重建，
> 启动后 node_modules 全空、服务起不来。删掉它，下次启动才会重新建链接。

> `app\` 必须**先删再拷**：pnpm 的 node_modules 是 junction 交叉引用，删目录
> 可能报「目录非空」——加 `/XJ` 或用资源管理器删除即可；实在删不掉就改名成
> `app.old` 再拷新的（占空间，确认没问题后删）。

**第 4 步：把旧配置填回新包**

用记事本打开新 `config.cmd`，把旧值抄回去（至少这 4 项）：

- `BCP_PORT`（端口）、`BCP_HOST`（局域网访问填本机 IP）；
- `LLM_API_URL` / `LLM_API_KEY` / `LLM_MODEL`；
- `LLM_CHAT_CONTEXT_LENGTH` / `LLM_CHAT_MAX_TOKENS`（**按网关真实窗口填**，
  不要用默认值蒙）；
- `BCP_LAUNCH_TOKEN`（固定入口令牌，抄旧值，标签页收藏就不会失效）。

**第 5 步：启动并等就绪**

```
start.cmd
```

首启会自动重建 `app\node_modules` 的 junction（约 9000 条，1~3 分钟），
再把 `patch.template.yml` 渲染成 `runtime\patch.yml`，最后做 TCP+HTTP 双探针。

**第 6 步：验收（4 项，2 分钟）**

1. **版本号变了**：账号菜单/登录页页脚显示 **2.3**（旧包是 2.2）。
   也可以直接看接口：浏览器打开 `http://<地址>:<端口>/bcp/api/version`，
   返回 `{"version":"2.3"}`。**这一条不过就是没换成功，别往下走。**
2. **账号还在**：用原来的 admin 账号 + 原密码登录成功。
3. **案件与检材还在**：案件列表条数、每个案件的检材数与升级前一致；
   随便点开一个检材能看到记录数与数据概况。
4. **AI 会话历史还在**：进任一案件 → AI 分析 → 会话列表能看到升级前的历史会话，
   点开能读出内容。

最后跑一次磁盘体检，确认没有升级过程产生的残留：

```
gc-orphan-tasks.cmd
```

### 13.5 回滚（路线 A）

把 13.4 第 2 步的备份按原路径盖回去即可（`app\` 用旧包替换回来，
`data\workspace` + `dsh-home\sessions` + `config.cmd` 用备份覆盖）。
**回滚前必须先 `stop.cmd`**，否则 SQLite 的 `-wal` 会被旧进程写脏。

### 13.6 必须换路径怎么办（少见）

如果新的部署机盘符/目录名和旧机不同，第 13.4 节照做之后，**AI 会话历史会
索引不到**（案件、检材、报告都不受影响）。原因是会话目录名由案件工作目录的
绝对路径编码而来，迁移时要把目录名从旧路径改写成新路径：

```
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\migrate-sessions.ps1 `
  -DshHome <新部署根>\dsh-home -OldRoot D:\旧部署根 -NewRoot D:\新部署根
```

- 默认**只演练**（打印将要把哪个目录改成什么名字，不动文件）；
  确认清单无误后加 `-Apply` 才真正改名。
- 它只处理 `dsh-home\sessions\` 下的目录名；改名不动里面的会话内容。
- 改名后 `dsh-home\storages\workspace.json` 里的旧绝对路径仍会被重扫覆盖，
  若会话列表有残留项，关掉服务删掉 `dsh-home\storages\workspace.json` 重启即可
  （只会重建索引，不删会话文件）。

## 14. 磁盘空间不够了怎么清（旧数据清理）

### 14.1 先看清空间花在哪

```
space-audit.cmd
```

默认**只读**，不改任何文件。输出四块：空间构成、每案件占用、最大文件、
可回收清单。典型一个案件 300~800 MB，其中 95% 是检材库
（`task_<id>.db`）——那是最原始的取证数据，**不能删**。

真正能清的是下面几类中间文件，它们会随研判、重建、导出不断累积：

| 类别 | 哪来的 | 清理口径 |
|---|---|---|
| `clues_before_rebuild_*.json` | 每次事件还原链重建前自动留的线索备份 | 每检材留最新 2 份 |
| `clues_backup_*.json` | 研判前自动备份的线索库 | 同上 |
| `clues_grade_*.db` | 早期运维整库快照（现行代码不再生成） | 同上，同名 `.json` 侧车随组清理 |
| `task_*.db.bak-before-*` | 引擎自动重建前留的**整库副本**，一个几 百 MB | 数据确认正常后可全清 |
| `reports\report_*.html` | 每次导出报告都新增一份，从不覆盖 | 每检材留最新 3 份 |
| `data\uploads\` | 上传缓存，解析完仍留着 | 可全清，需要时重新导入 |

### 14.2 清理命令

```
space-audit.cmd --clean uploads      :: 上传缓存，最安全
space-audit.cmd --clean snapshots    :: 线索快照，每检材留最新 2 份
space-audit.cmd --clean reports      :: 旧报告，每检材留最新 3 份
space-audit.cmd --clean bak          :: 检材库旧副本，确认案件数据正常后再清
space-audit.cmd --clean all          :: snapshots + reports + uploads（不含 bak）
```

保留份数可调：`set BCP_SNAP_KEEP=1` / `set BCP_REPORT_KEEP=5`，再执行。

清理时服务可以照常运行（删的是静态文件）；只有 `--vacuum` 必须停服。
每次清理都会打印删了多少个文件、释放多少空间。

### 14.3 删过线索/检材后，库文件不会自己缩小

SQLite 删数据只标页空闲，文件大小不变。要让磁盘真的回收到，停服后执行：

```
stop.cmd
space-audit.cmd --vacuum
start.cmd
```

它会用自带的 `runtime\python` 对每个 `task_*.db` 做 `VACUUM`，逐个打印
前后大小。**服务在跑时会被拒绝**（VACUUM 需独占数据库）。
500 MB 的库 VACUUM 大约十几秒，期间需要约等量的临时磁盘空间。

### 14.4 整份检材不要了：走界面删除

**不要手工删 `task_*.db`**。界面「删除检材」会一次性清掉：检材库
（含 `-wal`/`-shm`）、上传缓存、该检材生成的报告、`task_*_manifests\`
清单目录，并从案件与研判范围里摘掉。手工删库只会留下指向空库的登记，
界面上变成打不开的检材。

⚠️ **删案件不等于删检材**：删案件只是解除挂载，检材库会留在
`data\workspace` 里变成孤儿。删完案件请跑一次：

```
gc-orphan-tasks.cmd            :: 列出孤儿库与半成品检材
gc-orphan-tasks.cmd --delete   :: 确认后删除孤儿库文件
```

### 14.5 不要手工删的东西

| 路径 | 原因 |
|---|---|
| `task_*.db` / `-wal` / `-shm` | 检材本体，删了要重新解析原始包 |
| `evidence\` | 上传原件，删了无法再解析 |
| `users.json` / `users.secret` | 账号与密钥，删了全员无法登录 |
| `cases\` | 案件登记，删了案件列表清空 |
| `task_owners.json` | 案件归属，删了非 admin 看不到自己的案子 |
| `dsh-home\sessions\` | AI 对话历史，只能通过界面或按案件整体清理 |

### 14.6 建议节奏

- **每月**：`space-audit.cmd` 看一次趋势（不用清，只看）；
- **剩余空间低于 5 GB**：`--clean all`；
- **单项目结束归档时**：确认案件数据核对完毕 → 界面删多余检材 →
  `gc-orphan-tasks.cmd --delete` → `--clean bak` → 停服 `--vacuum`。


