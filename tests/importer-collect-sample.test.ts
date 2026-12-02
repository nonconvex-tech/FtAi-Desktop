import { parse as parseToml } from 'smol-toml'
import { describe, expect, it } from 'vitest'
import { PLACEHOLDER, redactJson, redactToml } from '../apps/rust-host/plugins/importer/scripts/collect-sample.mjs'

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
