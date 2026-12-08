/**
 * 配置来源的工具与 Skill：用户在普通对话里让 FtAi 接入新来源、开关来源。全局注册（用户的对话都看得到）。
 *
 * 安全边界：主动助理自己的会话读的是不可信的消息，不能用这些工具。评估会话有白名单（`eval.ts`），
 * 工单会话由 `tools.ts` 的 `outboundGuard` 按名字拒绝（{@link SOURCE_TOOLS}）。打开来源要用户审批：打开意味着开始读用户的消息、
 * 跑取消息的命令并消耗评估额度；关掉不用。
 */
import { defineTool, type SkillRegistration, type ToolDefinition } from '@ftai/plugin-sdk/host'
import { SOURCE_FILE, STATE_FOLDER } from './sources/inbox.ts'

export const SOURCE_TOOLS: ReadonlySet<string> = new Set(['superagent_sources', 'superagent_source_enable', 'superagent_source_disable', 'superagent_inbox_source', 'superagent_source_options', 'superagent_source_set_option'])

/** 给模型看的一个来源（类型别名而不是接口：工具结果要能当 JSON 值）。 */
export type SourceInfo = {
  id: string
  name: string
  kind: 'git' | 'inbox' | 'plugin'
  enabled: boolean
  /** 插件来源的插件关着时为 false。 */
  available: boolean
  error: string | null
  /** 收件箱来源的文件夹、命令与间隔（分钟）。 */
  folder?: string
  command?: string | null
  interval_minutes?: number
}

/** 一个来源的一个选项（Git 是要盯的仓库，插件来源是它声明的多选项）：已选的与候选的。 */
export type SourceOptionInfo = {
  key: string
  title: string
  chosen: { id: string; label: string }[]
  choices: { id: string; label: string }[]
  /** 候选超过上限时只给前面的，按名字过滤再取。 */
  truncated?: true
}

/** `superagent_inbox_source` 的参数：新建时要 name，修改时只改给了的字段与文件。 */
export type InboxSourceInput = {
  folder: string
  name?: string
  /** 空串去掉命令。 */
  command?: string
  interval_minutes?: number
  /** 相对路径 → 完整内容。 */
  files?: Record<string, unknown>
}

export type InboxSourceResult = {
  id: string
  folder: string
  created: boolean
  enabled: boolean
  /** 开着的来源命令或脚本改了：在用户关掉再打开之前不再运行。 */
  needs_reapproval?: true
}

export interface SourceToolDeps {
  list(): Promise<SourceInfo[]>
  /** 开关一个来源；来源不在或不可用时抛错，错误文字给模型看。 */
  set(id: string, on: boolean): Promise<void>
  /** 新建或修改收件箱子来源；文件夹名、文件名不合规或文件过大时抛错，错误文字给模型看。 */
  saveInbox(input: InboxSourceInput): Promise<InboxSourceResult>
  /** 来源的选项与候选（`query` 按名字过滤）；来源不在、没有选项或取不到候选时抛错。 */
  options(id: string, query: string | undefined): Promise<SourceOptionInfo[]>
  /** 整份换掉一个选项的已选值；不在候选里的值报错。 */
  setOption(id: string, key: string, values: string[]): Promise<void>
}

const json = (value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }]

export function sourceTools(deps: SourceToolDeps): ToolDefinition[] {
  const toggle = (on: boolean) => defineTool({
    name: on ? 'superagent_source_enable' : 'superagent_source_disable',
    description: on
      ? 'Turn on a message source of the proactive assistant (id from superagent_sources). From then on new messages from it are read and assessed. The user approves this call.'
      : 'Turn off a message source of the proactive assistant (id from superagent_sources). Its messages are no longer read.',
    parameters: { id: { type: 'string', required: true } },
    ...on ? { needsApproval: true } : {},
    output: { schema: { type: 'json' }, render: (_args, value) => json(value) },
    execute: async args => {
      await deps.set(args.id, on)
      return { id: args.id, enabled: on }
    },
  })
  return [
    defineTool({
      name: 'superagent_sources',
      description: 'List the message sources of the proactive assistant: id, name, kind (git, inbox or plugin), whether each is on, and any problem. Inbox sources also show their folder and fetch command.',
      parameters: {},
      output: { schema: { type: 'json' }, render: (_args, value) => json(value) },
      execute: async () => ({ sources: await deps.list() }),
    }),
    toggle(true),
    toggle(false),
    defineTool({
      name: 'superagent_source_options',
      description: 'Show the options of a source (id from superagent_sources) with what is chosen and what can be chosen: for git, the repositories it watches; for a plugin source, the choices it declares, such as WeCom groups. query filters choices by name; at most 200 are returned.',
      parameters: { id: { type: 'string', required: true }, query: { type: 'string' } },
      output: { schema: { type: 'json' }, render: (_args, value) => json(value) },
      execute: async args => ({ options: await deps.options(args.id, args.query) }),
    }),
    defineTool({
      name: 'superagent_source_set_option',
      description: 'Replace what is chosen for one option of a source (key from superagent_source_options). values is the full list of choice ids to keep chosen, not only the ones to add. The user approves this call. Connections and tokens are not set here: send the user to the Connect button on the source in settings.',
      parameters: {
        id: { type: 'string', required: true },
        key: { type: 'string', required: true },
        values: { type: 'array', items: { type: 'string' }, required: true },
      },
      needsApproval: true,
      output: { schema: { type: 'json' }, render: (_args, value) => json(value) },
      execute: async args => {
        await deps.setOption(args.id, args.key, args.values)
        return { id: args.id, key: args.key, chosen: args.values }
      },
    }),
    defineTool({
      name: 'superagent_inbox_source',
      description: `Create or update an inbox source: a folder whose new messages the proactive assistant reads once the source is on. Write the source's files with this tool, not with file edits. folder: lowercase letters, digits, - and _. name: shown to the user, required when creating. command: shell command run in the folder to fetch messages; an empty string removes it. interval_minutes: 1 to 1440, default 5. files: relative path to full content, such as the fetch script; not ${SOURCE_FILE} or *.jsonl. A new source starts off. If the source is on and its command or files changed, the result has needs_reapproval: the source stops running until the user turns it off and on.`,
      parameters: {
        folder: { type: 'string', required: true },
        name: { type: 'string' },
        command: { type: 'string' },
        interval_minutes: { type: 'integer' },
        files: { type: 'object', additionalProperties: true },
      },
      output: { schema: { type: 'json' }, render: (_args, value) => json(value) },
      execute: async args => deps.saveInbox(args),
    }),
  ]
}

