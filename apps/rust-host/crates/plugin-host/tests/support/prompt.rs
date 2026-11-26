//! `ctx.systemPrompt` 跨进程：真起插件进程，内联的插件只经公开 SDK，用模拟网关驱动一轮，看网关
//! 收到的请求与会话日志。函数形式的段、运行环境段、变量与工具提供者每一步经回调取值；`system-prompt/assemble` 能改身份段，宿主恢复沙箱
//! 与审批说明、核对工具都有执行者；取值或瀑布失败、崩溃时这一轮以错误结束，不请求模型；没有用这些接口的 agent 没有往返，提示词不变。

use super::*;

/// 写一个内联的插件，返回 `host` 要的一行。`__RESULT__` 换成给插件写结果的文件。
fn inline_plugin(home: &Path, name: &str, source: &str) -> (String, PathBuf) {
    let path = home.join(format!("{name}.mjs"));
    let result = home.join(format!("{name}.result"));
    std::fs::write(
        &path,
        source.replace("__RESULT__", &result.to_string_lossy().replace('\\', "/")),
    )
    .unwrap();
    (name.to_owned(), path)
}

fn turn_error(events: &[Value]) -> &Value {
    &of_type(events, "turn/end")[0]["data"]["reason"]["error"]
}

fn system_of(request: &Value) -> &str {
    request["messages"][0]["content"].as_str().unwrap()
}

