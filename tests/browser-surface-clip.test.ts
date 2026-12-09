import { describe, expect, it } from 'vitest'
import { resolveBrowserSurfaceMask, type CornerRadii, type SurfaceBounds } from '@/lib/browser/browser-surface-clip'

const PAGE: SurfaceBounds = { top: 44, right: 1276, bottom: 796, left: 256 }
const MAC_RADII: CornerRadii = { topLeft: '12px', topRight: '12px', bottomRight: '12px', bottomLeft: '12px' }
const WIN_RADII: CornerRadii = { topLeft: '12px', topRight: '12px', bottomRight: '4px', bottomLeft: '12px' }

describe('内置浏览器表面圆角与裁剪', () => {
  it('右侧分屏常态：下方仅贴右下角，使用 border-radius 不生成负值 clip-path', () => {
    const mask = resolveBrowserSurfaceMask(
      { left: 760, top: 82, width: 516, height: 714 },
      PAGE,
      MAC_RADII,
    )
    expect(mask).toEqual({ borderRadius: '0px 0px 12px 0px', clipPath: '' })
  })

  it('Windows 右下角独立小圆角在常态下按原值保留', () => {
    const mask = resolveBrowserSurfaceMask(
      { left: 760, top: 82, width: 516, height: 714 },
      PAGE,
      WIN_RADII,
    )
    expect(mask).toEqual({ borderRadius: '0px 0px 4px 0px', clipPath: '' })
  })

  it('左侧分屏常态：仅贴左下角，不生成 clip-path', () => {
    const mask = resolveBrowserSurfaceMask(
      { left: 256, top: 82, width: 500, height: 714 },
      PAGE,
      MAC_RADII,
    )
    expect(mask).toEqual({ borderRadius: '0px 0px 0px 12px', clipPath: '' })
  })

  it('全宽视图常态：贴底边左右两角，兼容亚像素缩放误差', () => {
    const mask = resolveBrowserSurfaceMask(
      { left: 256, top: 82, width: 1019.32, height: 713.99 },
      PAGE,
      WIN_RADII,
    )
    expect(mask).toEqual({ borderRadius: '0px 0px 4px 12px', clipPath: '' })
  })

  it('底部面板展开时上方浏览器未贴底角：不写圆角也不写 clip-path', () => {
    const mask = resolveBrowserSurfaceMask(
      { left: 760, top: 82, width: 516, height: 480 },
      PAGE,
      MAC_RADII,
    )
    expect(mask).toEqual({ borderRadius: '', clipPath: '' })
  })

  it('面板动画期间宿主越出主画布右缘：退回非负 clip-path，顶部 inset 归零不向上越界', () => {
    const mask = resolveBrowserSurfaceMask(
      { left: 800, top: 82, width: 516, height: 714 },
      PAGE,
      MAC_RADII,
    )
    expect(mask).toEqual({
      borderRadius: '',
      clipPath: 'inset(0px 40px 0px 0px round 0px 0px 12px 0px)',
    })
  })
})
