/**
 * W6.3 两人之间怎么连上的——限跳数最短路。
 *
 * 办案人最常问的一句是"这两个人到底什么关系"。图上隔着七八条线，靠眼睛
 * 沿着线找过去，五分钟也走不通一次。这里给一条确定性的答案：
 *   · 只走屏上真实存在的关系（不凭空补）；
 *   · 最多 5 跳——再长的链子在案情上已经说明不了"认识"，只会把无关的人
 *     串成一条，反而误导；
 *   · 同一层里优先选证据多的关系，其次按 key 字典序兜底，所以同样的数据
 *     每次算出来的路径完全一样，能写进报告、能被复核。
 */

import type { GraphEdge } from './types'

export interface GraphPath {
  /** 起点到终点的主体 key 序列。 */
  nodes: string[]
  /** 途经关系 key（`a>b`，与 GraphEdge 的字典序一致）。 */
  edges: string[]
  /** 跳数 = 关系条数。 */
  hops: number
}

export const PATH_MAX_HOPS = 5

export function edgeKeyOf(edge: GraphEdge): string {
  return `${edge.a}>${edge.b}`
}

interface Link {
  next: string
  key: string
  weight: number
  transfer: boolean
}

/**
 * 广度优先，逐层推进。返回 undefined 表示在限跳数内不通。
 * `from === to` 返回 0 跳的空路径（由调用方决定是否展示）。
 */
export function findPath(
  edges: readonly GraphEdge[],
  from: string,
  to: string,
  maxHops: number = PATH_MAX_HOPS,
): GraphPath | undefined {
  if (from.length === 0 || to.length === 0) return undefined
  if (from === to) return { nodes: [from], edges: [], hops: 0 }

  const adj = new Map<string, Link[]>()
  const push = (head: string, tail: string, edge: GraphEdge): void => {
    const list = adj.get(head)
    const link: Link = {
      next: tail,
      key: edgeKeyOf(edge),
      weight: edge.weight,
      transfer: edge.type === 'transfer',
    }
    if (list === undefined) adj.set(head, [link])
    else list.push(link)
  }
  for (const edge of edges) {
    push(edge.a, edge.b, edge)
    push(edge.b, edge.a, edge)
  }
  // 同一层里先走资金、再走次数多的，最后按 key 字典序——顺序即优先级，
  // 也是"同一份数据必然同一条路径"的保证。
  for (const list of adj.values()) {
    list.sort((left, right) => {
      if (left.transfer !== right.transfer) return left.transfer ? -1 : 1
      if (right.weight !== left.weight) return right.weight - left.weight
      if (left.next !== right.next) return left.next < right.next ? -1 : 1
      return left.key < right.key ? -1 : left.key > right.key ? 1 : 0
    })
  }

  const parent = new Map<string, { prev: string, edgeKey: string }>()
  const seen = new Set<string>([from])
  let frontier: string[] = [from]
  for (let hop = 1; hop <= maxHops; hop += 1) {
    const next: string[] = []
    for (const node of frontier) {
      for (const link of adj.get(node) ?? []) {
        if (seen.has(link.next)) continue
        seen.add(link.next)
        parent.set(link.next, { prev: node, edgeKey: link.key })
        if (link.next === to) return rebuild(parent, from, to)
        next.push(link.next)
      }
    }
    if (next.length === 0) return undefined
    frontier = next
  }
  return undefined
}

function rebuild(
  parent: Map<string, { prev: string, edgeKey: string }>,
  from: string,
  to: string,
): GraphPath | undefined {
  const nodes: string[] = [to]
  const edges: string[] = []
  let cursor = to
  // 限跳数保证了循环次数有界，但仍加一道保护，防止数据异常时死循环。
  for (let guard = 0; guard < 64; guard += 1) {
    if (cursor === from) {
      nodes.reverse()
      edges.reverse()
      return { nodes, edges, hops: edges.length }
    }
    const step = parent.get(cursor)
    if (step === undefined) return undefined
    edges.push(step.edgeKey)
    nodes.push(step.prev)
    cursor = step.prev
  }
  return undefined
}

/** 路径上所有主体（含起点终点），用于淡出其余元素。 */
export function pathNodeSet(path: GraphPath): Set<string> {
  return new Set(path.nodes)
}
