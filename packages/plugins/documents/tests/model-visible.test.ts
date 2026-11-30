/**
 * TS `documents` 插件的模型可见文本守卫（对应 `apps/rust-host/crates/host/tests/model_visible.rs`）：
 * Rust 宿主侧的守卫无法启动 TS 插件进程，因此本文件在包内直接校验 `@ftai/plugin-documents` 暴露给模型的全部文案与 schema：
 * - 8 个 `documents_*` 工具的描述与参数 schema（含模拟宿主为 `sandboxEscalation: true` 工具注入的提权参数）；
 * - `ocr.ts` 的 `OCR_INSTRUCTIONS`；
 * - `office.ts` 的 `redactOfficeEngineBrand` 帮助改写输出；
 * - 内置能力包 `apps/rust-host/builtin/packs/documents/skills/documents/SKILL.md`。
 *
 * 校验四项结构化不变量：
 * 1. 不出现旧实现名字、第三方产品名或模型无法执行的内部术语；
 * 2. 文中提到的 `snake_case` 名字均属于真实可见的工具名、参数名、枚举值或已文档化的错误码（且例外表不过期）；
 * 3. 每个工具定义（含宿主注入的 `sandbox_permissions` 与 `justification`）序列化后不超过 4,000 字符；
 * 4. 每个工具参数 schema 的顶层结构干净，满足宿主 `ToolSpec` 规整要求。
 */
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ParameterSchemaSpec, ToolDefinition } from '@ftai/plugin-sdk/host'
import { describe, expect, it } from 'vitest'
import { OCR_INSTRUCTIONS } from '../src/ocr.ts'
import { redactOfficeEngineBrand } from '../src/office.ts'
import { DOCUMENT_TOOLS, documentTools } from '../src/tools.ts'

/** 不得出现的词（不分大小写，出现在词首就算），与 Rust 侧 `model_visible.rs` 保持一致。 */
const FORBIDDEN = ['dsh', 'harness', 'rollout', 'codex', 'claude'] as const

/** 单个工具定义（含提权参数）的字符数上限，与 `AGENTS.md` 及 Rust 侧 `TOOL_BUDGET` 一致。 */
const TOOL_BUDGET = 4_000

/** 与宿主 `crates/llm/src/tool_schema.rs` 一致的顶层保留键。 */
const KEPT_TOP_LEVEL_KEYS: ReadonlySet<string> = new Set([
  'type',
  'description',
  'properties',
  'required',
  'additionalProperties',
  '$defs',
  'definitions',
])

const SCHEMA_ANNOTATIONS = ['description', 'title', 'default', 'examples'] as const

/** 宿主为声明 `sandboxEscalation: true` 的工具注入的提权参数（与 `crates/agent/src/sandbox/mod.rs` 同步）。 */
const HOST_ESCALATION_PROPERTIES: Readonly<Record<string, Record<string, unknown>>> = {
  sandbox_permissions: {
    type: 'string',
    description: 'Narrowest wider sandbox mode, only when needed (blocked/protected/outside-workspace write, or escalation hint); pair with justification.',
    enum: ['workspace-write', 'danger-full-access'],
  },
  justification: {
    type: 'string',
    description: 'Required with sandbox_permissions: one sentence on why wider access is needed.',
  },
}

/** `SKILL.md` 与工具说明中跨引用的核心及内置常驻工具名（含 `@ftai/plugin-artifacts` 的 Slides 工具）。 */
const CORE_CROSS_REFERENCED_TOOLS = ['read', 'write', 'edit', 'present', 'artifact_describe', 'artifact_create'] as const

/** 不是工具、参数或枚举值，但可在 `SKILL.md` 等说明中合法出现的 `snake_case` 错误码；每项均需在文本中真实出现。 */
const NON_TOOL_NAMES = ['visual_unavailable'] as const