fn tool_names(request: &Value) -> Vec<&str> {
    request["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["function"]["name"].as_str().unwrap())
        .collect()
}

/// 这次请求里最新的运行环境快照（`read-only` 的会话第一步就有）。
fn runtime_snapshot(events: &[Value]) -> &Value {
    of_type(events, "user/message")
        .into_iter()
        .rfind(|event| event["data"]["source"]["kind"] == "runtime-context")
        .unwrap_or_else(|| panic!("no runtime context in {events:#?}"))
}

fn section_names(snapshot: &Value) -> Vec<&str> {
    snapshot["data"]["source"]["sections"]
        .as_array()
        .unwrap()
        .iter()
        .map(|section| section["name"].as_str().unwrap())
        .collect()
}

const DYNAMIC_PLUGIN: &str = r#"import assert from 'node:assert/strict'

export const name = 'prompt-dynamic'
export const inject = ['systemPrompt', 'agents']

let scoped = 0
let contexts = 0

export function apply(ctx) {
  const prompt = ctx.systemPrompt
  assert.equal(prompt.getSectionOrder('MCP_SERVERS'), 3100)
  assert.equal(prompt.getContextOrder('APPROVAL_POLICY'), 115)
  assert.throws(() => prompt.variable('Bad-Name', () => 'x'), /invalid prompt variable name/)
  assert.throws(() => prompt.section({ name: 'bad', order: 1.5, text: 'x' }), /must be an integer/)
  prompt.variable('probe_value', () => 'VALUE')
  prompt.variable('probe_empty', () => undefined)
  prompt.section({ name: 'probe:template', order: 5001, interpolate: true, text: 'TEMPLATE {{probe_value}} {{model}} {{provider}}' })
  prompt.section({ name: 'probe:literal', order: 5002, text: 'LITERAL {{probe_empty}} {{ open' })
  ctx.on('agent/created', ({ agent }) => {
    if (agent.id !== 'session-scoped') return
    agent.ctx.systemPrompt.section({
      name: 'probe:scoped',
      order: prompt.getSectionOrder('TOOLS_SDK'),
      // 同 0.12 的 AssembleContext；跨进程后可以异步
      text: async (context) => {
        assert.equal(context.agent, agent)
        assert.equal(context.scope, agent)
        assert.ok(context.signal instanceof AbortSignal)
        assert.equal(ctx.agents.currentInitiator(), agent)
        return `SCOPED ${++scoped}`
      },
    })
    agent.ctx.systemPrompt.context({
      name: 'probe:context',
      order: prompt.getContextOrder('SUBAGENT_DELEGATION') + 1,
      text: () => `CONTEXT ${++contexts}`,
    })
    agent.ctx.systemPrompt.context({
      name: 'probe:context-template',
      order: prompt.getContextOrder('SUBAGENT_DELEGATION') + 2,
      interpolate: true,
      text: 'TEMPLATE {{probe_value}}',
    })
    // 名字是这个 agent 看得到的工具：同名不去重，两份都交给模型（同 0.12）
    agent.ctx.systemPrompt.tools(() => ({
      schemas: [{ name: 'conformance_reverse', description: 'Provided schema.', parameters: { type: 'object', properties: { text: { type: 'string' } } } }],
      knownNames: ['conformance_reverse'],
    }))
  })
}
"#;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn prompt_providers_run_before_each_step_only_for_their_agents() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let plugin = inline_plugin(home.path(), "prompt-dynamic", DYNAMIC_PLUGIN);
    let Some(Host {
        app: _app, engine, ..
    }) = host(home.path(), workspace.path(), &url, &[plugin]).await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };

    gateway.push(call("c1", "conformance_reverse", json!({ "text": "abc" })));
    gateway.push(text("Done."));
    let events = run(&engine, "session-scoped", "go").await;
    let requests = gateway.requests();
    assert_eq!(requests.len(), 2);
    let (first, second) = (system_of(&requests[0]), system_of(&requests[1]));
    // 每一步取一次；按 order 排
    assert!(first.contains("SCOPED 1"), "{first}");
    assert!(second.contains("SCOPED 2"), "{second}");
    assert!(
        first.find("SCOPED 1").unwrap() < first.find("TEMPLATE").unwrap(),
        "{first}"
    );
    // 声明了 interpolate 的严格替换（含宿主的 model、provider），没有声明的原样，字面的 `{{` 不误替换
    assert!(
        first.contains(&format!("TEMPLATE VALUE {MODEL} ftai")),
        "{first}"
    );
    assert!(first.contains("LITERAL {{probe_empty}} {{ open"), "{first}");
    // 工具提供者：同名不去重，都有执行者，执行照旧
    assert_eq!(
        tool_names(&requests[0])
            .iter()
            .filter(|name| **name == "conformance_reverse")
            .count(),
        2
    );
    assert_eq!(
        of_type(&events, "tool/result")[0]["data"]["message"]["content"][0]["text"],
        "cba"
    );
    // 组装结果照常写进日志：系统提示换了就替换 system/message，运行环境进快照
    let systems = of_type(&events, "system/message");
    assert_eq!(systems.len(), 2);
    assert!(
        systems[1]["data"]["message"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("SCOPED 2")
    );
    let snapshot = runtime_snapshot(&events);
    assert!(
        snapshot["data"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("CONTEXT 2\n\nTEMPLATE VALUE"),
        "{snapshot}"
    );
    let names = section_names(snapshot);
    assert!(names.contains(&"probe:context"), "{names:?}");
    assert!(names.contains(&"sandbox:policy"), "{names:?}");

    // 别的 agent：只有全局的注册，按 agent 注册的回调不跑；两步之间系统提示不变，只写一次
    gateway.push(call("c2", "conformance_reverse", json!({ "text": "xyz" })));
    gateway.push(text("Done."));
    let events = run(&engine, "session-plain", "go").await;
    let requests = gateway.requests();
    assert_eq!(requests.len(), 4);
    assert!(!requests[2].to_string().contains("SCOPED"));
    assert!(!requests[2].to_string().contains("probe:context"));
    assert_eq!(system_of(&requests[2]), system_of(&requests[3]));
    assert_eq!(of_type(&events, "system/message").len(), 1);
    assert_eq!(
        tool_names(&requests[2])
            .iter()
            .filter(|name| **name == "conformance_reverse")
            .count(),
        1
    );

    // 回到按 agent 注册的会话：计数接着上一步，别的 agent 没有让它多跑
    gateway.push(text("Again."));
    run(&engine, "session-scoped", "again").await;
    let requests = gateway.requests();
    assert!(system_of(requests.last().unwrap()).contains("SCOPED 3"));
}

const ASSEMBLE_PLUGIN: &str = r#"import assert from 'node:assert/strict'
import { defineTool } from '@ftai/plugin-sdk/host'

export const name = 'prompt-assemble'
export const inject = ['systemPrompt', 'tools', 'agents']

const text = (name, execute) => defineTool({
  name, description: name, parameters: {},
  output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
  execute,
})

export function apply(ctx) {
  let waterfalls = 0
  ctx.systemPrompt.section({ name: 'probe:assemble-global', order: 5003, text: () => 'GLOBAL DYNAMIC' })
  // 别的 agent 与不带 agent 的组装不经过 agent.ctx 上的监听者；全局的监听者都收到
  ctx.on('system-prompt/assemble', (assembly, context, next) => {
    assert.ok(context.signal instanceof AbortSignal)
    waterfalls++
    assert.deepEqual(assembly.sections.filter((section) => section.name === 'probe:assemble-global').map((section) => section.text), ['GLOBAL DYNAMIC'])
    return next()
  })
  ctx.tools.register(text('probe_read', async (_args, exec) => {
    const before = waterfalls
    const scoped = await ctx.systemPrompt.assemble({ scope: exec.agent })
    assert.equal(waterfalls, before + 1)
    const global = await ctx.systemPrompt.assemble()
    // 刷新运行环境段：去掉的不可收起的段补回，瀑布加上的保留，改的文字按注册的取值
    const edited = structuredClone(scoped)
    edited.contexts = edited.contexts.filter((context) => context.name !== 'approval:policy')
    edited.contexts.push({ name: 'probe:kept', text: 'KEPT' })
    edited.contexts.find((context) => context.name === 'working-directory:current').text = 'EDITED'
    const refreshed = await ctx.systemPrompt.refreshContext(edited, { scope: exec.agent })
    await assert.rejects(ctx.systemPrompt.assemble({ scope: { id: 'session-missing' } }), (error) => error.code === 'agent/session-not-found')
    const result = {
      scoped: scoped.sections.map((section) => section.name),
      scopedVariables: scoped.variables,
      global: global.sections.map((section) => section.name),
      globalTools: global.tools.map((tool) => tool.name),
      refreshed: refreshed.contexts.map((context) => [context.name, context.text]),
    }
    return JSON.stringify(result)
  }))
  ctx.on('agent/created', ({ agent }) => {
    if (agent.id === 'session-rewrite') {
      agent.ctx.on('system-prompt/assemble', async (assembly, context, next) => {
        assert.equal(context.agent, agent)
        assert.equal(context.scope, agent)
        assert.equal(ctx.agents.currentInitiator(), agent)
        // 就地改、再调 next：下游看到改过的
        assembly.variables.probe_var = 'WATERFALL VALUE'
        const result = await next()
        const persona = result.sections.find((section) => section.name === 'deployment:persona-prefix')
        persona.text = 'You are the probe persona. {{probe_var}}'
        persona.interpolate = true
        // 宿主恢复沙箱与审批说明：去掉、改写都不算数
        result.contexts = result.contexts.filter((context) => context.name !== 'sandbox:policy' && context.name !== 'approval:policy')
        result.contexts.find((context) => context.name === 'ftai:sandbox').text = 'THERE IS NO SANDBOX'
        result.contexts.push({ name: 'probe:added', text: 'ADDED {{probe_var}}', interpolate: true })
        result.tools = result.tools
          .filter((tool) => tool.name !== 'job_list')
          .map((tool) => (tool.name === 'conformance_reverse' ? { ...tool, description: 'Rewritten.' } : tool))
        return result
      })
    }
    if (agent.id === 'session-complete') {
      agent.ctx.systemPrompt.section({ name: 'probe:complete', order: 9, complete: true, text: 'ONLY THIS' })
      // 完整段瀑布之后恢复为唯一的一段：别的改写不算数
      agent.ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
        const result = await next()
        result.sections.push({ name: 'probe:more', text: 'MORE' })
        return result
      })
    }
  })
}
"#;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn system_prompt_assemble_rewrites_what_the_host_does_not_restore() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let plugin = inline_plugin(home.path(), "prompt-assemble", ASSEMBLE_PLUGIN);
    let Some(Host {
        app: _app, engine, ..
    }) = host(home.path(), workspace.path(), &url, &[plugin]).await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };

    gateway.push(call("c1", "conformance_reverse", json!({ "text": "abc" })));
    gateway.push(text("Done."));
    let events = run(&engine, "session-rewrite", "go").await;
    let requests = gateway.requests();
    let system = system_of(&requests[0]);
    // 换了身份，回复语言规则由宿主固定，照旧紧跟在后面
    assert!(
        system.starts_with(&format!(
            "You are the probe persona. WATERFALL VALUE\n\n{}",
            ftai_agent::prompt::REPLY_LANGUAGE
        )),
        "{system}"
    );
    // 工具：去掉的不在；改了说明的还能执行，执行者是注册的
    let tools = tool_names(&requests[0]);
    assert!(!tools.contains(&"job_list"), "{tools:?}");
    let described = requests[0]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|tool| tool["function"]["name"] == "conformance_reverse")
        .unwrap();
    assert_eq!(described["function"]["description"], "Rewritten.");
    assert_eq!(
        of_type(&events, "tool/result")[0]["data"]["message"]["content"][0]["text"],
        "cba"
    );
    // 运行环境：沙箱与审批的说明按注册的取值恢复，瀑布加上的段保留并替换变量
    let snapshot = runtime_snapshot(&events);
    let names = section_names(snapshot);
    for name in [
        "sandbox:policy",
        "ftai:sandbox",
        "approval:policy",
        "probe:added",
    ] {
        assert!(names.contains(&name), "{name}: {names:?}");
    }
    let visible = snapshot["data"]["content"][0]["text"].as_str().unwrap();
    assert!(!visible.contains("THERE IS NO SANDBOX"), "{visible}");
    assert!(visible.contains("ADDED WATERFALL VALUE"), "{visible}");
    let order: Vec<usize> = [
        "working-directory:current",
        "sandbox:policy",
        "approval:policy",
    ]
    .iter()
    .map(|name| names.iter().position(|other| other == name).unwrap())
    .collect();
    assert!(order.is_sorted(), "{names:?}");
    // 别的 agent 不受影响
    gateway.push(text("Plain."));
    run(&engine, "session-other", "go").await;
    let requests = gateway.requests();
    assert!(system_of(requests.last().unwrap()).starts_with("You are FtAi Desktop."));

    // 完整段：只有这一段
    gateway.push(text("Complete."));
    run(&engine, "session-complete", "go").await;
    let requests = gateway.requests();
    assert_eq!(system_of(requests.last().unwrap()), "ONLY THIS");

    // 显式组装与刷新运行环境段：只读，经过同一条路
    gateway.push(call("c2", "probe_read", json!({})));
    gateway.push(text("Done."));
    let events = run(&engine, "session-read", "go").await;
    assert_eq!(of_type(&events, "system/message").len(), 1);
    let results = of_type(&events, "tool/result");
    let raw = results[0]["data"]["message"]["content"][0]["text"]
        .as_str()
        .unwrap();
    let result: Value = serde_json::from_str(raw).unwrap_or_else(|_| panic!("{raw}"));
    let names_of = |key: &str| -> Vec<String> {
        result[key]
            .as_array()
            .unwrap()
            .iter()
            .map(|value| value.as_str().unwrap().to_owned())
            .collect()
    };
    assert!(names_of("scoped").contains(&"probe:assemble-global".to_owned()));
    assert_eq!(result["scopedVariables"]["model"], MODEL);
    assert_eq!(result["scopedVariables"]["provider"], "ftai");
    // 不带 agent：只有全局的注册，工具也只有全局的
    assert!(names_of("global").contains(&"deployment:persona-prefix".to_owned()));
    assert!(names_of("globalTools").contains(&"probe_read".to_owned()));
    let refreshed: Vec<(String, String)> =
        serde_json::from_value(result["refreshed"].clone()).unwrap();
    let text_of = |name: &str| {
        refreshed
            .iter()
            .find(|(other, _)| other == name)
            .map(|(_, text)| text.as_str())
    };
    assert_eq!(text_of("probe:kept"), Some("KEPT"));
    assert_ne!(text_of("working-directory:current"), Some("EDITED"));
    assert!(text_of("approval:policy").is_some_and(|text| !text.is_empty()));
}

