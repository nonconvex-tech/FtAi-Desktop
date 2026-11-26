#!/usr/bin/env node
/**
 * 把插件契约里由代码定义的部分写进 `docs/rust-host/plugin-contract.md` 与移植指南 `docs/rust-host/porting-guide.md`。
 *
 * 文档里 `BEGIN GENERATED <名字>` 与 `END GENERATED <名字>` 两个标记之间的内容由这里生成，不手改：
 * 改了 SDK 后运行本脚本，`tests/plugin-contract-doc.test.ts` 核对文档与代码一致。生成的表都取自 `@ftai/plugin-sdk`：
 * - 宿主一半可依赖的服务与扩展点（扩展点表生成的 `@ftai/plugin-host-api` 的 `HostServices`、`HostPoints` 与它们的元数据，
 *   说明取 JSDoc）；
 * - 界面一半可用的设计 token（`src/tokens.ts` 的 `DESIGN_TOKENS`）；
 * - 界面一半的插槽，即 `FeatureDefinition` 的字段（`src/features.ts`），说明取字段的 JSDoc 全文；
 * - 应用公开给界面一半的组件与接口（`src/app.ts` 的值导出），按文件里的 `// ── 分组 ──` 分组，说明取 JSDoc 的第一句；
 * - 移植指南里 0.12 写法与 SDK 2.0 的对照表（`@ftai/plugin-host-api/porting` 的 `PORTING_TABLE`）。
 * 说明只来自 SDK 的 JSDoc：缺说明的字段或导出让生成失败，而不是在文档里留空行。
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { HOST_POINTS, HOST_SERVICES } from "../../packages/plugin-host-api/src/generated.ts";
import { PORTING_TABLE } from "../../packages/plugin-host-api/src/porting.ts";
import { DESIGN_TOKENS } from "../../packages/plugin-sdk/src/tokens.ts";

export const CONTRACT_DOC = fileURLToPath(new URL("../../docs/rust-host/plugin-contract.md", import.meta.url));
export const PORTING_DOC = fileURLToPath(new URL("../../docs/rust-host/porting-guide.md", import.meta.url));
const FEATURES_SOURCE = fileURLToPath(new URL("../../packages/plugin-sdk/src/features.ts", import.meta.url));
const HOST_API_SOURCE = fileURLToPath(new URL("../../packages/plugin-host-api/src/generated.ts", import.meta.url));
const APP_SOURCE = fileURLToPath(new URL("../../packages/plugin-sdk/src/app.ts", import.meta.url));

function parse(path) {
  return ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
}

/** 表格单元格里的 `|` 会被当作列分隔。 */
function cell(text) {
  return text.replaceAll("|", "\\|");
}

/**
 * 折行处是否补空格：与源码的排版一致，西文之间、代码与文字之间有空格，挨着中文标点时没有。
 * @param before - 已拼好的前半段。
 * @param after - 下一行。
 */
function needsSpace(before, after) {
  if (/[，。；：、（）「」]$/.test(before) || /^[，。；：、（）「」]/.test(after)) return false;
  return /[\w`)]$/.test(before) && /^[\w`(]/.test(after) || before.endsWith("`") || after.startsWith("`");
}

/**
 * 节点的 JSDoc 正文（不含 `@param` 等标签），折成一行；`{@link X}` 写成代码。
 * @returns 没有 JSDoc 时为 undefined。
 */
function docOf(node) {
  const docs = ts.getJSDocCommentsAndTags(node).filter(ts.isJSDoc);
  const text = docs.length === 0 ? undefined : ts.getTextOfJSDocComment(docs.at(-1).comment);
  if (text === undefined || text.trim() === "") return undefined;
  return text
    .split("\n")
    .map((line) => line.trim())
    .reduce((joined, line) => (needsSpace(joined, line) ? `${joined} ${line}` : joined + line))
    .replace(/\{@link\s+([^}\s]+)\s*\}/g, "`$1`");
}

function requireDoc(node, name, source) {
  const doc = docOf(node);
  if (doc === undefined) throw new Error(`${source} 的 ${name} 没有 JSDoc 说明`);
  return doc;
}

/**
 * SDK 另包一层的服务（`wrapped`）在插件里的写法，照 0.12 的写法用。扩展点表新增另包一层的服务时在这里补上，
 * 缺了让生成失败，而不是在文档里写一句笼统的「另包一层」。
 */