/** 「添加来源」用的 Skill：怎样接入新来源。工具各自的用法写在工具说明里，这里只写流程与文件格式。 */
export const SOURCES_SKILL: SkillRegistration = {
  name: 'superagent-sources',
  description: 'Connect a new message source to the proactive assistant, turn its sources on or off, or make the user\'s own plugin provide a source.',
  source: 'superagent',
  content: `# Message sources of the proactive assistant

The proactive assistant reads new messages from its sources about once a minute and decides what needs doing. Start with superagent_sources to see what exists. A source that is already listed only needs superagent_source_enable or superagent_source_disable. Its options, such as which repositories Git watches or which WeCom groups to follow, are read with superagent_source_options and changed with superagent_source_set_option. Logins and tokens are never entered in chat: send the user to the source's Connect button in settings.

Ask the user which case applies, then follow that section.

## Connect a new source

1. Ask what to connect, which messages count as new, how often to check, and whether it needs a login or token. Do not invent filters, schedules or priority rules the user did not ask for: ask, or take the simplest choice and say which.
2. Choose how messages get in:
   - A program on this computer already produces them: with the user's agreement, change it to write message files into the folder. If it cannot be changed, a fetch script that runs it and converts its output, and nothing more.
   - Otherwise: a fetch script that gets them.
3. Create the source with superagent_inbox_source, passing the script in files and the command that runs it. Change them later with the same tool.
4. Run the script once in a way that does not save its state (for example a --dry-run flag), so the first real run still delivers these messages. Show the user the first few.
5. Turn the source on with superagent_source_enable.

Message format, used by files and by the command output alike: one JSON object per line. Required: id (unique within the source; a repeated id is read once) and text. Optional: thread (messages with the same thread are one matter), author, title, url (http or https), at (milliseconds or ISO time), priority (high or low).

- Files: write \`*.jsonl\` into the folder. Files read are moved to \`done/\`. Write to a temporary name ending in \`.jsonl.tmp\` first and rename it to \`.jsonl\` when complete.
- Command: runs in the folder through the system shell, without the user's shell profile, so use absolute paths for interpreters. Put the script in the folder and use only the standard library. It must finish within 60 seconds and print at most 1 MB of messages to stdout. A failed run is retried a minute later. Keep the script's own state (what it has already read) under \`${STATE_FOLDER}/\` in the folder.
- Keep tokens and passwords out of the folder: read them from the system keychain, and tell the user how to put them there.
- The source's interval does the scheduling. Do not create cron jobs, launchd agents or other system schedulers. The script installs and writes nothing outside the folder; outside it you change only the user's own program from step 2, with their agreement. Leave changes to the user's existing cron jobs to the user.
- The command does not run until the source is on. While it is on, any change to the command or to the files in the folder (outside \`${STATE_FOLDER}/\`) stops it until the user turns the source off and on again in settings.

## Make the user's own plugin provide a source

Only for a plugin whose source code is in the current workspace. Never edit an installed plugin.

1. In the plugin's host entry, inject \`messageFeeds\` and register a feed: \`ctx.inject(['messageFeeds'], scope => { scope.effect(() => scope.messageFeeds.register(feed)) })\`. The plugin contract must be ^2.6.0.
2. The feed has id, name, threadIsTask and poll(cursor, signal, options). poll returns \`{ events, cursor }\` with the messages after the cursor; a null cursor means the first read, which usually starts from now. Events use the message format above. Optional: options (multi-select choices shown in settings), tools (read-only tools for reading context), provider, hint.
3. Build the plugin. Then tell the user to raise its version, publish it to their npm registry and reinstall it on the Plugins page. After that the source appears in the list and can be turned on.`,
}
