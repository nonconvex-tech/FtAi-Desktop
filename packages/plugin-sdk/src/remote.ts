/**
 * 为 SDK 2.0 的插件后端生成 remote 产物 `lib/remote.*`，在插件的构建脚本里、`tsc` 之后运行。
 *
 * 从源码的语法树找出继承 `TypertRemoteService`（从 `@ftai/plugin-sdk/host` 引入）的服务类，记下它的命名空间（构造函数里
 * `super(ctx, '<服务名>')` 的服务名，或选项里的 `namespace`）与标了 `@Remote` 的方法。方法的参数与返回类型不抄写，产物的
 * 类型声明直接引用插件后端导出的服务类，按方法的类型映射出插件前端的调用签名，所以服务类必须从包的入口导出。
 *
 * 参数另用类型检查器投成 JSON Schema，写进运行时的描述：插件进程挂载命名空间时交给宿主，宿主调用前据此核对界面给的参数
 * （同 0.12 网关按参数类型校验）。只投 JSON 能表达、宿主的校验认得的部分（type、oneOf、properties、required、items、enum、
 * const），表达不了的（递归的类型、函数、泛型参数等）放宽成不限，宁可少拦也不误拦。
 *
 * 类型声明扩充 `@ftai/plugin-sdk/remote` 的命名空间表，插件前端经 `ctx.remote.<命名空间>` 调用；命名空间由应用按 Rust 宿主上
 * 挂着的提供，插件前端不用自己挂载。
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import ts from 'typescript'

/** 插件后端引入 `TypertRemoteService` 与 `Remote` 的模块。 */
const SDK_MODULES = new Set(['@ftai/plugin-sdk/host', '@ftai/plugin-host-api'])

/** 参数类型投成的 JSON Schema（宿主校验认得的子集）；空对象表示不限。 */
export type ParamSchema = { readonly [key: string]: unknown }

export interface RemoteParamInfo {
  readonly name: string
  /** 可选参数：界面不给或给 null 都算没给。 */
  readonly optional: boolean
  readonly schema: ParamSchema
}

export interface RemoteMethodInfo {
  /** 服务类上的方法名。 */
  readonly member: string
  /** 插件前端调用的名字（`@Remote('名字')` 时不同）。 */
  readonly name: string
  readonly stream: boolean
  /** 按位置的参数，不含宿主代传的最后一个 `signal`；有剩余参数（`...args`）时为 undefined，宿主不核对。 */
  readonly params?: readonly RemoteParamInfo[]
}

export interface RemoteServiceInfo {
  /** 服务类名，须从包的入口导出。 */
  readonly className: string
  readonly namespace: string
  readonly methods: readonly RemoteMethodInfo[]
}

/** 目录下插件后端的源码（不含界面一半 `src/client/` 与声明文件）。 */
function sourceFiles(dir: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry)
    if (statSync(path).isDirectory()) {
      if (entry !== 'client' && entry !== 'node_modules') files.push(...sourceFiles(path))
    } else if (entry.endsWith('.ts') && !entry.endsWith('.d.ts')) {
      files.push(path)
    }
  }
  return files
}

/** 文件里从 SDK 引入的名字 → 原名（`import { Remote as R }` 时记 R → Remote）。 */
function sdkImports(source: ts.SourceFile): Map<string, string> {
  const names = new Map<string, string>()
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue
    if (!SDK_MODULES.has(statement.moduleSpecifier.text)) continue
    const bindings = statement.importClause?.namedBindings
    if (bindings === undefined || !ts.isNamedImports(bindings)) continue
    for (const element of bindings.elements) names.set(element.name.text, (element.propertyName ?? element.name).text)
  }
  return names
}

function fail(source: ts.SourceFile, node: ts.Node, message: string): never {
  const { line } = source.getLineAndCharacterOfPosition(node.getStart(source))
  throw new Error(`${source.fileName}:${String(line + 1)}: ${message}`)
}

