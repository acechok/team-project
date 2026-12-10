/**
 * 鉴微 —— 电子数据分析系统品牌区（侧栏顶部）。
 *
 * 标记：随包分发的单色徽记 PNG（jianwei-logo.png，构建期内联为 data URL），
 * 亮暗两态共用同一深藏青色，容器底色保证在窄 rail 上也居中干净。
 * 名称：主名「鉴微」+ 标语「鉴微知著，数证求真」两行，窄栏时只留主名。
 * 版本：右上角常驻小字（GET /bcp/api/version，取不到就不显示）。
 */

import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import brandLogo from './jianwei-logo.png'
import type {
  SidebarBrandMarkOwnerProps,
  SidebarBrandNameOwnerProps,
} from '@deepseek-ai/dsh-client-ui-sidebar/client'

/** Version label pinned at the brand's right edge; absent until fetched. */
function BrandVersion(): ReactNode {
  const [version, setVersion] = useState<string | undefined>(undefined)
  useEffect(() => {
    let cancelled = false
    void fetch('/bcp/api/version', { headers: { accept: 'application/json' } })
      .then(async (response) => await response.json() as { version?: string })
      .then((payload) => {
        if (!cancelled && typeof payload.version === 'string' && payload.version.length > 0) {
          setVersion(payload.version)
        }
      })
      .catch(() => { /* 辅助信息，失败静默 */ })
    return () => { cancelled = true }
  }, [])
  if (version === undefined) return null
  return (
    <span
      title="系统版本"
      style={{
        marginLeft: 'auto', flex: 'none',
        fontSize: 10.5, lineHeight: 1, fontWeight: 500, fontVariantNumeric: 'tabular-nums',
        color: 'var(--fg-tertiary, #94a3b8)',
        border: '1px solid var(--border-default, rgba(15,23,42,.12))',
        borderRadius: 999, padding: '2px 7px', whiteSpace: 'nowrap',
      }}
    >
      v{version}
    </span>
  )
}

/** Render the 鉴微 mark at the size the sidebar asks for. */
export function ForensicsBrandMark({ size }: SidebarBrandMarkOwnerProps): ReactNode {
  return (
    <img
      src={brandLogo}
      width={size}
      height={size}
      alt=""
      aria-hidden="true"
      draggable={false}
      style={{ width: size, height: size, display: 'block', objectFit: 'contain' }}
    />
  )
}

/** Render the brand identity: 主名 + 标语 + 右上角版本号。 */
export function ForensicsBrandName(_props: SidebarBrandNameOwnerProps): ReactNode {
  return (
    <span style={{
      display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, width: '100%',
    }}>
      <span style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
        <span style={{
          fontSize: 16, fontWeight: 700, lineHeight: 1.2, whiteSpace: 'nowrap',
          letterSpacing: 2,
          color: 'var(--fg-primary, #0f172a)',
        }}>
          鉴微
        </span>
        <span style={{
          fontSize: 10, lineHeight: 1.4, whiteSpace: 'nowrap',
          letterSpacing: 1,
          color: 'var(--fg-tertiary, #94a3b8)',
        }}>
          鉴微知著，数证求真
        </span>
      </span>
      <BrandVersion />
    </span>
  )
}
