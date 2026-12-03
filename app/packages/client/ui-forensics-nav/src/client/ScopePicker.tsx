/**
 * 检材范围选择器 —— 图谱 / 报告共用。
 *
 * 为什么要有它：这两个面板原先的范围是「当前案件的全部检材」，用户没法只
 * 看某一份或某两份包。后端一直是 `?tasks=a,b,c`（任意子集，跨包主体自动归
 * 并），缺的只是这一层选择器。
 *
 * 语义：`value` 永远是**实际生效**的 task id 列表（不是「覆盖值」），父组件
 * 负责在 scope 变化时把它初始化为默认全集；用户改动后以用户的选择为准。
 * 允许清空到 0 —— 两个面板都已经有「没有可汇总的检材」空态，不会白屏。
 */

import { useEffect, useRef, useState } from 'react'
import type { CSSProperties, ReactElement } from 'react'

export interface ScopeTask {
  id: string
  name: string
}

export interface ScopePickerProps {
  /** 本案全部检材（id + 展示名）。单份检材时组件不渲染。 */
  all: readonly ScopeTask[]
  /** 当前生效的检材 id 列表。 */
  value: readonly string[]
  onChange: (ids: string[]) => void
  /** 面板底色：图谱浮在画布上，报告在白底 header 里。 */
  floating?: boolean
  /**
   * 展开状态。图谱/报告在重新拉数时会把整块头部卸载重建（骨架屏），组件自己的
   * state 会跟着丢——用户勾完一项浮层就消失。所以由父级持有展开状态。
   */
  open?: boolean
  onOpenChange?: (open: boolean) => void
}

const FONT = 11.5

export function ScopePicker(props: ScopePickerProps): ReactElement | null {
  const { all, value, onChange, floating, onOpenChange } = props
  const [innerOpen, setInnerOpen] = useState(false)
  const open = props.open ?? innerOpen
  const setOpen = onOpenChange ?? setInnerOpen
  const boxRef = useRef<HTMLDivElement | null>(null)

  // 浮层点外面收起。用 mousedown 而不是 click：点在别的按钮上时先收起再触发那个按钮。
  useEffect(() => {
    if (!open) return
    const onDown = (event: MouseEvent): void => {
      const box = boxRef.current
      if (box !== null && event.target instanceof Node && box.contains(event.target)) return
      setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [open])

  if (all.length <= 1) return null

  const picked = new Set(value)
  const summary = value.length === all.length
    ? `全部 ${all.length} 份`
    : `${value.length}/${all.length} 份`

  const shell: CSSProperties = floating === true
    ? {
        background: 'rgba(255,255,255,0.92)',
        border: '1px solid rgba(15,23,42,0.08)',
        boxShadow: '0 2px 10px rgba(15,23,42,0.06)',
        borderRadius: 12,
        padding: '5px 4px',
      }
    : {
        border: '1px solid rgba(15,23,42,0.12)',
        borderRadius: 6,
        background: 'transparent',
      }

  return (
    <div ref={boxRef} style={{ position: 'relative', ...shell }}>
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        aria-haspopup="dialog"
        title="只用勾选的检材出图 / 出报告"
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          padding: '4px 8px',
          border: 'none',
          borderRadius: 6,
          background: 'transparent',
          color: 'inherit',
          fontSize: FONT,
          cursor: 'pointer',
          whiteSpace: 'nowrap',
        }}
      >
        <span style={{ color: '#64748b' }}>检材</span>
        <span style={{ fontWeight: 600 }}>{summary}</span>
        <span style={{ color: '#94a3b8', fontSize: 9 }}>{open ? '▲' : '▼'}</span>
      </button>

      {open ? (
        <div
          role="dialog"
          aria-label="选择检材范围"
          style={{
            position: 'absolute',
            top: 'calc(100% + 6px)',
            right: 0,
            zIndex: 40,
            minWidth: 240,
            maxWidth: 320,
            maxHeight: 320,
            overflow: 'auto',
            background: '#fff',
            border: '1px solid rgba(15,23,42,0.12)',
            borderRadius: 10,
            boxShadow: '0 8px 24px rgba(15,23,42,0.14)',
            padding: 6,
          }}
        >
          <div style={{
            display: 'flex', alignItems: 'center', gap: 8,
            padding: '2px 6px 6px', borderBottom: '1px solid rgba(15,23,42,0.08)',
          }}>
            <span style={{ fontSize: FONT, color: '#64748b', flex: 1 }}>只用勾选的检材</span>
            <button
              type="button"
              onClick={() => onChange(all.map((task) => task.id))}
              style={{
                border: 'none', background: 'transparent', color: '#0e7490',
                fontSize: FONT, cursor: 'pointer', padding: 2,
              }}
            >
              全选
            </button>
          </div>
          {all.map((task) => {
            const on = picked.has(task.id)
            return (
              <label
                key={task.id}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  padding: '6px',
                  borderRadius: 6,
                  cursor: 'pointer',
                  background: on ? 'rgba(14,116,144,0.06)' : 'transparent',
                }}
              >
                <input
                  type="checkbox"
                  checked={on}
                  onChange={() => {
                    onChange(on
                      ? value.filter((id) => id !== task.id)
                      : all.filter((item) => picked.has(item.id) || item.id === task.id)
                        .map((item) => item.id))
                  }}
                  style={{ accentColor: '#0e7490', margin: 0 }}
                />
                <span
                  title={task.name}
                  style={{
                    fontSize: 12,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {task.name}
                </span>
              </label>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}
