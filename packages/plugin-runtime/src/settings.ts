/**
 * `ctx.settings`（接口在 `@ftai/plugin-host-api`）的实现，只在插件进程里：第三方插件的配置来源是它数据目录里的一份 JSON 文档。
 *
 * - 加载时（{@link PluginSettings.configFor}）宿主给的配置在下、文档在上合并，交给插件；文档不合法时这次加载失败，提示写明文件。
 *   文档不存在时同以前：宿主给的配置，没有时是 `{}`；
 * - `ns` 只能是插件自己。这是用户定的「不允许覆盖其他插件」，所以按调用方（`this.ctx`）判断，不靠插件自报；
 * - 写入按插件排队：排到时才比对版本、校验、落盘，落盘后才算数。版本在内存里，进程重启后从 0 算起（同 0.12）。
 *
 * 文档被人手改过时运行时不监听文件：下次 `describe()` 或下次加载时才发现。
 */
import { readFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Service, resolveConfig, type Context, type Fiber } from 'cordis'
import {
  SettingsConflictError,
  type RedactedSecret, type SettingsDescribeOptions, type SettingsDescriptor, type SettingsPathOp, type SettingsService,
} from '@ftai/plugin-host-api'
import { ownerOf } from './storage.js'
import { writeAtomic } from './storage-json.js'

type ServiceClass = new (ctx: Context) => Service

/** 加载一个插件要的：它的名字、数据目录（假宿主可能不给）、宿主给的配置与声明的 `Config`。 */
export interface SettingsPlan {
  readonly name: string
  readonly dataDir: string | undefined
  readonly base: unknown
  readonly schema: unknown
}

export interface SettingsPort {
  pluginOf(ctx: Context): string | undefined
  /** 这个插件的计划；还没装上时为 undefined。 */
  planOf(plugin: string): SettingsPlan | undefined
  emit(plugin: string, event: string, ...args: unknown[]): void
  /** 重新加载这个插件：撤销再激活，不等它。 */
  reload(plugin: string): void
}

/** 一个插件的文档状态。 */
interface DocumentState {
  /** 最后一次看到的原文，没有文档时为 undefined：比对它才知道文档变过。 */
  raw: string | undefined
  revision: number
  /** 写入排队的尾，每一环都接住了拒绝。 */
  chain: Promise<void>
  /** `configure` 给的策略，随它的 owner 撤销。 */
  policy: { readonly auto?: boolean } | undefined
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  // 键来自文档与调用方，`__proto__` 也只能是普通的键
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true })
}

/** 只让 JSON 数据进文档：`structuredClone` 放过的 Date、Map、循环引用落盘后都变了样。对象里的 `undefined` 跳过（稀疏的补丁不抹掉下层）。 */
function cloneJsonShaped(root: object): Record<string, unknown> {
  const reject = (label: string, path: string): TypeError => new TypeError(`Config ${path} contains ${label}`)
  if (!isPlainObject(root)) throw reject('a non-plain root', '$')
  const visiting = new WeakSet<object>()
  const clone = (value: unknown, path: string): unknown => {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) throw reject('a non-finite number', path)
      return value
    }
    if (Array.isArray(value) || isPlainObject(value)) {
      if (visiting.has(value)) throw reject('a circular reference', path)
      visiting.add(value)
      let cloned: unknown
      if (Array.isArray(value)) {
        cloned = value.map((entry, index) => clone(entry, `${path}[${String(index)}]`))
      } else {
        const out: Record<string, unknown> = {}
        for (const [key, entry] of Object.entries(value)) {
          if (entry !== undefined) setOwn(out, key, clone(entry, `${path}.${key}`))
        }
        cloned = out
      }
      // 退出时摘掉：同一个对象引用两次不算循环
      visiting.delete(value)
      return cloned
    }
    throw reject(value === undefined ? 'undefined' : `a ${typeof value}`, path)
  }
  return clone(root, '$') as Record<string, unknown>
}

/** 普通对象递归合并，其余（含数组）上层整个替换。 */
function mergeLayers(under: unknown, over: unknown): unknown {
  if (!isPlainObject(under) || !isPlainObject(over)) return over
  const merged: Record<string, unknown> = { ...under }
  for (const [key, value] of Object.entries(over)) setOwn(merged, key, Object.hasOwn(merged, key) ? mergeLayers(merged[key], value) : value)
  return merged
}

