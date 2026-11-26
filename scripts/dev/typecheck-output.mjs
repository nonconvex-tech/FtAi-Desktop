import { isAbsolute, relative } from 'node:path'

/** --listFiles 的真实文件清单同时覆盖别名与相对导入；诊断行另交给调用者打印。 */
export function classifyCompilerOutput(output, root, forbidden) {
  const diagnostics = [], violations = []
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue
    if (!isAbsolute(line)) { diagnostics.push(line); continue }
    const file = relative(root, line).replaceAll('\\', '/')
    if (forbidden.some(prefix => file.startsWith(prefix))) violations.push(file)
  }
  return { diagnostics, violations }
}
