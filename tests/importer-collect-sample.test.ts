import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse as parseToml } from 'smol-toml'
import { afterEach, describe, expect, it } from 'vitest'
import { collect, PLACEHOLDER, redactJson, redactToml } from '../apps/rust-host/plugins/importer/scripts/collect-sample.mjs'

const dirs: string[] = []

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

const CONFIG = `# 注释里的 sk-comment-secret
model = "gpt-5"

[features]
memories = false

[mcp_servers.github]
command = "npx"
args = [
  "-y", # 行内注释 sk-comment-secret
  "--token=sk-args-secret",
]
env = { GITHUB_TOKEN = "ghp-env-secret", EMPTY = "" }
startup_timeout_sec = 20
enabled_tools = ["search"]

[mcp_servers.remote]
url = "https://user:pw-secret@mcp.example.com/mcp?key=sk-query-secret#frag"
bearer_token = "sk-bearer-secret"
bearer_token_env_var = "REMOTE_TOKEN"
env_vars = [{ name = "LOCAL_ONLY", source = "remote" }, "PLAIN_NAME"]

[mcp_servers.remote.http_headers]
Authorization = "Bearer sk-header-secret"
"X-Name" = 'literal-header-secret'

[mcp_servers.plain]
url = "https://mcp.example.com/plain"
env = {}

[[skills.config]]
path = "/Users/a/.ftai/skills/demo/SKILL.md"
enabled = false

[plugins."ftshare@ftai"]
enabled = true
mcp_servers.x.env.TOKEN = "dotted-secret"
`

/** 把字符串都换成同一个记号，只比结构（表、键、数组长度、数字与布尔）。 */
const shape = (value: unknown): unknown => typeof value === 'string' ? 's'
  : Array.isArray(value) ? value.map(shape)
  : value !== null && typeof value === 'object' && !(value instanceof Date) ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, shape(item)]))
  : value

describe('config.toml 去机密', () => {
  it('结构不变；命令、路径、名字与枚举保留，地址只留到路径，其余字符串、env 与请求头下的值都换掉，注释去掉', () => {
    const { text, count } = redactToml(CONFIG)
    expect(text).not.toMatch(/[a-z]-secret/)
    const before = parseToml(CONFIG) as Record<string, any>
    const after = parseToml(text) as Record<string, any>
    expect(shape(after)).toEqual(shape(before))
    const servers = after.mcp_servers
    expect(after.model).toBe('gpt-5')
    expect(servers.github.command).toBe('npx')
    expect(servers.github.args).toEqual([PLACEHOLDER, PLACEHOLDER])
    expect(servers.github.env).toEqual({ GITHUB_TOKEN: PLACEHOLDER, EMPTY: PLACEHOLDER })
    expect(servers.github.enabled_tools).toEqual(['search'])
    expect(servers.remote.url).toBe('https://mcp.example.com/mcp')
    expect(servers.remote.bearer_token).toBe(PLACEHOLDER)
    expect(servers.remote.bearer_token_env_var).toBe('REMOTE_TOKEN')
    expect(servers.remote.env_vars).toEqual([{ name: 'LOCAL_ONLY', source: 'remote' }, 'PLAIN_NAME'])
    expect(servers.remote.http_headers).toEqual({ Authorization: PLACEHOLDER, 'X-Name': PLACEHOLDER })
    expect(servers.plain).toEqual({ url: 'https://mcp.example.com/plain', env: {} })
    expect(after.skills.config).toEqual([{ path: '/Users/a/.ftai/skills/demo/SKILL.md', enabled: false }])
    expect(after.plugins['ftshare@ftai'].mcp_servers.x.env.TOKEN).toBe(PLACEHOLDER)
    expect(count).toBe(9)
  })

  it('认不出的写法整份不收', () => {
    expect(() => redactToml('a = """\nsecret\n"""\n')).toThrow()
    expect(() => redactToml('a = [1, 2\n')).toThrow()
    expect(() => redactToml('a\n')).toThrow()
  })
})

