/** 拖入终端的路径怎样加引号，滚轮怎样折算成行。 */
import { describe, expect, it } from 'vitest'
import { formatPathsForShell, quotePathForShell } from '../src/client/feature/shell-quote.ts'
import { createWheelRowAccumulator, terminalWheelBypassesViewport } from '../src/client/feature/wheel.ts'

describe('拖入终端的路径按 shell 家族加引号', () => {
  it('干净路径原样保留，三种 shell 一致', () => {
    expect(quotePathForShell('/Users/me/repo/src/main.ts', 'posix')).toBe('/Users/me/repo/src/main.ts')
    expect(quotePathForShell('C:\\Users\\me\\repo\\main.ts', 'powershell')).toBe('C:\\Users\\me\\repo\\main.ts')
    expect(quotePathForShell('C:\\Users\\me\\repo\\main.ts', 'cmd')).toBe('C:\\Users\\me\\repo\\main.ts')
  })

  it("POSIX 用单引号包裹，内部单引号拆成 '\\''", () => {
    expect(quotePathForShell("/tmp/my file.txt", "posix")).toBe("'/tmp/my file.txt'")
    expect(quotePathForShell("/tmp/it's here/$HOME", "posix")).toBe("'/tmp/it'\\''s here/$HOME'")
    // `~` 与 `=` 会在部分 shell 触发展开，不能裸放
    expect(quotePathForShell("/tmp/a=b", "posix")).toBe("'/tmp/a=b'")
    expect(quotePathForShell("/tmp/~x", "posix")).toBe("'/tmp/~x'")
  })

  it("PowerShell 单引号内的 ' 写作 ''，cmd 只有双引号", () => {
    expect(quotePathForShell("C:\\my docs\\it's.txt", "powershell")).toBe("'C:\\my docs\\it''s.txt'")
    expect(quotePathForShell("C:\\my docs\\a.txt", "cmd")).toBe('"C:\\my docs\\a.txt"')
    // `$`、`@`、`,` 在 PowerShell 有特殊含义
    expect(quotePathForShell("C:\\x\\$a,b", "powershell")).toBe("'C:\\x\\$a,b'")
  })

  it('多个路径用空格拼接', () => {
    expect(formatPathsForShell(["/a/b", "/c d/e"], "posix")).toBe("/a/b '/c d/e'")
    expect(formatPathsForShell([], 'posix')).toBe('')
  })
})

describe('滚轮归一化：只在 xterm 不滚动 viewport 的模式下介入', () => {
  it('带滚轮的鼠标协议与备用屏绕过 viewport，普通屏无鼠标 / x10 交给 viewport', () => {
    expect(terminalWheelBypassesViewport('vt200', false)).toBe(true)
    expect(terminalWheelBypassesViewport('drag', false)).toBe(true)
    expect(terminalWheelBypassesViewport('any', true)).toBe(true)
    expect(terminalWheelBypassesViewport('none', true)).toBe(true)
    expect(terminalWheelBypassesViewport('x10', true)).toBe(true)
    expect(terminalWheelBypassesViewport('none', false)).toBe(false)
    expect(terminalWheelBypassesViewport('x10', false)).toBe(false)
  })

  it('像素 delta 按单元格高度折算成整行，余数跨事件累计', () => {
    const trackpad = createWheelRowAccumulator()
    // 触控板：每次 6px、单元格 16px，第三次才凑满一行（18/16），余 0.125
    expect(trackpad(6, 16)).toBe(0)
    expect(trackpad(6, 16)).toBe(0)
    expect(trackpad(6, 16)).toBe(1)
    expect(trackpad(14, 16)).toBe(1)

    const wheel = createWheelRowAccumulator()
    // 鼠标滚轮一格 100px → 6 行，余 0.25；反向一格后是 -6.0 → -6
    expect(wheel(100, 16)).toBe(6)
    expect(wheel(-100, 16)).toBe(-6)

    const jitter = createWheelRowAccumulator()
    // 反向抵消：+8 与 -8 相加为 0，不产生行
    expect(jitter(8, 16)).toBe(0)
    expect(jitter(-8, 16)).toBe(0)
    expect(jitter(16, 16)).toBe(1)
  })
})
