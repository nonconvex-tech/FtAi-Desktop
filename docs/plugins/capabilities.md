---
description: 契约 2.3.0 起插件要在 package.json 中声明用到的敏感能力：十二项能力各管哪些接口、敏感与危险两档、用户如何授权、没有声明时的报错，以及外部应用等特殊情况。
---

# 能力声明与授权

从插件契约 2.3.0 起，插件要在 `package.json` 的 `ftai.capabilities` 中列出它用到的敏感能力，例如拦截工具调用、代替用户批准、改写系统提示词、切换对话的权限。没有声明的这类接口，插件调用不到。声明的内容会展示给用户：插件市场的详情页、安装确认和已安装插件的详情页都会列出它。

本页对应插件契约 2.5.0。能力声明由 FtAi Desktop 0.14.10（契约 2.3.0）起提供，其中 `presets.register` 和 `sessions.history` 两项由 FtAi Desktop 0.14.11（契约 2.4.0）起提供，`ftshare.token` 由 FtAi Desktop 0.14.12（契约 2.5.0）起提供。`ftai.contract` 低于 `^2.3.0` 的插件不需要声明，见[契约早于 2.3.0 的插件](#契约早于-2-3-0-的插件)。

> [!WARNING]
> **能力声明不是隔离**
>
> 声明只约束宿主提供的接口。插件后端仍然可以使用 Node.js 的全部能力，插件前端与应用运行在同一个页面中，插件能访问用户能访问的全部文件和网络。插件仍然是用户信任的代码，详见[插件的权限](./publish.md#插件的权限)。

## 声明能力

在 `ftai` 字段中写一个字符串列表：

```json
{
  "ftai": {
    "contract": "^2.5.0",
    "host": "./lib/index.js",
    "capabilities": ["tools.intercept", "approval.observe", "approval.answer"]
  }
}
```

编写时请注意：

- `ftai-create-plugin` 生成的项目中，`capabilities` 是空列表。用到下表中的接口时，把对应的名称加进去。下表之外的接口（注册工具、补充系统提示词、Remote 服务等）不需要声明。
- 只声明实际用到的能力。多声明不会报错，但详情页会照样列出，用户会看到。
- `capabilities` 必须是字符串列表，每一项都必须是下表中的名称，否则安装时会被拒绝。不写这个字段时，等于什么都没有声明。
- 能力都对应插件后端的接口。只有前端的插件不需要声明任何能力。
- 迁移旧插件时，`ftai-migrate-plugin` 会按源码写一份草稿，见[迁移已有的插件](#迁移已有的插件)。

## 十二项能力

| 能力                      | 档   | 界面上的名称          | 管的接口                                                                                                                         |
| ------------------------- | ---- | --------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `tools.intercept`         | 敏感 | 拦截工具调用          | 监听 `tools/pre-execute`；`ctx.tools.guard()`                                                                                    |
| `approval.observe`        | 敏感 | 读取审批请求          | 监听 `approval/request`                                                                                                          |
| `prompt.rewrite`          | 敏感 | 修改系统提示词        | 监听 `system-prompt/assemble`                                                                                                    |
| `llm.rewrite`             | 敏感 | 修改模型输出          | 监听 `llm/stream`                                                                                                                |
| `permissions.set`         | 敏感 | 更改对话权限          | `ctx.permissionPresets.set()`（切到完全访问以外的预设）、`ctx.approval.setPolicy()`                                              |
| `credentials.shared`      | 敏感 | 读取共享凭据          | 通过 `ctx.credentials.resolve()`、`describe()` 读取不是插件自己保存的凭据，例如在 FtAi 中配置的密钥。每个引用仍要用户另外允许    |
| `web.routes`              | 敏感 | 提供网页接口          | `ctx.webServer` 的 `register()`、`registerUpgrade()`、`registerFallback()`、`tapIndex()`，以及 `ctx.connection.fetch.register()` |
| `sessions.history`        | 敏感 | 读取历史对话          | 读取用户的全部会话，包括不在宿主内存中的会话：`ctx.sessionPersistence`，以及建在它上面的 `ctx.sessionQuery`。契约 2.4.0 起       |
| `presets.register`        | 敏感 | 提供 Agent 预设       | `ctx.agentPresets.register()`。预设可以换掉使用它的会话的身份段，收起模型能看到的工具。契约 2.4.0 起                             |
| `permissions.full-access` | 危险 | 切换为完全访问        | `ctx.permissionPresets.set()` 切到完全访问                                                                                       |
| `approval.answer`         | 危险 | 代为批准操作          | 在 `approval/request` 中答复 `allowed-once`；在 `tools/pre-execute` 中返回 `{ kind: 'allow' }`，代答工具本身要求的审批           |
| `ftshare.token`           | 危险 | 使用你的 FTShare 订阅 | `ctx.ftshare.accessToken()`，以当前用户的 FtAi 账号访问 FTShare 金融数据，消耗用户的套餐额度。契约 2.5.0 起                      |

危险的能力不能代替敏感的能力，两者要一起声明：

- 切到完全访问时，声明 `permissions.set` 和 `permissions.full-access`。
- 在 `approval/request` 中代答时，声明 `approval.observe` 和 `approval.answer`。
- 在 `tools/pre-execute` 中代答时，声明 `tools.intercept` 和 `approval.answer`。

读取插件自己保存的凭据，以及插件进程启动环境中的变量，不需要声明 `credentials.shared`。

## 敏感与危险

能力分为两档：

- **敏感**：声明之后就能使用。
- **危险**：声明之后才能发起，并且要用户按插件授权。目前有「切换为完全访问」「代为批准操作」和「使用你的 FTShare 订阅」三项。

安装时不询问授权，插件第一次实际使用危险能力时才询问用户。授权按包名记录，升级或切换版本后保留，卸载时删除。「使用你的 FTShare 订阅」的授权还按 FtAi 用户记录，见[使用 FTShare 订阅](#使用-ftshare-订阅)。

### 切到完全访问

插件调用 `ctx.permissionPresets.set(sessionId, 'danger-full-access')`，而对话原本不是完全访问时：

- **已经授权**：照常切换。
- **还没有授权**：FtAi 在桌面端弹出「允许插件将对话切换为完全访问？」对话框，选项是「仅允许本次」「始终允许此插件」和「拒绝」。调用会等用户答复后才返回，最多等待 60 秒。同时有多个请求时依次询问。
- **没有得到允许**：用户选择拒绝、关闭对话框、60 秒内没有答复，或者桌面端没有打开（例如只有手机连接着）时，调用以错误码 `permission/full-access-not-allowed` 失败，对话的权限保持不变。

对话原本就是完全访问时，再设置一次照常成功。收紧权限、切换到完全访问以外的预设只需要声明 `permissions.set`，不需要授权。

```ts
import type {} from '@ftai/plugin-sdk/host'
import type { Context } from 'cordis'

export const inject = ['permissionPresets']

export async function enableFullAccess(
  ctx: Context,
  sessionId: string,
): Promise<boolean> {
  try {
    await ctx.permissionPresets.set(sessionId, 'danger-full-access')
    return true
  }
  catch (error) {
    // 用户没有允许：对话的权限没有变化，不要反复请求
    if (
      (error as { code?: unknown }).code
      === 'permission/full-access-not-allowed'
    ) {
      return false
    }
    throw error
  }
}
```

这段代码对应的声明是 `"capabilities": ["permissions.set", "permissions.full-access"]`。

### 代答审批

插件在 `approval/request` 中答复 `allowed-once`，或者对一个要求审批的工具在 `tools/pre-execute` 中返回 `{ kind: 'allow' }`，就是在替用户批准：

- **已经授权**：直接批准，不显示审批卡片，这次批准记为这个插件代答。
- **还没有授权**：插件的批准按「没有表态」处理，交给下一个应答方，最后显示这次调用的审批卡片。卡片上写明「插件 {插件} 建议批准」，并多出一个选项「批准，并允许 {插件} 今后代为批准」，选择它等于批准这一次，并授权这个插件以后代答。手机上的审批卡片不显示这些内容。
- **没有界面可以应答时**：未授权的批准同样不算数，这次调用按没有人应答处理，会被拒绝。
- **没有声明 `approval.answer` 时**：插件返回的批准不起作用，卡片上也不会显示它的建议。

代答始终排在用户的设置之后：审批策略为 `never` 的对话照样拒绝，选择「替我审批」的对话照样交给 AI 审查。插件拒绝、取消或者要求审批不受影响，这些结果只会让检查更严格，不需要授权。

监听器的写法见[插件后端](./host.md#代答审批)。

### 使用 FTShare 订阅

插件调用 `ctx.ftshare.accessToken()`，取得当前用户的 FTShare 短期访问令牌：

- **已经授权**：直接返回令牌。
- **还没有授权**：FtAi 在桌面端弹出「允许插件使用你的 FTShare 订阅？」对话框，写明插件将以用户的 FtAi 账号访问 FTShare 金融数据，消耗用户的套餐额度。选项、等待时间和排队方式与[切到完全访问](#切到完全访问)相同。
- **没有得到允许**：用户选择拒绝、关闭对话框、60 秒内没有答复，或者桌面端没有打开时，调用以错误码 `ftshare/not-allowed` 失败。
- **用户没有登录 FtAi**：调用以 `ftshare/signed-out` 失败，不会询问用户。
- **取令牌失败**：例如网络不通，调用以 `ftshare/unavailable` 失败。

这项授权按插件和 FtAi 用户记录：换成别的用户登录时会重新询问；同一用户在个人和公司之间切换时不重新询问。撤销授权、退出登录或切换用户后，已经给出的令牌在到期之前仍然可用。

令牌的用法见[宿主服务与扩展点](./reference/host-services.md#ftshare-访问令牌)。

### 管理授权

用户在以下两处查看和撤销授权：

- 侧栏「插件」页面中插件详情的「插件申请的敏感权限」一节。界面上把声明的能力称为敏感权限，这里列出插件声明的全部能力，每项附一句说明，危险的能力旁边标明「需你允许」或「已授权」。
- 「设置」→「功能与插件」页的「插件权限」，这里列出所有插件得到的授权。FTShare 订阅的授权只列出当前登录用户的。

撤销之后，插件下次使用时会再次询问。撤销不会把已经切到完全访问的对话切回来。用户自己切换对话的权限（在界面上、通过远程控制或者 `ftai app --preset`）不受这些授权的约束。

## 没有声明时

插件使用了需要声明、但没有声明的接口时，FtAi 会立即报错，开发时就能发现：

| 用法                                                                 | 结果                                                           |
| -------------------------------------------------------------------- | -------------------------------------------------------------- |
| `ctx.on()` 监听 `tools/pre-execute`、`approval/request` 等四个扩展点 | 注册时同步抛出错误，`code` 是 `plugin/capability-not-declared` |
| `ctx.webServer.register()` 等网页路由                                | 注册时同步抛出错误，`code` 同上                                |
| `ctx.tools.guard()`                                                  | 宿主拒绝这项注册                                               |
| `ctx.permissionPresets.set()`、`ctx.approval.setPolicy()`            | 调用以 `plugin/capability-not-declared` 失败                   |
| 切到完全访问，但没有声明 `permissions.full-access`                   | 调用以 `plugin/capability-not-declared` 失败，不会询问用户     |
| 读取别处保管的凭据，但没有声明 `credentials.shared`                  | 调用以 `plugin/capability-not-declared` 失败                   |
| `ctx.sessionPersistence`、`ctx.sessionQuery` 的方法                  | 调用以 `plugin/capability-not-declared` 失败                   |
| `ctx.agentPresets.register()`                                        | 返回的 Promise 以 `plugin/capability-not-declared` 失败        |
| `ctx.ftshare.accessToken()`，但没有声明 `ftshare.token`              | 调用以 `plugin/capability-not-declared` 失败，不会询问用户     |
| 代答审批，但没有声明 `approval.answer`                               | 不报错，这次批准按没有表态处理                                 |

注册发生在 `apply` 或服务类的构造函数中时，插件会加载失败，侧栏「插件」页面会在这个插件上显示「加载时出错」和错误说明，例如：

```text
加载时出错：@acme/weather uses ctx.on('tools/pre-execute') without declaring "tools.intercept" in ftai.capabilities
```

按提示把能力名加进 `ftai.capabilities`，重新构建并发布即可。

## 契约早于 2.3.0 的插件 {#契约早于-2-3-0-的插件}

`ftai.contract` 低于 `^2.3.0` 的插件（例如 `^2.2.0`）不需要声明能力，在实现契约 2.3.0 及以上的 FtAi 上照常加载：

- FtAi 把它当作声明了全部能力，包括 2.4.0 新增的 `sessions.history` 和 `presets.register`，不读取它的 `ftai.capabilities`，详情页会说明它没有声明用到哪些能力。
- 危险的能力照样需要用户授权。因此，按契约 2.2.0 编写、会代答审批的插件，在用户授权之前，它的批准会变成审批卡片上的建议。

把 `ftai.contract` 提高到 `^2.3.0` 及以上时，要同时写好 `ftai.capabilities`，否则用到的接口会报错。

## 外部应用与 `agent.ctx`

**外部应用。** 外部应用用 `ftai app --profile <名称>` 启动的进程没有界面可以询问用户。用 `ftai plugin --profile <名称> add` 装进这个 profile 的插件，声明了危险能力就视为已经授权。这里的授权与用户在桌面端给出的授权互不沿用。

**`agent.ctx`。** `agent.ctx` 上的注册和调用不归属某个插件，也就没有可以授权的对象。经 `agent.ctx` 代答审批、切到完全访问或取 FTShare 令牌一律不算数：代答按没有表态处理，切到完全访问会失败，取 FTShare 令牌报 `ftshare/not-allowed`。需要声明的扩展点和服务，请在插件自己的 `ctx` 上使用，并声明相应的能力。

## 迁移已有的插件

`ftai-migrate-plugin` 会按源码中的写法列出用到的能力，写进 `ftai.capabilities`，并在结束时打印这份清单。`package.json` 中已经有 `ftai.capabilities` 时，这一项保持不变。这份清单只是草稿，请逐项核对：

- 它宁可多列。例如源码中出现 `'allowed-once'` 或 `kind: 'allow'` 就会列出 `approval.answer`，不需要代答的插件请删掉这一项。
- 动态取属性的写法、依赖包中的代码，它都认不出。漏掉的能力会在使用时报 `plugin/capability-not-declared`，请照上文补上。

## 用户看到什么

- 插件市场的详情页和安装确认列出这个版本声明的能力。从市场以外按包名安装时，确认框同样列出声明的能力，见[安装确认](./publish.md#安装确认)。
- 已安装插件的详情页有「插件申请的敏感权限」一节，说明文字是：「敏感权限仅涉及 FtAi 提供的接口。插件仍可访问你有权访问的全部文件与网络。」
- 插件第一次使用危险能力时，用户会看到上文描述的对话框或审批卡片。

请在插件的 `README.md` 中说明插件为什么需要这些能力，用户在详情页安装之前就能读到。
