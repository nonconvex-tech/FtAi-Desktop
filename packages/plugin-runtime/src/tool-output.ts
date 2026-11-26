/**
 * 工具结果值按 `output.schema` 校验（0.12 `tools` 的 validateJsonSchemaValue）。写法认两种：SDK 的值写法（`type: 'json'`、属性上的
 * `required: true`）与 0.12 手写工具定义用的 JSON Schema 子集（`required` 数组、没有 `type` 表示任意 JSON）。报告全部违反项。
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value) as unknown
  return proto === Object.prototype || proto === null
}

function isJsonNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0)
}

/** 写成 JSON 再读回来不变：没有 `undefined`、`NaN`、`-0`、日期、类实例这些。 */
function isJson(value: unknown): boolean {
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return true
    case 'number':
      return isJsonNumber(value)
    case 'object':
      if (value === null) return true
      if (Array.isArray(value)) return value.every(isJson)
      return isRecord(value) && Object.values(value).every(isJson)
    default:
      return false
  }
}

function scalar(schema: Record<string, unknown>, value: unknown, path: string): string[] {
  if (Object.hasOwn(schema, 'const') && schema.const !== value) return [`"${path}" must equal ${JSON.stringify(schema.const)}`]
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return [`"${path}" must be one of ${JSON.stringify(schema.enum)}`]
  return []
}

function objectViolations(schema: Record<string, unknown>, value: unknown, path: string): string[] {
  if (!isRecord(value)) return [`"${path}" must be an object`]
  const properties = isRecord(schema.properties) ? schema.properties : {}
  const required = new Set(Array.isArray(schema.required) ? schema.required as string[] : [])
  for (const [key, property] of Object.entries(properties)) if (isRecord(property) && property.required === true) required.add(key)
  const violations = [...required].filter((key) => value[key] === undefined).map((key) => `missing required property "${path}.${key}"`)
  for (const [key, property] of Object.entries(properties)) {
    if (value[key] !== undefined) violations.push(...outputViolations(property, value[key], `${path}.${key}`))
  }
  if (schema.additionalProperties === false) {
    for (const key of Object.keys(value)) if (!Object.hasOwn(properties, key)) violations.push(`"${path}.${key}" is not a declared property`)
  }
  return violations
}

/** 全部违反项，按遍历顺序；空表示合法。 */
export function outputViolations(schema: unknown, value: unknown, path = 'value'): string[] {
  if (!isRecord(schema)) return [`the schema of "${path}" is not an object`]
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter((branch) => outputViolations(branch, value, path).length === 0).length
    return matches === 1 ? [] : [`"${path}" must match exactly one oneOf branch (matched ${String(matches)})`]
  }
  switch (schema.type) {
    case undefined:
    case 'json':
      return isJson(value) ? [] : [`"${path}" must be lossless JSON`]
    case 'object':
      return objectViolations(schema, value, path)
    case 'array': {
      if (!Array.isArray(value)) return [`"${path}" must be an array`]
      if (schema.items === undefined) return isJson(value) ? [] : [`"${path}" must be lossless JSON`]
      return value.flatMap((item, index) => outputViolations(schema.items, item, `${path}[${String(index)}]`))
    }
    case 'string':
      return typeof value === 'string' ? scalar(schema, value, path) : [`"${path}" must be a string`]
    case 'number':
      return isJsonNumber(value) ? scalar(schema, value, path) : [`"${path}" must be a number`]
    case 'integer':
      return isJsonNumber(value) && Number.isInteger(value) ? scalar(schema, value, path) : [`"${path}" must be an integer`]
    case 'boolean':
      return typeof value === 'boolean' ? scalar(schema, value, path) : [`"${path}" must be a boolean`]
    case 'null':
      return value === null ? [] : [`"${path}" must be null`]
    default:
      return [`the schema of "${path}" has an unknown type ${JSON.stringify(schema.type)}`]
  }
}
