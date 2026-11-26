/** shell 家族：决定拖入路径的引号规则。 */
export type TerminalShellKind = 'posix' | 'powershell' | 'cmd'

/** 按 shell 可执行文件名判断家族（宿主报告的是完整路径，Windows 上大小写与 `.exe` 不定）。 */
export function shellKindOf(path: string): TerminalShellKind {
  const name = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1).toLowerCase().replace(/\.exe$/, '')
  if (name === 'pwsh' || name === 'powershell') return 'powershell'
  return name === 'cmd' ? 'cmd' : 'posix'
}

/** 无需引号即可原样作为一个参数的字符集；`~`、`=`、`$`、空格等会触发展开的字符一律不在其中 */
const POSIX_BARE = /^[A-Za-z0-9_./+:@,-]+$/
const WINDOWS_BARE = /^[A-Za-z0-9_.\\/:+-]+$/

/**
 * 把一个绝对路径按 shell 家族的引号规则包成单个参数。
 * 只在必要时加引号，干净的路径保持原样；三种 shell 的转义方式互不通用：
 * POSIX 单引号内不能出现 `'`，要拆成 `'\''`；PowerShell 单引号内 `'` 写作 `''`；
 * cmd 只有双引号且不支持转义（Windows 文件名本身不允许 `"`）。
 */
export function quotePathForShell(path: string, shell: TerminalShellKind): string {
  switch (shell) {
    case 'posix':
      return POSIX_BARE.test(path) ? path : `'${path.replace(/'/g, "'\\''")}'`
    case 'powershell':
      return WINDOWS_BARE.test(path) ? path : `'${path.replace(/'/g, "''")}'`
    case 'cmd':
      return WINDOWS_BARE.test(path) ? path : `"${path}"`
  }
}

/** 拖入终端的一组路径拼成一段可直接作为命令参数的文本。 */
export function formatPathsForShell(paths: string[], shell: TerminalShellKind): string {
  return paths.map((path) => quotePathForShell(path, shell)).join(' ')
}