const WRAPPED_USAGE = {
  tools: "`ctx.tools.register(defineTool({ … }))`、`guard()`、`await get()`、`schemas()`、`executionMode()`、`execute()`；只对一个会话生效的写在 `agent.ctx.tools` 上",
  systemPrompt: "`ctx.systemPrompt.section({ … })`、`context()`、`variable()`、`tools()`、`suppressRuntimeContext()`、`await assemble()`、`refreshContext()`；只对一个会话生效的写在 `agent.ctx.systemPrompt` 上",
  pluginRemote: "服务继承 `TypertRemoteService`，方法标 `@Remote`（见「前后端通信」）",
  sessions: "`appendPluginRecord()`；`await ctx.sessions.create()`、`get()`、`list()`、`fork()`、`flush()`，`registerMessageProjection()`；读日志用句柄的 `session.readHeader()`、`readEvents({ fromSeq, toSeq })`、`readSurface()`、`readSeq()`、`ownEvents()`、`deriveMessages()` 等；读会话里的状态用 `ctx.sessionProjections`",
  agentPresets: "`await ctx.agentPresets.list()`、`resolve(id)`、`presetForSession(session)`、`composedPreset(agent.ctx)`、`select(agent, id)`、`mount(agent.ctx, id)`；注册要声明 `presets.register`：`await ctx.agentPresets.register({ id, name, persona, tools, plugins })`",
  sessionPersistence: "要声明 `sessions.history`：`await ctx.sessionPersistence.list()`、`stat(id)`、`open(id, 'read')` 得到只读句柄，`handle.read(offset, length)`；建在它上面的 `ctx.sessionQuery.listSessions()`、`readSession(id)`、`readTitle(id)`、`observeSession(id)`；冷会话的投影用 `ctx.sessionProjectionCache.cachedSnapshot()`、`coldSnapshot()`",
  agents: "`ctx.agents.create({ meta, agentOptions, setup })`、`resume({ resumeSessionId })` 得到 `{ agent, dispose }`；`await ctx.agents.list()`、`roots()`、`isOwnedBy()`；`get(id)` 只认本进程见过的 agent",
  turn: "经 agent 的句柄：`await agent.followup(message)`、`steer()`、`inject()`、`send()`、`cancel()`、`whenIdle()`、`runMaintenance()`；`await agent.status`、`agent.options`；收件箱在 `agent.inbox`",
  fs: "`ctx.fs.resolve()`、`stat()`、`lstat()`、`readBytes()`、`readByteRange()`、`readText()`、`streamText()`、`listDir()`、`watch()`、`processPath()`、`processPathFromHostPath()`、`fileUrl()`、`contains()`；写文件用 `ctx.fs.writeBytes(target, bytes, { execution, expected })` 或 `writeText(target, text, { execution, expected })`，编辑用 `editText(target, edit, { execution, expected })`",
  attachments: "`ctx.attachments.saveImages([{ data, mediaType, name }])`、`saveImage()`、`saveFile()`、`saveFileStream()`、`readImage()`、`readFileStream()`、`validateImage()`、`imageLimits` 等",
  fsWatch: "经 `ctx.fs.watch(target, { signal })`，插件不直接调用",
  userQuestions: "`await ctx.userQuestions.ask({ questions, sessionId, signal })`、`answer(sessionId, callId, answer)`；失败抛 `UserQuestionError`",
  web: "`await ctx.web.search({ query, maxResults }, signal)`、`fetch({ url }, signal)`；失败抛 `WebError`",
  webSearch: "经 `ctx.web.search()`，插件不直接调用",
  skills: "`await ctx.skills.list({ cwd, signal })`、`snapshot()`、`get(name, { cwd })`、`register({ name, description, source, content, … })`",
  commands: "`ctx.commands.register({ name, description, handler })`，只对一个会话生效的写在 `agent.ctx.commands` 上；`await ctx.commands.list(sessionId)`、`find(sessionId, name)`、`execute(sessionId, line)`",
  approval: "`await ctx.approval.config()`、`overrideOf(sessionId)`、`setPolicy(sessionId, policy)`、`request(exec, reason, displayReason)`；代答审批监听 `approval/request`",
  sandboxPolicy: "`await ctx.sandboxPolicy.resolve({ sessionId, execution })`、`overrideOf(sessionId)`、`defaultMode()`、`workspaceRoot()`",
  sandbox: "`await ctx.sandbox.confine(argv, policy, signal)`，没有可用的运行器时抛 `SandboxUnavailableError`",
  shell: "`const spec = await ctx.shell.resolve({ command, execution: exec })`，`const run = await ctx.shell.execute(spec)`，之后 `await run.result()`、`readOutput()`、`kill()`、`done`",
  llm: "`ctx.llm.registerRoute(route, credentials)`、`registerAdapter(routes, { stream })`、`resolveModelInfo(provider, model)`、`stream(options)`（输出用 `BlockAssembler` 拼）、`await listProviders()`、`listModels()`、`prepareCall()`、`resolveCallConfig()`、`discoverModels()` 等",
  workspaceRegistry: "`await ctx.workspaceRegistry.create(path, title?)`、`get(id)`、`list()`、`delete(id)`、`insertBefore(id, before?)`、`archiveSession(id, { stopActivity? })`、`unarchiveSession(id)`、`pinSession(id)`、`unpinSession(id)`、`resolveByPath(path)`、`archivedSessionIds()`、`pinnedSessionIds()`",
  goals: "`await ctx.goals.get(sessionId)`、`create(sessionId, { objective, maxGoalRounds? })`、`edit(sessionId, ref, { objective?, maxGoalRounds? })`、`pause(sessionId, ref)`、`resume()`、`complete()`、`block(sessionId, ref, reason)`、`clear()`、`disarm(sessionId)`",
  schedule: "`await ctx.schedule.create(sessionId, request, signal?)`、`list({ sessionId })`、`catalog()`、`history(request)`、`delete(request, signal?)`、`update(request, signal?)`",
  compaction: "`await ctx.compaction.compactNow(sessionId, signal?, sourceCommandId?)`、`compactIfNeeded(sessionId, trigger, signal?)`",
  subagents: "`await ctx.subagents.startActivation({ provider, label, delivery, signal, request: { parent, prompt } })` 得到 `{ childId, messageId, result, dispose }`；`sendMessage()`、`interrupt()`、`listChildren()`、`listDescendants()`、`waitForChildren()`、`list()`，收会话 id",
  jobs: "`await ctx.jobs.start({ kind, label, owner, run(job) { return { cancel, done } } })`；`list()`、`get()`、`read()`、`readAt()`、`kill()`、`wait()`、`remove()`；`ctx.jobs.events.subscribe(filter, listener)`",
  credentials: "`await ctx.credentials.resolve(credentialRef('X'))`、`describe()`、`set()`、`unset()`；记录用 `readRecord(credentialKey(scope, id))`、`describeRecord()`、`listRecords()`、`modifyRecord(key, mutate)`、`deleteRecord()`；变化监听 `credentials/reference-updated`、`credentials/record-updated`",
};

