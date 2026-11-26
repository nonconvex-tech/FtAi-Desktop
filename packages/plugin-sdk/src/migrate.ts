/**
 * `ftai-migrate-plugin`：把 0.12 写法（0.12 契约）的插件改成 SDK 2.0 的写法（docs/rust-host/porting-guide.md）。
 * 按对照表（`@ftai/plugin-host-api/porting`）只做确定的改写，其余留 TODO，不静默改写：
 *
 * - 插件后端：`@deepseek-ai/cordis` 换成 `cordis`；对照表里有 SDK 对应的 0.12 导出移到 `@ftai/plugin-sdk/host`，名字不同的连引用
 *   一起改名；模块扩充的目标随之换掉；同步读取跨进程后变成 Promise 的用法（对照表的 `awaited`）加 `await`、所在函数改成 async，
 *   品牌类型的包装（`SessionId(...)`）去掉；`ctx.systemPrompt.section`、`context` 的注册没写的项补上 0.12 的默认值
 *   （`interpolate: true`、`required: false`）；对照表里形状有变、不再提供与宿主尚未提供的用法，以及加不了 `await` 的地方，在所在
 *   行上方插 `// TODO(ftai-sdk-2): …`，写明状态与改法。
 * - 插件前端：0.12 的类型引用换成上游 `cordis` 与 `@ftai/plugin-sdk/remote`，去掉对 0.12 错误码表的扩充；不再 `$mount` remote
 *   命名空间（应用按插件后端挂着的提供），删掉这一行与只为它引入的 `./remote`。
 * - package.json：插件后端的入口写进 `ftai.host`，写给 FtAi 的插件前端（`dsh.client` 列着应用的行）换成 `ftai.client`（入口与
 *   `external`），写给 0.12 自己界面的不写；契约范围换成当前 SDK，去掉 `dsh.bundle`、`./typert` 与 `./client` 导出、
 *   `cordis.patch.yml`（`insert` 要手工改写成 `ftai.plugins`），构建脚本的 `ftai-plugin-typert` 换成 `ftai-plugin-remote`，0.12 的
 *   包不再是 peer，也不再是开发依赖（换成上游 `cordis` 与 SDK）。
 *
 * 只改 `src/` 下的 TS 源码；手写 JS 的插件只改清单，报出还引用 0.12 包的 JS 文件。同一个插件跑两遍结果不变（TODO 不重复插）。
 *
 * 文中的 `@deepseek-ai/*` 是 0.12 插件里写的旧包名，codemod 要认出并改写它们，所以留着；本包不依赖这些包。
 */
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { PORTING_TABLE, portingOf, type PortingEntry } from '@ftai/plugin-host-api/porting'
import ts from 'typescript'

const SDK_HOST = '@ftai/plugin-sdk/host'
const TODO = '// TODO(ftai-sdk-2):'
const STATUS: Record<PortingEntry['status'], string> = { same: '同名同形', changed: '形状有变', removed: '不再提供', pending: '宿主尚未提供' }

/** 模块扩充里 SDK 也有的接口：目标换成 `@ftai/plugin-sdk/host`。 */
const SDK_INTERFACES = new Set(['PluginRecordMap', 'TurnEndReasonMap', 'SessionEventMap', 'SessionProjectionStateMap', 'SessionProjectionMap', 'RemoteErrorDetailsMap', 'MessageSourceMap'])

/** 对照表里 agent 句柄与收件箱的成员写在这两个类型下面。 */
const AGENT_TYPE = '@deepseek-ai/dsh-agent#Agent'
const INBOX_TYPE = '@deepseek-ai/dsh-agent#Inbox'
const SESSION_TYPE = '@deepseek-ai/dsh-session#Session'

/** 确实带着 `.agent` 的 0.12 类型：工具调用的句柄，`ctx.agents.create` 的结果。 */
const AGENT_CARRIER_TYPES = ['@deepseek-ai/dsh-tools#ToolExecution', '@deepseek-ai/dsh-tools#ToolRunContext', '@deepseek-ai/dsh-agent#AgentHandle']

/** 这些方法把回调的结果接进 Promise 链，回调改成 async 不影响调用方。 */
const PROMISE_CHAIN_METHODS = new Set(['then', 'catch', 'finally'])

/** `Promise.race([agent.followup(m), timer])`：调用本来就当 Promise 用，加 await 反而要先等它完。 */
const PROMISE_COMBINATORS = new Set(['all', 'allSettled', 'any', 'race'])

/**
 * 0.12 注册提示词段与运行环境段时的默认值（0.1.0-rc 到 0.2.1-alpha.2 都是这样）：不写 `interpolate` 也替换 `{{变量}}`，不写
 * `required` 的运行环境段可以收起。FtAi 的默认相反，codemod 把没写的项按 0.12 的默认值显式补上，迁过来的行为不变。
 * 两边对写错或没有值的变量都让这一轮失败，补上 `interpolate: true` 不会让原来能用的段出错。
 */
const PROMPT_DEFAULTS: Readonly<Record<string, readonly string[]>> = {
  'ctx.systemPrompt.section': ['interpolate: true'],
  'ctx.systemPrompt.context': ['interpolate: true', 'required: false'],
}

/** 有 `awaited` 成员的服务路径（`ctx.agents`、`ctx.tools` …）：把它当值传走或存下之后，其上的异步方法就认不出来了。 */
const AWAITED_SERVICES = new Set(PORTING_TABLE.filter((entry) => entry.awaited !== undefined && entry.legacy.startsWith('ctx.')).flatMap((entry) => {
  const parts = entry.legacy.split('.')
  return parts.slice(1, -1).map((_, index) => parts.slice(0, index + 2).join('.'))
}))

interface Edit {
  start: number
  end: number
  text: string
}

function todo(entry: PortingEntry): string {
  return `${TODO} \`${entry.legacy}\` ${STATUS[entry.status]}${entry.note === undefined ? '' : `：${entry.note}`}（见移植指南的对照表）`
}

/** 紧接在某一行上方的 TODO 行（再跑一遍时据此不重复插）。 */
function todosAbove(lines: readonly string[]): Set<string> {
  const found = new Set<string>()
  for (let index = lines.length - 1; index >= 0 && lines[index]!.trimStart().startsWith(TODO); index--) found.add(lines[index]!.trim())
  return found
}

/** 从后往前应用。同一位置先做替换再做插入（替换的范围按原文算）；插入按先后，后面的排在前面。 */
function apply(text: string, edits: Edit[]): string {
  let result = text
  for (const edit of [...edits].sort((a, b) => b.start - a.start || (b.end - b.start) - (a.end - a.start))) {
    result = result.slice(0, edit.start) + edit.text + result.slice(edit.end)
  }
  return result
}

/** `@deepseek-ai/dsh-session/types` 所在的包是 `@deepseek-ai/dsh-session`。 */
function packageOf(module: string): string {
  return module.split('/').slice(0, 2).join('/')
}

/** 0.12 导出的一行。同一个导出可以从包的入口或子路径引入，表里只写一行，所以按包认。 */
function exportRow(module: string, name: string): PortingEntry | undefined {
  return portingOf(`${module}#${name}`) ?? PORTING_TABLE.find((entry) => {
    const [from, exported] = entry.legacy.split('#')
    return exported === name && from !== undefined && packageOf(from) === packageOf(module)
  })
}

/** 0.12 导出的对照：能移到 SDK 时给出 SDK 的名字，可能与原名不同。 */
function sdkName(entry: PortingEntry | undefined): string | undefined {
  if (entry === undefined || (entry.status !== 'same' && entry.status !== 'changed')) return undefined
  return entry.sdk?.startsWith(`${SDK_HOST}#`) === true ? entry.sdk.slice(SDK_HOST.length + 1) : undefined
}

/** 除了 import 本身，源码里还有没有这个标识符。 */
function referenced(source: ts.SourceFile, name: string): boolean {
  const visit = (node: ts.Node): boolean => {
    if (ts.isImportDeclaration(node)) return false
    return (ts.isIdentifier(node) && node.text === name) || ts.forEachChild(node, visit) === true
  }
  return ts.forEachChild(source, visit) === true
}

/**
 * 从逗号分隔的列表里删掉几项，只动被删项的文字，其余原样保留（diff 最小）：
 * 全删时删整个列表内容；被删项后面还有保留项时连同后面的逗号删到下一项开头；尾部连续被删的，从最后一个保留项之后一起删。
 */
function dropItems(items: readonly ts.Node[], drop: readonly boolean[], source: ts.SourceFile): Edit[] {
  const lastKept = drop.lastIndexOf(false)
  if (!drop.includes(true)) return []
  if (lastKept === -1) return [{ start: items[0]!.getStart(source), end: items.at(-1)!.getEnd(), text: '' }]
  const edits: Edit[] = []
  for (let index = 0; index < lastKept; index++) {
    if (drop[index]) edits.push({ start: items[index]!.getStart(source), end: items[index + 1]!.getStart(source), text: '' })
  }
  if (lastKept < items.length - 1) edits.push({ start: items[lastKept]!.getEnd(), end: items.at(-1)!.getEnd(), text: '' })
  return edits
}

