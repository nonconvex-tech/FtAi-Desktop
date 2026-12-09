import type { BrowserEntryRect } from './browser-entry-placement'

export interface SurfaceBounds {
  top: number
  right: number
  bottom: number
  left: number
}

export interface CornerRadii {
  topLeft: string
  topRight: string
  bottomRight: string
  bottomLeft: string
}

export interface BrowserSurfaceMask {
  borderRadius: string
  clipPath: string
}

/** 贴边判定容差（CSS 像素）：兼容缩放与亚像素取整带来的 <1px 误差。 */
const EDGE_EPSILON_PX = 1

function normalizeCorner(value: string): string {
  const trimmed = value.trim()
  return trimmed && trimmed !== '0' && trimmed !== '0px' ? trimmed : '0px'
}

/**
 * 计算 `.react-browser-surface` 相对主画布 `.app-shell-page-surface` 的圆角与裁剪方式。
 *
 * 设计意图：
 * - 常态下浏览器宿主完全落在主画布内部，仅底部或单侧角贴合画布圆角；若直接用
 *   `clip-path: inset(pageRect.top - rect.top ...)`，上方地址栏会产生负值 top inset（约 -38px），
 *   使 Chromium 为 `<webview>` 合成一个向上越界压过地址栏的掩膜层，增加上层菜单/弹层的合成错层风险。
 * - 因此常态仅对贴合画布边缘的角写 `border-radius`（配合容器自身的 `overflow: hidden`），不设 `clip-path`；
 * - 仅当面板动画等瞬态导致宿主真正越出画布边界（>1px）时，才退回非负 `clip-path: inset(...)` 裁剪越界部分。
 */
export function resolveBrowserSurfaceMask(
  placeRect: BrowserEntryRect,
  pageRect: SurfaceBounds,
  radii: CornerRadii,
): BrowserSurfaceMask {
  const placeRight = placeRect.left + placeRect.width
  const placeBottom = placeRect.top + placeRect.height

  // 正值表示宿主超出了主画布对应边缘；负值或 0 表示留在画布内。
  const overTop = pageRect.top - placeRect.top
  const overRight = placeRight - pageRect.right
  const overBottom = placeBottom - pageRect.bottom
  const overLeft = pageRect.left - placeRect.left

  const touchesTop = placeRect.top - pageRect.top <= EDGE_EPSILON_PX
  const touchesRight = pageRect.right - placeRight <= EDGE_EPSILON_PX
  const touchesBottom = pageRect.bottom - placeBottom <= EDGE_EPSILON_PX
  const touchesLeft = placeRect.left - pageRect.left <= EDGE_EPSILON_PX

  const tl = touchesTop && touchesLeft ? normalizeCorner(radii.topLeft) : '0px'
  const tr = touchesTop && touchesRight ? normalizeCorner(radii.topRight) : '0px'
  const br = touchesBottom && touchesRight ? normalizeCorner(radii.bottomRight) : '0px'
  const bl = touchesBottom && touchesLeft ? normalizeCorner(radii.bottomLeft) : '0px'

  const hasOverflow =
    overTop > EDGE_EPSILON_PX ||
    overRight > EDGE_EPSILON_PX ||
    overBottom > EDGE_EPSILON_PX ||
    overLeft > EDGE_EPSILON_PX

  if (hasOverflow) {
    const top = Math.max(0, overTop)
    const right = Math.max(0, overRight)
    const bottom = Math.max(0, overBottom)
    const left = Math.max(0, overLeft)
    return {
      borderRadius: '',
      clipPath: `inset(${top}px ${right}px ${bottom}px ${left}px round ${tl} ${tr} ${br} ${bl})`,
    }
  }

  const allZero = tl === '0px' && tr === '0px' && br === '0px' && bl === '0px'
  return {
    borderRadius: allZero ? '' : `${tl} ${tr} ${br} ${bl}`,
    clipPath: '',
  }
}