/** `Config` 的 JSON Schema（只认用到的部分）。 */
interface JsonSchemaNode {
  readonly type?: unknown
  readonly writeOnly?: unknown
  readonly default?: unknown
  readonly properties?: Readonly<Record<string, JsonSchemaNode>>
  readonly additionalProperties?: JsonSchemaNode | boolean
  readonly items?: JsonSchemaNode
  readonly anyOf?: readonly JsonSchemaNode[]
  readonly oneOf?: readonly JsonSchemaNode[]
  readonly allOf?: readonly JsonSchemaNode[]
  readonly $ref?: string
}

/**
 * `Config` 的 JSON Schema：Standard JSON Schema（zod 4.2 起）或旧些的 zod 的 `toJSONSchema()`。给不出时为 undefined：
 * 配置的 schema 是 standard schema，不是每个库都能投影。
 */
function jsonSchemaOf(schema: unknown): JsonSchemaNode | undefined {
  const source = schema as { '~standard'?: { jsonSchema?: { input?: (options: { target: string }) => unknown } }; toJSONSchema?: () => unknown }
  try {
    const projected = source['~standard']?.jsonSchema?.input?.({ target: 'draft-2020-12' }) ?? source.toJSONSchema?.()
    return isPlainObject(projected) ? projected as JsonSchemaNode : undefined
  } catch (error) {
    // 有的类型投影不了（zod 的 transform 等）：当作给不出，密钥走不给值的那条路
    console.error('[plugin-runtime] cannot project a plugin Config to JSON Schema:', error)
    return undefined
  }
}

function resolveRef(root: JsonSchemaNode, ref: string): JsonSchemaNode | undefined {
  if (!ref.startsWith('#')) return undefined
  let node: unknown = root
  for (const segment of ref.split('/').slice(1)) {
    node = isPlainObject(node) ? node[segment.replaceAll('~1', '/').replaceAll('~0', '~')] : undefined
  }
  return isPlainObject(node) ? node as JsonSchemaNode : undefined
}

/**
 * 去掉 `writeOnly` 的字段，记下它们的位置（同 0.12 的 `role('secret')`）。对象声明的字段没有值时也记下，界面知道有这一项；
 * 联合的每个分支都走一遍，哪个分支说是密钥就算密钥。认不出的引用按密钥算：宁可少给。
 */
function redactSecrets(root: JsonSchemaNode, input: unknown, start: JsonSchemaNode = root): { value: unknown; secrets: RedactedSecret[] } {
  const secrets: RedactedSecret[] = []
  const walk = (node: JsonSchemaNode, value: unknown, path: string[]): unknown => {
    if (node.$ref !== undefined) {
      // 递归的 schema：没有值的地方不再往下，免得走不完
      if (value === undefined) return value
      const target = resolveRef(root, node.$ref)
      if (target === undefined) {
        secrets.push({ path, set: true })
        return undefined
      }
      return walk(target, value, path)
    }
    if (node.writeOnly === true) {
      secrets.push({ path, set: value !== undefined })
      return undefined
    }
    let current = value
    for (const branch of [...node.anyOf ?? [], ...node.oneOf ?? [], ...node.allOf ?? []]) current = walk(branch, current, path)
    if (node.items !== undefined && Array.isArray(current)) {
      const items = node.items
      return current.map((entry, index) => walk(items, entry, [...path, String(index)]))
    }
    if (node.properties === undefined && typeof node.additionalProperties !== 'object') return current
    const source = isPlainObject(current) ? current : undefined
    const rebuilt: Record<string, unknown> = {}
    const properties = node.properties ?? {}
    for (const [key, entry] of Object.entries(source ?? {})) {
      if (Object.hasOwn(properties, key)) continue
      const stripped = typeof node.additionalProperties === 'object' ? walk(node.additionalProperties, entry, [...path, key]) : entry
      if (stripped !== undefined) setOwn(rebuilt, key, stripped)
    }
    for (const [key, child] of Object.entries(properties)) {
      const stripped = walk(child, source !== undefined && Object.hasOwn(source, key) ? source[key] : undefined, [...path, key])
      if (stripped !== undefined) setOwn(rebuilt, key, stripped)
    }
    return source === undefined && Object.keys(rebuilt).length === 0 ? current : rebuilt
  }
  const value = walk(start, input, [])
  // 联合的几个分支可能记下同一个位置：有一个说有值就算有值
  const positions = new Map<string, RedactedSecret>()
  for (const secret of secrets) {
    const key = JSON.stringify(secret.path)
    positions.set(key, { path: secret.path, set: secret.set || positions.get(key)?.set === true })
  }
  return { value, secrets: [...positions.values()] }
}