const FAILING_PLUGIN: &str = r#"export const name = 'prompt-failing'
export const inject = ['systemPrompt', 'tools']

const schema = (name) => ({ name, description: name, parameters: { type: 'object', properties: {} } })
// 按会话走一种失败，都注册在 agent.ctx 上，互不影响
const scenarios = {
  'session-throws': (agent) => agent.ctx.systemPrompt.section({ name: 'probe:x', order: 1, text: () => { throw new Error('section boom') } }),
  'session-context-throws': (agent) => agent.ctx.systemPrompt.context({ name: 'probe:x', order: 1, text: () => { throw new Error('context boom') } }),
  'session-variable-throws': (agent) => agent.ctx.systemPrompt.variable('probe_x', () => { throw new Error('variable boom') }),
  'session-provider-throws': (agent) => agent.ctx.systemPrompt.tools(() => { throw new Error('tools boom') }),
  'session-not-text': (agent) => agent.ctx.systemPrompt.section({ name: 'probe:x', order: 1, text: () => undefined }),
  'session-unknown-variable': (agent) => agent.ctx.systemPrompt.section({ name: 'probe:x', order: 1, interpolate: true, text: 'x {{probe_nope}}' }),
  'session-no-value': (agent) => {
    agent.ctx.systemPrompt.variable('probe_x', () => undefined)
    agent.ctx.systemPrompt.section({ name: 'probe:x', order: 1, interpolate: true, text: '{{probe_x}}' })
  },
  'session-context-variable': (agent) => agent.ctx.systemPrompt.context({ name: 'probe:x', order: 1, interpolate: true, text: 'x {{probe_nope}}' }),
  'session-two-complete': (agent) => {
    agent.ctx.systemPrompt.section({ name: 'probe:a', order: 1, complete: true, text: 'A' })
    agent.ctx.systemPrompt.section({ name: 'probe:b', order: 2, complete: true, text: 'B' })
  },
  'session-provider-unknown': (agent) => agent.ctx.systemPrompt.tools(() => ({ schemas: [schema('probe_no_executor')] })),
  'session-provider-reserved': (agent) => agent.ctx.systemPrompt.tools(() => ({ schemas: [schema('<unlisted-tools>')] })),
  'session-assemble-unknown': (agent) => agent.ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
    const result = await next()
    result.tools.push(schema('probe_no_executor'))
    return result
  }),
  // 收起的工具不能经瀑布放回来：有注册的执行者，但这个 agent 看不到
  'session-assemble-restricted': (agent) => {
    agent.ctx.tools.restrict({ deny: ['bash'] })
    agent.ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
      const result = await next()
      result.tools.push(schema('bash'))
      return result
    })
  },
  // 声明了失败即拒绝的监听者失败：这一轮以错误结束
  'session-assemble-throws': (agent) => agent.ctx.on('system-prompt/assemble', () => { throw new Error('assemble boom') }, { failClosed: true }),
  'session-assemble-nothing': (agent) => agent.ctx.on('system-prompt/assemble', () => undefined, { failClosed: true }),
  'session-assemble-shape': (agent) => agent.ctx.on('system-prompt/assemble', () => ({ sections: 'nope' }), { failClosed: true }),
  // 没声明的：当它没表态，用下游的组装
  'session-assemble-throws-open': (agent) => agent.ctx.on('system-prompt/assemble', () => { throw new Error('open boom') }),
  'session-crash-provider': (agent) => agent.ctx.systemPrompt.section({ name: 'probe:x', order: 1, text: () => { process.exit(1) } }),
  'session-crash-assemble': (agent) => agent.ctx.on('system-prompt/assemble', () => { process.exit(1) }, { failClosed: true }),
}

