import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { expect, test } from 'vitest'
import ts from 'typescript'
import { firstPartyPluginDirs } from '../scripts/lib/plugin-runtime.mjs'

type Messages = Record<string, unknown>

// 随插件运行时分发的一方插件（scripts/lib/plugin-runtime.mjs）：界面组件在 src/client/react/，文案在 src/client/i18n/
const plugins = await Promise.all(firstPartyPluginDirs().map(async (dir) => {
  const reactDir = join(dir, 'src/client/react')
  const files = existsSync(reactDir)
    ? readdirSync(reactDir, { recursive: true, encoding: 'utf8' }).filter(name => /\.tsx?$/.test(name)).sort().map(name => join(reactDir, name))
    : []
  const messages: Partial<Record<'zh-CN' | 'en-US', Messages>> = {}
  for (const locale of ['zh-CN', 'en-US'] as const) {
    const file = join(dir, `src/client/i18n/${locale}.ts`)
    if (existsSync(file)) messages[locale] = ((await import(/* @vite-ignore */ file.replaceAll('\\', '/'))) as { default: Messages }).default
  }
  return { dir, files, messages }
}))

function hasMessage(tree: Record<string, unknown>, key: string): boolean {
  let value: unknown = tree
  for (const part of key.split('.')) {
    if (!value || typeof value !== 'object') return false
    value = (value as Record<string, unknown>)[part]
  }
  return typeof value === 'string'
}

test('React 插件静态文案键必须在本插件中英作用域里存在', () => {
  const missing: string[] = []
  // 编译文案只能发现语法错误，无法发现组件新增了键却两种语言都没提供的情况。
  for (const { dir, files, messages } of plugins) for (const file of files) {
    const name = relative(dir, file)
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
    function visit(node: ts.Node) {
      if (ts.isCallExpression(node) && node.arguments[0] && ts.isStringLiteral(node.arguments[0]) &&
        (ts.isIdentifier(node.expression) && node.expression.text === 't' || ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 't')) {
        const key = node.arguments[0].text
        for (const locale of ['zh-CN', 'en-US'] as const) {
          const tree = messages[locale]
          if (!tree || !hasMessage(tree, key)) missing.push(`${dir}/${name}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${locale} ${key}`)
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  expect(plugins.flatMap(plugin => plugin.files).length).toBeGreaterThan(0)
  expect(missing).toEqual([])
})
