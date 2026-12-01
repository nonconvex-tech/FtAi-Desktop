import { ArtifactError } from '../../core/security.ts'

/**
 * 基于 `markdown-it` 的行范围 `token.map = [startLine, endLine)` 精准替换章节 Markdown 中的单个块。
 * 写回前严格校验行范围与原文切片 `expectedSlice`，未修改的其余行（含图表、公式与注释）保持原字节不变。
 */
export function patchDocumentBlockMarkdown(
  currentMarkdown: string,
  startLine: number,
  endLine: number,
  newMarkdown: string,
  expectedSlice?: string,
): string {
  if (
    !Number.isInteger(startLine)
    || !Number.isInteger(endLine)
    || startLine < 0
    || endLine <= startLine
  ) {
    throw new ArtifactError('invalid_text_path', `Invalid markdown line range [${String(startLine)}, ${String(endLine)})`)
  }
  if (typeof newMarkdown !== 'string') {
    throw new ArtifactError('invalid_text_path', 'Replacement markdown must be a string')
  }

  const lineEnding = currentMarkdown.includes('\r\n') ? '\r\n' : '\n'
  const normalized = currentMarkdown.replace(/\r\n/g, '\n')
  const hasTrailingNewline = normalized.endsWith('\n')
  const lines = hasTrailingNewline ? normalized.slice(0, -1).split('\n') : normalized.split('\n')

  if (endLine > lines.length) {
    throw new ArtifactError(
      'text_node_mismatch',
      `Block line range [${String(startLine)}, ${String(endLine)}) is out of bounds (${String(lines.length)} lines)`,
    )
  }

  const actualSlice = lines.slice(startLine, endLine).join('\n')
  if (expectedSlice !== undefined) {
    const normalizedExpected = expectedSlice.replace(/\r\n/g, '\n')
    if (actualSlice.trim() !== normalizedExpected.trim()) {
      throw new ArtifactError(
        'text_node_mismatch',
        'Target markdown block changed before your edit could be saved. Reload and retry.',
      )
    }
  }

  const replacementLines = newMarkdown.replace(/\r\n/g, '\n').replace(/\n+$/, '').split('\n')
  const nextLines = [
    ...lines.slice(0, startLine),
    ...replacementLines,
    ...lines.slice(endLine),
  ]

  const joined = nextLines.join(lineEnding)
  return hasTrailingNewline ? `${joined}${lineEnding}` : joined
}