/** 行首插入的 TODO：同一行同一条只插一次，再跑一遍时紧邻的上方已有就不再插。 */
function lineNotes(text: string, source: ts.SourceFile): { add: (node: ts.Node, line: string) => void; edits: () => Edit[] } {
  const notes = new Map<number, Set<string>>()
  return {
    add(node, line) {
      const lineStart = text.lastIndexOf('\n', node.getStart(source) - 1) + 1
      notes.set(lineStart, (notes.get(lineStart) ?? new Set()).add(line))
    },
    edits() {
      return [...notes].flatMap(([lineStart, lines]) => {
        const existing = todosAbove(text.slice(0, lineStart).split('\n').slice(0, -1))
        const indent = /^[ \t]*/.exec(text.slice(lineStart))![0]
        const added = [...lines].filter((line) => !existing.has(line)).map((line) => `${indent}${line}\n`).join('')
        return added === '' ? [] : [{ start: lineStart, end: lineStart, text: added }]
      })
    },
  }
}

/** 改写 import 与模块扩充；返回改写后的源码与要在 import 上方插的 TODO。 */
function rewriteImports(text: string, fileName: string): string {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true)
  const edits: Edit[] = []
  const toSdk: string[] = []
  let sdkTypeOnly = true
  let hasSdkImport = false
  // 模块扩充与 `ctx.<服务>` 的类型都靠这个文件引到 SDK：`import type {}` 去掉、扩充换了目标之后，没有别的 import 时要补一个
  let needsSdkTypes = false
  let firstImport: ts.ImportDeclaration | undefined
  const moduleNotes = lineNotes(text, source)
  for (const statement of source.statements) {
    if (ts.isModuleDeclaration(statement) && ts.isStringLiteral(statement.name)) {
      const target = statement.name.text
      if (target === '@deepseek-ai/cordis') {
        edits.push({ start: statement.name.getStart(source), end: statement.name.getEnd(), text: "'cordis'" })
      } else if (target.startsWith('@deepseek-ai/') && statement.body !== undefined && ts.isModuleBlock(statement.body)) {
        const names = statement.body.statements.filter(ts.isInterfaceDeclaration).map((node) => node.name.text)
        if (names.length > 0 && names.every((name) => SDK_INTERFACES.has(name))) {
          edits.push({ start: statement.name.getStart(source), end: statement.name.getEnd(), text: `'${SDK_HOST}'` })
          needsSdkTypes = true
        } else if (names.length > 0 && !keptModule(packageOf(target))) {
          // SDK 里没有对应接口的扩充：FtAi 没有这个包，扩充留在原处不会生效，不能什么也不说
          const missing = names.filter((name) => !SDK_INTERFACES.has(name))
          moduleNotes.add(statement, `${TODO} 模块扩充 \`${target}\` 里的 ${missing.join('、')} 在 SDK 里没有对应的接口，扩充不会生效：按用途改写（见移植指南）`)
        }
      }
      continue
    }
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue
    firstImport ??= statement
    const module = statement.moduleSpecifier.text
    if (module === SDK_HOST) hasSdkImport = true
    if (module === '@deepseek-ai/cordis') {
      edits.push({ start: statement.moduleSpecifier.getStart(source), end: statement.moduleSpecifier.getEnd(), text: "'cordis'" })
      continue
    }
    if (!module.startsWith('@deepseek-ai/')) continue
    const clause = statement.importClause
    const bindings = clause?.namedBindings
    const lineStart = text.lastIndexOf('\n', statement.getStart(source)) + 1
    const indent = text.slice(lineStart, statement.getStart(source))
    // `import type {} from …`：只为带上类型扩充。有的由 SDK 带上，其余的服务不存在，用到时另有 TODO；这一行留着只会解析不了
    if (clause !== undefined && clause.name === undefined && bindings !== undefined && ts.isNamedImports(bindings) && bindings.elements.length === 0) {
      edits.push({ start: lineStart, end: statement.getEnd() + 1, text: '' })
      needsSdkTypes = true
      continue
    }
    const kept: string[] = []
    const todos: string[] = []
    // 移到 SDK（或品牌类型的包装已去掉而不再需要）的具名项：只删这些项的文字，留下的不重排
    const moved: boolean[] = []
    const defaultName = clause?.name?.text
    if (defaultName !== undefined) {
      const entry = exportRow(module, 'default')
      if (entry !== undefined && entry.status !== 'same') todos.push(todo(entry))
    }
    if (bindings !== undefined && ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) {
        const name = (element.propertyName ?? element.name).text
        const entry = exportRow(module, name)
        const target = sdkName(entry)
        // 品牌类型的值（包装函数）在 SDK 里没有：包装已经去掉（rewriteUsages），只剩类型
        const typeOnly = clause?.isTypeOnly === true || element.isTypeOnly || entry?.brand === true
        moved.push(target !== undefined)
        if (target !== undefined) {
          if (entry?.brand === true && !referenced(source, element.name.text)) continue
          toSdk.push(`${typeOnly ? 'type ' : ''}${target}${element.propertyName === undefined ? '' : ` as ${element.name.text}`}`)
          if (!typeOnly) sdkTypeOnly = false
          // 函数的调用处另插 TODO（migrateHostSource 记下了它们），只按类型引入的在 import 上方提醒
          if (entry?.status === 'changed' && entry.todo !== false && typeOnly) todos.push(todo(entry))
        } else {
          kept.push(element.getText(source))
          // 表里没有的导出同样加载不了：不能留一个什么也没说的 import
          if (entry === undefined) todos.push(`${TODO} \`${packageOf(module)}#${name}\` 对照表里没有，FtAi 不提供这个包：按用途改写（见移植指南）`)
          else if (entry.status !== 'same') todos.push(todo(entry))
        }
      }
    }
    const existing = todosAbove(text.slice(0, lineStart).split('\n').slice(0, -1))
    const notes = todos.filter((line) => !existing.has(line)).map((line) => `${indent}${line}\n`).join('')
    if (kept.length === 0 && defaultName === undefined) {
      edits.push({ start: lineStart, end: statement.getEnd() + 1, text: notes })
    } else {
      // 其余的 import 原样留着：只插 TODO、删掉移走的项，不整句重写
      if (notes !== '') edits.push({ start: lineStart, end: lineStart, text: notes })
      if (bindings !== undefined && ts.isNamedImports(bindings)) {
        if (kept.length === 0) edits.push({ start: clause!.name!.getEnd(), end: bindings.getEnd(), text: '' })
        else edits.push(...dropItems(bindings.elements, moved, source))
      }
    }
  }
  if ((toSdk.length > 0 || needsSdkTypes) && !hasSdkImport) {
    const names = [...new Set(toSdk)].sort((a, b) => a.replace(/^type /, '').localeCompare(b.replace(/^type /, '')))
    const line = sdkTypeOnly
      ? `import type { ${names.map((name) => name.replace(/^type /, '')).join(', ')} } from '${SDK_HOST}'\n`.replace('{  }', '{}')
      : `import { ${names.join(', ')} } from '${SDK_HOST}'\n`
    const at = firstImport === undefined ? 0 : text.lastIndexOf('\n', firstImport.getStart(source)) + 1
    // 紧接在 cordis 的 import 之后：按 0.12 插件的习惯，cordis 在最前
    const cordis = source.statements.find((statement) => ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier) && statement.moduleSpecifier.text === '@deepseek-ai/cordis')
    const position = cordis === undefined ? at : cordis.getEnd() + 1
    edits.push({ start: position, end: position, text: line })
  }
  // 再导出、动态 import 与 require 引到 0.12 的包：cordis 直接换名，别的 FtAi 没有，运行时才报找不到模块，留 TODO
  const visitModuleRef = (node: ts.Node): void => {
    let specifier: ts.StringLiteralLike | undefined
    let how = ''
    if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier)) [specifier, how] = [node.moduleSpecifier, '再导出']
    else if (ts.isCallExpression(node) && node.arguments.length > 0 && ts.isStringLiteralLike(node.arguments[0]!)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) [specifier, how] = [node.arguments[0], '动态 import']
      else if (ts.isIdentifier(node.expression) && node.expression.text === 'require') [specifier, how] = [node.arguments[0], 'require']
    }
    if (specifier?.text === '@deepseek-ai/cordis') edits.push({ start: specifier.getStart(source), end: specifier.getEnd(), text: "'cordis'" })
    else if (specifier?.text.startsWith('@deepseek-ai/') === true && !keptModule(packageOf(specifier.text))) {
      moduleNotes.add(node, `${TODO} \`${specifier.text}\`（${how}）不会被改写，FtAi 不提供这个包：按对照表改写（见移植指南）`)
    }
    ts.forEachChild(node, visitModuleRef)
  }
  visitModuleRef(source)
  edits.push(...moduleNotes.edits())
  return apply(text, edits)
}

type AsyncCandidate = ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration | ts.MethodDeclaration

/** 这个文件的语法树与只认本文件声明的 checker：查标识符指向哪个声明用它，不用自己写作用域规则。不解析 import，不做类型检查。 */
function bind(text: string): { source: ts.SourceFile; checker: ts.TypeChecker } {
  const fileName = '/plugin-source.ts'
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true)
  const host: ts.CompilerHost = {
    getSourceFile: (name) => (name === fileName ? source : undefined),
    getDefaultLibFileName: () => '/lib.d.ts',
    writeFile: () => {},
    getCurrentDirectory: () => '/',
    getCanonicalFileName: (name) => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
    fileExists: (name) => name === fileName,
    readFile: () => undefined,
  }
  const options: ts.CompilerOptions = { noLib: true, noResolve: true, target: ts.ScriptTarget.Latest }
  return { source, checker: ts.createProgram({ rootNames: [fileName], options, host }).getTypeChecker() }
}

