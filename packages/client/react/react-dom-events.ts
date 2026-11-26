import { createRequire } from 'node:module'
import { join } from 'node:path'
import MagicString from 'magic-string'
import ts from 'typescript'
import type { Plugin } from 'vite'

const PORT = 'virtual:ftai-react-dom-events'
const RESOLVED_PORT = '\0' + PORT
const SOURCE = /\/react-dom\/cjs\/react-dom\.(development|production\.min)\.js$/

/**
 * ReactDOM 没有运行时级的事件释放 API。仅在共享提供方的构建中，将原生登记/撤销交给本代作用域。
 * AST 只改方法调用，保留参数、this 目标、业务代码和 sourcemap；锁定来源与调用数量，升级 React 时必须重新核对。
 */
export function transformReactDomEvents(code: string, id: string) {
  const mode = SOURCE.exec(id.replaceAll('\\', '/'))?.[1]
  if (!mode) return null
  const source = ts.createSourceFile(id, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const output = new MagicString(code)
  const counts = { addEventListener: 0, removeEventListener: 0 }
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text
      if (method === 'addEventListener' || method === 'removeEventListener') {
        if (node.arguments.length < 2 || node.arguments.length > 3 || node.questionDotToken || node.expression.questionDotToken) throw new Error('ReactDOM native event call changed')
        counts[method]++
        const target = node.expression.expression.getText(source)
        output.overwrite(node.expression.getStart(source), node.expression.end, `__ftaiReactDomEvents.${method === 'addEventListener' ? 'add' : 'remove'}`)
        output.appendLeft(node.arguments[0]!.getStart(source), `${target}, `)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  const expected = mode === 'development' ? [7, 3] : [5, 1]
  if (counts.addEventListener !== expected[0] || counts.removeEventListener !== expected[1]) throw new Error(`ReactDOM native event calls changed: ${JSON.stringify(counts)}`)
  // 保留原文件的 directive prologue；不能把 require 插在 use strict 前面改变依赖语义。
  let directiveEnd = 0
  for (const statement of source.statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isStringLiteral(statement.expression)) break
    directiveEnd = statement.end
  }
  const binding = `\nvar __ftaiReactDomEvents = require(${JSON.stringify(PORT)}).runtimeEvents;\n`
  if (directiveEnd) output.appendLeft(directiveEnd, binding)
  else output.prepend(binding)
  return { code: output.toString(), map: output.generateMap({ source: id, includeContent: true, hires: true }) }
}

export function reactDomEventsPlugin(packageDir: string): Plugin {
  const version = (createRequire(join(packageDir, 'package.json'))('react-dom/package.json') as { version: string }).version
  if (version !== '18.3.1') throw new Error(`ReactDOM event lifecycle adapter requires review for ${version}`)
  return {
    name: 'ftai-react-dom-event-lifetime',
    enforce: 'pre',
    resolveId(id) { if (id === PORT) return RESOLVED_PORT },
    load(id) { if (id === RESOLVED_PORT) return `export { runtimeEvents } from ${JSON.stringify(join(packageDir, 'src/client/dom-events.ts'))}` },
    transform(code, id) { return transformReactDomEvents(code, id) },
  }
}
