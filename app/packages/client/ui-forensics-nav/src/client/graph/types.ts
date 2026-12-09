/** 图谱数据形状（与 bcp_bridge._build_graph 的返回一一对应）。 */

export interface GraphNode {
  key: string
  label: string
  type: string
  tasks: string[]
  clue_count: number
  anchors: string[]
  suspicion_top: string
  kinds: string[]
  aliases: string[]
  role: string
  degree: number
  /** 卡片第三行的一句话：该主体最重那条线索的 what（后端 _node_note 生成，可能为空）。 */
  note?: string
  clue_refs: { task: string, id: number }[]
  cross_task?: boolean
}

export interface GraphEdge {
  a: string
  b: string
  type: string
  /** 证据档：contact=有聊天记录佐证，co-occur=同一段叙述里被一起提到，inference=模型推演。 */
  tier: 'contact' | 'co-occur' | 'inference'
  /** contact 边的会话通道：private=私聊直接对话，group=同处一个群。 */
  channels: string[]
  weight: number
  clue_ids: number[]
  tasks: string[]
  kinds: string[]
  suspicion: string
  sample: string
  cross_task?: boolean
  /** W1.3：a/b 按字典序排列，dir 描述真实方向。 */
  dir: 'ab' | 'ba' | 'both'
  dir_count: { ab: number, ba: number }
  /** W1.2：由线索引用的记录反查，绝对 Unix 秒；无时间锚为 null。 */
  first_ts: number | null
  first_local: string
  last_ts: number | null
  last_local: string
  /** W1.4：不同 (检材, 模块) 组合数。 */
  sources: number
  /** W1.4：所涉线索里的最高证据等级。 */
  grade: string
}

export interface GraphData {
  tasks: string[]
  nodes: GraphNode[]
  edges: GraphEdge[]
  same_name_hints: { label: string, tasks: string[] }[]
  merged_anchors: number
  total_clues: number
  /** 三档边各多少条：面板顶部据此说明"这批线索有多少是记录撑起来的"。 */
  tiers?: { contact: number, 'co-occur': number, inference: number }
  /** 被拦下的非人串（「取证检材」这类），供核对是否误伤。 */
  dropped_subjects?: string[]
  kinds: { key: string, edges: number }[]
}

export interface GraphClue {
  task: string
  id: number
  direction?: string
  type: string
  evidence?: string
  source?: string
  narrative: string
  when: string
  who: string
  what: string
  violation: string
  with_whom: string
  suspicion: string
  grade: string
  /** W13.5 断言分级：FACT / INFERENCE / PENDING。 */
  claim?: string
}

/** 布局后的卡片：几何 + 归属团伙。 */
export interface CardNode extends GraphNode {
  x: number
  y: number
  vx: number
  vy: number
  w: number
  h: number
  hub: boolean
  pinned: boolean
  cluster: number
}

/** 团伙色块（画在卡片下面，标明"这一片是一伙的"）。 */
export interface ClusterBox {
  id: number
  label: string
  size: number
  x: number
  y: number
  w: number
  h: number
  hubKey: string
}