function hasAsyncModifier(fn: AsyncCandidate): boolean {
  return ts.getModifiers(fn)?.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword) === true
}

function unwrapped(node: ts.Expression): ts.Expression {
  let at = node
  while (ts.isParenthesizedExpression(at) || ts.isNonNullExpression(at) || ts.isAwaitExpression(at) || ts.isAsExpression(at)) at = at.expression
  return at
}

/** `ctx.x.y`、`this.ctx.x.y`、`agent.ctx.x.y` 都写成 `ctx.x.y`（agent 上下文上的服务是同一个）；别的写法为 undefined。 */
function ctxPath(node: ts.Expression): string | undefined {
  if (!ts.isPropertyAccessExpression(node)) return ts.isIdentifier(node) && node.text === 'ctx' ? 'ctx' : undefined
  if (node.name.text === 'ctx') return 'ctx'
  const base = ctxPath(node.expression)
  return base === undefined ? undefined : `${base}.${node.name.text}`
}

function isAsyncCandidate(node: ts.Node): node is AsyncCandidate {
  return ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)
}

/** 对象字面量成员形式的函数（`execute() {}` 或 `execute: () => {}`）：成员名与对象字面量所在的调用。 */
function objectMember(fn: AsyncCandidate, source: ts.SourceFile): { name: string; call: ts.CallExpression } | undefined {
  const member = ts.isMethodDeclaration(fn) ? fn : ts.isPropertyAssignment(fn.parent) ? fn.parent : undefined
  if (member === undefined || !ts.isObjectLiteralExpression(member.parent) || !ts.isCallExpression(member.parent.parent)) return undefined
  return { name: member.name.getText(source), call: member.parent.parent }
}

/** 工具的 `execute`：`defineTool({ execute })` 或 `ctx.tools.register({ execute })`。 */
function isToolExecute(fn: AsyncCandidate, source: ts.SourceFile): boolean {
  const member = objectMember(fn, source)
  if (member?.name !== 'execute') return false
  const callee = member.call.expression
  return (ts.isIdentifier(callee) && callee.text === 'defineTool') || ctxPath(callee) === 'ctx.tools.register'
}

/** 扩展点的监听者：`x.on('agent/created', fn)`。名字带斜杠、在对照表里才算，流的 `data`、子进程的 `exit` 不算。 */
function isListener(fn: AsyncCandidate): boolean {
  const call = fn.parent
  if (!ts.isCallExpression(call) || call.arguments[1] !== fn || !ts.isPropertyAccessExpression(call.expression) || call.expression.name.text !== 'on') return false
  const point = call.arguments[0]
  return point !== undefined && ts.isStringLiteralLike(point) && point.text.includes('/') && portingOf(point.text) !== undefined
}

/**
 * 调用方已知能接受 async 的回调：扩展点监听者、`ctx.effect`、Promise 链、工具的 `execute` 与 `ctx.agents.create` 的 `setup`。
 * 只认这张白名单：别的回调（`waitUntil(() => agent.status === 'idle')`）与对象成员（`{ isBusy: () => … }`）的结果可能被
 * 同步用掉，改成 async 后条件恒真，既不报错也没有提醒。
 */
function isKnownEntry(fn: AsyncCandidate, source: ts.SourceFile): boolean {
  if (isListener(fn) || isToolExecute(fn, source)) return true
  const call = fn.parent
  if (ts.isCallExpression(call) && call.expression !== fn && ts.isPropertyAccessExpression(call.expression)) {
    return PROMISE_CHAIN_METHODS.has(call.expression.name.text) || ctxPath(call.expression) === 'ctx.effect'
  }
  const member = objectMember(fn, source)
  return member?.name === 'setup' && ['ctx.agents.create', 'ctx.agents.resume'].includes(ctxPath(member.call.expression) ?? '')
}

/** 有名字、能被别处调用的函数（函数声明、类的方法、赋给变量或类字段的函数）；对象字面量的成员与匿名回调没有。 */
function functionName(fn: AsyncCandidate, source: ts.SourceFile): string | undefined {
  if (ts.isFunctionDeclaration(fn) || (ts.isMethodDeclaration(fn) && ts.isClassLike(fn.parent))) return fn.name?.getText(source)
  return ts.isVariableDeclaration(fn.parent) || ts.isPropertyDeclaration(fn.parent) ? fn.parent.name.getText(source) : undefined
}

/** 改不准的留 TODO：只有已经是 async、已知入口的回调与有名字的函数（调用方由 TODO 提醒）才能写 `await`。 */
function canBeAsync(fn: AsyncCandidate, source: ts.SourceFile): boolean {
  if (hasAsyncModifier(fn)) return true
  if (fn.asteriskToken !== undefined || (fn.type !== undefined && ts.isTypePredicateNode(fn.type))) return false
  return functionName(fn, source) !== undefined || isKnownEntry(fn, source)
}

/** `node` 所在的、可以写 `await` 的函数；顶层、构造函数、访问器、参数默认值、类字段与上面排除的函数里没有。 */
function awaitableFunction(node: ts.Node, source: ts.SourceFile): AsyncCandidate | undefined {
  for (let at = node.parent; ; at = at.parent) {
    if (isAsyncCandidate(at)) return canBeAsync(at, source) ? at : undefined
    if (ts.isSourceFile(at) || ts.isConstructorDeclaration(at) || ts.isAccessor(at) || ts.isClassStaticBlockDeclaration(at) || ts.isParameter(at) || ts.isPropertyDeclaration(at)) return undefined
  }
}

/** `Promise.all([...])` 这类调用的数组元素。 */
function isPromiseCombinatorElement(node: ts.Node): boolean {
  const list = node.parent
  if (!ts.isArrayLiteralExpression(list) || !ts.isCallExpression(list.parent)) return false
  const callee = list.parent.expression
  return ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === 'Promise' && PROMISE_COMBINATORS.has(callee.name.text)
}

/** 写入而不是读取：`x.y = 1`、`x.y++`、`delete x.y`。 */
function isWriteTarget(node: ts.Expression): boolean {
  const parent = node.parent
  if (ts.isBinaryExpression(parent)) return parent.left === node && parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment
  if (ts.isPostfixUnaryExpression(parent) || ts.isDeleteExpression(parent)) return true
  return ts.isPrefixUnaryExpression(parent) && (parent.operator === ts.SyntaxKind.PlusPlusToken || parent.operator === ts.SyntaxKind.MinusMinusToken)
}

/**
 * 改写函数体里的用法（在改写 import 之前跑，这时还认得出 0.12 的 import）。原则是宁可漏、不可错改，改不准的插 TODO：
 * - 对照表标了 `awaited` 的调用与读取加 `await`，所在函数改成 async；已有 `await`、`.then()`、`void` 或放进 `Promise.all` 的不动；
 * - agent 句柄只认来源明确的：标了 `Agent` 类型或未标类型、名叫 `agent` 的参数，`ctx.agents.get()`，遍历 `ctx.agents.list()`，
 *   带着 `.agent` 的对象（见 `carriesAgent`）的 `.agent` 与解构，以及由它们赋值的变量。别的 `x.agent`（`opts.agent` 可能是
 *   `https.Agent`，`this.agent` 是插件自己的字段）不认，漏掉的多半在 `tsc` 报错；
 * - 改不了的地方插 TODO：见 `canBeAsync` 与 `awaitableFunction`，以及括号会切断可选链的 `a?.b.c`。有名字的函数改成 async 后也插
 *   一条，调用方要跟着改；
 * - 去掉品牌类型的包装，改了名字的类型连引用一起改。
 */
/** 调用的结果交给这些父节点时 Promise 没丢：等待、返回、接着 `.then`、当参数传走。 */
const IGNORES_PROMISE: readonly ((parent: ts.Node) => boolean)[] = [ts.isAwaitExpression, ts.isReturnStatement, ts.isArrowFunction, ts.isPropertyAccessExpression, ts.isCallExpression]

