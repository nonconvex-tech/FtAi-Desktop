/**
 * 是否在 macOS 上：那里 mod 是 ⌘、Control 单独出现，其他平台 mod 就是 Ctrl。
 * 判断方式与应用的快捷键写法（公开入口的 `keyCombo`）一致，按键分流才对得上它给出的组合。
 */
export const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)