/** 构造函数里 `super(ctx, '服务名', { namespace })` 给出的命名空间。 */
function namespaceOf(source: ts.SourceFile, node: ts.ClassDeclaration): string {
  const constructor = node.members.find(ts.isConstructorDeclaration)
  const call = constructor?.body?.statements
    .map((statement) => ts.isExpressionStatement(statement) ? statement.expression : undefined)
    .find((expression): expression is ts.CallExpression => expression !== undefined && ts.isCallExpression(expression) && expression.expression.kind === ts.SyntaxKind.SuperKeyword)
  if (call === undefined) fail(source, node, 'TypertRemoteService 的子类要有构造函数，并直接调用 super(ctx, \'<服务名>\')')
  const [, key, options] = call.arguments
  if (key === undefined || !ts.isStringLiteralLike(key)) fail(source, call, 'super() 的服务名要写成字符串字面量')
  if (options === undefined) return key.text
  if (!ts.isObjectLiteralExpression(options)) fail(source, options, 'super() 的选项要写成对象字面量')
  for (const property of options.properties) {
    if (ts.isPropertyAssignment(property) && ts.isIdentifier(property.name) && property.name.text === 'namespace') {
      if (!ts.isStringLiteralLike(property.initializer)) fail(source, property, 'namespace 要写成字符串字面量')
      return property.initializer.text
    }
  }
  return key.text
}

/** 方法上的 `@Remote`、`@Remote('名字')` 或 `@Remote({ name, mode: 'stream' })`（两个键都可省）；没有时为 undefined。 */
function remoteMark(source: ts.SourceFile, method: ts.MethodDeclaration, remote: Set<string>): { name?: string; stream: boolean } | undefined {
  for (const decorator of ts.getDecorators(method) ?? []) {
    const expression = decorator.expression
    if (ts.isIdentifier(expression) && remote.has(expression.text)) return { stream: false }
    if (!ts.isCallExpression(expression) || !ts.isIdentifier(expression.expression) || !remote.has(expression.expression.text)) continue
    const [option] = expression.arguments
    if (option !== undefined && ts.isStringLiteralLike(option)) return { name: option.text, stream: false }
    if (option !== undefined && ts.isObjectLiteralExpression(option)) {
      const mark = optionMark(option)
      if (mark !== undefined) return mark
    }
    fail(source, decorator, '@Remote 的参数只能是调用名字符串，或 { name?: \'调用名\', mode?: \'stream\' }（不支持 resources），值要写成字面量')
  }
  return undefined
}

/** `@Remote({ ... })` 的选项：只认字面量的 `name` 与 `mode: 'stream'`，有别的键时为 undefined（同运行时的 `Remote`）。 */
function optionMark(option: ts.ObjectLiteralExpression): { name?: string; stream: boolean } | undefined {
  let name: string | undefined
  let stream = false
  for (const property of option.properties) {
    if (!ts.isPropertyAssignment(property) || !ts.isIdentifier(property.name) || !ts.isStringLiteralLike(property.initializer)) return undefined
    if (property.name.text === 'name') name = property.initializer.text
    else if (property.name.text === 'mode' && property.initializer.text === 'stream') stream = true
    else return undefined
  }
  return name === undefined ? { stream } : { name, stream }
}

/** 插件后端的程序：按包的 tsconfig.json 编译选项（没有时用 SDK 插件后端的默认），总是开着严格空值检查，`null` 才分得出来。 */
function hostProgram(srcDir: string, files: readonly string[]): ts.Program {
  const configPath = join(dirname(srcDir), 'tsconfig.json')
  let options: ts.CompilerOptions = { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext }
  if (existsSync(configPath)) {
    const parsed = ts.getParsedCommandLineOfConfigFile(configPath, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} })
    if (parsed !== undefined) options = parsed.options
  }
  return ts.createProgram([...files], { ...options, strictNullChecks: true, noEmit: true })
}

/** 去掉联合里的 `undefined`（JSON 带不了它：可选参数与可选属性另记）。 */
function definedParts(type: ts.Type): ts.Type[] {
  const parts = type.isUnion() ? type.types : [type]
  return parts.filter((part) => (part.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Void)) === 0)
}

function acceptsUndefined(type: ts.Type): boolean {
  return (type.isUnion() ? type.types : [type]).some((part) => (part.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Void)) !== 0)
}