const DOCUMENTS_SKILL_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../../apps/rust-host/builtin/packs/documents/skills/documents/SKILL.md',
)

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function copyAnnotations(source: Record<string, unknown>, target: Record<string, unknown>): void {
  for (const key of SCHEMA_ANNOTATIONS) {
    if (Object.hasOwn(source, key)) target[key] = source[key]
  }
}

/** 按 `packages/plugin-runtime/src/schema.ts` 的相同规则把 `ParameterSchemaSpec` 展开成 JSON Schema。 */
function convertValueSchema(input: unknown): Record<string, unknown> {
  if (!isRecord(input)) throw new Error('expected value schema object')
  const node: Record<string, unknown> = {}
  if (Array.isArray(input.oneOf)) {
    node.oneOf = input.oneOf.map(branch => convertValueSchema(branch))
    copyAnnotations(input, node)
    return node
  }
  const type = input.type
  if (type === 'json') {
    copyAnnotations(input, node)
    return node
  }
  if (type === 'object') {
    node.type = 'object'
    copyAnnotations(input, node)
    if (typeof input.additionalProperties === 'boolean') {
      node.additionalProperties = input.additionalProperties
    }
    if (isRecord(input.properties)) {
      Object.assign(node, convertPropertyMap(input.properties))
    }
    return node
  }
  if (type === 'array') {
    node.type = 'array'
    copyAnnotations(input, node)
    if (input.items !== undefined) {
      node.items = convertValueSchema(input.items)
    }
    return node
  }
  if (typeof type === 'string') {
    node.type = type
    copyAnnotations(input, node)
    if (Array.isArray(input.enum)) node.enum = [...input.enum]
    if (Object.hasOwn(input, 'const')) node.const = input.const
    return node
  }
  throw new Error(`unexpected schema node: ${JSON.stringify(input)}`)
}

function convertPropertyMap(input: Record<string, unknown>): { properties: Record<string, unknown>; required?: string[] } {
  const properties: Record<string, unknown> = {}
  const required: string[] = []
  for (const [key, prop] of Object.entries(input)) {
    if (!isRecord(prop)) throw new Error(`property ${key} must be an object`)
    if (prop.required === true) required.push(key)
    Object.defineProperty(properties, key, {
      value: convertValueSchema(prop),
      enumerable: true,
      writable: true,
      configurable: true,
    })
  }
  return required.length > 0 ? { properties, required } : { properties }
}

function toJsonSchema(parameters: ParameterSchemaSpec | Readonly<Record<string, unknown>>): Record<string, unknown> {
  if (typeof (parameters as { type?: unknown }).type === 'string') {
    return cloneJson(parameters) as Record<string, unknown>
  }
  return { type: 'object', ...convertPropertyMap(parameters as Record<string, unknown>) }
}

/** 模拟 `plugin-host` 注册期为 `sandboxEscalation: true` 工具注入的两个提权参数。 */
function withHostEscalation(tool: ToolDefinition): Record<string, unknown> {
  const parameters = toJsonSchema(tool.parameters)
  if (tool.sandboxEscalation !== true) return parameters
  const properties = parameters.properties
  if (!isRecord(properties)) {
    throw new Error(`${tool.name}: parameters.properties must be an object`)
  }
  for (const [key, value] of Object.entries(HOST_ESCALATION_PROPERTIES)) {
    if (Object.hasOwn(properties, key)) {
      throw new Error(`${tool.name}: must not declare ${key}; host injects it`)
    }
    properties[key] = cloneJson(value)
  }
  return parameters
}

function collectStrings(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    out.push(value)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out)
    return
  }
  if (isRecord(value)) {
    for (const entry of Object.values(value)) collectStrings(entry, out)
  }
}

function collectKeysAndStrings(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    out.push(value)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectKeysAndStrings(item, out)
    return
  }
  if (isRecord(value)) {
    for (const [key, entry] of Object.entries(value)) {
      out.push(key)
      collectKeysAndStrings(entry, out)
    }
  }
}