const NAMED_SCHEMAS = new Set(['properties', '$defs', 'definitions'])

/** 要离开插件进程的 schema：默认值里也不能带密钥（同 0.12 的 `plainSchema`）。 */
function redactSchema(root: JsonSchemaNode): JsonSchemaNode {
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk)
    if (!isPlainObject(node)) return node
    const copy: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(node)) {
      // `default` 的值不是 schema，下面单独处理；这几个键下面是名字，名叫 `default` 的字段照常往下走
      if (key === 'default') continue
      setOwn(copy, key, NAMED_SCHEMAS.has(key) && isPlainObject(value)
        ? Object.fromEntries(Object.entries(value).map(([name, child]) => [name, walk(child)]))
        : walk(value))
    }
    if (Object.hasOwn(node, 'default') && node['writeOnly'] !== true) {
      const redacted = redactSecrets(root, node['default'], node as JsonSchemaNode).value
      if (redacted !== undefined) copy['default'] = redacted
    }
    return copy
  }
  return walk(root) as JsonSchemaNode
}

/** 改一处（同 0.12）。路径穿过还没写的数组时以 schema 的默认值为底，不然改不了默认数组里的一项。 */
function applyPathOp(section: Record<string, unknown>, op: SettingsPathOp, schema: JsonSchemaNode | undefined): Record<string, unknown> {
  const edit = (input: unknown, path: readonly string[], node: JsonSchemaNode | undefined): unknown => {
    const [head, ...rest] = path
    if (head === undefined) return op.op === 'set' ? op.value : undefined
    const value: unknown = input === undefined ? node?.default : input
    if (Array.isArray(value)) {
      const index = Number(head)
      if (!/^(0|[1-9][0-9]*)$/.test(head) || index > value.length || (index === value.length && (rest.length > 0 || op.op === 'unset'))) {
        throw new TypeError(`Config array index "${head}" is out of range`)
      }
      const result = [...value as unknown[]]
      if (rest.length === 0 && op.op === 'unset') result.splice(index, 1)
      else result[index] = edit(value[index], rest, node?.items)
      return result
    }
    const result: Record<string, unknown> = isPlainObject(value) ? { ...value } : {}
    const additional = typeof node?.additionalProperties === 'object' ? node.additionalProperties : undefined
    const child = edit(Object.hasOwn(result, head) ? result[head] : undefined, rest, node?.properties?.[head] ?? additional)
    if (child === undefined) Reflect.deleteProperty(result, head)
    else setOwn(result, head, child)
    return result
  }
  const result = edit(section, op.path, schema)
  if (!isPlainObject(result)) throw new TypeError('Config root must be a plain object')
  return result
}

function documentPath(dataDir: string): string {
  return join(dataDir, 'settings.json')
}