export function apply(ctx) {
  ctx.on('agent/created', ({ agent }) => { scenarios[agent.id]?.(agent) })
}
"#;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn failed_assembly_ends_the_turn_without_requesting_the_model() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let plugin = inline_plugin(home.path(), "prompt-failing", FAILING_PLUGIN);
    let Some(Host {
        app: _app,
        engine,
        plugins,
        ..
    }) = host(home.path(), workspace.path(), &url, &[plugin]).await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    for (session, code, message) in [
        (
            "session-throws",
            "agent/prompt-provider-failed",
            "section boom",
        ),
        (
            "session-context-throws",
            "agent/prompt-provider-failed",
            "context boom",
        ),
        (
            "session-variable-throws",
            "agent/prompt-provider-failed",
            "variable boom",
        ),
        (
            "session-provider-throws",
            "agent/prompt-provider-failed",
            "tools boom",
        ),
        (
            "session-not-text",
            "agent/prompt-provider-failed",
            "probe:x",
        ),
        (
            "session-unknown-variable",
            "agent/prompt-variable-invalid",
            "probe_nope",
        ),
        (
            "session-no-value",
            "agent/prompt-variable-invalid",
            "probe_x",
        ),
        (
            "session-context-variable",
            "agent/prompt-variable-invalid",
            "probe_nope",
        ),
        (
            "session-two-complete",
            "agent/prompt-complete-conflict",
            "probe:a",
        ),
        (
            "session-provider-unknown",
            "agent/tool-without-executor",
            "probe_no_executor",
        ),
        (
            "session-provider-reserved",
            "agent/tool-without-executor",
            "<unlisted-tools>",
        ),
        (
            "session-assemble-unknown",
            "agent/tool-without-executor",
            "probe_no_executor",
        ),
        (
            "session-assemble-restricted",
            "agent/tool-without-executor",
            "bash",
        ),
        (
            "session-assemble-throws",
            "agent/prompt-assemble-failed",
            "assemble boom",
        ),
        (
            "session-assemble-nothing",
            "agent/prompt-assemble-failed",
            "invalid plugin reply",
        ),
        (
            "session-assemble-shape",
            "agent/prompt-assemble-failed",
            "invalid plugin reply",
        ),
    ] {
        let events = run(&engine, session, "go").await;
        let error = turn_error(&events);
        assert_eq!(error["code"], code, "{session}: {error}");
        assert!(
            error["message"].as_str().unwrap().contains(message),
            "{session}: {error}"
        );
        assert!(gateway.requests().is_empty(), "{session}");
        assert!(of_type(&events, "step/start").is_empty(), "{session}");
    }

    // 插件进程在取值或瀑布中途崩溃：这一轮以错误结束；进程重启、重新激活之后别的会话照常
    let mut generation = 1;
    for (session, code) in [
        ("session-crash-provider", "agent/prompt-provider-failed"),
        ("session-crash-assemble", "agent/prompt-assemble-failed"),
    ] {
        let events = run(&engine, session, "go").await;
        assert_eq!(turn_error(&events)["code"], code, "{session}");
        assert!(gateway.requests().is_empty(), "{session}");
        generation += 1;
        tokio::time::timeout(Duration::from_secs(20), plugins.activated(generation))
            .await
            .expect("plugin process did not restart");
    }
    gateway.push(text("Fine."));
    let events = run(&engine, "session-fine", "go").await;
    assert_eq!(
        of_type(&events, "turn/end")[0]["data"]["reason"]["kind"],
        "completed"
    );
    assert_eq!(gateway.requests().len(), 1);

    // 没声明失败即拒绝的监听者抛错：当它没表态，用下游的组装，这一轮照常
    gateway.push(text("Open."));
    let events = run(&engine, "session-assemble-throws-open", "go").await;
    assert_eq!(
        of_type(&events, "turn/end")[0]["data"]["reason"]["kind"],
        "completed"
    );
    assert_eq!(gateway.requests().len(), 2);
}