function interfaceOf(source, name) {
  const found = source.statements.find((node) => ts.isInterfaceDeclaration(node) && node.name.text === name);
  if (found === undefined) throw new Error(`${HOST_API_SOURCE} 里没有 ${name}`);
  return found;
}

/** 宿主服务表：扩展点表里的公开服务。没有另包一层的直接是 `ctx.<服务名>`。 */
function hostServicesTable() {
  const source = parse(HOST_API_SOURCE);
  const rows = interfaceOf(source, "HostServices").members.map((member) => {
    const name = member.name.text;
    const usage = HOST_SERVICES[name].wrapped ? WRAPPED_USAGE[name] : `\`ctx.${name}\``;
    if (usage === undefined) throw new Error(`SDK 另包一层的服务 ${name} 没有写在 WRAPPED_USAGE 里`);
    return `| \`${name}\` | ${cell(requireDoc(member, name, "HostServices"))} | ${cell(usage)} |`;
  });
  return ["| 服务 | 用途 | 插件里的写法 |", "|---|---|---|", ...rows].join("\n");
}

const POINT_KINDS = { waterfall: "拦截", stream: "流式拦截", wait: "等待", observe: "观察" };

/** 扩展点表：扩展点表里的公开扩展点，插件用 `ctx.on(名字, 监听者)` 监听。 */
function hostPointsTable() {
  const source = parse(HOST_API_SOURCE);
  const rows = interfaceOf(source, "HostPoints").members.map((member) => {
    const name = member.name.text;
    return `| \`${name}\` | ${POINT_KINDS[HOST_POINTS[name].kind]} | ${cell(requireDoc(member, name, "HostPoints"))} |`;
  });
  return ["| 扩展点 | 方式 | 说明 |", "|---|---|---|", ...rows].join("\n");
}

function designTokensTable() {
  const rows = DESIGN_TOKENS.map((token) => `| \`${token.name}\` | ${cell(token.purpose)} |`);
  return ["| 变量 | 用途 |", "|---|---|", ...rows].join("\n");
}