function readRaw(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

function parseDocument(path: string, raw: string | undefined): Record<string, unknown> | undefined {
  if (raw === undefined) return undefined
  let document: unknown
  try {
    document = JSON.parse(raw)
  } catch (error) {
    throw new Error(`settings document ${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
  if (!isPlainObject(document)) throw new Error(`settings document ${path} is not a JSON object`)
  return document
}

/** 按 `Config` 校验（同 cordis 激活时的校验），给出带默认值的结果。 */
function validate(schema: unknown, value: unknown): unknown {
  return resolveConfig({ Config: schema } as never, value)
}

/** 文档合上之后校验：不合法时写明是哪个文件，用户要去改它。 */
function validateDocument(schema: unknown, path: string, merged: unknown): unknown {
  try {
    return validate(schema, merged)
  } catch (error) {
    throw new Error(`settings document ${path} does not match the plugin's Config: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
}

export class PluginSettings {
  private readonly states = new Map<string, DocumentState>()
  readonly service: ServiceClass

  constructor(private readonly port: SettingsPort) {
    this.service = this.serviceClass()
  }

  /**
   * 这次加载给插件的配置。没声明 `Config` 的插件没有配置可校验，不读文档（写也会被拒绝）。文档被校验过的也还是合并后的原值：
   * 带默认值的结果由 cordis 激活时再算一次，插件拿到的只有那一份。
   */
  configFor(plan: SettingsPlan): unknown {
    const base = plan.base ?? undefined
    if (plan.schema === undefined) return base
    if (plan.dataDir === undefined) return base ?? {}
    const path = documentPath(plan.dataDir)
    const raw = readRaw(path)
    const state = this.state(plan.name, raw)
    // 接手的这一代拿到的就是最新的：记下原文，不算一次变化
    if (raw !== state.raw) {
      state.raw = raw
      state.revision += 1
    }
    const document = parseDocument(path, raw)
    if (document === undefined) return base ?? {}
    const merged = mergeLayers(base ?? {}, document)
    validateDocument(plan.schema, path, merged)
    return merged
  }

  private state(plugin: string, raw: string | undefined): DocumentState {
    let state = this.states.get(plugin)
    if (state === undefined) {
      state = { raw, revision: 0, chain: Promise.resolve(), policy: undefined }
      this.states.set(plugin, state)
    }
    return state
  }

  private plan(plugin: string, ns: string = plugin): SettingsPlan & { readonly dataDir: string } {
    const plan = this.port.planOf(plugin)
    if (plan?.schema === undefined) throw new Error(`No configurable plugin entry "${ns}"`)
    if (plan.dataDir === undefined) throw new Error(`plugin ${plugin} has no data directory`)
    return plan as SettingsPlan & { readonly dataDir: string }
  }

  /** 改了配置之后：通知这个插件自己；没有说不要时重新加载，它拿到新配置。 */
  private changed(plan: SettingsPlan, state: DocumentState): void {
    this.port.emit(plan.name, 'settings/document-updated', plan.name, state.revision)
    if (state.policy?.auto !== false) this.port.reload(plan.name)
  }

  /** 读文档：原文变过（被人手改了）时算一次变化。 */
  private sync(plan: SettingsPlan & { readonly dataDir: string }): { state: DocumentState; document: Record<string, unknown> | undefined } {
    const path = documentPath(plan.dataDir)
    const raw = readRaw(path)
    const state = this.state(plan.name, raw)
    if (raw !== state.raw) {
      state.raw = raw
      state.revision += 1
      this.changed(plan, state)
    }
    return { state, document: parseDocument(path, raw) }
  }

  private describe(plugin: string, options: SettingsDescribeOptions | undefined): SettingsDescriptor[] {
    const known = this.port.planOf(plugin)
    if (known?.schema === undefined) return []
    const plan = this.plan(plugin)
    const { state, document } = this.sync(plan)
    const schema = jsonSchemaOf(plan.schema)
    const base = plan.base ?? {}
    const value = document === undefined ? validate(plan.schema, base) : validateDocument(plan.schema, documentPath(plan.dataDir), mergeLayers(base, document))
    let resolvedBase: unknown
    try {
      resolvedBase = validate(plan.schema, base)
    } catch {
      // 必填项可能只在文档里：宿主给的这层单独校验不过时给原值
      resolvedBase = base
    }
    const descriptor = {
      ns: plan.name,
      autoGenerate: state.policy?.auto ?? true,
      revision: state.revision,
      applies: 'live' as const,
      ...schema === undefined ? {} : { schema },
    }
    if (options?.redactSecrets !== true) return [{ ...descriptor, value, base: resolvedBase, ...document === undefined ? {} : { user: document } }]
    // 不知道哪些字段是密钥时一个值也不给：视图要离开插件进程，宁可少给
    if (schema === undefined) return [{ ...descriptor, secrets: [] }]
    const redacted = redactSecrets(schema, value)
    return [{
      ...descriptor,
      schema: redactSchema(schema),
      value: redacted.value,
      base: redactSecrets(schema, resolvedBase).value,
      ...document === undefined ? {} : { user: redactSecrets(schema, document).value },
      secrets: redacted.secrets,
    }]
  }

  private write(plugin: string, ns: string, change: (current: Record<string, unknown>, schema: JsonSchemaNode | undefined) => Record<string, unknown>, expected: number | undefined): Promise<void> {
    if (ns !== plugin) return Promise.reject(new Error(`plugin ${plugin} cannot write settings namespace "${ns}": a plugin only configures itself`))
    let plan: SettingsPlan & { readonly dataDir: string }
    try {
      plan = this.plan(plugin, ns)
    } catch (error) {
      return Promise.reject(error as Error)
    }
    const state = this.state(plugin, readRaw(documentPath(plan.dataDir)))
    const job = async (): Promise<void> => {
      // 排到时才比对：前面排着的写入算在版本里，过期的编辑被拒绝，不会悄悄盖掉
      const { document } = this.sync(plan)
      if (expected !== undefined && state.revision !== expected) throw new SettingsConflictError(ns, expected, state.revision)
      const next = cloneJsonShaped(change(document ?? {}, jsonSchemaOf(plan.schema)))
      // 不合法的不写：写进去下次加载就失败了
      validate(plan.schema, mergeLayers(plan.base ?? {}, next))
      const raw = `${JSON.stringify(next, null, 2)}\n`
      // 内容没变不算一次变化（同 0.12）：在 `apply` 里写同样内容的插件不会一直重新加载
      if (raw === state.raw) return
      const path = documentPath(plan.dataDir)
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
      await writeAtomic(path, raw)
      state.raw = raw
      state.revision += 1
      this.changed(plan, state)
    }
    const result = state.chain.then(job)
    state.chain = result.then(() => {}, () => {})
    return result
  }

  private serviceClass(): ServiceClass {
    // 方法要写在原型上，`this` 留给 cordis 绑调用者
    const settings = this
    const owner = (ctx: Context): string => ownerOf(settings.port, ctx, 'settings')
    return class Settings extends Service implements SettingsService {
      constructor(ctx: Context) {
        super(ctx, 'settings')
      }

      describe(options?: SettingsDescribeOptions): SettingsDescriptor[] {
        return settings.describe(owner(this.ctx), options)
      }

      async update(ns: string, patch: object, expectedRevision?: number): Promise<void> {
        const input = cloneJsonShaped(patch)
        await settings.write(owner(this.ctx), ns, (current) => mergeLayers(current, input) as Record<string, unknown>, expectedRevision)
      }

      async replace(ns: string, section: object, expectedRevision?: number): Promise<void> {
        const input = cloneJsonShaped(section)
        await settings.write(owner(this.ctx), ns, () => input, expectedRevision)
      }

      async mutate(ns: string, ops: readonly SettingsPathOp[], expectedRevision?: number): Promise<void> {
        await settings.write(owner(this.ctx), ns, (current, schema) => ops.reduce((value, op) => applyPathOp(value, op, schema), current), expectedRevision)
      }

      configure(presentation: { readonly auto?: boolean }, fiber: Fiber = this.ctx.fiber): () => void {
        const plugin = owner(this.ctx)
        if (settings.port.pluginOf(fiber.ctx) !== plugin) throw new Error(`plugin ${plugin} can only configure its own settings presentation`)
        const state = settings.state(plugin, undefined)
        return fiber.effect(() => {
          if (state.policy !== undefined) throw new Error('Settings presentation is already configured for this plugin instance')
          const policy = { ...presentation }
          state.policy = policy
          return () => {
            if (state.policy === policy) state.policy = undefined
          }
        }, 'settings.configure')
      }

      get writable(): boolean {
        return true
      }

      get documentPath(): string {
        return documentPath(settings.plan(owner(this.ctx)).dataDir)
      }

      async prepareDocument(): Promise<string> {
        const plan = settings.plan(owner(this.ctx))
        const path = documentPath(plan.dataDir)
        await mkdir(dirname(path), { recursive: true, mode: 0o700 })
        const empty = '{}\n'
        try {
          await writeFile(path, empty, { flag: 'wx', mode: 0o600 })
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') return path
          throw error
        }
        // 空文档与没有文档是同一份配置，不算一次变化
        settings.state(plan.name, empty).raw = empty
        return path
      }
    }
  }
}