/** JSON 里的类别；表达不了的为 undefined。 */
type JsonKind = 'string' | 'number' | 'boolean' | 'null' | 'array' | 'object'

function kindOf(checker: ts.TypeChecker, type: ts.Type): JsonKind | undefined {
  if (type.flags & ts.TypeFlags.StringLike) return 'string'
  if (type.flags & ts.TypeFlags.NumberLike) return 'number'
  if (type.flags & ts.TypeFlags.BooleanLike) return 'boolean'
  if (type.flags & ts.TypeFlags.Null) return 'null'
  if (checker.isArrayType(type) || checker.isTupleType(type)) return 'array'
  if (type.flags & ts.TypeFlags.Object || type.isIntersection()) return 'object'
  return undefined
}

/**
 * 联合类型：按 JSON 类别分组，各组互不重叠，所以 `oneOf` 恰好匹配一组。同一组里全是字面量时合成 `enum`，否则只核对类别
 * （如两种对象的联合只要求是对象），不会因为两支都能匹配而误拦。
 */
function unionSchema(checker: ts.TypeChecker, parts: readonly ts.Type[], seen: Set<ts.Type>): ParamSchema {
  const groups = new Map<JsonKind, ts.Type[]>()
  for (const part of parts) {
    const kind = kindOf(checker, part)
    if (kind === undefined) return {}
    groups.set(kind, [...groups.get(kind) ?? [], part])
  }
  const branches = [...groups].map(([kind, members]): ParamSchema => {
    if (members.length === 1) return schemaOf(checker, members[0]!, seen)
    const literals = members.map((member) => literalOf(member))
    if (kind === 'boolean' || literals.some((literal) => literal === undefined)) return { type: kind }
    return { type: kind, enum: literals }
  })
  return branches.length === 1 ? branches[0]! : { oneOf: branches }
}

function literalOf(type: ts.Type): string | number | boolean | undefined {
  if (type.isStringLiteral() || type.isNumberLiteral()) return type.value
  if (type.flags & ts.TypeFlags.BooleanLiteral) return (type as unknown as { intrinsicName: string }).intrinsicName === 'true'
  return undefined
}

/** 一个类型投成的 JSON Schema。`seen` 是当前路径上的类型，再次遇到（递归的类型）时放宽成不限。 */
function schemaOf(checker: ts.TypeChecker, type: ts.Type, seen: Set<ts.Type>): ParamSchema {
  if (seen.has(type)) return {}
  const parts = definedParts(type)
  if (parts.length !== 1) {
    if (parts.length === 0) return {}
    seen.add(type)
    try {
      return unionSchema(checker, parts, seen)
    } finally {
      seen.delete(type)
    }
  }
  const only = parts[0]!
  if (only !== type) return schemaOf(checker, only, seen)
  const literal = literalOf(type)
  const kind = kindOf(checker, type)
  if (kind === undefined) return {}
  if (literal !== undefined) return { type: kind, const: literal }
  if (kind !== 'array' && kind !== 'object') return { type: kind }
  if (checker.isTupleType(type)) return { type: 'array' }
  seen.add(type)
  try {
    if (kind === 'array') return { type: 'array', items: schemaOf(checker, checker.getTypeArguments(type as ts.TypeReference)[0]!, seen) }
    // 函数与带基础类型的交叉（品牌类型）不是 JSON 的对象，不限
    if (type.getCallSignatures().length > 0) return {}
    if (type.isIntersection() && type.types.some((member) => kindOf(checker, member) !== 'object')) return {}
    const properties: Record<string, ParamSchema> = {}
    const required: string[] = []
    for (const property of checker.getPropertiesOfType(type)) {
      const declared = checker.getTypeOfSymbol(property)
      // 方法不是数据，JSON 里没有
      if (definedParts(declared).some((part) => part.getCallSignatures().length > 0)) continue
      properties[property.name] = schemaOf(checker, declared, seen)
      if ((property.flags & ts.SymbolFlags.Optional) === 0 && !acceptsUndefined(declared)) required.push(property.name)
    }
    // 对象类型是开放的（同 0.12 校验时不拒多出来的属性），不写 additionalProperties
    return { type: 'object', properties, ...required.length > 0 ? { required } : {} }
  } finally {
    seen.delete(type)
  }
}

