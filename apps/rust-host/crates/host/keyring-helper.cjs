// 钥匙串小助手：Rust 宿主用应用主程序以 Node 方式（ELECTRON_RUN_AS_NODE=1）运行它，代宿主读写系统钥匙串
// （apps/rust-host/crates/host/src/credentials.rs）。
//
// macOS 的钥匙串条目只信任创建它的应用：0.12 的条目由 0.12 宿主写下，而它就是本应用的主程序以 Node 方式运行。Rust 宿主是另一个
// 可执行文件，直接读会弹授权框；Plugin Helper 签名不同，也会弹。所以由主程序以 Node 方式运行这个脚本来读（实测不弹框）。
// 用的是与 0.12 宿主插件同一版本的 `@napi-rs/keyring`（2.1.0），条目在各平台上的存法与 0.12 完全相同，装回 0.12 照常可用。
//
// 用法：`<主程序> ftai-keyring-helper.cjs <ftai-keyring.node>`。stdin 每行一个请求 `{id, op, service, account, value?}`，stdout 每行
// 一个应答：get 给 `value`（没有条目时为 null），delete 给 `deleted`，失败时只有 `error`。只做取、写、删一个条目这三个原子操作，
// 不解读 service 与 account：条目地址、遮蔽、索引等规则都在宿主的凭据插件里（apps/rust-host/plugins/credentials-keyring）。
// stdin 结束（宿主空闲时关掉它，或宿主已退出）后答完在途的请求就退出。

'use strict'

// Linux 上没有 Secret Service 时，@napi-rs/keyring 默认会静默退到内核 keyutils，而 keyutils 重启即丢。与 0.12 的宿主插件一样
// 显式要求 Secret Service，宁可报错也不让凭据悄悄丢失；其他平台忽略该选项。
const ENTRY_OPTIONS = { linux: { store: 'secret-service' } }

/** 执行一个请求，结果或失败原因都装进应答；不抛错。 */
async function answer(request, AsyncEntry) {
  const head = { id: request.id }
  try {
    const entry = new AsyncEntry(request.service, request.account, ENTRY_OPTIONS)
    switch (request.op) {
      case 'get': {
        // 类型声明写的是 undefined，条目不存在时实际返回 null，统一成 null
        const value = await entry.getPassword()
        return { ...head, value: value ?? null }
      }
      case 'set':
        if (typeof request.value !== 'string') return { ...head, error: 'keyring set needs a value' }
        await entry.setPassword(request.value)
        return head
      case 'delete':
        return { ...head, deleted: await entry.deleteCredential() }
      default:
        return { ...head, error: `unknown keyring op: ${String(request.op)}` }
    }
  } catch (error) {
    return { ...head, error: error instanceof Error ? error.message : String(error) }
  }
}

/** 按路径加载原生模块，逐行应答 stdin 上的请求。 */
function main(modulePath) {
  const binding = { exports: {} }
  process.dlopen(binding, modulePath)
  const { AsyncEntry } = binding.exports
  require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
    if (!line.trim()) return
    let request
    try {
      request = JSON.parse(line)
    } catch {
      return
    }
    void answer(request, AsyncEntry).then((reply) => {
      process.stdout.write(`${JSON.stringify(reply)}\n`)
    })
  })
}

module.exports = { answer, main }

if (require.main === module) main(process.argv[2])