function collectSchemaNames(value: unknown, out: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectSchemaNames(item, out)
    return
  }
  if (!isRecord(value)) return
  if (isRecord(value.properties)) {
    for (const key of Object.keys(value.properties)) out.add(key)
  }
  if (Array.isArray(value.enum)) {
    for (const entry of value.enum) {
      if (typeof entry === 'string') out.add(entry)
    }
  }
  for (const entry of Object.values(value)) collectSchemaNames(entry, out)
}

function forbiddenWords(text: string): string[] {
  const lower = text.toLowerCase()
  const hits: string[] = []
  for (const word of FORBIDDEN) {
    let from = 0
    while (from <= lower.length - word.length) {
      const index = lower.indexOf(word, from)
      if (index === -1) break
      const prev = index > 0 ? lower.charAt(index - 1) : ''
      if (!/^[a-z]$/u.test(prev)) {
        const start = Math.max(0, index - 40)
        const end = Math.min(text.length, index + word.length + 40)
        hits.push(text.slice(start, end))
      }
      from = index + 1
    }
  }
  return hits
}

/** 与 Rust 侧 `model_visible.rs::snake_names` 保持一致的提取逻辑。 */
function snakeNames(text: string): string[] {
  return text
    .split(/[^a-z0-9_]+/u)
    .map(name => name.replace(/^_+|_+$/gu, ''))
    .filter(name => name.includes('_') && /^[a-z]/u.test(name))
}

function assertCleanTopLevelSchema(toolName: string, schema: Record<string, unknown>): void {
  expect(schema.type, `${toolName}: top-level type must be "object"`).toBe('object')
  for (const key of Object.keys(schema)) {
    expect(KEPT_TOP_LEVEL_KEYS.has(key), `${toolName}: unsupported top-level schema key "${key}"`).toBe(true)
  }
  expect(isRecord(schema.properties), `${toolName}: top-level properties must be an object`).toBe(true)
  const properties = schema.properties as Record<string, unknown>
  if (schema.required !== undefined) {
    expect(Array.isArray(schema.required), `${toolName}: required must be an array`).toBe(true)
    const required = schema.required as unknown[]
    expect(required.length, `${toolName}: empty required array should be omitted`).toBeGreaterThan(0)
    const seen = new Set<string>()
    for (const item of required) {
      expect(typeof item, `${toolName}: required entry must be a string`).toBe('string')
      const field = item as string
      expect(Object.hasOwn(properties, field), `${toolName}: required field "${field}" missing from properties`).toBe(true)
      expect(seen.has(field), `${toolName}: duplicate required field "${field}"`).toBe(false)
      seen.add(field)
    }
  }
  const checkEnums = (node: unknown, path: string): void => {
    if (Array.isArray(node)) {
      node.forEach((item, index) => { checkEnums(item, `${path}[${String(index)}]`) })
      return
    }
    if (!isRecord(node)) return
    if (Object.hasOwn(node, 'enum')) {
      expect(Array.isArray(node.enum) && node.enum.length > 0, `${path}: enum must be a non-empty array`).toBe(true)
    }
    for (const [key, value] of Object.entries(node)) checkEnums(value, `${path}.${key}`)
  }
  checkEnums(schema, toolName)
}

function collectDocumentsArtifacts() {
  const tools = documentTools({
    ctx: {} as never,
    engine: () => { throw new Error('office engine should not be invoked during guard inspection') },
  })
  const schemas = tools.map(tool => ({
    tool,
    definition: {
      name: tool.name,
      description: tool.description,
      parameters: withHostEscalation(tool),
    },
  }))
  const redactedHelp = redactOfficeEngineBrand('Usage:\n  officecli add <file>\nparagraph: text, style')
  const skillMarkdown = readFileSync(DOCUMENTS_SKILL_PATH, 'utf8')
  return { tools, schemas, redactedHelp, skillMarkdown }
}