function rewriteUsages(text: string): string {
  const { source, checker } = bind(text)
  const edits: Edit[] = []
  const notes = new Map<number, Set<string>>()
  const madeAsync = new Set<ts.Node>()
  const madeAsyncNames = new Set<string>()

  const note = (node: ts.Node, line: string): void => {
    const lineStart = text.lastIndexOf('\n', node.getStart(source) - 1) + 1
    notes.set(lineStart, (notes.get(lineStart) ?? new Set()).add(line))
  }

  /** 从 0.12 的包引入的标识符：对照表的那一行，以及它在 import 里有没有别名。 */
  const importOf = (id: ts.Identifier): { entry: PortingEntry | undefined; aliased: boolean } | undefined => {
    const declaration = checker.getSymbolAtLocation(id)?.declarations?.[0]
    if (declaration === undefined || !ts.isImportSpecifier(declaration)) return undefined
    const module = declaration.parent.parent.parent.moduleSpecifier
    if (!ts.isStringLiteral(module) || !module.text.startsWith('@deepseek-ai/')) return undefined
    return { entry: exportRow(module.text, (declaration.propertyName ?? declaration.name).text), aliased: declaration.propertyName !== undefined }
  }

  const hasImportedType = (type: ts.TypeNode | undefined, legacy: readonly string[]): boolean =>
    type !== undefined && ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName) && legacy.includes(importOf(type.typeName)?.entry?.legacy ?? '')

  const isCallTo = (node: ts.Expression, paths: readonly string[]): boolean =>
    ts.isCallExpression(node) && paths.includes(ctxPath(node.expression) ?? '')

  /** 扩展点监听者的第一个参数（载荷或 `exec`）、工具 `execute` 的第二个参数，或标了 0.12 类型的参数。 */
  const parameterCarriesAgent = (parameter: ts.ParameterDeclaration): boolean => {
    if (hasImportedType(parameter.type, AGENT_CARRIER_TYPES)) return true
    const fn = parameter.parent
    if (!isAsyncCandidate(fn)) return false
    const index = fn.parameters.indexOf(parameter)
    return (index === 0 && isListener(fn)) || (index === 1 && isToolExecute(fn, source))
  }

  /** 来源明确、确实带着 `.agent` 的对象：上面的参数、`ctx.agents.create()` 与 `resume()` 的结果，以及由它们赋值的变量。 */
  const carriesAgent = (expression: ts.Expression): boolean => {
    const node = unwrapped(expression)
    if (isCallTo(node, ['ctx.agents.create', 'ctx.agents.resume'])) return true
    if (!ts.isIdentifier(node)) return false
    const declaration = checker.getSymbolAtLocation(node)?.valueDeclaration
    if (declaration === undefined) return false
    if (ts.isParameter(declaration)) return parameterCarriesAgent(declaration)
    if (!ts.isVariableDeclaration(declaration)) return false
    if (declaration.type !== undefined) return hasImportedType(declaration.type, AGENT_CARRIER_TYPES)
    return declaration.initializer !== undefined && !ts.isIdentifier(unwrapped(declaration.initializer)) && carriesAgent(declaration.initializer)
  }

  const isAgent = (expression: ts.Expression): boolean => {
    const node = unwrapped(expression)
    if (ts.isPropertyAccessExpression(node)) return node.name.text === 'agent' && carriesAgent(node.expression)
    if (isCallTo(node, ['ctx.agents.get'])) return true
    if (!ts.isIdentifier(node)) return false
    const declaration = checker.getSymbolAtLocation(node)?.valueDeclaration
    if (declaration === undefined) return false
    if (ts.isParameter(declaration)) return declaration.type === undefined ? declaration.name.getText(source) === 'agent' : hasImportedType(declaration.type, [AGENT_TYPE])
    if (ts.isBindingElement(declaration)) {
      // `{ agent }` 要从来源明确的对象解构：`const { agent } = opts` 不认
      if ((declaration.propertyName ?? declaration.name).getText(source) !== 'agent') return false
      const holder = declaration.parent.parent
      if (ts.isParameter(holder)) return parameterCarriesAgent(holder)
      return ts.isVariableDeclaration(holder) && holder.initializer !== undefined && carriesAgent(holder.initializer)
    }
    if (!ts.isVariableDeclaration(declaration)) return false
    if (declaration.type !== undefined) return hasImportedType(declaration.type, [AGENT_TYPE])
    const loop = declaration.parent.parent
    if (ts.isForOfStatement(loop)) return isCallTo(unwrapped(loop.expression), ['ctx.agents.list', 'ctx.agents.roots'])
    // 只跟一层：`const a = exec.agent`。`const b = a` 这样的别名不跟，也就不会绕成环
    return declaration.initializer !== undefined && !ts.isIdentifier(unwrapped(declaration.initializer)) && isAgent(declaration.initializer)
  }

  const isInbox = (expression: ts.Expression): boolean => {
    const node = unwrapped(expression)
    if (ts.isPropertyAccessExpression(node)) return node.name.text === 'inbox' && isAgent(node.expression)
    if (!ts.isIdentifier(node)) return false
    const declaration = checker.getSymbolAtLocation(node)?.valueDeclaration
    return declaration !== undefined && ts.isVariableDeclaration(declaration) && declaration.initializer !== undefined
      && !ts.isIdentifier(unwrapped(declaration.initializer)) && isInbox(declaration.initializer)
  }

  /** 来源明确的会话：`agent.session`、标了 0.12 类型或名字就叫 `session` 的参数，以及由它们赋值的变量。 */
  const isSession = (expression: ts.Expression): boolean => {
    const node = unwrapped(expression)
    if (ts.isPropertyAccessExpression(node)) return node.name.text === 'session' && isAgent(node.expression)
    if (!ts.isIdentifier(node)) return false
    const declaration = checker.getSymbolAtLocation(node)?.valueDeclaration
    if (declaration === undefined) return false
    if (ts.isParameter(declaration)) return declaration.type === undefined ? declaration.name.getText(source) === 'session' : hasImportedType(declaration.type, [SESSION_TYPE])
    if (!ts.isVariableDeclaration(declaration)) return false
    if (declaration.type !== undefined) return hasImportedType(declaration.type, [SESSION_TYPE])
    return declaration.initializer !== undefined && !ts.isIdentifier(unwrapped(declaration.initializer)) && isSession(declaration.initializer)
  }

  /**
   * 只跟一层：`const agents = ctx.agents` 与 `const { tools } = ctx` 里的名字，指回它们解构或赋值来的 `ctx` 路径。
   * `const b = agents` 这样的二层别名不跟（也就不会绕成环），用到处由 `escapes` 提醒。
   */
  const aliasPath = (id: ts.Identifier): string | undefined => {
    const declaration = checker.getSymbolAtLocation(id)?.valueDeclaration
    if (declaration === undefined) return undefined
    if (ts.isVariableDeclaration(declaration) && ts.isIdentifier(declaration.name) && declaration.initializer !== undefined) return ctxPath(unwrapped(declaration.initializer))
    if (ts.isBindingElement(declaration) && ts.isObjectBindingPattern(declaration.parent) && declaration.dotDotDotToken === undefined) {
      const holder = declaration.parent.parent
      const key = declaration.propertyName ?? declaration.name
      const base = ts.isVariableDeclaration(holder) && holder.initializer !== undefined && ts.isIdentifier(key) ? ctxPath(unwrapped(holder.initializer)) : undefined
      return base === undefined ? undefined : `${base}.${(key as ts.Identifier).text}`
    }
    return undefined
  }

  /** `ctxPath` 加上一层别名与解构。 */
  const servicePath = (node: ts.Expression): string | undefined => {
    if (ts.isIdentifier(node)) return node.text === 'ctx' ? 'ctx' : aliasPath(node)
    if (!ts.isPropertyAccessExpression(node)) return undefined
    if (node.name.text === 'ctx') return 'ctx'
    const base = servicePath(node.expression)
    return base === undefined ? undefined : `${base}.${node.name.text}`
  }

  /** 服务（或它的别名）被当作值传走、存进字段、返回：之后用它调用的异步方法认不出来，也就没有加 `await`。 */
  const escapes = (node: ts.Identifier | ts.PropertyAccessExpression): string | undefined => {
    const path = servicePath(node)
    if (path === undefined || !AWAITED_SERVICES.has(path)) return undefined
    const parent = node.parent
    const asValue = ((ts.isCallExpression(parent) || ts.isNewExpression(parent)) && parent.arguments?.includes(node) === true) || ts.isReturnStatement(parent) || ts.isArrayLiteralExpression(parent) || ts.isSpreadElement(parent)
      || (ts.isArrowFunction(parent) && parent.body === node)
      || ((ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent)) && parent.initializer === node)
      || (ts.isBinaryExpression(parent) && parent.right === node && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken)
      // 二层别名：`const b = agents`
      || (ts.isVariableDeclaration(parent) && parent.initializer === node && ts.isIdentifier(node))
    return asValue ? path : undefined
  }

  const awaitedMember = (access: ts.PropertyAccessExpression, kind: PortingEntry['awaited']): PortingEntry | undefined => {
    const path = servicePath(access)
    const entry = path !== undefined ? portingOf(path)
      : isAgent(access.expression) ? portingOf(`${AGENT_TYPE}.${access.name.text}`)
        : isInbox(access.expression) ? portingOf(`${INBOX_TYPE}.${access.name.text}`)
          : isSession(access.expression) ? portingOf(`${SESSION_TYPE}.${access.name.text}`)
            : undefined
    return entry?.awaited === kind ? entry : undefined
  }

  const makeAsync = (fn: AsyncCandidate): void => {
    if (hasAsyncModifier(fn) || madeAsync.has(fn)) return
    madeAsync.add(fn)
    const at = ts.isArrowFunction(fn) ? fn.getStart(source)
      : ts.isMethodDeclaration(fn) ? fn.name.getStart(source)
        : fn.getChildren(source).find((child) => child.kind === ts.SyntaxKind.FunctionKeyword)!.getStart(source)
    edits.push({ start: at, end: at, text: 'async ' })
    if (fn.type !== undefined && !fn.type.getText(source).startsWith('Promise<')) {
      // 只插入不替换：返回类型里可能还有要改名的引用
      edits.push({ start: fn.type.getStart(source), end: fn.type.getStart(source), text: 'Promise<' }, { start: fn.type.getEnd(), end: fn.type.getEnd(), text: '>' })
    }
    // 插件入口由框架调用，没有要改的调用方
    const name = functionName(fn, source)
    if (name !== undefined && !(ts.isFunctionDeclaration(fn) && name === 'apply')) {
      note(fn, `${TODO} \`${name}\` 改成了 async，调用处要加 \`await\``)
      madeAsyncNames.add(name)
    }
  }

  const awaitUsage = (node: ts.Expression, entry: PortingEntry): void => {
    let outer = node.parent
    while (ts.isParenthesizedExpression(outer) || ts.isNonNullExpression(outer)) outer = outer.parent
    if (ts.isAwaitExpression(outer) || ts.isVoidExpression(outer) || isPromiseCombinatorElement(node)) return
    if (ts.isPropertyAccessExpression(node.parent) && PROMISE_CHAIN_METHODS.has(node.parent.name.text)) return
    // `await x.y` 只包住 x.y：后面还要取成员、调用或断言时要加括号
    const parent = node.parent
    const operand = ts.isNonNullExpression(parent) || ts.isPropertyAccessExpression(parent)
      || ((ts.isElementAccessExpression(parent) || ts.isCallExpression(parent)) && parent.expression === node)
    const fn = awaitableFunction(node, source)
    // 括号会切断可选链：`(await a?.b).c` 在 a 为 undefined 时抛 TypeError，原来的 `a?.b.c` 得到 undefined
    if (fn === undefined || (operand && ts.isOptionalChain(node))) {
      note(node, todo(entry))
      return
    }
    makeAsync(fn)
    edits.push({ start: node.getStart(source), end: node.getStart(source), text: operand ? '(await ' : 'await ' })
    if (operand) edits.push({ start: node.getEnd(), end: node.getEnd(), text: ')' })
  }

  const unwrapBrand = (call: ts.CallExpression): void => {
    const argument = call.arguments[0]
    if (call.arguments.length !== 1 || argument === undefined) return
    // 参数是复合表达式时括号留着，免得改变外面的优先级
    const plain = ts.isIdentifier(argument) || ts.isPropertyAccessExpression(argument) || ts.isElementAccessExpression(argument) || ts.isCallExpression(argument) || ts.isStringLiteralLike(argument)
    if (plain) {
      edits.push({ start: call.getStart(source), end: argument.getStart(source), text: '' }, { start: argument.getEnd(), end: call.getEnd(), text: '' })
    } else {
      edits.push({ start: call.expression.getStart(source), end: call.expression.getEnd(), text: '' })
    }
  }

  const renameType = (id: ts.Identifier): void => {
    const found = importOf(id)
    const target = sdkName(found?.entry)
    if (target !== undefined && found?.aliased === false && target !== id.text) edits.push({ start: id.getStart(source), end: id.getEnd(), text: target })
  }

  /** 会话事件的读取在 SDK 里是异步的 `readEvents`：这些调用能确定地改写，不能确定的留给 TODO。 */
  const sessionRead = (call: ts.CallExpression, callee: ts.PropertyAccessExpression): { fn: AsyncCandidate; entry: PortingEntry } | undefined => {
    const name = callee.name.text
    if (name !== 'snapshotEvents' && name !== 'eventAt') return undefined
    const entry = portingOf(`${SESSION_TYPE}.${name}`)
    const fn = awaitableFunction(call, source)
    if (entry === undefined || fn === undefined || ts.isOptionalChain(call) || !isSession(callee.expression)) return undefined
    return { fn, entry }
  }

  /**
   * `snapshotEvents(a, b)` → `await readEvents({ fromSeq: a, toSeq: b - 1 })`（0.12 的上界不含，`readEvents` 两端都含）；
   * `eventAt(n)` → `(await readEvents({ fromSeq: n, toSeq: n }))[0]`。上界与序号只认字面量或简单的名字（要复制或减一），
   * 别的写法不改，由 TODO 提醒。
   */
  const rewriteEventRead = (call: ts.CallExpression, callee: ts.PropertyAccessExpression): boolean => {
    const found = sessionRead(call, callee)
    if (found === undefined || call.arguments.some(ts.isSpreadElement)) return false
    const [first, second] = call.arguments
    const simple = (arg: ts.Expression): boolean => ts.isNumericLiteral(arg) || (ts.isIdentifier(arg) && arg.text !== 'undefined')
    const rename = { start: callee.name.getStart(source), end: callee.name.getEnd(), text: 'readEvents' }
    if (callee.name.text === 'eventAt') {
      if (call.arguments.length !== 1 || first === undefined || !simple(first)) return false
      makeAsync(found.fn)
      edits.push(rename, { start: first.getStart(source), end: first.getEnd(), text: `{ fromSeq: ${first.getText(source)}, toSeq: ${first.getText(source)} }` },
        { start: call.getStart(source), end: call.getStart(source), text: '(await ' }, { start: call.getEnd(), end: call.getEnd(), text: ')[0]' })
      return true
    }
    if (call.arguments.length > 2) return false
    if (second !== undefined && !(simple(second) || ts.isPropertyAccessExpression(second)) ) return false
    if (second !== undefined && ts.isNumericLiteral(second) && Number(second.text) < 1) return false
    edits.push(rename)
    if (first !== undefined) edits.push({ start: first.getStart(source), end: first.getStart(source), text: '{ fromSeq: ' })
    if (second !== undefined) {
      edits.push({ start: first!.getEnd(), end: second.getStart(source), text: ', toSeq: ' })
      if (ts.isNumericLiteral(second)) edits.push({ start: second.getStart(source), end: second.getEnd(), text: String(Number(second.text) - 1) })
    }
    // 右花括号与「减一」同一个位置，合成一次插入，免得顺序颠倒
    const last = second ?? first
    if (last !== undefined) edits.push({ start: last.getEnd(), end: last.getEnd(), text: second !== undefined && !ts.isNumericLiteral(second) ? ' - 1 }' : ' }' })
    awaitUsage(call, found.entry)
    return true
  }

  /** `session.seq` → `await session.readSeq()`。 */
  const rewriteSeq = (access: ts.PropertyAccessExpression): void => {
    const entry = portingOf(`${SESSION_TYPE}.seq`)
    if (access.name.text !== 'seq' || entry === undefined || ts.isOptionalChain(access) || awaitableFunction(access, source) === undefined || !isSession(access.expression)) return
    edits.push({ start: access.name.getStart(source), end: access.name.getEnd(), text: 'readSeq()' })
    awaitUsage(access, entry)
  }

  /** 是不是 `inject` 的值：`static inject = […]`、`export const inject = […]`、`inject: …`、`X.inject = …`、`ctx.inject([…], …)`。 */
  const isInjectValue = (node: ts.Node): boolean => {
    const parent = node.parent
    const named = (name: ts.Node | undefined): boolean => name !== undefined && ts.isIdentifier(name) && name.text === 'inject'
    if (ts.isPropertyDeclaration(parent) || ts.isPropertyAssignment(parent) || ts.isVariableDeclaration(parent)) return named(parent.name) && parent.initializer === node
    if (ts.isBinaryExpression(parent)) return parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && parent.right === node && ts.isPropertyAccessExpression(parent.left) && named(parent.left.name)
    return ts.isCallExpression(parent) && ts.isPropertyAccessExpression(parent.expression) && named(parent.expression.name) && parent.arguments[0] === node
  }

  /**
   * `inject` 里的服务：`typert` 不再注入（服务继承 `TypertRemoteService` 即可，留着会让插件一直等一个永远不会出现的服务），去掉；
   * 对照表里宿主尚未提供或不再提供的，在所在行插 TODO（插件会一直等它，不会报错）。
   */
  const rewriteInject = (node: ts.ArrayLiteralExpression | ts.ObjectLiteralExpression): void => {
    const lists: { items: readonly ts.Node[]; names: (string | undefined)[] }[] = []
    if (ts.isArrayLiteralExpression(node)) {
      if (isInjectValue(node)) lists.push({ items: node.elements, names: node.elements.map((element) => (ts.isStringLiteralLike(element) ? element.text : undefined)) })
    } else if (isInjectValue(node)) {
      const keyOf = (property: ts.ObjectLiteralElementLike): string | undefined => (property.name !== undefined && (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name)) ? property.name.text : undefined)
      // cordis 的 `{ required: […], optional: […] }` 与 `{ 服务名: true }` 两种写法
      const groups = node.properties.filter((property) => ts.isPropertyAssignment(property) && ['required', 'optional'].includes(keyOf(property) ?? '') && ts.isArrayLiteralExpression(property.initializer))
      if (groups.length > 0) {
        for (const group of groups) {
          const array = (group as ts.PropertyAssignment).initializer as ts.ArrayLiteralExpression
          lists.push({ items: array.elements, names: array.elements.map((element) => (ts.isStringLiteralLike(element) ? element.text : undefined)) })
        }
      } else {
        lists.push({ items: node.properties, names: node.properties.map(keyOf) })
      }
    }
    for (const { items, names } of lists) {
      const drop = names.map((name) => name === 'typert')
      edits.push(...dropItems(items, drop, source))
      for (const [index, name] of names.entries()) {
        const entry = name === undefined ? undefined : portingOf(`ctx.${name}`)
        if (entry !== undefined && (entry.status === 'pending' || entry.status === 'removed') && !drop[index]) note(items[index]!, todo(entry))
      }
    }
  }

  /** 在对象字面量末尾加几项，照原来的写法：多行的每项一行、用最后一项的缩进，单行的接在后面；原来有尾逗号的照样带上。 */
  const appendProperties = (object: ts.ObjectLiteralExpression, items: readonly string[]): void => {
    const last = object.properties.at(-1)
    if (last === undefined) {
      edits.push({ start: object.getStart(source), end: object.getEnd(), text: `{ ${items.join(', ')} }` })
      return
    }
    const trailing = object.properties.hasTrailingComma === true
    // 尾逗号与最后一项之间可能有空白与注释：用扫描器跳过它们，取逗号之后的位置
    const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, text, undefined, last.getEnd())
    const at = trailing && scanner.scan() === ts.SyntaxKind.CommaToken ? scanner.getTokenEnd() : last.getEnd()
    const lineOf = (position: number): number => source.getLineAndCharacterOfPosition(position).line
    if (lineOf(last.getStart(source)) !== lineOf(object.getStart(source))) {
      const lineStart = text.lastIndexOf('\n', last.getStart(source) - 1) + 1
      const indent = /^[ \t]*/.exec(text.slice(lineStart))![0]
      const lines = items.map((item) => `\n${indent}${item}`)
      edits.push({ start: at, end: at, text: trailing ? lines.map((line) => `${line},`).join('') : `,${lines.join(',')}` })
    } else {
      edits.push({ start: at, end: at, text: trailing ? items.map((item) => ` ${item},`).join('') : `, ${items.join(', ')}` })
    }
  }

  /**
   * `ctx.systemPrompt.section({…})` 与 `context({…})`：对象字面量里没写的项补上 0.12 的默认值（`PROMPT_DEFAULTS`）。
   * 参数不是对象字面量，或带展开、计算属性名（看不出有没有写这一项）时不改，插 TODO 让作者手工补。
   */
  const fillPromptDefaults = (call: ts.CallExpression, path: string): void => {
    const entry = portingOf(path)
    const argument = call.arguments[0]
    if (entry === undefined) return
    if (argument === undefined || !ts.isObjectLiteralExpression(argument)) {
      note(call, todo(entry))
      return
    }
    const nameOf = (property: ts.ObjectLiteralElementLike): string | undefined =>
      property.name !== undefined && (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name)) ? property.name.text : undefined
    const written = new Set(argument.properties.map(nameOf))
    const missing = PROMPT_DEFAULTS[path]!.filter((item) => !written.has(item.slice(0, item.indexOf(':'))))
    if (missing.length === 0) return
    if (argument.properties.some((property) => ts.isSpreadAssignment(property) || (property.name !== undefined && ts.isComputedPropertyName(property.name)))) {
      note(call, todo(entry))
      return
    }
    appendProperties(argument, missing)
  }

  // 类型上下文里没有调用与属性访问的节点（`typeof a.b` 是 QualifiedName），不会被加上 await
  const visit = (node: ts.Node): void => {
    if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)) renameType(node.typeName)
    if (ts.isExpressionWithTypeArguments(node) && ts.isIdentifier(node.expression)) renameType(node.expression)
    if (ts.isArrayLiteralExpression(node) || ts.isObjectLiteralExpression(node)) rewriteInject(node)
    if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) {
      const path = escapes(node)
      if (path !== undefined) note(node, `${TODO} \`${path}\` 在这里被当作值使用，用它调用的返回 Promise 的方法此处未加 await，要手工加（见对照表）`)
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression
      // `const { schemas } = ctx.tools; schemas()`：解构出来的方法
      const destructured = ts.isIdentifier(callee) && importOf(callee) === undefined ? aliasPath(callee) : undefined
      const entry = ts.isIdentifier(callee) ? importOf(callee)?.entry ?? (destructured === undefined ? undefined : portingOf(destructured))
        : ts.isPropertyAccessExpression(callee) ? awaitedMember(callee, 'call') : undefined
      // 先于子节点改写：最后一项里加的 `await` 括号要落在补上的项之前
      const promptPath = ts.isPropertyAccessExpression(callee) ? servicePath(callee) : destructured
      if (promptPath !== undefined && PROMPT_DEFAULTS[promptPath] !== undefined) fillPromptDefaults(node, promptPath)
      if (ts.isPropertyAccessExpression(callee) && rewriteEventRead(node, callee)) {
        // 已改写成 `readEvents`
      } else if (entry?.brand === true) unwrapBrand(node)
      else if (entry?.awaited === 'call') awaitUsage(node, entry)
    } else if (ts.isPropertyAccessExpression(node)) {
      const callee = ts.isCallExpression(node.parent) && node.parent.expression === node
      const entry = callee || isWriteTarget(node) ? undefined : awaitedMember(node, 'read')
      if (entry !== undefined) awaitUsage(node, entry)
      else if (!callee && !isWriteTarget(node)) rewriteSeq(node)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)

  // 改成 async 的函数：语句形式的调用（`check()`）与 `if (check())` 类型检查不报，出错时只有一条未处理的拒绝，检查静默失效
  const remind = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && !IGNORES_PROMISE.some((test) => test(node.parent))) {
      const callee = node.expression
      const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) && callee.expression.kind === ts.SyntaxKind.ThisKeyword ? callee.name.text : undefined
      if (name !== undefined && madeAsyncNames.has(name)) note(node, `${TODO} \`${name}\` 改成了 async，调用处要加 \`await\``)
    }
    ts.forEachChild(node, remind)
  }
  if (madeAsyncNames.size > 0) remind(source)

  // 同一位置的修改按先后应用，后面的排在前面：TODO 放最后，才落在 `async` 之类的插入的上一行
  for (const [lineStart, lines] of notes) {
    const existing = todosAbove(text.slice(0, lineStart).split('\n').slice(0, -1))
    const indent = /^[ \t]*/.exec(text.slice(lineStart))![0]
    const added = [...lines].filter((line) => !existing.has(line)).map((line) => `${indent}${line}\n`).join('')
    if (added !== '') edits.push({ start: lineStart, end: lineStart, text: added })
  }
  return apply(text, edits)
}