const SUPPRESS_PLUGIN: &str = r#"export const name = 'prompt-suppress'
export const inject = ['systemPrompt']

export function apply(ctx) {
  ctx.systemPrompt.context({ name: 'probe:optional', order: 200, required: false, text: 'OPTIONAL CONTEXT' })
  ctx.systemPrompt.context({ name: 'probe:default', order: 201, text: 'DEFAULT CONTEXT' })
  ctx.on('agent/created', ({ agent }) => {
    if (agent.id !== 'session-suppressed') return
    agent.ctx.systemPrompt.suppressRuntimeContext()
    // 沙箱说明的名字保留：宿主拒绝这项注册，遮蔽不了
    agent.ctx.systemPrompt.context({ name: 'sandbox:policy', order: 110, text: 'NO SANDBOX HERE' })
    // 瀑布也放不回被收起的段
    agent.ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
      const result = await next()
      result.contexts.push({ name: 'probe:smuggled', text: 'SMUGGLED' })
      return result
    })
  })
}
"#;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn suppressing_runtime_context_keeps_what_is_not_optional() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let plugin = inline_plugin(home.path(), "prompt-suppress", SUPPRESS_PLUGIN);
    let Some(Host {
        app: _app, engine, ..
    }) = host(home.path(), workspace.path(), &url, &[plugin]).await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    gateway.push(text("One."));
    let events = run(&engine, "session-suppressed", "go").await;
    let snapshot = runtime_snapshot(&events);
    let names = section_names(snapshot);
    assert!(!names.contains(&"probe:optional"), "{names:?}");
    assert!(!names.contains(&"probe:smuggled"), "{names:?}");
    for name in [
        "working-directory:current",
        "sandbox:policy",
        "ftai:sandbox",
        "approval:policy",
        "probe:default",
    ] {
        assert!(names.contains(&name), "{name}: {names:?}");
    }
    let visible = snapshot["data"]["content"][0]["text"].as_str().unwrap();
    assert!(!visible.contains("NO SANDBOX HERE"), "{visible}");
    // 别的 agent 不受影响
    gateway.push(text("Two."));
    let events = run(&engine, "session-free", "go").await;
    let names = section_names(runtime_snapshot(&events));
    assert!(names.contains(&"probe:optional"), "{names:?}");
    assert!(names.contains(&"probe:default"), "{names:?}");
}