function isAbortSignal(type: ts.Type): boolean {
  const parts = definedParts(type)
  return parts.length === 1 && parts[0]!.getSymbol()?.getName() === 'AbortSignal'
}

/** `@Remote` 方法的参数：去掉最后一个 `signal: AbortSignal`（宿主代传）；有剩余参数时不核对。 */
function paramsOf(checker: ts.TypeChecker, method: ts.MethodDeclaration): RemoteParamInfo[] | undefined {
  const params = [...method.parameters]
  if (params.some((param) => param.dotDotDotToken !== undefined)) return undefined
  const last = params.at(-1)
  if (last !== undefined && isAbortSignal(checker.getTypeAtLocation(last))) params.pop()
  return params.map((param, index) => {
    const type = checker.getTypeAtLocation(param)
    return {
      name: ts.isIdentifier(param.name) ? param.name.text : `arg${String(index)}`,
      optional: param.questionToken !== undefined || param.initializer !== undefined || acceptsUndefined(type),
      schema: schemaOf(checker, type, new Set()),
    }
  })
}

/** 插件后端源码里的 remote 服务。 */
export function findRemoteServices(srcDir: string): RemoteServiceInfo[] {
  const services: RemoteServiceInfo[] = []
  const files = sourceFiles(srcDir)
  const program = hostProgram(srcDir, files)
  const checker = program.getTypeChecker()
  for (const file of files) {
    const source = program.getSourceFile(file) ?? ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true)
    const imported = sdkImports(source)
    const base = new Set([...imported].filter(([, original]) => original === 'TypertRemoteService').map(([local]) => local))
    const remote = new Set([...imported].filter(([, original]) => original === 'Remote').map(([local]) => local))
    if (base.size === 0) continue
    for (const statement of source.statements) {
      if (!ts.isClassDeclaration(statement)) continue
      const heritage = statement.heritageClauses?.find((clause) => clause.token === ts.SyntaxKind.ExtendsKeyword)?.types[0]?.expression
      if (heritage === undefined || !ts.isIdentifier(heritage) || !base.has(heritage.text)) continue
      if (statement.name === undefined) fail(source, statement, 'remote 服务类要有名字，并从包的入口导出')
      const methods: RemoteMethodInfo[] = []
      for (const member of statement.members) {
        if (!ts.isMethodDeclaration(member)) continue
        const mark = remoteMark(source, member, remote)
        if (mark === undefined) continue
        if (!ts.isIdentifier(member.name)) fail(source, member, '@Remote 方法的名字要是普通标识符')
        const params = paramsOf(checker, member)
        methods.push({ member: member.name.text, name: mark.name ?? member.name.text, stream: mark.stream, ...params === undefined ? {} : { params } })
      }
      services.push({ className: statement.name.text, namespace: namespaceOf(source, statement), methods })
    }
  }
  return services
}

/**
 * 插件前端用的类型声明：按服务类的方法类型映射出调用签名（`RemoteResult` 与 `RemoteStream` 取 `@ftai/plugin-sdk/remote` 的）。
 * @param hostModule - 从 `lib/remote.d.ts` 引用插件后端入口（`ftai.host`）的路径，服务类从这里导出。
 */