/** 源码里要插 TODO 的用法：形状有变、不再提供、宿主尚未提供的服务、成员、扩展点与 0.12 函数的调用。 */
function usageEntries(line: string, imported: ReadonlyMap<string, PortingEntry>): PortingEntry[] {
  const found: PortingEntry[] = []
  const add = (entry: PortingEntry | undefined): void => {
    // 标了 awaited 的与提示词段的注册由 rewriteUsages 处理：改好了就不用提醒，改不了的它自己插 TODO
    if (entry !== undefined && entry.status !== 'same' && entry.todo !== false && entry.awaited === undefined && PROMPT_DEFAULTS[entry.legacy] === undefined && !found.includes(entry)) found.push(entry)
  }
  // `ctx.x` 与 `this.ctx.x`；`agent.ctx.x` 是 SDK 的按 agent 注册，不算
  for (const match of line.matchAll(/(?:\bthis\.|(?<![.\w$]))ctx\.(\w+)(?:\??\.(\w+))?/g)) {
    add(match[2] === undefined ? undefined : portingOf(`ctx.${match[1]!}.${match[2]}`) ?? portingOf(`ctx.${match[1]!}`))
    if (match[2] === undefined) add(portingOf(`ctx.${match[1]!}`))
  }
  for (const match of line.matchAll(/ctx\.get\('(\w+)'\)/g)) add(portingOf(`ctx.${match[1]!}`))
  for (const match of line.matchAll(/\.(?:on|waterfall|emit)\(\s*'([\w-]+(?:\/[\w-]+)+)'/g)) add(portingOf(match[1]!))
  // 只收 `plugin:*`：别的类型写不进去，运行时才报错。标了 awaited 的行平时不提醒，这里要提醒
  if (/\.append\(\s*'(?!plugin:)[\w-]+\//.test(line)) {
    const entry = portingOf('@deepseek-ai/dsh-session#Session.append')
    if (entry !== undefined && !found.includes(entry)) found.push(entry)
  }
  // 会话的成员：`agent.session.seq` 这样读的，要跨进程的都变了形状
  for (const match of line.matchAll(/\.session\??\.(\w+)/g)) add(portingOf(`@deepseek-ai/dsh-session#Session.${match[1]!}`))
  // 不再是会话事件：比较事件类型的地方不会报错，只是永远不成立
  if (line.includes("'assistant/chunk'")) add(portingOf('assistant/chunk'))
  // 没有斜杠的扩展点只有 `exit`：只认 `ctx` 上的，子进程的 `child.on('exit')` 不算
  if (/\bctx\.on\('exit'/.test(line)) add(portingOf('exit'))
  for (const [name, entry] of imported) if (new RegExp(`\\b${name}\\(|\\b(?:extends|implements)\\s+${name}\\b`).test(line)) add(entry)
  return found
}

function annotateUsages(text: string, imported: ReadonlyMap<string, PortingEntry>): { text: string; todos: number } {
  const lines = text.split('\n')
  const out: string[] = []
  let todos = 0
  for (const [index, line] of lines.entries()) {
    if (line.trimStart().startsWith('import ') || line.trimStart().startsWith('//') || line.trimStart().startsWith('*')) {
      out.push(line)
      continue
    }
    const indent = /^\s*/.exec(line)![0]
    // 已经插过（再跑一遍）时不重复
    const existing = todosAbove(out)
    // 换行写的 `ctx.waterfall(\n  'fs/write-intent',`：扩展点名在下一行
    const probe = /\.(?:on|waterfall|emit|append)\(\s*$/.test(line) ? `${line.trimEnd()}${(lines[index + 1] ?? '').trim()}` : line
    for (const entry of usageEntries(probe, imported)) {
      if (existing.has(todo(entry))) continue
      out.push(`${indent}${todo(entry)}`)
      todos++
    }
    out.push(line)
  }
  return { text: out.join('\n'), todos }
}

/**
 * 改写插件后端的一个源文件。
 * @returns 改写后的源码与新插的 TODO 数。
 */
export function migrateHostSource(text: string, fileName = 'index.ts'): { text: string; todos: number } {
  // 记下用到的 0.12 函数（形状有变或不再提供的，调用处要插 TODO），再改写 import
  const imported = new Map<string, PortingEntry>()
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true)
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue
    const bindings = statement.importClause?.namedBindings
    if (!statement.moduleSpecifier.text.startsWith('@deepseek-ai/') || bindings === undefined || !ts.isNamedImports(bindings)) continue
    for (const element of bindings.elements) {
      if (element.isTypeOnly || statement.importClause?.isTypeOnly === true) continue
      const entry = exportRow(statement.moduleSpecifier.text, (element.propertyName ?? element.name).text)
      if (entry !== undefined && entry.status !== 'same') imported.set(element.name.text, entry)
    }
  }
  const before = (text.match(new RegExp(TODO.replace(/[()]/g, '\\$&'), 'g')) ?? []).length
  const annotated = annotateUsages(rewriteImports(rewriteUsages(text), fileName), imported)
  const after = (annotated.text.match(new RegExp(TODO.replace(/[()]/g, '\\$&'), 'g')) ?? []).length
  return { text: annotated.text, todos: after - before }
}

/**
 * 插件前端引用的 0.12 类型换成 SDK 2.0 的（契约文档「cordis」一节的对照）：`Context` 取上游 `cordis` 的，`ctx.remote` 与
 * 结果类型取 `@ftai/plugin-sdk/remote` 的；插件前端对 0.12 错误码表的扩充去掉，界面一侧的表沿用插件后端在
 * `@ftai/plugin-sdk/host` 登记的那一份。
 */
function rewriteClientImports(text: string): string {
  return text
    .replace(/(['"])@deepseek-ai\/cordis\1/g, '$1cordis$1')
    .replace(/(['"])@deepseek-ai\/dsh-(?:api-gateway\/client|typert-protocol)\1/g, '$1@ftai/plugin-sdk/remote$1')
    .replaceAll('TypertRemoteNamespaceMap', 'RemoteNamespaceMap')
    .replace(/^(?:\/\/[^\n]*\n)*declare module '@ftai\/plugin-sdk\/remote' \{\n\s*interface RemoteErrorDetailsMap[^\n]*\n\}\n\n?/gm, '')
}

/** 改写插件前端的一个源文件：0.12 的类型引用换成 SDK 2.0 的；删掉 `$mount` 这一行与只为它引入的 `./remote`。 */
export function migrateClientSource(source: string): { text: string; removed: boolean } {
  const text = rewriteClientImports(source)
  const mount = /^[ \t]*ctx\.effect\(\(\) => ctx\.remote\.\$mount\((\w+)\)[^\n]*\n/m.exec(text)
  if (mount === null) return { text, removed: false }
  let result = text.slice(0, mount.index) + text.slice(mount.index + mount[0].length)
  const name = mount[1]!
  // 只算作标识符的用法：注释里、`ctx.remote`、`'remote.x'`、`./remote.ts` 里的同名字样不算
  const used = new RegExp(`(?<![\\w$.'"/])${name}(?![\\w$'"])`)
  const code = result
    .replace(new RegExp(`^import ${name} from '[^']+'\\n`, 'm'), '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
  if (!used.test(code)) {
    result = result.replace(new RegExp(`^(//[^\\n]*\\n)?import ${name} from '[^']+/remote'\\n`, 'm'), '')
  }
  return { text: result, removed: true }
}

type Manifest = Record<string, unknown> & {
  main?: string
  exports?: Record<string, unknown>
  files?: string[]
  scripts?: Record<string, string>
  dsh?: Record<string, unknown>
  ftai?: Record<string, unknown>
  dependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  devDependencies?: Record<string, string>
}

/** `exports` 里一项的文件路径（字符串，或条件导出的 `default`），写成 `./` 开头。 */
function exportPath(target: unknown): string | undefined {
  const path = typeof target === 'string' ? target : (target as { default?: unknown } | undefined)?.default
  return typeof path === 'string' ? `./${path.replace(/^\.\//, '')}` : undefined
}

/**
 * 0.12 清单里的插件前端是不是写给 FtAi 的：FtAi 0.13 的插件在 `external` 里列着应用的行（`@ftai/client-vue` 等）；
 * 只列 `@deepseek-ai/*` 或什么都不列的，是写给 0.12 自己的界面的，FtAi 加载不了。
 */
function clientForFtai(manifest: Manifest): boolean {
  const external = (manifest.dsh?.client as { external?: unknown } | undefined)?.external
  return Array.isArray(external) && external.some((item) => typeof item === 'string' && item.startsWith('@ftai/'))
}

/**
 * 认得出的用到要声明的能力的写法（docs/rust-host/plugin-capabilities.md）：迁过来的插件契约写当前 SDK 的版本，2.3.0 起要在
 * `ftai.capabilities` 里声明。按源码列一份草稿，作者核对；动态取属性、依赖包里的代码认不出，要手补，调用时宿主会报
 * `plugin/capability-not-declared`。宁可多列：多列的只是在详情页多显示一项，危险的照样要用户授权。
 */
const CAPABILITY_PATTERNS: readonly (readonly [string, RegExp])[] = [
  ['tools.intercept', /['"`]tools\/pre-execute['"`]|\.tools\.guard\s*\(/],
  ['approval.observe', /['"`]approval\/request['"`]/],
  ['prompt.rewrite', /['"`]system-prompt\/assemble['"`]/],
  ['llm.rewrite', /['"`]llm\/stream['"`]/],
  ['permissions.set', /\.permissionPresets\.set\s*\(|\.approval\.setPolicy\s*\(/],
  ['credentials.shared', /\.credentials\.(?:resolve|describe)\s*\(/],
  ['web.routes', /\.webServer\.(?:register|registerUpgrade|registerFallback|tapIndex)\s*\(|\.connection\.fetch\.register\s*\(/],
  ['presets.register', /\.agentPresets\.register\s*\(|['"`]@deepseek-ai\/dsh-agent-preset['"`]/],
  ['sessions.history', /\.(?:sessionPersistence|sessionQuery|sessionProjectionCache)\b|['"`](?:sessionPersistence|sessionQuery|sessionProjectionCache)['"`]/],
  ['permissions.full-access', /['"`]danger-full-access['"`]/],
  ['approval.answer', /['"`]allowed-once['"`]|kind\s*:\s*['"`]allow['"`]/],
]

/** 按源码列出用到的能力，顺序同 {@link CAPABILITY_PATTERNS}。 */
export function detectCapabilities(texts: readonly string[]): string[] {
  return CAPABILITY_PATTERNS.filter(([, pattern]) => texts.some((text) => pattern.test(text))).map(([name]) => name)
}

/** 改写 package.json；`sdkVersion` 是当前 SDK 的版本，`cordisVersion` 是 SDK 要求的 cordis。 */
export function migrateManifest(manifest: Manifest, sdkVersion: string, cordisVersion: string): Manifest {
  const next: Manifest = structuredClone(manifest)
  const entry = exportPath(next.exports?.['.']) ?? (next.main === undefined ? './lib/index.js' : `./${next.main.replace(/^\.\//, '')}`)
  // 插件前端：入口沿用 0.12 的 `./client` 导出，没有时是 SDK 预设的产物；`external` 照抄（去掉 `/client` 后缀），0.12 的
  // `platform` 与 `inject` 不再要，只为 `$mount` 列的 0.12 包（`api-remotes`）也去掉。写给 0.12 自己界面的不写 `ftai.client`：
  // 那份代码 FtAi 加载不了，插件后端照常能装能跑，界面一半重写之后作者再加
  const client = clientForFtai(next) ? next.dsh?.client as { external: unknown[] } : undefined
  const external = client === undefined
    ? []
    : client.external
      .filter((item): item is string => typeof item === 'string' && !item.startsWith('@deepseek-ai/'))
      .map((item) => item.replace(/\/client$/, ''))
  const clientEntry = exportPath(next.exports?.['./client']) ?? './lib/client.js'
  if (next.dsh !== undefined) {
    delete next.dsh.bundle
    delete next.dsh.client
    if (Object.keys(next.dsh).length === 0) delete next.dsh
  }
  next.ftai = {
    ...next.ftai,
    contract: `^${sdkVersion}`,
    host: entry,
    ...(client === undefined ? {} : { client: { entry: clientEntry, external } }),
  }
  if (next.exports !== undefined) {
    delete next.exports['./typert']
    delete next.exports['./client']
    delete next.exports['./cordis.patch.yml']
    if ('./remote' in next.exports) next.exports['./remote'] = { types: './lib/remote.d.ts', default: './lib/remote.js' }
  }
  if (next.files !== undefined) {
    next.files = next.files.filter((file) => !file.startsWith('lib/typert.') && file !== 'cordis.patch.yml')
    // SDK 的构建产物（remote、插件前端）都在 lib；入口在别的目录时只有这个包自己的产物，`files` 已经列着
    if (entry.startsWith('./lib/') && !next.files.includes('lib')) next.files.unshift('lib')
  }
  if (next.scripts !== undefined) {
    for (const [name, script] of Object.entries(next.scripts)) next.scripts[name] = script.replaceAll('ftai-plugin-typert', 'ftai-plugin-remote')
  }
  // 0.12 的包不发到插件目录：`dependencies` 里留着，装的时候就失败；源码里用到的地方有 TODO
  for (const field of ['dependencies', 'peerDependencies'] as const) {
    const declared = next[field]
    if (declared === undefined) continue
    for (const name of Object.keys(declared)) if (name.startsWith('@deepseek-ai/') && !keptModule(name)) delete declared[name]
    if (Object.keys(declared).length === 0) delete next[field]
  }
  // 插件前端用的 0.12 类型包换成上游 cordis 与 SDK（rewriteClientImports），一并去掉
  // 插件进程自带的包（`@deepseek-ai/schemastery`）源码里照旧 import，类型要靠它解析：留在开发依赖里
  const dev = Object.fromEntries(Object.entries(next.devDependencies ?? {}).filter(([name]) => !name.startsWith('@deepseek-ai/') || keptModule(name)))
  dev.cordis ??= cordisVersion
  // 迁移后源码从 `@ftai/plugin-sdk/host` 引类型，清单里没有时补上
  if (dev['@ftai/plugin-sdk'] === undefined) {
    if (next.dependencies?.['@ftai/plugin-sdk'] === undefined && next.peerDependencies?.['@ftai/plugin-sdk'] === undefined) dev['@ftai/plugin-sdk'] = `^${sdkVersion}`
  } else if (!dev['@ftai/plugin-sdk'].startsWith('workspace:')) dev['@ftai/plugin-sdk'] = `^${sdkVersion}`
  next.devDependencies = Object.fromEntries(Object.entries(dev).sort(([a], [b]) => a.localeCompare(b)))
  return next
}

// 从 `src/` 往下找 TS 源码。构建产物在包根的 `lib/`，不在这棵树里，所以这里不按目录名排除 `lib`：
// `src/lib/` 是常见的源码目录，排除它会让整批源码漏改，还误报「src/ 下没有 TS 源码」。
function sourceFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry)
    if (statSync(path).isDirectory()) return entry === 'node_modules' ? [] : sourceFiles(path)
    return entry.endsWith('.ts') && !entry.endsWith('.d.ts') ? [path] : []
  })
}

export interface MigrationReport {
  /** 改过的文件（相对包目录）。 */
  readonly changed: string[]
  /** 删掉的文件（相对包目录）。 */
  readonly removed: string[]
  /** 新插的 TODO 数：要照对照表手改的地方。 */
  readonly todos: number
  /** 按源码认出的、写进 `ftai.capabilities` 的能力（{@link detectCapabilities}），作者核对。 */
  readonly capabilities: string[]
  /** 宿主迁移不翻译 Vue 组件；保留原 external 使兼容门禁继续拒绝，作者按指南手工迁移。 */
  readonly clientPortingRequired: boolean
  /** 插件前端是写给 0.12 自己界面的（`dsh.client` 不列应用的行）：没有写 `ftai.client`，界面一半要照 React 移植说明重写。 */
  readonly clientRewriteRequired: boolean
  /** 删掉的 `cordis.patch.yml` 里有内容（插入插件、改配置、`disabled` 等）：FtAi 不读这个文件，要手工改写（插入的写进 `ftai.plugins`）。 */
  readonly patchPortingRequired: boolean
  /**
   * `src/` 下没有 TS 源码（手写 JS 的插件）时不改代码，只改清单：这里是插件后端入口所在目录下的 JS 文件与各自引用 0.12 包
   * （`@deepseek-ai/*`，不算 import 不用改的）的次数，作者照对照表手改。有 TS 源码时不给。
   */
  readonly jsSources?: readonly { readonly file: string; readonly references: number }[]
}

/** import 不用改的 0.12 包：插件进程自带一份，对照表里 SDK 一侧就是它自己（如 `@deepseek-ai/schemastery`）。 */
function keptModule(module: string): boolean {
  return PORTING_TABLE.some((entry) => packageOf(entry.legacy.split('#')[0]!) === module && entry.sdk?.startsWith(`${module}#`) === true)
}

/** 手写 JS 的插件后端：入口目录下的 JS 文件（不进依赖、测试与脚本目录）。 */
function jsFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry)
    if (statSync(path).isDirectory()) return ['node_modules', '.git', 'test', 'tests', 'scripts'].includes(entry) ? [] : jsFiles(path)
    return /\.(?:m|c)?js$/.test(entry) ? [path] : []
  })
}

/**
 * 迁移一个插件包：插件后端在 `src/`、插件前端在 `src/client/`（SDK 模板的布局）。
 * @param packageDir - 插件包目录。
 * @param sdkVersion - 当前 SDK 的版本。
 * @param cordisVersion - SDK 要求的 cordis 版本。
 */
export function migratePlugin(packageDir: string, sdkVersion: string, cordisVersion: string): MigrationReport {
  const dir = resolve(packageDir)
  const changed: string[] = []
  const removed: string[] = []
  let todos = 0
  const write = (path: string, before: string, after: string): void => {
    if (after === before) return
    writeFileSync(path, after)
    changed.push(relative(dir, path))
  }
  const sources = sourceFiles(join(dir, 'src'))
  const hostTexts: string[] = []
  for (const file of sources) {
    const before = readFileSync(file, 'utf8')
    if (relative(join(dir, 'src'), file).split(/[\\/]/)[0] === 'client') {
      write(file, before, migrateClientSource(before).text)
    } else {
      const result = migrateHostSource(before, file)
      todos += result.todos
      hostTexts.push(result.text)
      write(file, before, result.text)
    }
  }
  const manifestPath = join(dir, 'package.json')
  const manifest = readFileSync(manifestPath, 'utf8')
  const legacyManifest = JSON.parse(manifest) as Manifest
  const migrated = migrateManifest(legacyManifest, sdkVersion, cordisVersion)
  // 手写 JS 的插件按后端入口所在目录的 JS 文件认；已经声明过的不动
  const capabilityTexts = sources.length > 0
    ? hostTexts
    : jsFiles(join(dir, dirname(String(migrated.ftai?.host)))).map((file) => readFileSync(file, 'utf8'))
  const capabilities = detectCapabilities(capabilityTexts)
  if (migrated.ftai !== undefined && !Array.isArray((migrated.ftai as { capabilities?: unknown }).capabilities)) {
    (migrated.ftai as { capabilities?: string[] }).capabilities = capabilities
  }
  write(manifestPath, manifest, `${JSON.stringify(migrated, null, 2)}\n`)
  // 改写靠 TS 的类型信息（加 `await` 要认出 agent、会话句柄），用在手写的 JS 上不可靠：只报出还引用 0.12 包的文件
  const jsSources = sources.length > 0 ? undefined : jsFiles(join(dir, dirname(String(migrated.ftai?.host)))).map((file) => ({
    file: relative(dir, file),
    references: [...readFileSync(file, 'utf8').matchAll(/(['"])(@deepseek-ai\/[^'"]+)\1/g)].filter((match) => !keptModule(packageOf(match[2]!))).length,
  })).filter((item) => item.references > 0)
  const clientRewriteRequired = legacyManifest.dsh?.client !== undefined && !clientForFtai(legacyManifest)
  const patch = join(dir, 'cordis.patch.yml')
  let patchPortingRequired = false
  if (existsSync(patch)) {
    // 不为空（去掉空行与注释之后还有内容）就报：覆盖别的插件的行（`disabled` 等）同样不会生效
    patchPortingRequired = readFileSync(patch, 'utf8').split('\n').some((line) => line.trim() !== '' && !line.trim().startsWith('#'))
    rmSync(patch)
    removed.push('cordis.patch.yml')
  }
  const clientDir = join(dir, 'src/client')
  const hasVue = (path: string): boolean => existsSync(path) && readdirSync(path).some(entry => {
    const file = join(path, entry)
    return statSync(file).isDirectory() ? hasVue(file) : entry.endsWith('.vue') || (entry.endsWith('.ts') && /from ["']vue["']/.test(readFileSync(file, 'utf8')))
  })
  // 写给 0.12 自己界面的已经报了要重写、也没写 `ftai.client`，不再报「Vue 要手工迁移」
  const clientPortingRequired = !clientRewriteRequired && hasVue(clientDir)
  return { changed, removed, todos, capabilities, clientPortingRequired, clientRewriteRequired, patchPortingRequired, ...(jsSources === undefined ? {} : { jsSources }) }
}

/** 对照表的行数（命令行输出用）。 */
export const PORTING_ROWS = PORTING_TABLE.length