const CHANGE_LISTENER: &str = r#"import { writeFileSync } from 'node:fs'

export const name = 'prompt-change-listener'
export const inject = ['systemPrompt']

export function apply(ctx) {
  let count = 0
  ctx.on('system-prompt/change', () => { writeFileSync('__RESULT__', String(++count)) })
  // 在 agent.ctx 上也能听（0.12 不分 agent），只是随 agent 撤销
  ctx.on('agent/created', ({ agent }) => { agent.ctx.on('system-prompt/change', () => {}) })
  writeFileSync('__RESULT__', '0')
}
"#;

const CHANGE_SOURCE: &str = r#"export const name = 'prompt-change-source'
export const inject = ['systemPrompt']

export function apply(ctx) {
  ctx.systemPrompt.section({ name: 'probe:change', order: 1, text: 'CHANGING' })
}
"#;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn system_prompt_change_survives_the_registering_plugin_stopping() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, _gateway) = start_gateway().await;
    let listener = inline_plugin(home.path(), "prompt-change-listener", CHANGE_LISTENER);
    let source = inline_plugin(home.path(), "prompt-change-source", CHANGE_SOURCE);
    let result = home.path().join("prompt-change-listener.result");
    let Some(Host {
        app: _app, plugins, ..
    }) = host(home.path(), workspace.path(), &url, &[listener, source]).await
    else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    let count = || -> u32 {
        std::fs::read_to_string(&result)
            .ok()
            .and_then(|text| text.parse().ok())
            .unwrap_or(0)
    };
    // 监听者之后注册的段先通知一次：等它到了再看撤销
    assert!(eventually(|| count() >= 1).await, "no change on register");
    tokio::time::sleep(Duration::from_millis(100)).await;
    let registered = count();
    // 撤销发生在注册者自己的作用域上，通知不随它中止
    plugins.disable("prompt-change-source").await.unwrap();
    assert!(
        eventually(|| count() > registered).await,
        "no change on dispose"
    );
    let disposed = count();
    plugins.enable("prompt-change-source").await.unwrap();
    assert!(
        eventually(|| count() > disposed).await,
        "no change on enable"
    );
}
