/**
 * 把对话正文里的选区还原成 Markdown，供引用发给模型：只取纯文字会丢掉列表、表格、代码块与公式的结构。
 *
 * 输入是 composables/react/markdown.ts 渲染出的 DOM，标签种类有限。标点不做转义：结果只给模型和摘录读，
 * 不会原样再渲染，转义反而让 `snake_case` 这类文字变样。
 */

/** 渲染结果代替不了原文的元素（公式），由渲染器带上 Markdown 源码。 */
export const QUOTE_SOURCE_ATTR = "data-quote-source"

const BLOCKS = new Set([
  "P", "H1", "H2", "H3", "H4", "H5", "H6", "UL", "OL", "LI", "BLOCKQUOTE", "PRE", "HR", "DIV",
  "TABLE", "THEAD", "TBODY", "TR", "TH", "TD",
])
const MARKS: Readonly<Record<string, string>> = { STRONG: "**", EM: "*", S: "~~" }

/** 标记符号必须紧贴文字，首尾空白移到外面；没有文字时不加标记。 */
function mark(symbol: string, text: string): string {
  const [, before, body, after] = /^(\s*)([\s\S]*?)(\s*)$/.exec(text)!
  return body ? `${before}${symbol}${body}${symbol}${after}` : text
}

/** 比内容里最长的连续反引号多一个，至少 `min` 个。 */
function backticks(text: string, min: number): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length))
  return "`".repeat(Math.max(min, longest + 1))
}

function fence(code: string, language: string): string {
  const ticks = backticks(code, 3)
  return `${ticks}${language}\n${code}\n${ticks}`
}

/** 续行缩进到列表符号之后，子列表与代码块才仍属于这一项。 */
function hangingIndent(marker: string, text: string): string {
  return marker + text.replace(/\n(?!\n|$)/g, `\n${" ".repeat(marker.length)}`)
}

/**
 * `range` 的两端须落在 `segments`（正文的顶层块，按文档顺序）的文字上。
 * 选区只在一段、一个列表项或一个单元格内时，不带外层的标题、列表或表格符号。
 */
export function quoteMarkdown(range: Range, segments: readonly Element[]): string {
  const covered = (node: Node) => range.intersectsNode(node)

  function clip(node: Text): string {
    return node.data.slice(
      node === range.startContainer ? range.startOffset : 0,
      node === range.endContainer ? range.endOffset : undefined,
    )
  }

  function rawText(node: Node): string {
    if (!covered(node)) return ""
    if (node.nodeType === Node.TEXT_NODE) return clip(node as Text)
    return Array.from(node.childNodes, rawText).join("")
  }

  function inlineNode(node: Node): string {
    if (!covered(node)) return ""
    if (node.nodeType === Node.TEXT_NODE) return clip(node as Text).replace(/[ \t\r\n]+/g, " ")
    if (!(node instanceof HTMLElement)) return ""
    // 公式与提及是整体，选中一部分也按完整的一处引用。
    const source = node.getAttribute(QUOTE_SOURCE_ATTR) ?? node.dataset.serialized
    if (source !== undefined) return source
    switch (node.tagName) {
      case "BR": return "\n"
      case "BUTTON": return ""
      case "IMG": return `![${(node as HTMLImageElement).alt}]`
      case "CODE": {
        const code = rawText(node), ticks = backticks(code, 1)
        return code.trim() ? `${ticks}${code}${ticks}` : code
      }
      case "A": {
        const text = inline(node), href = node.dataset.resourceHref
        return href && text && text !== href ? `[${text}](${href})` : text
      }
    }
    const symbol = MARKS[node.tagName]
    return symbol ? mark(symbol, inline(node)) : inline(node)
  }

  function inline(element: Node): string {
    return Array.from(element.childNodes, inlineNode).join("")
  }

  function paragraph(nodes: Iterable<Node>): string {
    return Array.from(nodes, inlineNode).join("").replace(/ *\n */g, "\n").trim()
  }

  function code(pre: Element): { text: string; language: string } {
    const language = /(?:^|\s)language-(\S+)/.exec(pre.querySelector("code")?.className ?? "")?.[1] ?? ""
    return { text: rawText(pre).replace(/\n+$/, ""), language }
  }

  /** 疏排列表的各项以段落包裹文字，段落之间要空行；紧排列表空行会改变结构。 */
  function separator(items: readonly Element[]): string {
    return items.some((item) => Array.from(item.children).some((child) => child.tagName === "P")) ? "\n\n" : "\n"
  }

  function list(element: Element): string {
    const items = Array.from(element.children), start = (element as HTMLOListElement).start
    return items.flatMap((item, index) => {
      const text = blocks(item).join(separator([item]))
      return text ? [hangingIndent(element.tagName === "OL" ? `${start + index}. ` : "- ", text)] : []
    }).join(separator(items))
  }

  function table(element: Element): string {
    return Array.from(element.querySelectorAll("tr")).filter(covered).flatMap((row) => {
      const cells = Array.from(row.children, (cell) => paragraph(cell.childNodes).replace(/\|/g, "\\|").replace(/\n/g, " "))
      const lines = [`| ${cells.join(" | ")} |`]
      // 没选到表头时只列出选中的行，不替用户补上没选的内容。
      if (row.parentElement?.tagName === "THEAD") lines.push(`|${" --- |".repeat(cells.length)}`)
      return lines
    }).join("\n")
  }

  function block(element: Element): string[] {
    if (!covered(element)) return []
    const source = element.getAttribute(QUOTE_SOURCE_ATTR)
    if (source !== null) return [source]
    const heading = /^H([1-6])$/.exec(element.tagName)
    if (heading) return [`${"#".repeat(Number(heading[1]))} ${paragraph(element.childNodes)}`]
    switch (element.tagName) {
      case "UL":
      case "OL": return [list(element)]
      case "TABLE": return [table(element)]
      case "HR": return ["---"]
      case "PRE": {
        const { text, language } = code(element)
        return [fence(text, language)]
      }
      case "BLOCKQUOTE": return [blocks(element).join("\n\n").replace(/^/gm, "> ").replace(/^> $/gm, ">")]
    }
    return blocks(element)
  }

  /** 块级子元素各成一块，它们之间的行内内容合成一段。 */
  function blocks(container: Element): string[] {
    const result: string[] = []
    let run: Node[] = []
    const flush = () => {
      const text = paragraph(run)
      if (text) result.push(text)
      run = []
    }
    for (const child of container.childNodes) {
      if (child instanceof Element && BLOCKS.has(child.tagName)) {
        flush()
        result.push(...block(child).filter(Boolean))
      } else run.push(child)
    }
    flush()
    return result
  }

  let scope: Element | null = range.commonAncestorContainer instanceof Element
    ? range.commonAncestorContainer
    : range.commonAncestorContainer.parentElement
  while (scope && !BLOCKS.has(scope.tagName)) scope = scope.parentElement
  if (!scope || !segments.some((segment) => segment.contains(scope))) return segments.flatMap(block).join("\n\n")
  switch (scope.tagName) {
    case "PRE": {
      const { text, language } = code(scope)
      return text.includes("\n") ? fence(text, language) : text.trim()
    }
    case "LI": return blocks(scope).join(separator([scope]))
    case "THEAD":
    case "TBODY":
    case "TR": return table(scope.closest("table")!)
    case "UL":
    case "OL":
    case "TABLE":
    case "BLOCKQUOTE": return block(scope).join("\n\n")
  }
  return scope.getAttribute(QUOTE_SOURCE_ATTR) ?? blocks(scope).join("\n\n")
}