describe('JSON 去机密', () => {
  it('名字像机密的字段换成占位符，其余原样', () => {
    const { value, count } = redactJson({
      providers: [{ name: 'p', keyType: 'chat_completions', apiKey: 'sk-1', models: [{ id: 'm', maxTokens: 10 }] }],
      'provider:managed-key-owner': 'u1',
      'remote-control:device-token': 't',
      nested: { refreshToken: 'r', password: 'p', tokenCount: 3, headers: { 'x-api-key': 'k' } },
    })
    expect(value).toEqual({
      providers: [{ name: 'p', keyType: 'chat_completions', apiKey: PLACEHOLDER, models: [{ id: 'm', maxTokens: 10 }] }],
      'provider:managed-key-owner': 'u1',
      'remote-control:device-token': PLACEHOLDER,
      nested: { refreshToken: PLACEHOLDER, password: PLACEHOLDER, tokenCount: 3, headers: { 'x-api-key': PLACEHOLDER } },
    })
    expect(count).toBe(5)
  })
})

describe('收集', () => {
  it('只收导入要读的部分，凭据、新版数据与符号链接不收；中文与长路径解开后原样，校验和对得上', async () => {
    const root = await tempDir('ftai-collect-')
    const home = join(root, '.ftai')
    const appData = join(root, 'appData')
    const write = async (path: string, content: string | Buffer) => {
      await mkdir(join(path, '..'), { recursive: true })
      await writeFile(path, content)
    }
    const deep = `desktop/attachments/${'很长的目录名'.repeat(6)}/0/图片 一.png`
    await write(join(home, 'desktop/sessions.json'), JSON.stringify([{ id: 's-1' }]))
    await write(join(home, 'sessions/2026/01/01/rollout-2026-01-01T00-00-00-019f1331-13de-7ad1-9928-3a6fb3d8b449.jsonl'), '{}\n')
    await write(join(home, 'desktop/session-messages/s-1.json'), '[]')
    await write(join(home, deep), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]))
    await write(join(home, 'models.json'), JSON.stringify({ providers: [{ apiKey: 'sk-models-secret' }] }))
    await write(join(home, 'config.toml'), CONFIG)
    await write(join(home, 'work.config.toml'), 'a = """\nx\n"""\n')
    await write(join(home, '.credentials.json'), '{"token":"credential-file-secret"}')
    await write(join(home, 'harness/sessions/x.jsonl'), 'new-version-data')
    await write(join(home, 'desktop/internal-sso.json'), '{}')
    await mkdir(join(home, 'skills'), { recursive: true })
    // Windows 的目录 junction 不需要管理员权限，同样必须被收集器当作链接跳过。
    await write(join(root, 'elsewhere/private.txt'), 'must-not-be-collected')
    await symlink(join(root, 'elsewhere'), join(home, 'skills/linked'), process.platform === 'win32' ? 'junction' : 'dir')
    await write(join(appData, 'FtAi Desktop/preferences.json'), JSON.stringify({ 'session:permission-mode': 'auto', nested: { accessToken: 'pref-secret' } }))

    const output = join(root, 'out.tar.gz')
    const summary = await collect({ name: 'demo', ftaiHome: home, appData, output })
    expect(summary).toContain('侧栏会话 1')
    expect(summary).toContain('.credentials.json 有')
    expect(summary).toContain('跳过的符号链接：1')
    expect(summary).toContain('ftai/work.config.toml 未收')

    const extracted = join(root, 'extracted')
    await mkdir(extracted)
    execFileSync('tar', ['-xzf', output, '-C', extracted])
    const sample = join(extracted, 'demo')
    const files = (await readdir(sample, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile())
      .map(entry => join(entry.parentPath, entry.name).slice(sample.length + 1).split('\\').join('/')).sort()
    expect(files).toEqual([
      'CHECKSUMS.sha256', 'SAMPLE.md', 'ftai/config.toml', `ftai/${deep}`, 'ftai/desktop/session-messages/s-1.json', 'ftai/desktop/sessions.json',
      'ftai/models.json', 'ftai/sessions/2026/01/01/rollout-2026-01-01T00-00-00-019f1331-13de-7ad1-9928-3a6fb3d8b449.jsonl',
      'userData/FtAi Desktop/preferences.json',
    ].sort())
    expect(await readFile(join(sample, 'ftai', deep))).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]))
    for (const file of files) expect(await readFile(join(sample, file), 'utf8')).not.toMatch(/[a-z]-secret/)

    const sums = (await readFile(join(sample, 'CHECKSUMS.sha256'), 'utf8')).trimEnd().split('\n')
    expect(sums.map(line => line.slice(66))).toEqual(files.filter(file => file !== 'CHECKSUMS.sha256').map(file => `./${file}`))
    for (const line of sums) {
      expect(createHash('sha256').update(await readFile(join(sample, line.slice(68)))).digest('hex')).toBe(line.slice(0, 64))
    }
  })
})
