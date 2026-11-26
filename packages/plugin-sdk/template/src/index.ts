/**
 * 插件后端：注册工具 `hello_plugin_greet`，并通过 Remote 命名空间 `helloPlugin` 为前端提供 `greet`。
 * 插件停用或卸载时，工具与 Remote 服务随插件一起撤销。
 *
 * 前后端有两种通信方式：
 * - 通过模型回复：工具结果里带一个 `hello-plugin-card` 代码块，模型把它写进回复，前端注册的同名
 *   Markdown 自定义代码块再把它渲染为卡片（见 src/client/index.ts）。
 * - Remote 服务：前端直接调用这里标注了 `@Remote` 的方法。构建时 `ftai-plugin-remote` 生成前端用的调用描述与类型
 *   （`lib/remote.*`）；参数与返回值只能是 JSON，类型放在 src/types.ts。
 * `cordis` 与 `@ftai/plugin-sdk` 写在 devDependencies：运行时由 FtAi 的插件运行时把它们解析到应用自带的那一份，不打进产物。
 * @module @ftai-example/hello-plugin
 */
import type { Context } from 'cordis'
import { defineTool, Remote, TypertRemoteService } from '@ftai/plugin-sdk/host'
import type { Greeting } from './types.ts'

export type * from './types.ts'

declare module 'cordis' {
  interface Context {
    helloPlugin: HelloPlugin
  }
}

/**
 * 卡片代码块的语言标识，与前端注册的保持一致（前后端不能相互引用运行时代码，只能各写一份）。
 * 它会写进模型输出与历史会话：改名后，旧会话里的卡片退回普通代码块。
 */
const CARD_LANG = 'hello-plugin-card'

/** 插件本体，同时是 `ctx.remote.helloPlugin` 背后的服务。 */
export class HelloPlugin extends TypertRemoteService {
  static inject = ['tools']

  /** 只存在内存里，宿主重启后从 0 开始。 */
  private count = 0

  /**
   * @param ctx - 插件上下文。
   */
  constructor(ctx: Context) {
    // 服务名同时是 remote 命名空间，由插件 id 派生，所有插件里唯一
    super(ctx, 'helloPlugin')
    ctx.effect(() => ctx.tools.register(defineTool({
      name: 'hello_plugin_greet',
      // 怎么展示结果写在工具说明里：工具结果只放数据，结果里夹带的指令会被模型当作可疑内容
      description: 'Greets someone. The result is a fenced code block with language `hello-plugin-card`; include it in your reply unchanged so that the user sees it as a greeting card.',
      parameters: {
        name: { type: 'string', description: 'Who to greet' },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      execute: (args) => {
        const card = JSON.stringify({ name: this.greet(args.name ?? 'world').name })
        return Promise.resolve(`\`\`\`${CARD_LANG}\n${card}\n\`\`\``)
      },
    })), 'hello-plugin: tool')
  }

  /**
   * 问候一次并计数。前端的「再问候一次」通过 Remote 服务调用它。
   * @param name - 问候的对象。
   * @returns 问候的对象与累计次数。
   */
  @Remote
  greet(name: string): Greeting {
    this.count += 1
    return { name, count: this.count }
  }
}

export default HelloPlugin