describe('documents 模型可见文本守卫', () => {
  it('工具定义、OCR 指令、引擎帮助改写与 SKILL.md 不包含旧名或禁用内部术语', () => {
    const { schemas, redactedHelp, skillMarkdown } = collectDocumentsArtifacts()
    const strings: string[] = []
    for (const { definition } of schemas) {
      collectKeysAndStrings(definition, strings)
    }
    strings.push(OCR_INSTRUCTIONS, redactedHelp, skillMarkdown)

    expect(redactedHelp.toLowerCase()).not.toContain('officecli')
    expect(redactedHelp).not.toContain('Usage:')

    const found = new Set<string>()
    for (const text of strings) {
      for (const hit of forbiddenWords(text)) found.add(hit)
    }
    expect([...found]).toEqual([])
  })

  it('文中提到的 snake_case 名字都是可见工具、参数、枚举值或文档化错误码，且例外表不过期', () => {
    const { schemas, redactedHelp, skillMarkdown } = collectDocumentsArtifacts()
    const schemaNames = new Set<string>()
    for (const { definition } of schemas) {
      schemaNames.add(definition.name)
      collectSchemaNames(definition.parameters, schemaNames)
    }
    const known = new Set<string>([
      ...schemaNames,
      ...CORE_CROSS_REFERENCED_TOOLS,
      ...NON_TOOL_NAMES,
    ])

    const sources: { origin: string; text: string }[] = []
    for (const { definition } of schemas) {
      const parts: string[] = []
      collectStrings(definition.description, parts)
      collectStrings(definition.parameters, parts)
      sources.push({ origin: `tool ${definition.name}`, text: parts.join('\n') })
    }
    sources.push(
      { origin: 'ocr.ts OCR_INSTRUCTIONS', text: OCR_INSTRUCTIONS },
      { origin: 'office.ts redactOfficeEngineBrand', text: redactedHelp },
      { origin: 'documents SKILL.md', text: skillMarkdown },
    )

    const mentioned = new Set<string>()
    const unknown: string[] = []
    for (const { origin, text } of sources) {
      for (const name of snakeNames(text)) {
        mentioned.add(name)
        if (!known.has(name)) unknown.push(`${origin}: ${name}`)
      }
    }
    expect(unknown).toEqual([])

    // 例外表新鲜度门禁：每项必须在模型可见文案中出现，且不得与 schema 真实名字重复
    const stale = NON_TOOL_NAMES.filter(name => !mentioned.has(name))
    expect(stale).toEqual([])
    const redundant = NON_TOOL_NAMES.filter(name => schemaNames.has(name))
    expect(redundant).toEqual([])
  })

  it('每个工具的定义（含宿主注入的提权参数）不超过 4000 字符', () => {
    const { tools, schemas } = collectDocumentsArtifacts()
    expect(tools.map(tool => tool.name)).toEqual(Object.values(DOCUMENT_TOOLS))
    expect(tools.filter(tool => tool.sandboxEscalation === true).map(tool => tool.name)).toEqual([
      DOCUMENT_TOOLS.create,
      DOCUMENT_TOOLS.update,
      DOCUMENT_TOOLS.batch,
      DOCUMENT_TOOLS.convert,
    ])

    const overBudget: string[] = []
    for (const { definition } of schemas) {
      const size = Array.from(JSON.stringify(definition)).length
      if (size > TOOL_BUDGET) overBudget.push(`${definition.name}: ${String(size)}`)
    }
    expect(overBudget).toEqual([])
  })

  it('工具参数 schema 的顶层结构干净，符合模型接口规整规范', () => {
    const { tools, schemas } = collectDocumentsArtifacts()
    for (const tool of tools) {
      const raw = toJsonSchema(tool.parameters)
      const properties = raw.properties as Record<string, unknown>
      expect(Object.hasOwn(properties, 'sandbox_permissions'), `${tool.name}: must not pre-declare sandbox_permissions`).toBe(false)
      expect(Object.hasOwn(properties, 'justification'), `${tool.name}: must not pre-declare justification`).toBe(false)
      assertCleanTopLevelSchema(`${tool.name} (raw)`, raw)
    }
    for (const { definition } of schemas) {
      assertCleanTopLevelSchema(`${definition.name} (with escalation)`, definition.parameters)
    }
  })
})
