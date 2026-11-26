import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import type { SettingsDescriptor, SettingsService } from '@ftai/plugin-host-api'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { PluginSettings } from '../src/settings.ts'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** 一个名为 consumer、声明了 `schema` 的插件读自己的配置；`document` 是它的配置文档。 */
async function view(schema: unknown, document: unknown, options = { redactSecrets: true }, base?: unknown): Promise<SettingsDescriptor> {
  const dataDir = mkdtempSync(join(tmpdir(), 'ftai-settings-'))
  dirs.push(dataDir)
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(join(dataDir, 'settings.json'), JSON.stringify(document))
  const settings = new PluginSettings({
    pluginOf: (ctx) => ctx.fiber.name,
    planOf: () => ({ name: 'consumer', dataDir, base, schema }),
    emit: () => {},
    reload: () => {},
  })
  const root = new Context()
  await root.plugin(settings.service)
  let result: SettingsDescriptor | undefined
  await root.plugin({
    name: 'consumer',
    inject: ['settings'],
    apply(ctx: Context) {
      result = (ctx as unknown as { settings: SettingsService }).settings.describe(options)[0]
    },
  })
  return result!
}

const CONFIG = z.object({
  region: z.string().default('east'),
  apiKey: z.string().default('seeded-secret').meta({ writeOnly: true }),
  nested: z.object({ token: z.string().meta({ writeOnly: true }).optional(), keep: z.number().optional() }).default({ token: 'default-token', keep: 1 }),
  named: z.record(z.string(), z.object({ password: z.string().meta({ writeOnly: true }), host: z.string() })).optional(),
})

describe('ctx.settings.describe with redactSecrets', () => {
  it('removes writeOnly fields of a real zod Config from every layer and reports the slots', async () => {
    const document = { apiKey: 'real-secret', nested: { token: 't', keep: 2 }, named: { a: { password: 'p', host: 'h' } } }
    const seen = await view(CONFIG, document, { redactSecrets: true }, { region: 'west', apiKey: 'host-secret' })
    expect(JSON.stringify(seen)).not.toMatch(/real-secret|host-secret|seeded-secret|default-token|"t"|"p"/)
    expect(seen.value).toEqual({ region: 'west', nested: { keep: 2 }, named: { a: { host: 'h' } } })
    expect(seen.base).toMatchObject({ region: 'west' })
    expect(seen.user).toEqual({ nested: { keep: 2 }, named: { a: { host: 'h' } } })
    expect(seen.secrets).toEqual(expect.arrayContaining([
      { path: ['apiKey'], set: true },
      { path: ['nested', 'token'], set: true },
      { path: ['named', 'a', 'password'], set: true },
    ]))
    // 默认值里的密钥也去掉，别的默认值留着给界面
    const schema = seen.schema as { properties: Record<string, { default?: unknown }> }
    expect(schema.properties['region']!.default).toBe('east')
    expect(schema.properties['apiKey']!.default).toBeUndefined()
    expect(schema.properties['nested']!.default).toEqual({ keep: 1 })
  })

  it('reports an unset secret slot as not set, and keeps plain reads complete', async () => {
    const redacted = await view(z.object({ a: z.string().optional(), key: z.string().meta({ writeOnly: true }).optional() }), { a: 'x' })
    expect(redacted.secrets).toEqual([{ path: ['key'], set: false }])
    const plain = await view(CONFIG, { apiKey: 'real-secret' }, { redactSecrets: false })
    expect(plain.value).toMatchObject({ apiKey: 'real-secret' })
    expect(plain.user).toEqual({ apiKey: 'real-secret' })
    expect(plain.secrets).toBeUndefined()
  })

  it('gives no values at all when the Config has no JSON Schema: it cannot tell which fields are secret', async () => {
    const opaque = { '~standard': { version: 1, vendor: 'test', validate: (value: unknown) => ({ value }) } }
    const seen = await view(opaque, { apiKey: 'real-secret' })
    expect(JSON.stringify(seen)).not.toContain('real-secret')
    expect(seen).toEqual({ ns: 'consumer', autoGenerate: true, revision: 0, applies: 'live', secrets: [] })
    const plain = await view(opaque, { apiKey: 'real-secret' }, { redactSecrets: false })
    expect(plain.value).toEqual({ apiKey: 'real-secret' })
    expect(plain.schema).toBeUndefined()
  })

  it('treats a reference it cannot resolve as a secret', async () => {
    const schema = {
      '~standard': {
        version: 1,
        vendor: 'test',
        validate: (value: unknown) => ({ value }),
        jsonSchema: { input: () => ({ type: 'object', properties: { known: { $ref: '#/$defs/plain' }, broken: { $ref: 'https://elsewhere/x' }, hidden: { $ref: '#/$defs/secret' } }, $defs: { plain: { type: 'string' }, secret: { type: 'string', writeOnly: true } } }) },
      },
    }
    const seen = await view(schema, { known: 'a', broken: 'b', hidden: 'c' })
    expect(seen.value).toEqual({ known: 'a' })
    expect(seen.secrets).toEqual(expect.arrayContaining([{ path: ['broken'], set: true }, { path: ['hidden'], set: true }]))
  })
})
