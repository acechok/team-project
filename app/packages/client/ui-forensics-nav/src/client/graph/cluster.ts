/**
 * 加权标签传播（LPA）团伙划分（W5.1）。
 *
 * 为什么不用社区发现库：离线交付、零 npm 依赖，也不允许为了一个图算法把
 * 打包体积翻倍。LPA 二十行就能写完，且在"一个人带一圈联系人"这种中心辐射
 * 结构上比模块度方法更稳——它天然把辐射中心当成标签源。
 *
 * 确定性是硬要求（W5.4）：同一份数据两次布局必须完全一致，否则用户刷新
 * 一次图就变样，"记住位置"这件事就无从谈起。所以：
 *   · 初始标签用节点 key 本身（不是随机 id）；
 *   · 迭代按 key 字典序遍历；
 *   · 加权和相同时取字典序最小的标签，而不是"先到先得"。
 */

export interface ClusterEdge {
  a: string
  b: string
  weight: number
}

export interface ClusterInfo {
  id: number
  keys: string[]
  size: number
}

export interface ClusterResult {
  /** key → 团伙 id（0..n-1，按团伙大小降序编号）。 */
  of: Map<string, number>
  list: ClusterInfo[]
}

export interface ClusterOptions {
  maxIter?: number
}

export function clusterGraph(
  keys: readonly string[],
  edges: readonly ClusterEdge[],
  options: ClusterOptions = {},
): ClusterResult {
  const maxIter = options.maxIter ?? 20
  const ordered = [...new Set(keys)].sort()
  const label = new Map<string, string>()
  for (const key of ordered) label.set(key, key)

  const adjacent = new Map<string, { key: string, weight: number }[]>()
  for (const key of ordered) adjacent.set(key, [])
  for (const edge of edges) {
    if (edge.a === edge.b) continue
    if (!adjacent.has(edge.a) || !adjacent.has(edge.b)) continue
    const weight = Math.max(1, Number(edge.weight) || 1)
    adjacent.get(edge.a)?.push({ key: edge.b, weight })
    adjacent.get(edge.b)?.push({ key: edge.a, weight })
  }

  for (let round = 0; round < maxIter; round += 1) {
    let changed = false
    for (const key of ordered) {
      const neighbours = adjacent.get(key)
      if (neighbours === undefined || neighbours.length === 0) continue
      const score = new Map<string, number>()
      for (const neighbour of neighbours) {
        const host = label.get(neighbour.key)
        if (host === undefined) continue
        score.set(host, (score.get(host) ?? 0) + neighbour.weight)
      }
      if (score.size === 0) continue
      let bestLabel = ''
      let bestScore = -1
      // 平票时保留自己的标签（避免在两个等强团伙之间反复横跳），
      // 再退到字典序——两者都保证确定性。
      const own = label.get(key) as string
      for (const [candidate, value] of score) {
        if (value > bestScore) {
          bestScore = value
          bestLabel = candidate
        } else if (value === bestScore && candidate < bestLabel) {
          bestLabel = candidate
        }
      }
      if (bestLabel !== own && (score.get(own) ?? 0) === bestScore) bestLabel = own
      if (bestLabel.length > 0 && bestLabel !== own) {
        label.set(key, bestLabel)
        changed = true
      }
    }
    if (!changed) break
  }

  // 归并成团伙：同一个标签的节点一组。
  const buckets = new Map<string, string[]>()
  for (const key of ordered) {
    const host = label.get(key) ?? key
    if (!buckets.has(host)) buckets.set(host, [])
    buckets.get(host)?.push(key)
  }
  const groups = [...buckets.entries()]
    .map(([host, members]) => ({ host, members: members.slice().sort() }))
    // 大团伙优先，同样大小比字典序（确定性）。
    .sort((left, right) => right.members.length - left.members.length
      || (left.host < right.host ? -1 : left.host > right.host ? 1 : 0))

  const of = new Map<string, number>()
  const list: ClusterInfo[] = []
  groups.forEach((group, index) => {
    for (const key of group.members) of.set(key, index)
    list.push({ id: index, keys: group.members, size: group.members.length })
  })
  return { of, list }
}
