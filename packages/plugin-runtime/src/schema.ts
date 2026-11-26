/**
 * 工具参数的写法（`@ftai/plugin-sdk/host` 的 `ParameterSchemaSpec`，同 0.12 的 `tools`）换成发给模型的 JSON Schema。
 * 照 0.12 `tools` 的 `parameterSchemaSpecToJsonSchema` 逐字段输出，键的顺序也一致：TS 插件的工具定义与 0.12 发给模型的
 * 逐字一致（续聊上下文对照连同工具定义一起比）。写法不合规时报错，插件注册工具时就失败。
 */
import type { ParameterSchemaSpec, ValueSchemaSpec } from '@ftai/plugin-host-api'

const ANNOTATIONS = ['description', 'title', 'default', 'examples'] as const

function fail(path: string, message: string): never {
  throw new Error(`${path} ${message}`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function annotate(source: Record<string, unknown>, target: Record<string, unknown>): void {
  for (const key of ANNOTATIONS) if (Object.hasOwn(source, key)) target[key] = source[key]
}

function allowOnly(source: Record<string, unknown>, path: string, keys: readonly string[]): void {
  for (const key of Object.keys(source)) if (!keys.includes(key)) fail(`${path}.${key}`, 'is not supported by the value schema DSL')
}

/** 参数表：属性逐个转换，必填的收进 `required`（没有必填时不写）。 */
function propertyMap(input: unknown, path: string, seen: Set<object>): { properties: Record<string, unknown>; required?: string[] } {
  if (!isRecord(input)) fail(path, 'must be an object of value schemas')
  if (seen.has(input)) fail(path, 'is circular')
  seen.add(input)
  const properties: Record<string, unknown> = {}
  const required: string[] = []
  for (const [key, property] of Object.entries(input)) {
    if (!isRecord(property)) fail(`${path}.${key}`, 'must be a value schema object')
    if (Object.hasOwn(property, 'required') && property.required !== true) fail(`${path}.${key}.required`, 'must be true when present')
    if (property.required === true) required.push(key)
    // 用 defineProperty 写入，属性名是 `__proto__` 时也只是普通的键
    Object.defineProperty(properties, key, { value: value(property, `${path}.${key}`, true, seen), enumerable: true, writable: true, configurable: true })
  }
  seen.delete(input)
  return required.length > 0 ? { properties, required } : { properties }
}

function value(input: Record<string, unknown>, path: string, allowRequired: boolean, seen: Set<object>): Record<string, unknown> {
  if (seen.has(input)) fail(path, 'is circular')
  seen.add(input)
  const base = [...ANNOTATIONS, ...(allowRequired ? ['required'] : [])]
  const node: Record<string, unknown> = {}
  if (Object.hasOwn(input, 'oneOf')) {
    allowOnly(input, path, [...base, 'oneOf', 'type'])
    if (Object.hasOwn(input, 'type')) fail(path, 'cannot declare both type and oneOf')
    const branches = input.oneOf
    if (!Array.isArray(branches) || branches.length < 2) fail(`${path}.oneOf`, 'must be an array of at least two value schemas')
    node.oneOf = branches.map((branch: unknown, index) => {
      if (!isRecord(branch)) fail(`${path}.oneOf[${String(index)}]`, 'must be a value schema object')
      return value(branch, `${path}.oneOf[${String(index)}]`, false, seen)
    })
    annotate(input, node)
  } else {
    switch (input.type) {
      case 'json':
        allowOnly(input, path, [...base, 'type'])
        annotate(input, node)
        break
      case 'object': {
        allowOnly(input, path, [...base, 'type', 'properties', 'additionalProperties'])
        if (typeof input.additionalProperties !== 'boolean') fail(`${path}.additionalProperties`, 'must be explicitly true or false')
        node.type = 'object'
        annotate(input, node)
        node.additionalProperties = input.additionalProperties
        if (Object.hasOwn(input, 'properties')) Object.assign(node, propertyMap(input.properties, `${path}.properties`, seen))
        break
      }
      case 'array':
        allowOnly(input, path, [...base, 'type', 'items'])
        node.type = 'array'
        annotate(input, node)
        if (Object.hasOwn(input, 'items')) {
          if (!isRecord(input.items)) fail(`${path}.items`, 'must be a value schema object')
          node.items = value(input.items, `${path}.items`, false, seen)
        }
        break
      case 'string':
      case 'number':
      case 'integer':
      case 'boolean':
      case 'null':
        allowOnly(input, path, [...base, 'type', 'enum', 'const'])
        node.type = input.type
        annotate(input, node)
        if (Object.hasOwn(input, 'enum')) {
          if (!Array.isArray(input.enum) || input.enum.length === 0) fail(`${path}.enum`, 'must be a non-empty array of scalar values')
          node.enum = [...(input.enum as unknown[])]
        }
        if (Object.hasOwn(input, 'const')) node.const = input.const
        break
      default:
        fail(`${path}.type`, 'must be string/number/integer/boolean/null/array/object/json, or use oneOf')
    }
  }
  seen.delete(input)
  return node
}

/**
 * 参数表 → 工具的参数 JSON Schema（同 0.12 的 `tools`：根是对象，不写 additionalProperties）。
 * 根上 `type` 是字符串的本来就是 JSON Schema，原样用：0.12 的 `ctx.tools.register` 收的是它（如代理外部工具，schema 来自外面）。
 * 参数表里名叫 `type` 的参数是个对象，不会混。
 */
export function parametersSchema(parameters: ParameterSchemaSpec | Readonly<Record<string, unknown>>): Record<string, unknown> {
  const { type } = parameters as { type?: unknown }
  if (typeof type === 'string') {
    if (type !== 'object') fail('parameters.type', 'must be "object" in a JSON Schema')
    return parameters as Record<string, unknown>
  }
  return { type: 'object', ...propertyMap(parameters, 'parameters', new Set()) }
}

/** 值的写法 → JSON Schema（同 0.12 `tools` 的 `valueSchemaSpecToJsonSchema`）。 */
export function valueSchema(spec: ValueSchemaSpec): Record<string, unknown> {
  if (!isRecord(spec)) fail('schema', 'must be a value schema object')
  return value(spec as unknown as Record<string, unknown>, 'schema', false, new Set())
}