function uiSlotsTable() {
  const source = parse(FEATURES_SOURCE);
  const definition = source.statements.find((statement) => ts.isInterfaceDeclaration(statement) && statement.name.text === "FeatureDefinition");
  if (definition === undefined) throw new Error("features.ts 里没有 FeatureDefinition");
  const rows = definition.members.filter(ts.isPropertySignature).map((member) => {
    const name = `${member.name.getText(source)}${member.questionToken === undefined ? "" : "?"}`;
    const type = member.type?.getText(source) ?? "unknown";
    return `| \`${name}\` | \`${cell(type)}\` | ${cell(requireDoc(member, name, "FeatureDefinition"))} |`;
  });
  return ["| 字段 | 类型 | 说明 |", "|---|---|---|", ...rows].join("\n");
}

function appApiTables() {
  const source = parse(APP_SOURCE);
  const text = source.getFullText();
  const groups = [];
  for (const statement of source.statements) {
    // 分组标题是 `// ── 名称 ──…` 一行，作为其后第一个语句的前导注释出现
    for (const range of ts.getLeadingCommentRanges(text, statement.pos) ?? []) {
      const title = /^\/\/ ── (.+?) ─/.exec(text.slice(range.pos, range.end))?.[1];
      if (title !== undefined) groups.push({ title, rows: [] });
    }
    const exported = ts.canHaveModifiers(statement) && ts.getModifiers(statement)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
    if (!exported) continue;
    let name;
    if (ts.isFunctionDeclaration(statement)) name = `${statement.name.text}()`;
    else if (ts.isVariableStatement(statement)) name = statement.declarationList.declarations[0].name.getText(source);
    else continue;
    if (groups.length === 0) throw new Error(`app.ts 的 ${name} 在第一个分组标题之前`);
    const doc = requireDoc(statement, name, "app.ts");
    groups.at(-1).rows.push(`| \`${name}\` | ${cell(/^.*?。/s.exec(doc)?.[0] ?? doc)} |`);
  }
  return groups
    .filter((group) => group.rows.length > 0)
    .map((group) => [`**${group.title}**`, "", "| 导出 | 说明 |", "|---|---|", ...group.rows].join("\n"))
    .join("\n\n");
}

const STATUS = { same: "同名同形", changed: "形状有变", removed: "不再提供", pending: "宿主尚未提供" };

/** 对照表：按表里的顺序（服务、扩展点、包的导出）列出，SDK 一侧没有对应时留空。 */
function portingTable() {
  const rows = PORTING_TABLE.map((entry) =>
    `| \`${entry.legacy}\` | ${STATUS[entry.status]} | ${entry.sdk === undefined ? "" : `\`${entry.sdk}\``} | ${cell(entry.note ?? "")} |`);
  return ["| 0.12 写法 | 状态 | SDK 2.0 | 改法、替代或由谁提供 |", "|---|---|---|---|", ...rows].join("\n");
}

/** 文档 → 生成区的名字 → 生成函数。 */
export const DOCS = [
  {
    path: CONTRACT_DOC,
    sections: {
      "host-services": hostServicesTable,
      "host-points": hostPointsTable,
      "ui-slots": uiSlotsTable,
      "ui-design-tokens": designTokensTable,
      "ui-app-api": appApiTables,
    },
  },
  { path: PORTING_DOC, sections: { "porting-table": portingTable } },
];

/**
 * 把文档里每个生成区换成当前代码生成的内容。
 * @param {string} doc - 文档的全文。
 * @param {Record<string, () => string>} sections - 这篇文档的生成区。
 * @returns {string} 更新后的全文；文档与代码一致时与输入相同。
 */
export function render(doc, sections) {
  let result = doc;
  for (const [name, generate] of Object.entries(sections)) {
    const begin = `<!-- BEGIN GENERATED ${name} (scripts/build/plugin-contract-doc.mjs) -->`;
    const end = `<!-- END GENERATED ${name} -->`;
    const start = result.indexOf(begin);
    const stop = result.indexOf(end);
    // 标记缺失时报错而不是跳过：否则生成区被误删后，同步测试会一直通过
    if (start === -1 || stop < start) throw new Error(`文档里缺少生成区 ${name} 的标记`);
    result = `${result.slice(0, start + begin.length)}\n\n${generate()}\n\n${result.slice(stop)}`;
  }
  return result;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const { path, sections } of DOCS) {
    const doc = readFileSync(path, "utf8");
    const next = render(doc, sections);
    if (next !== doc) writeFileSync(path, next);
    console.log(next === doc ? `${path} 已是最新` : `已更新 ${path}`);
  }
}