export function renderDeclarations(hostModule: string, services: readonly RemoteServiceInfo[]): string {
  const lines = [
    '/* 由 @ftai/plugin-sdk 的 ftai-plugin-remote 生成，不要手改。 */',
    "import type { RemoteResult, RemoteStream } from '@ftai/plugin-sdk/remote'",
    `import type { ${services.map((service) => service.className).join(', ')} } from '${hostModule}'`,
    '',
    '/** 去掉最后一个 `signal: AbortSignal` 参数：宿主替插件传它，插件前端可另给自己的取消信号。 */',
    'type Args<F> = F extends (...args: infer A) => unknown ? (A extends [...infer Head, AbortSignal] ? Head : A) : never',
    'type Value<F> = F extends (...args: never[]) => infer R ? Awaited<R> : never',
    'type Item<F> = F extends (...args: never[]) => infer R ? (R extends AsyncIterable<infer I> | Iterable<infer I> ? I : never) : never',
    'type Call<F> = ((...args: Args<F>) => Promise<RemoteResult<Value<F>>>) & ((...args: [...Args<F>, AbortSignal | undefined]) => Promise<RemoteResult<Value<F>>>)',
    'type Stream<F> = ((...args: Args<F>) => RemoteStream<Item<F>>) & ((...args: [...Args<F>, AbortSignal | undefined]) => RemoteStream<Item<F>>)',
    '',
    "declare module '@ftai/plugin-sdk/remote' {",
    '  interface RemoteNamespaceMap {',
  ]
  for (const service of services) {
    const methods = service.methods.map((method) => `${method.name}: ${method.stream ? 'Stream' : 'Call'}<${service.className}['${method.member}']>`)
    lines.push(`    '${service.namespace}': { ${methods.join('; ')} }`)
  }
  lines.push('  }', '}', '', 'declare const REMOTE: { readonly package: string; readonly namespaces: readonly { readonly namespace: string; readonly methods: readonly { readonly name: string; readonly stream: boolean; readonly params?: readonly { readonly name: string; readonly optional: boolean; readonly schema: unknown }[] }[] }[] }', 'export default REMOTE', '')
  return lines.join('\n')
}

/**
 * 运行时的描述：包名与各命名空间的方法（界面插件加载器据此等命名空间挂上）；方法带参数的 schema，插件进程挂载时交给宿主核对参数。
 */
export function renderModule(packageName: string, services: readonly RemoteServiceInfo[]): string {
  const namespaces = services.map((service) => ({ namespace: service.namespace, methods: service.methods.map(({ name, stream, params }) => ({ name, stream, ...params === undefined ? {} : { params } })) }))
  return `/* 由 @ftai/plugin-sdk 的 ftai-plugin-remote 生成，不要手改。 */\nexport default Object.freeze(${JSON.stringify({ package: packageName, namespaces }, null, 2)})\n`
}

/**
 * 生成并写入 `<包目录>/lib/remote.js` 与 `remote.d.ts`。包要在 package.json 里声明 `./remote` 导出与插件后端的入口 `ftai.host`。
 * @param packageDir - 插件包目录（含 package.json 与 src/）。
 * @returns 插件包名。
 */
export function generateRemote(packageDir: string): string {
  const dir = resolve(packageDir)
  const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name?: unknown; exports?: unknown; ftai?: { host?: unknown } }
  if (typeof manifest.name !== 'string') throw new Error(`${dir}/package.json 缺少 name`)
  const host = manifest.ftai?.host
  if (typeof host !== 'string') throw new Error(`${manifest.name} 的 package.json 缺少 ftai.host（插件后端的入口）`)
  if (typeof manifest.exports !== 'object' || manifest.exports === null || !('./remote' in manifest.exports)) {
    throw new Error(`${manifest.name} 没有声明 "./remote" 导出，不需要生成 remote 产物`)
  }
  const services = findRemoteServices(join(dir, 'src'))
  if (services.every((service) => service.methods.length === 0)) {
    throw new Error(`${manifest.name} 的插件后端没有 remote 方法：需要一个继承 TypertRemoteService 的服务，并用 @Remote 标出前端可调用的方法`)
  }
  const namespaces = services.map((service) => service.namespace)
  const duplicate = namespaces.find((namespace, index) => namespaces.indexOf(namespace) !== index)
  if (duplicate !== undefined) throw new Error(`${manifest.name} 有两个 remote 服务用了同一个命名空间 ${duplicate}`)
  const output = join(dir, 'lib')
  if (!existsSync(output)) throw new Error(`${manifest.name} 还没有编译（缺少 lib/）：在 tsc 之后运行`)
  writeFileSync(join(output, 'remote.js'), renderModule(manifest.name, services))
  // 按插件后端的入口引用服务类，不经包的 `.` 导出（它不一定是插件后端）
  const hostModule = relative(output, join(dir, host)).split(sep).join('/')
  writeFileSync(join(output, 'remote.d.ts'), renderDeclarations(hostModule.startsWith('.') ? hostModule : `./${hostModule}`, services))
  return manifest.name
}
